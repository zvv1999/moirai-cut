"""Agent drives this resumable entry point. A waiting state never implies approval."""
import copy, json, sys, contextlib
from pathlib import Path
from cut_io import compose, key_of
from reference_io import inventory
from scan_audio import scan, dump, digest
from work_dispatch import dispatch
from job_driver import Pending,Shortage,refill,existing_production,advance
from work_batch import intake, package, tiles

def read(path):
    if path.is_symlink():raise ValueError("拒绝链接回执")
    return json.loads(path.read_text())

def signal(work,stage,**more):
    result=dict(stage=stage,**more)
    dump(work/'status.json',result)
    print(json.dumps(result,ensure_ascii=False))
    return result

def check_receipt(path,item):
    v=read(path)
    if v.get('id')!=item['id'] or v.get('cardSha256')!=item['cardSha256']:
        raise ValueError("复核版本不符")
    fields=('skuCorrect','clear','unobstructed','different')
    if any(type(v.get(f)) is not bool for f in fields) or not isinstance(v.get('evidence'),str) or not v['evidence'].strip():
        raise ValueError("复核需提供四项判断和画面依据")
    reasons=[why for f,why in zip(fields,('wrong-product','blur','occluded','duplicate')) if not v[f]]
    if type(v.get('contentMatch',True)) is not bool:raise ValueError("画面要求判断无效")
    if not v.get("contentMatch",True):reasons.append("wrong-action")
    if reasons:
        t=v.get('atTicks')
        if type(t) is not int or not 0<=t<item['durationTicks']:raise ValueError("问题时间不在镜头内")
    return reasons

def inspect(work,cfg,n,folder):
    path=work/f'{n+1:02d}'/'prepared.json'
    body=read(path)
    plan=body['plan'];native=plan['native'];clips=native['origins']
    files=body['files']
    if not clips or not native['audio']:raise ValueError("缺少原片或声音证据")
    issues=[];items=[];pending=[]
    for i,s in enumerate(clips):
        clip=files[i];length=s['durationTicks']
        if digest(Path(clip['path']))!=s['clipSha256']:raise ValueError("镜头内容变动")
        a=s['startTicks'];b=a+length
        layers=[dict(kind=l['kind'],fromTicks=max(0,l['startTicks']-a),
                  toTicks=min(length,l['startTicks']+l['durationTicks']-a),sha256=l['sha256'],peakDb=l['peakDb'])
                for l in native['audio'] if l['startTicks']<b and l['startTicks']+l['durationTicks']>a]
        if not layers and length>=60000 and not cfg['jobs'][n].get('allowQuietShots'):
            raise ValueError(f"第 {i+1} 镜没有覆盖的声音轨，请检查原声或声明静默镜头")
        evidence=dict(sku=cfg['sku'],library=cfg['libraryId'],shot=i+1,job=n+1,source=s['sha256'],
            originalStart=s['fromTicks'],durationTicks=length,startTicks=a,receipt=s['receipt'],
            entry=s.get('cardSha256'),reading=key_of(s.get('reading')),audio=layers,
            target=key_of([native['sections'][i],native['decisions'].get('briefPin')]),
            previous=clips[i-1]['clipSha256'] if i else None,clipSha256=clip['sha256'])
        card=tiles(Path(clip['path']),dict(originalStartTicks=0,originalEndTicks=length,
            originalSha256=clip['sha256'],file=Path(clip['path']).name),folder)
        previous=items[-1]['picture'] if i else None
        uid=key_of(['check-v2',evidence,card['cardSha256']])
        item=dict(**evidence,id=uid,cardSha256=card['cardSha256'],sampleTicks=card['sampleTicks'],
            picture=str(folder/(card['id']+'.jpg')),previousPicture=previous,locked=bool(s.get('locked') or s.get('sync')),
            answer=str(folder/(uid+'.json')))
        items.append(item)
        answer=Path(item['answer'])
        if not answer.exists():pending.append(item);continue
        reasons=check_receipt(answer,item)
        item['answerSha256']=digest(answer)
        if reasons:issues.append(dict(shot=i+1,reasons=reasons,atTicks=read(answer)['atTicks'],locked=item['locked']))
    return dict(task=plan['run']['id'],items=items,issues=issues,pending=pending,prepared=digest(path))

def repair(job,review):
    if any(x['locked']for x in review['issues']):raise ValueError("问题涉及锁镜或同期声，不自动覆盖")
    exclude=set(job.get('exclusions',[]));avoid={}
    keys=[]
    for issue in review['issues']:
        k=issue['shot'];keys.append(k)
        item=review['items'][k-1]
        exclude.add(item['source'])
        if 'duplicate' in issue['reasons']:
            nearby=review['items'][max(0,k-2):k+1]
            avoid[str(k)]=sorted({v['label'] for v in nearby if v.get('label')})
    if 'editorial' in job:
        return dict(job,exclusions=sorted(exclude))
    return dict(job,repairTask=review['task'],replace=keys,exclusions=sorted(exclude),avoidLabels=avoid)

def align_variations(jobs):
    """A rejected take from the base must not reappear in an unlocked variation."""
    for index, job in enumerate(jobs):
        if 'base' not in job:
            continue
        denied = set(job.get('exclusions', []))
        denied.update(jobs[job['base']].get('exclusions', []))
        if denied:
            jobs[index] = dict(job, exclusions=sorted(denied))

def register(config,work):
    from script_cut import tool
    key="work-"+key_of(str(work.resolve()))
    lib=config['libraryId']
    task=tool("tasks",libraryId=lib,action="open",kind="work",id=key,
        name=config.get("name") or config.get("sku") or "制作任务",sku=config.get("sku",""),inputHash=key_of(config))
    if task["status"] in ("paused","cancelled"):
        raise ValueError("工单已暂停或取消，不能继续调度 "+key)
    return task

def checkpoint(config,task,result):
    from script_cut import tool
    stage=result['stage']
    fields={k:result[k] for k in ('pending','round','inFlight') if type(result.get(k)) is int}
    if result.get("batches"):fields["inFlight"]=fields.get("inFlight",0)+len(result["batches"])
    if isinstance(result.get("job"),str) and result.get("node"):
        fields.update(job=result["job"],node=result["node"])
    if result.get('tasks'):fields["runs"]=result["tasks"]
    return tool("tasks",libraryId=config["libraryId"],kind="work",action="checkpoint",
                id=task["id"],inputHash=key_of(config),baseRevision=task["revision"],stage=stage,**fields)

def next_intake_batch(config, work, task):
    """Dispatch already sampled pictures. Re-hash originals before saving any readings."""
    if task.get("status") != "waiting" or task.get("stage") != "work-intake":
        return None
    status = read(work / "status.json")
    if status.get("workTask") != task["id"] or status.get("stage") != "work-intake":
        return None
    manifest = work / "queue.json"
    queue = read(manifest)
    if queue.get("libraryId") != config["libraryId"]:
        raise ValueError("素材库已切换，请检查工单")
    checksum = key_of(queue)
    if status.get("queueHash", checksum) != checksum:
        raise ValueError("待看图清单发生变化，需重新核验")
    cards = work / "cards"
    if cards.is_symlink() or not cards.is_dir():
        raise ValueError("取样目录已变更")
    waiting = []
    for row in queue["pending"]:
        sha = row["originalSha256"]
        uid = key_of(["take-v1", sha, row["sampleTicks"], row["file"]])
        if uid != row["id"] or queue["files"].get(row["file"]) != sha:
            raise ValueError("待看图清单和原片不匹配")
        if not (cards / (uid + ".json")).exists():
            waiting.append(row)
    if not waiting:
        return None
    batch = dispatch(work, config, "work-intake", waiting)
    return signal(work, "work-intake", pending=len(waiting), queue=str(manifest),
                  queueHash=checksum, **batch)

def next_review_batch(config, work, task):
    """Reuse only verified local review cards until this review round is complete."""
    if task.get("status") != "waiting" or task.get("stage") != "work-review":
        return None
    state = read(work / "status.json")
    if state.get("workTask") != task["id"] or state.get("stage") != "work-review":
        return None
    manifest = work / "review-queue.json"
    reviews = read(manifest)
    if not state.get("queueHash"):
        return None
    if state["queueHash"] != key_of(reviews):
        raise ValueError("复核队列已变化，需重新核验")
    waiting = checked_review(work, reviews)
    if not waiting:
        return None
    batch = dispatch(work, config, "work-review", waiting)
    return signal(work, "work-review", pending=len(waiting), round=state["round"],
                  queue=str(manifest), queueHash=state["queueHash"], **batch)

def checked_review(work, reviews):
    base = work / "review-cards"
    if base.is_symlink() or not base.is_dir():
        raise ValueError("复核目录已变更")
    waiting = []
    for i, review in enumerate(reviews, 1):
        if review["prepared"] != digest(work / f"{i:02d}" / "prepared.json"):
            raise ValueError("复核期间选镜改变，需重新核验")
        previous = None
        for item in review["items"]:
            path = Path(item["picture"])
            uid = item["id"]
            if (len(uid) != 64 or any(c not in "0123456789abcdef" for c in uid)
                or item.get("previousPicture") != previous or path.parent != base
                or path.is_symlink() or digest(path) != item["cardSha256"]):
                raise ValueError("复核依据已变更")
            previous = str(path)
            if not (base / (uid + ".json")).exists():
                waiting.append(item)
    return waiting

def run(config,work):
    import fcntl
    with (work/'.auto.lock').open('a') as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise ValueError("该工单正在处理")
        task=register(config,work)
        if task["status"]=="completed":
            result=read(work/'status.json')
            if result.get("stage")!="verified" or task["runs"]!=result.get("tasks"):
                raise ValueError("已完成工单的交付记录不一致")
            print(json.dumps(result,ensure_ascii=False))
            return result
        previous=task
        task=checkpoint(config,task,dict(stage="running"))
        try:
            # Publish progress only after Rust accepts the same task revision.
            with contextlib.redirect_stdout(sys.stderr):
                for _ in range(257):
                    register(config,work)
                    try:
                        result=(next_intake_batch(config,work,previous) or next_review_batch(config,work,previous))
                        previous={}
                        if result is None:
                            result=drive(copy.deepcopy(config),work)
                        break
                    except Pending as pending:
                        if pending.stage=='supplement-added':continue
                        result=signal(work,pending.stage,**pending.details)
                        break
                else:raise ValueError('单次补镜数量超过限制')
        except Exception as error:
            with contextlib.redirect_stdout(sys.stderr):
                result=signal(work,'blocked',error=str(error)[-600:])
            checkpoint(config,task,result)
            raise
        saved=checkpoint(config,task,result)
        result.update(workTask=saved['id'],workRevision=saved['revision'])
        dump(work/'status.json',result)
        print(json.dumps(result,ensure_ascii=False))
        return result

def drive(cfg,work):
    if 'production' in cfg:
        if cfg.get('jobs'):raise ValueError('请分开处理已发布任务和本地试剪')
        return signal(work,'production-ready',**existing_production(cfg,work))
    jobs=cfg.get('jobs',[])
    if any('_supplements' in job or '_voiceRoot' in job for job in jobs):raise ValueError('仅接受经过库内审核的补镜')

    if not jobs or len(jobs)>32:raise ValueError("需要 1 至 32 个制作任务")
    if any('base'in job and (type(job['base']) is not int or not 0<=job['base']<i) for i,job in enumerate(jobs)):
        raise ValueError("基础版本必须在前")
    cfg.setdefault('references',[])
    cfg.setdefault('memory',str(work/'source-memory.json'))
    if not cfg.get('folders'):
        root=Path(cfg['folder'])
        cfg['folders']=sorted({p.relative_to(root).parts[0] for p in root.rglob('*')if p.is_file() and not p.name.startswith('.')})
    refs=inventory(cfg,work)
    for job in jobs:
        if 'dialogue' in job or 'editorial' in job:continue
        k=job.get('reference')
        if type(k)is not int or not 0<=k<len(refs):raise ValueError("缺少指定参考工程")
        if 'blocked' in refs[k]:return signal(work,'needs-readable-draft',reference=refs[k])
    statepath=work/'auto-state.json'
    fingerprint=key_of([cfg,refs])
    state=read(statepath) if statepath.exists() else dict(input=fingerprint,jobs=copy.deepcopy(jobs),round=0)
    if state['input']!=fingerprint:raise ValueError("输入已更改，请用新目录保存新版本")
    if 'shortage' in state:
        refill(cfg,work,state,state['shortage'])
        dump(statepath,state)
    cfg['_supplements']=sorted(state.get('added',{}))
    for sha,record in state.get('added',{}).items():
        approved=advance(cfg,record['job'],record['node'],work,dict(sha256=sha))
        if approved.get('releaseId')!=record['releaseId'] or approved['candidate']['id']!=record['candidate']:raise ValueError('补镜审核版本变化')
        if not (work/'supplements'/'generated'/(sha+'.mp4')).is_file():raise ValueError('已补镜头文件离线')
    with contextlib.redirect_stdout(sys.stderr):
        queue=work/'queue.json'
        need=read(queue)['pending'] if queue.is_file() else []
        save=bool(need and not state.get('refreshInput') and all((work/'cards'/(r['id']+'.json')).is_file() for r in need))
        if state.pop('refreshInput',None):dump(statepath,state)
        waiting=intake(cfg,work,save)
    if waiting:
        return signal(work,'work-intake',pending=len(waiting),queue=str(queue),queueHash=key_of(read(queue)),**dispatch(work,cfg,'work-intake',waiting))
    files=read(queue)['files']
    originals={k:v for k,v in files.items() if v not in cfg['_supplements']}
    if state.get('files',originals)!=originals:raise ValueError("素材已变化，请用新目录复核")
    state.update(files=originals)
    dump(statepath,state)
    scan(cfg['folder'],cfg['memory'],work/'核验',supplements=cfg['_supplements'])
    folder=work/'review-cards';folder.mkdir(exist_ok=True)
    bound=cfg.get('maxRepairs',3)
    if type(bound)is not int or not 0<=bound<=8:raise ValueError("自动修复轮数应为 0 至 8")
    while True:
        align_variations(state['jobs'])
        cfg['jobs']=state['jobs']
        with contextlib.redirect_stdout(sys.stderr):
            try:compose(cfg,work,True,automatic=True)
            except Shortage as missing:
                state['shortage']=missing.details
                dump(statepath,state)
                refill(cfg,work,state,missing.details)
                dump(statepath,state)
                raise Pending('supplement-added',resume=True)
        reviews=[inspect(work,cfg,i,folder) for i in range(len(jobs))]
        for n,v in enumerate(reviews):
            origins=read(work/f'{n+1:02d}'/'prepared.json')['plan']['native']['origins']
            for row,o in zip(v['items'],origins):row['label']=o.get('label')
        dump(work/'review-queue.json',reviews)
        pending=sum(len(r['pending'])for r in reviews)
        if pending:return signal(work,'work-review',pending=pending,round=state['round'],queue=str(work/'review-queue.json'),queueHash=key_of(reviews),**dispatch(work,cfg,'work-review',[s for r in reviews for s in r['pending']]))
        failed=[n for n,r in enumerate(reviews) if r['issues']]
        if not failed:break
        if state['round']>=bound:return signal(work,'needs-review',round=state['round'],issues=[r['issues']for r in reviews])
        original=copy.deepcopy(state['jobs'])
        for i in failed:
            state['jobs'][i]=repair(state['jobs'][i],reviews[i])
        # A variation's lock refers to the old base. Re-plan from the new base
        # and require fresh evidence for every changed clip.
        affected=set(failed)
        for i,job in enumerate(jobs):
            if job.get('base') in affected:
                affected.add(i)
                # A base change invalidates repairTask, but previously rejected
                # sources, including those rejected by this variation, remain excluded.
                excluded = set(state['jobs'][i].get('exclusions', [])) | set(job.get('exclusions', []))
                state['jobs'][i] = dict(job, exclusions=sorted(excluded)) if excluded else job
        align_variations(state['jobs'])
        state['round']+=1
        dump(work/f"repair-{state['round']}.json",dict(before=original,review=reviews,after=state['jobs']))
        dump(statepath,state)
    for r in reviews:
        if any(digest(Path(s['answer']))!=s['answerSha256'] or digest(Path(s['picture']))!=s['cardSha256'] for s in r['items']):
            raise ValueError("复核凭证变动")
    with contextlib.redirect_stdout(sys.stderr):
        compose(cfg,work,automatic=True,approved=[r['prepared']for r in reviews])
        result=read(work/'work-result.json')
        checks=[item.get('mixVerification',{}).get('review') for item in result]
        if any(checks):return signal(work,'needs-audio-review',issues=checks)
        package(cfg,work)
    test=any(read(Path(s['answer'])).get('fixture') is True for r in reviews for s in r['items'])
    return signal(work,'fixture-verified' if test else 'verified',round=state['round'],tasks=[r['task'] for r in reviews],results=str(work/'work-result.json'),folder=str(work/'交付'))
