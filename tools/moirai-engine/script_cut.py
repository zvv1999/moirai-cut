"""Compile licensed, same-product speech and a pinned Moirai brand into a new cut."""
from pathlib import Path
import json
import subprocess
from scan_audio import dump

HERE = Path(__file__).resolve().parent
HZ = 120000

def tool(name, /, *, evidence_dir=None, **kwargs):
    cmd = [HERE / "bin/node", HERE / "work/src/moirai-cli.mjs", "moirai_" + name, "-"]
    if evidence_dir is not None:
        cmd.append(str(evidence_dir))
    r = subprocess.run(cmd, input=json.dumps(kwargs), capture_output=True, text=True)
    if r.returncode:
        raise ValueError(r.stderr[-600:] or "素材引擎拒绝了输入")
    return json.loads(r.stdout)

def timerange(seg):
    a = seg["startTicks"]
    b = a + seg["durationTicks"]
    return {"start": round(a * 1e6 / HZ), "duration": round(b * 1e6 / HZ) - round(a * 1e6 / HZ)}

def reflow(config, job, ref, out):
    cfg = job["scriptCut"]
    if job.get("kind") != "script" or job.get("scriptFromProject") or job.get("base") is not None:
        raise ValueError("品牌重排要求独立的脚本任务")
    library = config["libraryId"]
    ticks = cfg["targetTicks"]
    if type(ticks) is not int or not HZ <= ticks <= 600 * HZ or ticks % 4000:
        raise ValueError("交付时长请按 30 帧对齐")
    voice = tool("conform", libraryId=library, projectId=cfg["voiceProject"],
                 sku=config["sku"], targetTicks=ticks, trimIntro=True)
    lines = [c["text"] for c in voice["kept"]]
    if not lines or job.get("script", lines) != lines:
        raise ValueError("请提供与新脚本逐句一致的已授权录音。旧口播未使用")
    template = tool("creative", libraryId=library, pin=cfg["brand"])["asset"]
    if template["kind"] != "template" or template["revision"] != cfg["brand"]["revision"]:
        raise ValueError("品牌模板版本不一致")
    recipe = json.loads(template["content"]["notes"])
    refs = recipe["references"]
    if any(x["source"] != "project" for x in refs):
        raise ValueError("该模式只接受来自工程文件的品牌节奏")
    brand = tool("brand", libraryId=library, title=job["name"],
                 projectIds=[x["id"] for x in refs], targetTicks=ticks,
                 script="\n".join(lines), pronunciation=cfg.get("pronunciation", {}))
    if refs != brand["recipe"]["references"]:
        raise ValueError("品牌来源已变化，请先保存新模板")
    # Only reuse existing assets from the selected reference, never follow a
    # filename from a remote run or splice two different readouts of one line.
    materials = {m["id"]:m for m in ref["materials"]["audios"]}
    origin = dict(ref["origin"])
    origin.pop("sync", None)
    origin.update(brand=cfg["brand"],voiceProject=cfg["voiceProject"],scope="brand-script",
                  fromTicks=voice["sourceFromTicks"],endTicks=voice["sourceEndTicks"])
    origin["audioHashes"] = {}
    audios, audio_tracks = {}, {}
    for s in voice["audio"]:
        if s["kind"] not in ("narration","effect"):
            continue
        rid = s["resourceId"]
        if rid not in materials or materials[rid]["path"].replace("\\","/").split("/")[-1] != s["file"]:
            raise ValueError("声音与选定参考工程不一致")
        origin["audioHashes"][s["key"]] = s["sourceSha256"]
        audios[rid] = materials[rid]
        audio_tracks.setdefault(s["kind"],[]).append(dict(id=s["key"], material_id=rid, speed=s["speed"],
            volume=s["gain"], source_timerange=s["source"], target_timerange=timerange(s)))
    texts, subs = [], []
    for i,c in enumerate(voice["kept"]):
        key = "caption-"+str(i)
        words = c.get("words",[])
        proof = dict(text=[w["text"] for w in words])
        for k in ("start","end"):
            proof[k+"_time"] = [round((w[k+"Ticks"]-c["startTicks"])/120) for w in words]
        texts.append(dict(id=key,words=proof,content=json.dumps(dict(text=c["text"]),ensure_ascii=False)))
        subs.append(dict(id=c["key"],material_id=key,target_timerange=timerange(c)))
    visuals = []
    cursor = 0
    for i,b in enumerate(brand["slots"]):
        end = round((b["startTicks"]+b["durationTicks"])/4000)*4000
        if end <= cursor:
            raise ValueError("超过帧分辨率，请合并短句")
        visuals.append(dict(id=b["key"],material_id=b["key"],target_timerange=timerange(
            dict(startTicks=cursor,durationTicks=end-cursor))))
        cursor=end
    if cursor != ticks:
        raise ValueError("品牌时长不闭合")
    tracks=[dict(type="video",segments=visuals),dict(type="text",segments=subs)]
    tracks.extend(dict(type="audio",segments=t) for t in audio_tracks.values())
    dump(out/"speech-cut.json", voice)
    dump(out/"brand-cut.json", brand)
    return dict(tracks=tracks,materials=dict(texts=texts,audios=list(audios.values())),
                fps=30,origin=origin,canvas_config=ref["canvas_config"],duration=round(ticks*1e6/HZ))
