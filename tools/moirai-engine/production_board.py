"""Work from visual evidence only. Never use old scripts or voices as inputs."""
import re
from pathlib import Path

from cut_io import HZ, key_of
from production_review import read
from scan_audio import dump


def min_chars(seconds):
    # Leave short beats free while avoiding a long blank tail in narration-only films.
    return min(55,int(2.35*seconds+.5)) if seconds>=4 else max(1,int(seconds*2.25)) if seconds>=1.5 else 1


def window(readout,duration):
    """Predict the native planner's source window, before publication snaps to a frame."""
    row=readout['row']
    lo,hi=row['originalStartTicks'],row['originalEndTicks']
    if 'playTicks' in readout:
        src=readout['selectedEnd']-readout['selectedStart']
        if readout['playTicks']!=duration or not .65*duration<=src<=duration:
            raise ValueError('原片用时与实剪速度不符')
        duration=src
    if not 0<duration<=hi-lo:
        raise ValueError('复核区间超出实拍')
    if 'selectedStart' in readout:
        start=readout['selectedStart']
        a,b=readout['safeRange']
        if not lo<=a<=start<start+duration<=b<=hi or readout['selectedEnd']!=start+duration:
            raise ValueError('所选窗口越过已审区间')
        return start,start+duration
    start=max(lo,min(hi-duration,readout['atTicks']-duration//2))
    return start,start+duration


def verify_cut(readout,published,cut):
    start,_=window(readout,cut['durationTicks'])
    if 'playTicks' in readout and cut.get('sourceDuration',cut['durationTicks'])!=readout['selectedEnd']-start:
        raise ValueError('实际变速与实剪复核不符')
    if abs(published['startTicks']+cut['trimStart']-start)>HZ//30:
        raise ValueError('实际入点偏离已复核区间超过一帧，请重新检查素材时间')


def selected_frames(w,source,slots,picks,board):
    from production_intake import prepare
    from work_batch import tiles
    from tempfile import TemporaryDirectory
    # The library card can span several actions. Only review the portion used by this cut.
    groups={}
    with TemporaryDirectory(dir=w) as temp:
        root=Path(temp)
        cards=root/'cards'
        cards.mkdir()
        for mode,rows in board.items():
            for row,slot,item in zip(rows,slots[mode],picks[mode],strict=True):
                origin=item['row']
                a,b=window(item,slot['durationTicks'])
                ref=(origin['originalSha256'],a,b)
                if ref not in groups:
                    path=source/origin['file']
                    if path.resolve(strict=True)!=path or source not in path.parents:
                        raise ValueError('复核源路径变化')
                    groups[ref]=tiles(path,dict(file=origin['file'],originalSha256=ref[0],
                                           originalStartTicks=a,originalEndTicks=b),cards)
                row['cut']=groups[ref]['id']
        sequence=list(groups.values())
        prepare(root,sequence,cut_review=True)
        sequence_ids={v['id']:i for i,v in enumerate(sequence,1)}
        for rows in board.values():
            for row in rows:row['cut']=sequence_ids[row['cut']]
        dest=w/'cut-review'
        if dest.is_symlink():raise ValueError('实剪复核目录无效')
        dest.mkdir(exist_ok=True)
        pages=[]
        for page in read(root/'pages.json'):
            name=page['sha256']+'.jpg'
            (root/'review'/f"{page['page']:02}.jpg").replace(dest/name)
            pages.append(dict(file=str(dest/name),cuts=[sequence_ids[i]for i in page['cards']]))
        dump(dest/'windows.json',sequence)
        return pages


def storyboard(w, slots, picks, locks, source=None):
    board = {}
    for mode,items in slots.items():
        rows = []
        for i,(slot,readout) in enumerate(zip(items,picks[mode],strict=True),1):
            rows.append(dict(number=i,location=readout['loc'],action=readout['action'],
                             evidence=readout['evidence'],caption=slot['caption'],
                             minChars=min_chars(slot['durationTicks']/HZ),
                             maxChars=max(1,int(3.45*slot['durationTicks']/HZ)),
                             locked=mode=='variation' and i in locks))
            if 'selectedStart' in readout:
                rows[-1].update(playbackRate=round((readout['selectedEnd']-readout['selectedStart'])/slot['durationTicks'],5),visualRole=readout['visualRole'],visualDetail=readout['visualDetail'],
                                startSec=round(readout['selectedStart']/HZ,3),
                                endSec=round(readout['selectedEnd']/HZ,3))
        board[mode] = rows
    body = dict(modes=board,revision=key_of([slots,[[r['receiptId']for r in items]for items in picks.values()]]))
    if any('visualRole' in r for rs in board.values() for r in rs):
        body['phraseCaptions']=True
    if source is not None:
        body['cutPages']=selected_frames(w,source,slots,picks,board)
        body['revision']=key_of([body['revision'],board,body['cutPages']])
    dump(w/'storyboard.json',body)
    return body


def conform(board, slots, reviews):
    """Lock the location to the final selection. New narration can only change unlocked shots."""
    commercial=board.get('phraseCaptions',False)
    if reviews.get('revision')!=board['revision']:
        raise ValueError('选镜已变，须先按最新 storyboard.json 复核')
    if 'cutPages' in board:
        count=sum(len(page['cuts']) for page in board['cutPages'])
        checks=reviews.get('cutChecks')
        if (not isinstance(checks,list) or len(checks)!=count or any(
                not isinstance(c,list) or len(c)!=3 or
                any(not isinstance(x,str) or not x.strip() or len(x)>80 for x in c) for c in checks)):
            raise ValueError(f'请按 cutPages 顺序提交 {count} 组实剪左中右三帧的可见内容 cutChecks')
    for mode,items in board['modes'].items():
        todo = [row for row in items if not row['locked']]
        lines = reviews.get(mode)
        if not isinstance(lines,list) or len(lines)!=len(todo):
            raise ValueError(f'{mode} 应复核 {len(todo)} 条非锁定画面')
        for seen,decision in zip(todo,lines,strict=True):
            if not isinstance(decision,list) or len(decision)!=3:
                raise ValueError('每条复核须为镜头位置、可见依据词、最终字幕三项')
            loc,term,caption = decision
            i = seen['number']
            allowed=seen['action']+seen['evidence']+seen.get('visualDetail','')
            if loc!=seen['location'] or not isinstance(term,str) or not term.strip() or (not commercial and term not in allowed):
                raise ValueError(f'{mode} 第 {i} 镜位置或依据与实拍不符')
            if 'cutPages' in board:
                observed=checks[seen['cut']-1]
                if commercial:
                    if any(re.search('角标|叠字|字幕|字卡|贴纸|水印|二维码|浮层|录屏',frame) for frame in observed):
                        raise ValueError(f"{mode} 第 {i} 镜有叠字风险，使用 avoid.json 排除后重新 storyboard")
                    if len(term)<2 or term not in allowed:
                        raise ValueError(f"{mode} 第 {i} 镜须提供时序记录和实剪图都出现的具体依据词")
                if not any(term in frame for frame in observed):
                    raise ValueError(f"{mode} 第 {i} 镜的依据词须在实剪第 {seen['cut']} 组所见内容中出现")
            if not isinstance(caption,str) or not caption.strip() or len(caption)>seen['maxChars'] or re.search(r'[\[\]\r\n\x00]',caption):
                raise ValueError(f"{mode} 第 {i} 镜须为 1 至 {seen['maxChars']} 字")
            if not commercial and 'cutPages' in board and slots[mode][i-1]['durationTicks']<=2*HZ:
                if term not in caption or not any(caption in frame for frame in observed):
                    raise ValueError(f"{mode} 第 {i} 镜为短镜，请从实剪三帧中摘取带依据词的连续静态短语，勿推测运动趋势")
            if len(caption.strip())<seen.get('minChars',1):
                raise ValueError(f"{mode} 第 {i} 镜长镜配音太短，请按画面写 {seen['minChars']} 至 {seen['maxChars']} 字。新脚本须同步更改创意并重新 storyboard")
            if mode=='script' and caption!=seen['caption']:
                raise ValueError('新脚本需与独立规则目标保持一致，如需修改请先调整创意再复核')
            if commercial and mode=='variation' and caption==slots['reference'][i-1]['caption']:
                raise ValueError('替换镜头需使用新的口播')
            if not commercial and mode=='variation' and term not in caption:
                raise ValueError(f'裂变第 {i} 镜新旁白须提到该镜头的可见依据词')
            slots[mode][i-1]['caption']=caption
    for i,row in enumerate(board['modes']['variation']):
        if row['locked']:
            slots['variation'][i]['caption']=slots['reference'][i]['caption']
