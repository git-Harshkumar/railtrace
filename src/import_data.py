#!/usr/bin/env python3
"""Load the Ministry of Railways timetable snapshot into SQLite.

Usage:
    python3 src/import_data.py [--csv PATH] [--coords PATH] [--db PATH] [--json]

The load is idempotent: stops and trains are rebuilt inside one transaction and
stations are written from the same deterministic inputs, so running it twice
against the same files leaves the same rows.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import re
import sqlite3
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from geo import haversine_km, parse_wkt_point

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CSV = ROOT / "data" / "train_details_22122017.csv"
DEFAULT_COORDS = ROOT / "data" / "wikidata_station_coords.json"
DEFAULT_DB = ROOT / "var" / "timetable.db"

SOURCE = {
    "provider": "Ministry of Railways, Government of India",
    "catalogue_url": "https://www.data.gov.in/catalog/indian-railways-train-time-table",
    "resource_url": "https://www.data.gov.in/files/ogd20/ogdpv2dms/s3fs-public/dataurl10012018/Train_details_22122017.csv",
    "resource_title": "Indian Railways Time Table for trains available for reservation as on 01.11.2017",
    "data_date": "2017-11-01",
    "licence_name": "Government Open Data Licence - India (GODL)",
    "licence_url": "https://www.data.gov.in/Godl",
    "attribution": (
        "Ministry of Railways, 2017, Indian Railways Time Table for trains available for "
        "reservation as on 01.11.2017, Open Government Data Platform India, 24/01, "
        "https://www.data.gov.in/catalog/indian-railways-train-time-table. "
        "Published under Government Open Data Licence - India (GODL): "
        "https://www.data.gov.in/Godl. Unofficial project, not endorsed by the data provider."
    ),
}

COORD_SOURCE = "Wikidata P5696 (Indian Railways station code) -> P625 (coordinate location)"
COORD_LICENCE = "CC0 1.0"

TIME_RE = re.compile(r"^(\d{2}):(\d{2}):(\d{2})$")
NUM_RE = re.compile(r"^\d{1,5}[A-Z]?$")
DIST_RE = re.compile(r"^\d+(\.\d+)?$")
HEADER = [
    "Train No", "Train Name", "SEQ", "Station Code", "Station Name",
    "Arrival time", "Departure Time", "Distance", "Source Station",
    "Source Station Name", "Destination Station", "Destination Station Name",
]


# ---------------------------------------------------------------- parsing

def parse_hms(value: str) -> int | None:
    m = TIME_RE.match(value.strip())
    if not m:
        return None
    h, mi, s = (int(x) for x in m.groups())
    if h > 47 or mi > 59 or s > 59:
        return None
    return h * 3600 + mi * 60 + s


def clean(value: str) -> str:
    """Collapse whitespace (one record in the file is split by a stray newline)."""
    return " ".join(value.split())


def is_complete(fields: list[str]) -> bool:
    return (
        len(fields) == 12
        and NUM_RE.match(fields[0].strip()) is not None
        and fields[2].strip().isdigit()
        and parse_hms(fields[5]) is not None
        and parse_hms(fields[6]) is not None
        and DIST_RE.match(fields[7].strip()) is not None
    )


def repair_split(partial: list[str], cont: list[str]) -> tuple[list[str] | None, list[str]]:
    """Rejoin a record the file split across two lines.

    Five records in the source have a CRLF inside the station-name column, so the
    first line ends in a run of "NA" fields and the second line starts with a
    stray fragment ("K") followed by the rest of the record. Keep the intact
    leading fields, drop the fragment, then take as many fields as are needed.
    Anything left over must be NA, otherwise the repair is refused.
    """
    prefix: list[str] = []
    for f in partial:
        if f.strip() in ("", "NA"):
            break
        prefix.append(f)
    start = next((i for i, f in enumerate(cont) if parse_hms(f) is not None), None)
    if start is None:
        return None, []
    tail = cont[start:]
    need = 12 - len(prefix)
    if need <= 0 or len(tail) < need:
        return None, []
    leftovers = [f for f in tail[need:] if f.strip() not in ("", "NA")]
    if leftovers:
        return None, leftovers
    return prefix + tail[:need], cont[:start]


def read_records(path: Path):
    """Yield (line_no, fields, repair) for every record in the file."""
    raw_lines = path.read_text(encoding="utf-8-sig").splitlines()
    header = next(csv.reader([raw_lines[0]]))
    if [h.strip() for h in header] != HEADER:
        raise SystemExit(f"unexpected header: {header}")
    i = 1
    while i < len(raw_lines):
        line = raw_lines[i]
        if not line.strip():
            i += 1
            continue
        fields = next(csv.reader([line]))
        if is_complete(fields):
            yield i + 1, fields, None
            i += 1
            continue
        merged = None
        for extra in (1, 2):
            if i + extra >= len(raw_lines):
                break
            cont = next(csv.reader([raw_lines[i + extra]]))
            merged, dropped = repair_split(fields, cont)
            if merged is not None and is_complete(merged):
                merged = (merged, dropped)
                break
            merged = None
        if merged is not None:
            yield i + 1, merged[0], {"lines": [raw_lines[i], raw_lines[i + 1]],
                                     "dropped_tokens": merged[1]}
            i += 2
            continue
        yield i + 1, fields, "unrepaired"
        i += 1


# ---------------------------------------------------------------- coordinates

def load_coords(path: Path | None) -> dict[str, tuple[str, float, float]]:
    out: dict[str, tuple[str, float, float]] = {}
    if not path or not path.exists():
        return out
    for row in json.loads(path.read_text(encoding="utf-8")):
        code = row["code"]["value"].strip().upper()
        if code in out or "coord" not in row:
            continue
        ll = parse_wkt_point(row["coord"]["value"])
        if ll is None:
            continue
        out[code] = (row["item"]["value"].rsplit("/", 1)[-1], ll[0], ll[1])
    return out


def validate_coords(stops: list[dict], coords: dict[str, tuple[str, float, float]]):
    """Compare each leg's great-circle distance with the timetable's own distance.

    A station placed on the wrong Wikidata item shows up on almost every leg it
    takes part in, because its neighbours are right. Stations above the
    threshold get their coordinate withheld rather than served as if correct.
    """
    by_train: dict[str, list[dict]] = defaultdict(list)
    for s in stops:
        by_train[s["train"]].append(s)
    legs = defaultdict(int)
    flagged = defaultdict(int)
    flagged_legs = 0
    for rows in by_train.values():
        for a, b in zip(rows, rows[1:]):
            ca, cb = coords.get(a["code"]), coords.get(b["code"])
            if not ca or not cb:
                continue
            legs[a["code"]] += 1
            legs[b["code"]] += 1
            d_geo = haversine_km((ca[1], ca[2]), (cb[1], cb[2]))
            d_tt = b["dist"] - a["dist"]
            if d_tt > 0 and (abs(d_geo - d_tt) > max(25.0, 0.5 * d_tt) or d_geo > 1.5 * d_tt + 5):
                flagged[a["code"]] += 1
                flagged[b["code"]] += 1
                flagged_legs += 1
    withheld = {c for c, n in flagged.items() if n >= 3 and n / legs[c] >= 0.4}
    return withheld, legs, flagged, flagged_legs


# ---------------------------------------------------------------- load

def load(csv_path: Path, coords_path: Path | None, db_path: Path) -> dict:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    data = csv_path.read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    now = datetime.now(timezone.utc).replace(microsecond=0).isoformat()

    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA foreign_keys = ON")
    conn.executescript((Path(__file__).parent / "schema.sql").read_text())

    rejects: list[tuple[int, str, str]] = []
    repairs: list[dict] = []
    rows_read = 0
    train_rows: dict[str, list[dict]] = defaultdict(list)
    train_order: list[str] = []
    train_names: dict[str, Counter] = defaultdict(Counter)
    station_names: dict[str, Counter] = defaultdict(Counter)

    for line_no, f, repaired in read_records(csv_path):
        rows_read += 1
        if repaired == "unrepaired":
            rejects.append((line_no, "record could not be parsed: wrong field count, or "
                                     "missing times/distance", ",".join(f)))
            continue
        if repaired:
            repairs.append({"line_no": line_no, **repaired,
                            "reason": "station-name column split by a stray CRLF; lines rejoined"})
        num, seq_raw = f[0].strip(), f[2].strip()
        code, name = clean(f[3]).upper(), clean(f[4])
        arr_raw, dep_raw, dist_raw = f[5].strip(), f[6].strip(), f[7].strip()
        if not NUM_RE.match(num):
            rejects.append((line_no, f"train number {num!r} is not a train number", ",".join(f)))
            continue
        if not seq_raw.isdigit() or int(seq_raw) < 1:
            rejects.append((line_no, f"stop sequence {seq_raw!r} is not a positive integer", ",".join(f)))
            continue
        if not code or len(code) > 6:
            rejects.append((line_no, f"station code {code!r} is empty or implausible", ",".join(f)))
            continue
        if not name:
            rejects.append((line_no, "station name is empty", ",".join(f)))
            continue
        if parse_hms(arr_raw) is None or parse_hms(dep_raw) is None:
            rejects.append((line_no, f"arrival/departure {arr_raw!r}/{dep_raw!r} is not a time", ",".join(f)))
            continue
        if not DIST_RE.match(dist_raw):
            rejects.append((line_no, f"distance {dist_raw!r} is not a number", ",".join(f)))
            continue
        if num not in train_names:
            train_order.append(num)
        train_names[num][clean(f[1])] += 1
        station_names[code][name] += 1
        train_rows[num].append({
            "line_no": line_no, "seq": int(seq_raw), "code": code,
            "arr": arr_raw, "dep": dep_raw, "dist": float(dist_raw),
            "src": clean(f[8]).upper(), "dst": clean(f[10]).upper(),
            "src_name": clean(f[9]), "dst_name": clean(f[11]),
        })

    trains: list[dict] = []
    stops: list[dict] = []
    stats = Counter()
    for num in train_order:
        rs = sorted(train_rows[num], key=lambda r: r["seq"])
        seen = set()
        rows = []
        for r in rs:
            if r["seq"] in seen:
                rejects.append((r["line_no"], f"duplicate stop sequence {r['seq']} for train {num}", ""))
                continue
            seen.add(r["seq"])
            rows.append(r)
        if len(rows) < 2:
            rejects.append((rows[0]["line_no"], f"train {num} has fewer than two stops", ""))
            continue
        if [r["seq"] for r in rows] != list(range(1, len(rows) + 1)):
            rejects.append((rows[0]["line_no"], f"train {num} has a broken stop sequence", ""))
            continue
        if len({r["code"] for r in rows}) != len(rows):
            stats["trains_visiting_a_station_twice"] += 1
        if len({(r["src"], r["dst"]) for r in rows}) > 1:
            stats["trains_with_inconsistent_source_destination"] += 1
        if rows[0]["code"] != rows[0]["src"]:
            stats["trains_whose_first_stop_is_not_the_source"] += 1
        if rows[-1]["code"] != rows[-1]["dst"]:
            stats["trains_whose_last_stop_is_not_the_destination"] += 1
        if [r["dist"] for r in rows] != sorted(r["dist"] for r in rows):
            stats["trains_with_non_monotonic_distance"] += 1

        last = len(rows)
        for i, r in enumerate(rows):
            # the source writes 00:00:00 where a stop has no arrival (first stop)
            # or no departure (last stop); a 00:00:00 mid-route is a real midnight
            r["arr_sec"] = None if i == 0 else parse_hms(r["arr"])
            r["dep_sec"] = None if i == last - 1 else parse_hms(r["dep"])
            if i == 0 and r["arr"] == "00:00:00":
                stats["origin_arrivals_written_as_00_00_00"] += 1
            if i == last - 1 and r["dep"] == "00:00:00":
                stats["destination_departures_written_as_00_00_00"] += 1
            if 0 < i < last - 1 and r["arr"] == "00:00:00":
                stats["genuine_midnight_arrivals"] += 1

        last_abs = None
        for r in rows:
            for kind in ("arr", "dep"):
                sec = r[kind + "_sec"]
                if sec is None:
                    r[kind + "_abs"] = None
                    continue
                if last_abs is None:
                    abs_ = sec
                else:
                    abs_ = (last_abs // 86400) * 86400 + sec
                    if abs_ < last_abs:
                        abs_ += 86400
                r[kind + "_abs"] = abs_
                last_abs = abs_

        origin, dest = rows[0], rows[-1]
        duration = None
        if origin["dep_abs"] is not None and dest["arr_abs"] is not None:
            duration = round((dest["arr_abs"] - origin["dep_abs"]) / 60)
        max_day = max((a // 86400 for r in rows for a in (r["arr_abs"], r["dep_abs"]) if a is not None),
                      default=0)
        if max_day >= 1:
            stats["trains_crossing_midnight"] += 1
        trains.append({
            "number": num,
            "name": train_names[num].most_common(1)[0][0],
            "origin_code": origin["code"],
            "origin_name": station_names[origin["code"]].most_common(1)[0][0],
            "destination_code": dest["code"],
            "destination_name": station_names[dest["code"]].most_common(1)[0][0],
            "stop_count": len(rows),
            "distance_km": dest["dist"],
            "departs_origin": origin["dep"],
            "arrives_destination": dest["arr"],
            "duration_minutes": duration,
            "day_count": max_day + 1,
        })
        base = origin["dep_abs"]  # the origin's departure, the zero of the run clock
        for r in rows:
            stops.append({
                "train": num, "seq": r["seq"], "code": r["code"],
                "arr": r["arr"] if r["arr_sec"] is not None else None,
                "dep": r["dep"] if r["dep_sec"] is not None else None,
                "arr_day": None if r["arr_abs"] is None else r["arr_abs"] // 86400,
                "dep_day": None if r["dep_abs"] is None else r["dep_abs"] // 86400,
                "arr_min": None if r["arr_abs"] is None else (r["arr_abs"] - base) // 60,
                "dep_min": None if r["dep_abs"] is None else (r["dep_abs"] - base) // 60,
                "dist": r["dist"],
            })

    coords = load_coords(coords_path)
    withheld, legs, flagged, flagged_legs = validate_coords(stops, coords)
    placed = {c: v for c, v in coords.items() if c in station_names and c not in withheld}

    names_to_codes = defaultdict(set)
    for code, counter in station_names.items():
        names_to_codes[counter.most_common(1)[0][0]].add(code)
    stats["station_names_shared_by_more_than_one_code"] = sum(1 for v in names_to_codes.values() if len(v) > 1)

    with conn:  # one transaction: the load is all-or-nothing
        conn.execute("DELETE FROM stops")
        conn.execute("DELETE FROM trains")
        conn.execute(
            """INSERT INTO dataset_snapshot
                 (provider, catalogue_url, resource_url, resource_title, data_date,
                  downloaded_at, file_bytes, file_sha256, licence_name, licence_url,
                  attribution, imported_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(file_sha256) DO UPDATE SET imported_at=excluded.imported_at""",
            (SOURCE["provider"], SOURCE["catalogue_url"], SOURCE["resource_url"],
             SOURCE["resource_title"], SOURCE["data_date"],
             datetime.fromtimestamp(csv_path.stat().st_mtime, timezone.utc).replace(microsecond=0).isoformat(),
             len(data), sha, SOURCE["licence_name"], SOURCE["licence_url"],
             SOURCE["attribution"], now))

        station_rows = []
        for code, counter in station_names.items():
            name = counter.most_common(1)[0][0]
            if code in placed:
                _, lat, lon = placed[code]
                status, qid = "placed", coords[code][0]
            elif code in coords:
                status, qid = "withheld", coords[code][0]
                lat = lon = None
            else:
                status, qid, lat, lon = "unplaced", None, None, None
            station_rows.append((code, name, lat, lon, status,
                                 COORD_SOURCE if qid else None, qid,
                                 COORD_LICENCE if qid else None))
        conn.executemany(
            """INSERT INTO stations (code, name, latitude, longitude, coord_status,
                                     coord_source, coord_source_id, coord_licence)
               VALUES (?,?,?,?,?,?,?,?)
               ON CONFLICT(code) DO UPDATE SET
                 name=excluded.name, latitude=excluded.latitude, longitude=excluded.longitude,
                 coord_status=excluded.coord_status, coord_source=excluded.coord_source,
                 coord_source_id=excluded.coord_source_id, coord_licence=excluded.coord_licence""",
            station_rows)

        conn.executemany(
            """INSERT INTO trains (number, name, origin_code, destination_code, origin_name,
                                   destination_name, stop_count, distance_km, departs_origin,
                                   arrives_destination, duration_minutes, day_count)
               VALUES (:number,:name,:origin_code,:destination_code,:origin_name,
                       :destination_name,:stop_count,:distance_km,:departs_origin,
                       :arrives_destination,:duration_minutes,:day_count)""", trains)
        conn.executemany(
            """INSERT INTO stops (train_number, seq, station_code, arrival_time, departure_time,
                                  arrival_day, departure_day, arrival_minute, departure_minute,
                                  distance_km)
               VALUES (:train,:seq,:code,:arr,:dep,:arr_day,:dep_day,:arr_min,:dep_min,:dist)""",
            stops)

        total_stations = len(station_rows)
        coord_stats = {
            "stations": total_stations,
            "placed": len(placed),
            "withheld": sum(1 for r in station_rows if r[4] == "withheld"),
            "unplaced": sum(1 for r in station_rows if r[4] == "unplaced"),
            "legs_checked": sum(legs.values()) // 2,
            "legs_disagreeing_with_timetable": flagged_legs,
        }
        note = json.dumps({"coords": coord_stats,
                           "withheld_codes": sorted(withheld),
                           "stats": dict(stats)}, ensure_ascii=False)
        run = conn.execute(
            """INSERT INTO import_runs (started_at, finished_at, file_sha256, rows_read,
                                        rows_repaired, rows_rejected, trains_loaded,
                                        stations_loaded, stops_loaded, stations_with_coords, note)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (now, datetime.now(timezone.utc).replace(microsecond=0).isoformat(), sha,
             rows_read, len(repairs), len(rejects), len(trains), total_stations, len(stops),
             len(placed), note)).lastrowid
        conn.executemany(
            "INSERT INTO import_rejects (run_id, line_no, reason, raw) VALUES (?,?,?,?)",
            [(run, ln, reason, raw) for ln, reason, raw in rejects])

    report = {
        "db": str(db_path),
        "file": str(csv_path),
        "file_bytes": len(data),
        "file_sha256": sha,
        "rows_read": rows_read,
        "rows_repaired": len(repairs),
        "repairs": repairs,
        "rows_rejected": len(rejects),
        "rejects": [{"line_no": ln, "reason": r} for ln, r, _ in rejects[:20]],
        "trains_loaded": len(trains),
        "stations_loaded": total_stations,
        "stops_loaded": len(stops),
        "stations_placed": len(placed),
        "stations_withheld": coord_stats["withheld"],
        "stations_unplaced": coord_stats["unplaced"],
        "withheld_codes": sorted(withheld),
        "legs_checked": sum(legs.values()) // 2,
        "legs_disagreeing_with_timetable": flagged_legs,
        "trains_by_day_count": dict(sorted(Counter(t["day_count"] for t in trains).items())),
        "file_stats": dict(stats),
        "import_run_id": run,
    }
    conn.close()
    return report


def main() -> int:
    ap = argparse.ArgumentParser(description="Load the timetable CSV into SQLite")
    ap.add_argument("--csv", default=str(DEFAULT_CSV))
    ap.add_argument("--coords", default=str(DEFAULT_COORDS))
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    report = load(Path(args.csv), Path(args.coords), Path(args.db))
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"database         {report['db']}")
        print(f"source file      {report['file']}  ({report['file_bytes']:,} bytes)")
        print(f"sha256           {report['file_sha256']}")
        print(f"rows read        {report['rows_read']:,}")
        print(f"rows repaired    {report['rows_repaired']}")
        print(f"rows rejected    {report['rows_rejected']}")
        for r in report["rejects"]:
            print(f"   line {r['line_no']}: {r['reason']}")
        print(f"trains           {report['trains_loaded']:,}")
        print(f"stations         {report['stations_loaded']:,}")
        print(f"  coordinates    {report['stations_placed']:,} placed, "
              f"{report['stations_withheld']} withheld (failed the distance check), "
              f"{report['stations_unplaced']} not in Wikidata")
        print(f"stops            {report['stops_loaded']:,}")
        print(f"run spans (days) {report['trains_by_day_count']}")
        print("file observations")
        for k, v in sorted(report["file_stats"].items()):
            print(f"   {k:<48} {v}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
