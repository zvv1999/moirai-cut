"""Rank only reviewed takes, then submit the corresponding released takes to Moirai."""
from cut_io import HZ,key_of
from scan_audio import dump
from production_catalog import rank

def match(c,rows,slots,mode,base=None):
    used=set()
    choices=[None]*len(slots)
    locks=set(c.get('locks',[])) if mode=='variation' else set()
    def identity(a):return a['row']['originalSha256']
    if mode=='variation':
        if not base or any(type(n)!=int or n<=0 or n>len(base)for n in locks):raise ValueError('锁镜序号无效')
        used.update(identity(a) for a in base)
        for n in locks:choices[n-1]=base[n-1]
    for i,s in enumerate(slots):
        if choices[i]:continue
        cue=s['cue']
        if not cue['any']:raise ValueError('未提供画面要求')
        illustration=cue.get('illustration')
        if illustration and (not cue.get('neutral') or cue.get('claim')):
            raise ValueError('合成说明镜只能用于无商品证明的过场')
        ranked=[]
        for a in rows:
            r=a['row']
            if (not a['eligible'] or a['code']!=('-' if cue.get('neutral') else c['sku'])
                    or identity(a) in used or r['originalEndTicks']-r['originalStartTicks']<s['durationTicks']):continue
            if a.get('illustration')!=illustration:continue
            action=a['action']
            words=action+' '+a['evidence']+' '+a['text']
            if any(term in words for term in cue.get('avoid',[])):continue
            score=s['catalogScores'].get(r['shotId'],0)
            if not score:continue
            score+=sum(9 for t in cue.get('prefer',[]) if t in words)+a['confidence']-95
            if a['frame']==2:score+=2
            ranked.append((score,key_of([mode,s['key'],r['id']]),a))
        if not ranked:raise ValueError(f'{mode} 第 {i+1} 镜缺符合要求的实拍 {cue}')
        a=max(ranked)[-1]
        choices[i]=a
        used.add(identity(a))
    return choices

def arrange(c,w,rows,doc,script):
    modes=c.get('modes',['reference','variation','script'])
    if not modes or any(m not in ('reference','variation','script') for m in modes):
        raise ValueError('需要至少一种有效制作模式')
    picks={}
    planned={}
    if 'reference' in modes or 'variation' in modes:
        tracks=doc['tracks']
        main=doc.get('origin',{}).get('mainTrack',next(i for i,t in enumerate(tracks)if t['type']=='video' and t['segments']))
        slots=[]
        def ticks(x):return round(x*HZ/1e6)
        for i,(seg,cue) in enumerate(zip(tracks[main]['segments'],c['cues'],strict=True)):
            span=seg['target_timerange']
            a=ticks(span['start'])
            b=ticks(span['start']+span['duration'])
            slots.append(dict(key=f'shot-{i+1}',startTicks=a,durationTicks=b-a,cue=cue))
        planned['reference']=slots
        rank(c,w,rows,slots,'catalog-reference.json')
        picks['reference']=match(c,rows,slots,'reference')
        if 'variation' in modes:
            planned['variation']=slots
            picks['variation']=match(c,rows,slots,'variation',picks['reference'])
    if 'script' in modes:
        s2=[]
        for shot,cue,text in zip(script['shots'],c['scriptCues'],c['captions'],strict=True):
            s2.append(dict(key=shot['key'],startTicks=shot['startTicks'],durationTicks=shot['durationTicks'],caption=text,cue=cue))
        planned['script']=s2
        rank(c,w,rows,s2,'catalog-script.json')
        picks['script']=match(c,rows,s2,'script')
    for group in planned.values():
        for s in group:s.pop('catalogScores',None)
    dump(w/'picks.json',picks)
    return planned,picks
