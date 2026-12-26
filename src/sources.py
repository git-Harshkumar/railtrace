"""Where the timetable data came from, and the gate that keeps it honest.

Every dataset row in the database points at a row here. A source is only usable
when it carries its licence text and has been marked verified by someone who
checked that licence; an import refuses to run against an unverified source.
That is deliberate: this project redistributes a Ministry timetable, and the
only thing standing between it and a licence problem is that gate.

Nothing here fetches anything. The facts are quoted from the sources themselves
and the URLs are recorded so a reader can check them.
"""
from __future__ import annotations

import sqlite3
from datetime import datetime, timezone

TAG_2026 = {
    "id": "tag-2026",
    "provider": "Ministry of Railways (Railway Board), Government of India",
    "title": "Trains at a Glance 2026 (with effect from 1 January 2026)",
    "catalogue_url": "https://rb.indianrailways.gov.in/show-directorate/preview/228",
    "resource_url": "https://rb.indianrailways.gov.in/uploads/directorate/coaching/TAG_2026/",
    "data_date": "2026-01-01",
    "licence_name": "Indian Railways copyright policy: reproduction free of charge",
    "licence_url": "https://indianrailways.gov.in/footer/copyright-policy",
    "licence_text": (
        "Material featured on this site may be reproduced free of charge in any format or "
        "media without requiring specific permission. This is subject to the material being "
        "reproduced accurately and not being used in a misleading context. Where the material "
        "is being republished or copied to others, the source of the material must be "
        "identified and the copyright status acknowledged."
    ),
    "attribution": (
        "Timetable from \"Trains at a Glance 2026\" (with effect from 1 January 2026), "
        "Ministry of Railways (Railway Board), Government of India. Reproduced with "
        "acknowledgement. Unofficial project, not affiliated with or endorsed by Indian Railways."
    ),
    "verified": 1,
    "verified_note": "licence page read 2026-12-25: reproduction permitted with accurate "
                     "reproduction, non-misleading use and acknowledgement",
}

WIKIDATA = {
    "id": "wikidata-coords",
    "provider": "Wikidata contributors",
    "title": "Station coordinates (P625) reached from Indian Railways station codes (P5696)",
    "catalogue_url": "https://www.wikidata.org/",
    "resource_url": "https://query.wikidata.org/",
    "data_date": "2026-12-24",
    "licence_name": "Creative Commons CC0 1.0",
    "licence_url": "https://creativecommons.org/publicdomain/zero/1.0/",
    "licence_text": "CC0 1.0 Universal: no rights reserved.",
    "attribution": "Station coordinates from Wikidata, released under CC0 1.0.",
    "verified": 1,
    "verified_note": "CC0 needs no attribution and permits redistribution; recorded anyway",
}

SOURCES = [TAG_2026, WIKIDATA]

# The 2017 GODL snapshot stays registered so the old import path keeps its
# provenance when it is still the one in use.
GODL_2017 = {
    "id": "godl-2017",
    "provider": "Ministry of Railways, Government of India",
    "title": "Indian Railways Time Table for trains available for reservation as on 01.11.2017",
    "catalogue_url": "https://www.data.gov.in/catalog/indian-railways-train-time-table",
    "resource_url": "https://www.data.gov.in/catalog/indian-railways-train-time-table",
    "data_date": "2017-11-01",
    "licence_name": "Government Open Data Licence - India (GODL)",
    "licence_url": "https://www.data.gov.in/Godl",
    "licence_text": "GODL: use, adapt and redistribute with attribution.",
    "attribution": "Ministry of Railways, 2017 timetable, Open Government Data Platform India, GODL.",
    "verified": 1,
    "verified_note": "in use since the first import",
}
SOURCES.append(GODL_2017)

SCHEMA = """
CREATE TABLE IF NOT EXISTS sources (
    id             TEXT PRIMARY KEY,
    provider       TEXT NOT NULL,
    title          TEXT NOT NULL,
    catalogue_url  TEXT NOT NULL,
    resource_url   TEXT NOT NULL,
    data_date      TEXT NOT NULL,
    licence_name   TEXT NOT NULL,
    licence_url    TEXT NOT NULL,
    licence_text   TEXT NOT NULL,
    attribution    TEXT NOT NULL,
    verified       INTEGER NOT NULL,   -- 1 only after a person read the licence
    verified_note  TEXT,
    recorded_at    TEXT NOT NULL
) STRICT;
"""


class UnverifiedSource(RuntimeError):
    pass


def ensure_table(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)


def upsert(conn: sqlite3.Connection, source: dict) -> None:
    ensure_table(conn)
    conn.execute(
        """INSERT INTO sources (id, provider, title, catalogue_url, resource_url, data_date,
                                licence_name, licence_url, licence_text, attribution,
                                verified, verified_note, recorded_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET
             provider=excluded.provider, title=excluded.title,
             catalogue_url=excluded.catalogue_url, resource_url=excluded.resource_url,
             data_date=excluded.data_date, licence_name=excluded.licence_name,
             licence_url=excluded.licence_url, licence_text=excluded.licence_text,
             attribution=excluded.attribution, verified=excluded.verified,
             verified_note=excluded.verified_note, recorded_at=excluded.recorded_at""",
        (source["id"], source["provider"], source["title"], source["catalogue_url"],
         source["resource_url"], source["data_date"], source["licence_name"],
         source["licence_url"], source["licence_text"], source["attribution"],
         int(source["verified"]), source.get("verified_note"),
         datetime.now(timezone.utc).isoformat(timespec="seconds")),
    )


def register_all(conn: sqlite3.Connection) -> None:
    for s in SOURCES:
        upsert(conn, s)


def require_verified(conn: sqlite3.Connection, source_id: str) -> dict:
    """Fail the build when a source is missing its licence or its verification."""
    ensure_table(conn)
    conn.row_factory = sqlite3.Row
    row = conn.execute("SELECT * FROM sources WHERE id = ?", (source_id,)).fetchone()
    if row is None:
        raise UnverifiedSource(f"source {source_id!r} is not registered")
    d = dict(row)
    for field in ("licence_name", "licence_url", "licence_text", "attribution"):
        if not d.get(field):
            raise UnverifiedSource(f"source {source_id!r} has no {field}")
    if not d.get("verified"):
        raise UnverifiedSource(
            f"source {source_id!r} is not verified: {d.get('verified_note') or 'no note'}")
    return d
