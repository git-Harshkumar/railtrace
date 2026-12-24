"""Check the position endpoint against the CSV, computed independently.

This does not import position.py: it parses the timetable rows itself, works out
which leg the train should be on, interpolates on the distance column, and then
compares that with what the API returned. If both agree, the API is reproducing
the timetable rather than something the code made up.
"""
import csv
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
from fastapi.testclient import TestClient  # noqa: E402
import api  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CSV = ROOT / "data" / "train_details_22122017.csv"


def hms(value):
    h, m, s = (int(x) for x in value.split(":"))
    return h * 60 + m + s / 60


def load(train):
    rows = []
    with open(CSV, newline="", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            if r["Train No"].strip() != train:
                continue
            rows.append({
                "seq": int(r["SEQ"]), "code": r["Station Code"].strip(),
                "name": r["Station Name"].strip(),
                "arr": None if r["SEQ"].strip() == "1" else hms(r["Arrival time"]),
                "dep": None if hms(r["Departure Time"]) == 0 and r["SEQ"].strip() != "1" else hms(r["Departure Time"]),
                "dist": float(r["Distance"]),
            })
    rows.sort(key=lambda r: r["seq"])
    # rebuild day offsets from the clock, the same way a human would read the table
    last = None
    for r in rows:
        for key in ("arr", "dep"):
            if r[key] is None:
                continue
            value = r[key]
            if last is not None:
                while value < last:
                    value += 1440
            r[key + "_abs"] = value
            last = value
    return rows


def expected(rows, at_minutes, delay):
    """Where the schedule (shifted by delay) puts the train at a wall-clock time."""
    origin_dep = rows[0]["dep"]              # minutes of day
    duration = rows[-1]["arr_abs"] - origin_dep
    elapsed = None
    for day in range(0, 4):
        candidate = at_minutes + day * 1440 - origin_dep - delay
        if 0 <= candidate <= duration:
            elapsed = candidate
            break
    if elapsed is None:
        return None
    for i, r in enumerate(rows):
        if i + 1 < len(rows):
            nxt = rows[i + 1]
            if r["dep_abs"] - origin_dep <= elapsed <= nxt["arr_abs"] - origin_dep:
                span = nxt["arr_abs"] - r["dep_abs"]
                f = 0 if span == 0 else (elapsed - (r["dep_abs"] - origin_dep)) / span
                return {
                    "from": r["code"], "to": nxt["code"], "fraction": f,
                    "distance": r["dist"] + f * (nxt["dist"] - r["dist"]),
                    "next": nxt["code"], "eta": round((nxt["arr_abs"] - origin_dep) - elapsed),
                }
    return None


def clock(m):
    m = int(round(m)) % 1440
    return f"{m // 60:02d}:{m % 60:02d}"


client = TestClient(api.app)
train = "12951"
rows = load(train)
route = client.get(f"/trains/{train}").json()
coords = {s["station_code"]: (s["latitude"], s["longitude"]) for s in route["stops"]}

failures = 0
cases = [("23:00", 0), ("23:00", 45), ("23:00", -30), ("19:00", 0), ("02:30", 120), ("06:00", 0)]
print(f"{train}: {route['origin']['name']} -> {route['destination']['name']}, "
      f"{route['distance_km']} km, departs {route['stops'][0]['departure']}")
print()
for at, delay in cases:
    at_minutes = int(at[:2]) * 60 + int(at[3:])
    exp = expected(rows, at_minutes, delay)
    resp = client.get(f"/trains/{train}/position?at={at}&delay_minutes={delay}")
    got = resp.json()
    if exp is None:
        ok = got["running"] is False
        print(f"{at} delay {delay:+4d}: not running -> api says running={got['running']} {'OK' if ok else 'MISMATCH'}")
        failures += 0 if ok else 1
        continue
    checks = [
        ("leg from", got["leg"]["from"]["code"], exp["from"]),
        ("leg to", got["leg"]["to"]["code"], exp["to"]),
        ("fraction", abs(got["leg"]["fraction"] - exp["fraction"]) < 0.002, True),
        ("distance", got["distance_from_origin_km"], round(exp["distance"], 1)),
        ("next station", got["next_station"]["code"], exp["next"]),
        ("eta minutes", got["next_station"]["eta_minutes"], exp["eta"]),
        ("scheduled arrival", got["next_station"]["scheduled"],
         clock([r for r in rows if r["code"] == exp["next"]][0]["arr_abs"])),
        ("expected arrival", got["next_station"]["expected"],
         clock([r for r in rows if r["code"] == exp["next"]][0]["arr_abs"] + delay)),
        ("remaining", got["remaining_distance_km"], round(route["distance_km"] - exp["distance"], 1)),
    ]
    # position must be the straight interpolation between the two stations
    a, b = coords[exp["from"]], coords[exp["to"]]
    if None not in (a[0], a[1], b[0], b[1]):
        want_lat = a[0] + exp["fraction"] * (b[0] - a[0])
        want_lon = a[1] + exp["fraction"] * (b[1] - a[1])
        checks.append(("latitude", round(got["position"]["latitude"], 5), round(want_lat, 5)))
        checks.append(("longitude", round(got["position"]["longitude"], 5), round(want_lon, 5)))
    bad = [c for c in checks if c[1] != c[2]]
    failures += len(bad)
    print(f"{at} delay {delay:+4d}: {got['leg']['from']['code']}->{got['leg']['to']['code']} "
          f"{round(got['leg']['fraction'] * 100)}% · {got['distance_from_origin_km']} km · "
          f"next {got['next_station']['code']} sched {got['next_station']['scheduled']} "
          f"exp {got['next_station']['expected']} · left {got['remaining_distance_km']} km "
          f"· pos {got['position']['latitude']:.5f},{got['position']['longitude']:.5f} "
          f"-> {'OK' if not bad else 'MISMATCH ' + str(bad)}")

print()
print("FAILURES:", failures)
sys.exit(1 if failures else 0)
