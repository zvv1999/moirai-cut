"""Bridge Agent's image tool and the existing Moirai source archive."""
from pathlib import Path
from tempfile import TemporaryDirectory
import base64, json, math, os, shutil
from cut_io import call, key_of, verify, HZ, HERE
from scan_audio import digest, dump, ff, probe
from script_cut import tool

def existing(library):
    rows=[]
    while True:
        data=tool("archive",libraryId=library,offset=len(rows),limit=100)
        rows.extend(data["items"])
        if len(rows)>=data["total"]:return rows
        if not data["items"]:raise ValueError("素材库分页异常")

def tiles(path,keys,folder):
    size=keys["originalEndTicks"]-keys["originalStartTicks"]
    times=[keys["originalStartTicks"]+int(size*x) for x in (.15,.5,.85)]
    uid=key_of(["take-v1",keys["originalSha256"],times,keys["file"]])
    picture=folder/(uid+".jpg")
    if not picture.exists():
        args=[]
        for t in times:args+=["-ss",f"{t/HZ:.8f}","-i",path]
        filters=";".join(f"[{i}:V:0]scale=320:476:force_original_aspect_ratio=decrease,pad=320:476:(ow-iw)/2:(oh-ih)/2,setsar=1[v{i}]" for i in range(3))
        temp=folder/(uid+".tmp.jpg")
        ff(*args,"-filter_complex",filters+";[v0][v1][v2]hstack=inputs=3[o]","-map","[o]","-frames:v",1,"-q:v",4,temp)
        if not temp.is_file() or not 0<temp.stat().st_size<524288:
            raise ValueError("画面证据缺失或超限 "+str(path))
        os.replace(temp,picture)
    return dict(**keys,cardSha256=digest(picture),sampleTicks=times,id=uid)

def packet(folder,row):
    uid=row['id']
    pic=folder/(uid+'.jpg')
    if pic.is_symlink() or digest(pic)!=row['cardSha256']:raise ValueError("证据图已变更")
    data=json.loads((folder/(uid+'.json')).read_text())
    if data['id']!=uid or data['cardSha256']!=row['cardSha256']:
        raise ValueError("Agent 回执与图片不匹配")
    rid=key_of(["work-intake-v1",uid,row['cardSha256']])
    def text_field(value, maximum):
        return isinstance(value,str) and bool(value.strip()) and "\0" not in value and len(value.encode()) <= maximum
    if not all(text_field(data.get(k),255) for k in ("label","framing")):
        raise ValueError("缺少有效的画面类别或景别 "+uid)
    label=data["label"].strip()
    r=data.get("reading")
    if not isinstance(r,dict) or set(r)!={"action","text","frame","role","intent","terms"}:
        raise ValueError("画面理解字段不完整或存在多余字段 "+uid)
    if (not all(text_field(r[k],1800) for k in ("action","intent"))
        or not isinstance(r["text"],str) or len(r["text"].encode())>1024
        or type(r["frame"]) is not int or r["frame"] not in (1,2,3)
        or r["role"] not in ("开场","过程","展示","收尾","过渡","证明")
        or not isinstance(r["terms"],list) or not 1<=len(r["terms"])<=16
        or not all(text_field(t,1800) for t in r["terms"])):
        raise ValueError("画面依据无效，请核对动作、用途、画面文字、帧号、角色和检索词 "+uid)
    sha=row['originalSha256']
    record=dict(mediaSha256=sha,originalSha256=sha,receiptId=rid,cardSha256=row['cardSha256'],
        fromTicks=row['originalStartTicks'],toTicks=row['originalEndTicks'],
        originalStartTicks=row['originalStartTicks'],originalEndTicks=row['originalEndTicks'],
        label=label,framing=data['framing'])
    card=dict(sha256=sha,sampleTicks=row['sampleTicks'],file=row['file'],receiptId=rid,
        card=base64.b64encode(pic.read_bytes()).decode())
    return dict(row=record,card=card,reading=dict(receiptId=rid,cardSha256=row['cardSha256'],
        baseRevision=0,reading=data['reading']))

def intake(config,work,save):
    root=Path(config['folder']).resolve(strict=True)
    memory=Path(config['memory']).resolve()
    if root==work or root in work.parents or root in memory.parents:
        raise ValueError("请把工作目录和缓存放在素材目录外")
    if memory.suffix!='.json' or memory==work/'queue.json':raise ValueError("请分配独立的素材索引文件")
    folder=work/'cards'
    folder.mkdir(exist_ok=True)
    library=config['libraryId']
    prior=existing(library)
    index={}
    for row in prior:
        if row.get('reading'):
            index.setdefault((row['file'],row['source']['originalSha256']),[]).append(row)
    found={};seen=set();pending=[];covered=[]
    extra=set(config.get('_supplements',[]))
    sources=[(root,p) for p in sorted(root.rglob('*'))]
    if extra:
        sub=work/'supplements'
        sources.extend((sub,sub/'generated'/(sha+'.mp4')) for sha in sorted(extra))
    for base,path in sources:
        relative=path.relative_to(base)
        if any(part.startswith('.') for part in relative.parts) or not path.is_file():continue
        if path.suffix.lower() not in {'.mp4','.mov','.mxf','.mkv','.avi','.m4v','.webm'}:continue
        if path.is_symlink() or base not in path.resolve().parents:
            raise ValueError("原片必须在素材根目录下")
        name=relative.as_posix()
        sha=digest(path)
        if name in found or (base!=root and sha!=path.stem):raise ValueError("补镜冲突或摘要变化")
        if sha in seen:raise ValueError("同一份原片在多个位置，请去重或选择单一 SKU 文件夹 "+name)
        seen.add(sha)
        found[name]=sha
        if (name,sha) in index:
            covered+=index[name,sha]
            continue
        v=probe(path)
        duration=next(s for s in v['streams']if s['codec_type']=='video' and not s.get('disposition',{}).get('attached_pic')).get('duration') or v['format']['duration']
        ticks=round(HZ*float(duration))
        if not 0<ticks<=HZ*86400:raise ValueError("原片时长无效")
        count=max(1,math.ceil(ticks/(HZ*9)))
        for i in range(count):
            pending.append(tiles(path,dict(file=name,originalSha256=sha,originalStartTicks=i*ticks//count,
                                 originalEndTicks=(i+1)*ticks//count),folder))
    if not found:raise ValueError("没有可读视频原片")
    manifest=work/'queue.json'
    if save:
        old=json.loads(manifest.read_text())
        if old['files']!=found or old['libraryId']!=library:raise ValueError("素材或库已变化，请重做 intake")
        # A previous attempt may have saved just the first batch of one long clip.
        done={r['source']['receiptId'] for r in covered}
        pending=[r for r in old['pending'] if key_of(["work-intake-v1",r['id'],r['cardSha256']]) not in done]
        if any(not (folder/(r['id']+'.json')).is_file() for r in pending):
            raise ValueError("待看图的回执尚未齐全")
        for i in range(0,len(pending),4):
            call('intake',[packet(folder,r) for r in pending[i:i+4]],library)
        covered=[x for x in existing(library) if found.get(x['file'])==x['source']['originalSha256'] and x.get('reading')]
        have={r['source']['receiptId'] for r in covered}
        if any(key_of(["work-intake-v1",r['id'],r['cardSha256']]) not in have for r in pending):
            raise ValueError("有回执未能回读")
        pending=[]
    else:
        dump(manifest,dict(libraryId=library,files=found,pending=pending))
    if not pending:
        if {x['file']for x in covered}!=set(found):raise ValueError("素材索引缺失")
        # Persist native sources and drafts before the director consumes this evidence.
        # An archive hit can predate the management bridge, so also run this on cache hits.
        from library_link import sync
        def progress(n,total,result):
            print(f"素材库原片 {n}/{total} · 本次新增分镜 {result['created']}",flush=True)
        managed=sync(library,root,{name:sha for name,sha in found.items() if not name.startswith("generated/") or sha not in extra},progress)
        dump(work/"managed.json",managed)
        dump(memory,dict(items=covered,count=len(covered),sources=len(found),pending=0))
    print(json.dumps(dict(files=len(found),known=len(covered),pending=len(pending),queue=str(manifest)),ensure_ascii=False))
    return pending

def package(config,work):
    verify(config,work)
    helper=HERE.parents[2]/'Moirai 导入剪映.app'
    if not helper.is_dir():raise ValueError("缺少剪映打开器")
    bundles=[]
    for i,job in enumerate(config['jobs'],1):
        folder=work/f'{i:02d}'
        run=json.loads((folder/'delivery.json').read_text())
        proof=json.loads((folder/'verified.json').read_text())
        name=job['name']
        if not name or any(c in name for c in ('/','\\',':','\x00')) or len(name.encode())>160:raise ValueError("交付名称无效")
        base=f"{i:02d}-{name}"
        dest=work/'交付'/(base+'-'+proof['draftSha256'][:10])
        if run.get('mixVerification',{}).get('corrected'):
            dest=dest.with_name(dest.name+'-'+proof['movieSha256'][:10])
        dest.parent.mkdir(exist_ok=True)
        if not dest.exists():
            with TemporaryDirectory(dir=dest.parent) as t:
                stage=Path(t)/'package'
                stage.mkdir()
                shutil.copy2(run['mp4'],stage/(base+'.mp4'))
                shutil.copy2(run['draft'],stage/(base+'.zip'))
                shutil.copytree(helper,stage/(base+'.app'))
                shutil.copy2(folder/'verified.json',stage/'核验.json')
                os.rename(stage,dest)
        if digest(dest/(base+'.mp4'))!=proof['movieSha256'] or digest(dest/(base+'.zip'))!=proof['draftSha256'] or digest(dest/(base+'.app')/'Contents/MacOS/OpenRemixZip')!=digest(helper/'Contents/MacOS/OpenRemixZip'):
            raise ValueError("输出目录已有不同的副本，保留并停止")
        bundles.append(str(dest))
    print(json.dumps(bundles,ensure_ascii=False))
