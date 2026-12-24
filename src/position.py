"""Where a train should be, given the clock and the schedule.

This is the whole "live" story of the project: nothing is stored and nothing is
tracked. The timetable says when a train leaves and how far each stop is from the
origin, so at any moment the train is on one leg of its route and a fraction of the
way along it. The fraction is applied to the timetable's own distance column, not
to the straight line between the stations, and the point on the map is the straight
interpolation between those two stations' coordinates - there is no track geometry
in this dataset, so the map line is station-to-station by design.

Delay is modelled the same way: the train is `delay` minutes behind the schedule,
so at wall-clock time T it is where the schedule says it was at T - delay.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

try:  # IST has no DST, so a fixed offset is exact if tzdata is missing
    from zoneinfo import ZoneInfo
    IST = ZoneInfo("Asia/Kolkata")
except Exception:  # noqa: BLE001
    IST = timezone(timedelta(hours=5, minutes=30))


def parse_clock(value: str | None, now: datetime | None = None) -> datetime:
    """Accept 'HH:MM', an ISO timestamp, or nothing (meaning now, in IST)."""
    if now is None:
        now = datetime.now(IST)
    if not value:
        return now.astimezone(IST)
    value = value.strip()
    if len(value) == 5 and value[2] == ":":
        h, m = value.split(":")
        return now.astimezone(IST).replace(hour=int(h), minute=int(m), second=0, microsecond=0)
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=IST)
    return dt.astimezone(IST)


def clock_text(minutes: float) -> str:
    m = int(round(minutes)) % 1440
    return f"{m // 60:02d}:{m % 60:02d}"


def _stop_view(s: dict) -> dict:
    return {
        "seq": s["seq"], "code": s["station_code"], "name": s["station_name"],
        "latitude": s["latitude"], "longitude": s["longitude"],
        "distance_km": s["distance_km"],
    }


def compute_position(stops: list[dict], origin_departure: str, delay_minutes: int,
                     now: datetime) -> dict:
    """stops must be ordered by seq and carry arrival_minute / departure_minute.

    Both columns are minutes from the origin's scheduled departure (0 at the
    origin), so day boundaries are already resolved by the importer and this
    function never has to guess whether a 00:37 arrival is today or tomorrow.
    """
    if not stops:
        raise ValueError("train has no stops")
    origin_clock_h, origin_clock_m = (int(x) for x in origin_departure.split(":")[:2])
    origin_clock = origin_clock_h * 60 + origin_clock_m
    duration = stops[-1]["arrival_minute"] or 0
    total_distance = stops[-1]["distance_km"] or 0.0
    now_minutes = now.hour * 60 + now.minute + now.second / 60

    # Which run is in progress? The timetable has no dates, so try the run that
    # started today, yesterday, ... and take the most recent one still running.
    elapsed = None
    for day in range(0, 10):
        candidate = now_minutes + day * 1440 - origin_clock - delay_minutes
        if 0 <= candidate <= duration:
            elapsed = candidate
            break

    if elapsed is None:
        next_in = origin_clock + delay_minutes - now_minutes
        while next_in < 0:
            next_in += 1440
        return {
            "running": False, "status": "not_running",
            "delay_minutes": delay_minutes, "at": now.isoformat(),
            "message": (f"This train is not running at {clock_text(now_minutes)}. "
                        f"It next leaves {stops[0]['station_name']} at "
                        f"{clock_text(origin_clock + delay_minutes)}."),
            "next_departure_in_minutes": round(next_in),
            "total_distance_km": total_distance,
            "duration_minutes": duration,
            "position": None, "leg": None, "next_station": None,
            "remaining_distance_km": None, "distance_from_origin_km": None,
        }

    # locate the stop (dwelling) or the leg (running)
    status, at_stop, leg = "running", None, None
    for i, s in enumerate(stops):
        arr, dep = s["arrival_minute"], s["departure_minute"]
        if arr is not None and dep is not None and arr <= elapsed <= dep:
            status, at_stop = "at_station", i
            break
        if i + 1 < len(stops):
            nxt = stops[i + 1]
            if dep is not None and nxt["arrival_minute"] is not None \
                    and dep <= elapsed <= nxt["arrival_minute"]:
                leg = i
                break
    if status == "running" and leg is None:
        # numeric edge: exactly at the end of the run
        if elapsed >= (stops[-1]["arrival_minute"] or 0):
            status, at_stop = "at_station", len(stops) - 1
        else:
            leg = max(0, len(stops) - 2)

    if status == "at_station":
        s = stops[at_stop]
        position = {"latitude": s["latitude"], "longitude": s["longitude"]}
        distance = s["distance_km"]
        leg_from, leg_to = s, (stops[at_stop + 1] if at_stop + 1 < len(stops) else s)
        fraction = 0.0
        next_stop = stops[at_stop + 1] if at_stop + 1 < len(stops) else None
        leg_number = None
    else:
        a, b = stops[leg], stops[leg + 1]
        span = (b["arrival_minute"] or 0) - (a["departure_minute"] or 0)
        fraction = 0.0 if span <= 0 else (elapsed - (a["departure_minute"] or 0)) / span
        fraction = min(max(fraction, 0.0), 1.0)
        distance = a["distance_km"] + fraction * ((b["distance_km"] or 0) - a["distance_km"])
        if None in (a["latitude"], a["longitude"], b["latitude"], b["longitude"]):
            position = {"latitude": None, "longitude": None}
        else:
            # straight interpolation between the two stations, not track geometry
            position = {
                "latitude": a["latitude"] + fraction * (b["latitude"] - a["latitude"]),
                "longitude": a["longitude"] + fraction * (b["longitude"] - a["longitude"]),
            }
        leg_from, leg_to = a, b
        next_stop = b
        leg_number = leg + 1

    next_arrival = None
    if next_stop is not None:
        sched_total = origin_clock + (next_stop["arrival_minute"] or 0)
        expected_total = sched_total + delay_minutes
        next_arrival = {
            "seq": next_stop["seq"], "code": next_stop["station_code"],
            "name": next_stop["station_name"], "distance_km": next_stop["distance_km"],
            "scheduled": clock_text(sched_total),
            "scheduled_day": 1 + int(sched_total // 1440),
            "expected": clock_text(expected_total),
            "expected_day": 1 + int(expected_total // 1440),
            "eta_minutes": round((next_stop["arrival_minute"] or 0) - elapsed),
        }

    return {
        "running": True,
        "status": status,
        "delay_minutes": delay_minutes,
        "at": now.isoformat(),
        "elapsed_minutes": round(elapsed, 1),
        "leg": {
            "number": leg_number,
            "from": _stop_view(leg_from),
            "to": _stop_view(leg_to),
            "fraction": round(fraction, 4),
        },
        "position": position,
        "distance_from_origin_km": round(distance, 1),
        "remaining_distance_km": round(total_distance - distance, 1),
        "total_distance_km": total_distance,
        "duration_minutes": duration,
        "next_station": next_arrival,
        "arrived": next_arrival is None,
    }
