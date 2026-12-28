# RailTrace

Where a train should be, right now, according to an openly licensed Indian
Railways timetable. 3,611 trains and 41,395 stops read out of the Ministry of
Railways book "Trains at a Glance 2026", an API over them, and a page that draws
the route, puts the train on it at the position the schedule implies, and moves it
as the clock moves.

It is a scheduled position, not live tracking: there is no feed anywhere in this
project. The page says so at the top, and so should anyone describing it.

```
python3 scripts/import_tag.py      # builds var/timetable.db from the 2026 book, ~4s
python3 -m uvicorn src.api:app     # http://127.0.0.1:8000/
```

The older 2017 open-data snapshot (11,112 trains) is still in the repo and still
imports with `scripts/fetch_data.py && src/import_data.py`; it is a 2017 timetable,
so the site serves the 2026 book instead. See [The 2017 snapshot](#the-2017-open-data-snapshot-still-importable).

No Indian Railways or IRCTC name or logo anywhere in it.

## The data

### Trains at a Glance 2026 (what the site serves)

| | |
|---|---|
| Dataset | "Trains at a Glance 2026 (with effect from 1 January 2026)", Ministry of Railways (Railway Board) |
| Landing page | https://rb.indianrailways.gov.in/show-directorate/preview/228 |
| Tables | https://rb.indianrailways.gov.in/uploads/directorate/coaching/TAG_2026/ - one PDF per table, tables 1 to 97, plus TableNumberIndex, Train_Name_Index and How2Read |
| Committed form | `data/tag-2026-tables.json.gz`, 829,506 bytes, sha256 `832a717cf19b8796f80b211174aaae12d278e49f1bc60479c9ddeb8cecb83817` |
| Licence | Indian Railways copyright policy: "Material featured on this site may be reproduced free of charge in any format or media without requiring specific permission", subject to accurate reproduction, non-misleading use and acknowledgement - https://indianrailways.gov.in/footer/copyright-policy |
| Effective | 1 January 2026 |

That file is the text of all 97 table PDFs, extracted in the browser with pdf.js
as positioned text items and grouped into rows, one JSON object per table, keyed by
table number. It is committed because the Ministry's hosts are not reachable from
every build environment and because the extraction is the expensive part; the
importer writes the archive's sha256 and size into `dataset_snapshot`, so any
database can be traced back to the exact tables it came from. `GET /meta` serves
that hash with the attribution:

> Timetable from "Trains at a Glance 2026" (with effect from 1 January 2026),
> Ministry of Railways (Railway Board), Government of India. Reproduced with
> acknowledgement. Unofficial project, not affiliated with or endorsed by Indian
> Railways.

What the 2026 book buys over the 2017 snapshot: current train numbers (20801 and
the renumbered series are in it), the running-days column the 2017 file never had
("Daily", "Except Th", "M,Tu,Th"), and the day of the run each stop falls on.

Known gaps, all of them visible in the data rather than hidden:

* the lettered tables (1A to 83A) were not extracted, so a route that continues in
  one of them stops at the end of the numeric table that covers it;
* 285 station names in the tables are not in the book's own Station Code Index, so
  they carry a synthetic code and no coordinates; the coordinate check withholds
  another 12 whose Wikidata point disagrees with the book's km;
* the book prints one time for a stop with a short halt, so a stop can have an
  arrival and no departure, or the other way round - 20801's Ara is printed as
  `18.29` alone, where other indexes give arrival 18.24 and departure 18.29;
* the book lists a train's halts, not every station it passes. 20801 shows 18
  stops where a passenger-facing site lists 29, because the other 11 are pass-through
  stations marked `...` in the table rather than stops.

### The 2017 open-data snapshot (still importable)

| | |
|---|---|
| Dataset | "Indian Railways Train Time Table" (Ministry of Railways), resource "trains available for reservation as on 01.11.2017" |
| Catalogue page | https://www.data.gov.in/catalog/indian-railways-train-time-table |
| File actually downloaded | https://www.data.gov.in/sites/default/files/dataurl10012018/Train_details_22122017.csv (the catalogue also lists a `/files/ogd20/...s3fs-public/...` path for the same resource; that one answers 403 to plain HTTP clients) |
| Size | 16,704,995 bytes |
| SHA-256 | `ca6b9a677212601e303f8ba8ea3f7639133a9ffa7f6208649cbae3140de84235` |
| Licence | Government Open Data Licence - India (GODL), https://www.data.gov.in/Godl |
| Data date | 1 November 2017 |

The GODL allows commercial and non-commercial use, adaptation and publication,
provided the attribution statement is published and the provider is not implied
to endorse the product. The attribution string is stored in the database
(`dataset_snapshot.attribution`) and served at `GET /meta`, so it travels with the
data rather than living only in this file:

> Ministry of Railways, 2017, Indian Railways Train Time Table for trains available
> for reservation as on 01.11.2017, Open Government Data Platform India, 24/01,
> https://www.data.gov.in/catalog/indian-railways-train-time-table. Published under
> Government Open Data Licence - India (GODL): https://www.data.gov.in/Godl.
> Unofficial project, not endorsed by the data provider.

This is a 2017 snapshot. It has no Vande Bharat (first ran 2019), it uses station
names and codes that have since changed (Allahabad, Mughal Sarai, Habibganj,
Mumbai Central's BCT), and it says nothing about where any train is now.

## Station coordinates

Coordinates are not in the Railways file. They come from Wikidata, joined on the
Indian Railways station code property (P5696) and taken from P625:

* source: Wikidata, https://www.wikidata.org/wiki/Property:P5696
* licence: CC0 1.0 (public domain dedication), so no attribution is required and
  none of the GODL restrictions apply to the coordinates
* snapshot: `data/wikidata_station_coords.json` (9,723 rows, 9,713 codes), fetched
  with `scripts/fetch_wikidata.py` from https://query.wikidata.org/sparql
* the TAG importer resolves a station name to a code through the book's own
  Station Code Index (`data/station_code_index.json`), and `data/station_aliases.json`
  corrects the handful of names where that index points at the wrong station. Two
  are there because 20801 would otherwise be drawn 700 km away: the index prints
  `HILSA MIL`, and MIL is Milak in Uttar Pradesh, 700 km from Hilsa in Bihar (code
  HIL); and it prints `RAJENDRANAGAR RJQ`, which is the Rajendra Nagar in Indore,
  not the one next to Patna (RJPB). Both corrections are checkable against the
  Wikidata point and the book's own km column.
* the query walks statements (`p:P5696/ps:P5696`) rather than the truthy shortcut
  (`wdt:P5696`), because a renamed station often keeps its old code as a
  non-preferred statement: Mumbai Central carries both MMCT and BCT, Mughal Sarai
  both DDU and MGS, and the shortcut returns only the best-ranked one. That one
  change placed 21 more stations, including Mumbai Central and Mughal Sarai.

Every coordinate is checked against the timetable before it is served: the
great-circle distance between two consecutive stations is compared with the
timetable's own distance column. A station on the wrong Wikidata item disagrees on
almost every leg it appears in, because its neighbours are right, so a station
whose legs mostly disagree has its coordinate withheld rather than served as if it
were correct (`coord_status = 'withheld'`, the Wikidata item is kept in
`coord_source_id` for audit). Result: 7,954 placed, 40 withheld, 154 not in
Wikidata at all - 2,400 of 186,119 stops (1.3%) have no coordinate. The 154 are
mostly stations that were renamed and whose Wikidata item now carries only the
new code: Allahabad Jn (PRYJ today), Habibganj (RKMP), Manduadih (BSBS), Ravli Jn,
Vashi. Closing that gap needs a small curated old-code-to-item table, or a second
source such as OpenStreetMap, not another fuzzy name match.

For the 2026 import the same check places 687 of 1,005 stations, withholds 12, and
leaves 318 without a coordinate - 282 of those are names the book's index does not
carry at all (Brahmapur and SSS Hubballi alone account for 218 stop records).

## Layout

```
data/     the 2026 table dumps, the 2017 CSV (when fetched), the Wikidata
          coordinate snapshot, the book's station code index, station_aliases.json
src/      schema.sql, geo.py, import_data.py, import_tag.py, api.py
scripts/  import_tag.py, parse6.py, stitch.py, tag_codes.py, check_tag_trains.py,
          fetch_wikidata.py, verify_trains.py, check_coords.py, smoke_api.sh, ...
var/      timetable.db (generated)
```

## Schema

Four tables, because the file is one row per stop and flattening it into one table
loses the difference between a station and a train:

* `dataset_snapshot` - provider, URLs, file hash, size, licence, attribution, data date
* `stations` - code, name, coordinates, coordinate status and provenance
* `trains` - number, name, origin, destination, stop count, distance, duration, days spanned
* `stops` - train + sequence + station + arrival/departure, the same times resolved
  to `*_day` (0-based day of the run) and `*_minute` (minutes from the origin
  departure, so a UI can draw or animate a route without doing date arithmetic)

`import_runs` and `import_rejects` record each load and every row it refused.

The TAG importer adds `trains.running_days` (the book's own cell, e.g. `Except Th`),
`trains.source_id`, `stops.journey_day`, `stops.halt_minutes` and `stops.tag_km` (the
book's km column, kept for ordering and cross-checking and never displayed), and a
`sources` table whose rows carry the licence text. The build refuses to run against
a source that has no licence text or was not verified, so a dataset cannot be
imported "for now" and have its provenance filled in later.

## The UI

`GET /ui/` (or `/`, which redirects) serves a single page: search or pick a train,
the route with every stop, and two views of where the schedule puts the train.

* **Map** - Leaflet over OpenStreetMap raster tiles. The route is drawn stop to
  stop, the part already covered is bright green, the leg the train is on is
  brighter still, and the marker pulses at the computed position
* **3D follow** - MapLibre GL over OpenFreeMap vector tiles (free, no key, no
  account), pitched 60 degrees and zoomed to 14.4, with the camera locked on the
  train and rotated to the direction of travel. Buildings are extruded from the
  tiles; where a tile carries no height the layer falls back to a 12 m block, so
  towns still read as 3D. The same three lines are drawn as a GeoJSON overlay
* the position in both views comes from `GET /trains/{number}/position`, which
  interpolates along the current leg using the timetable's distance column. The
  page polls it once a second; nothing is stored and nothing is animated
  client-side, so the panel and the dot always agree with the API
* the delay slider shifts the whole schedule: at 23:00 with no delay, 12951 is 49%
  of the way from Vadodara to Ratlam; with +45 minutes it is 25% of the way and the
  expected arrival moves from 00:37 to 01:22
* the notice at the top (2017 timetable, scheduled position, not live data, the
  3D line being station-to-station, plus the GODL attribution) is fixed in the
  header and visible without scrolling
* `?train=12951&at=23:00&delay=45&freeze=1&view=3d` opens straight into a state,
  which is how the screenshots and the checks are taken

Leaflet 1.9.4 and MapLibre GL 4.7.1 are vendored in `ui/vendor/`, so neither view
depends on a CDN. The only requests the page makes beyond the API are map tiles:
OpenStreetMap raster tiles for the flat map and OpenFreeMap vector tiles for the 3D
one, both free and both attributed in the map corner.

### Follow me: this device as the train

A real live feed is not available here and scraping one would not be legal. What
is available is the visitor's own phone: if you are on the train, your location
*is* the train's position. **Follow me** in the panel asks the browser for
geolocation and snaps each fix onto the selected train's route line, segment by
segment. When the snapped point is within 5 km of the line it becomes the train:
the marker in both views, the current leg, the progress bar, the remaining
distance and the 3D camera all follow it, and the panel switches from scheduled
to live and says the position is this device's, not Indian Railways'.

It falls back to the scheduled position, and says which of these it is, when the
fix is more than 5 km from the line (it names the distance), the fix is more than
45 s old, the reported accuracy is worse than 1.5 km, permission is denied, the
browser has no geolocation, or no fix arrives at all.

The location never leaves the browser: while it is live the page makes no
position request at all, and nothing about the fix is logged or stored. The
panel says that too. `?follow=1` switches it on at load, which is how the
screenshots of it are taken.

### What the 3D view is, and is not

It is the same scheduled position seen from a tilted camera that follows the
train. It is not terrain, it is not the track, and the buildings are the map's
own data, not the Railways'. Where the straight line between two stations crosses
something the railway does not - a creek, a hill, a city block - the dot will
too, because the dataset has no track geometry to follow. The line is drawn stop
to stop and the code says so where it is built.

## Running it

```bash
python3 scripts/import_tag.py       # builds var/timetable.db from the committed 2026 tables, ~4s
python3 -m uvicorn src.api:app      # http://127.0.0.1:8000/  (UI)  and /docs (API)
```

The 2017 snapshot, if you want that one instead:

```bash
python3 scripts/fetch_data.py       # downloads the 16 MB source file, checks its sha256
python3 src/import_data.py          # rebuilds var/timetable.db from it, ~4s
```

## Deploy

`render.yaml` is a Render blueprint for one free Python web service. The build
runs `scripts/import_tag.py`, which reads the committed table dumps and writes the
SQLite file into the image, so there is no database to provision, no download and
nothing to pay for. Nothing else in the project needs a secret.

The 2017 CSV is not committed (16 MB, and it is the publisher's to host);
`scripts/fetch_data.py` fetches it and refuses to build on a checksum mismatch.
The Wikidata coordinate snapshot and the 2026 table dumps are committed, because
neither should make a build depend on a live query or an unreachable host.

SQLite rather than Postgres: the dataset is a single fixed snapshot that is read
far more than it is written, the whole database is 18 MB, and SQLite makes the
project one file and zero setup. There is no Postgres server available in this
environment either (client binaries only), but the schema is plain SQL and the
importer is plain `sqlite3`, so moving to Postgres later is a port of two files.

## Endpoints

| Endpoint | What it gives |
|---|---|
| `GET /trains/{number}` | one train, full route, timings, day of run, distance |
| `GET /trains/{number}/position?at=HH:MM&delay_minutes=N` | where the schedule puts the train, the next station, its scheduled and expected arrival, distance still to run |
| `GET /between?from=NDLS&to=BCT` | trains stopping at both, in that order, with departure and arrival times |
| `GET /stations/{code}` | one station, coordinates, and the trains that stop there |
| `GET /stations?q=delhi` | station code and name lookup |
| `GET /search?q=rajdhani` | search over train names and numbers |
| `GET /meta` | dataset snapshot, licence, attribution, counts |

Errors are structured rather than empty:

* `404 train_not_found` with the number asked for and up to five similar numbers
* `404 station_not_found` with the code asked for and the field it came from
* `404 no_trains_between_stations` with both stations resolved and a message that
  says the direction matters and the data is a 2017 snapshot
* `400 same_station` when `from` and `to` are the same code
* `200` with `count: 0` and a `message` for a search that matches nothing

Names in this dataset are truncated to about twelve characters ("MUMBAI RAJDH"),
so search matches a query word against the start of a word in the name, in both
directions: "rajdhani" finds "KOLKATA RAJD" and "MUMBAI RAJDH" without fuzzy
matching.

## What is in the file that is broken or surprising

Found by `scripts/*.py` and recorded in `import_runs.note`:

* **Five records are split by a stray CRLF inside the station-name column**, which
  leaves one line of `NA` and a continuation line starting with a stray `K`. The
  importer rejoins them (station KGIH, five trains) instead of dropping the stops.
  Rejects: 0.
* **`00:00:00` means "no time here" at the ends of a run** - 1,950 origin arrivals
  and 1,954 destination departures - but a `00:00:00` mid-route is a real midnight
  time (48 arrivals, 15 departures). The importer tells them apart by position.
* **2,548 trains run into a second calendar day** (499 into a third, 42 into a
  fourth, 2 into a fifth, and the Palace on Wheels, train 290, into an eighth).
  Everything is resolved to day + minute so a UI never has to guess.
* **20 trains visit the same station code twice** on one run (loop lines), so a
  station is not unique within a train; the stop sequence is.
* **The Source/Destination Station columns disagree with the first and last stop
  for 464 and 462 trains** - some are code aliases (CSTM vs CSMT for Mumbai CST),
  some are simply wrong. Origin and destination are therefore taken from the first
  and last stop, which matches the train's own name.
* **47 station names are used by more than one station code** (GANDHINAGAR,
  LUCKNOW JN., DADAR), so a name is not a key. Search returns codes.
* Distances are monotonic within every train, so no distance repairs were needed.
* 46 legs still disagree with the coordinates after the bad ones were withheld
  (out of 171,284 legs with both ends placed), and in those the timetable looks
  wrong rather than the coordinate - e.g. Ranchi to Barkakana is 120 km in the
  distance column but 34 km in a straight line.
## Not here

No live running status, no scraping of NTES, and nothing named after IRCTC or
Indian Railways. `src/api.py` serves read-only JSON; there is no write path at all.
The train's position is a scheduled position, which is what the page says -
except with Follow me on, where it is the visitor's own device position and the
page says that instead.
