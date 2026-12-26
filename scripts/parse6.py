import json, re, sys, collections

TIME = re.compile(r'^\d{1,2}[.:]\d{2}$')
NUM  = re.compile(r'^(\d{5})\**$')
PAIR = re.compile(r'^(\d{5})\**/(\d{5})\**$')
EXACT = {'From','To','Table','No.','No','Number','Km','Km.','Dep.','Arr.','a','d','via','TA'}
STARTS = ('TRAIN NAME','From Table','To Table','Table No','Table Number','Days of','station',
          'originating','destination','Class of','TA G','via ','Except','Daily','*','#',
          'accommodation','ing station','dation','at destination','at originating')

def is_label(st):
    return st in EXACT or any(st.startswith(l) for l in STARTS)

DAYW={'M','Tu','W','Th','F','Sa','Su','S','T'}
def is_days(st):
    st=st.strip()
    if st=='Daily' or st.startswith('Except'): return True
    parts=[p.strip() for p in re.split(r'[,\/]',st) if p.strip()]
    return bool(parts) and all(p in DAYW for p in parts)

def is_name(st):
    return (bool(re.search(r'[A-Za-z]',st)) and ',' not in st and not re.search(r'\d',st)
            and not is_label(st))

def clusters(xs,tol=10):
    xs=sorted(xs);out=[]
    for x in xs:
        if out and x-out[-1][-1]<=tol: out[-1].append(x)
        else: out.append([x])
    return [sum(c)/len(c) for c in out]

def nearest(cols,x,tol=13):
    best=None;bd=1e9
    for i,c in enumerate(cols):
        d=abs(c-x)
        if d<bd: bd=d;best=i
    return best if bd<=tol else None

def blocks(rows):
    hs=[i for i,(y,its) in enumerate(rows) if any('Train Number' in s for x,s in its)]
    return [(h, hs[k+1] if k+1<len(hs) else len(rows)) for k,h in enumerate(hs)]

def geometry(rows,h,end):
    km_label=None
    for i in range(h,end):
        for x,s in rows[i][1]:
            if s.strip() in ('Km','Km.'):
                km_label=x; break
        if km_label is not None: break
    trains=[]
    for x,s in rows[h][1]:
        if s.strip().startswith('Train'): continue
        for tok in s.replace(',',' ').split():
            m=PAIR.match(tok) or NUM.match(tok)
            if m:
                for g in m.groups():
                    if g: trains.append((x,g))
    cols=clusters([t[0] for t in trains],10) if trains else []
    if km_label is None:
        cand=collections.Counter()
        for i in range(h+1,end):
            for x,s in rows[i][1]:
                st=s.strip()
                if re.fullmatch(r'\d{1,4}',st) and nearest(cols,x,11) is None:
                    cand[round(x)]+=1
        km_label = cand.most_common(1)[0][0] if cand else 40
    cands=[]
    for i in range(h+1,end):
        for x,s in rows[i][1]:
            st=s.strip()
            if not is_name(st): continue
            if nearest(cols,x,11) is not None: continue
            if km_label+8 <= x <= km_label+95: cands.append(round(x))
    if cands:
        name_x=min(cands)
        near=[c for c in cands if c<=name_x+6]
        name_x=collections.Counter(near).most_common(1)[0][0]
    else:
        name_x=km_label+17
    name_lo, name_hi = name_x-10, name_x+48
    mkx=sorted({round(x) for i in range(h+1,end) for x,s in rows[i][1] if s.strip() in ('a','d')})
    mkcols=clusters(mkx,8) if mkx else []
    return cols,trains,km_label,name_x,name_lo,name_hi,mkcols

def parse_block(rows,h,end):
    cols,trains,km_x,name_x,name_lo,name_hi,mkcols = geometry(rows,h,end)
    if not trains: return None
    colmap={}
    for x,n in trains:
        i=nearest(cols,x,13)
        if i is None: continue
        colmap.setdefault(i,[])
        if n not in colmap[i]: colmap[i].append(n)
    half_col = {i:(0 if cols[i]<name_lo else 1) for i in colmap}
    half_mk  = {j:(0 if m<name_lo else 1) for j,m in enumerate(mkcols)}

    # body starts at the first row that is a station name, a marker, or a km value
    first=end
    for i in range(h+1,end):
        y,its=rows[i]
        for x,s in its:
            st=s.strip()
            if name_lo<=x<=name_hi and is_name(st): first=i; break
            if st in ('a','d') and any(abs(x-m)<=8 for m in mkcols): first=i; break
            if re.fullmatch(r'\d{1,4}',st) and abs(x-km_x)<=9: first=i; break
        if first==i: break
    if first==end: return None

    days={}
    for i in range(h+1,first):
        for x,s in rows[i][1]:
            st=s.strip()
            if not st or TIME.match(st): continue
            if is_days(st):
                c=nearest(cols,x,13)
                if c is not None: days[c]=(days.get(c,'')+' '+st).strip()

    kmrows=[];marks=[];namerows=[];timerows=[]
    for i in range(first,end):
        y,its=rows[i]
        nm=[];km=None;mk=[];tm={}
        for x,s in its:
            st=s.strip()
            if not st: continue
            if st in ('a','d') and mkcols and any(abs(x-m)<=8 for m in mkcols):
                j=min(range(len(mkcols)), key=lambda k: abs(x-mkcols[k]))
                mk.append((j,st))
            elif TIME.match(st):
                c=nearest(cols,x,13)
                if c is not None: tm[c]=st
            elif re.fullmatch(r'\d{1,4}',st) and abs(x-km_x)<=9:
                km=int(st)
            elif name_lo<=x<=name_hi and is_name(st):
                nm.append((x,st))
        if km is not None: kmrows.append((y,km))
        if nm:
            parts=[]
            for x,s in sorted(nm):
                if parts and s[:1].islower(): parts[-1]=parts[-1]+s
                else: parts.append(s)
            namerows.append([y,' '.join(parts),mk,tm,km])
        elif mk: marks.append([y,mk,tm])
        elif tm: timerows.append((y,tm))

    for y,tm in timerows:
        best=None;bd=99
        for m in marks:
            d=abs(m[0]-y)
            if m[0]>=y-1 and d<bd: bd=d;best=m
        if best is not None and bd<=6: best[2].update(tm)
        else:
            best=None;bd=99
            for nr in namerows:
                d=abs(nr[0]-y)
                if d<bd: bd=d;best=nr
            if best is not None and bd<=6: best[3].update(tm)

    # Group wrapped names. A real station row always carries a km, a time or a
    # marker; a row with none of those, within 9pt of another name row, is a
    # fragment of that name ('(T)', 'Jn.', 'dra Bose Gomoh') and is absorbed
    # rather than promoted to a station of its own.
    def is_fragment(km, tm, mk):
        return km is None and not tm and not mk

    groups=[]
    for y,nm,mk,tm,km in namerows:
        frag=is_fragment(km,tm,mk)
        if groups:
            g=groups[-1]
            gy=g['y']
            if 0<gy-y<=9:
                if frag:
                    g['name'] += (nm if nm[:1].islower() else ' '+nm)
                    g['lines'].append((mk,tm))
                    continue
                if g['frag']:
                    g['name'] += (nm if nm[:1].islower() else ' '+nm)
                    g['lines'].append((mk,tm))
                    g['km']=km; g['inline_km']=km; g['frag']=False
                    continue
                if g['inline_km'] is None and km is None:
                    between=[k for ky,k in kmrows if y<ky<gy]
                    if len(between)==1:
                        g['name'] += (nm if nm[:1].islower() else ' '+nm)
                        g['lines'].append((mk,tm))
                        g['km']=between[0]; g['inline_km']=None
                        continue
        groups.append({'y':y,'name':nm,'lines':[(mk,tm)],'km':km,'inline_km':km,'frag':frag})

    stops=[]
    for g in groups:
        gy=g['y']; km=g['km']
        if km is None:
            best=None;bd=99
            for ky,kv in kmrows:
                d=abs(ky-gy)
                if d<bd: bd=d;best=kv
            if bd<=7: km=best
        arr={};dep={}
        for mk,tm in g['lines']:
            inline={}
            for j,letter in mk: inline[half_mk.get(j)]=letter
            for c,v in tm.items():
                hf=half_col.get(c)
                letter=inline.get(hf)
                if letter=='a': arr[c]=v
                elif letter=='d': dep[c]=v
                else: arr.setdefault(c,v); dep.setdefault(c,v)
        stops.append({'y':gy,'name':g['name'],'km':km,'a':arr,'d':dep})

    for my,mk,tm in marks:
        letters={}
        for j,letter in mk: letters[half_mk.get(j)]=letter
        best=None;bd=99
        for s in stops:
            d=abs(s['y']-my)
            if d<bd: bd=d;best=s
        if best is None or bd>7: continue
        for c,v in tm.items():
            hf=half_col.get(c); letter=letters.get(hf)
            if letter=='a': best['a'].setdefault(c,v)
            elif letter=='d': best['d'].setdefault(c,v)
    return {'cols':cols,'colmap':colmap,'days':days,'stops':stops,'half_col':half_col,
            'km_x':km_x,'name_x':name_x}

def parse_page(pg):
    return [b for h,e in blocks(pg['rows']) for b in [parse_block(pg['rows'],h,e)] if b]

def load(tables):
    out=[]
    for t in tables:
        j=json.load(open('tables/%d.json'%t))
        for pg in j['pages']:
            for bi,b in enumerate(parse_page(pg) or []): out.append((t,pg['p'],bi,b))
    return out

def rows_for(pages,num):
    res=[]
    for t,p,bi,b in pages:
        col=None
        for i,nums in b['colmap'].items():
            if num in nums: col=i;break
        if col is None: continue
        for s in b['stops']:
            res.append({'table':t,'page':p,'block':bi,'name':s['name'],'km':s['km'],
                        'a':s['a'].get(col),'d':s['d'].get(col),'y':s['y'],
                        'days':b['days'].get(col),'half':b['half_col'].get(col)})
    return res

if __name__=='__main__':
    num=sys.argv[1];tabs=[int(x) for x in sys.argv[2].split(',')]
    pages=load(tabs)
    for r in rows_for(pages,num):
        print(f"t{r['table']:>2}p{r['page']:<2}b{r['block']} h{r['half']} {str(r['km']).rjust(4)} {r['name'][:32]:<32} a={str(r['a']):>5} d={str(r['d']):>5} {r['days'] or ''}")
