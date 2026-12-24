import csv, collections, re

P = '/workspace/rail/data/train_details_22122017.csv'

def load():
    with open(P, newline='', encoding='utf-8-sig') as f:
        r = csv.DictReader(f)
        return list(r)

rows = load()
print('data rows', len(rows))
print('columns', list(rows[0].keys()))

# NA / blank values per column
for col in rows[0].keys():
    na = sum(1 for r in rows if r[col].strip() in ('', 'NA', 'N/A'))
    if na:
        print(f'  blank/NA in {col!r}: {na}')

trains = collections.OrderedDict()
for r in rows:
    trains.setdefault(r['Train No'].strip(), []).append(r)
print('distinct train numbers', len(trains))
print('trains with one name', len({r['Train Name'].strip() for r in rows}))
multi_name = [t for t, rs in trains.items() if len({x['Train Name'].strip() for x in rs}) > 1]
print('train numbers with >1 name', len(multi_name), multi_name[:5])
for t in multi_name[:3]:
    print('   ', t, sorted({x['Train Name'].strip() for x in trains[t]}), 'rows', len(trains[t]))

codes = collections.defaultdict(set)
for r in rows:
    codes[r['Station Code'].strip()].add(r['Station Name'].strip())
print('distinct station codes', len(codes))
print('codes with >1 station name', sum(1 for k, v in codes.items() if len(v) > 1))
print('station names with >1 code', sum(1 for k, v in collections.Counter(
    (r['Station Code'].strip(), r['Station Name'].strip()) for r in rows).items() if False))
namecodes = collections.defaultdict(set)
for r in rows:
    namecodes[r['Station Name'].strip()].add(r['Station Code'].strip())
print('station names mapping to >1 code', sum(1 for v in namecodes.values() if len(v) > 1),
      [k for k, v in namecodes.items() if len(v) > 1][:5])

# sequence integrity
bad_seq = 0
dup_station = 0
for t, rs in trains.items():
    seqs = [int(x['SEQ']) for x in rs]
    if seqs != list(range(1, len(rs) + 1)):
        bad_seq += 1
    if len({x['Station Code'] for x in rs}) != len(rs):
        dup_station += 1
print('trains whose SEQ is not 1..n', bad_seq)
print('trains visiting the same station code twice', dup_station)

# time parsing
T = re.compile(r'^(\d{2}):(\d{2}):(\d{2})$')
bad_time = collections.Counter()
for r in rows:
    for c in ('Arrival time', 'Departure Time'):
        v = r[c].strip()
        if not T.match(v):
            bad_time[(c, v)] += 1
print('non HH:MM:SS time values', sum(bad_time.values()), bad_time.most_common(5))

zero_arr = sum(1 for r in rows if r['Arrival time'].strip() == '00:00:00')
zero_dep = sum(1 for r in rows if r['Departure Time'].strip() == '00:00:00')
print('arrival 00:00:00', zero_arr, 'departure 00:00:00', zero_dep)
print('arrival 00:00:00 that are not seq 1', sum(1 for t, rs in trains.items() for r in rs
      if r['Arrival time'].strip() == '00:00:00' and int(r['SEQ']) != 1))

# distance
badd = [r for r in rows if not re.match(r'^\d+(\.\d+)?$', r['Distance'].strip())]
print('non-numeric distance', len(badd), [(r['Train No'], r['Station Code'], r['Distance']) for r in badd[:5]])
# distance non-monotonic within train
nonmono = 0
for t, rs in trains.items():
    ds = []
    ok = True
    for r in rs:
        try:
            ds.append(float(r['Distance']))
        except ValueError:
            ok = False
            break
    if ok and ds != sorted(ds):
        nonmono += 1
print('trains with non-monotonic distance', nonmono)

# midnight crossing: departure times not monotonic
def secs(v):
    h, m, s = v.split(':')
    return int(h) * 3600 + int(m) * 60 + int(s)
crossing = 0
same = 0
for t, rs in trains.items():
    times = [secs(r['Departure Time']) for r in rs if r['Departure Time'] != '00:00:00']
    drops = sum(1 for a, b in zip(times, times[1:]) if b < a)
    if drops:
        crossing += 1
    if len(times) > 1 and all(a == b for a, b in zip(times, times[1:])):
        same += 1
print('trains with a backward departure jump (crosses midnight at least once)', crossing)
print('trains where every departure time is identical', same)

# same arrival == departure (no dwell) and arrival after departure
nodwell = 0
arr_after_dep = 0
for r in rows:
    a, d = r['Arrival time'].strip(), r['Departure Time'].strip()
    if T.match(a) and T.match(d) and a != '00:00:00' and d != '00:00:00':
        if a == d:
            nodwell += 1
        elif secs(d) < secs(a):
            arr_after_dep += 1
print('stops with arrival == departure', nodwell)
print('stops where departure is earlier than arrival (same day)', arr_after_dep)

# trains spanning more than 24h
long_trains = 0
for t, rs in trains.items():
    d0 = rs[0]['Departure Time'].strip()
    dN = rs[-1]['Arrival time'].strip()
    if T.match(d0) and T.match(dN):
        span = secs(dN) - secs(d0)
        if span < 0:
            long_trains += 1
print('trains whose last arrival is earlier in the clock than the first departure', long_trains)

# source/destination consistency
inconsistent = 0
for t, rs in trains.items():
    src = {(r['Source Station'], r['Destination Station']) for r in rs}
    if len(src) > 1:
        inconsistent += 1
print('trains with inconsistent source/destination across rows', inconsistent)
# first row station == source station?
mismatch_first = sum(1 for t, rs in trains.items() if rs[0]['Station Code'] != rs[0]['Source Station'])
mismatch_last = sum(1 for t, rs in trains.items() if rs[-1]['Station Code'] != rs[-1]['Destination Station'])
print('trains whose first stop != source station', mismatch_first)
print('trains whose last stop != destination station', mismatch_last)
print('max stops in a train', max(len(v) for v in trains.values()))
print('min stops in a train', min(len(v) for v in trains.values()))
