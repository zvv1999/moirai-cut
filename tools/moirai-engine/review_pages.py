"""Short, round-specific references for Agent. Never infer visual answers here."""
import fcntl
import json
import os
import shutil
import tempfile
from pathlib import Path

from auto import checked_review, check_receipt, checkpoint, read, register, run
from cut_io import key_of
from scan_audio import digest, dump
from work_dispatch import dispatch, submit

FIELDS = ('skuCorrect', 'clear', 'unobstructed', 'different')


def locked_issues(rows, answers):
    return [k for k,v in rows.items() if v['locked'] and v['id'] in answers
            and not all(answers[v['id']][key] for key in (*FIELDS,'contentMatch'))]


def primary(work, state, rows):
    if not state.get('second'):
        return {}, set()
    path = work / 'review-pages' / ('s%d-%s' % (state['round'],state['queueHash'][:8])) / 'primary.json'
    if path.parent.is_symlink() or path.is_symlink() or digest(path)!=state['second']:
        raise ValueError('首轮判断已变化')
    original = read(path)
    if original['queueHash'] != state['queueHash']:
        raise ValueError('首轮判断不属于本批次')
    answers = original['answers']
    keys = locked_issues(rows,answers)
    if not keys:
        raise ValueError('未找到需要复核的锁镜')
    return answers, {rows[k]['id'] for k in keys}


def current(cfg, work):
    task = register(cfg, work)
    state = read(work / 'status.json')
    queue = read(work / 'review-queue.json')
    if (task['status'] != 'waiting' or task['stage'] != 'work-review'
            or state.get('stage') != 'work-review' or task['id'] != state.get('workTask')
            or state.get('queueHash') != key_of(queue)):
        raise ValueError('不是当前复核轮次，请读取最新状态')
    pending = checked_review(work, queue)
    rows = {}
    for i, review in enumerate(queue, 1):
        for j, item in enumerate(review['items'], 1):
            answer = work / 'review-cards' / (item['id'] + '.json')
            if (item['job'] != i or item['shot'] != j or item['sku'] != cfg['sku']
                    or item['library'] != cfg['libraryId'] or Path(item['answer']) != answer
                    or answer.is_symlink()):
                raise ValueError('工单或镜头与回执不一致')
            if answer.exists():
                check_receipt(answer, item)
            rows[f'{i:02}-{j:02}'] = item
    tag = 's%d-%s' % (state['round'], state['queueHash'][:8])
    if state.get('second'):
        tag = 's%d-%s' % (state['round'],key_of([state['queueHash'],state['second']])[:8])
    folder = work / 'review-pages' / tag
    for d in (folder.parent, folder):
        if d.is_symlink():
            raise ValueError('拒绝链接目录')
        d.mkdir(exist_ok=True, mode=0o700)
    return state, folder, rows, pending


def layout(rows):
    return {number + '.jpg':number for number in rows}


def groups_for_review(rows, wanted):
    groups = []
    previous = None
    for number, row in rows.items():
        if row['id'] in wanted:
            if (previous is None or row['shot'] == 1 or not groups
                    or groups[-1]['shots'][-1] != previous or len(groups[-1]['shots']) >= 4):
                groups.append(dict(before=previous if row['shot'] > 1 else None, shots=[]))
            groups[-1]['shots'].append(number)
        previous = number
    return groups


def narration(work, rows):
    # Established script passages, not assertions about the candidate pictures.
    context = {}
    for job in sorted({row['job'] for row in rows.values()}):
        path = work / f'{job:02}' / 'words.json'
        if not path.exists():
            continue
        passages = read(path).get('evidence', {}).get('passages', [])
        text = ' '.join(r.get('text','') for r in passages).strip()
        if text:
            context.setdefault(text[:1600], []).append(job)
    return [dict(jobs=jobs, text=text) for text,jobs in context.items()]


def check_pages(folder, state, rows):
    manifest = read(folder / 'pages.json')
    if (manifest['queueHash'] != state['queueHash'] or manifest['pages'] != layout(rows)
            or manifest['ids'] != {k: v['id'] for k, v in rows.items()}):
        raise ValueError('复核页与队列不匹配')
    for name in manifest['pages']:
        path = folder / name
        if (path.is_symlink() or digest(path) != rows[manifest['pages'][name]]['cardSha256']
                or manifest['sha256'][name] != rows[manifest['pages'][name]]['cardSha256']):
            raise ValueError('复核页已改变，请检查 ' + name)
    return manifest


def requirements(cfg,work,rows,wanted):
    """Use explicit edits and spoken lines, never present a file's inferred label as visual evidence."""
    wanted_jobs = {r['job'] for r in rows.values() if r['id'] in wanted}
    plans = {j:read(work / f'{j:02}' / 'prepared.json')['plan']['native'] for j in wanted_jobs}
    brief = {}
    for key, row in rows.items():
        if row['id'] not in wanted:
            continue
        shot = row['shot']
        job = row['job']
        section = plans[job]['sections'][shot-1]
        requested = cfg['jobs'][job-1].get('edits',{}).get(str(shot))
        line = section.get('caption')
        origin = plans[job]['origins'][shot-1]
        source = '工程同期声片段，内部可能有多个画面，无强制单一动作' if origin.get('sync') else (
            '锁定沿用基础版画面' if row['locked'] else '选镜')
        brief[key] = dict(line=line or '',requested=requested or '',source=source)
    return brief


def prepare(cfg, work):
    state, folder, rows, pending = current(cfg, work)
    groups = layout(rows)
    if not (folder / 'pages.json').exists():
        hashes = {}
        with tempfile.TemporaryDirectory(dir=folder) as scratch:
            for name, number in groups.items():
                page = Path(scratch) / name
                shutil.copyfile(rows[number]['picture'], page)
                hashes[name] = digest(page)
                if hashes[name] != rows[number]['cardSha256']:
                    raise ValueError('原图已改变')
                os.replace(page, folder / name)
        dump(folder / 'pages.json', dict(queueHash=state['queueHash'], pages=groups,
             ids={k: v['id'] for k, v in rows.items()}, sha256=hashes))
    check_pages(folder, state, rows)
    wanted = {item['id'] for item in pending}
    _, disputed = primary(work,state,rows)
    if disputed:
        wanted.intersection_update(disputed)
    instructions = ('仅对待复核锁镜派新的独立看图子任务，按 goals 和画面重新判断。其他已收回的判断原样保留。' if disputed else '')
    instructions += ('按图中主体逐张核对图名和镜号。before 只作对照，不占输出行。每个 shots 镜号一行，帧号必须是1、2、3之一。工程同期声一段可有多个画面，不按画面变化判错镜。'
                     '错镜仅指与明确动作要求或具象描述矛盾。手持或扶罐不等于遮挡，只有主体被严重挡住才标遮挡。'
                     '若确有问题必须照实报告，不能自动通过。')
    return dict(tag=folder.name, folder=str(folder), sku=cfg['sku'], script=narration(work, rows),
                instructions=instructions, independent=bool(disputed),
                batches=groups_for_review(rows,wanted), goals=requirements(cfg,work,rows,wanted),
                pending=[k for k, v in rows.items() if v['id'] in wanted])


def parse(lines, rows):
    answers = {}
    for raw in lines:
        if not raw.strip():
            continue
        values = [v.strip() for v in raw.split('|')]
        if len(values) != 7 or values[0] not in rows:
            raise ValueError('镜号或字段数错误 ' + raw[:18])
        number, product, clarity, visible, comparison, frame, evidence = values
        item = rows[number]
        choices = (('同款','通用','异款','不明','错镜'), ('清晰','模糊'), ('无遮挡','遮挡'),
                   ('首镜',) if item['shot']==1 else ('不同','重复'))
        labels = (product,clarity,visible,comparison)
        if (any(v not in allowed for v,allowed in zip(labels,choices))
                or frame not in ('1', '2', '3') or not evidence or item['id'] in answers):
            raise ValueError('判断、帧号、画面证据或重复镜号需核对 ' + number)
        flags = (product not in ('异款','不明'), clarity=='清晰', visible=='无遮挡', comparison!='重复')
        tick = item['sampleTicks'][int(frame)-1]
        if type(tick) is not int or not 0 <= tick < item['durationTicks']:
            raise ValueError('抽样位置无效 ' + number)
        data = dict(id=item['id'], cardSha256=item['cardSha256'], evidence=evidence,
                    frame=int(frame), product=product, contentMatch=product!='错镜', **dict(zip(FIELDS, flags)))
        if not all(flags) or not data['contentMatch']:
            data['atTicks'] = tick
        answers[item['id']] = data
    return answers


def commit(cfg, work, tag, lines):
    with (work/'.auto.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state, folder, rows, pending = current(cfg, work)
        if folder.name != tag:
            raise ValueError('旧轮次判断不能用于新镜头')
        check_pages(folder, state, rows)
        answers = parse(lines, rows)
        needed = {v['id'] for v in pending}
        original, disputed = primary(work,state,rows)
        expected = needed.intersection(disputed) if disputed else needed
        if set(answers) != expected:
            missing = [k for k,v in rows.items() if v['id'] in expected.symmetric_difference(answers)]
            raise ValueError('请仅完整提交 pending 中的镜头，核对 ' + ','.join(missing))
        if disputed:
            # Confirmed receipts are immutable. Only uncommitted, disputed rows
            # take second opinions. If the issue persists, auto.repair stops.
            answers.update({uid:value for uid,value in original.items() if uid in needed - disputed})
            if set(answers) != needed:
                raise ValueError('锁镜双检时缺少初次判断')
        else:
            keys = locked_issues(rows,answers)
            if keys:
                path = folder/'primary.json'
                dump(path,dict(queueHash=state['queueHash'],answers=answers))
                state.update(second=digest(path), pending=len(keys),batches=[],inFlight=0,
                             instruction='锁镜或同期声存在疑问，重新执行 review-pages。把 instructions、goals、SKU 交给新的独立子任务实看，只提交新的 pending。只复审一次，再次有问题则停止。')
                task=checkpoint(cfg,register(cfg,work),state)
                state['workRevision']=task['revision']
                dump(work/'status.json',state)
                print(json.dumps(state,ensure_ascii=False))
                return state
        while pending:
            register(cfg, work)
            dispatch(work, cfg, 'work-review', pending)
            leases = read(work/'work-batches'/'active.json')
            if not leases:
                raise ValueError('无有效复核批次，请刷新复核页')
            for lease in leases:
                if lease['stage'] != 'work-review' or not set(lease['ids']) <= needed:
                    raise ValueError('批次不在本轮待复核范围内')
                submit(work, lease['ticket'], [answers[k] for k in lease['ids']], cfg)
                needed.difference_update(lease['ids'])
            pending = [item for item in pending if item['id'] in needed]
    return run(cfg, work)
