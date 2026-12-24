"""Compare the API's answer for a few trains with the source file, row by row.

Runs the FastAPI app in-process (no server needed) and diffs every stop of the
chosen trains against the CSV, so this checks the importer and the API together
rather than spot-checking one field.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
from fastapi.testclient import TestClient  # noqa: E402
import import_data  # noqa: E402
import api  # noqa: E402

TRAINS = ["12951", "12301", "12621", "12002"]
CSV = Path(__file__).resolve().parent.parent / "data" / "train_details_22122017.csv"

source = {}
for line_no, f, repaired in import_data.read_records(CSV):
    num = f[0].strip()
    if num in TRAINS:
        source.setdefault(num, []).append({
            "seq": int(f[2]), "code": f[3].strip(), "name": import_data.clean(f[4]),
            "arr": f[5].strip()[:5], "dep": f[6].strip()[:5], "dist": float(f[7]),
        })

client = TestClient(api.app)
failures = 0
for num in TRAINS:
    r = client.get(f"/trains/{num}")
    assert r.status_code == 200, (num, r.status_code, r.text[:200])
    api_stops = r.json()["stops"]
    src = sorted(source[num], key=lambda s: s["seq"])
    print(f"== {num} {r.json()['name']}: {r.json()['origin']['name']} -> "
          f"{r.json()['destination']['name']}, {r.json()['stop_count']} stops, "
          f"{r.json()['duration']}, {r.json()['distance_km']:.0f} km")
    if len(api_stops) != len(src):
        print(f"   stop count mismatch: api {len(api_stops)} vs source {len(src)}")
        failures += 1
    for a, s in zip(api_stops, src):
        checks = [
            ("seq", a["seq"], s["seq"]),
            ("code", a["station_code"], s["code"]),
            ("distance", a["distance_km"], s["dist"]),
        ]
        # the source writes 00:00:00 for "no arrival at the origin" / "no departure
        # at the terminus"; the API says null there
        if a["seq"] != 1:
            checks.append(("arrival", a["arrival"], s["arr"]))
        if a["seq"] != len(src):
            checks.append(("departure", a["departure"], s["dep"]))
        for label, got, want in checks:
            if got != want:
                print(f"   MISMATCH seq {s['seq']} {s['code']} {label}: api={got!r} source={want!r}")
                failures += 1
        print(f"   {a['seq']:>2} {a['station_code']:<6} {a['station_name']:<22} "
              f"arr {a['arrival'] or '   - '} day {a['arrival_day'] or '-'}  "
              f"dep {a['departure'] or '   - '} day {a['departure_day'] or '-'}  "
              f"{a['distance_km']:>7.1f} km")
    print()

print("FAILURES:", failures)
sys.exit(1 if failures else 0)
