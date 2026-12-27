"""Partition actual Agent evidence. Only the Agent host may inspect the pictures."""
import fcntl, json, secrets, time
from pathlib import Path
from cut_io import key_of
from scan_audio import digest, dump
from work_batch import packet

def load(p):
    if p.is_symlink():raise ValueError("拒绝链接任务或回执")
    return json.loads(p.read_text())

def dispatch(work,config,stage,waiting):
    size=config.get('workBatchSize',4)
    limit=config.get('workParallelism',3)
    if type(size)!=int or type(limit)!=int or not 1<=size<=8 or not 1<=limit<=6:
        raise ValueError('批次需要 1 到 8 张图，并发数需要 1 到 6')
    is_review=stage=='work-review'
    base=work/('review-cards' if is_review else 'cards')
    items=[]
    for row in waiting:
        picture=Path(row['picture']) if is_review else base/(row['id']+'.jpg')
        answer=base/(row['id']+'.json')
        if picture.parent!=base or picture.is_symlink() or digest(picture)!=row['cardSha256']:raise ValueError("证据图已改变")
        if answer.exists():
            if is_review:
                from auto import check_receipt
                check_receipt(answer,row)
            else:packet(base,row)
            continue
        items.append(dict(row,picture=str(picture),answer=str(answer)))
    if len(set(r['id'] for r in items))!=len(items):raise ValueError('证据编号重复')
    jobs=work/'work-batches'
    jobs.mkdir(exist_ok=True,mode=0o700)
    if jobs.is_symlink():raise ValueError('任务目录无效')
    with (jobs/'lock').open('a') as handle:
        fcntl.flock(handle,fcntl.LOCK_EX)
        path=jobs/'active.json'
        leases=load(path) if path.exists() else []
        now=int(time.time())
        pending={r['id']:r for r in items}
        busy=[]
        for batch in leases:
            if (batch['until']>now and batch['stage']==stage and batch.get('sku')==config['sku']
                and batch.get('libraryId')==config['libraryId'] and any(v in pending for v in batch['ids'])):
                busy.append(batch)
                for v in batch['ids']:pending.pop(v,None)
        available=list(pending.values())
        new=[]
        for i in range(max(0,limit-len(busy))):
            rows=available[i*size:(i+1)*size]
            if not rows:break
            ids=[r['id'] for r in rows]
            key=key_of([stage,config['libraryId'],config['sku'],ids])
            ticket=secrets.token_hex(10)
            packet_path=jobs/(key+'-'+ticket+'.json')
            data=dict(stage=stage,sku=config['sku'],libraryId=config['libraryId'],items=rows,ticket=ticket)
            dump(packet_path,data)
            batch=dict(ids=ids,ticket=ticket,libraryId=config['libraryId'],sku=config['sku'],stage=stage,until=now+900,path=str(packet_path),sha256=digest(packet_path))
            new.append(batch)
        dump(path,busy+new)
    return dict(batches=new,inFlight=len(busy),remaining=len(items),retryAfter=min((r['until'] for r in busy+new),default=now))

def submit(work,ticket,answers,config):
    """Finish one lease without overwriting already accepted work."""
    from auto import check_receipt
    jobs=work/'work-batches'
    with (jobs/'lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        path=jobs/'active.json'
        leases=load(path)
        lease=next((b for b in leases if b['ticket']==ticket),None)
        if not lease or lease['until']<=time.time():raise ValueError("批次已过期或已交付")
        source=Path(lease['path'])
        if source.parent!=jobs or source.is_symlink() or digest(source)!=lease['sha256']:raise ValueError("批次已变化")
        packet_data=load(source)
        if (packet_data.get('sku')!=config['sku'] or packet_data.get('libraryId')!=config['libraryId']
            or packet_data.get('ticket')!=ticket or packet_data.get('stage')!=lease['stage']):
            raise ValueError('工单与识别批次不一致')
        if not isinstance(answers,list) or len(answers)!=len(lease['ids']) or sorted(a['id'] for a in answers)!=sorted(lease['ids']):
            raise ValueError("需完整提交本批次的每条证据")
        inputs={r['id']:r for r in answers}
        import tempfile
        with tempfile.TemporaryDirectory(dir=jobs) as scratch:
            targets=[]
            for item in packet_data['items']:
                uid=item['id']
                data=inputs[uid]
                if data.get("fixture"):raise ValueError("拒绝测试回执")
                pic=Path(item['picture'])
                target=Path(item['answer'])
                if pic.is_symlink() or digest(pic)!=item['cardSha256'] or target.is_symlink():raise ValueError("图片或回执已变化")
                if target.exists() and load(target)!=data:raise ValueError("回执已确认，不覆盖")
                p=Path(scratch)/(uid+'.json')
                dump(p,data)
                if lease['stage']=='work-review':check_receipt(p,item)
                else:
                    (Path(scratch)/(uid+'.jpg')).write_bytes(pic.read_bytes())
                    packet(Path(scratch),item)
                    if not isinstance(data['reading'],dict) or not data['reading']:raise ValueError('缺少素材理解')
                targets.append((target,data))
            for target,data in targets:dump(target,data)
        dump(path,[v for v in leases if v['ticket']!=ticket])
        return dict(count=len(answers),stage=lease['stage'],inFlight=len(leases)-1)
