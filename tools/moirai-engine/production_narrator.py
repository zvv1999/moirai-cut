"""Offline stock narration for jobs that have no usable recorded speech."""
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from cut_io import HZ, key_of
from production_layers import speech, timed
from production_audio import inspect
from production_resilience import retry
from scan_audio import dump, digest, probe, meters


def read_narration(work):
    from production_review import read
    return read(work/'layers'/'reference'/'narration.json')


def local_voice():
    if sys.platform != 'darwin' or not shutil.which('say'):
        raise ValueError('当前没有离线普通话合成器，请提供本机可用的配音方式')
    voices = subprocess.check_output(['say', '-v', '?'], text=True)
    names = [s.split('zh_CN')[0].strip() for s in voices.splitlines() if 'zh_CN' in s]
    if not names:
        raise ValueError('本机没有已安装的普通话发音人')
    return 'Tingting' if 'Tingting' in names else names[0]


def stock_track(work, mode, slots, locks=(), base=None):
    """Speech only. No voice grant, reference samples, network or shell interpolation."""
    voice = local_voice()
    out = work / 'layers' / mode
    out.mkdir(parents=True, exist_ok=True)
    records, result = [], []
    for i, slot in enumerate(slots, 1):
        if i in locks:
            old=read_narration(work)[i-1]
            if any(old[k]!=slot[k] for k in ('startTicks','durationTicks')) or old['text']!=slot['caption']:
                raise ValueError('锁定配音与原镜头不一致')
            records.append(old)
            result.append(base[i-1])
            continue
        text = slot['caption'].strip()
        if not re.search(r'[\w\u3400-\u9fff]', text) or len(text)>100 or any(
                x in text for x in ('[[', ']]', '\x00', '\n', '\r')):
            raise ValueError(f'{mode} 第 {i} 句内容不合法')
        a, d = slot['startTicks'], slot['durationTicks']
        seconds = d/HZ
        if seconds < .36:
            raise ValueError(f'{mode} 第 {i} 句没有足够发音时间')
        rate = 155 if seconds>=4 and len(text)/seconds<3.1 else 182
        attempted = set()
        accepted = False
        for _ in range(4):
            if rate in attempted:
                break
            attempted.add(rate)
            original = out / (key_of(['stock-v2',text,voice,d,rate])+'.aiff')
            if not original.is_file():
                def synthesize():
                    with tempfile.TemporaryDirectory(dir=out) as temp:
                        src = Path(temp) / 'text.txt'
                        src.write_text(text,encoding='utf-8')
                        wav = Path(temp) / 'read.aiff'
                        subprocess.run(['say','-v',voice,'-r',str(rate),'-o',str(wav),'-f',str(src)],
                                       check=True,timeout=40)
                        if not wav.is_file() or not wav.stat().st_size:
                            raise ValueError('本机未生成配音')
                        wav.replace(original)
                retry('narration-'+mode, synthesize, work)
            length = float(probe(original)['format']['duration'])
            floor = .76 if rate==100 else .91
            speed = max(floor, length / (seconds-.07))
            if speed > 1.38:
                if rate < 230:
                    rate = min(230, round(rate*speed/1.12))
                    continue
                raise ValueError(f'{mode} 第 {i} 句配音过长，请缩至 {max(1,int(len(text)*1.18/speed))} 字左右并重试')
            path = speech(original,out,0,seconds,speed,1.02,length)
            measured = meters(path)
            quality = inspect(measured)
            if measured['rms'] < -40:
                raise ValueError(f'{mode} 第 {i} 句音量过小')
            # Leave headroom for cross-cut silence, codec delay and frame rounding.
            if quality['longestGapMs'] <= 1100 and quality['activity'] >= .24:
                accepted = True
                break
            active_end = max((j+1)*measured['stepMs'] for j,db in
                             enumerate(measured['windows']) if db > -45)
            target = max(1,seconds*1000-360)
            rate = max(100,min(rate-24,round(rate*active_end/target)))
        if not accepted:
            raise ValueError(f'{mode} 第 {i} 句配音有长停顿，请补充对顾客有用的理由或邀请、精简标点并重试')
        result.append(timed('narration',path,a,d))
        records.append(dict(engine='local-stock',voice=voice,text=text,sourceSeconds=length,
                            rate=rate,measured=quality,
                            startTicks=a,durationTicks=d,speed=speed,sha256=digest(path)))
    dump(out/'narration.json',records)
    return result
