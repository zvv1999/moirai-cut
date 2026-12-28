"""Check the exported audio against independent speech clips on the same timeline."""
import array
import math
import os
import statistics
import subprocess
import sys
import tempfile
from pathlib import Path

from scan_audio import digest, ff, probe

RATE = 8000
LIMIT = RATE * 120 // 1000
PCM = ['-vn', '-ac', '1', '-ar', str(RATE), '-f', 's16le', '-']


def samples(raw):
    result = array.array('h', raw)
    if sys.byteorder != 'little':
        result.byteswap()
    return result


def correlate(signal, anchor, start):
    """Only accept distinctive, non-silent matches spanning the full search range."""
    length = len(anchor)
    if start < LIMIT or start + length + LIMIT > len(signal) or length < RATE // 5:
        return None
    energy = sum(x*x for x in anchor)
    if energy < length * 120**2:
        return None
    power = [0]
    for x in signal[start-LIMIT:start+length+LIMIT]:
        power.append(power[-1] + x*x)
    def score(delay):
        i = LIMIT + delay
        target = power[i+length] - power[i]
        if not target:
            return 0.0
        dot = sum(x*y for x, y in zip(anchor, signal[start+delay:start+delay+length]))
        return dot / math.sqrt(energy * target)

    # A loud syllable alone is ambiguous. Locate across the whole window and
    # rescore a shortlist at full rate, including an independent competitor.
    stride = max(1, length // 512)
    values = anchor[::stride]
    def locate(delay):
        i = start + delay
        norm = power[LIMIT+delay+length] - power[LIMIT+delay]
        return sum(x*y for x,y in zip(values,signal[i:i+length:stride])) / math.sqrt(max(1,norm))
    delays = sorted(range(-LIMIT, LIMIT+1), key=locate, reverse=True)
    ranked = [(score(d),d) for d in delays[:12]]
    peak,best = max(ranked)
    if peak < 0.88 or abs(best) == LIMIT:
        return None
    alternatives = [d for d in delays if abs(d-best) > RATE // 100]
    if any(score(d) > peak - 0.04 for d in alternatives[:8]):
        return None
    return best


def probe_offsets(candidates):
    """Sample both long cues independently when a timeline has only two."""
    if len(candidates) == 2:
        at, _, duration, _ = candidates[0]
        if at + duration > candidates[1][0] or min(c[2] for c in candidates) < 2400000:
            return []
        # Three disjoint 700 ms windows per cue, with a 150 ms margin.
        return [(i, offset) for i, (_, _, length, _) in enumerate(candidates)
                for offset in (150000, length // 2 - 350000, length - 850000)]
    if len(candidates) < 3:
        return []
    indices = sorted({round(i * (len(candidates)-1) / 4) for i in range(5)})
    offsets=[(i,150000) for i in indices]
    # In a short opening burst the last line may start before the midpoint.
    # Probe the middle as well, since the tail often contains a silent hold.
    last,_,length,_=candidates[-1]
    if len(indices)<5 and length>=1700000 and last-candidates[0][0] < .45*(last+length):
        middle=max(850000,length//2-350000)
        offsets.append((indices[-1],middle))
        if len(offsets)<5 and length-850000>=middle+700000:
            offsets.append((indices[-1],length-850000))
    return offsets


def anchors(bundle, doc):
    materials = {s['id']: s['path'] for s in doc['materials']['audios']}
    candidates = []
    for t in doc['tracks']:
        if t['type'] != 'audio':
            continue
        for seg in t['segments']:
            src, dst = seg.get('source_timerange'), seg['target_timerange']
            if (not src or not seg.get('volume', 1) or dst['duration'] < 580000
                    or abs(src['duration']-dst['duration']) > 5):
                continue
            name = 'media/' + Path(materials[seg['material_id']].replace('\\','/')).name
            if name.endswith('.wav') and name in bundle.namelist() and bundle.getinfo(name).file_size <= 64*1024*1024:
                candidates.append((dst['start'],src['start'],dst['duration'],name))
    candidates.sort()
    result = []
    for i, offset in probe_offsets(candidates):
        at,trim,duration,name = candidates[i]
        length = min(duration - 300000, 700000)
        pcm = subprocess.check_output(['ffmpeg','-v','error','-nostdin','-xerror','-f','wav','-i','pipe:0',
            '-ss',str((trim+offset)/1e6),'-t',str(length/1e6),*PCM], input=bundle.read(name))
        result.append((round((at+offset)*RATE/1e6), samples(pcm)))
    return result


def measure(video, probes):
    signal = samples(ff('-i', video, *PCM))
    return [(at, lag) for at, sound in probes
            if (lag := correlate(signal, sound, at)) is not None]


def consensus(matches, seconds, *, minimum=3):
    if len(matches) < minimum or max(i for i,_ in matches) - min(i for i,_ in matches) < RATE*seconds*.45:
        return None
    delays = [lag for _,lag in matches]
    if max(delays)-min(delays) > RATE*.003:
        raise ValueError('分轨之间存在不一致的声音偏移，已保留原版，请核查工程')
    return round(statistics.median(delays))


def align(video, folder, probes, seconds):
    """Keep the editor receipt immutable. Only remux a confirmed, fixed encoder delay."""
    audit = dict(status='inconclusive', editorSha256=digest(video))
    if not probes:
        return video,audit
    before = measure(video,probes)
    audit['matches'] = len(before)
    # Four distinct matches out of two groups of three require evidence from both.
    minimum = 4 if len(probes) == 6 else 3
    audit['probes'] = len(probes)
    lag = consensus(before, seconds, minimum=minimum)
    if lag is None:
        return video,audit
    audit['beforeMs'] = lag * 1000/RATE
    if abs(lag) <= RATE*.008:
        return video,dict(audit,status='aligned',afterMs=audit['beforeMs'])
    if lag < 0:
        raise ValueError('检测到声音提前，请核查工程分轨')
    folder.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        src = Path(tmp)/'aligned.mp4'
        ff('-i',video,'-itsoffset',str(-lag/RATE),'-i',video,'-map','0:v:0','-map','1:a:0',
           '-t',str(seconds),'-c','copy','-avoid_negative_ts','disabled','-movflags','+faststart',src)
        after = consensus(measure(src,probes), seconds, minimum=minimum)
        if after is None or abs(after) > RATE*.002:
            raise ValueError('重封装后声音未能对齐')
        if abs(float(probe(src)['format']['duration'])-seconds) > .05:
            raise ValueError('校正后总时长有变化')
        target = folder/('aligned-'+digest(src)+'.mp4')
        os.replace(src,target)
    return target,dict(audit,status='remuxed',afterMs=after*1000/RATE)
