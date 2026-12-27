"""Read only the declared project. Embedded paths never authorize local file access."""
import time, unicodedata, copy, hashlib, json, os, shutil, subprocess, sys, zipfile
from pathlib import Path, PurePosixPath
from scan_audio import dump, digest

LIMIT=32*1024*1024
UNREADABLE='请在官方剪映打开。若需登录或打不开，请改导出含可读 draft_content.json 或 draft_info.json 和媒体的草稿目录。未读取预览视频。'

def member(z, name):
    if not name or '/' in name or '\\' in name or name in {'.','..'}: raise ValueError('资源名越界')
    found=[n for n in z.infolist() if PurePosixPath(n.filename).name==name and '__MACOSX' not in n.filename]
    if len(found)!=1 or found[0].file_size>2**31: raise ValueError('缺少或重名资源 '+name)
    return found[0]

def asset(path,name,out):
    if not name or Path(name).name!=name or '\\' in name: raise ValueError('不安全工程引用')
    if not zipfile.is_zipfile(path):
        root=path if path.is_dir() else path.parent
        matches=[p for p in root.rglob('*') if p.name==name and p.is_file() and root in p.resolve().parents]
        if len(matches)!=1: raise ValueError('草稿资源缺失或重名 '+name)
        return matches[0]
    with zipfile.ZipFile(path) as z:
        n=member(z,name)
        tag=hashlib.sha256((n.filename+str(n.CRC)+str(n.file_size)).encode()).hexdigest()
        target=out/(tag+Path(name).suffix)
        if target.is_file() and target.stat().st_size==n.file_size: return target
        out.mkdir(parents=True,exist_ok=True)
        with z.open(n) as f, target.open('wb') as g: shutil.copyfileobj(f,g,2**20)
    return target

def documents(path):
    if path.is_file() and zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as z:
            for n in z.infolist():
                p=PurePosixPath(n.filename)
                if p.name in ('draft_info.json','draft_content.json') and '__MACOSX' not in p.parts and not n.flag_bits&1 and n.file_size<=LIMIT:
                    yield str(p),z.read(n)
    elif path.is_dir():
        for p in path.rglob('*.json'):
            if p.name in ('draft_info.json','draft_content.json') and path in p.resolve().parents and p.stat().st_size<=LIMIT:
                yield str(p.relative_to(path)),p.read_bytes()
    elif path.suffix.lower()=='.json' and path.stat().st_size<=LIMIT:
        yield path.name,path.read_bytes()

def main_video(d, selected, pick_timing=None):
    videos={i:t for i,t in enumerate(d['tracks']) if t.get('type')=='video' and t.get('segments')}
    if selected is not None:
        if type(selected) is not int or selected not in videos:raise ValueError("指定主轨不存在")
        return selected
    if len(videos)==1:return next(iter(videos))
    full=[]
    for index,t in videos.items():
        cursor=0
        for seg in sorted(t['segments'],key=lambda s:s['target_timerange'].get('start',0)):
            interval=seg['target_timerange']
            if interval.get('start',0)!=cursor or interval['duration']<=0:break
            cursor+=interval['duration']
        else:
            if cursor==d.get('duration') and cursor:full.append(index)
    if len(full)>1 and pick_timing is not None:
        chosen=pick_timing(d,full)
        if chosen in full:return chosen
    if len(full)!=1:raise ValueError("多条视频轨，请在 referenceTracks 按原工程的轨道序号指定主轨，从 0 开始")
    return full[0]

def expand_text_templates(doc):
    """Resolve a template's nested text references only in the in-memory reading."""
    materials=doc.get('materials') or {}
    texts={r['id']:r for r in materials.get('texts') or [] if r.get('id')}
    templates={r['id']:r for r in materials.get('text_templates') or [] if r.get('id')}
    for track in doc.get('tracks',[]):
        if track.get('type')!='text' or int(track.get('attribute',0) or 0)&2:
            continue
        expanded=[]
        for seg in track.get('segments',[]):
            ident=seg.get('material_id')
            if seg.get('visible') is False:
                expanded.append(seg)
                continue
            if ident in templates and ident not in texts:
                parts=templates[ident].get('text_info_resources') or []
                if not parts:
                    raise ValueError('可见文字模板缺少子文本')
                span=seg['target_timerange']
                for part in parts:
                    mid=part.get('text_material_id')
                    if mid not in texts:
                        raise ValueError('可见文字模板引用的文本不存在')
                    info=part.get('attach_info') or {}
                    offset=int(info.get('start_time') or 0)
                    length=int(info.get('duration') or span['duration'])
                    if offset<0 or offset>=span['duration'] or length<=0:
                        raise ValueError('文字模板的子文本时间越界')
                    time_range=dict(start=span.get('start',0)+offset,
                                    duration=min(length,span['duration']-offset))
                    expanded.append(dict(seg,material_id=mid,target_timerange=time_range))
            else:
                expanded.append(seg)
        for seg in expanded:
            item=texts.get(seg.get('material_id'),{})
            raw=item.get('content')
            if isinstance(raw,str) and raw.strip() and not raw.lstrip().startswith(('{','[')):
                item['content']=json.dumps(dict(text=raw),ensure_ascii=False)
        track['segments']=expanded


def read_project(path,selected=None,*,pick_timing=None):
    candidates={}
    for name,raw in documents(path):
        try: obj=json.loads(raw.decode('utf-8-sig'))
        except (ValueError,UnicodeError): continue
        if not isinstance(obj,dict): continue
        def visit(d,depth):
            if depth>8 or not isinstance(d,dict): return
            tracks=d.get('tracks',[])
            videos=[t for t in tracks if t.get('type')=='video' and t.get('segments')]
            if videos and (not d.get('materials',{}).get('drafts') or len(videos[0]['segments'])>1):
                identity=[(t['type'],[(s.get('id'),s.get('material_id'),s['target_timerange'].get('start',0),s['target_timerange']['duration']) for s in t['segments']]) for t in tracks]
                tag=hashlib.sha256(json.dumps(identity).encode()).hexdigest()
                origin=dict(member=name,documentSha256=hashlib.sha256(raw).hexdigest(),depth=depth,scope='root' if depth==0 else 'embedded')
                candidates.setdefault(tag,[]).append((name.count('/'),origin,d,obj))
            for sub in d.get('materials',{}).get('drafts',[]):visit(sub.get('draft'),depth+1)
        visit(obj,0)
    if not candidates: raise ValueError(UNREADABLE)
    choices=[min(clips,key=lambda c:c[0])for clips in candidates.values()]
    # Only a transparent single-subdraft wrapper can be flattened automatically.
    choices.sort(key=lambda c:(-sum(len(t['segments']) for t in c[2]['tracks'] if t['type']=='video'),c[0]))
    _,origin,d,outer=choices[0]
    if len(choices)>1 and any(v[2] is not outer and v[2] is not d and len(next(t for t in v[2]['tracks'] if t['type']=='video')['segments'])>1 for v in choices[1:]):
        raise ValueError('多套独立时间线，请指定其中一套明文草稿。')
    d=copy.deepcopy(d)
    main=main_video(d,selected,pick_timing)
    extra=[i for i,t in enumerate(d['tracks']) if t['type']=='video' and t['segments'] and i!=main]
    if extra or selected is not None:
        origin.update(mainTrack=main,secondaryVideoTracks=extra,secondaryMode='timing-only')
    for t in d['tracks']:
        for s in t['segments']: s['target_timerange'].setdefault('start',0)
    if len(choices)>1 and outer.get('duration',0)>d['duration'] and origin['depth']:
        if extra or sum(t['type']=='video' for t in outer['tracks'])!=1:raise ValueError('多轨嵌套请先在剪映导出展开草稿')
        wrapper=next(t for t in outer['tracks'] if t['type']=='video')['segments']
        if len(wrapper)!=2 or wrapper[1]['target_timerange']['duration']!=d['duration']:raise ValueError('外层不是连续的同期声开场，请提供展开版草稿')
        s=copy.deepcopy(wrapper[0])
        v=next(q for q in outer['materials']['videos'] if q['id']==s['material_id'])
        s['target_timerange'].setdefault('start',0)
        delta=s['target_timerange']['duration']
        if s['target_timerange']['start'] or wrapper[1]['target_timerange']['start']!=delta or outer['duration']!=d['duration']+delta or s.get('speed',1)!=1:raise ValueError('外层变速或时间偏移不支持')
        origin.update(scope='outer+embedded',sync=dict(file=v['path'].replace('\\','/').split('/')[-1],fromTicks=round(s['source_timerange'].get('start',0)*.12)))
        for t in d['tracks']:
            for seg in t['segments']:seg['target_timerange']['start']+=delta
            if t['type']=='video':t['segments'].insert(0,s)
        d['duration']+=delta
        d['materials']['videos'].append(v)
    origin['name']=path.name
    d['origin']=origin
    expand_text_templates(d)
    return d

def packed_hashes(path,doc):
    # Hash only explicitly referenced members. Missing, ambiguous, large or
    # encrypted assets remain unknown. Never resolve an embedded external path.
    wanted={s.get('material_id') for t in doc['tracks'] for s in t['segments']}
    result={};budget=1024*1024*1024
    with zipfile.ZipFile(path) as z:
        for group in ('videos','audios'):
            for m in doc['materials'].get(group,[]):
                if m.get('id') not in wanted:continue
                name=(m.get('path') or '').replace('\\','/').split('/')[-1]
                if not name or name in result:continue
                try:entry=member(z,name)
                except ValueError:continue
                if entry.flag_bits&1 or not 0<entry.file_size<=min(budget,256*1024*1024):continue
                budget-=entry.file_size
                h=hashlib.sha256()
                with z.open(entry) as f:
                    for b in iter(lambda:f.read(2**20),b''):h.update(b)
                result[name]=h.hexdigest()
    return result

def source_path(config,index):
    raw=Path(config['references'][index]).resolve(strict=True)
    pair=config.get('readableDrafts',{}).get(str(index))
    if not pair:return raw
    if raw.suffix.lower()!='.jypack' or digest(raw)!=pair['sourceSha256']:
        raise ValueError('官方另存草稿与原工程摘要未绑定')
    alt=Path(pair['path'])
    if alt.is_symlink() or not alt.is_absolute() or not pair.get('evidence','').strip():
        raise ValueError('请指定官方另存的草稿路径和对应依据')
    return alt.resolve(strict=True)

def reference(config,index):
    doc=read_project(source_path(config,index),config.get('referenceTracks',{}).get(str(index)))
    pair=config.get('readableDrafts',{}).get(str(index))
    if pair:
        doc['origin'].update(officialSource=dict(sha256=pair['sourceSha256'],evidence=pair['evidence'],method=pair.get('method','user-supplied-draft')))
    return doc

def recover(config,work,index,source):
    # Limit discovery to a user-designated export root. Metadata, covers,
    # prior drafts and the OS recent-items list are never used as a timeline.
    base=Path(config['officialDraftRoot'])
    if base.is_symlink() or not base.is_absolute() or not base.is_dir():raise ValueError('请指定授权的剪映导出目录')
    root=base.resolve()
    name=config.get('officialDraftNames',{}).get(str(index),source.stem)
    if not name or Path(name).name!=name or name in ('.','..'):raise ValueError('另存名称无效')
    key=unicodedata.normalize("NFC",name).casefold()
    def candidates():
        return [p for p in root.iterdir() if not p.is_symlink() and p.is_dir() and unicodedata.normalize("NFC",p.name).casefold()==key]
    def snapshot():
        return {p.name:{str(f.relative_to(root)):digest(f) for f in p.glob("draft_*.json")
          if f.name in ("draft_content.json","draft_info.json") and f.is_file() and not f.is_symlink() and f.stat().st_size<=LIMIT} for p in candidates()}
    path=work/('official-%03d.json'%index)
    sha=digest(source)
    identity=[str(root),name,sha]
    if path.is_symlink():raise ValueError('拒绝链接回收凭据')
    if not path.exists():
        state=dict(identity=identity,before=snapshot(),openRequested=False)
        dump(path,state)
        return state
    state=json.loads(path.read_text())
    if state['identity']!=identity:raise ValueError('参考包或导出目录已变化，请新建任务')
    now=snapshot()
    if state.get('recovered') and now!=state['recovered']:raise ValueError('另存草稿已变化，需要重新核对')
    possible=[p for p in candidates() if now.get(p.name) and p.name not in state['before']]
    if len(possible)>1:raise ValueError('出现多个同名草稿，请指定唯一目录')
    if not possible:return state
    folder=possible[0]
    time.sleep(.25)
    if snapshot()!=now:raise ValueError('剪映尚在写入，请等待另存完成')
    doc=read_project(folder,config.get('referenceTracks',{}).get(str(index)))
    used={seg.get('material_id') for t in doc['tracks'] if t['type']=='video' for seg in t['segments']}
    videos={v['id']:v for v in doc['materials'].get('videos',[])}
    if not used or not used<=videos.keys():raise ValueError('另存草稿缺少视频资源')
    hashes=packed_hashes(source,doc) if zipfile.is_zipfile(source) else {}
    verified={}
    for mid in sorted(used):
        leaf=videos[mid].get('path','').replace(chr(92),'/').split('/')[-1]
        media=asset(folder,leaf,work)
        if not media.stat().st_size:raise ValueError('另存资源为空')
        verified[leaf]=digest(media)
        if leaf in hashes and hashes[leaf]!=verified[leaf]:raise ValueError('另存媒体与原包不一致')
    if state.get('media',verified)!=verified:raise ValueError('另存媒体已变化')
    if snapshot()!=now:raise ValueError('回收时草稿发生变化')
    state.update(recovered=now,media=verified)
    dump(path,state)
    config.setdefault('readableDrafts',{})[str(index)]=dict(sourceSha256=sha,path=str(folder),
        evidence=doc['origin']['documentSha256'],method='new-export-matched' if not hashes else 'new-export-media-checked')
    return state

def inventory(config,work):
    info=[]
    for index,raw in enumerate(config.get('references',[])):
        p=Path(raw).resolve(strict=True)
        entry={'file':str(p)}
        state=None
        try:
            try:d=reference(config,index)
            except (ValueError,KeyError,zipfile.BadZipFile):
                if p.suffix.lower()!='.jypack' or not config.get('officialDraftRoot') or str(index) in config.get('readableDrafts',{}):raise
                state=recover(config,work,index,p)
                if 'recovered' not in state:raise
                d=reference(config,index)
            entry.update(origin=d['origin'],durationUs=d['duration'],tracks=[(x['type'],len(x['segments'])) for x in d['tracks']])
        except (ValueError,KeyError,zipfile.BadZipFile) as e:
            entry.update(blocked=str(e))
            if p.suffix.lower()=='.jypack':
                entry.update(sourceSha256=digest(p),next='official-export',instruction=UNREADABLE)
            if p.suffix.lower()=='.jypack' and config.get('openOfficial') and (not config.get('officialDraftRoot') or (state and not state.get('openRequested'))) and sys.platform=='darwin' and str(index) not in config.get('readableDrafts',{}):
                client=Path(config.get('jianyingApp','/Applications/剪映专业版.app')).resolve()
                if client.name in ('VideoFusion-macOS.app','剪映专业版.app') and client.is_dir():
                    launch=subprocess.run(['/usr/bin/open','-a',str(client),str(p)],capture_output=True)
                    entry.update(openRequested=launch.returncode==0)
                    if state is not None:
                        state.update(openRequested=entry['openRequested'])
                        dump(work/('official-%03d.json'%index),state)
                if state and entry.get('openRequested'):
                    wait=config.get('officialWaitSeconds',12)
                    if type(wait) is not int or not 0<=wait<=120:raise ValueError("等待时间需在 0 到 120 秒内")
                    for _ in range(wait):
                        time.sleep(1)
                        try:
                            if 'recovered' in recover(config,work,index,p):return inventory(config,work)
                        except (ValueError,KeyError) as exc:entry['blocked']=str(exc)
        info.append(entry)
        dump(work/'references.json',info)
    return info
