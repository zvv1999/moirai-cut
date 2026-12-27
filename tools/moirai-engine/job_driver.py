"""Continue from saved Moirai job receipts, never infer approval from input media."""
import base64, hashlib, json, os, re
from pathlib import Path
from cut_io import key_of,call
from scan_audio import dump,digest
from script_cut import tool

class Pending(Exception):
    def __init__(self,stage,**data):
        self.stage,self.details=stage,data
        super().__init__(stage)

class Shortage(Exception):
    def __init__(self,index,shot,ticks,request):
        self.details=dict(index=index,shot=shot,ticks=ticks,request=request)
        super().__init__('待补镜')

def approvals(cfg):
    path=cfg.get('approvalFile')
    if not path:return {}
    p=Path(path)
    if not p.is_absolute() or p.is_symlink():raise ValueError("授权文件路径无效")
    if not p.exists():return {}
    value=json.loads(p.read_text())
    if value.get('libraryId')!=cfg['libraryId'] or value.get('sku')!=cfg['sku']:raise ValueError("授权文件的库或商品不一致")
    return value.get('nodes',{})

def advance(cfg,job,node,work,context):
    proof=approvals(cfg).get(job+'/'+node,{})
    args={key:proof[key] for key in ('review','approval') if key in proof}
    result=tool("advance",libraryId=cfg['libraryId'],id=job,node=node,
                allowNetwork=cfg.get("allowGeneration") is True and proof.get('allowNetwork') is True,**args)
    path=work/'operations'/(key_of([job,node])+'.json')
    dump(path,dict(job=job,node=node,context=context,result=result,review=proof.get('review')))
    if result['stage'] not in ('voice-ready','published','refilled'):
        raise Pending(result['stage'],job=job,node=node,record=str(path),request=result.get('check',{}).get('fingerprint'))
    return result

def ensure_graph(cfg,job,plan):
    lib=cfg['libraryId']
    existing=next((g for g in tool("job",libraryId=lib,action='list')['jobs'] if g['id']==job),None)
    if not existing:
        return tool('job',libraryId=lib,id=job,action='save',baseRevision=0,plan=plan)
    current=tool('job',libraryId=lib,id=job,action='read')
    expected=tool('job',libraryId=lib,id=job,action='preflight',plan=plan)
    # Renewed, evidenced quotes do not change media identity. The provider
    # still checks price, expiry and fingerprint at the submission gate.
    for actual,wanted in zip(current['plan']['nodes'],expected['plan']['nodes']):
        price=actual.get('generator',{}).get('quote')
        if price and price.get('evidence'):wanted['generator']['quote']=price
    if current['plan']!=expected['plan']:raise ValueError('同名任务输入变动，请重新授权')
    return current

def materialize(folder,name,payload,sha):
    if not re.fullmatch('[a-f0-9]{64}',sha):raise ValueError('候选摘要格式错误')
    folder.mkdir(parents=True,exist_ok=True)
    if folder.is_symlink():raise ValueError('拒绝链接缓存')
    target=folder/name
    if target.is_symlink():raise ValueError('拒绝链接媒体')
    if target.exists():
        if digest(target)!=sha:raise ValueError('已确认候选被更改')
        return
    raw=base64.b64decode(payload,validate=True)
    if hashlib.sha256(raw).hexdigest()!=sha:raise ValueError('候选摘要不符')
    tmp=folder/(name+'.'+str(os.getpid()))
    with tmp.open('xb') as file:file.write(raw)
    tmp.replace(target)

def voices(cfg,d,missing,out):
    profiles=d.get('voiceProfiles',{})
    if not profiles:raise Pending('needs-voice',record=str(out/'voice-needed.json'))
    folder=out/'voices'
    bindings=[]
    for line in missing:
        p=profiles.get(line['role'])
        if not p:raise Pending('needs-voice',role=line['role'],line=line['key'])
        if 'pin' in p:
            pinned=tool("voice_profile",action="read",libraryId=cfg['libraryId'],id=p['pin']['id'],baseRevision=p['pin']['revision'])
            if pinned['role']!=line['role']:raise ValueError('音色与台词角色不符')
            if p.get('quote'):pinned['generator']['quote']=p['quote']
            p=pinned
        if p['sku']!=cfg['sku']:raise ValueError('音色适用商品不符')
        generator=dict(p['generator'])
        ports=dict(generator['ports'])
        if bool(ports.get('voiceId'))==bool(ports.get('voiceReference')):raise ValueError('需指定一种已获授权的音色或参考样本')
        ports['text']=[line['spoken']]
        generator['ports']=ports
        if not generator.get('grant'):raise ValueError('配音必须绑定有效音色授权')
        node='line'
        identity=key_of([cfg['libraryId'],p['scope'],p['sku'],line['role'],line['voiceStyle'],generator])
        job='voice-'+identity[:40]
        plan=dict(projectId=job,scope=p['scope'],nodes=[dict(kind='audio',id=node,generator=generator)])
        ensure_graph(cfg,job,plan)
        result=advance(cfg,job,node,out,dict(role=line['role'],text=line['spoken'],key=line['key'],grant=generator['grant']))
        if result['stage']!='voice-ready':raise ValueError('音色候选类型不符')
        current=result['check']
        media=call('selectedVoice',dict(id=job,node=node,candidate=result['candidate']['id'],
                    fingerprint=current['fingerprint']),cfg['libraryId'])
        sha=media['sha256']
        filename=sha+'.wav'
        materialize(folder,filename,media['wav'],sha)
        bindings.append(dict(key=line['key'],role=line['role'],voiceStyle=line['voiceStyle'],
             sku=cfg['sku'],text=line['spoken'],path=filename,authorization=media['authorization'],
             sha256=sha,language=p.get('language') or 'zh',job=job,candidate=result['candidate']['id']))
    return bindings

def refill(cfg,work,state,item):
    idx=item['index'];shot=item['shot'];ticks=item['ticks']
    target=state['jobs'][idx]
    policy=target['supplement']
    spec=policy['slots'].get(str(shot))
    if (not spec or spec.get('illustrationOnly') is not True or spec.get('claim')
        or shot in target.get('lockNumbers',[]) or ticks>30*120000 or ticks<=0
        or any(s in spec.get('prompt','') for s in ('实拍','证明'))):
        raise Pending("needs-capture",job=idx+1,shot=shot)
    if str(shot) in target.get('_supplements',{}):
        raise Pending("needs-different-candidate",job=idx+1,shot=shot)
    secs=(ticks+119999)//120000
    generator=dict(module="seedance",model="seedance-2.5" if secs>15 else "seedance-2",
       provider=policy['provider'],grant=policy['grant'],quote=spec.get('quote',policy.get('quote')),
       ports=dict(duration=[max(4,secs)],resolution=['720p'],aspectRatio=['9:16'],generateAudio=[False],webSearch=[False]),
       skuReferences=bool(policy.get('attachProduct')),kit="seedance-kits/broll-v1.svs",
       bindings=dict(story=cfg['sku']+'，'+spec['prompt']))
    if not generator.get('quote'):generator.pop('quote',None)
    node='shot-'+str(shot)
    identity=key_of([cfg['libraryId'],item,policy,cfg['sku']])
    job='gap-'+identity[:40]
    plan=dict(projectId=item['request'],scope=policy['scope'],nodes=[dict(kind='video',id=node,durationTicks=ticks,generator=generator)])
    for key in ['productId','productRevision']:
        if key in policy:plan[key]=policy[key]
    ensure_graph(cfg,job,plan)
    value=advance(cfg,job,node,work,item)
    if value['stage']!='published':raise ValueError('补镜未完成审核')
    media=value['candidate']['media']
    sha=media['sha256']
    if not re.fullmatch('[a-f0-9]{64}',sha):raise ValueError('补镜摘要错误')
    data=call('selectedClip',dict(sourceId=media['sourceId'],sha256=sha,releaseId=value['releaseId']),cfg['libraryId'])
    materialize(work/'supplements'/'generated',sha+'.mp4',data['clip'],sha)
    target.setdefault('_supplements',{})[str(shot)]=sha
    state.setdefault('added',{})[sha]=dict(job=job,node=node,releaseId=value['releaseId'],candidate=value['candidate']['id'])
    state['refreshInput']=True
    del state['shortage']

def existing_production(cfg,work):
    """Preserve the project id, lock map, and native revision of a released-media task."""
    lib=cfg['libraryId']
    spec=cfg['production']
    task=spec['taskId']
    current=tool('productions',libraryId=lib,taskId=task)['run']
    if current['status']=='gaps':
        product=current['input'].get('productId')
        if not product or product!=spec.get('productId'):raise ValueError('必须绑定制作任务的原商品')
        identifier='fill-'+key_of([lib,task,spec])[:40]
        found=next((v for v in tool('job',libraryId=lib,action='list')['jobs'] if v['id']==identifier),None)
        if found:
            graph=tool('job',libraryId=lib,action='read',id=identifier)
        else:
            result=tool('job_gaps',libraryId=lib,id=identifier,taskId=task,save=True,**spec['generator'])
            if result['manual']:dump(work/'manual-capture.json',result['manual'])
            graph=result.get('graph')
        if graph:
            if graph['plan']['productionId']!=task or graph['plan']['projectId']!=current['projectId']:raise ValueError('禁止跨工程回填')
            for node in graph['plan']['nodes']:
                if node['id'] not in graph['filled']:
                    advance(cfg,identifier,node['id'],work,dict(task=task,slot=node['slot']))
        current=tool('productions',libraryId=lib,taskId=task)['run']
    if current['status']=='gaps':raise Pending('needs-capture',gaps=current['gaps'])
    if current['status']!='ready':raise Pending('check-production',status=current['status'])
    return dict(projectId=current['projectId'],task=task,revision=current['revision'])
