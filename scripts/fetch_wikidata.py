"""Fetch Indian Railways station coordinates from Wikidata.

The property is P5696 "Indian Railways station code"; coordinates are P625.
The query walks statements (p:P5696/ps:P5696) rather than the truthy shortcut
(wdt:P5696), because a renamed station often keeps its old code as a
non-preferred statement - Mumbai Central carries both BCT and MMCT - and the
shortcut returns only the best-ranked one.
"""
import json
import urllib.parse
import urllib.request
from pathlib import Path

QUERY = """
SELECT ?item ?code ?coord WHERE {
  ?item p:P5696/ps:P5696 ?code .
  OPTIONAL { ?item wdt:P625 ?coord . }
}
"""

OUT = Path(__file__).resolve().parent.parent / "data" / "wikidata_station_coords.json"


def main() -> None:
    url = "https://query.wikidata.org/sparql?" + urllib.parse.urlencode(
        {"query": QUERY, "format": "json"})
    req = urllib.request.Request(url, headers={
        "User-Agent": "train-timetable-demo/0.1 (local research; one-off snapshot)",
        "Accept": "application/sparql-results+json",
    })
    with urllib.request.urlopen(req, timeout=180) as r:
        rows = json.load(r)["results"]["bindings"]
    OUT.write_text(json.dumps(rows), encoding="utf-8")
    print(f"{len(rows)} rows -> {OUT}")


if __name__ == "__main__":
    main()
