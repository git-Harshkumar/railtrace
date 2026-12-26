#!/usr/bin/env python3
"""The five-train check: does the built database match TAG 2026 for these trains?

Expected values were read off the TAG 2026 tables and cross-checked against an
independent index (disha.rpunia.com's time-table pages). Times are HH:MM; a stop
where TAG prints only one time is stored as both arrival and departure, so a
missing departure is compared against the arrival and allowed to be equal.

    python3 scripts/check_tag_trains.py [--db PATH]
"""
from __future__ import annotations

import argparse
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = ROOT / "var" / "timetable.db"

EXPECTED = {
    "20801": {
        "runs_on": "Daily",
        "stops": [
            ("Islampur", None, "15:30"), ("Hilsa", None, "15:52"), ("Fatuha", "16:30", "16:32"),
            ("Patna Sahib", None, "16:53"), ("Rajendra Nagar", "17:01", "17:03"),
            ("Patna", "17:23", "17:30"), ("Danapur", "17:48", "17:50"), ("Ara", None, "18:29"),
            ("Buxar", None, "19:23"), ("Pt. Deen Dayal Upadhyaya Jn.", "21:50", "22:00"),
            ("Mirzapur", None, "23:05"), ("Prayagraj", "01:15", "01:20"), ("Kanpur", "04:00", "04:05"),
            ("Etawah", None, "05:43"), ("Firozabad", None, "06:58"), ("Tundla", "07:43", "07:45"),
            ("Aligarh", None, "08:55"), ("New Delhi", "12:00", None),
        ],
        "day2_from": "Prayagraj",
    },
    "12401": {
        "runs_on": "Daily",
        "stops": [
            ("Kota", "17:50", "17:50"), ("Sawai Madhopur", "18:55", "18:57"),
            ("Gangapur City", "19:38", "19:40"), ("Bayana", "20:31", "20:33"),
            ("Bharatpur", "20:58", "21:00"), ("Mathura", "21:38", "21:40"),
            ("Nizamuddin", "23:35", "23:50"), ("Ghaziabad", "00:26", "00:28"),
            ("Meerut City", "01:04", "01:06"), ("Muzaffarnagar", "01:44", "01:46"),
            ("Roorkee", "03:06", "03:08"), ("Haridwar", "03:57", "04:02"),
            ("Dehradun", "05:45", None),
        ],
        "day2_from": "Ghaziabad",
    },
    "12951": {
        "runs_on": "Daily",
        "stops": [
            ("Mumbai Central", None, "17:00"), ("Borivali", None, "17:22"),
            ("Surat", "19:43", "19:48"), ("Vadodara", "21:06", "21:16"),
            ("Ratlam", "00:25", "00:28"), ("Nagda", "01:08", "01:10"),
            ("Kota", "03:15", "03:20"), ("New Delhi", "08:32", "08:32"),
        ],
        "day2_from": "Ratlam",
    },
    "22436": {
        "runs_on": "Except Th",
        "stops": [
            ("New Delhi", None, "06:00"), ("Kanpur", "10:08", "10:10"),
            ("Prayagraj", "12:08", "12:10"), ("Varanasi", "14:00", None),
        ],
        "day2_from": None,
    },
    "12301": {
        "runs_on": "Except Su",
        "stops": [
            ("Howrah", None, "16:50"), ("Asansol", "18:47", "18:49"), ("Dhanbad", None, "20:00"),
            ("Parasnath", None, "20:32"), ("Gaya", "22:32", "22:35"),
            ("Pt. Deen Dayal Upadhyaya Jn.", "00:40", "00:50"),
            ("Prayagraj", "02:43", "02:45"), ("Kanpur", "04:50", "04:55"),
            ("New Delhi", "10:05", "10:05"),
        ],
        "day2_from": "Pt. Deen Dayal Upadhyaya Jn.",
    },
}


def norm(s: str) -> str:
    return "".join(ch for ch in s.upper() if ch.isalnum())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(DEFAULT_DB))
    args = ap.parse_args()
    conn = sqlite3.connect(f"file:{args.db}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    failures = 0
    for number, want in EXPECTED.items():
        t = conn.execute("SELECT * FROM trains WHERE number = ?", (number,)).fetchone()
        if t is None:
            print(f"FAIL {number}: not in the database")
            failures += 1
            continue
        rows = conn.execute(
            """SELECT s.*, st.name AS station_name FROM stops s
               JOIN stations st ON st.code = s.station_code
               WHERE s.train_number = ? ORDER BY s.seq""", (number,)).fetchall()
        problems = []
        if (t["running_days"] or "") != want["runs_on"]:
            problems.append(f"runs_on {t['running_days']!r} != {want['runs_on']!r}")
        if len(rows) != len(want["stops"]):
            problems.append(f"{len(rows)} stops != {len(want['stops'])}")
        for row, (name, arr, dep) in zip(rows, want["stops"]):
            got_name = row["station_name"]
            # The book's station index abbreviates some long names, so compare the
            # first 12 normalised characters rather than demanding the full string.
            if norm(got_name)[:12] != norm(name)[:12] and norm(name)[:12] not in norm(got_name):
                problems.append(f"stop {row['seq']}: {got_name!r} != {name!r}")
            got_arr = (row["arrival_time"] or "")[:5] or None
            got_dep = (row["departure_time"] or "")[:5] or None
            if arr and got_arr != arr:
                problems.append(f"{name}: arrival {got_arr} != {arr}")
            if dep and got_dep != dep:
                problems.append(f"{name}: departure {got_dep} != {dep}")
        if want["day2_from"]:
            for row in rows:
                if norm(row["station_name"])[:12] == norm(want["day2_from"])[:12]:
                    if row["journey_day"] != 2:
                        problems.append(
                            f"{want['day2_from']}: journey_day {row['journey_day']} != 2")
                    break
            else:
                problems.append(f"{want['day2_from']} not found")
        status = "PASS" if not problems else "FAIL"
        if problems:
            failures += 1
        print(f"{status} {number} {t['name']}: {len(rows)} stops, runs {t['running_days']}, "
              f"{t['distance_km']} km from coordinates")
        for p in problems:
            print(f"     - {p}")
    print(f"\n{len(EXPECTED) - failures}/{len(EXPECTED)} trains match")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
