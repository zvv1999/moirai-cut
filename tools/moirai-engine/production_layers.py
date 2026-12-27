"""Convert explicit project lanes and local narration to editable layer assets."""
import json, math, time, wave
from pathlib import Path
from reference_io import asset
from production_review import read
from cut_io import HZ,key_of
from scan_audio import digest,ff,dump

def timed(kind,path,start,duration,**kwargs):
    return dict(kind=kind,path=str(path),startTicks=start,durationTicks=duration,trimStart=0,expectedSha256=digest(path),**kwargs)

def speech(src,out,start,seconds,speed,gain,take=None):
    if not (0.5<=speed<=2 and 0<seconds<=3600 and 0<=start and 0<gain<=3):raise ValueError('音频参数不合规')
    path=out/(key_of(['pcm-v1',digest(src),start,seconds,speed,gain])+'.wav')
    if take is not None:
        path=out/(key_of(['trim-v2',digest(src),start,seconds,speed,gain,take])+'.wav')
    if not path.exists():
        fade=min(.008,seconds/5)
        f=[f'atrim=start={start}:duration={take if take is not None else seconds*speed}','asetpts=PTS-STARTPTS','aresample=48000']
        if abs(speed-1)>.00001:f.append(f'atempo={speed}')
        f+=['apad',f'atrim=end_sample={math.ceil(seconds*48000)}',f'volume={gain}',
            'alimiter=limit=0.89:level=0:latency=1',f'afade=in:d={fade}',f'afade=out:st={seconds-fade}:d={fade}']
        tmp=path.with_suffix('.partial.wav')
        ff('-i',src,'-vn','-af',','.join(f),'-ar','48000','-ac','2','-c:a','pcm_s16le',tmp)
        with wave.open(str(tmp)) as w:
            if w.getnframes()<round(seconds*48000)-1 or max(map(abs,memoryview(w.readframes(w.getnframes())).cast('h')),default=0)<120:
                raise ValueError('授权录音截取不足或无声')
        tmp.replace(path)
    return path

def from_project(c,w,doc,end):
    src=Path(c['references'][c['templateIndex']]['path'])
    folder=w/'layers'
    folder.mkdir(exist_ok=True)
    result=[]
    mats={m['id']:m for k in ('texts','audios')for m in doc['materials'].get(k,[])}
    for i,track in enumerate(doc['tracks']):
        if track['type'] not in ('text','audio'):continue
        for j,seg in enumerate(track['segments']):
            if seg.get('visible') is False:continue
            timecode=seg['target_timerange']
            a=round(timecode['start']*HZ/1e6)
            d=min(end,round((timecode['start']+timecode['duration'])*HZ/1e6))-a
            if d<=0:continue
            m=mats[seg['material_id']]
            if track['type']=='text':
                text=json.loads(m['content'])['text'].strip()
                if text:result.append(dict(kind='caption',text=text,startTicks=a,durationTicks=d))
                continue
            kind=c['audioMap'].get(str(i),{}).get(str(j))
            if kind is None or not seg.get('volume',1):continue
            if kind not in ('effect','narration','ambience','sync'):raise ValueError('只提取明确准用的干声与动作声音')
            raw=asset(src,Path(m['path'].replace('\\','/')).name,folder)
            start=seg['source_timerange'].get('start',0)/1e6
            path=speech(raw,folder,start,d/HZ,float(seg.get('speed',1)),.28 if kind=='effect' else .94)
            result.append(timed(kind,path,a,d))
    if not any(r['kind'] in ('sync','narration')for r in result):raise ValueError('缺少准用旁白')
    return sorted(result,key=lambda a:a['startTicks'])

def from_voice(c,w,plan):
    cfg=c['voice']
    folder=Path(cfg['folder'])
    source=read(Path(cfg['config']))
    if source.get('authorized') is not True or not c.get('voiceAuthorization') or not source.get('scope') or digest(Path(source['sample']))!=source['sampleSha256']:
        raise ValueError('未获得有效本机音色授权或声音样本已变更')
    result=[]
    out=w/'layers'
    out.mkdir(exist_ok=True)
    sections=plan['sections']
    starts=[s['startTicks']for s in sections]+[plan['durationTicks']]
    for i,(part,line) in enumerate(zip(c['target']['script'],source['lines'],strict=True),1):
        proof=read(folder/f'line{i}.json')
        raw=folder/proof['file']
        if (raw.resolve().parent!=folder.resolve() or proof['scope']!=source['scope'] or proof['speakerSample']!=source['sampleSha256']
            or proof['local'] is not True or line!=proof['line'] or line!=part['text'] or digest(raw)!=proof['sha256']):
            raise ValueError('本机音色文件、授权或台词不匹配')
        if ranges:=cfg.get('phraseRanges'):
            timing=ranges[i-1]
            section=[s for s in plan['shots'] if starts[i-1]<=s['startTicks']<starts[i]]
            last=0
            with wave.open(str(raw))as wav:length=wav.getnframes()/wav.getframerate()
            for shot,(a,b)in zip(section,timing,strict=True):
                d=shot['durationTicks']
                seconds=d/HZ
                if not last<=a<b<=length+.0001:raise ValueError('分句越界或重叠')
                speed=max(.90,(b-a)/(seconds-.01))
                if speed>1.26:raise ValueError('分句过长，请检查镜头节奏')
                last=b
                file=speech(raw,out,a,seconds,speed,1.15,b-a)
                result.append(timed('narration',file,shot['startTicks'],d,
                    voiceAssetRef='local-'+proof['speakerSample'],jobRef='local-'+key_of(proof)))
            continue
        duration=starts[i]-starts[i-1]
        seconds=duration/HZ
        with wave.open(str(raw))as wav:length=wav.getnframes()/wav.getframerate()
        speed=max(.92,length/(seconds-.05))
        if speed>1.24:raise ValueError('旁白过长，请按句缩短或加长本段')
        file=speech(raw,out,0,seconds,speed,1.15)
        result.append(timed('narration',file,starts[i-1],duration,
            voiceAssetRef='local-'+proof['speakerSample'],jobRef='local-'+key_of(proof)))
    if len(plan['shots'] if cfg.get('phraseRanges') else sections)!=len(result):raise ValueError('旁白分段与脚本不符')
    return result
