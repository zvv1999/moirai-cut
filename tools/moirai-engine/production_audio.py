"""Narration-only delivery gates. Time is measured from decoded audio, including tails."""
from cut_io import HZ

QUIET_DB = -45
MAX_GAP_MS = 1500


def intervals(sound):
    windows, step = sound['windows'], sound['stepMs']
    duration = sound['samples']/8
    start = None
    gaps = []
    for i, volume in enumerate(windows):
        if volume <= QUIET_DB:
            if start is None:
                start = i*step
        elif start is not None:
            gaps.append((start, i*step))
            start = None
    if start is not None:
        gaps.append((start, duration))
    return gaps


def inspect(sound):
    runs = intervals(sound)
    start, end = max(runs, key=lambda g:g[1]-g[0], default=(0,0))
    return dict(longestGapMs=round(end-start,2), gapStartMs=start, limitMs=MAX_GAP_MS,
                activity=round(sum(v>QUIET_DB for v in sound['windows'])/
                               max(1,len(sound['windows'])),4))


def validate(sound, cuts):
    summary = inspect(sound)
    if summary['longestGapMs'] > MAX_GAP_MS:
        raise ValueError(f"旁白连续静音 {summary['longestGapMs']} ms，起点 {summary['gapStartMs']} ms")
    windows, step = sound['windows'], sound['stepMs']
    active = []
    for i, cut in enumerate(cuts,1):
        first = round(cut['startTicks']*1000/HZ/step)
        last = round((cut['startTicks']+cut['durationTicks'])*1000/HZ/step)
        chunk = windows[first:last]
        count = sum(v>QUIET_DB for v in chunk)
        if not count or count < len(chunk)*.20:
            raise ValueError(f'第 {i} 镜缺少可听见的旁白')
        active.append(round(count/len(chunk),3))
    return dict(summary, shotActivity=active)
