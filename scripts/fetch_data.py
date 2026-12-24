#!/usr/bin/env python3
"""Download the source timetable and check it is the file this project was built on.

    python3 scripts/fetch_data.py

The Ministry of Railways file is 16 MB, so it is not committed; this fetches it
into data/ and refuses to continue if the checksum does not match. The Wikidata
coordinate snapshot is committed, because the query service rate-limits bulk
queries and a build should not depend on it.
"""
import hashlib
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "train_details_22122017.csv"
# both are official URLs for the same resource on the catalogue page; the
# /files/ogd20/...s3fs-public one 403s to plain HTTP clients, this one serves
URL = ("https://www.data.gov.in/sites/default/files/"
       "dataurl10012018/Train_details_22122017.csv")
SHA256 = "ca6b9a677212601e303f8ba8ea3f7639133a9ffa7f6208649cbae3140de84235"


def main() -> int:
    if OUT.exists():
        digest = hashlib.sha256(OUT.read_bytes()).hexdigest()
        if digest == SHA256:
            print(f"already here: {OUT} ({OUT.stat().st_size:,} bytes)")
            return 0
        print("existing file does not match, downloading again")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(URL, headers={
        # data.gov.in answers a bare curl with 403; a browser user agent gets the file
        "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                       "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
        "Referer": "https://www.data.gov.in/catalog/indian-railways-train-time-table",
        "Accept": "text/csv,application/octet-stream,*/*",
    })
    print(f"downloading {URL}")
    with urllib.request.urlopen(req, timeout=300) as r, OUT.open("wb") as f:
        while True:
            chunk = r.read(1 << 16)
            if not chunk:
                break
            f.write(chunk)
    digest = hashlib.sha256(OUT.read_bytes()).hexdigest()
    print(f"saved {OUT} ({OUT.stat().st_size:,} bytes), sha256 {digest}")
    if digest != SHA256:
        print("CHECKSUM MISMATCH - the file at that URL has changed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
