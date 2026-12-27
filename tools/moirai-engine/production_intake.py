"""Build pixel-only review batches from real, content-addressed input videos."""
import json, math, os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from work_batch import tiles
from scan_audio import digest, dump, ff, probe
from cut_io import HZ,key_of

def take_count(length, longest):
    count = math.ceil(length/(9*HZ))
    if longest <= 9*HZ:
        return count
    # Preserve long takes when requested by the reference. An undersized
    # original stays whole and can still serve one of the shorter slots.
    return min(count,max(1,length//longest))

def take_ranges(length, longest=0, shortest=0):
    """Partition before sampling. Never extend an already reviewed interval."""
    count = take_count(length, longest)
    start = 0
    if count > 1 and longest > 0 and length // count < longest:
        if length >= longest:
            # Retain a full opening take, then keep usable tail material for short cuts.
            minimum = shortest if 0 < shortest <= longest else longest
            count = min(count - 1, (length - longest) // minimum)
            if not count:
                return [(0, length)]
            start = longest
        elif shortest > 0:
            count = min(count, max(1, length // shortest))
    boundaries = [start + i * (length - start) // count for i in range(count + 1)]
    if start:
        boundaries.insert(0, 0)
    return list(zip(boundaries, boundaries[1:]))


def collect(config, work):
    root=Path(config['folder']).expanduser().resolve(strict=True)
    if not root.is_dir() or root in work.resolve().parents or root==work.resolve():
        raise ValueError("素材与输出目录须分开")
    cards=work/'cards'
    cards.mkdir(parents=True,exist_ok=True)
    def one(path):
        if path.is_symlink() or root not in path.resolve(strict=True).parents:raise ValueError("素材路径越界")
        name=path.relative_to(root).as_posix()
        sha=digest(path)
        props=probe(path)
        v=next(v for v in props['streams'] if v['codec_type']=='video' and not v.get('disposition',{}).get('attached_pic'))
        length=round(float(v.get('duration') or props['format']['duration'])*HZ)
        if not 0<length<=86400*HZ:raise ValueError("原片时长不在有效范围")
        ranges=take_ranges(length,config.get('longestTicks',0),config.get('shortestTicks',0))
        from production_preflight import eligible_media
        return name,sha,eligible_media(v),[tiles(path,dict(file=name,originalSha256=sha,originalStartTicks=start,
                                         originalEndTicks=end),cards) for start,end in ranges]
    paths=[p for p in sorted(root.rglob('*')) if all(not t.startswith('.') for t in p.relative_to(root).parts)
           and p.is_file() and p.suffix.lower() in ('.mp4','.mov','.mxf','.avi','.mkv','.m4v','.webm')]
    if not paths:raise ValueError("没有原片")
    rows=[];files={};seen=set();unsupported={}
    with ThreadPoolExecutor(max_workers=3) as pool:
        for name,sha,eligible,items in pool.map(one,paths):
            if sha in seen: continue
            files[name]=sha;seen.add(sha)
            if not eligible:unsupported[name]='HDR 原片需先配置色彩转换'
            rows.extend(items)
            if len(files)%20==0:print(len(files),len(rows),flush=True)
    manifest=dict(libraryId=config['libraryId'],files=files,pending=rows)
    if (work/'queue.json').is_file() and json.loads((work/'queue.json').read_text())!=manifest:
        raise ValueError('源文件或解码结果变化，请使用新的任务目录')
    dump(work/'media-exclusions.json',unsupported)
    dump(work/'queue.json',manifest)
    if config.get('deferReview'):
        (work/'answers').mkdir(exist_ok=True)
        return {}
    report=prepare(work,rows)
    pages=json.loads((work/'pages.json').read_text())
    prior=Path(config.get('reuseDirectory',work)).expanduser().resolve()
    answers=work/'answers'
    answers.mkdir(exist_ok=True)
    pending=[]
    ledger=prior/'visual-ledger.json'
    old=json.loads(ledger.read_text()) if ledger.is_file() else {}
    allowed=not config.get('recheck') and old.get('libraryId')==config['libraryId'] and old.get('products')==config['products']
    known={p['fingerprint']:p for p in old.get('pages',[])} if allowed else {}
    for page in pages:
        oldpage=known.get(page['fingerprint'])
        dst=answers/f"{page['page']:02}.json"
        if oldpage and oldpage['sha256']==page['sha256'] and oldpage['cards']==page['cards']:
            src=prior/'answers'/f"{int(oldpage['page']):02}.json"
            if src.is_file() and not src.is_symlink() and digest(src)==oldpage.get('answerSha256'):
                if prior!=work:dump(dst,json.loads(src.read_text()))
                continue
        if dst.exists() and config.get('recheck'):raise ValueError('全量重认请使用新目录，以保留既有审核依据')
        pending.append(page['page'])
    report['pendingPages']=pending
    report['reusedPages']=len(pages)-len(pending)
    dump(work/'intake-report.json',report)
    return report

def prepare(work,rows,split=0):
    review=work/'review'
    review.mkdir(exist_ok=True)
    pages=[]
    # Historical and unreviewed cards never share a page.
    groups=[chunk[i:i+16] for chunk in (rows[:split],rows[split:]) for i in range(0,len(chunk),16)]
    for page in groups:
        i=len(pages)+1
        path=review/f'{i:02d}.jpg'
        inputs=[]
        for row in page:
            p=work/'cards'/(row['id']+'.jpg')
            if p.is_symlink() or digest(p)!=row['cardSha256']:raise ValueError('证据图变化')
            inputs+=['-i',p]
        graph=[f'[{j}:v]scale=564:280,pad=570:288:3:4:black[t{j}]' for j in range(len(page))]
        if len(page)==1:graph.append('[t0]null[o]')
        else:graph.append(''.join(f'[t{j}]' for j in range(len(page)))+'xstack=inputs='+str(len(page))+':layout='+'|'.join(f'{j%2*570}_{j//2*288}'for j in range(len(page)))+':fill=black[o]')
        ff(*inputs,'-filter_complex',';'.join(graph),'-map','[o]','-frames:v','1','-q:v','2',path)
        pages.append(dict(page=i,sha256=digest(path),cards=[v['id'] for v in page],fingerprint=key_of(page)))
    dump(work/'pages.json',pages)
    return dict(files=len({x['originalSha256'] for x in rows}),cards=len(rows),pages=len(pages))
