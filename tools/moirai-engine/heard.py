"""Local audio-only event recognition. Never use footage names, captions or pictures."""
from pathlib import Path
import json
import math
import os
import subprocess
import sys
import tempfile


def classify(clip, stream, channel, offset, duration):
    if channel["peak"] < -58:
        return []
    root = Path(__file__).resolve().parent
    tool = root / "bin/moirai-sound-events"
    if not tool.is_file() and "MOIRAI_SOUND_EVENTS" in os.environ:
        tool = Path(os.environ["MOIRAI_SOUND_EVENTS"])
    if tool.is_file():
        cmd = [str(tool.resolve(strict=True))]
    elif sys.platform == "darwin" and (root/"sound_events.swift").is_file():
        cmd = ["swift", str(root/"sound_events.swift")]
    else:
        raise RuntimeError("缺少本机声音事件分析器，未生成听辨标签")
    with tempfile.TemporaryDirectory() as tmp:
        wav = str(Path(tmp) / "source.wav")
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist",
                        "file,pipe", "-i", str(clip), "-map", "0:a:" + str(stream), "-vn", "-ac", "1",
                        "-ar", "48000", "-af", "apad=whole_dur=1", wav], check=True, timeout=600)
        detected = json.loads(subprocess.check_output(cmd + [wav], timeout=600))
    # Rows are local to the decoded stream. Drop uncertain predictions and quiet windows.
    origin = round((channel["offset"] - offset) * 120000)
    end = min(round(duration * 120000), origin + channel["samples"] * 15)
    step = channel["stepMs"] * 120
    events = {}
    for row in detected:
        lo = max(origin + row["startTicks"], 0)
        hi = min(origin + row["endTicks"], end)
        score = row["confidence"]
        if (hi - lo < 24000 or score < .85 or
            max(channel["windows"][(lo-origin)//step:math.ceil((hi-origin)/step)],default=-180) < -58):
            continue
        kind = row["label"]
        group = events.setdefault(kind, [])
        if group and lo <= group[-1]["endTicks"]:
            group[-1]["endTicks"] = max(group[-1]["endTicks"], hi)
            group[-1]["confidence"] = min(group[-1]["confidence"], score)
        else:
            group.append(dict(startTicks=lo,endTicks=hi,confidence=score,label=kind))
    return [e for rows in events.values() for e in rows]
