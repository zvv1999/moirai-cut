"""The local library owns source identity, boundaries, observations and ranking."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os

from cut_io import HZ
from library_link import attach, checked
from production_review import api, read
from scan_audio import digest, dump, probe
from script_cut import tool


def pages(name, lib, **query):
    offset = 0
    while True:
        part = tool(name, libraryId=lib, offset=offset, limit=100, **query)
        yield part
        size = len(part['items'])
        if size < 100:
            break
        offset += size


def source_segments(lib, source, sha, work):
    result = []
    windows = []
    first = None
    while True:
        doc = tool('inspect_source', libraryId=lib, sourceId=source, offset=len(result), limit=100)
        if (doc['sourceSha256'] != sha or doc['sourceId'] != source or doc['ticksPerSecond'] != HZ
                or not doc['segments'] or (first and first['revision'] != doc['revision'])):
            raise ValueError('原片或拆镜版本发生变化')
        first = first or doc
        result.extend(doc['segments'])
        windows.extend(doc['windows'])
        if len(result) >= doc['segmentCount']:
            break
    if len(result) != doc['segmentCount'] or any(seg['segment'] != n or
            seg['startTicks'] != (result[n-1]['endTicks'] if n else 0)
            or seg['endTicks'] <= seg['startTicks'] for n,seg in enumerate(result)):
        raise ValueError('素材库的镜头区间不连续')
    return first['revision'], result, windows


def choose_segments(segments, existing):
    """Respect authored ranges and prior rejections; never add a parallel cut over them."""
    add, keep = [], set()
    for seg in segments:
        old=seg.get('observation')
        if old:
            keep.update(link['shotId'] for link in old['links'])
            continue
        overlaps=[t for t in existing if t['startTicks'] < seg['endTicks']
                  and t['endTicks'] > seg['startTicks']]
        if overlaps:
            keep.update(t['id'] for t in overlaps)
        elif not seg.get('shotId'):
            add.append(seg['segment'])
    return add,keep


def inspect(lib, root, work, name, sha, prior, shots):
    source=prior and prior['id']
    if not source or (prior.get('linkedOriginal') and not prior.get('originalOnline',True)):
        source=attach(root,name,sha,lib,source_only=True)['sourceId']
    owned=[s for s in shots if s['sourceId']==source and s['status']!='deleted']
    direct=any(s.get('directUpload') for s in owned)
    rev,segments,windows=(None,[],[]) if direct else source_segments(lib,source,sha,work)
    add,keep=choose_segments(segments,owned)
    if direct:
        keep.update(s['id'] for s in owned)
    if add:
        reply=api(lib,'sources/'+source+'/breakdown/select',dict(revision=rev,indices=add))
        keep.update(reply['shotIds'])
    rows=[]
    for page in pages('semantic_queue',lib,sourceId=source,includeDone=True):
        for t in page['items']:
            if t['shotId'] not in keep:
                continue
            if t['sha256']!=sha or t['sourceId']!=source:
                raise ValueError('素材库分镜来源不符')
            # A three-frame archive can inform review but is not a four-frame observation.
            semantic=t['semantic']
            if semantic and semantic['method']=='work-source':
                semantic=None
            rows.append(dict(file=name,sourceId=source,shotId=t['shotId'],id=t['key'],
                       dictionaryId=page['dictionaryId'],baseRevision=t['baseRevision'],
                       originalSha256=sha,originalStartTicks=t['startTicks'],originalEndTicks=t['endTicks'],
                       sampleTicks=t['atTicks'],semantic=semantic))
    rows.sort(key=lambda r:r['originalStartTicks'])
    pending=[row for row in rows if not row['semantic']]
    ids=[win['id'] for win in windows if any(win['startTicks']<r['originalEndTicks'] and
          win['endTicks']>r['originalStartTicks'] for r in pending)]
    sheets=[]
    for i in range(0,len(ids),8):
        item=tool('visual_evidence',libraryId=lib,sourceId=source,revision=rev,
                  ids=ids[i:i+8],evidence_dir=work/'source-evidence')
        for sheet,file in zip(item['sheets'],item['imagePaths'],strict=True):
            if digest(Path(file))!=sheet['digest']:
                raise ValueError('取样证据与素材库不符')
            sheets.append(dict(id=sheet['id'],times=sheet['times'],image=file))
    for i in range(0,len(rows),8):
        group=rows[i:i+8]
        images=tool('semantic_frames',libraryId=lib,evidence_dir=work/'semantic-frames',
                    rows=[dict(shotId=r['shotId'],key=r['id']) for r in group])
        for row,file in zip(group,images['imagePaths'],strict=True):
            target=work/'cards'/(row['id']+'.jpg')
            if target.is_symlink():
                raise ValueError('证据路径异常')
            os.replace(file,target)
            row['cardSha256']=digest(target)
    context=[dict(segment=s['segment'],spoken=s.get('spoken'),observation=s.get('observation')) for s in segments
             if s.get('spoken') or s.get('observation')]
    return rows,dict(sourceId=source,revision=rev,context=context,segments=[[s['startTicks'],s['endTicks']] for s in segments],
                     windowFrames=[w['frames'] for w in windows],sheets=sheets)


def collect(config,work):
    from production_preflight import eligible_media
    lib=config['libraryId']
    if tool('runtime').get('libraryWorkflow')!=1:
        raise ValueError('请启动与当前 Skill 配套的新版 Moirai 素材库')
    root=Path(config['folder']).expanduser().resolve(strict=True)
    if not root.is_dir() or root in work.resolve().parents or root==work.resolve():
        raise ValueError('素材与输出目录须分开')
    (work/'cards').mkdir(exist_ok=True)
    (work/'answers').mkdir(exist_ok=True)
    state=api(lib,'state')
    if state['libraryId']!=lib:
        raise ValueError('素材库已切换')
    sources={s['sha256']:s for s in state['sources'] if s['status']!='deleted'}
    files,unsupported,seen={},{},set()
    for p in sorted(root.rglob('*')):
        if (p.suffix.lower() not in ('.mp4','.mov','.mxf','.avi','.mkv','.m4v','.webm')
            or p.is_symlink() or not p.is_file() or any(x.startswith('.') for x in p.relative_to(root).parts)):
            continue
        name=p.relative_to(root).as_posix()
        sha=digest(checked(root,name))
        if sha in seen:continue
        seen.add(sha)
        stream=next(s for s in probe(p)['streams'] if s['codec_type']=='video' and not s.get('disposition',{}).get('attached_pic'))
        if not eligible_media(stream):
            unsupported[name]='HDR 原片需先配置色彩转换'
            continue
        files[name]=sha
    if not files:raise ValueError('没有可处理的原片，请核对目录和 HDR 转换条件')
    def one(name):
        return inspect(lib,root,work,name,files[name],sources.get(files[name]),state['shots'])
    rows,indices=[],{}
    with ThreadPoolExecutor(max_workers=3) as pool:
        for name,(batch,report) in zip(files,pool.map(one,files),strict=True):
            rows.extend(batch)
            indices[name]=report
    dump(work/'library-sources.json',indices)
    dump(work/'media-exclusions.json',unsupported)
    dump(work/'queue.json',dict(libraryId=lib,files=files,pending=rows,workflow=1))
    return dict(sources=len(files),segments=sum(len(d['segments']) for d in indices.values()),
                sourceEvidence=str(work/'library-sources.json'),semanticHits=sum(bool(t['semantic']) for t in rows))
