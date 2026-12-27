"""Local decoding and transport. All selection is done by the library.
No render from an earlier run is ever used as input to a cut."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from reference_io import asset, reference, source_path
from scan_audio import digest, dump, ff, meters, probe
import json, os, subprocess, hashlib, sys, shutil, math, wave, zipfile, re
HERE=Path(__file__).resolve().parent
HZ=120000

def call(op,body,lib='legacy'):
    v=subprocess.run([str(HERE/'bin/node'),str(HERE/'work/src/director-io.mjs')],input=json.dumps(dict(op=op,body=body,libraryId=lib)),text=True,capture_output=True)
    if v.returncode:raise RuntimeError(v.stderr[-1600:])
    return json.loads(v.stdout)

def sounds(work,config):
    rows=json.loads((work/'核验/source-audio.json').read_text())
    audio=[{k:r[k]for k in ('sha256','duration','offset','audio')} for r in rows]
    for i in range(0,len(rows),128):
        print('音频索引',call('audio',audio[i:i+128],config['libraryId']),file=sys.stderr,flush=True)
    return {r['sha256']:r for r in rows}

def key_of(v):
    return hashlib.sha256(json.dumps(v,sort_keys=True,ensure_ascii=False).encode()).hexdigest()

def prepare(config,work,j,job,rows,allplans,ref=None):
    if 'editorial' in job:
        from editorial import build
        ref=build(config,job,work/('%02d'%(j+1)))
    elif 'dialogue' in job:
        from dialogue import build
        ref=build(config,job,work/('%02d'%(j+1)))
    else:
        ref=ref or reference(config,job['reference'])
    if 'scriptCut' in job:
        from script_cut import reflow
        ref=reflow(config,job,ref,work/('%02d'%(j+1)))
    if 'locationAudio' in job:
        ref['origin']['locationAudio']=job['locationAudio']
    if 'musicGrants' in job:
        ref['origin']['musicGrants']=job['musicGrants']
    if config.get('width',1080)!=1080:
        ref['origin']['outputWidth']=config['width']
    opts={k:job[k] for k in ('kind','edits','rulePin','script','lockNumbers','exclusions','brief','decisions','briefPin','repairTask','replace','avoidLabels') if k in job}
    if 'dialogue' in job:
        opts.update(kind='script',script=[s['display'] for s in ref['origin']['lines']])
        opts['edits']={**{str(i+1):s['query'] for i,s in enumerate(ref['origin']['lines'])},**opts.get('edits',{})}
    if job.get('scriptFromProject'):
        texts={v['id']:json.loads(v['content'])['text'] for v in ref['materials']['texts']}
        opts['script']=[text for _,text in sorted((s['target_timerange']['start'],texts[s['material_id']])for t in ref['tracks']if t['type']=='text'for s in t['segments'] if s.get('visible',True))]
    if 'base'in job:opts['baseTask']=allplans[job['base']]['run']['id']
    if 'editorial' in job:opts.setdefault('brief',job['name']+' · 新脚本与独立选镜，内部试剪')
    opts.setdefault('brief',config['name']+' / '+job['name']+' · 仅供内部验收，保留工程口播和动作音效。')
    opts.update(name=job['name'],sku=config['sku'],folders=config['folders'],sourceHashes=sorted(rows),draft=ref)
    if job.get('_supplements'):opts['supplements']=job['_supplements']
    opts['requestId']='work-'+key_of([str(work),j,opts])
    try:plan=call('plan',opts,config['libraryId'])
    except RuntimeError as error:
        found=re.search(r'\[gap:(\d+):(\d+)\]',str(error))
        if not found or not job.get('supplement'):raise
        from job_driver import Shortage
        raise Shortage(j,int(found[1]),int(found[2]),opts['requestId']) from error
    out=work/('%02d'%(j+1))
    dump(out/'plan.json',plan)
    return plan

def encoded_clip(p,rec,target,width,idx):
    duration=rec['durationTicks']/HZ
    # One frame of handle avoids rounding the last 1/30th second down in the editor.
    need=math.ceil(duration*30)+1
    height=(width*16)//9
    params=['cfr-handle-v2',str(rec['sha256']),rec['fromTicks'],rec['durationTicks'],width,idx]
    filename=target/(key_of(params)+'.mp4')
    if not filename.exists():
        temp=filename.with_suffix('.part.mp4')
        vf=f'fps=30:start_time=0,scale={width}:{height}:force_original_aspect_ratio=increase:force_divisible_by=2,crop={width}:{height},setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=0.10,setpts=N/(30*TB)'
        ff('-ss','%.8f'%(rec['fromTicks']/HZ),'-i',p,'-map','0:'+str(idx),'-an','-sn','-dn','-map_metadata','-1','-vf',vf,'-frames:v',need,
           '-c:v','libx264','-preset','veryfast','-threads','3','-crf','17','-video_track_timescale',HZ,'-movie_timescale',HZ,'-movflags','+faststart',temp)
        v=probe(temp)['streams'][0]
        if int(v['nb_frames'])!=need:raise ValueError('原片未到计划终点 '+p.name)
        os.replace(temp,filename)
    return filename

def audio_clip(p,s,target,mix,no):
    # Apply the original source trim and playback speed. No synthesis or replacement.
    length=s['durationTicks']/HZ
    count=round(s['durationTicks']*48000/HZ)
    speed=float(s.get('speed',1))
    source=s['source']
    if not .5<=speed<=2 or int(source.get('start',0))<0: raise ValueError('不支持的速度或偏移')
    start=source.get('start',0)/1e6
    kind=s['kind']
    gain=mix['gain'] * (0.4 if kind=='effect' and not s.get('locationReceipt') else 1.0)
    args=[str(p),digest(p),s['source'],length,speed,gain,s.get('loop',False),s.get('duck',[]),mix]
    if s.get('locationReceipt'):args.extend([s['originalSha256'],s['stream']])
    out=target/(key_of(args)+'.wav')
    if out.exists():return out
    af=[f'atrim=start={start}:duration={source.get("duration",round(length*speed*1e6))/1e6}', 'asetpts=PTS-STARTPTS','aresample=48000',f'atempo={speed}' if speed!=1 else 'anull']
    if s.get('loop'):
        size=round(source['duration']*.048/speed)
        if not 0<size<2**31:raise ValueError('环境声循环区间无效')
        af.append(f'aloop=loop=-1:size={size}')
    af.extend([f'volume={gain:.9f}'])
    for a,b in s.get('duck',[]):
        af.append(f"volume=0.30:enable='between(t,{a:.6f},{b:.6f})'")
    fi=mix['fadeIn']['numerator']/1000
    fo=mix['fadeOut']['numerator']/1000
    af.extend([f'afade=t=in:d={fi}',f'afade=t=out:st={max(0,length-fo):.6f}:d={fo}',
               'alimiter=limit=0.79:attack=3:release=45:level=0:latency=1',f'atrim=end_sample={count}'])
    temp=out.with_suffix('.part.wav')
    ff('-i',p,'-map','0:a:'+str(s.get('stream',0)),'-vn','-af',','.join(af),'-ar','48000','-ac','2','-c:a','pcm_s16le','-t',f'{length:.8f}',temp)
    with wave.open(str(temp),'rb')as wav: diff=count-wav.getnframes()
    if diff>0 and kind=='effect':
        # A JY effect may have a longer placement window than the asset.
        # Preserve its real ending. Never fabricate the missing tail.
        s['shortBySamples']=diff
        s['durationTicks']=round((count-diff)*HZ/48000)
        os.replace(temp,out)
        return out
    if abs(diff)>2400: raise ValueError(f'轨道 {no} 缺失 {diff} 采样，停止出片')
    if diff:
        ff('-i',temp,'-af',f'apad=whole_len={count},atrim=end_sample={count}','-c:a','pcm_s16le',out)
        temp.unlink()
    else:os.replace(temp,out)
    return out

def materialize(config,work,j,job,rows,plan):
    out=work/('%02d'%(j+1))
    if 'editorial' in job:source=Path(job['editorial']['audioRoot']).resolve(strict=True)
    elif 'dialogue' in job:source=Path(job.get('_voiceRoot') or job['dialogue']['voiceRoot']).resolve(strict=True)
    else:source=source_path(config,job['reference'])
    root=Path(config['folder']).resolve(strict=True)
    target=work/'media'
    target.mkdir(exist_ok=True)
    native=plan['native']
    if any(c.get('needsVoice')for c in native['captions']):raise ValueError('脚本已改，先绑定相符的授权口播，禁止沿用旧朗读')
    if 'sync'in native['reference']['origin']:
        intro=native['origins'][0]
        native['audio'].insert(0,dict(kind='sync',startTicks=0,durationTicks=intro['durationTicks'],key='sync-intro',
            gain=1,file=intro['file'],name='开场同期声',source=dict(start=round(intro['fromTicks']/0.12),duration=round(intro['durationTicks']/0.12))))
    if job.get('musicGrants'):
        from location_audio import restore_music
        restore_music(source,job,native,target)
    if job.get('locationAudio'):
        from location_audio import place
        native['audio'].extend(place(config,job,rows,native))
    if not native['audio']:raise ValueError('要求声音，未提供可用口播或工程音效')
    clips=[dict(gain=s['gain'],fadeInMs=s.get('fadeMs',4),fadeOutMs=s.get('fadeMs',5))for s in native['audio']]
    alignment=call('align',dict(native=native,clips=clips))
    dump(out/'words.json',alignment)
    native['speechSync']=alignment['sync']
    files=[];layers=[]
    def encode(item):
        i,rec=item
        if rec.get('sync'):
            p=asset(source,rec['file'],target)
            idx=next(s['index'] for s in probe(p)['streams'] if s['codec_type']=='video' and not s['disposition']['attached_pic'])
        else:
            row=rows[rec['sha256']]
            base=work/'supplements' if rec.get('generated') else root
            p=(base/rec['file']).resolve(strict=True)
            if base not in p.parents or row['file']!=rec['file'] or p.stat().st_mtime_ns!=row['stamp'][2]:raise ValueError('原片变动')
            idx=row['index']
        width=config.get('width',1080)
        if width not in (720,1080):raise ValueError('当前交付只支持 720 或 1080 竖屏')
        clip=encoded_clip(p,rec,target,width,idx)
        rec['clipSha256']=digest(clip)
        return dict(key=plan['run']['cuts'][i]['releaseId'],name=f'{i+1:02d}-'+Path(rec['file']).stem+'.mp4',path=str(clip),sha256=rec['clipSha256'])
    with ThreadPoolExecutor(2) as thread:
        files.extend(thread.map(encode,enumerate(native['origins'])))
    for s in native['captions']:layers.append({k:s[k] for k in ('kind','text','startTicks','durationTicks')})
    for i,(s,mix) in enumerate(zip(native['audio'],alignment['mix'])):
        if s.get('locationReceipt'):
            p=(root/s['file']).resolve(strict=True)
            if root not in p.parents or digest(p)!=s['originalSha256']:
                raise ValueError('原声源文件发生变化')
        else:p=asset(source,s['file'],target)
        expected=native['reference']['origin'].get('audioHashes',{}).get(s['key'])
        if expected and digest(p)!=expected:raise ValueError('已授权口播与原始声音摘要不同')
        wav=audio_clip(p,s,target,mix['mix'],i)
        if s['kind']=='effect':
            with wave.open(str(wav),'rb')as f:
                count=f.getnframes()
            if count<round(s['durationTicks']*.4):
                s['shortBySamples']=round(s['durationTicks']*.4)-count
                s['durationTicks']=round(count*HZ/48000)
        measurement=meters(wav)
        if measurement['peak'] < -58:raise ValueError(f"第 {i+1} 段声音为空，来源 {s['key']}")
        sha=digest(wav)
        s.update(sha256=sha,ref=s['file'],text=s['name'],sourceSha256=digest(p),peakDb=measurement['peak'],rmsDb=measurement['rms'])
        if not any(f['key']==sha for f in files):
            files.append(dict(key=sha,path=str(wav),name=f"{i+1:02d}-{s['kind']}.wav",sha256=sha))
        layers.append(dict(kind=s['kind'],startTicks=s['startTicks'],durationTicks=s['durationTicks'],trimStart=0,mediaSha256=sha))
        if s['kind']=='music':layers[-1]['authorization']=s['authorization']
    body=dict(plan=plan,files=files,layers=layers)
    dump(out/'prepared.json',body)
    return body

def verify_pair(movie,archive,plan,spoken=True):
    """Decode the actual mux, then independently read both JY documents and every media link."""
    streams=probe(movie)['streams']
    v=next(x for x in streams if x['codec_type']=='video')
    tracks=[x for x in streams if x['codec_type']=='audio']
    measured=meters(movie) if tracks else dict(peak=-180,rms=-180,windows=[],samples=0,stepMs=50)
    windows=measured.pop('windows')
    spans=[];quiet=None
    duration=round(float(v['duration'])*HZ)
    for i,db in enumerate(windows+[-1]):
        if db< -58 and quiet is None: quiet=i
        elif db>=-58 and quiet is not None:
            if i-quiet>=10 and quiet*.05<duration/HZ:
                spans.append([round(quiet*.05,3),min(duration/HZ,round(i*.05,3))])
            quiet=None
    audible=sum(d> -58 for d in windows)*.05
    if spoken and (not tracks or measured['peak']< -58 or audible<=0):raise ValueError('要求有声，成片无可听采样')
    cuts=plan['run']['cuts']
    expected=cuts[-1]['startTicks']+cuts[-1]['durationTicks']
    if abs(duration-expected)>4100:raise ValueError('视频时长超出一帧')
    if spoken and abs(measured['samples']/8000-expected/HZ)>.12:raise ValueError('音画长度错位')
    if spoken and audible<expected/HZ*.45:raise ValueError('大段静音，拒绝交付')
    with zipfile.ZipFile(archive)as z:
        if len(z.namelist())!=len(set(z.namelist())) or z.testzip():raise ValueError('草稿校验失败')
        names=set(z.namelist())
        a=json.loads(z.read('draft_content.json'))
        b=json.loads(z.read('draft_info.json'))
        if a['tracks']!=b['tracks']:raise ValueError('两套草稿轨道有差异')
        if abs(a['duration']*.12-expected)>4100:raise ValueError('草稿时长不对应')
        video=[];audio=[];subs=[]
        for t in a['tracks']:
            dest={'video':video,'audio':audio,'text':subs}.get(t['type'])
            if dest is not None:dest.extend(t['segments'])
        if len(video)!=len(cuts):raise ValueError('剪映主轨镜头数不对应')
        if len(audio)!=len(plan['native']['audio']):raise ValueError(f'剪映音轨片段数有差异 {len(audio)}/{len(plan["native"]["audio"])}')
        if len(subs)<len(plan['native']['captions']):raise ValueError('可编辑字幕不完整')
        def near(seg,ref):
            t=seg['target_timerange']
            return max(abs(round(t.get('start',0)*.12)-ref['startTicks']),abs(round(t['duration']*.12)-ref['durationTicks']))
        def times(segs):return sorted(segs,key=lambda s:(s['target_timerange'].get('start',0),s['target_timerange']['duration']))
        def refs(segs):return sorted(segs,key=lambda s:(s['startTicks'],s['durationTicks']))
        dt=max([near(s,c)for s,c in zip(times(video),cuts)]+[near(s,c)for s,c in zip(times(audio),refs(plan['native']['audio']))])
        if dt>4100:raise ValueError('剪映轨道位置误差超过一帧')
        media={m['id']:m for k in ('videos','audios')for m in a['materials'].get(k,[])}
        links=[]
        for s in video+audio:
            p=media[s['material_id']]['path'].replace('\\','/')
            hit=[n for n in names if p==n or p.endswith('/'+n) or n.endswith('/'+p)]
            if len(hit)!=1:raise ValueError('草稿媒体未闭合 '+p[-72:])
            links.append(hit[0])
        if spoken and any(s.get('volume',1)==0 for s in audio):raise ValueError('草稿音轨被静音')
        # Compare the actual audio linked by the editable tracks, including duplicates.
        from collections import Counter
        def hash_link(name):
            h=hashlib.sha256()
            with z.open(name) as f:
                for block in iter(lambda:f.read(1<<20),b''):h.update(block)
            return h.hexdigest()
        if Counter(hash_link(n) for n in links[len(video):])!=Counter(s['sha256'] for s in plan['native']['audio']):
            raise ValueError('草稿音频与已核实来源不符')
        snap=json.loads(z.read('source-project.json'))
        if snap['production']['taskId']!=plan['run']['id']:raise ValueError('剪映快照的制作编号不同')
    return dict(seconds=round(duration/HZ,3),width=v['width'],height=v['height'],audioChannels=[a['channels']for a in tracks],
                decoded=measured,activeSeconds=round(audible,2),silencesOverHalfSecond=spans,
                videoCuts=len(video),audioCuts=len(audio),captions=len(subs),maxTrackDeltaTicks=dt,
                mediaCount=len(set(links)),movieSha256=digest(movie),draftSha256=digest(archive))

def verify(config,work):
    out=[]
    for idx in range(1,len(config['jobs'])+1):
        p=work/f'{idx:02d}'/'delivery.json'
        if not p.is_file():raise ValueError(f'第 {idx} 版缺交付记录')
        info=json.loads(p.read_text())
        current=call('read',info,config['libraryId'])
        if current['revision']!=info['projectRevision']:raise ValueError(f'第 {idx} 版已精修，请重新导出再验收')
        result=verify_pair(info['mp4'],info['draft'],json.loads((p.parent/'prepared.json').read_text())['plan'])
        dump(p.parent/'verified.json',result);out.append(result)
    if len(out)!=len(config['jobs']): raise ValueError('仍有待交付版本')
    print(json.dumps(out,ensure_ascii=False))

def contact(out,files,origins):
    # Only new raw clips are sampled. Never send reference video frames to the reviewer.
    inputs=[];numbers=[]
    for i,(f,o) in enumerate(zip(files,origins)):
        if o.get('sync'):continue
        inputs+=['-ss',str(o['durationTicks']/HZ*.49),'-i',f['path']]
        numbers.append(i+1)
    if not numbers:return
    nc=5
    blocks=';'.join(f'[{i}:v]scale=160:284,setsar=1,trim=end_frame=1,setpts=PTS-STARTPTS[c{i}]'for i in range(len(numbers)))
    layout='|'.join(f'{(i%nc)*164}_{(i//nc)*288}'for i in range(len(numbers)))
    stack=''.join(f'[c{i}]' for i in range(len(numbers)))+f'xstack=inputs={len(numbers)}:layout={layout}:fill=black[proof]'
    if len(numbers)==1:stack='[c0]null[proof]'
    ff(*inputs,'-filter_complex',blocks+';'+stack,'-map','[proof]','-frames:v',1,'-q:v',3,out/'raw-review.jpg')
    dump(out/'review-order.json',numbers)

def revise(config,work,j,job,out):
    """A Agent review is data only. Never execute free text or edit a locked cut."""
    notes=work/'看图复核.json'
    if not notes.exists() or not (out/'plan.json').exists():return job,None
    review=json.loads(notes.read_text()).get(f'{j+1:02d}',{})
    if not isinstance(review,dict):return job,None
    prior=out/'before-review.json'
    old=json.loads((prior if prior.exists() else out/'plan.json').read_text())
    fresh=old['native']['origins']
    indices=set()
    duplicate=set()
    for issue in review.get('issues',[]):
        if isinstance(issue,dict) and issue.get('reason') in ('duplicate','blur','occluded','wrong-product'):
            if type(issue.get('shot')) is not int:raise ValueError('复核问题缺镜号')
            indices.add(issue['shot'])
            if issue['reason']=='duplicate':duplicate.add(issue['shot'])
        elif isinstance(issue,str) and ('重复'in issue or '雷同'in issue):
            match=re.search(r'第\s*(\d+)\s*[、和与,，]\s*(\d+)\s*镜',issue)
            if not match or int(match[1])+1!=int(match[2]):raise ValueError('重复镜头请指定待换镜号')
            indices.add(int(match[2]))
            duplicate.add(int(match[2]))
        else:raise ValueError('无法确定复核问题的镜号和处理方式，请返回结构化问题')
    if not indices:return job,None
    if any(n<1 or n>len(fresh) or n in job.get('lockNumbers',[]) or fresh[n-1].get('sync') for n in indices):
        raise ValueError('复核标记涉及锁定或无效镜头，保持原版')
    if not prior.exists():
        dump(prior,old)
        if (out/'raw-review.jpg').exists():shutil.copy2(out/'raw-review.jpg',out/'before-review.jpg')
    exclude=sorted({fresh[n-1]['receipt']for n in indices}|set(job.get('exclusions',[])))
    edits=dict(job.get('edits',{}))
    avoid={}
    for n in sorted(duplicate):
        # Another take of the same setup often still looks identical. Change the
        # action at this slot only, preserving the surrounding editorial choices.
        if str(n) in edits:raise ValueError(f'第 {n} 镜与指定画面要求冲突，保留原版本')
        nearby={s.get('label') for s in fresh[max(0,n-2):n+1]}-{None,''}
        avoid[str(n)]=sorted(nearby)
        # Only use labels grounded in alternate receipts in this selection.
        options=[v["label"] for v in fresh[n-1].get("alternatives",[])
                 if v.get("label") and v["label"] not in nearby]
        if not options:raise ValueError(f'第 {n} 镜缺可替换动作，请提供新的选镜意图')
        edits[str(n)]=options[0]
    return dict(job,exclusions=exclude,edits=edits),dict(before=old['run']['id'],origins=fresh,shots=sorted(indices),review=review,avoidLabels=avoid)

def compose(config,work,review=False,*,automatic=False,approved=None):
    rows=sounds(work,config)
    plans=[];outputs=[]
    for j,job in enumerate(config['jobs']):
        out=work/('%02d'%(j+1));out.mkdir(parents=True,exist_ok=True)
        job,change=(job,None) if automatic else revise(config,work,j,job,out)
        plan=prepare(config,work,j,job,rows,plans)
        if change:
            before=change.pop('origins')
            diff=[i for i,(a,b) in enumerate(zip(before,plan['native']['origins']),1)
                  if any(a[k]!=b[k] for k in ('receipt','fromTicks','durationTicks','startTicks'))]
            if diff!=change['shots']:raise ValueError('未指定的分镜发生变化，禁止覆盖')
            for key,labels in change['avoidLabels'].items():
                if plan['native']['origins'][int(key)-1].get('label') in labels:
                    raise ValueError('第 '+key+' 镜未找到不同动作，禁止提交重复画面')
            change.update(after=plan['run']['id'],verifiedChanges=diff)
            dump(out/'changes.json',change)
            plan['native']['revisionEvidence']=change
        plans.append(plan)
        print('准备工程',j+1,plan['run']['projectId'],file=sys.stderr,flush=True)
        cache=out/'prepared.json'
        body=json.loads(cache.read_text()) if cache.exists()else None
        regenerated=not body or body['plan']['run']['id']!=plan['run']['id'] or any(not Path(f['path']).exists() or digest(f['path'])!=f['sha256'] for f in body['files'])
        if regenerated:
            body=materialize(config,work,j,job,rows,plan)
        else:body['plan']['run']=plan['run']
        if regenerated or not (out/'raw-review.jpg').exists():contact(out,body['files'],body['plan']['native']['origins'])
        if review:
            outputs.append(str(out/'raw-review.jpg'));continue
        if automatic:
            if regenerated or approved[j]!=digest(cache) or body['plan']['run']['id']!=plan['run']['id']:
                raise ValueError('复核后素材或制作版本发生变化，停止输出')
        if (out/'delivery.json').exists() and (out/'verified.json').exists():
            info=json.loads((out/'delivery.json').read_text())
            receipt=json.loads((out/'verified.json').read_text())
            if info['projectId']==plan['run']['projectId'] and all(Path(info[k]).exists()and digest(info[k])==receipt[h]for k,h in [('mp4','movieSha256'),('draft','draftSha256')]):
                current=call('read',info,config['libraryId'])
                if current['revision']==info['projectRevision']:
                    outputs.append(dict(**info,reused=True));continue
                raise ValueError('工程已被精修，保留当前版本，请从编辑器另行导出')
        created=call('project',body,config['libraryId'])
        dump(out/'project.json',created)
        req={k:created[k] for k in ('libraryId','taskId','projectId','projectRevision','baseRevision')}
        print('渲染并导出剪映',req['projectId'],file=sys.stderr,flush=True)
        info=call('deliver',req,config['libraryId'])
        from mix_verify import align_delivery
        info=align_delivery(info,body,out)
        dump(out/'delivery.json',info)
        report=verify_pair(info['mp4'],info['draft'],body['plan'])
        dump(out/'verified.json',report)
        outputs.append(info)
    dump(work/('review.json' if review else 'work-result.json'),outputs)
    print(json.dumps([{'mp4':v['mp4'],'draft':v['draft'],'reused':v.get('reused',False)} if isinstance(v,dict)else v for v in outputs],ensure_ascii=False))
