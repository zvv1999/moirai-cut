"""Read-only media I/O for the director. No OS vision, no speech or sound generation."""
import array, hashlib, json, math, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

def dump(p, obj):
    p = Path(p)
    p.parent.mkdir(exist_ok=True, parents=True)
    temp = p.with_name('.'+p.name+'.'+str(os.getpid()))
    temp.write_text(json.dumps(obj, ensure_ascii=False, indent=1))
    os.replace(temp, p)

def digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda:f.read(2**20), b''):
            h.update(b)
    return h.hexdigest()

def ff(*cmd):
    return subprocess.check_output(['ffmpeg','-nostdin','-v','error','-xerror','-y',*map(str,cmd)])

def probe(p):
    return json.loads(subprocess.check_output(['ffprobe','-v','error','-show_streams','-show_format','-of','json',str(p)]))

def db(x):
    return round(20*math.log10(max(x, 0.001)/32768),1)

def meters(p, stream=0, step=50):
    raw=ff('-i',p,'-map','0:a:'+str(stream),'-vn','-ac','1','-ar','8000','-f','s16le','-')
    a=array.array('h',raw)
    if sys.byteorder!='little': a.byteswap()
    width=8*step
    energy=[sum(s*s for s in a[i:i+width]) for i in range(0,len(a),width)]
    return dict(rms=db(math.sqrt(sum(energy)/max(len(a),1))), peak=db(max(map(abs,a),default=0)),
                stepMs=step,windows=[db(math.sqrt(v/width)) for v in energy],samples=len(a))

def inspect(root, rel, sha, cache, refresh):
    p=(root/rel).resolve(strict=True)
    if root not in p.parents or not p.is_file(): raise ValueError('不安全路径 '+rel)
    st=p.stat()
    stamp=[str(p),st.st_size,st.st_mtime_ns,st.st_dev,st.st_ino]
    save=cache/(hashlib.sha256(rel.encode()).hexdigest()+'.json')
    if save.is_file() and not refresh:
        v=json.loads(save.read_text())
        if stamp==v.get('stamp') and v.get('sha256')==sha and v.get("eventVersion")==1: return v
    if digest(p)!=sha: raise ValueError('原片已更换，重新申请 Agent 识别 '+rel)
    d=probe(p)
    streams=d['streams']
    v=next(s for s in streams if s['codec_type']=='video' and not s.get('disposition',{}).get('attached_pic'))
    rot=next((s['rotation']for s in v.get('side_data_list',[]) if 'rotation'in s),0)
    audio=[s for s in streams if s['codec_type']=='audio']
    result=dict(file=rel,sha256=sha,stamp=stamp,width=v['width'],height=v['height'],rotation=rot,
                duration=float(v.get('duration',d['format']['duration'])),index=v['index'],fps=v['avg_frame_rate'],
                offset=float(v.get('start_time',0)),audio=[dict(index=s['index'],codec=s['codec_name'],
                offset=float(s.get('start_time',0)),channels=s['channels'],**meters(p,i))for i,s in enumerate(audio)])
    from heard import classify
    try:
        for i, channel in enumerate(result["audio"]):
            channel["events"] = classify(p, i, channel, result["offset"], result["duration"])
        result["eventVersion"] = 1
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        result["eventReview"] = str(error)[:160]
        print("仅完成音量测量，需听审", rel, str(error)[:160], file=sys.stderr)
    if p.stat().st_mtime_ns!=st.st_mtime_ns: raise ValueError('读取时原片变动 '+rel)
    dump(save,result)
    return result

def scan(folder,memory,output,refresh=False,supplements=()):
    root=Path(folder).resolve(strict=True)
    cache=Path(output)/'probes'
    items=json.loads(Path(memory).read_text())['items']
    q={x['file']:x['source']['originalSha256'] for x in items}
    missing=[str(p.relative_to(root)) for p in root.rglob('*') if p.is_file() and not p.name.startswith('.')
             and p.suffix.lower() in {'.mp4','.mov','.mxf','.mkv','.avi','.m4v','.webm'} and str(p.relative_to(root)) not in q]
    if missing:
        dump(Path(output)/'work-pending.json',missing)
        raise ValueError(f'{len(missing)} 条新增素材需交给 Agent 看图，详见 work-pending.json')
    with ThreadPoolExecutor(3) as pool:
        rows=[]
        for row in pool.map(lambda kv:inspect(Path(output).parent/'supplements' if kv[1] in supplements and kv[0]=='generated/'+kv[1]+'.mp4' else root,*kv,cache,refresh),q.items()):
            rows.append(row)
            if not len(rows)%20: print('核验原片',len(rows),'/',len(q),file=sys.stderr,flush=True)
    dump(Path(output)/'source-audio.json',rows)
    return rows

if __name__=='__main__':
    scan(*sys.argv[1:4],refresh=True)
