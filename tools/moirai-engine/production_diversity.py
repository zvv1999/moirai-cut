"""Plan using agent-approved intervals; compare decoded sequences across files."""
from functools import lru_cache
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from cut_io import HZ, key_of
from scan_audio import dump, digest, ff
from production_review import read
from production_allocate import source

STEP = HZ//4


def fingerprint(frame):
    # Thresholds around each frame's own mean also catch modest grade changes.
    mean = sum(frame)//len(frame)
    return (mean, max(frame)-min(frame),
            int.from_bytes(bytes(v>mean for v in frame),'big'),
            int.from_bytes(bytes(v>mean+22 for v in frame),'big'))


def samples(w,root,row):
    r=row['row']
    a,b=r['originalStartTicks'],r['originalEndTicks']
    cache=w/'motion'/f"{key_of(['luma-v1',r])}.bin"
    if not cache.is_file():
        data=ff('-threads',2,'-ss',a/HZ,'-i',root/r['file'],'-map','0:V:0','-t',(b-a)/HZ,
                '-an','-filter_threads',1,'-vf','fps=4,scale=12:16:flags=area,format=gray','-f','rawvideo','-')
        if not data or len(data)%192:raise ValueError('画面序列不完整 '+row['loc'])
        cache.parent.mkdir(exist_ok=True)
        cache.write_bytes(data)
        dump(cache.with_suffix('.json'),dict(sha=digest(cache)))
    if cache.is_symlink() or digest(cache)!=read(cache.with_suffix('.json'))['sha']:
        raise ValueError('画面比对缓存变化')
    data=cache.read_bytes()
    return [(a+i//192*STEP+STEP//2,fingerprint(data[i:i+192])) for i in range(0,len(data),192)]


def similar(x,y):
    return (min(x[1],y[1])>24 and abs(x[0]-y[0])<26
            and (x[2]^y[2]).bit_count()+(x[3]^y[3]).bit_count()<=35)


def overlap(x,y):
    # Consecutive matches and total coverage are both relevant for re-edited montages.
    if len(x)>len(y):x,y=y,x
    prev=[0]*(len(y)+1)
    total=longest=0
    for a in x:
        row=[0]
        for j,b in enumerate(y):
            row.append(prev[j]+1 if similar(a,b) else 0)
        run=max(row)
        total+=int(run>0)
        longest=max(longest,run)
        prev=row
    return round(total/max(1,len(x)),3),longest


def conflict(pair):
    ratio,run=pair
    return run>=3 or ratio>=.18


def starts(span,d):
    a,b=span['start'],span['end']-d
    if a>b:return []
    mid=(a+b)//2
    # Include scene boundaries. Keep search bounded even on a long continuous shot.
    values={a,b,mid}
    for left,right,*_ in span['cells']:
        for k in (left,right-d):
            if a<=k<=b:values.add(k)
    ordered=sorted(values)
    if len(ordered)>14:
        return sorted({ordered[round(i*(len(ordered)-1)/13)]for i in range(14)}|{mid})
    return ordered


def describe(span,a,b):
    weights={}
    details=[]
    for l,r,role,phrase in span['cells']:
        dt=min(r,b)-max(l,a)
        if dt>0:
            weights[role]=weights.get(role,0)+dt
            if phrase not in details:details.append(phrase)
    return max(weights,key=weights.get),'、'.join(details),list(weights)


def candidates(slot,rows,spans,frames,slow=False):
    duration=slot['durationTicks']
    out=[]
    for row in rows:
        loc=row['loc']
        hit=slot.get('catalogScores',{}).get(row['row'].get('shotId'),0)
        if 'catalogScores' in slot and not hit:continue
        possible=[]
        for span in spans[loc]:
            length=min(duration,span['end']-span['start'])
            if length<duration:
                # Slow short, silent inserts only. No freeze, replay or shortened locks.
                if not slow or duration>5*HZ:continue
                length=length//(HZ//30)*(HZ//30)
                if length*100<65*duration:continue
            for start in starts(span,length):
                end=start+length
                pic=tuple(p for t,p in frames[loc] if start<=t<end)
                if not pic:continue
                role,detail,roles=describe(span,start,end)
                score=hit+min(6,row['confidence']-94)+(8 if span['mark']=='净' else 0)
                # Clean motion, restrained internal cuts, and a usable opening canvas.
                score-=2*max(0,len(roles)-2)
                if length<duration:score-=110+round(190*(1-length/duration))
                score+=4*(row['code']=='A')
                if not slot['startTicks'] and min(row['outputSize'])<720:score-=200
                item=dict(row,selectedStart=start,selectedEnd=end,playTicks=duration,visualRole=role,
                          visualDetail=detail,visualRoles=roles,qualityMark=span['mark'],
                          safeRange=[span['start'],span['end']])
                possible.append((score,item,pic))
        possible.sort(key=lambda x:-x[0])
        retained=[]
        for opt in possible:
            if any(abs(other[1]['selectedStart']-opt[1]['selectedStart'])<duration*.18 for other in retained):
                continue
            retained.append(opt)
            if len(retained)==5:break
        out.extend(retained)
    out.sort(key=lambda x:-x[0])
    return out


class Insufficient(ValueError):pass

def plan(w,c,rows,spans,original,fresh,distinct):
    pool=[a for a in rows if spans[a['loc']]]
    if not pool:raise ValueError('无干净素材区间，请补不带字的原片')
    with ThreadPoolExecutor(max_workers=3) as workers:
        frames=dict(zip((r['loc']for r in pool),workers.map(lambda r:samples(w,Path(c['folder']),r),pool),strict=True))
    def uid(item):return item['loc'],item['selectedStart'],item['selectedEnd']
    vectors={}
    @lru_cache(maxsize=80000)
    def likeness(x,y):return overlap(vectors[x],vectors[y])
    def compare(x,y):return likeness(*sorted([uid(x),uid(y)]))
    def solve(slots,variant=False,previous=None,unique=False,slow=False):
        n=len(slots)
        options={}
        locks=set(i-1 for i in c['locks']) if variant else set()
        free=set(range(n))-locks if variant else set()
        for i,slot in enumerate(slots):
            opts=candidates(slot,pool,spans,frames,slow=slow)
            if not opts:
                raise Insufficient(f"第 {i+1} 镜没有 {slot['durationTicks']/HZ:.2f} 秒连续干净画面，请补原片")
            for _,item,vector in opts:vectors[uid(item)]=vector
            options[i]=opts
            if i in free:options[n+i]=opts
        order=sorted(options,key=lambda i:(len({item['loc']for _,item,_ in options[i]}),
                                            -slots[i%n]['durationTicks'],i))
        states=[(0,{})]
        for pos in order:
            trials=[]
            for score,placed in states:
                accepted=0
                for points,item,_ in options[pos]:
                    penalty=0
                    for j,other in placed.items():
                        same=(pos<n)==(j<n) or pos in locks or j in locks
                        swapped=pos%n==j%n
                        if not same and not swapped:
                            if other['loc']==item['loc']:penalty+=140
                            continue
                        if item['loc']==other['loc']:break
                        if source(item)==source(other):
                            if unique:break
                            penalty+=20
                        value=compare(other,item)
                        if conflict(value):break
                        penalty+=int(value[0]*100)
                        if item['visualRole']==other['visualRole']:
                            penalty+=42 if swapped or abs(pos%n-j%n)==1 else 15
                        if item['visualDetail']==other['visualDetail']:penalty+=120
                    else:
                        if previous:
                            for i,other in enumerate(previous):
                                ratio,_=compare(other,item)
                                penalty+=round(ratio*(65 if i==pos else 25))
                                if uid(other)==uid(item):penalty+=60
                        trials.append((score+points-penalty,{**placed,pos:item}))
                        accepted+=1
                        if accepted>=max(32,n*2):break
            if not trials:
                raise Insufficient(f'第 {pos%n+1} 镜没有可替换且不重复的干净区间，请补不同动作或景别。详见 screen-proof.json')
            states=sorted(trials,key=lambda s:-s[0])[:40]
        for _,selected in states:
            base=[selected[i] for i in range(n)]
            alt=[selected[n+i] if i in free else selected[i] for i in range(n)]
            if not all(any(a['code']=='A' for a in film) for film in [base,alt]):continue
            if variant and not ({r['loc']for r in alt}-{r['loc']for r in base}):continue
            return base,alt
        raise Insufficient('缺少可确认的商品主镜头或不同实拍，未复用同一片段凑数')
    def assign(slots,**kw):
        try:return solve(slots,**kw)
        except Insufficient:
            return solve(slots,slow=True,**kw)
    ref,alt=assign(original,variant=True)
    new,_=assign(fresh,previous=ref,unique=distinct)
    selected=dict(reference=ref,variation=alt,script=new)
    proof={}
    for mode,items in selected.items():
        pairs=[]
        for i,a in enumerate(items):
            for j,b in enumerate(items[:i]):
                ratio,run=compare(a,b)
                if conflict((ratio,run)):raise ValueError('选镜含重复画面')
                pairs.append(dict(pair=[j+1,i+1],coverage=ratio,consecutive=run))
        proof[mode]=dict(pairs=pairs,segments=[dict(loc=a['loc'],start=a['selectedStart'],end=a['selectedEnd'],
                            rate=(a['selectedEnd']-a['selectedStart'])/a['playTicks'],role=a['visualRole'],details=a['visualDetail'],safe=a['safeRange']) for a in items])
    proof['replaced']=[dict(number=i+1,match=compare(a,b))for i,(a,b) in enumerate(zip(ref,alt)) if i+1 not in c['locks']]
    dump(w/'visual-plan.json',proof)
    return ref,alt,new
