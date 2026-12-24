import csv, collections, sqlite3

P = '/workspace/rail/data/train_details_22122017.csv'
rows = list(csv.DictReader(open(P, newline='', encoding='utf-8-sig')))
by = collections.defaultdict(list)
for r in rows:
    by[r['Train No'].strip()].append(r)

mism = []
for num, rs in by.items():
    rs.sort(key=lambda r: int(r['SEQ']) if r['SEQ'].isdigit() else 0)
    if not rs:
        continue
    if rs[0]['Station Code'].strip() != rs[0]['Source Station'].strip():
        mism.append((num, rs[0]['Train Name'], rs[0]['Source Station'], rs[0]['Source Station Name'],
                     rs[0]['Station Code'], rs[0]['Station Name'], rs[0]['SEQ'], len(rs)))
print('trains whose first stop is not the source-station column:', len(mism))
for m in mism[:10]:
    print('  ', m)
print()
# are they just a different station, or does the source station appear later?
later = 0
for num, name, src, srcn, code, cn, seq, n in mism:
    rs = by[num]
    if any(r['Station Code'].strip() == src for r in rs):
        later += 1
print('of those, how many do visit the source-station column later in the route:', later)

conn = sqlite3.connect('/workspace/rail/var/timetable.db')
print()
print('withheld stations and why (sample):')
for code, name, status, qid in conn.execute(
        "SELECT code, name, coord_status, coord_source_id FROM stations WHERE coord_status='withheld' LIMIT 8"):
    print(f'  {code:<6} {name:<24} {status:<9} {qid}')
