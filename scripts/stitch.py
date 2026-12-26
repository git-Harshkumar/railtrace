import json, re, sys
from parse6 import load, rows_for

DAYW={'M','Tu','W','Th','F','Sa','Su','S','T'}
def is_days(st):
    st=st.strip()
    if st.startswith('Except'): return True
    if st=='Daily': return True
    parts=[p.strip() for p in re.split(r'[,\/]',st) if p.strip()]
    return bool(parts) and all(p in DAYW for p in parts)

def tmin(s):
    if not s: return None
    h,m=s.replace(':','.').split('.')
    return int(h)*60+int(m)

def order_block(rs):
    rs=sorted(rs,key=lambda r:-r['y'])
    seq=[tmin(r['d'] or r['a']) for r in rs]
    seq=[t for t in seq if t is not None]
    up=down=0
    for i in range(1,len(seq)):
        d=seq[i]-seq[i-1]
        if d>0: up+=1
        elif d<0: down+=1
    if down>up: rs=list(reversed(rs))
    return rs

def stitch(rows):
    blocks={}
    for r in rows:
        blocks.setdefault((r['table'],r['page'],r['block']),[]).append(r)
    seqs=[(k,order_block(v)) for k,v in blocks.items()]
    # drop stations without a time: they are pass-throughs, not stops
    seqs=[(k,[r for r in rs if (r['a'] or r['d'])]) for k,rs in seqs]
    seqs=[(k,rs) for k,rs in seqs if rs]
    if not seqs: return []
    seqs.sort(key=lambda kv:-len(kv[1]))
    base=[dict(r) for r in seqs[0][1]]
    for k,rs in seqs[1:]:
        names=[r['name'] for r in base]
        uniq=[r for r in rs if r['name'] not in names]
        if not uniq: continue
        shared=[i for i,r in enumerate(rs) if r['name'] in names]
        if not shared: continue
        prev_idx=max([i for i in shared if i<rs.index(uniq[0])],default=None)
        prev_name=rs[prev_idx]['name'] if prev_idx is not None else None
        nxt=None
        for r in rs:
            if r['name'] in names and rs.index(r)>rs.index(uniq[-1]): nxt=r['name']; break
        ins=len(base)
        if prev_name is not None: ins=names.index(prev_name)+1
        elif nxt is not None: ins=names.index(nxt)
        for j,r in enumerate(uniq): base.insert(ins+j,dict(r))
    # dedupe by name keeping first, merging times
    out=[]
    seen={}
    for r in base:
        if r['name'] in seen:
            o=seen[r['name']]
            for f in ('a','d'):
                if not o[f] and r[f]: o[f]=r[f]
            if o['km'] is None: o['km']=r['km']
            continue
        seen[r['name']]=r; out.append(r)
    day=1; prev=None
    for r in out:
        t=tmin(r['d'] or r['a'])
        if t is not None:
            if prev is not None and t < prev: day+=1
            prev=t
        r['day']=day
    return out

def running_days(rows):
    got=[]
    for r in rows:
        if r['days'] and is_days(r['days']): got.append(r['days'])
    if not got: return None
    # most specific (longest) token wins
    return sorted(set(got),key=len)[-1]

if __name__=='__main__':
    num=sys.argv[1]; tabs=[int(x) for x in sys.argv[2].split(',')]
    pages=load(tabs)
    rows=rows_for(pages,num)
    out=stitch(rows)
    print(f"train {num}: {len(out)} stops  days={running_days(rows)}")
    for r in out:
        print(f"  d{r['day']} t{r['table']:>2}p{r['page']:<2} {str(r['km']).rjust(5)} {r['name'][:34]:<34} a={str(r['a']):>5} d={str(r['d']):>5}")
