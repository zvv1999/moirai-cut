"""Transfer only user-selected local originals. The HTTP request never accepts a path."""
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
import hashlib, json, os, secrets, subprocess
from cut_io import call
from scan_audio import digest, probe

def checked(root, name):
    candidate = root / name
    source = candidate.resolve(strict=True)
    if root not in source.parents or source != candidate or not source.is_file():
        raise ValueError("原片必须直接位于已选素材目录内")
    return source

def indexed(rows):
    files = {}
    for row in rows:
        if not row.get("reading"): continue
        name, sha = row["file"], row["source"]["originalSha256"]
        if files.setdefault(name,sha) != sha:
            raise ValueError("同一路径有不同版本，请按当前摘要选择")
    return files

def handoff():
    path = Path.home()/"Library"/"Caches"/"Moirai"/"source-import"
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.is_symlink() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
        raise ValueError("本机原片交接目录权限异常")
    return path

def preview(source, dest):
    profile = probe(source)
    stream = next(x for x in profile['streams'] if x['codec_type']=='video' and not x.get("disposition",{}).get("attached_pic"))
    length=float(stream.get("duration") or profile["format"]["duration"])
    if not 0.2 <= length <= 3600: raise ValueError("原片时长不在可管理范围")
    base=["ffmpeg","-xerror","-v","error","-nostdin"]
    common=["-i",str(source),"-map","0:v:0","-map","0:a:0?"]
    out=["-c:v","libx264","-threads","2","-preset","ultrafast","-crf","25","-c:a","aac","-movflags","+faststart",str(dest)]
    scale="scale=480:720:flags=fast_bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"
    # For very large originals only, keep the whole audio and a lightweight
    # preview from short GOPs. Editing always reads the original file.
    if max(stream["width"],stream["height"]) >= 3000 and length>2:
        table=subprocess.check_output(["ffprobe","-v","error","-select_streams","v:0","-show_entries","packet=pts_time,flags","-of","csv=p=0",str(source)],text=True,timeout=180)
        keyframes=[float(p[0]) for l in table.splitlines() if len(p:=l.split(","))>=2 and "K" in p[1] and p[0]!="N/A"]
        if keyframes and keyframes[0]<=0.15 and all(0<b-a<=1.1 for a,b in zip(keyframes,keyframes[1:]+[length])):
            try:
                args=base+["-skip_frame","nokey","-threads","1"]+common+["-vf",scale+",setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=-1,fps=4","-t",str(length)]+out
                subprocess.run(args,check=True,timeout=3600,stdout=subprocess.DEVNULL)
                return True
            except subprocess.CalledProcessError:
                dest.unlink(missing_ok=True)
    subprocess.run(base+["-threads","3"]+common+["-vf","fps=24,"+scale]+out,check=True,timeout=3600,stdout=subprocess.DEVNULL)
    return False

def attach(root,name,sha,library,prepare=True,*,source_only=False):
    src = checked(root,name)
    nonce = secrets.token_hex(32)
    path = handoff()
    proxy = path/(nonce+".mp4")
    grant = path/(nonce+".json")
    try:
        sparse=preview(src,proxy) if prepare else False
        with grant.open('x') as f:
            json.dump(dict(path=str(src),sha256=sha,libraryId=library,relative=name,sparse=sparse,**({'sourceOnly':True} if source_only else {})),f)
        return call('attach',dict(ticket=nonce),library)
    finally:
        grant.unlink(missing_ok=True)
        proxy.unlink(missing_ok=True)

def sync(library, root, files, progress=None):
    root = Path(root).resolve(strict=True)
    if not files: raise ValueError("没有带画面回执的可用原片")
    if len(set(files.values()))!=len(files): raise ValueError("目录内存在内容相同的原片")
    state=call("managed",{},library)
    ready={(item["sha256"],item["file"]):item for item in state["items"]}
    results=[]
    def one(name,sha):
        src=checked(root,name)
        known=ready.get((sha,name))
        if known and known["current"] and known["complete"] and known["pathDigest"]==hashlib.sha256(os.fsencode(src)).hexdigest():
            return dict(known, created=0, reused=True)
        return attach(root,name,sha,library,not known or not known["preview"])
    with ThreadPoolExecutor(max_workers=3) as pool:
        jobs={pool.submit(one,n,s):n for n,s in files.items()}
        try:
            for job in as_completed(jobs):
                result=job.result()
                results.append(result)
                if progress: progress(len(results),len(files),result)
        except BaseException:
            for job in jobs: job.cancel()
            raise
    return dict(sources=len(results),created=sum(i["created"] for i in results),
                shots=sum(len(i["shotIds"]) for i in results),items=results)
