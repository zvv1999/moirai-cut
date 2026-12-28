"""Presentation of library evidence. Source intervals only come from the library."""
from cut_io import key_of
from scan_audio import dump,digest,ff
from production_library import collect as inspect_library


def collect(config, work):
    from production_preflight import resolve
    from production_screen import prepare as prepare_screen
    if (work/'queue.json').exists():
        raise ValueError('请使用新批次，历史证据保留在素材库')
    result=inspect_library(config,work)
    if not config.get('deferReview'):
        resolve(work,config,result)
        result['screen']=prepare_screen(work,config)
        dump(work/'library-plan.json',config)
    return result


def prepare(work,rows,split=0,*,cut_review=False):
    review=work/'review'
    review.mkdir(exist_ok=True)
    pages=[]
    # Historical and unreviewed cards never share a page.
    groups=[chunk[i:i+16] for chunk in (rows[:split],rows[split:]) for i in range(0,len(chunk),16)]
    for page in groups:
        i=len(pages)+1
        path=review/f'{i:02d}.jpg'
        inputs=[]
        for row in page:
            p=work/'cards'/(row['id']+'.jpg')
            if p.is_symlink() or digest(p)!=row['cardSha256']:raise ValueError('证据图变化')
            inputs+=['-i',p]
        layout='scale=880:380:force_original_aspect_ratio=decrease,pad=884:384:(ow-iw)/2:(oh-ih)/2:black'
        width,height=(884,384)
        if cut_review:
            # Approved edit windows show three frames and their hashes pin the review.
            layout='scale=564:280,pad=570:288:3:4:black'
            width,height=570,288
        graph=[f'[{j}:v]{layout}[t{j}]' for j in range(len(page))]
        if len(page)==1:graph.append('[t0]null[o]')
        else:graph.append(''.join(f'[t{j}]' for j in range(len(page)))+'xstack=inputs='+str(len(page))+':layout='+'|'.join(f'{j%2*width}_{j//2*height}'for j in range(len(page)))+':fill=black[o]')
        ff(*inputs,'-filter_complex',';'.join(graph),'-map','[o]','-frames:v','1','-q:v','2',path)
        pages.append(dict(page=i,sha256=digest(path),cards=[v['id'] for v in page],fingerprint=key_of(page)))
    dump(work/'pages.json',pages)
    return dict(files=len({x['originalSha256'] for x in rows}),cards=len(rows),pages=len(pages))


def library_only(command, path):
    """Library maintenance shares production's exact queue, cards, parser and commit."""
    import re
    import tempfile
    from pathlib import Path
    from production_catalog import save_readings
    from production_resilience import exclusive
    from production_review import parse, read
    from production_version import COLD
    from script_cut import tool
    root=(Path.home()/'Movies'/'Moirai').resolve()
    arg=Path(path).expanduser().resolve(strict=True)
    lib=tool('library',limit=1)['libraryId']
    if command=='library':
        if not arg.is_dir() or arg==root or arg in root.parents:
            raise ValueError('请选择单独的原片文件夹')
        root.mkdir(mode=0o700,parents=True,exist_ok=True)
        w=Path(tempfile.mkdtemp(prefix='library-',dir=root))
        info=collect(dict(libraryId=lib,folder=str(arg),deferReview=True),w)
        q=read(w/'queue.json')
        pending=[r for r in q['pending'] if not r['semantic']]
        dump(w/'queue.json',dict(q,pending=pending))
        report=dict(info,directory=str(w),libraryId=lib,coldRevision=COLD,queueHash=digest(w/'queue.json'),
                    folder=str(arg),pending=len(pending))
        prepare(w,pending)
        report['pages']=[dict(file=str(w/'review'/f"{p['page']:02}.jpg"),count=len(p['cards'])) for p in read(w/'pages.json')]
        report['pagesHash']=digest(w/'pages.json')
        dump(w/'library-intake.json',report)
        return report
    w=arg
    if w.parent!=root or not re.fullmatch('library-[a-z0-9_-]{8}',w.name):
        raise ValueError('请使用 production library 返回的目录')
    with exclusive(w):
        info=read(w/'library-intake.json')
        if (info['libraryId']!=lib or info['coldRevision']!=COLD or info['queueHash']!=digest(w/'queue.json')
                or info['pagesHash']!=digest(w/'pages.json')):
            raise ValueError('素材库、版本或证据已变化')
        if not info['pending']:return dict(libraryId=lib,saved=0,reused=info['semanticHits'])
        rows=parse(dict(libraryId=lib,products={'A':{}},sku='A'),w)
        versions=save_readings(lib,w,rows)
        return dict(libraryId=lib,verified=len(versions),reused=info['semanticHits'],
                    reports=read(w/'library-readings.json')['reports'])
