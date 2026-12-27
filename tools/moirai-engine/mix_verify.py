"""Verify delivered AAC against the exact timed project stems, keeping originals immutable."""
import array
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from scan_audio import digest, probe

RATE = 12000
HZ = 120000
# WebAudio DynamicsCompressorNode pre-delay in the Moirai preview and offline mix.
LOOKAHEAD = round(RATE * .006)


def pcm(args, seconds):
    data = subprocess.check_output([
        "ffmpeg", "-v", "error", "-nostdin", *args, "-vn", "-t", str(seconds),
        "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"
    ], timeout=120)
    result = array.array("f", data)
    if sys.byteorder != 'little':
        result.byteswap()
    return result


def mix_reference(body):
    # The current Agent renderer publishes already timed, gained, faded and ducked
    # WAV stems. Do not apply the original gains twice.
    audio = body["plan"]["native"]["audio"]
    intro = min(c["startTicks"] for c in audio)
    end = max(c["startTicks"] + c["durationTicks"] for c in audio)
    seconds = min(24, (end-intro)/HZ)
    signal = array.array("f", [0.]) * round(RATE*seconds)
    files = {f["sha256"]: f["path"] for f in body["files"]}
    for c in audio:
        start = round((c["startTicks"] - intro)*RATE/HZ)
        if start >= len(signal):
            continue
        path = files[c["sha256"]]
        if digest(path) != c["sha256"]:
            raise ValueError("声音源片段已变动，不能进行混音核验")
        samples = pcm(["-i", str(path)], min(seconds, c["durationTicks"]/HZ))
        for i in range(min(len(samples), len(signal)-start)):
            signal[i+start] += samples[i]
    return intro/HZ, signal


def offset(reference, movie, start):
    samples = pcm(["-ss", str(start), "-i", str(movie), "-map", "0:a:0"],
                  len(reference)/RATE + .25)
    limit = min(len(reference), len(samples)) - RATE//8
    if limit < RATE//10:
        return None
    # A few hundred samples spread across the timeline are sufficient for a
    # constant delay. Verify on a second, disjoint grid to reject coincidence.
    step = max(1, limit//450)
    def match(shift, grid):
        x = sum(reference[i]*samples[i+shift] for i in grid)
        a = sum(reference[i]**2 for i in grid)
        b = sum(samples[i+shift]**2 for i in grid)
        return x / math.sqrt(max(1e-15,a*b))
    grid = range(0, limit, step)
    best, shift = max((match(i,grid),i) for i in range(RATE//8))
    score = min(best, match(shift,range(step//2,limit,step)))
    return {"offsetSamples":shift,"correlation":round(score,6),"rate":RATE}


def align_delivery(info, body, out):
    """Only publish the new remux when the AAC offset was measured and corrected."""
    movie = Path(info["mp4"]).resolve(strict=True)
    if not body["plan"]["native"]["audio"]:
        return info
    start, reference = mix_reference(body)
    before = offset(reference, movie, start)
    if not before or before["correlation"] < .8:
        return dict(info, mixVerification={"before":before,"review":"未核准固定偏移，保留原输出，请听审"})
    delta = before["offsetSamples"] - LOOKAHEAD
    if delta <= round(.008*RATE):
        return dict(info, mixVerification={"before":before,"corrected":False})
    folder = Path(out)
    folder.mkdir(parents=True,exist_ok=True)
    original = probe(movie)
    video = next(s for s in original["streams"] if s["codec_type"]=="video")
    if sum(s["codec_type"]=="audio" for s in original["streams"])!=1:
        raise ValueError("自动补偿只支持单一成片混音")
    with tempfile.TemporaryDirectory(dir=folder) as temp:
        candidate=Path(temp)/"aligned.mp4"
        subprocess.run(["ffmpeg","-v","error","-nostdin","-i",str(movie),"-itsoffset",
                        str(-delta/RATE),"-i",str(movie),"-map","0:v:0","-map","1:a:0",
                        "-c","copy","-avoid_negative_ts","disabled","-use_editlist","1",
                        "-movflags","+faststart",str(candidate)],check=True,timeout=180)
        after = offset(reference, candidate, start)
        current=next(s for s in probe(candidate)["streams"] if s["codec_type"]=="video")
        if (not after or after["correlation"] < .8 or abs(after["offsetSamples"]-LOOKAHEAD)>RATE*.002
                or current.get("nb_frames")!=video.get("nb_frames")
                or abs(float(current["duration"])-float(video["duration"]))>.001):
            raise ValueError("AAC 时间校准未通过，原成片不变，待听审")
        target=folder/("aligned-"+digest(candidate)[:20]+".mp4")
        if target.exists():
            if digest(target)!=digest(candidate):
                raise ValueError("已存在不同版本的时间校准文件")
        else:
            os.replace(candidate,target)
    return dict(info, originalMp4=str(movie), mp4=str(target),
                mixVerification={"before":before,"after":after,"corrected":True,
                                 "lookaheadSamples":LOOKAHEAD,"method":"AAC edit list; no re-encoding"})
