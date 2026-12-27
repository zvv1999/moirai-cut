"""Source-time evidence for the agent. No OCR or system vision dependencies."""
import math
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from cut_io import HZ, key_of
from production_review import read
from scan_audio import ff, dump, digest

SCHEMA = 'moirai.screen.v1'
ROLES = {'人物','场景','使用','制作','细节','成品','展示','避开'}
MAX_CELLS = 36


def sheet(w, root, pair):
    loc,row = pair
    path = root / row['file']
    if path.resolve(strict=True) != path or root not in path.parents:
        raise ValueError('时序图原片越界')
    length = row['originalEndTicks'] - row['originalStartTicks']
    # A cell always covers 0.5 s or less. Do not dilute a long take.
    count = max(1, math.ceil(2 * length / HZ))
    if count > 7200:
        raise ValueError('单段过长，请拆分后再看图')
    pages = []
    directory = w/'screen'
    for start in range(0,count,MAX_CELLS):
        n = min(MAX_CELLS, count-start)
        dest = directory / f'{loc}-{start+1:04d}.jpg'
        # Frame numbers are below the picture to keep corner text visible.
        line = ("scale=180:300:force_original_aspect_ratio=decrease:flags=area,"
                "pad=184:328:(ow-iw)/2:(300-ih)/2:color=0x11151d,setsar=1,"
                "drawtext="+("fontfile=/System/Library/Fonts/Helvetica.ttc:" if Path('/System/Library/Fonts/Helvetica.ttc').is_file() else "")+"text='%{n}':start_number="+str(start+1)+":x=8:y=304:fontsize=20:fontcolor=white,"
                f"tile={min(6,n)}x{math.ceil(n/6)}:nb_frames={n}:color=0x11151d")
        seek = (row['originalStartTicks'] + round(length*start/count))/HZ
        secs = length*n/count/HZ
        rate = f'{count*HZ}/{length}'
        vf=f'trim=duration={secs:.9f},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=0.55,fps={rate},trim=end_frame={n},'+line
        ff('-threads',2,'-ss',f'{seek:.9f}','-i',path,'-map','0:V:0',
           '-filter_threads',1,'-vf',vf,'-frames:v',1,'-q:v',2,dest)
        pages.append(dict(file=str(dest),first=start+1,last=start+n,sha256=digest(dest)))
    return dict(location=loc,count=count,pages=pages,
                key=key_of([SCHEMA,row, [p['sha256'] for p in pages]]))


def reusable(w, inputs):
    if not inputs.get('profile'):
        return {}
    found={}
    for old in sorted(w.parent.glob('batch-*'),key=lambda p:p.stat().st_mtime,reverse=True):
        if old==w or old.is_symlink() or not (old/'screen-receipt.json').is_file():
            continue
        try:
            # Shot evidence belongs to the material, independently of deliverability.
            ev=read(old/'inputs.json')
            if ev.get('screenRevision')!=SCHEMA or digest(old/'screen-manifest.json')!=ev['screenManifest']:
                continue
            ledger=read(old/'visual-ledger.json')
            if (digest(old/'quality.json')!=ledger.get('qualitySha256') or
                    any(digest(old/'answers'/f"{r['page']:02}.json")!=r['answerSha256'] for r in ledger['pages'])):
                continue
            proof=read(old/'screen-approved.json')
            if digest(old/'screen-approved.json')!=read(old/'screen-receipt.json')['sha256']:
                continue
            if proof['schema']!=SCHEMA or proof['library']!=inputs['libraryId'] or proof['product']!=inputs['profile']:
                continue
            for k,row in proof['items'].items():
                if key_of(row['runs'])==row['hash']:
                    found.setdefault(k,row['runs'])
        except (ValueError,KeyError,TypeError,OSError,AttributeError):
            continue
    return found


def prepare(w,inputs):
    root=Path(inputs['folder'])
    folder=w/'screen'
    folder.mkdir(mode=0o700,exist_ok=False)
    queue=read(w/'queue.json')['pending']
    locs=[f"{p['page']:02}-{j:02}" for p in read(w/'pages.json') for j in range(1,len(p['cards'])+1)]
    with ThreadPoolExecutor(max_workers=3) as pool:
        manifest=list(pool.map(lambda pair:sheet(w,root,pair),zip(locs,queue,strict=True)))
    prior=reusable(w,inputs)
    known={}
    pending=[]
    for i,item in enumerate(manifest):
        loc=item['location']
        if i<len(inputs.get('frozenQuality',[])) and item['key'] in prior:
            known[loc]=prior[item['key']]
        else:
            pending.append(dict(loc=loc,count=item['count'],images=[p['file']for p in item['pages']]))
    dump(w/'screen-manifest.json',manifest)
    dump(w/'screen-known.json',known)
    inputs.update(screenRevision=SCHEMA,screenManifest=digest(w/'screen-manifest.json'),
                  screenKnown=digest(w/'screen-known.json'))
    return dict(pending=pending,reused=len(known),schema=SCHEMA)


def intervals(item,runs,mark):
    loc=item['location']
    if not isinstance(runs,list) or not runs:
        raise ValueError(f'{loc} 缺少时序判断')
    prev=0
    for entry in runs:
        if not isinstance(entry,list) or len(entry)!=3:
            raise ValueError(f'{loc} 每段需为 [截止格号,类别,可见依据]')
        end,role,detail=entry
        if (type(end)!=int or not prev<end<=item['count'] or role not in ROLES
                or not isinstance(detail,str) or not 2<=len(detail.strip())<=85
                or re.search(r'[\r\n\x00]',detail)):
            raise ValueError(f'{loc} 时序格号、类别或依据不合法')
        if role!='避开' and re.search(r'叠字|字幕|角标|水印|片尾|浮层|贴纸|叠加文字|二维码|字卡|画中画|录屏',detail):
            raise ValueError(f'{loc} 有叠加内容的格段必须标为避开')
        prev=end
    if prev!=item['count']:
        raise ValueError(f"{loc} 时序表须覆盖到第 {item['count']} 格")
    if mark=='原字' and not any(r[1]=='避开' for r in runs):
        raise ValueError(f'{loc} 原字片段须明确排除带字时间，存疑时整段避开')
    return runs


def validate(w,rows,product):
    evidence=read(w/'inputs.json')
    if (evidence.get('screenRevision')!=SCHEMA or
            digest(w/'screen-manifest.json')!=evidence['screenManifest'] or
            digest(w/'screen-known.json')!=evidence['screenKnown']):
        raise ValueError('缺少或改变了时序图记录')
    manifest=read(w/'screen-manifest.json')
    known=read(w/'screen-known.json')
    added=read(w/'screen.json') if (w/'screen.json').is_file() else {}
    if not isinstance(added,dict) or set(added)!={x['location'] for x in manifest}-set(known):
        raise ValueError('screen.json 需逐项覆盖 screen.pending，不得改写既有结论')
    proof=dict(schema=SCHEMA,library=evidence['libraryId'],product=product,items={})
    result={}
    for row,item,mark in zip(rows,manifest,read(w/'quality.json'),strict=True):
        loc=row['loc']
        if loc!=item['location'] or key_of([SCHEMA,row['row'],[p['sha256'] for p in item['pages']]])!=item['key']:
            raise ValueError('时序图与素材绑定错误')
        for p in item['pages']:
            path=Path(p['file'])
            if path.resolve(strict=True).parent!=w/'screen' or path.is_symlink() or digest(path)!=p['sha256']:
                raise ValueError('时序图已变化')
        runs=intervals(item,known.get(loc,added.get(loc)),mark)
        proof['items'][item['key']]=dict(runs=runs,hash=key_of(runs))
        result[loc]=(item['count'],runs,mark)
    target=w/'screen-proof.json'
    if target.exists() and read(target)!=proof:
        raise ValueError('已归档的时序复核不可变更，新增不合格时间请写入 avoid.json')
    if not target.exists():dump(target,proof)
    extra=read(w/'avoid.json') if (w/'avoid.json').exists() else {}
    if not isinstance(extra,dict) or set(extra)-result.keys():raise ValueError('追加屏蔽位置无效')
    approved=w/'screen-approved.json'
    if approved.exists():
        prior=read(approved)
        if digest(approved)!=read(w/'screen-receipt.json')['sha256']:
            raise ValueError('已确认的屏蔽范围被改变')
    else:prior={'items':{}}
    selected={}
    for row,item in zip(rows,manifest,strict=True):
        loc=row['loc']
        n,runs,mark=result[loc]
        spans=extra.get(loc,[])
        selected[loc]=windows(row['row'],n,runs,mark,spans)
        final=masked(runs,spans)
        key=item['key']
        before=prior['items'].get(key)
        if before and not excluded(before['runs'])<=excluded(final):
            raise ValueError('不可删除已经确认的屏蔽范围')
        proof['items'][key]=dict(runs=final,hash=key_of(final))
    dump(approved,proof)
    dump(w/'screen-receipt.json',dict(sha256=digest(approved)))
    return selected


def excluded(runs):
    return {i for (a,*_),(b,role,_) in zip([[0]]+runs,runs)
            if role=='避开' for i in range(a+1,b+1)}


def masked(runs,spans):
    if not spans:return runs
    bad={i for a,b in spans for i in range(a,b+1)}
    result=[]
    offset=0
    for end,role,detail in runs:
        for i in range(offset+1,end+1):
            entry=['避开','实剪复核排除'] if i in bad else [role,detail]
            if result and result[-1][1:]==entry:result[-1][0]=i
            else:result.append([i,*entry])
        offset=end
    return result


def windows(row,n,runs,mark,extra):
    start,end=row['originalStartTicks'],row['originalEndTicks']
    boundary=lambda i:start+round((end-start)*i/n)
    banned=set()
    for a,b in extra:
        if not (type(a)==type(b)==int and 1<=a<=b<=n):raise ValueError('追加屏蔽范围无效')
        banned.update(range(a-1,b))
    cells=[]
    for stop,kind,note in runs:
        cells.extend([(kind,note)]*(stop-len(cells)))
    bad=[i in banned or r[0]=='避开' for i,r in enumerate(cells)]
    result=[]
    i=0
    while i<n:
        if bad[i]:
            i+=1
            continue
        j=i+1
        while j<n and not bad[j]:j+=1
        # Protect against flashes and one-frame rounding at contaminated edges.
        margin=min(round(.27*HZ),math.ceil((end-start)/n*.54))
        a=boundary(i)+(margin if i else 0)
        b=boundary(j)-(margin if j<n else 0)
        if b>a:
            result.append(dict(start=a,end=b,mark=mark,
                cells=[(boundary(k),boundary(k+1),*cells[k])for k in range(i,j)]))
        i=j
    return result
