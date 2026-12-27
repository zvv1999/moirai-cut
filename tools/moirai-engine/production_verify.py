"""Validate the desktop delivery and keep GUI evidence separate from file inspection."""
import json,math,shutil,zipfile,subprocess,sys,os,tempfile
from pathlib import Path
from collections import Counter
from scan_audio import digest,meters,probe,dump,ff
from production_review import read
from production_sync import anchors, align
from cut_io import HZ
from production_audio import validate

def require(test,message):
    if not test:raise ValueError(message)

def check_boundaries(doc,project,cuts,segments):
    # Match project-export Plan.frame and Plan.us. A fractional cut can change
    # both adjacent lengths, so convert the endpoints, never the duration alone.
    rate=project['settings']['fps']
    num,den=rate['numerator'],rate['denominator']
    require(num>0 and den>0 and 1<=num/den<=120,'工程帧率无效')
    fps=num/den
    require(abs(doc['fps']-fps)<1e-6,'剪映与工程帧率不一致')
    def us(ticks):
        frame=math.floor(ticks/HZ*fps+.5)
        return math.floor(frame*1_000_000/fps+.5)
    ends=[]
    for clip,cut in zip(segments,cuts,strict=True):
        first=cut['startTicks']
        start,end=us(first),us(first+cut['durationTicks'])
        t=clip['target_timerange']
        require(t['start']==start and t['start']+t['duration']==end,'草稿与制作切点不一致')
        if cut.get('sourceDuration') is not None:
            rate=cut['sourceDuration']/cut['durationTicks']
            require(.65<=rate<=1 and abs(clip.get('speed',1)-rate)<1e-6,'剪映片段速度不一致')
            require(abs(clip['source_timerange']['duration']-(end-start)*rate)<=1,'剪映原片时长不一致')
            elem=next(t for t in project['scenes'][0]['tracks']['main']['elements'] if t['id']==cut['elementId'])
            require(abs(elem['retime']['rate']-rate)<1e-6,'主时间线变速不一致')
        ends.append(end)
    return dict(fps=fps,endsUs=ends)

def check(task,w,home=None):
    root=home or Path.home()/'Library'/'Application Support'/'Moirai Cut 47'/'工程'
    folder=root/task['projectId']
    d=task['delivery']
    name=d['videoName']
    require(Path(name).name==name and task['input']['mode'] in ('reference','variation','script'),'非正式任务或交付名无效')
    v=folder/'exports'/name
    z=v.parent/('nle-jianying-'+d['exportRef']+'.zip')
    src=v.parent/('nle-'+d['exportRef'])
    require(digest(v)==d['videoSha256'] and digest(z)==d['packageSha256'] and
            digest(src/'source-project.json')==d['snapshotSha256'],'交付摘要不一致')
    project=read(src/'source-project.json')
    require(project['production']['taskId']==task['id'] and project['metadata']['id']==task['projectId'],'项目归属不一致')
    duration=task['cuts'][-1]['startTicks']+task['cuts'][-1]['durationTicks']
    if (w/'styles.json').is_file() and (w/'final-slots.json').is_file():
        canvas=project['settings']['canvasSize']
        width,height=canvas['width'],canvas['height']
        style=read(w/'styles.json')[task['input']['mode']]
        parts=w/'layers'/task['input']['mode']/'phrases.json'
        screen=task['input'].get('phraseCaptions')
        strings=([s['text']for s in read(parts)] if screen else [s['caption']for s in task['cuts']])
        require(abs(style['y'])+style['size']<=height*.47 and
                all(len(s)*style['size']<=.9*width for s in strings),
                '实际画布中的字幕超出安全区')
    require(len(project['scenes'][0]['tracks']['main']['elements'])==len(task['cuts']),'主时间线镜数变化')
    with zipfile.ZipFile(z) as bundle:
        require(bundle.testzip() is None,'剪映包校验失败')
        names=bundle.namelist()
        require(all(not Path(n).is_absolute() and '..' not in Path(n).parts and '\\' not in n for n in names),'剪映包内路径错误')
        def load(file):
            keys=[k for k in names if Path(k).name==file]
            require(len(keys)==1,'缺少或重复 '+file)
            return json.loads(bundle.read(keys[0]))
        doc=load('draft_content.json')
        require(doc==load('draft_info.json'),'剪映草稿副本不一致')
        load('draft_meta_info.json')
        materials=doc['materials']
        ids={o['id']for k in ('videos','audios','texts') for o in materials.get(k,[])}
        for m in materials['videos']+materials['audios']:
            file='/media/'+Path(m['path'].replace('\\','/')).name
            require(any(('/'+n).endswith(file) for n in names),'媒体缺失 '+file)
        counts=Counter()
        for track in doc['tracks']:
            for segment in track['segments']:
                t=segment['target_timerange']
                require(t['duration']>0 and 0<=t['start']<=doc['duration']-t['duration']+2 and segment['material_id'] in ids,'草稿时间或引用错误')
                counts[track['type']]+=1
        require(counts['video']==len(task['cuts']) and counts['audio'] and counts['text'],'缺少独立视频、配音或文字片段')
        segments=sorted([s for t in doc['tracks']if t['type']=='video'for s in t['segments']],key=lambda s:s['target_timerange']['start'])
        boundaries=check_boundaries(doc,project,task['cuts'],segments)
        phrases=None
        if task['input'].get('phraseCaptions'):
            import production_phrases
            phrases=production_phrases.verify(doc,project,read(w/'layers'/task['input']['mode']/'phrases.json'))
        probes=anchors(bundle,doc)
    editor_mp4=v
    v,sync=align(v,w/'results'/task['input']['mode'],probes,duration/HZ)
    properties=probe(v)
    track=next(t for t in properties['streams'] if t['codec_type']=='video')
    sound=meters(v)
    require(abs(float(properties['format']['duration'])-duration/HZ)<.13 and abs(sound['samples']/8000-duration/HZ)<.2,'成片声画时长不符')
    active=sum(n>-45 for n in sound['windows'])/len(sound['windows'])
    require(sound['rms']>-40 and active>.25,'成片声音过低或存在大段空白')
    scope=w/'工单.json'
    narration=None
    if scope.is_file() and read(scope).get('narration')=='local-stock':
        narration=validate(sound,task['cuts'])
    ff('-i',v,'-map','0:v:0','-f','null','-')
    result=dict(mode=task['input']['mode'],id=task['id'],revision=d['projectRevision'],sourceUnchanged=digest(folder/'project.json')==d['snapshotSha256'],
        seconds=duration/HZ,size=[track['width'],track['height']],audioRmsDb=sound['rms'],audioPeakDb=sound['peak'],activeFraction=round(active,3),
        narrationCheck=narration,phraseCheck=phrases,
        editorMp4=str(editor_mp4),audioSync=sync,mp4Sha256=digest(v),
        segments=dict(counts),cutBoundaries=boundaries,project=str(folder),mp4=str(v),zip=str(z),officialClient='unverified')
    dump(w/'results'/task['input']['mode']/'verified.json',result)
    return result

def collect_files(info,directory,app):
    directory.mkdir(exist_ok=True,parents=True)
    title={'reference':'01 参考复刻','variation':'02 定镜裂变','script':'03 品牌新脚本'}[info['mode']]
    for k in ('mp4','zip'):
        src=Path(info[k])
        dest=directory/(title+'.'+k)
        if dest.exists() or dest.is_symlink():
            require(not dest.is_symlink() and digest(dest)==digest(src),'已有不同版本交付，请换目录')
        else:
            with tempfile.TemporaryDirectory(dir=directory) as temp:
                tmp=Path(temp)/dest.name
                if sys.platform=='darwin':
                    try:
                        subprocess.run(['cp','-c',src,tmp],check=True)
                    except subprocess.CalledProcessError:
                        shutil.copyfile(src,tmp)
                else:
                    shutil.copyfile(src,tmp)
                require(digest(tmp)==digest(src),'复制交付失败')
                os.link(tmp,dest)
        require(digest(dest)==digest(src),'复制交付失败')
    if app and app.is_dir():
        target=directory/(title+'.app')
        require(not target.is_symlink(),'交付导入器路径异常')
        if not target.exists():
            with tempfile.TemporaryDirectory(dir=directory) as temp:
                tmp=Path(temp)/target.name
                shutil.copytree(app,tmp,symlinks=True)
                subprocess.run(['codesign','--verify','--strict',tmp],check=True)
                tmp.rename(target)
        subprocess.run(['codesign','--verify','--strict',target],check=True)
