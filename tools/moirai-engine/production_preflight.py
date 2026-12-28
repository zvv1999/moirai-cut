"""Resolve reviewable takes before any creative work, without mutating the library."""
import re
from production_review import api, read
from scan_audio import dump, digest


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


def resolve(w, inputs, intake):
    """Only reviews from the selected library may prefill a new batch."""
    from production_intake import prepare
    q=read(w/'queue.json')
    state=api(inputs['libraryId'],'state')
    if state['libraryId']!=inputs['libraryId']:raise ValueError('素材库已切换')
    shots={s['id']:s for s in state['shots']}
    products={p['id']:p for p in state['products']}
    unsupported=read(w/'media-exclusions.json')
    blocked={}
    candidates=[]
    scopes=set()
    for row in q['pending']:
        k=row['id']
        shot=shots.get(row.get('shotId'))
        sem=row.get('semantic') or {}
        review=sem.get('screening')
        if row['file'] in unsupported:
            blocked[k]=unsupported[row['file']]
            continue
        if not row.get('shotId') or not shot or shot['sourceId']!=row['sourceId']:
            blocked[k]='未关联到当前分镜'
            continue
        row['shotRevision']=shot['revision']
        release=shot.get('publishedRelease')
        published=bool(shot['status']=='published' and shot['labelsConfirmed'] and release and not shot['labelsNeedReview'])
        if not published and not (shot['status']=='draft' and shot['revision']==1 and not shot['labelsConfirmed']
                and shot['inputMode'] in ('breakdown','ffmpeg','work')):
            blocked[k]='保留已编辑或处理中分镜'
            continue
        if published:
            row['releaseId']=release['id']
            pins=[m['productId'] for m in shot['productMatches']]
            if len(pins)>1 or (not pins and not review):
                blocked[k]='已发布分镜的商品归属不明确'
                continue
            if pins:
                scopes.update(pins)
                row['productId']=pins[0]
        if review:
            product=products.get(review['productId'])
            if (not product or product['revision']!=review['productRevision']
                or review['cardSha256']!=row['cardSha256'] or review['semanticRevision']!=sem['revision']
                or (not published and review['shotRevision']!=shot['revision'])
                or (published and (row.get('productId')!=(product['id'] if review['code']=='A' else None)
                        or shot['revision']!=review['shotRevision']+(0 if row['shotRevision']==review['shotRevision'] else 3)))):
                blocked[k]='分镜修订、商品或证据已变化，保留当前审核'
                continue
            scopes.add(product['id'])
        candidates.append(row)
    if len(scopes)>1:
        raise ValueError('素材包含多个已审核商品，请限定同一 SKU 的素材范围')
    subject=products.get(next(iter(scopes))) if scopes else None
    profile={k:subject[k] for k in ('alias','appearance')} if subject else None
    if profile:
        inputs['profile']=profile
    known=[r for r in candidates if (r.get('semantic') or {}).get('screening')]
    fresh=[r for r in candidates if not (r.get('semantic') or {}).get('screening')]
    rows=known+fresh
    audit=dict(excluded=blocked,unsupportedFiles=unsupported,priorCards=len(known),
               newCards=len(fresh),protected=len(blocked)-sum(r['file'] in unsupported for r in q['pending']))
    dump(w/'preflight.json',audit)
    if not rows:raise ValueError('没有可直接使用的分镜，请核实已有编辑或更换素材。详见 '+str(w/'preflight.json'))
    dump(w/'queue.json',dict(q,pending=rows))
    intake.update(prepare(w,rows,split=len(known)))
    pages=read(w/'pages.json')
    prior_pages=(len(known)+15)//16
    context={}
    by_key={r['id']:r for r in rows}
    for page in pages:
        for j,key in enumerate(page['cards'],1):
            r=by_key[key]
            sem=r.get('semantic')
            context[f"{page['page']:02}-{j:02}"]=dict(key=key,shotId=r['shotId'],
                sourceId=r['sourceId'],needsReading=not sem,reading=sem and sem['reading'])
    dump(w/'library-context.json',context)
    intake.update(context=str(w/'library-context.json'))
    fixed,marks={},[]
    for p in pages[:prior_pages]:
        answers=[]
        for uid in p['cards']:
            row=known[len(marks)]
            if row['id']!=uid:raise ValueError('证据顺序变化')
            review=row['semantic']['screening']
            answers.append([inputs.get('sku','A') if review['code']=='A' else review['code'],review['confidence'],None])
            marks.append(review['mark'])
        rel=f"answers/{p['page']:02}.json"
        dump(w/rel,answers)
        fixed[rel]=digest(w/rel)
    if known:
        inputs.update(frozenAnswers=fixed,frozenQuality=marks)
        if not fresh:dump(w/'quality.json',marks)
    intake.update(inputFiles=len(q['files']),reusedPages=prior_pages,pendingPages=[p['page'] for p in pages[prior_pages:]],
                  knownQuality=marks,excluded=len(blocked),reusedShots=len(known),
                  needsReading=[r['id'] for r in fresh if not r.get('semantic')])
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
