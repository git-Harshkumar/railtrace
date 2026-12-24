"""Which Wikidata item now carries the code for stations missing from the join?"""
import json
import urllib.parse
import urllib.request

UA = {"User-Agent": "train-timetable-demo/0.1 (local research)"}


def get(url):
    return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60))


def search(name):
    q = urllib.parse.urlencode({"action": "wbsearchentities", "search": name, "language": "en",
                                "format": "json", "type": "item", "limit": 3})
    return get("https://www.wikidata.org/w/api.php?" + q)["search"]


def codes(qid):
    d = get(f"https://www.wikidata.org/wiki/Special:EntityData/{qid}.json")
    e = d["entities"][qid]
    label = e["labels"].get("en", {}).get("value")
    claims = e["claims"].get("P5696", [])
    vals = [c["mainsnak"]["datavalue"]["value"] for c in claims if "datavalue" in c["mainsnak"]]
    return label, vals


for name in ("Prayagraj Junction", "Rani Kamlapati railway station", "Banaras railway station",
             "Mumbai Central railway station", "Pt. Deen Dayal Upadhyaya Junction"):
    try:
        hits = search(name)
        if not hits:
            print(f"{name!r}: no search hit")
            continue
        qid = hits[0]["id"]
        label, vals = codes(qid)
        print(f"{name!r}: {qid} label={label!r} P5696={vals}")
    except Exception as exc:  # noqa: BLE001
        print(f"{name!r}: {exc}")
