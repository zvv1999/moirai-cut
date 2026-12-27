"""Resolve reviewable takes before any creative work, without mutating the library."""
import re
from cut_io import key_of
from production_review import api, binding, read
from scan_audio import dump, digest


def identity(row):
    return key_of(['work-intake-v1', row['id'], row['cardSha256']])


def intact(s, receipt):
    if not s or receipt.get('id') != s['id']:
        return False
    rev = receipt.get('revision')
    if type(rev) is not int:
        return False
    if s['status'] == 'draft':
        return receipt.get('status') == 'draft' and not s['labelsConfirmed'] and s['revision'] == rev
    # Confirm -> rendering -> publication increments exactly two revisions.
    return (s['status'] == 'published' and s['labelsConfirmed'] and
            receipt.get('status') == 'rendering' and s['revision'] == rev + 2 and
            bool(s.get('publishedRelease')))


def eligible_media(stream):
    return stream.get('color_transfer') not in ('smpte2084', 'arib-std-b67')


def own_cards(p, inputs, wanted, shots, products):
    """Only trust the exact old observation, SKU pin and unedited binding together."""
    def get(rel):
        f = p/rel
        if f.resolve() != f:
            raise ValueError('无效的历史记录路径')
        return read(f)
    if not (p/'published.json').is_file() or (p/'published.json').is_symlink():
        return None
    old = get('inputs.json')
    if any(old.get(k) != inputs[k] for k in ('folder','libraryId','vertical')):
        return None
    valid = False
    for mode in ('reference','variation','script'):
        folder = 'results/'+mode+'/'
        if not (p/folder/'verified.json').is_file():
            continue
        check, delivery = get(folder+'verified.json'),get(folder+'delivered.json')
        if (check.get('sourceUnchanged') is True and check.get('mode') == mode
                and check.get('id') == delivery['id'] and delivery['status'] == 'delivered'
                and delivery['input']['scope'] == p.name):
            valid = True
            break
    if not valid:
        return None
    if any(digest(p/file) != old[key] for file,key in [('queue.json','queueHash'),('pages.json','pagesHash')]):
        return None
    q = get('queue.json')
    ledger = get('visual-ledger.json')
    if q['libraryId'] != inputs['libraryId'] or ledger['libraryId'] != q['libraryId']:
        return None
    pins = get('products.json')
    if list(pins) != ['A'] or list(ledger['products']) != ['A']:
        return None
    pin = pins['A']
    profile = ledger['products']['A']
    current = products.get(pin['id'])
    if not current or any(current.get(k) != v for info in (pin,profile) for k,v in info.items()):
        return None
    if digest(p/'quality.json') != ledger.get('qualitySha256'):
        return None
    marks = get('quality.json')
    rows = get('evidence.json')
    if len(rows) != len(q['pending']) or len(rows) != len(marks):
        return None
    result = {}
    pos = 0
    for i,(page, proof) in enumerate(zip(get('pages.json'), ledger['pages'], strict=True),1):
        idx = page['page']
        if idx!=i or digest(p/'review'/f'{idx:02}.jpg') != page['sha256']:
            return None
        path = f'answers/{idx:02}.json'
        if proof != dict(page,answerSha256=digest(p/path)):
            return None
        answers = get(path)
        for j,(uid,answer) in enumerate(zip(page['cards'],answers,strict=True),1):
            item, row, mark = rows[pos], q['pending'][pos], marks[pos]
            pos += 1
            rid = identity(row)
            if wanted.get(rid) != row or row['id'] != uid or not item['eligible']:
                continue
            if item['loc'] != f'{idx:02}-{j:02}' or item['row'] != row or item['receiptId'] != rid:
                continue
            if answer != [item[k] for k in ('code','confidence','frame','action','framing','text','evidence')]:
                continue
            if mark not in ('净','原字') or item['atTicks'] != row['sampleTicks'][item['frame']-1]:
                continue
            s = shots[rid]
            path = 'bindings/'+rid+'.json'
            if not (p/path).is_file():
                continue
            receipt = get(path)
            if not intact(s,receipt):
                continue
            body = binding(item,s,pins)
            if receipt['signature'] != key_of([item,body['skuReview'],s['id']]):
                continue
            result[rid] = (item,answer,mark,receipt,body['skuReview'])
    return (profile,result) if pos==len(rows) else None


def resolve(w, inputs, intake):
    from production_intake import prepare
    q = read(w/'queue.json')
    state = api(inputs['libraryId'],'state')
    if state['libraryId'] != inputs['libraryId']:
        raise ValueError('已切换素材库')
    shots = {s['analysisRunId']:s for s in state['shots'] if s.get('analysisRunId')}
    products = {s['id']:s for s in state['products']}
    sources = {s['id']:s['sha256'] for s in state['sources']}
    unavailable = read(w/'media-exclusions.json')
    blocked, fresh, wanted = {}, [], {}
    for row in q['pending']:
        rid = identity(row)
        s = shots.get(rid)
        if row['file'] in unavailable:
            blocked[rid] = unavailable[row['file']]
        elif s and sources.get(s['sourceId']) != row['originalSha256']:
            raise ValueError('原片摘要变化，请重新确认')
        elif not s or (s['revision']==1 and s['status']=='draft' and not s['labelsConfirmed']):
            fresh.append(row)
        else:
            wanted[rid] = row
    groups = {}
    if wanted:
        for p in sorted((d for d in w.parent.glob('batch-*') if d.is_dir() and not d.is_symlink()),key=lambda x:x.stat().st_mtime,reverse=True):
            if p == w:
                continue
            try:
                prior = own_cards(p, inputs, wanted, shots, products)
            except (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError):
                continue
            if prior and prior[1]:
                profile, items = prior
                group = groups.setdefault(key_of(profile),(profile,{}))[1]
                for rid,value in items.items():
                    group.setdefault(rid,value)
    # Never choose among competing product identities on the user's behalf.
    profile, saved = next(iter(groups.values())) if len(groups) == 1 else (None,{})
    for rid in wanted.keys() - saved.keys():
        blocked[rid] = '已有编辑、跨商品或缺少可验证的回执'
    known = [row for rid,row in wanted.items() if rid in saved]
    rows = known + fresh
    audit = dict(excluded=blocked,unsupportedFiles=unavailable,priorCards=len(known),
                 newCards=len(fresh),protected=len(wanted)-len(known))
    audit['decisions'] = [dict(file=r['file'],fromTicks=r['originalStartTicks'],toTicks=r['originalEndTicks'],
        receiptId=identity(r),reason=blocked.get(identity(r),'已核验' if identity(r) in saved else '待看图')) for r in q['pending']]
    dump(w/'preflight.json',audit)
    if not rows:
        raise ValueError('没有可直接使用的分镜，原片需先转换 HDR 或核实已有编辑。详见 '+str(w/'preflight.json'))
    dump(w/'queue.json',dict(q,pending=rows))
    intake.update(prepare(w,rows,split=len(known)))
    pages = read(w/'pages.json')
    prior_pages = (len(known)+15)//16
    marks = []
    fixed = {}
    for i,page in enumerate(pages[:prior_pages],1):
        answers = []
        for j,uid in enumerate(page['cards'],1):
            row = known[len(marks)]
            if uid != row['id']:
                raise ValueError('取样顺序变化')
            rid = identity(row)
            a,ans,mark,receipt,review = saved[rid]
            # Page positions are presentation data. All other evidence is immutable.
            loc = f'{i:02}-{j:02}'
            signature = key_of([dict(a,loc=loc),review,receipt['id']])
            dump(w/'bindings'/(rid+'.json'),dict(receipt,signature=signature))
            answers.append(ans)
            marks.append(mark)
        rel = f'answers/{i:02}.json'
        dump(w/rel,answers)
        fixed[rel] = digest(w/rel)
    if known:
        inputs.update(profile=profile, frozenAnswers=fixed, frozenQuality=marks)
        if not fresh:
            dump(w/'quality.json',marks)
    intake.update(inputFiles=len(q['files']),reusedPages=prior_pages,pendingPages=[p['page'] for p in pages[prior_pages:]],
                  knownQuality=marks,excluded=len(blocked))
    dump(w/'intake-report.json',intake)
    return profile


def check_fixed(w,inputs):
    marks = inputs.get('frozenQuality',[])
    if not marks:
        return
    quality=w/'quality.json'
    if not quality.is_file() or quality.is_symlink() or read(quality)[:len(marks)] != marks:
        raise ValueError('历史画面质量回执不能修改')
    for rel,expected in inputs['frozenAnswers'].items():
        if not re.fullmatch(r'answers/[0-9]{2,}\.json',rel):
            raise ValueError('回执页路径无效')
        path = w/rel
        if path.resolve() != path or digest(path) != expected:
            raise ValueError('历史看图结论不可修改')
