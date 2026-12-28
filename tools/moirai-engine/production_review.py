"""Materialize image evidence through the same local library as the editor."""
import os, json, base64, time, urllib.request, urllib.error, re
from pathlib import Path
from cut_io import key_of,HZ
from scan_audio import dump,digest,ff,probe
from production_resilience import retry

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args):return None

def api(lib,route,body=None,method=None):
    if body is None and method in (None, 'GET'):
        return retry('read-'+route,lambda:_request(lib,route,None,method))
    return _request(lib,route,body,method)

def _request(lib,route,body,method):
    if not re.fullmatch(r'[a-zA-Z0-9_/-]+',route):raise ValueError('无效的本机接口')
    origin=os.environ.get('OPENCUT_BASE_URL','http://127.0.0.1:3048')
    if not re.fullmatch(r'http://(?:localhost|127[.]0[.]0[.]1):[0-9]{1,5}',origin):
        raise ValueError('需要本机 Moirai 地址')
    req=urllib.request.Request(origin+'/api/footage/'+route,
        data=json.dumps(body).encode() if body is not None else None,method=method,
        headers={'x-requested-with':'moirai-footage','x-footage-library':lib,'Content-Type':'application/json'})
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect()).open(req,timeout=90) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        if body is None and e.code in (502,503,504):raise
        raise ValueError(f'{route} {e.code} {e.read(450).decode(errors="replace")}') from e

def read(path):
    return json.loads(path.read_text(encoding="utf-8"))

def quality_marks(w,count):
    f=w/'quality.json'
    msg=f'请看图后写 quality.json，为 {count} 个镜头依次填一维数组，每项为 净、原字、录屏、片尾、存疑 之一'
    if not f.is_file() or f.is_symlink():
        raise ValueError(msg)
    items=read(f)
    if not isinstance(items,list) or len(items)!=count or any(
            x not in ('净','原字','录屏','片尾','存疑') for x in items):
        raise ValueError(msg)
    return items

def unsuitable(mark,action,evidence):
    if mark in ('录屏','片尾','存疑'):
        return mark
    # A high subject confidence cannot compensate for a non-content frame.
    if re.search(r'搜索(界面|页|框)|引流页|片尾卡|结束页|二维码|手机截图|平台界面|点赞栏|评论栏|录屏界面|无主体画面',action+' '+evidence):
        return '含界面或片尾的画面证据'
    return None


def near_copy(left,right):
    # Same timeline and matching views per card. Ignore flat frames and compare RGB,
    # not file names, to distinguish transcodes from different shots of one setup.
    return (len(left)==len(right) and bool(left) and
            all(len(a)==len(b)>0 and max(a)-min(a)>24 and
                sum(abs(i-j) for i,j in zip(a,b))<=2*len(a)
                for a,b in zip(left,right)))


def comparable_windows(left,right):
    # Container duration rounding can differ even when all the frames are identical.
    return len(left)==len(right) and all(
        abs(a['row'][key]-b['row'][key])<=HZ//30
        for a,b in zip(left,right,strict=True)
        for key in ('originalStartTicks','originalEndTicks'))


def remove_proxies(c,w,rows):
    sources={}
    for a in rows:
        sources.setdefault(a['row']['originalSha256'],[]).append(a)
    groups={}
    for cut in sources.values():
        groups.setdefault(len(cut),[]).append(cut)
    copies={}
    def file(cut):
        return cut[0]['row']['file']
    def quality(cut):
        stream=next(s for s in probe(Path(c['folder'])/file(cut))['streams'] if
                    s['codec_type']=='video' and not s.get('disposition',{}).get('attached_pic'))
        return (sum(a['eligible'] for a in cut),stream['width']*stream['height'])
    for group in groups.values():
        group=sorted(group,key=lambda cut:cut[-1]['row']['originalEndTicks'])
        group=[cut for i,cut in enumerate(group) if
               (i and comparable_windows(group[i-1],cut)) or
               (i+1<len(group) and comparable_windows(group[i+1],cut))]
        if len(group)<2:
            continue
        known=[]
        for cut in sorted(group,key=quality,reverse=True):
            # One small sample per recorded time.
            frames=[]
            for a in cut:
                card=w/'cards'/(a['row']['id']+'.jpg')
                width=24*len(a['row']['sampleTicks'])
                rgb=ff('-i',card,'-vf',f'scale={width}:32:flags=area,format=rgb24','-frames:v','1','-f','rawvideo','-')
                if len(rgb)!=width*32*3:
                    raise ValueError('画面比对取样失败')
                frames.extend(b''.join(rgb[j+x:j+x+72] for j in range(0,len(rgb),width*3))
                              for x in range(0,width*3,72))
            original=next((file(prev) for prev,pics in known
                           if comparable_windows(prev,cut) and near_copy(frames,pics)),None)
            if original is None:
                known.append((cut,frames))
                continue
            copies[file(cut)]=original
            for a in cut:
                a['eligible']=False
    dump(w/'duplicates.json',copies)
    return copies

def parse(c,w):
    q=read(w/'queue.json')
    if q['libraryId']!=c['libraryId']:raise ValueError('素材库已变化')
    if q.get('workflow')!=1:raise ValueError('旧版批次仅供回查。请使用当前素材库重新扫描')
    rows=q['pending']
    result=[]
    marks=quality_marks(w,len(rows)) if c.get('qualityRequired') else None
    skipped={}
    for i,page in enumerate(read(w/'pages.json'),1):
        group=rows[len(result):len(result)+len(page['cards'])]
        if (not group or page['page']!=i or page['fingerprint']!=key_of(group) or
            page['cards']!=[r['id'] for r in group] or digest(w/'review'/f'{i:02}.jpg')!=page['sha256']):
            raise ValueError('证据图页不匹配 '+str(i))
        answer=w/'answers'/f'{i:02}.json'
        if answer.is_symlink() or not answer.is_file():raise ValueError(f'缺少有效的第 {i} 页回执')
        values=read(answer)
        for j,(r,v) in enumerate(zip(group,values,strict=True),1):
            loc=f'{i:02}-{j:02}'
            if not isinstance(v,list) or len(v)!=3:
                raise ValueError(loc+' 需要 [商品代号,置信度,素材库观察或 null]')
            code,confidence,new=v
            if r.get('semantic'):
                if new is not None:raise ValueError(loc+' 请复用素材库已有理解')
                reading=r['semantic']['reading']
            elif isinstance(new,dict):
                reading=dict(new,id=loc,tags=new.get('tags',[]))
            else:raise ValueError(loc+' 缺少素材库观察')
            if not isinstance(reading,dict) or not {'frame','action','camera','text','evidence'}<=reading.keys():
                raise ValueError(loc+' 素材库观察字段不完整')
            frame,action,framing,visible,reason=(reading[k] for k in ('frame','action','camera','text','evidence'))
            if r.get('releaseId') and code!=(c['sku'] if r.get('productId') else '-'):
                raise ValueError(loc+' 已发布镜头的商品绑定不可改写')
            if (code not in [*c['products'],'-','?'] or type(confidence)!=int or not 0<=confidence<=100 or
                type(frame)!=int or not 1<=frame<=len(r['sampleTicks']) or not isinstance(visible,str) or
                not all(isinstance(s,str) and s.strip() and len(s)<=260 for s in [action,framing,reason]) or
                q['files'][r['file']]!=r['originalSha256'] or not re.fullmatch('[a-f0-9]{64}',r['id']) or
                digest(w/'cards'/(r['id']+'.jpg'))!=r['cardSha256']):
                raise ValueError(f'回执字段或证据异常 {i}-{j}')
            eligible=confidence>=max(95,c.get('threshold',95)) and code!='?' and loc not in c.get('exclude',[])
            if any(k in action+visible+reason for k in c.get('reviewTerms',[])):eligible=False
            if marks is not None:
                problem=unsuitable(marks[len(result)],action,reason)
                if problem:
                    eligible=False
                    skipped[loc]=problem
            rid=r['id']
            result.append(dict(loc=loc,row=r,reading=reading,receiptId=rid,atTicks=r['sampleTicks'][frame-1],code=code,
                confidence=confidence,frame=frame,action=action,framing=framing,text=visible,evidence=reason,eligible=eligible))
    if len(rows)!=len(result) or not rows:raise ValueError('缺少看图结果')
    if marks is not None:
        copies=remove_proxies(c,w,result)
        skipped.update({a['loc']:'重复版本' for a in result if a['row']['file'] in copies})
        dump(w/'content-exclusions.json',skipped)
    dump(w/'evidence.json',result)
    return result

def products(c,w,rows,state):
    lib=c['libraryId']
    pins={}
    for code,profile in c['products'].items():
        group=[a for a in rows if a['eligible'] and a['code']==code]
        if not group:continue
        alias=profile['alias']
        def find(items):return [i for i in items if i['alias']==alias]
        matches=find(state['products'])
        if not matches:
            top=sorted(group,key=lambda a:(-a['confidence'],-len(a['text'])))
            images=[dict(dataUrl="data:image/jpeg;base64,"+base64.b64encode((w/'cards'/(a['row']['id']+'.jpg')).read_bytes()).decode())for a in top[:2]]
            api(lib,'products',dict(alias=alias,appearance=profile['appearance'],images=images))
            matches=find(api(lib,'state')['products'])
        if len(matches)!=1 or matches[0].get('appearance')!=profile['appearance']:
            raise ValueError('请核对重名商品及其外观 '+alias)
        pins[code]={k:matches[0][k] for k in ('id','alias','revision')}
    dump(w/'products.json',pins)
    return pins

def binding(a,s,pins):
    item=a['row']
    code=a['code']
    review=dict(evidence=a['evidence'],products=[] if code=='-' else [pins[code]],
        agent=dict(receiptId=a['receiptId'],atTicks=a['atTicks'],cardSha256=item['cardSha256'],confidence=a['confidence'],neutral=code=='-'))
    desc=' · '.join(filter(None,[a['action'],a['framing'],a['text'],a['evidence']]))
    return dict(baseRevision=s['revision'],startTicks=max(s['startTicks'],item['originalStartTicks']),endTicks=min(s['endTicks'],item['originalEndTicks']),name=a['action'],description=desc,
        tags=list(dict.fromkeys([*s['tags'],a['framing']])),roles=s['roles'],unsupportedClaims=s['unsupportedClaims'],recipe=s['recipe'],skuReview=review)

def publish(c,w,rows,required):
    if c.get('authorizeLocalLibrary') is not True:raise ValueError('未授权本机素材审核')
    lib=c['libraryId']
    from production_catalog import approved, confirm_inputs
    from production_preflight import intact
    pins=read(w/'products.json')
    state=api(lib,'state')
    shots={s['id']:s for s in state['shots']}
    src={s['id']:s['sha256'] for s in state['sources']}
    audit=w/'bindings'
    audit.mkdir(exist_ok=True)
    selected={}
    blocked=[]
    wanted={a['loc']:a for a in rows if a['eligible'] and a['loc'] in required}
    confirm_inputs(lib,wanted.values(),pins[c['sku']])
    for loc,a in wanted.items():
        row=a['row']
        s=shots[row['shotId']]
        if (src[s['sourceId']]!=row['originalSha256'] or s['startTicks']!=row['originalStartTicks']
                or s['endTicks']!=row['originalEndTicks']):
            raise ValueError('原片或分镜边界已变化 '+loc)
        p=audit/(row['id']+'.json')
        prior=read(p) if p.exists() else {}
        if row.get('releaseId'):
            if (s['status']!='published' or s['revision']!=row['shotRevision']
                    or s['publishedRelease']['id']!=row['releaseId']):
                blocked.append(loc)
                continue
        elif s['revision']==row['shotRevision']==1 and s['status']=='draft' and not s['labelsConfirmed']:
            body=binding(a,s,pins)
            if c.get('cold') and c.get('vertical'):
                body['recipe']=dict(s['recipe'],cropMode='vertical')
            s=api(lib,'shots/'+s['id']+'/confirm',body)
            dump(p,dict(id=s['id'],revision=s['revision'],status=s['status']))
        elif not (prior.get('id')==s['id'] and prior.get('revision')==row['shotRevision']+1
                  and (intact(s,prior) or (s['status'] in ('rendering','publishing')
                       and s['labelsConfirmed'] and s['revision']<=row['shotRevision']+2))):
            blocked.append(loc)
            continue
        selected[loc]=s['id']
    dump(w/'review-needed.json',dict(lowOrAmbiguous=[a for a in rows if not a['eligible']],protected=blocked))
    if set(required)!=set(selected):raise ValueError('需要更换已编辑或不符合条件的素材 '+str(set(required)-set(selected)))
    deadline=time.monotonic()+1800
    while True:
        current={s['id']:s for s in api(lib,'state')['shots']}
        waiting=[i for i in selected.values() if current[i]['status']!='published']
        if not waiting:break
        failures=[(i,current[i]['status'],current[i]['error'])for i in waiting if current[i]['status'] not in ('rendering','publishing')]
        if failures or time.monotonic()>deadline:raise ValueError('素材加工未完成 '+str(failures[:3]))
        print('等待本机渲染',len(waiting),flush=True)
        time.sleep(4)
    items={loc:current[i] for loc,i in selected.items()}
    approved(lib,wanted,pins[c['sku']],items)
    dump(w/'published.json',items)
    return pins,items
