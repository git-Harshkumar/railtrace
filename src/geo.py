"""Small geography helpers (no dependencies)."""
from __future__ import annotations

import math
import re

_POINT = re.compile(r"Point\(([-\d.]+) ([-\d.]+)\)")


def haversine_km(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Great-circle distance in km between (lat, lon) pairs."""
    R = 6371.0
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = (math.sin((lat2 - lat1) / 2) ** 2
         + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2)
    return 2 * R * math.asin(math.sqrt(h))


def parse_wkt_point(wkt: str) -> tuple[float, float] | None:
    """'Point(80.27 13.08)' (lon lat, as Wikidata writes it) -> (lat, lon)."""
    m = _POINT.match(wkt)
    if not m:
        return None
    lon, lat = float(m.group(1)), float(m.group(2))
    return lat, lon
