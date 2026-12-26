-- Schema for the timetable snapshot.
-- Design notes:
--   * one row per station, one per train, one per stop (train + sequence number)
--   * times are kept exactly as the source writes them ("HH:MM:SS") and are also
--     resolved to minutes-from-origin, so a UI never has to work out midnight
--     crossings or multi-day trains itself
--   * the snapshot row carries the attribution the GODL licence requires, so the
--     provenance travels with the data and not only with the README
--   * station coordinates are a separate, openly licensed source (Wikidata, CC0)
--     and are marked with where they came from and whether they survived the
--     distance check

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS dataset_snapshot (
    id             INTEGER PRIMARY KEY,
    provider       TEXT NOT NULL,
    catalogue_url  TEXT NOT NULL,
    resource_url   TEXT NOT NULL,
    resource_title TEXT NOT NULL,
    data_date      TEXT NOT NULL,          -- the date the timetable is "as on"
    downloaded_at  TEXT NOT NULL,
    file_bytes     INTEGER NOT NULL,
    file_sha256    TEXT NOT NULL UNIQUE,
    licence_name   TEXT NOT NULL,
    licence_url    TEXT NOT NULL,
    attribution    TEXT NOT NULL,
    imported_at    TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS stations (
    code            TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    latitude        REAL,
    longitude       REAL,
    coord_status    TEXT NOT NULL,   -- placed | withheld | unplaced
    coord_source    TEXT,            -- e.g. 'Wikidata P5696 -> P625'
    coord_source_id TEXT,            -- Wikidata item, kept even when withheld
    coord_licence   TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS trains (
    number               TEXT PRIMARY KEY,
    name                 TEXT NOT NULL,
    origin_code          TEXT NOT NULL REFERENCES stations(code),
    destination_code     TEXT NOT NULL REFERENCES stations(code),
    origin_name          TEXT NOT NULL,
    destination_name     TEXT NOT NULL,
    stop_count           INTEGER NOT NULL,
    distance_km          REAL NOT NULL,
    departs_origin       TEXT,
    arrives_destination  TEXT,
    duration_minutes     INTEGER,
    day_count            INTEGER,
    -- TAG additions (NULL for rows imported from the 2017 snapshot)
    running_days         TEXT,     -- as the book prints it: 'Daily', 'Except Th', 'M,Tu,Th'
    source_id            TEXT      -- points at sources.id; the importer refuses unverified ones
) STRICT;

CREATE TABLE IF NOT EXISTS stops (
    train_number     TEXT NOT NULL REFERENCES trains(number) ON DELETE CASCADE,
    seq              INTEGER NOT NULL,
    station_code     TEXT NOT NULL REFERENCES stations(code),
    arrival_time     TEXT,      -- "HH:MM:SS" as given, NULL where the source has none
    departure_time   TEXT,
    arrival_day      INTEGER,   -- 0-based day of the run; NULL if there is no arrival
    departure_day    INTEGER,
    arrival_minute   INTEGER,   -- minutes from the origin departure, for route drawing
    departure_minute INTEGER,
    distance_km      REAL NOT NULL,   -- cumulative, from station coordinates along the route
    journey_day      INTEGER,         -- 1-based day of the run this stop falls on
    halt_minutes     INTEGER,         -- departure minus arrival where the source prints both
    tag_km           INTEGER,         -- the book's own km column: ordering cross-check only
    PRIMARY KEY (train_number, seq)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS stops_by_station ON stops(station_code, departure_minute);
CREATE INDEX IF NOT EXISTS stops_by_train ON stops(train_number, seq);
CREATE INDEX IF NOT EXISTS trains_by_name ON trains(name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS import_runs (
    id                   INTEGER PRIMARY KEY,
    started_at           TEXT NOT NULL,
    finished_at          TEXT NOT NULL,
    file_sha256          TEXT NOT NULL,
    rows_read            INTEGER NOT NULL,
    rows_repaired        INTEGER NOT NULL,
    rows_rejected        INTEGER NOT NULL,
    trains_loaded        INTEGER NOT NULL,
    stations_loaded      INTEGER NOT NULL,
    stops_loaded         INTEGER NOT NULL,
    stations_with_coords INTEGER NOT NULL,
    note                 TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS import_rejects (
    id      INTEGER PRIMARY KEY,
    run_id  INTEGER NOT NULL REFERENCES import_runs(id) ON DELETE CASCADE,
    line_no INTEGER,
    reason  TEXT NOT NULL,
    raw     TEXT
) STRICT;

-- Every dataset row points at the source it came from. The importer refuses to
-- build against a source whose licence text is missing or that nobody verified.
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
    verified       INTEGER NOT NULL,
    verified_note  TEXT,
    recorded_at    TEXT NOT NULL
) STRICT;
