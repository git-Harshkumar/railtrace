import sqlite3
conn = sqlite3.connect('/workspace/rail/var/timetable.db')
rows = conn.execute("""
  SELECT s.code, s.name, count(*) AS stops
  FROM stations s JOIN stops st ON st.station_code = s.code
  WHERE s.coord_status = 'unplaced'
  GROUP BY s.code ORDER BY stops DESC LIMIT 12""").fetchall()
print('top unplaced by number of train stops:')
for code, name, n in rows:
    print(f'   {code:<6} {name:<24} {n}')
print('unplaced total', conn.execute("SELECT count(*) FROM stations WHERE coord_status='unplaced'").fetchone()[0])
print('withheld total', conn.execute("SELECT count(*) FROM stations WHERE coord_status='withheld'").fetchone()[0])
print('placed total', conn.execute("SELECT count(*) FROM stations WHERE coord_status='placed'").fetchone()[0])
print('stops at stations without coordinates',
      conn.execute("SELECT count(*) FROM stops st JOIN stations s ON s.code=st.station_code WHERE s.latitude IS NULL").fetchone()[0])
