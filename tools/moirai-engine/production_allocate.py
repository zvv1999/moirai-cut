"""Assign reviewed, non-overlapping source intervals to a two-input production."""
import re
from pathlib import Path

from cut_io import HZ
from scan_audio import dump, probe


def assign(costs):
    """Minimum-cost rectangular assignment. None denotes an ineligible edge."""
    n, m = len(costs), len(costs[0])
    if n > m:
        raise ValueError(f'需 {n} 段不同实拍，只有 {m} 段通过复核')
    u, v, p, prev = [0]*(n+1), [0]*(m+1), [0]*(m+1), [0]*(m+1)
    for i in range(1,n+1):
        p[0] = i
        j = 0
        dist, used = [float('inf')]*(m+1), set()
        while p[j]:
            used.add(j)
            a = p[j]
            for b, weight in enumerate(costs[a-1],1):
                if b not in used and weight is not None:
                    x = weight-u[a]-v[b]
                    if x < dist[b]:
                        dist[b], prev[b] = x, j
            step, nxt = min((dist[b],b) for b in range(1,m+1) if b not in used)
            if step == float('inf'):
                raise ValueError(f'实拍时长或主体不满足第 {i} 个分配位置')
            for b in range(m+1):
                if b in used:
                    u[p[b]] += step
                    v[b] -= step
                else:
                    dist[b] -= step
            j = nxt
        while j:
            p[j] = p[prev[j]]
            j = prev[j]
    result = [None]*n
    for j in range(1,m+1):
        if p[j]:
            result[p[j]-1] = j-1
    return result


def source(a):
    return a['row']['originalSha256']


def supports_distinct(rows, shots):
    # Match the longest requirement against the longest available take of each file.
    capacity = {}
    for a in rows:
        if not a['eligible'] or a['code'] not in ('A','-'):
            continue
        r = a['row']
        length = r['originalEndTicks']-r['originalStartTicks']
        capacity[source(a)] = max(length, capacity.get(source(a),0))
    demand = sorted((s['durationTicks'] for s in shots),reverse=True)
    available = sorted(capacity.values(),reverse=True)
    return len(available)>=len(demand) and all(x<=y for x,y in zip(demand,available))


def remap(slots, rows, locks, cost_table):
    # Only called when a fully disjoint pair is impossible. Never repeat a take within
    # one film, never copy a locked shot elsewhere, and always change every open position.
    n = len(slots)
    original = assign(cost_table[:n])
    try:
        return recut(slots, rows, locks, cost_table, original)
    except ValueError:
        # The cheapest base can lock the only spare take long enough for a
        # replacement. Keep scarce takes free, then optimize visual relevance.
        demand = cost_table[n:]
        capacity = [sum(line[j] is not None for line in demand) for j in range(len(rows))]
        scale = 1 + 2*sum(max((abs(v) for v in line if v is not None),default=0)
                          for line in cost_table[:n])
        protected = [[v + scale*capacity[j] if v is not None and i in locks else v
                      for j,v in enumerate(line)] for i,line in enumerate(cost_table[:n],1)]
        revised = assign(protected)
        if original == revised:
            raise
        return recut(slots, rows, locks, cost_table, revised)


def recut(slots, rows, locks, cost_table, original):
    n = len(slots)
    locked = {original[k-1] for k in locks}
    free = [i for i in range(n) if i+1 not in locks]
    others = []
    for k,i in enumerate(free,n):
        row = []
        for j,v in enumerate(cost_table[k]):
            if v is None or j==original[i] or j in locked:
                row.append(None)
            else:
                row.append(v+100000*(j in original)+120*(source(rows[original[i]])==source(rows[j])))
        others.append(row)
    alternate = original.copy()
    for i,j in zip(free,assign(others),strict=True):
        alternate[i] = j
    if set(alternate)==set(original):
        raise ValueError('没有新增的实拍片段，无法生成有新内容的裂变片')
    return [rows[j] for j in original],[rows[j] for j in alternate]


def render_size(stream, vertical):
    # Match the native release recipe before laying out captions in project pixels.
    w,h = stream['width'],stream['height']
    if any(abs(item.get('rotation',0))%180==90 for item in stream.get('side_data_list',[])):
        w,h = h,w
    if vertical:
        units = min(w//9,h//16)//2*2
        w,h = 9*units,16*units
    if min(w,h)<2:
        raise ValueError('无效画面大小')
    k = min(1,1080/w,1920/h)
    return (int(w*k)//2*2,int(h*k)//2*2)


def caption_style(base, size, slots):
    width,height = size
    longest = max(len(slot['caption']) for slot in slots)
    px = int(min(.039*height, .83*width/max(1,longest)))
    if px<6:
        raise ValueError('字幕超出画布，请缩短台词')
    return dict(base,size=px,y=round(height*.24))


def cost(s, a):
    r = a['row']
    if r['originalEndTicks']-r['originalStartTicks'] < s['durationTicks']:
        return None
    desc = ' '.join(a[k] for k in ('action','framing','text','evidence'))
    hits = 0
    for keyword in s['cue']['any']:
        if keyword in desc:
            hits += 40 + 12*(keyword in a['action'])
        else:
            hits += min(16, 6*sum(keyword[i:i+2] in desc for i in range(len(keyword)-1)))
    # The main timeline takes its canvas from the opening clip. Avoid letting a
    # thumbnail-size asset set the entire project's resolution.
    penalty = 0
    if 'outputSize' in a and s['startTicks']==0:
        width,height = a['outputSize']
        if min(width,height)<720:
            penalty = 1000+720-min(width,height)
    return penalty-(hits + a['confidence']-95 + 2*(a['frame']==2) + 5*(a['code']=='A'))


def choose(slots, rows, locks=None, base=None, distinct=False):
    # A locked shot supplies the shared subject. Only the unlocked shots add demand.
    n = len(slots)
    more = [] if locks is None else [i for i in range(n) if i+1 not in locks]
    order = list(range(n))+more
    anchor = [i-1 for i in locks] if locks else list(range(n))
    costs = [[cost(slots[i], r) for r in rows] for i in order]
    candidates = [(costs[i][j], i) for i in anchor for j,r in enumerate(rows)
                  if r['code']=='A' and costs[i][j] is not None]
    if not candidates:
        raise ValueError('缺少可信且长度足够的主体实拍')
    _, first = min(candidates)
    for j,r in enumerate(rows):
        if r['code']!='A':
            costs[first][j] = None
        if base:
            for i,ref in enumerate(base[:n]):
                if costs[i][j] is not None:
                    costs[i][j] += 5*(source(ref)==source(r))
    if distinct:
        grouped = {}
        for j,r in enumerate(rows):
            grouped.setdefault(source(r),[]).append(j)
        groups = list(grouped.values())
    else:
        groups = [[j] for j in range(len(rows))]
    alternatives = [[min(((row[j],j) for j in group if row[j] is not None),default=(None,None))
                     for group in groups] for row in costs]
    try:
        indices = assign([[v[0] for v in row] for row in alternatives])
    except ValueError:
        if not more or distinct:
            raise
        return remap(slots, rows, locks, costs)
    picks = [alternatives[i][j][1] for i,j in enumerate(indices)]
    # Preserve a perfect assignment while preferring different camera files on recuts.
    def quality(x):
        seq = list(range(n))
        alt = seq.copy()
        for k,i in enumerate(more,n):
            alt[i] = k
        def same(a,b):
            return source(rows[x[a]])==source(rows[x[b]])
        score = sum(costs[k][j] for k,j in enumerate(x))
        for line in ([seq,alt] if more else [seq]):
            score += sum(42*same(a,b) for a,b in zip(line,line[1:]))
        return score+sum(110*same(i,alt[i]) for i in more)
    if len(order)<=60:
        best = quality(picks)
        for _ in range(3):
            before = best
            for i in range(len(picks)):
                for j in range(i+1,len(picks)):
                    if costs[i][picks[j]] is None or costs[j][picks[i]] is None:
                        continue
                    picks[i],picks[j] = picks[j],picks[i]
                    attempt = quality(picks)
                    if attempt < best:
                        best = attempt
                    else:
                        picks[i],picks[j] = picks[j],picks[i]
            if best==before:
                break
    ref = [rows[j] for j in picks[:n]]
    variation = ref.copy()
    for i,j in zip(more,picks[n:],strict=True):
        variation[i] = rows[j]
    return ref,variation


def reflow(lines,shots):
    if len(lines)==len(shots):
        return lines
    text = ''.join(lines)
    if len(text)<len(shots):
        raise ValueError('脚本短于生成镜数')
    total = sum(s['durationTicks'] for s in shots)
    natural = {len(''.join(lines[:i])) for i in range(1,len(lines))}
    end,prev,parts = 0,0,[]
    for k,shot in enumerate(shots,1):
        end += shot['durationTicks']
        target = round(end*len(text)/total)
        limit = len(text)-(len(shots)-k)
        cut = max(prev+1,min(limit,target))
        if k<len(shots):
            cut = min((a for a in natural if prev<a<=limit and abs(a-cut)<=1),
                      key=lambda a:abs(a-cut),default=cut)
        parts.append(text[prev:cut])
        prev = cut
    return parts


def slot(start,duration,number,line,query):
    terms = [s for s in re.split(r'[\s、，,|/]+',query) if s]
    if not terms:
        raise ValueError('缺少画面关键词')
    return dict(key=f'shot-{number}',startTicks=start,durationTicks=duration,caption=line,
                cue=dict(any=terms))


def allocate(c,w,rows,doc,plan):
    usable,dimensions = [],{}
    for a in rows:
        if not a['eligible'] or a['code'] not in ('A','-'):
            continue
        key=source(a)
        if key not in dimensions:
            file=Path(c['folder']) / a['row']['file']
            v=next(v for v in probe(file)['streams'] if v['codec_type']=='video' and not v.get('disposition',{}).get('attached_pic'))
            dimensions[key]=render_size(v,c.get('vertical'))
        usable.append(dict(a,outputSize=dimensions[key]))
    ends = {}
    for a in sorted(usable,key=lambda a:a['row']['originalStartTicks']):
        if ends.get(source(a),0)>a['row']['originalStartTicks']:
            raise ValueError('取样区间重复')
        ends[source(a)] = a['row']['originalEndTicks']
    original, fresh = [], []
    main = c['references'][0]['track']
    clips = doc['tracks'][main]['segments']
    for i,(s,line,q) in enumerate(zip(clips,c['fixedLines'],c['queries'],strict=True),1):
        t = s['target_timerange']
        a = round(t['start']*HZ/1e6)
        b = round((t['start']+t['duration'])*HZ/1e6)
        original.append(slot(a,b-a,i,line,q))
    editorial=bool(c.get('screenRevision'))
    if not editorial:
        ref,alt = choose(original,usable,locks=c['locks'])
    lines = []
    start = 0
    for section in plan['sections']:
        end = start+section['count']
        phrase = next(p for p in c['target']['script'] if p['role']==section['role'])
        scripts=c['captions']
        if editorial:
            index=len(lines)
            # Pauses inside a single voice line are not new shots.
            if len(scripts)==len(plan['shots']):
                lines+=scripts[index:index+section['count']]
            else:
                phases=c['references'][c['templateIndex']]['phases']
                number=next(i for i,r in enumerate(phases) if r['role']==section['role'])
                lines+=reflow(scripts[phases[number-1]['through'] if number else 0:phases[number]['through']],plan['shots'][start:end])
        else:
            lines += reflow(phrase['text'].split('，'),plan['shots'][start:end])
        start = end
    for i,(s,line) in enumerate(zip(plan['shots'],lines,strict=True),1):
        fresh.append(slot(s['startTicks'],s['durationTicks'],i,line,s['query']))
    if editorial:
        from production_screen import validate
        from production_diversity import plan as compose
        spans=validate(w,rows,c['products'][c['sku']])
        ref,alt,new=compose(w,c,usable,spans,original,fresh,plan['distinctSources'])
    else:
        new,_ = choose(fresh,usable,base=ref,distinct=plan['distinctSources'])
    picks = dict(reference=ref,variation=alt,script=new)
    sl = {m:[dict(s,cue=dict(s['cue'],neutral=r['code']=='-'))
             for s,r in zip(fresh if m=='script' else original,selected,strict=True)]
          for m,selected in picks.items()}
    original_ids = {a['loc'] for a in ref}
    relocated = [i for i,a in enumerate(alt,1) if a['loc'] in original_ids and i not in c['locks']]
    dump(w/'allocation-report.json',dict(relocated=relocated, eligible=len(usable),
        distinctSourceFiles={m:len({source(a)for a in selected})for m,selected in picks.items()}))
    dump(w/'picks.json',picks)
    return sl,picks
