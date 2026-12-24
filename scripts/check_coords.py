"""Check the station coordinates against the timetable itself.

For every pair of consecutive stops on a train we know two distances:
  * the timetable's distance column (km from the origin)
  * the great-circle distance between the two stations' coordinates
They should agree closely. Where they do not, one of the two coordinates is
probably attached to the wrong station, which is exactly the risk in joining a
2017 station code to a 2026 Wikidata item.
"""
import math
import sqlite3
from collections import defaultdict

DB = '/workspace/rail/var/timetable.db'
conn = sqlite3.connect(DB)
conn.row_factory = sqlite3.Row

rows = conn.execute("""
    SELECT s.train_number, s.seq, s.station_code, st.name, st.latitude, st.longitude,
           s.distance_km, s.arrival_minute, s.departure_minute, s.arrival_day, s.departure_day,
           s.arrival_time, s.departure_time
    FROM stops s JOIN stations st ON st.code = s.station_code
    ORDER BY s.train_number, s.seq""").fetchall()

def hav(a, b):
    R = 6371.0
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    dlat, dlon = lat2 - lat1, lon2 - lon1
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))

by_train = defaultdict(list)
for r in rows:
    by_train[r['train_number']].append(r)

legs = 0
bad_dist = []
bad_speed = []
zero_legs = []
for num, stops in by_train.items():
    for a, b in zip(stops, stops[1:]):
        if a['latitude'] is None or b['latitude'] is None:
            continue
        legs += 1
        d_geo = hav((a['latitude'], a['longitude']), (b['latitude'], b['longitude']))
        d_tt = (b['distance_km'] or 0) - (a['distance_km'] or 0)
        # time between them: departure of a to arrival of b
        t0 = a['departure_minute'] if a['departure_minute'] is not None else a['arrival_minute']
        t1 = b['arrival_minute'] if b['arrival_minute'] is not None else b['departure_minute']
        mins = (t1 - t0) if (t0 is not None and t1 is not None) else None
        if d_tt > 0 and abs(d_geo - d_tt) > max(25.0, 0.5 * d_tt):
            bad_dist.append((num, a['station_code'], a['name'], b['station_code'], b['name'],
                             round(d_tt, 1), round(d_geo, 1)))
        if mins and mins > 0 and d_tt > 0:
            speed = d_geo / (mins / 60)
            if speed > 160:
                bad_speed.append((num, a['station_code'], a['name'], b['station_code'], b['name'],
                                  round(d_tt, 1), round(d_geo, 1), round(speed)))
        if d_tt > 20 and d_geo < 2:
            zero_legs.append((num, a['station_code'], a['name'], b['station_code'], b['name'],
                              round(d_tt, 1), round(d_geo, 1)))

print(f'legs with both ends placed: {legs:,}')
print(f'legs where great-circle distance disagrees with the timetable by >25km or >50%: {len(bad_dist):,}')
print(f'legs implying more than 160 km/h: {len(bad_speed):,}')
print(f'legs of >20 timetable km whose two stations are <2 km apart: {len(zero_legs):,}')

suspects = defaultdict(int)
for row in bad_dist + bad_speed:
    suspects[row[1]] += 1
    suspects[row[3]] += 1
print(f'distinct stations appearing in a flagged leg: {len(suspects):,}')
print('worst stations:')
names = {r['station_code']: r['name'] for r in rows}
for code, n in sorted(suspects.items(), key=lambda x: -x[1])[:15]:
    print(f'   {code:<6} {names.get(code,""):<26} flagged legs={n}')
print('\nsample flagged legs:')
for row in (bad_dist + bad_speed)[:10]:
    print('  ', row)

# distance-vs-timetable agreement overall
diffs = []
for num, stops in by_train.items():
    if len(stops) < 2:
        continue
    a, b = stops[0], stops[-1]
    if a['latitude'] is None or b['latitude'] is None:
        continue
    d_geo = hav((a['latitude'], a['longitude']), (b['latitude'], b['longitude']))
    d_tt = (b['distance_km'] or 0) - (a['distance_km'] or 0)
    if d_tt > 50:
        diffs.append(d_geo / d_tt)
diffs.sort()
print(f'\nend-to-end great-circle / timetable distance ratio across {len(diffs)} trains: '
      f'median {diffs[len(diffs)//2]:.2f}, 5th pct {diffs[int(len(diffs)*0.05)]:.2f}, '
      f'95th pct {diffs[int(len(diffs)*0.95)]:.2f}')
