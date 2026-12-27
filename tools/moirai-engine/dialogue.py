"""Convert verified recording evidence into ordinary Moirai media references."""
from pathlib import Path
import json, re
from script_cut import tool, timerange, HZ
from scan_audio import digest, dump

def display_words(line, words, dictionary):
    # One pronunciation may span several recognizer tokens. Preserve its entire
    # measured interval. Never interpolate sub-word times.
    if line["spoken"] == line["display"]:
        return words
    def normal(s):
        return re.sub(r'[\W_]', '', s.casefold())
    units=[]
    rest=line['display']
    while rest:
        key=next((s for s in sorted(dictionary,key=len,reverse=True) if rest.startswith(s)),rest[0])
        if normal(dictionary.get(key,key)):units.append((key,normal(dictionary.get(key,key))))
        rest=rest[len(key):]
    out=[];i=0;spoken='';actual='';display=''
    for word in words:
        if not normal(word["text"]):continue
        if not actual:start=word['startTicks']
        actual+=normal(word['text'])
        while i<len(units) and len(spoken)<len(actual):
            text,sound=units[i];i+=1
            spoken+=sound;display+=text
        if not spoken.startswith(actual):raise ValueError("读音与原文无法定位")
        if actual==spoken:
            out.append(dict(text=display,startTicks=start,endTicks=word['endTicks']))
            spoken=actual=display=''
    if actual or spoken or i!=len(units):raise ValueError("读音与逐词证据未完全匹配")
    return out

def build(config,job,out):
    d=job['dialogue']
    if any(k in job for k in ('base','reference','script','scriptCut','scriptFromProject','musicGrants')):
        raise ValueError("请为新脚本创建独立任务")
    sku=config['sku']
    form={k:d[k] for k in ('brand','script','pronunciation','overrides') if k in d}
    plan=tool("dialogue",libraryId=config['libraryId'],sku=sku,**form)
    profile=plan['profile']
    lines=plan['lines']
    if len(lines)>120:raise ValueError('请按章节拆分长文')
    dump(out/'dialogue.json',plan)
    bindings=d.get('bindings',[])
    mapping={b['key']:b for b in bindings}
    if len(mapping)!=len(bindings) or set(mapping)-{s['key']for s in lines}:
        raise ValueError("录音编号重复或与台词不符")
    missing=[s for s in lines if s['key'] not in mapping]
    if missing:
        dump(out/'voice-needed.json',dict(sku=sku,brand=d['brand'],lines=missing))
        from job_driver import voices,materialize
        generated=voices(config,d,missing,out)
        # Keep all audio for this dialogue in a private, digest-checked folder.
        destination=out/'voices'
        for key,b in mapping.items():
            import base64
            original=Path(d['voiceRoot']).resolve(strict=True)
            name=b['path']
            src=original/name
            if Path(name).name!=name or src.is_symlink() or src.resolve(strict=True).parent!=original:raise ValueError('录音超出目录')
            materialize(destination,name,base64.b64encode(src.read_bytes()),b['sha256'])
        job['_voiceRoot']=str(destination)
        mapping.update({b['key']:b for b in generated})
    folder=Path(job.get('_voiceRoot') or d['voiceRoot']).resolve(strict=True)
    if not folder.is_dir():raise ValueError("需要录音文件夹")
    subs=[];texts=[];audios=[];visuals=[];speech=[];cursor=0
    origin=dict(scope='brand-dialogue',brand=d['brand'],sku=sku,lines=lines,profile=profile,
                audioHashes={},name=job['name'],clock=HZ,proofs=[])
    for n,s in enumerate(lines):
        key=s['key'];b=mapping[key]
        if b['role']!=s['role'] or b['text']!=s['spoken'] or b['sku']!=sku or not b.get('authorization','').strip():
            raise ValueError(key+' 的角色、SKU、读音或授权不符')
        name=b['path'];path=folder/name
        if Path(name).name!=name or '\\' in name or path.is_symlink() or path.resolve(strict=True).parent!=folder:
            raise ValueError("录音超出目录")
        sha=digest(path)
        if sha!=b['sha256']:raise ValueError("录音已变动")
        if s['voiceStyle']!='自然' and b.get('voiceStyle')!=s['voiceStyle']:
            raise ValueError(key+' 录音未确认指定的声音风格')
        cues=tool('voice_cues',path=str(path),**{k:b[k]for k in ('key','text','authorization','sha256','language','transcript') if k in b})
        dump(out/(key+'-cues.json'),cues)
        if not cues['ready'] or cues['sha256']!=sha or not cues['words']:
            raise ValueError(key+' 录音未通过词时复核')
        words=display_words(s,cues['words'],d.get('pronunciation',{}))
        length=cues['durationTicks']
        if not 0<length<=600*HZ or any(not 0<=w['startTicks']<w['endTicks']<=length for w in words):
            raise ValueError("录音时长或词时越界")
        frame=(length+3999)//4000
        # Use actual speech as the lower bound. Keep the template's pauses
        # within 0.4s unless the editor explicitly approved a different gap.
        gap=profile.get('gapFrames',max(0,min(12,round(s['templateTicks']/4000)-frame))) if n+1<len(lines) else 0
        span=(frame+gap)*4000
        tr=timerange(dict(startTicks=cursor,durationTicks=length))
        stamp=dict(text=[w['text']for w in words])
        for t in ('start','end'):stamp[t+'_time']=[round(w[t+'Ticks']/120)for w in words]
        cap='cap-'+key
        texts.append(dict(id=cap,content=json.dumps(dict(text=s['display']),ensure_ascii=False),words=stamp))
        subs.append(dict(id=cap,material_id=cap,target_timerange=tr))
        audios.append(dict(id=key,path=name,type='voiceover',name=s['role']+' '+s['spoken'][:36]))
        speech.append(dict(id=key,material_id=key,volume=profile.get('gain',1),speed=1,
                           source_timerange=dict(start=0,duration=tr['duration']),target_timerange=tr))
        origin['audioHashes'][key]=sha
        origin['proofs'].append(dict(key=key,role=b['role'],sha256=sha,source=cues['source'],authorization=b['authorization']))
        s.update(needsRecording=False,startTicks=cursor,durationTicks=length,timing='aligned',gapFrames=gap)
        visuals.append(dict(id=key,material_id=key,target_timerange=timerange(dict(startTicks=cursor,durationTicks=span))))
        cursor+=span
    dump(out/'dialogue.json',plan)
    (out/'voice-needed.json').unlink(missing_ok=True)
    return dict(tracks=[dict(type='video',segments=visuals),dict(type='text',segments=subs),dict(type='audio',segments=speech)],
                materials=dict(texts=texts,audios=audios),fps=30,origin=origin,canvas_config=dict(width=1080,height=1920),
                duration=round(cursor*1e6/HZ))
