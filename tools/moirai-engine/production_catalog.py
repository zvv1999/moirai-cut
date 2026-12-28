"""Production adapts to the library's evidence, query and release contracts."""
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

from production_library import pages
from production_review import api, products, read
from production_screen import validate
from scan_audio import dump
from script_cut import tool


def save_readings(lib, w, rows):
    groups=defaultdict(list)
    versions={}
    for a in rows:
        r=a['row']
        if r['semantic']:
            versions[r['id']]=r['semantic']['revision']
        else:
            groups[r['dictionaryId']].append(dict(shotId=r['shotId'],key=r['id'],
                baseRevision=r['baseRevision'],reading=a['reading']))
    reports=[]
    for dictionary,items in groups.items():
        for i in range(0,len(items),100):
            chunk=items[i:i+100]
            readings=[t['reading'] for t in chunk]
            request=dict(libraryId=lib,dictionaryId=dictionary,rows=chunk,
                analysis='\n'.join(t['id']+' '+t['subject'][:25]+' '+t['action'][:50] for t in readings),
                timeline='\n'.join(t['id']+' '+t['role']+' '+t['intent'][:70] for t in readings))
            try:
                result=tool('semantic_save',**request)
            except ValueError as err:
                # A concurrent intake can add a product. Only evidence independent of
                # dictionary tags can be retried, under the ORIGINAL revision pins.
                if 'revision_conflict' not in str(err) or any(t['tags'] for t in readings):
                    raise
                latest=tool('semantic_queue',libraryId=lib,limit=1)['dictionaryId']
                if latest==dictionary:raise
                request['dictionaryId']=latest
                result=tool('semantic_save',**request)
            report=tool('semantic_report',libraryId=lib,reportId=result['reportId'])
            for item,link in zip(chunk,report['links'],strict=True):
                v=link['snapshot']
                if (link['shotId']!=item['shotId'] or v['key']!=item['key']
                        or v['reading']!=item['reading'] or link['revision']!=v['revision']):
                    raise ValueError('素材库语义回读不一致')
                versions[item['key']]=v['revision']
            reports.append(result['reportId'])
    dump(w/'library-readings.json',dict(reports=reports,versions=versions,reused=sum(bool(a['row']['semantic']) for a in rows)))
    return versions


def persist(c,w,rows,existing=None):
    if c.get('authorizeLocalLibrary') is not True or read(w/'queue.json').get('workflow')!=1:
        raise ValueError('需要授权当前素材库并用配套版本扫描，历史批次保留只读')
    lib,sku=c['libraryId'],c['sku']
    spans=validate(w,rows,c['products'][sku])
    for a in rows:
        if not spans[a['loc']] or a['code'] not in (sku,'-'):
            a['eligible']=False
    versions=save_readings(lib,w,rows)
    pins=existing or products(c,w,rows,api(lib,'state'))
    if sku not in pins:
        raise ValueError('理解已入库，缺少符合条件的主体镜头，请补充同一商品的清晰实拍')
    if existing:dump(w/'products.json',pins)
    pin=pins[sku]
    manifest=read(w/'screen-manifest.json')
    proof=read(w/'screen-proof.json')['items']
    for a,item,mark in zip(rows,manifest,read(w/'quality.json'),strict=True):
        r=a['row']
        if a['code'] not in (sku,'-','?'):continue
        prior=(r['semantic'] or {}).get('screening')
        body=dict(semanticRevision=versions[r['id']],shotRevision=prior['shotRevision'] if prior else r['shotRevision'],
                  productId=pin['id'],productRevision=pin['revision'],code='A' if a['code']==sku else a['code'],
                  confidence=a['confidence'],mark=mark,cardSha256=r['cardSha256'],runs=proof[item['key']]['runs'])
        actual=prior or api(lib,'semantics/'+r['shotId']+'/'+r['id']+'/screening',body)
        if actual!=body:raise ValueError(a['loc']+' 素材库复核结论已变化')
        a['semanticRevision']=body['semanticRevision']
        a['screening']=body
    return pins


def catalog_rows(lib,rows,**filters):
    wanted={a['row']['shotId']:a for a in rows}
    for page in pages('catalog',lib,**filters):
        for item in page['items']:
            a=wanted.get(item['id'])
            if not a:continue
            r=a['row']
            v=item['semantic'] or {}
            if (item['sourceSha256']!=r['originalSha256'] or item['sourceId']!=r['sourceId']
                or v.get('key')!=r['id'] or v.get('revision')!=a['semanticRevision']
                or v.get('screening')!=a['screening'] or v.get('reading')!=a['reading']):
                raise ValueError(a['loc']+' 素材库观察、审核或区间已更新，请重新扫描')
            yield a,item


def confirm_inputs(lib,rows,pin):
    rows=list(rows)
    hits=set()
    for a,item in catalog_rows(lib,rows):
        review=a['screening']
        if (review['productId'],review['productRevision'])!=(pin['id'],pin['revision']):
            raise ValueError('商品已变更')
        hits.add(item['id'])
    if len(hits)!=len(rows):raise ValueError('未能核实选中的分镜')


def approved(lib,wanted,pin,items):
    found=set()
    for a,item in catalog_rows(lib,wanted.values(),publishedOnly=True):
        shot=items[a['loc']]
        if (not item['releaseId'] or item['releaseId']!=shot['publishedRelease']['id']
            or item['revision']!=shot['revision'] or item['labelsNeedReview']
            or {p['productId'] for p in shot['productMatches']}!=({pin['id']} if a['code']!='-' else set())):
            raise ValueError(a['loc']+' 素材库发布版本或商品绑定已改变')
        found.add(a['loc'])
    if found!=set(wanted):raise ValueError('选中的镜头尚未全部出现在素材库发布列表')


def rank(c,w,rows,slots,trace='catalog-matches.json'):
    """Use the same recommended tiers as the management UI. Never promote a weak hit."""
    eligible=[a for a in rows if a['eligible'] and a['code'] in (c['sku'],'-')]
    terms=list(dict.fromkeys(t.strip() for s in slots for t in s['cue']['any'] if t.strip()))
    def query(term):
        return [dict(shotId=item['id'],key=a['row']['id'],location=a['loc'],tier=item['tier'],
                     score=item['semanticScore'],reason=item['semanticReason'])
                for a,item in catalog_rows(c['libraryId'],eligible,meaning=term,tier='recommended')
                if item['tier'] in ('exact','related')]
    with ThreadPoolExecutor(max_workers=3) as pool:
        matches=dict(zip(terms,pool.map(query,terms),strict=True))
    dump(w/trace,matches)
    for slot in slots:
        scores={}
        for term in slot['cue']['any']:
            for entry in matches.get(term.strip(),[]):
                key=entry['shotId']
                score=(40 if entry['tier']=='exact' else 20)+min(20,entry['score']//8)
                scores[key]=max(scores.get(key,0),score)
        if not scores:raise ValueError('当前范围内无素材库推荐镜头，请核实关键词或补充素材 '+str(slot['cue']['any']))
        slot['catalogScores']=scores
