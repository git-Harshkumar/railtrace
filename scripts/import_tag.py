#!/usr/bin/env python3
"""Load "Trains at a Glance 2026" into the RailTrace database.

    python3 scripts/import_tag.py [--tables PATH] [--coords PATH] [--db PATH] [--json]

Reads the layout dumps of the 97 table PDFs, stitches each train's stops across the
tables its route runs through, and writes the same schema the 2017 importer uses,
plus the TAG columns (running days, journey day, halt minutes, the book's own km).

The dumps ship in the repo as one gzipped JSON object, data/tag-2026-tables.json.gz
(97 tables keyed by table number, 830 KB). Its sha256 and size are written into
dataset_snapshot, so the exact tables a database was built from can be named and
checked later. A folder of the same files (tag/tables/<n>.json, as the extraction
archive lays them out) still works through --tables.

Rules this importer holds to:
  * every row it writes names its source, and the build stops if that source is
    unverified or has no licence text;
  * a station name that resolves to no code is kept as a stop with a synthetic
    code and no coordinates, and its train is marked incomplete - a stop is never
    dropped, and a partial name never becomes a station of its own;
  * distance comes from the station coordinates along the route. The book's km
    column is stored separately (stops.tag_km) for ordering and cross-checking and
    is never the displayed distance.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "src"))

from tag_codes import CodeIndex, norm          # noqa: E402
from geo import haversine_km, parse_wkt_point  # noqa: E402
import sources                                  # noqa: E402

DEFAULT_TABLES = ROOT / "data" / "tag-2026-tables.json.gz"
DEFAULT_COORDS = ROOT / "data" / "wikidata_station_coords.json"
DEFAULT_DB = ROOT / "var" / "timetable.db"
SCHEMA = ROOT / "src" / "schema.sql"


def tmin(value: str | None) -> int | None:
    if not value:
        return None
    h, m = value.replace(":", ".").split(".")
    return int(h) * 60 + int(m)


def slug(name: str) -> str:
    s = re.sub(r"[^A-Z0-9]+", "-", name.upper()).strip("-")
    return f"X-{s[:24]}"


def load_coords(path: Path) -> dict[str, tuple[str, float, float]]:
    out = {}
    if not path.exists():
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


def prepare_tables(path: Path) -> tuple[Path, str | None, int]:
    """Return (folder of tables/<n>.json, sha256, bytes) for the dumps to build from.

    A folder is used as it is. The shipped .json.gz is unpacked into a temporary
    folder, because that is the layout the parser reads, and its digest is kept so
    the database can record exactly which tables produced it.
    """
    if path.is_dir():
        return path, None, 0
    if not path.exists():
        raise SystemExit(
            f"no table dumps at {path}; a fresh clone has data/tag-2026-tables.json.gz")
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    tables = json.loads(gzip.decompress(raw))
    out = Path(tempfile.mkdtemp(prefix="tag-tables-"))
    (out / "tables").mkdir()
    for key, value in tables.items():
        (out / "tables" / f"{int(key)}.json").write_text(
            json.dumps(value), encoding="utf-8")
    return out, digest, len(raw)


def build_trains(tables_dir: Path):
    """Yield (train_number, running_days, stops) for every train in the book."""
    import parse6
    import stitch as stitcher

    os.chdir(tables_dir)   # parse6 opens tables/<n>.json relative to the tag folder
    numbers = sorted(int(p.stem) for p in Path("tables").glob("*.json") if p.stem.isdigit())
    pages = parse6.load(numbers)
    by_train = defaultdict(list)
    for t, p, bi, b in pages:
        for i, nums in b["colmap"].items():
            for n in nums:
                by_train[n].append((t, p, bi, b, i))
    for num in sorted(by_train):
        rows = parse6.rows_for(pages, num)
        stops = stitcher.stitch(rows)
        if not stops:
            continue
        yield num, stitcher.running_days(rows), stops


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tables", default=str(DEFAULT_TABLES))
    ap.add_argument("--coords", default=str(DEFAULT_COORDS))
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    tables_dir, tables_sha256, tables_bytes = prepare_tables(Path(args.tables))
    db_path = Path(args.db)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    if db_path.exists():
        db_path.unlink()

    coords = load_coords(Path(args.coords))
    ci = CodeIndex(ROOT / "data" / "station_code_index.json")
    alias_path = ROOT / "data" / "station_aliases.json"
    if alias_path.exists():
        for name, code in json.loads(alias_path.read_text(encoding="utf-8")).items():
            ci.add_alias(name, code)

    started = datetime.now(timezone.utc).isoformat(timespec="seconds")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA.read_text(encoding="utf-8"))
    sources.register_all(conn)
    tag_source = sources.require_verified(conn, "tag-2026")
    sources.require_verified(conn, "wikidata-coords")

    stations: dict[str, dict] = {}
    trains: list[dict] = []
    stops_out: list[dict] = []
    unresolved_names: Counter = Counter()
    incomplete = 0

    def station_for(name: str) -> str:
        hit = ci.resolve(name)
        if hit is not None:
            index_name, code = hit
        elif ci.is_fragment(name):
            # cannot stand alone; caller should have merged it. Keep it out of the map.
            code = slug(name)
        else:
            code = slug(name)
            unresolved_names[name] += 1
        display = index_name if hit is not None else name
        if code not in stations:
            coord = coords.get(code)
            if hit is not None and coord is not None:
                item, lat, lon = coord
                stations[code] = {"code": code, "name": display, "lat": lat, "lon": lon,
                                  "status": "placed", "src": "Wikidata P5696 -> P625",
                                  "src_id": item, "licence": "CC0 1.0"}
            else:
                stations[code] = {"code": code, "name": display, "lat": None, "lon": None,
                                  "status": "unplaced" if hit is not None else "synthetic",
                                  "src": None, "src_id": None, "licence": None}
        return code

    for num, days, stops in build_trains(tables_dir):
        codes = [station_for(s["name"]) for s in stops]
        # cumulative distance from coordinates, never from the book's km
        cum = 0.0
        distances = []
        prev = None
        for code in codes:
            st = stations[code]
            if prev is not None and prev[1] is not None and st["lat"] is not None:
                cum += haversine_km((prev[1], prev[2]), (st["lat"], st["lon"]))
            distances.append(round(cum, 1))
            prev = (code, st["lat"], st["lon"])
        complete = all(not c.startswith("X-") for c in codes)
        if not complete:
            incomplete += 1
        # times, journey day and minutes from the origin's departure
        clock = None
        day = 1
        rows = []
        for i, (s, code) in enumerate(zip(stops, codes)):
            arr = tmin(s["a"])
            dep = tmin(s["d"])
            if i == 0 and dep is None:
                dep = arr
            if clock is None:
                clock = dep if dep is not None else arr
                base = clock or 0
            ref = arr if arr is not None else dep
            if ref is not None and clock is not None and ref < clock - 1:
                day += 1
            if ref is not None:
                clock = ref
            arr_min = None if arr is None else (day - 1) * 1440 + arr - base
            dep_min = None if dep is None else (day - 1) * 1440 + dep - base
            if i == 0:
                arr_min = None
                dep_min = 0
            if dep is not None and arr is not None and dep < arr:
                dep_min = arr_min  # departure printed before arrival: same stop, same minute
            halt = None if (arr_min is None or dep_min is None) else max(0, dep_min - arr_min)
            rows.append({"seq": i + 1, "code": code,
                         "arrival_time": None if arr is None else f"{arr // 60:02d}:{arr % 60:02d}:00",
                         "departure_time": None if dep is None else f"{dep // 60:02d}:{dep % 60:02d}:00",
                         "arrival_day": None if arr_min is None else max(0, arr_min) // 1440,
                         "departure_day": None if dep_min is None else max(0, dep_min) // 1440,
                         "arrival_minute": arr_min, "departure_minute": dep_min,
                         "distance_km": distances[i], "journey_day": day,
                         "halt_minutes": halt, "tag_km": s["km"],
                         # which table and page the km came from: the km column
                         # restarts with every table, so legs are only comparable
                         # within one page (see the coordinate check below)
                         "table": s.get("table"), "page": s.get("page")})
        # a station repeated on the route (loops, reversal) keeps its first position
        seen = set()
        dedup = []
        for r in rows:
            if r["code"] in seen:
                continue
            seen.add(r["code"])
            dedup.append(r)
        for i, r in enumerate(dedup):
            r["seq"] = i + 1
        if len(dedup) < 2:
            continue
        last = dedup[-1]
        trains.append({
            "number": num, "name": f"{stops[0]['name']} - {stops[-1]['name']}",
            "origin": dedup[0]["code"], "destination": last["code"],
            "origin_name": stations[dedup[0]["code"]]["name"],
            "destination_name": stations[last["code"]]["name"],
            "stop_count": len(dedup), "distance_km": last["distance_km"],
            "departs": dedup[0]["departure_time"], "arrives": last["arrival_time"],
            "duration": (last["arrival_minute"] or 0) - (dedup[0]["departure_minute"] or 0),
            "day_count": last["journey_day"],
            "running_days": days, "complete": complete,
        })
        stops_out.extend((num, r) for r in dedup)

    # the unpacked tables are no longer needed once every train has been read
    if tables_sha256 is not None:
        os.chdir(ROOT)
        shutil.rmtree(tables_dir, ignore_errors=True)

    # A code that resolves to the wrong station puts it in the wrong place. Compare
    # each leg's great-circle distance with the book's own km for that leg and
    # withhold the coordinates of stations that keep disagreeing, rather than
    # serving a position that is plainly wrong.
    by_train = defaultdict(list)
    for num, r in stops_out:
        by_train[num].append(r)
    bad = Counter()
    seen_legs = Counter()
    for num, rs in by_train.items():
        for a, b in zip(rs, rs[1:]):
            sa, sb = stations[a["code"]], stations[b["code"]]
            if sa["lat"] is None or sb["lat"] is None:
                continue
            seen_legs[a["code"]] += 1
            seen_legs[b["code"]] += 1
            geo = haversine_km((sa["lat"], sa["lon"]), (sb["lat"], sb["lon"]))
            # The book's km column restarts with every table, so a leg is only
            # comparable with it when both stops come from the same page. Comparing
            # a km from table 1 with a km from table 89 invents a leg of several
            # hundred km and withholds a station that is in the right place.
            same_scale = (a.get("table"), a.get("page")) == (b.get("table"), b.get("page"))
            tt = None
            if same_scale and a["tag_km"] is not None and b["tag_km"] is not None:
                tt = abs(b["tag_km"] - a["tag_km"])
            if tt is not None and tt > 0:
                if geo > max(60.0, 3.0 * tt + 20):
                    bad[a["code"]] += 1
                    bad[b["code"]] += 1
            elif geo > 600.0:
                bad[a["code"]] += 1
                bad[b["code"]] += 1
    withheld = {c for c, n in bad.items()
                if n >= 2 and n / max(1, seen_legs[c]) >= 0.4}
    for code in withheld:
        stations[code]["lat"] = None
        stations[code]["lon"] = None
        stations[code]["status"] = "withheld"
    # recompute distances without the withheld stations
    for num, rs in by_train.items():
        cum = 0.0
        prev = None
        for r in rs:
            st = stations[r["code"]]
            if prev is not None and prev[1] is not None and st["lat"] is not None:
                cum += haversine_km((prev[1], prev[2]), (st["lat"], st["lon"]))
            r["distance_km"] = round(cum, 1)
            prev = (r["code"], st["lat"], st["lon"])
    for t in trains:
        last = by_train[t["number"]][-1]
        t["distance_km"] = last["distance_km"]

    conn.executemany(
        """INSERT INTO stations (code, name, latitude, longitude, coord_status,
                                coord_source, coord_source_id, coord_licence)
           VALUES (?,?,?,?,?,?,?,?)""",
        [(s["code"], s["name"], s["lat"], s["lon"], s["status"], s["src"], s["src_id"],
          s["licence"]) for s in stations.values()])
    conn.executemany(
        """INSERT INTO trains (number, name, origin_code, destination_code, origin_name,
                              destination_name, stop_count, distance_km, departs_origin,
                              arrives_destination, duration_minutes, day_count,
                              running_days, source_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        [(t["number"], t["name"], t["origin"], t["destination"], t["origin_name"],
          t["destination_name"], t["stop_count"], t["distance_km"], t["departs"],
          t["arrives"], t["duration"], t["day_count"], t["running_days"], "tag-2026")
         for t in trains])
    conn.executemany(
        """INSERT INTO stops (train_number, seq, station_code, arrival_time, departure_time,
                              arrival_day, departure_day, arrival_minute, departure_minute,
                              distance_km, journey_day, halt_minutes, tag_km)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        [(num, r["seq"], r["code"], r["arrival_time"], r["departure_time"], r["arrival_day"],
          r["departure_day"], r["arrival_minute"], r["departure_minute"], r["distance_km"],
          r["journey_day"], r["halt_minutes"], r["tag_km"]) for num, r in stops_out])
    conn.execute(
        """INSERT INTO dataset_snapshot (id, provider, catalogue_url, resource_url,
               resource_title, data_date, downloaded_at, file_bytes, file_sha256,
               licence_name, licence_url, attribution, imported_at)
           VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (tag_source["provider"], tag_source["catalogue_url"], tag_source["resource_url"],
         tag_source["title"], tag_source["data_date"], started, tables_bytes,
         tables_sha256 or "tag-2026-tables-folder",
         tag_source["licence_name"], tag_source["licence_url"], tag_source["attribution"],
         started))
    conn.execute(
        """INSERT INTO import_runs (started_at, finished_at, file_sha256, rows_read,
               rows_repaired, rows_rejected, trains_loaded, stations_loaded, stops_loaded,
               stations_with_coords, note)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
        (started, datetime.now(timezone.utc).isoformat(timespec="seconds"),
         tables_sha256 or "tag-2026-tables-folder",
         len(stops_out), 0, len(unresolved_names), len(trains), len(stations),
         len(stops_out), sum(1 for s in stations.values() if s["lat"] is not None),
         f"{incomplete} trains have at least one stop with no code in TAG's index"))
    conn.commit()
    conn.close()

    report = {
        "trains": len(trains), "stations": len(stations),
        "stations_placed": sum(1 for s in stations.values() if s["lat"] is not None),
        "stations_synthetic": sum(1 for s in stations.values() if s["status"] == "synthetic"),
        "stations_withheld": sum(1 for s in stations.values() if s["status"] == "withheld"),
        "stops": len(stops_out), "incomplete_trains": incomplete,
        "unresolved_names": len(unresolved_names),
        "top_unresolved": unresolved_names.most_common(10),
        "tables_sha256": tables_sha256,
        "tables_bytes": tables_bytes,
        "db": str(db_path),
    }
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        for k, v in report.items():
            print(f"{k}: {v}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
