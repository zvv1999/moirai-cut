"""Bounded retries for safe local calls. Never retry a policy or data rejection."""
import errno
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
from contextlib import contextmanager
from pathlib import Path

_RETRYABLE = re.compile(
    r'\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|'
    r'UND_ERR_CONNECT_TIMEOUT|SQLITE_BUSY|fetch failed|database is locked|'
    r'connection refused|connection reset by peer|temporarily unavailable|'
    r'operation timed out|socket hang up|无法连接当前版本的 Moirai 服务)\b|(?:HTTP|status)\s*[:= ]\s*(?:502|503|504)\b',
    re.I,
)


def transient(error):
    if isinstance(error, urllib.error.HTTPError):
        return error.code in (502, 503, 504)
    if isinstance(error, urllib.error.URLError):
        return transient(error.reason)
    if isinstance(error, (TimeoutError, ConnectionError, subprocess.TimeoutExpired)):
        return True
    if isinstance(error, OSError):
        return error.errno in (errno.EINTR, errno.EAGAIN, errno.EBUSY, errno.ETIMEDOUT)
    return isinstance(error, ValueError) and bool(_RETRYABLE.search(str(error)))


def retry(stage, operation, work=None, *, delays=(1, 3, 8, 12)):
    for attempt in range(len(delays)+1):
        try:
            return operation()
        except Exception as error:
            # The editor can time out before its first project read. Retry that
            # startup once, with deliver_once rechecking both pinned revisions.
            reload_editor=(stage=='deliver' and attempt==0 and isinstance(error,ValueError)
                           and '编辑器未能加载指定工程' in str(error))
            if attempt == len(delays) or not (reload_editor or transient(error)):
                raise
            event = dict(stage=stage, retry=attempt+1, wait=delays[attempt],
                         reason=type(error).__name__, time=time.time())
            line = json.dumps(event, ensure_ascii=False)
            print(line, file=sys.stderr, flush=True)
            if work:
                path = Path(work)/'recovery.jsonl'
                with open(path,'a', encoding='utf-8', opener=lambda p, f: os.open(
                        p, f | os.O_NOFOLLOW, 0o600)) as f:
                    f.write(line+'\n')
            time.sleep(delays[attempt])


@contextmanager
def exclusive(work):
    # Kernel releases the lock on a crash. Never infer liveness from a stale PID.
    import fcntl
    fd = os.open(Path(work)/'.production.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError('本批正在执行，请等待当前命令结束，不要重复启动') from error
        yield
    finally:
        os.close(fd)


def finish_revision(task, get_run, assemble, deliver, work):
    """Recover a lost reply by consulting the same task before any second write."""
    def current():
        live = retry('read-task', get_run, work)
        if live['id'] != task['id']:
            raise ValueError('任务归属已变更')
        return live

    def assemble_once():
        live = current()
        if task.get('projectRevision') and (task['projectRevision'] != live.get('projectRevision')
                                            or task.get('projectId') != live.get('projectId')):
            raise ValueError('工程修订不一致，保留已有编辑')
        if live.get('projectId') and live.get('projectRevision'):
            return dict(projectId=live['projectId'], revision=live['projectRevision'])
        if live['revision'] != task['revision']:
            raise ValueError('装配前任务已变更')
        return assemble(live)

    project = retry('assemble', assemble_once, work)
    pid = project['projectId']
    rev = project.get('projectRevision') or project.get('revision')
    baseline = current()
    if not rev or baseline.get('projectId') != pid or baseline.get('projectRevision') != rev:
        raise ValueError('工程修订不一致，保留已有编辑')

    def deliver_once():
        live = current()
        if live.get('projectId') != pid or live.get('projectRevision') != rev:
            raise ValueError('工程修订不一致，保留已有编辑')
        if not live.get('delivery'):
            if live['revision'] != baseline['revision']:
                raise ValueError('交付前任务已变更')
            deliver(live, pid, rev)
            live = current()
        proof = live.get('delivery') or {}
        if (live.get('status') != 'delivered' or live.get('projectId') != pid
                or live.get('projectRevision') != rev or proof.get('projectRevision') != rev):
            raise ValueError('缺少相同修订的交付记录')
        return live

    return project, retry('deliver', deliver_once, work)
