"""Reuse a measured, explicitly chosen source interval independently of the video layer."""
import json
import math
from pathlib import Path

HZ = 120000

def place(config, job, rows, native):
    specs = job.get("locationAudio", [])
    if not specs:
        return []
    if not isinstance(specs,list) or len(specs)>32:
        raise ValueError("原声轨数量超限")
    raw = json.loads(Path(config["memory"]).read_text())["items"]
    accepted = {r["source"]["receiptId"]:r for r in raw}
    total = max(c["startTicks"]+c["durationTicks"] for c in native["sections"])
    result=[]
    for i, spec in enumerate(specs):
        if set(spec)-{"receipt","shot","offsetTicks","gain","durationTicks","loop","duck","fadeMs","kind","stream","fromTicks","takeTicks"}:
            raise ValueError("未知原声参数")
        rec=accepted.get(spec["receipt"])
        if not rec or rec["file"].split("/")[0] not in config["folders"]:
            raise ValueError("原声不属于本批 SKU")
        source=rec["source"]
        row=rows[source["originalSha256"]]
        if row["file"]!=rec["file"]:
            raise ValueError("原声位置与素材索引不符")
        kind=spec["kind"]
        if kind not in ("effect","ambience","sync"):
            raise ValueError("仅允许已指定的本批同期声、现场声或动作音效")
        streams=row["audio"]
        pick=spec.get("stream",0)
        if type(pick) is not int or not 0<=pick<len(streams):
            raise ValueError("所选声道不存在")
        channel=streams[pick]
        start=spec.get("fromTicks",source["originalStartTicks"])
        take=spec.get("takeTicks",source["originalEndTicks"]-start)
        shot=spec["shot"]
        if type(shot) is not int or not 1<=shot<=len(native["sections"]):
            raise ValueError("原声未关联有效镜头")
        relative=spec.get("offsetTicks",0)
        section=native["sections"][shot-1]
        if type(relative) is not int or (kind=="effect" and not -10*HZ<=relative<section["durationTicks"]):
            raise ValueError("动作音效须对齐镜头内的动作，预入最多十秒")
        at=section["startTicks"]+relative
        duration=spec.get("durationTicks",take)
        gain=spec.get("gain",1)
        fade=spec.get("fadeMs",20)
        if any(type(x) is not int for x in (start,take,duration,relative,fade)) or not (
            source["originalStartTicks"]<=start<start+take<=source["originalEndTicks"]
            and 0<=at<at+duration<=total and 0<gain<=8 and 1<=fade<=min(duration/240,2000)):
            raise ValueError("原声区间、长度、淡化或音量越界")
        if any(type(spec.get(k,False)) is not bool for k in ("loop","duck")):
            raise ValueError("循环和避让必须用布尔值")
        if duration>take and not spec.get("loop"):
            raise ValueError("实际原声过短，请缩短或明确允许循环")
        if any(s["locked"] and s["startTicks"]<at+duration and s["startTicks"]+s["durationTicks"]>at for s in native["origins"]):
            raise ValueError("不能在锁镜区域新增声音")
        if any(c["startTicks"]<at+duration and c["startTicks"]+c["durationTicks"]>at and c["kind"]==kind for c in native["audio"]+result):
            raise ValueError("同层原声重叠")
        a=start-round((channel["offset"]-row["offset"])*HZ)
        step=channel["stepMs"]*120
        if a<0 or max(channel["windows"][a//step:math.ceil((a+take)/step)],default=-180)<-58:
            raise ValueError("指定原声为空或静音")
        duck=[]
        if spec.get("duck"):
            for s in sorted(native["audio"],key=lambda x:x["startTicks"]):
                if s["kind"]!="narration":continue
                l=max(at,s["startTicks"])-at
                r=min(at+duration,s["startTicks"]+s["durationTicks"])-at
                if r<=l:continue
                if duck and duck[-1][1]>=l/HZ:duck[-1][1]=max(duck[-1][1],r/HZ)
                else:duck.append([l/HZ,r/HZ])
        result.append(dict(kind=kind,file=row["file"],name="原声 "+str(shot),gain=gain,fadeMs=fade,
            startTicks=at,durationTicks=duration,key="take-"+str(i),shot=shot,offsetTicks=relative,
            anchorKey=section.get("key"),locationReceipt=spec["receipt"],originalSha256=source["originalSha256"],stream=pick,
            loop=spec.get("loop",False),duck=duck,
            source={"start":round(a*1e6/HZ),"duration":round(take*1e6/HZ)}))
    return result


def restore_music(source, job, native, target):
    """Allow-list individual segments by ID and the digest of the enclosed media."""
    grants = job.get('musicGrants') or []
    if not grants:
        return
    if not source or not isinstance(grants, list) or len(grants) > 32:
        raise ValueError("授权音乐需要原始参考工程，最多 32 段")
    from reference_io import read_project, asset
    from scan_audio import digest

    project = read_project(Path(source))
    songs = []
    used = {s["key"] for s in native["audio"]}
    total = max(c["startTicks"] + c["durationTicks"] for c in native["sections"])
    for grant in grants:
        if not isinstance(grant, dict) or set(grant) != {"key", "sha256", "authorization"}:
            raise ValueError("授权音乐需要片段编号、媒体摘要及授权说明")
        key, sha, auth = (grant[k] for k in ("key", "sha256", "authorization"))
        if (not all(isinstance(v, str) and 0 < len(v.strip()) <= 512 for v in (key, sha, auth))
                or key in used or len(sha) != 64):
            raise ValueError("音乐授权字段无效或片段重复")
        matches = [(i,t,s) for i,t in enumerate(project["tracks"]) if t["type"] == "audio"
                   for s in t["segments"] if s.get("id") == key]
        if len(matches) != 1:
            raise ValueError("工程未找到唯一的授权音轨 " + key)
        i, track, seg = matches[0]
        media = [a for a in project["materials"]["audios"] if a.get("id") == seg["material_id"]]
        if (len(media) != 1 or track.get("is_muted") or track.get("attribute", 0) & 3
                or seg.get("visible") is False or seg.get("reverse") or seg.get("common_keyframes")):
            raise ValueError("音乐来源不唯一或含静音、倒放、关键帧，不能自动还原")
        name = media[0].get("path", "").replace(chr(92), "/").split("/")[-1]
        if not name or digest(asset(Path(source), name, Path(target))) != sha:
            raise ValueError("授权音乐须随包提供且摘要一致 " + key)
        span, take = seg["target_timerange"], seg["source_timerange"]
        start = round(span.get("start", 0) * .12)
        end = round((span.get("start", 0) + span["duration"]) * .12)
        gain, speed = seg.get("volume", 1), seg.get("speed", 1)
        if not (0 <= start < end <= total and 0 < gain <= 16 and .5 <= speed <= 2
                and 0 <= take.get("start", 0) and take["duration"] > 0
                and abs(take["duration"] - span["duration"] * speed) <= 1000):
            raise ValueError("授权音乐长度、速度、音量与当前时间线不符")
        if any(c["kind"] == "music" and c["startTicks"] < end and
               c["startTicks"] + c["durationTicks"] > start for c in native["audio"] + songs):
            raise ValueError("授权音乐与现有音乐重叠")
        used.add(key)
        songs.append(dict(key=key, kind="music", gain=gain, speed=speed,
                          source=take, startTicks=start, durationTicks=end-start, track=i,
                          file=name, name=media[0].get("name") or name, authorization=auth,
                          resourceId=seg["material_id"], sourceSha256=sha))
    if "issues" in native:
        recovered = {(s["track"], s["startTicks"]) for s in songs}
        native["issues"] = [v for v in native["issues"] if not (
            (v.get("track"), v.get("at")) in recovered and v.get("cause") == "未指定复用的音乐或未知音源")]
    native["audio"].extend(songs)
    native["reference"]["origin"].setdefault("audioHashes", {}).update(
        {s["key"]: s["sourceSha256"] for s in songs})
