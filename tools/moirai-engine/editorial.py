"""Map a portable edit plan and newly bound audio to a native production.
No reference timeline, voice service, or particular Agent is required.
"""
import json
from pathlib import Path
from scan_audio import digest, dump, probe
from script_cut import tool, timerange

def build(config,job,out):
    cfg=job["editorial"]
    if config.get("references") or set(job).intersection({
        "reference","script","dialogue","scriptCut","scriptFromProject","base","rulePin",
        "edits","lockNumbers","musicGrants","locationAudio","supplement"
    }):
        raise ValueError("请将独立编排与参考复刻分开执行")
    target=cfg["target"]
    if config["sku"]!=target["sku"] or not cfg.get("receipts"):
        raise ValueError("请绑定目标商品和本批次的素材观察编号")
    plan=tool("knowledge",libraryId=config["libraryId"],action="apply",pin=cfg["pin"],payload={"target":target})
    dump(out/"editorial.json",plan)
    root=Path(cfg["audioRoot"]).resolve(strict=True)
    if not root.is_dir():raise ValueError("新声音需要独立的目录")
    voice=cfg.get("voices",[])
    effects=cfg.get("effects",[])
    caps=plan["captions"]
    if len(voice)!=len(caps) or not plan["audio"]["narration"]:
        raise ValueError("本有声试剪入口要求每行字幕绑定一条新录音，请检查旁白设置")
    origin=dict(scope="independent",editorial={k:cfg[k] for k in ("target","pin","receipts")},
                audioHashes={},proofs=[],clock=120000)
    def sound(item,slot,key,kind,text):
        name=item["file"]
        file=root/name
        if Path(name).name!=name or '\\' in name or file.is_symlink() or file.resolve(strict=True).parent!=root:
            raise ValueError("声音素材超出授权目录")
        if item.get("sku")!=config["sku"] or item.get("text")!=text or not item.get("authorization","").strip():
            raise ValueError("请确认声音的目标商品、台词与授权")
        sha=digest(file)
        if sha!=item["sha256"]:raise ValueError("录音内容已变化")
        ticks=round(float(probe(file)["format"]["duration"])*120000)
        if not 1200<=ticks<=slot["durationTicks"]+120:raise ValueError(key+" 录音越界，请重新安排时长")
        span=timerange(dict(startTicks=slot["startTicks"],durationTicks=min(ticks,slot["durationTicks"])))
        audio.append(dict(id=key,material_id=key,volume=1,speed=1,
            target_timerange=span,source_timerange=dict(start=0,duration=span["duration"])))
        tracks.append(dict(id=key,type=kind,path=name,name=text or "动作音效"))
        origin["audioHashes"][key]=sha
        origin["proofs"].append(dict(key=key,sha256=sha,authorization=item["authorization"],timing="bound-clip"))
        return span
    shots=[];subs=[];texts=[];audio=[];tracks=[]
    for i,s in enumerate(plan["shots"]):
        key=s["key"]
        shots.append(dict(id=key,material_id=key,target_timerange=timerange(s)))
    for i,(s,item) in enumerate(zip(caps,voice),1):
        key="line-"+str(i)
        span=sound(item,s,"voice-"+str(i),"voiceover",s["text"])
        # The clip is an aligned phrase. Never invent interior word boundaries.
        stamp=dict(text=[s["text"]],start_time=[0],end_time=[span["duration"]//1000])
        texts.append(dict(id=key,content=json.dumps(dict(text=s["text"]),ensure_ascii=False),words=stamp))
        subs.append(dict(id=key,material_id=key,target_timerange=timerange(s)))
    requested=[s for s in plan["shots"] if s["effect"]]
    if len(requested)!=len(effects):raise ValueError("请按规则效果位置绑定对应数量的新音效")
    for i,(s,item) in enumerate(zip(requested,effects),1):
        sound(item,s,"effect-"+str(i),"sound_effect","")
    return dict(tracks=[dict(type='video',segments=shots),dict(type='text',segments=subs),dict(type='audio',segments=audio)],
                materials=dict(texts=texts,audios=tracks),fps=30,origin=origin,
                canvas_config=dict(width=1080,height=1920),duration=round(plan["durationTicks"]/0.12))
