"""Print compact sample responses, for pasting into a report."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
from fastapi.testclient import TestClient  # noqa: E402
import api  # noqa: E402

c = TestClient(api.app)

r = c.get("/trains/12951").json()
print("GET /trains/12951  ->")
print(json.dumps({
    "number": r["number"], "name": r["name"], "origin": r["origin"], "destination": r["destination"],
    "stop_count": r["stop_count"], "distance_km": r["distance_km"],
    "duration": r["duration"], "day_count": r["day_count"],
    "stops": r["stops"][:2] + r["stops"][-1:],
}, indent=2)[:1400])
print()

r = c.get("/between?from=NDLS&to=BCT&limit=1").json()
print("GET /between?from=NDLS&to=BCT  ->")
print(json.dumps({**r, "trains": r["trains"][:1]}, indent=2))
print()

r = c.get("/stations/NDLS").json()
print("GET /stations/NDLS  ->")
print(json.dumps({k: v for k, v in r.items() if k != "trains"} | {"trains[0]": r["trains"][0]}, indent=2))
print()

print("GET /search?q=rajdhani  ->")
print(json.dumps(c.get("/search?q=rajdhani&limit=2").json(), indent=2))
print()

for path in ("/trains/99999", "/between?from=BIRL&to=CAMU"):
    resp = c.get(path)
    print(f"GET {path}  -> HTTP {resp.status_code}")
    print(json.dumps(resp.json(), indent=2))
    print()
