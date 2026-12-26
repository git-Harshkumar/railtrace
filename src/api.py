#!/usr/bin/env python3
"""Read-only JSON API over the timetable database.

    python3 -m uvicorn src.api:app --reload      (from the project root)

Everything is served from SQLite: the dataset is a fixed snapshot, so there is
nothing to write and no reason to keep a connection pool.
"""
from __future__ import annotations

import os
import re
import sqlite3
import sys
from pathlib import Path
from typing import Any

# allow "uvicorn src.api:app" from the project root as well as running the file
sys.path.insert(0, str(Path(__file__).resolve().parent))

from fastapi import FastAPI, Query
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from position import compute_position, parse_clock

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = Path(os.environ.get("RAIL_DB", ROOT / "var" / "timetable.db"))
UI_DIR = ROOT / "ui"

app = FastAPI(
    title="Train timetable API",
    version="0.1.0",
    description=(
        "Unofficial timetable API built on the Ministry of Railways open dataset "
        "'Indian Railways Train Time Table', resource dated 01.11.2017, published on "
        "data.gov.in under the Government Open Data Licence - India (GODL). "
        "It is a 2017 snapshot: it is not live running information and it is not "
        "connected to Indian Railways or IRCTC."
    ),
)


# ------------------------------------------------------------------ plumbing

def connect() -> sqlite3.Connection:
    if not DB_PATH.exists():
        raise RuntimeError(f"database not found at {DB_PATH}; run src/import_data.py first")
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _col(row: Any, name: str, default: Any = None) -> Any:
    """Read a column that older databases may not have yet."""
    try:
        return row[name]
    except (IndexError, KeyError):
        return default


def _dataset(conn: sqlite3.Connection) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM dataset_snapshot ORDER BY id DESC LIMIT 1").fetchone()
    if row is None:
        return {"label": "the loaded timetable", "data_date": None, "provider": None, "title": None}
    date = row["data_date"]
    label = f"the timetable effective {date}" if date else "the loaded timetable"
    return {"label": label, "data_date": date, "provider": row["provider"],
            "title": row["resource_title"]}


def error(status: int, code: str, message: str, **extra: Any) -> JSONResponse:
    body: dict[str, Any] = {"code": code, "message": message}
    body.update(extra)
    return JSONResponse(status_code=status, content={"error": body})


def hhmm(value: str | None) -> str | None:
    return value[:5] if value else None


def hhmm_from_minutes(minutes: int | None) -> str | None:
    if minutes is None:
        return None
    m = minutes % 1440
    return f"{m // 60:02d}:{m % 60:02d}"


def duration_text(minutes: int | None) -> str | None:
    if minutes is None:
        return None
    return f"{minutes // 60}h{minutes % 60:02d}m"


_TRAINS: list[dict[str, Any]] | None = None


def _train_index() -> list[dict[str, Any]]:
    """Every train, in memory: 11k rows, so searching in Python is simpler than SQL."""
    global _TRAINS
    if _TRAINS is None:
        conn = connect()
        try:
            _TRAINS = [dict(r) for r in conn.execute(
                """SELECT number, name, origin_code, origin_name, destination_code,
                          destination_name FROM trains""")]
        finally:
            conn.close()
    return _TRAINS


def _match_score(train: dict[str, Any], needle: str, tokens: list[str]) -> int | None:
    number, name = train["number"], train["name"]
    if number == needle:
        return 0
    if number.startswith(needle):
        return 1
    name_tokens = [t for t in re.split(r"[^A-Z0-9]+", name) if t]

    def token_hit(tok: str) -> bool:
        for nt in name_tokens:
            if nt.startswith(tok):
                return True
            # the dataset truncates names, so a word in the name may be only the
            # start of the word the user typed ("RAJDH" for "rajdhani")
            if len(nt) >= 4 and tok.startswith(nt):
                return True
        return False

    if len(needle) >= 2 and tokens and all(token_hit(tok) for tok in tokens):
        return 2
    if len(needle) >= 3 and needle in name:
        return 3
    return None


# ------------------------------------------------------------------ models

class StationRef(BaseModel):
    code: str
    name: str


class StopOut(BaseModel):
    seq: int
    station_code: str
    station_name: str
    latitude: float | None = None
    longitude: float | None = None
    arrival: str | None = Field(None, description='"HH:MM", null where the train does not arrive (first stop)')
    departure: str | None = Field(None, description='"HH:MM", null where the train does not depart (last stop)')
    arrival_day: int | None = Field(None, description="day of the run, 1-based")
    departure_day: int | None = None
    arrival_minute: int | None = Field(None, description="minutes from the origin departure, for route drawing")
    departure_minute: int | None = None
    halt_minutes: int | None = None
    distance_km: float


class TrainOut(BaseModel):
    number: str
    name: str
    origin: StationRef
    destination: StationRef
    stop_count: int
    distance_km: float
    duration_minutes: int | None
    duration: str | None
    day_count: int
    runs_on: str | None = Field(None, description="the book's running-days cell, e.g. 'Daily' or 'Except Th'")
    source: str | None = Field(None, description="which dataset this row came from")
    snapshot_date: str | None = Field(None, description="the timetable's effective date")


class TrainDetail(TrainOut):
    stops: list[StopOut]


class BetweenTrain(BaseModel):
    number: str
    name: str
    origin: StationRef
    destination: StationRef
    departure: str
    departure_day: int
    arrival: str
    arrival_day: int
    duration_minutes: int
    duration: str
    stops_between: int
    distance_km: float


class BetweenOut(BaseModel):
    from_station: StationRef
    to_station: StationRef
    count: int = Field(description="how many trains run from A to B in this snapshot")
    returned: int = Field(description="how many are in this response (limit)")
    trains: list[BetweenTrain]


class StationTrain(BaseModel):
    number: str
    name: str
    seq: int
    arrival: str | None
    departure: str | None
    arrival_day: int | None
    departure_day: int | None
    is_origin: bool
    is_destination: bool
    origin: StationRef
    destination: StationRef


class StationDetail(BaseModel):
    code: str
    name: str
    latitude: float | None
    longitude: float | None
    coordinates_status: str = Field(description="placed | withheld | unplaced")
    coordinates_from: str | None
    coordinates_source_id: str | None
    train_count: int
    trains: list[StationTrain]


class StationList(BaseModel):
    query: str
    count: int
    stations: list[StationRef]


class SearchHit(BaseModel):
    number: str
    name: str
    origin: StationRef
    destination: StationRef
    matched_on: str


class SearchOut(BaseModel):
    query: str
    count: int
    results: list[SearchHit]
    message: str | None = None


class Meta(BaseModel):
    provider: str
    catalogue_url: str
    resource_url: str
    resource_title: str
    data_date: str
    file_sha256: str
    file_bytes: int
    licence_name: str
    licence_url: str
    attribution: str
    trains: int
    stations: int
    stations_with_coordinates: int
    stations_withheld: int
    stations_without_coordinates: int
    stops: int


# ------------------------------------------------------------------ endpoints

@app.get("/", include_in_schema=False)
def index() -> Any:
    if UI_DIR.exists():
        return RedirectResponse("/ui/")
    return _index_json()


def _index_json() -> dict[str, Any]:
    snap = _snapshot()
    return {
        "service": "Train timetable API (unofficial)",
        "data_date": snap["data_date"],
        "attribution": snap["attribution"],
        "endpoints": {
            "GET /trains/{number}": "one train with its full route and timings",
            "GET /trains/{number}/position?at=HH:MM&delay_minutes=N":
                "where the schedule puts the train, with the next station and ETAs",
            "GET /between?from=CODE&to=CODE": "trains that stop at both, in that order",
            "GET /stations/{code}": "one station and the trains that stop there",
            "GET /stations?q=text": "station code and name lookup",
            "GET /search?q=text": "search train names and numbers",
            "GET /meta": "dataset snapshot, licence and counts",
        },
    }


@app.get("/api", include_in_schema=False)
def api_index() -> dict[str, Any]:
    return _index_json()


@app.get("/health")
def health() -> dict[str, Any]:
    conn = connect()
    try:
        trains = conn.execute("SELECT count(*) FROM trains").fetchone()[0]
    finally:
        conn.close()
    return {"status": "ok", "trains": trains}


def _snapshot() -> dict[str, Any]:
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM dataset_snapshot ORDER BY id DESC LIMIT 1").fetchone()
        if row is None:
            raise RuntimeError("no dataset snapshot loaded")
        counts = {
            "trains": conn.execute("SELECT count(*) FROM trains").fetchone()[0],
            "stations": conn.execute("SELECT count(*) FROM stations").fetchone()[0],
            "stations_with_coordinates": conn.execute(
                "SELECT count(*) FROM stations WHERE latitude IS NOT NULL").fetchone()[0],
            "stations_withheld": conn.execute(
                "SELECT count(*) FROM stations WHERE coord_status = 'withheld'").fetchone()[0],
            "stations_without_coordinates": conn.execute(
                "SELECT count(*) FROM stations WHERE latitude IS NULL").fetchone()[0],
            "stops": conn.execute("SELECT count(*) FROM stops").fetchone()[0],
        }
    finally:
        conn.close()
    return {**{k: row[k] for k in row.keys()}, **counts}


@app.get("/meta", response_model=Meta)
def meta() -> Any:
    return _snapshot()


def _station_or_error(conn: sqlite3.Connection, code: str, field: str) -> tuple[sqlite3.Row | None, JSONResponse | None]:
    code = code.strip().upper()
    row = conn.execute("SELECT * FROM stations WHERE code = ?", (code,)).fetchone()
    if row is not None:
        return row, None
    near = conn.execute(
        """SELECT code, name FROM stations
           WHERE code LIKE ? OR name LIKE ?
           ORDER BY length(code), code LIMIT 5""",
        (f"{code}%", f"%{code}%")).fetchall()
    return None, error(
        404, "station_not_found",
        f"No station with code {code!r} in the 1 November 2017 timetable.",
        field=field, code_asked=code,
        suggestions=[{"code": r["code"], "name": r["name"]} for r in near])


@app.get("/trains/{number}", response_model=TrainDetail,
         responses={404: {"description": "no train with that number"}})
def train(number: str) -> Any:
    conn = connect()
    try:
        t = conn.execute("SELECT * FROM trains WHERE number = ?", (number.strip().upper(),)).fetchone()
        if t is None:
            ds = _dataset(conn)
            near = conn.execute(
                "SELECT number, name FROM trains WHERE number LIKE ? ORDER BY length(number), number LIMIT 5",
                (f"{number.strip()}%",)).fetchall()
            return error(404, "train_not_found",
                         f"No train numbered {number!r} in {ds['label']}.",
                         number_asked=number, dataset=ds["label"],
                         suggestions=[{"number": r["number"], "name": r["name"]} for r in near])
        rows = conn.execute(
            """SELECT s.*, st.name AS station_name, st.latitude, st.longitude
               FROM stops s JOIN stations st ON st.code = s.station_code
               WHERE s.train_number = ? ORDER BY s.seq""", (t["number"],)).fetchall()
    finally:
        conn.close()
    stops = []
    for r in rows:
        halt = None
        if r["arrival_minute"] is not None and r["departure_minute"] is not None:
            halt = r["departure_minute"] - r["arrival_minute"]
        stops.append(StopOut(
            seq=r["seq"], station_code=r["station_code"], station_name=r["station_name"],
            latitude=r["latitude"], longitude=r["longitude"],
            arrival=hhmm(r["arrival_time"]), departure=hhmm(r["departure_time"]),
            arrival_day=None if r["arrival_day"] is None else r["arrival_day"] + 1,
            departure_day=None if r["departure_day"] is None else r["departure_day"] + 1,
            arrival_minute=r["arrival_minute"], departure_minute=r["departure_minute"],
            halt_minutes=halt, distance_km=r["distance_km"]))
    conn = connect()
    try:
        ds = _dataset(conn)
    finally:
        conn.close()
    return TrainDetail(
        number=t["number"], name=t["name"],
        origin=StationRef(code=t["origin_code"], name=t["origin_name"]),
        destination=StationRef(code=t["destination_code"], name=t["destination_name"]),
        stop_count=t["stop_count"], distance_km=t["distance_km"],
        duration_minutes=t["duration_minutes"], duration=duration_text(t["duration_minutes"]),
        day_count=t["day_count"], stops=stops,
        runs_on=_col(t, "running_days"), source=ds.get("title"), snapshot_date=ds["data_date"])


@app.get("/trains/{number}/position",
         responses={404: {"description": "no train with that number"}})
def train_position(
    number: str,
    at: str | None = Query(None, description="HH:MM or an ISO timestamp; default is now in IST"),
    delay_minutes: int = Query(0, ge=-240, le=1440,
                               description="how many minutes late the train is; negative is early"),
) -> Any:
    """Where the schedule puts the train right now (or at `at`), with the next
    station, its scheduled and expected arrival, and the distance still to run.

    Nothing is stored: the position is interpolated along the current leg using
    the timetable's own distance column. This is a scheduled position, not live
    running information.
    """
    conn = connect()
    try:
        t = conn.execute("SELECT * FROM trains WHERE number = ?",
                         (number.strip().upper(),)).fetchone()
        if t is None:
            ds = _dataset(conn)
            return error(404, "train_not_found",
                         f"No train numbered {number!r} in {ds['label']}.",
                         number_asked=number, dataset=ds["label"])
        rows = conn.execute(
            """SELECT s.seq, s.station_code, st.name AS station_name, st.latitude, st.longitude,
                      s.arrival_minute, s.departure_minute, s.distance_km
               FROM stops s JOIN stations st ON st.code = s.station_code
               WHERE s.train_number = ? ORDER BY s.seq""", (t["number"],)).fetchall()
    finally:
        conn.close()
    payload = compute_position([dict(r) for r in rows], t["departs_origin"],
                               delay_minutes, parse_clock(at),
                               running_days=_col(t, "running_days"))
    payload["train"] = {
        "number": t["number"], "name": t["name"],
        "origin": {"code": t["origin_code"], "name": t["origin_name"]},
        "destination": {"code": t["destination_code"], "name": t["destination_name"]},
        "departs_origin": hhmm(t["departs_origin"]),
        "arrives_destination": hhmm(t["arrives_destination"]),
    }
    conn = connect()
    try:
        ds = _dataset(conn)
    finally:
        conn.close()
    payload["runs_on"] = _col(t, "running_days")
    payload["source"] = f"scheduled position from {ds['label']}; not live running information"
    return payload


@app.get("/between", response_model=BetweenOut,
         responses={404: {"description": "unknown station, or no train runs between them"}})
def between(
    from_: str = Query(..., alias="from", description="station code, e.g. NDLS"),
    to: str = Query(..., description="station code, e.g. BCT"),
    limit: int = Query(50, ge=1, le=500),
) -> Any:
    conn = connect()
    try:
        a, err = _station_or_error(conn, from_, "from")
        if err:
            return err
        b, err = _station_or_error(conn, to, "to")
        if err:
            return err
        if a["code"] == b["code"]:
            return error(400, "same_station",
                         "from and to are the same station; a train cannot run between a "
                         "station and itself.", station=StationRef(code=a["code"], name=a["name"]).model_dump())
        rows = conn.execute(
            """SELECT t.number, t.name, t.origin_code, t.origin_name, t.destination_code,
                      t.destination_name,
                      f.departure_time, f.departure_day, f.departure_minute, f.distance_km AS from_km,
                      g.arrival_time, g.arrival_day, g.arrival_minute, g.distance_km AS to_km,
                      g.seq - f.seq - 1 AS stops_between
               FROM stops f
               JOIN stops g ON g.train_number = f.train_number
                            AND g.station_code = ? AND g.seq > f.seq
               JOIN trains t ON t.number = f.train_number
               WHERE f.station_code = ?
               ORDER BY f.departure_minute, t.number
               LIMIT ?""", (b["code"], a["code"], limit)).fetchall()
        total = conn.execute(
            """SELECT count(*) FROM stops f
               JOIN stops g ON g.train_number = f.train_number
                            AND g.station_code = ? AND g.seq > f.seq
               WHERE f.station_code = ?""", (b["code"], a["code"])).fetchone()[0]
    finally:
        conn.close()
    if not rows:
        return error(
            404, "no_trains_between_stations",
            f"No train in the 1 November 2017 timetable runs from {a['code']} to {b['code']}. "
            "This is a fixed 2017 snapshot, and direction matters: a train listed the other way "
            "round does not count. A route may also simply have no through train.",
            from_station=StationRef(code=a["code"], name=a["name"]).model_dump(),
            to_station=StationRef(code=b["code"], name=b["name"]).model_dump())
    trains = []
    for r in rows:
        minutes = None
        if r["departure_minute"] is not None and r["arrival_minute"] is not None:
            minutes = r["arrival_minute"] - r["departure_minute"]
        trains.append(BetweenTrain(
            number=r["number"], name=r["name"],
            origin=StationRef(code=r["origin_code"], name=r["origin_name"]),
            destination=StationRef(code=r["destination_code"], name=r["destination_name"]),
            departure=hhmm(r["departure_time"]) or hhmm_from_minutes(r["departure_minute"]),
            departure_day=(r["departure_day"] or 0) + 1,
            arrival=hhmm(r["arrival_time"]) or hhmm_from_minutes(r["arrival_minute"]),
            arrival_day=(r["arrival_day"] or 0) + 1,
            duration_minutes=minutes, duration=duration_text(minutes),
            stops_between=r["stops_between"],
            distance_km=round((r["to_km"] or 0) - (r["from_km"] or 0), 1)))
    return BetweenOut(
        from_station=StationRef(code=a["code"], name=a["name"]),
        to_station=StationRef(code=b["code"], name=b["name"]),
        count=total, returned=len(trains), trains=trains)


@app.get("/stations", response_model=StationList)
def station_search(q: str = Query(..., min_length=1, description="code or part of a name"),
                   limit: int = Query(20, ge=1, le=100)) -> Any:
    conn = connect()
    try:
        rows = conn.execute(
            """SELECT code, name FROM stations
               WHERE code LIKE ? OR name LIKE ?
               ORDER BY CASE WHEN code = ? THEN 0 WHEN code LIKE ? THEN 1 ELSE 2 END,
                        length(name), name
               LIMIT ?""",
            (f"%{q.upper()}%", f"%{q.upper()}%", q.upper(), f"{q.upper()}%", limit)).fetchall()
    finally:
        conn.close()
    return StationList(query=q, count=len(rows),
                       stations=[StationRef(code=r["code"], name=r["name"]) for r in rows])


@app.get("/stations/{code}", response_model=StationDetail,
         responses={404: {"description": "no station with that code"}})
def station(code: str, limit: int = Query(200, ge=1, le=1000)) -> Any:
    conn = connect()
    try:
        st, err = _station_or_error(conn, code, "code")
        if err:
            return err
        total = conn.execute("SELECT count(*) FROM stops WHERE station_code = ?",
                             (st["code"],)).fetchone()[0]
        rows = conn.execute(
            """SELECT s.seq, s.arrival_time, s.departure_time, s.arrival_day, s.departure_day,
                      s.arrival_minute, s.departure_minute,
                      t.number, t.name, t.stop_count, t.origin_code, t.origin_name,
                      t.destination_code, t.destination_name
               FROM stops s JOIN trains t ON t.number = s.train_number
               WHERE s.station_code = ?
               ORDER BY COALESCE(s.departure_minute, s.arrival_minute), t.number
               LIMIT ?""", (st["code"], limit)).fetchall()
    finally:
        conn.close()
    trains = [StationTrain(
        number=r["number"], name=r["name"], seq=r["seq"],
        arrival=hhmm(r["arrival_time"]), departure=hhmm(r["departure_time"]),
        arrival_day=None if r["arrival_day"] is None else r["arrival_day"] + 1,
        departure_day=None if r["departure_day"] is None else r["departure_day"] + 1,
        is_origin=r["seq"] == 1, is_destination=r["seq"] == r["stop_count"],
        origin=StationRef(code=r["origin_code"], name=r["origin_name"]),
        destination=StationRef(code=r["destination_code"], name=r["destination_name"]),
    ) for r in rows]
    return StationDetail(code=st["code"], name=st["name"], latitude=st["latitude"],
                         longitude=st["longitude"], coordinates_status=st["coord_status"],
                         coordinates_from=st["coord_source"],
                         coordinates_source_id=st["coord_source_id"],
                         train_count=total, trains=trains)


@app.get("/search", response_model=SearchOut)
def search(q: str = Query(..., min_length=1, description="train number or part of a train name"),
           limit: int = Query(20, ge=1, le=100)) -> Any:
    """Search train numbers and names.

    Names in this dataset are truncated to about a dozen characters ("MUMBAI
    RAJDH"), so a plain substring match would miss "Rajdhani". Each word of the
    query is therefore matched against the start of a word in the name, which
    makes "rajdhani" find "MUMBAI RAJDH" without fuzzy matching.
    """
    needle = " ".join(q.upper().split())
    tokens = [t for t in re.split(r"[^A-Z0-9]+", needle) if t]
    hits = []
    for t in _train_index():
        score = _match_score(t, needle, tokens)
        if score is not None:
            hits.append((score, t["number"], t))
    hits.sort(key=lambda h: (h[0], h[1]))
    results = [SearchHit(
        number=t["number"], name=t["name"],
        origin=StationRef(code=t["origin_code"], name=t["origin_name"]),
        destination=StationRef(code=t["destination_code"], name=t["destination_name"]),
        matched_on="number" if score <= 1 else "name") for score, _, t in hits[:limit]]
    message = None
    if not results:
        message = (f"No train number or name matches {q!r} in the 1 November 2017 timetable. "
                   "Train names there are truncated to about twelve characters, such as "
                   "'MUMBAI RAJDH', and the timetable only covers trains that could be "
                   "reserved in 2017.")
    return SearchOut(query=q, count=len(results), results=results, message=message)


if UI_DIR.exists():
    app.mount("/ui", StaticFiles(directory=str(UI_DIR), html=True), name="ui")
