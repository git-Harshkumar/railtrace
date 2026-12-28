# RailTrace

Where a train should be, right now, according to the only openly licensed Indian
Railways timetable that exists. 11,112 trains and 186,119 stops from the Ministry
of Railways file of 1 November 2017, an API over them, and a page that draws the
route, puts the train on it at the position the schedule implies, and moves it as
the clock moves.

It is a scheduled position, not live tracking: there is no feed anywhere in this
project. The page says so at the top, and so should anyone describing it.

```
python3 scripts/fetch_data.py && python3 src/import_data.py
python3 -m uvicorn src.api:app     # http://127.0.0.1:8000/
```

No Indian Railways or IRCTC name or logo anywhere in it.

## The data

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

## Layout

```
data/     the source CSV and the Wikidata coordinate snapshot, unmodified
src/      schema.sql, geo.py, import_data.py, api.py
scripts/  fetch_wikidata.py, verify_trains.py, check_coords.py, smoke_api.sh, ...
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

## The UI

`GET /ui/` (or `/`, which redirects) serves one page: a search at the top, a
daylight 3D scene of the train on its route in the middle, a journey bar along
the bottom, and the dataset's attribution under it. That is the whole page.
There is no departures board, no telemetry rail and no delay dial: the scene is
the answer, and everything else is a label on it.

* **The scene** is a real WebGL scene on three.js, vendored in
  `ui/vendor/three/` so the page needs no CDN. A locomotive and four coaches,
  modelled with shells, cabs, windscreens, window bands, doors, rounded roofs,
  bogies, wheels, buffers, a pantograph and headlights, run on a two-track line
  with ballast, sleepers, rails and catenary masts, through green fields with a
  treeline, hedgerow-scale clumps, distant hills and a station at every stop
  inside the window: two platforms with yellow edge lines, canopies on posts, a
  building with a pitched roof and windows, and a name board. Repeated geometry
  is instanced (sleepers, masts, trees).
* **The dwell is the point.** `GET /trains/{number}/position` answers
  `status: at_station` while the timetable has the train standing at a stop, and
  `running` with a fraction along the leg once it has left. The scene holds the
  train still in the first case and walks it along the drawn track in the
  second, at the leg's own remaining time. Clicking a stop on the journey bar
  jumps the page clock to the minute that stop is reached, so the halt and the
  departure after it can be watched. The stop's own `halt_minutes` is printed
  while it stands.
* **The next-stop pin** names the stop the train is heading for and the time it
  is due. When that stop is inside the view it rides over it; when it is
  kilometres ahead and out of frame it docks under the top bar rather than
  pointing at nothing.
* **The journey bar** shows the stops as dots spaced evenly (a 60-stop run piles
  up if they are spaced by distance), the train's place along it, and the names
  of the stop it is at, the next one and the two ends. Every dot is a button.
* **The train rides the drawn track**, not the straight chord between two
  stops: the timetable's fraction along the leg is read off the same polyline
  the rails are built from, so it follows the path round a curve.
* **What is modelled and what is real** - the ground, the trees, the station and
  the train are a model built for the scene. The stops and the line between them
  are the timetable's, and the train's place on that line is the API's position,
  not an animation. The page says this under the scene.
* **The dataset** is not hardcoded anywhere in the page. The attribution, the
  dataset title and the snapshot date are read from `GET /meta` at load, so the
  same build can be served from the 2017 snapshot or from a newer book.

three.js r160 is vendored in `ui/vendor/`. `?train=12925&at=14:49` opens a given
train at a given clock minute, which is how the screenshots are taken, and
`?mirror=1` keeps a 2D copy of the WebGL frame on top of the canvas for
environments that will not composite a WebGL canvas into a page capture.

### Follow me: this device as the train

A real live feed is not available here and scraping one would not be legal. What
is available is the visitor's own phone: if you are on the train, your location
*is* the train's position. **Follow me** in the top bar asks the browser for
geolocation and snaps each fix onto the selected train's route line, segment by
segment. When the snapped point is within 5 km of the line it becomes the train:
the scene, the journey bar, the remaining distance and the next-stop pin all
follow it, and the line under the journey bar switches from scheduled to live
and says the position is this device's, not Indian Railways'.

It falls back to the scheduled position, and says which of these it is, when the
fix is more than 5 km from the line, the fix is more than 45 s old, the reported
accuracy is worse than 1.5 km, permission is denied, the browser has no
geolocation, or no fix arrives at all.

The location never leaves the browser: while it is live the page makes no
position request at all, and nothing about the fix is logged or stored. The line
under the journey bar says that too.

### What the 3D scene is, and is not

It is the same scheduled position seen from a camera that follows the train. It
is not terrain and it is not the track: the ground, the fields, the trees and the
station are scenery built for the picture, and the heights are chosen to read at
route scale. Where the straight line between two stations crosses something the
railway does not - a creek, a hill, a city block - the line will too, because the
dataset has no track geometry to follow. The line is drawn stop to stop, the page
labels the scenery as a model, and the code says so where it is built.

## Running it

```bash
python3 scripts/fetch_data.py       # downloads the 16 MB source file, checks its sha256
python3 src/import_data.py          # builds var/timetable.db, ~4s
python3 -m uvicorn src.api:app      # http://127.0.0.1:8000/  (UI)  and /docs (API)
```

## Deploy

`render.yaml` is a Render blueprint for one free Python web service. The build
downloads the timetable, checks the checksum, imports it and serves the app; the
SQLite file it produces is baked into the image, so there is no database to
provision and nothing to pay for. Nothing else in the project needs a secret.

The source file is not committed (16 MB, and it is the publisher's to host);
`scripts/fetch_data.py` fetches it and refuses to build on a checksum mismatch.
The Wikidata coordinate snapshot is committed, because the query service
rate-limits bulk queries and a build should not depend on it.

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
