"""Two inputs, native agent readings, regular published-cut production."""
import json
import re
import tempfile
from pathlib import Path

from cut_io import HZ, key_of
from production_intake import collect
from production_review import read
from reference_io import read_project
from scan_audio import dump, digest
from script_cut import tool
from production_resilience import retry, exclusive
from production_version import COLD


def cadence_track(draft, candidates):
    # A full-length overlay and a talking head can both look like primary tracks.
    # Prefer cuts backed by independent subtitle boundaries. Never guess on ties.
    def starts(track):
        return [s['target_timerange'].get('start',0) for s in track['segments']
                if s.get('visible',True) and s['target_timerange'].get('start',0)>0]
    captions = sorted({t for track in draft['tracks'] if track.get('type')=='text'
                       and not int(track.get('attribute',0) or 0)&2 for t in starts(track)})
    if len(captions)<2:
        return None
    scores=[]
    for i in candidates:
        track=draft['tracks'][i]
        cuts=starts(track)
        if not cuts or int(track.get('attribute',0) or 0)&2:
            continue
        hits=sum(any(abs(a-b)<=50000 for b in captions)for a in cuts)
        scores.append((2*hits/(len(cuts)+len(captions)),hits,i))
    scores.sort(reverse=True)
    if not scores or scores[0][0]<.7 or scores[0][1]<2:
        return None
    if len(scores)>1 and scores[0][0]-scores[1][0]<.18:
        return None
    return scores[0][2]


def open_reference(ref):
    draft=read_project(ref, pick_timing=cadence_track)
    main=draft['origin'].get('mainTrack')
    if main is None:
        main=next(i for i,t in enumerate(draft['tracks']) if t['type']=='video' and t['segments'])
    return draft,main


def reference_lengths(draft, main):
    # Measure at the same tick boundaries as the allocator, without rounding to ms.
    durations = []
    for seg in draft['tracks'][main]['segments']:
        t = seg['target_timerange']
        start = t.get('start', 0)
        duration = round((start + t['duration']) * HZ / 1e6) - round(start * HZ / 1e6)
        if duration <= 0:
            raise ValueError('参考工程存在无效镜头时长')
        durations.append(duration)
    return min(durations), max(durations)


def start(folder, reference):
    root, ref = (Path(p).expanduser().resolve(strict=True) for p in (folder,reference))
    if not root.is_dir() or root==ref or root in ref.parents or ref in root.parents:
        raise ValueError('请分别提供原片目录和参考工程')
    info=retry('library',lambda:tool('library',limit=1))
    lib=info['libraryId']
    draft,main=open_reference(ref)
    facts=retry('inspect',lambda:tool('knowledge',libraryId=lib,action='inspect',payload=dict(draft=draft,track=main)))
    shots=facts['shots']
    if len(shots)<2:
        raise ValueError('至少需要两镜才能局部裂变')
    parent=Path.home()/'Movies'/'Moirai'
    if root in parent.resolve().parents or parent.resolve()==root:
        raise ValueError('请单独选择素材目录')
    parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    w=Path(tempfile.mkdtemp(prefix='batch-',dir=parent))
    config=dict(directory=str(w),folder=str(root),libraryId=lib,products={},
                deferReview=True)
    intake=retry('sample',lambda:collect(config,w),w)
    canvas=draft.get('canvas_config',{})
    portrait=canvas.get('ratio')=='9:16' or (canvas.get('width',0) and
                abs(canvas.get('height',0)/canvas['width']-16/9)<.01)
    evidence=dict(libraryWorkflow=1,coldRevision=COLD,cutReview=True,vertical=bool(portrait),folder=str(root),reference=str(ref),referenceDigest=key_of(draft),
                  track=main,libraryId=lib,observed=shots)
    from production_board import min_chars
    from production_preflight import resolve
    profile=resolve(w,evidence,intake)
    from production_screen import prepare as screen_pages
    screen=screen_pages(w,evidence)
    evidence.update(queueHash=digest(w/'queue.json'),pagesHash=digest(w/'pages.json'))
    dump(w/'inputs.json',evidence)
    result=dict(coldRevision=COLD,screen=screen,stage='read-pages',directory=str(w),intake=intake,track=main,existingProfile=profile,
                needsQuality=not (w/'quality.json').is_file(),
                secondaryTracks=draft['origin'].get('secondaryVideoTracks',[]),
                shots=[dict(number=i+1,seconds=round(s['durationMs']/1000,3),
                            minChars=min_chars(s['durationMs']*.001),maxChars=max(1,int(s['durationMs']*.00345)),
                            subtitle=s.get('text','')[:120]) for i,s in enumerate(shots)],
                pages=[dict(file=str(w/'review'/f"{p['page']:02}.jpg"),count=len(p['cards']))
                       for p in read(w/'pages.json')])
    dump(w/'brief.json',result)
    return result


def text(value):
    if not isinstance(value,str) or not value.strip() or len(value)>100 or any(
            ch in value for ch in ('\0','\r','\n','[[',']]')):
        raise ValueError('描述或短句应为单行纯文本')
    return value.strip()


def inputs(w):
    evidence=read(w/'inputs.json')
    if digest(w/'queue.json')!=evidence['queueHash'] or digest(w/'pages.json')!=evidence['pagesHash']:
        raise ValueError('镜头证据清单已改变，请重新取样')
    if evidence['libraryId']!=tool('library',limit=1)['libraryId']:
        raise ValueError('已切换素材库')
    doc,main=open_reference(Path(evidence['reference']))
    if main!=evidence['track'] or key_of(doc)!=evidence['referenceDigest']:
        raise ValueError('参考工程已变化，须重新检查')
    for file,sha in read(w/'queue.json')['files'].items():
        base=Path(evidence['folder'])
        p=base/file
        if p.resolve()!=p or not p.is_relative_to(base) or digest(p)!=sha:
            raise ValueError('原片已变化，须重新取样')
    return evidence


def build(evidence, idea, w):
    profile=evidence.get('profile')
    subject=text(profile['alias'] if profile else idea['subject'])
    shots=evidence['observed']
    count=len(shots)
    lines=idea['lines']
    if len(lines)!=count:
        raise ValueError(f'应按参考写 {count} 行创意，收到 {len(lines)} 行')
    fixed, fresh, queries, next_queries=[],[],[],[]
    for i,row in enumerate(lines,1):
        if not isinstance(row,list) or len(row)!=4:
            raise ValueError(f'第 {i} 行应为原节奏旁白、原画面关键词、新旁白、新画面关键词')
        a,b,c,d=map(text,row)
        fixed.append(a)
        fresh.append(c)
        queries.append(b)
        next_queries.append(d)
    if re.sub(r'[\W_]+','',''.join(fixed))==re.sub(r'[\W_]+','',''.join(fresh)):
        raise ValueError('新脚本需有独立创意')
    sections,script=[],[]
    begin=0
    for end,role,intent,visual,framing,why in idea['phases']:
        if type(end)!=int or not begin<end<=count:
            raise ValueError('叙事分段没有顺序覆盖参考镜头')
        role=text(role)
        sections.append(dict(through=end,role=role,intent=text(intent),visual=text(visual),
                             framing=text(framing),reason=text(why)))
        script.append(dict(role=role,text='，'.join(fresh[begin:end]),cues=next_queries[begin:end]))
        begin=end
    if begin!=count:
        raise ValueError('叙事分段缺少最后的镜头')
    target_seconds=round(sum(s['durationMs']for s in shots)*.03)/30
    ref=dict(path=evidence['reference'],track=evidence['track'],style=text(idea['style']),phases=sections)
    identifier=w.name
    extra={}
    if evidence.get('screenRevision'):
        from production_phrases import check_brief, check_story
        check_story('reference',fixed)
        check_story('script',fresh)
        extra=dict(commercialBrief=check_brief(idea),screenRevision=evidence['screenRevision'])
    return dict(**extra,libraryWorkflow=evidence.get('libraryWorkflow'),directory=str(w),folder=evidence['folder'],references=[ref],libraryId=evidence['libraryId'],
                templateIndex=0,scope=identifier,sku='A',name=subject+' '+identifier,authorizeLocalLibrary=True,
                products={'A':dict(alias=subject,appearance=text(profile['appearance'] if profile else idea['appearance']))},
                style=dict(font='PingFang SC',size=52,y=510,color='#FFF8E8'),
                cold=True,reviewCuts=True,qualityRequired=True,vertical=evidence['vertical'],narration='local-stock',audioMap={},locks=[i for i in (1,3,5)if i<=count],
                **({'cutReview':True} if evidence.get('cutReview') else {}),
                fixedLines=fixed,queries=queries,nextQueries=next_queries,
                captions=fresh,target=dict(sku=subject,script=script,seconds=target_seconds))


def submit(w, order_type, planning):
    w=Path(w).expanduser().resolve(strict=True)
    if w.parent!=(Path.home()/'Movies'/'Moirai').resolve() or not re.fullmatch('batch-[a-z0-9_-]{8}',w.name):
        raise ValueError('请使用 start 输出的任务目录')
    with exclusive(w):
        return submit_locked(w,order_type,planning)


def submit_locked(w,order_type,planning):
    evidence=retry('validate-inputs',lambda:inputs(w),w)
    if evidence.get('screenRevision') and evidence.get('coldRevision')!=COLD:
        raise ValueError('制作版本不匹配，保留当前批次，需要配套引擎')
    from production_preflight import check_fixed
    check_fixed(w,evidence)
    config=build(evidence,read(w/'idea.json'),w)
    job=w/'工单.json'
    previous=read(job) if job.exists() else None
    if previous:previous.pop('reuseDirectory',None)
    if previous and previous!=config and (w/'published.json').exists():
        raise ValueError('已入库任务不能改写，须另建批次')
    dump(job,config)
    return order_type(config).run(planning=planning)


def main(args, order_type):
    if len(args)==3 and args[0]=='start':
        result=start(*args[1:])
    elif len(args)==2 and args[0] in ('storyboard','finish'):
        result=submit(args[1],order_type,args[0]=='storyboard')
    else:
        raise ValueError('production start 素材目录 参考工程 后依次执行 production storyboard、production finish 任务目录')
    print(json.dumps(result,ensure_ascii=False),flush=True)
