"""Local Agent entry point, all decisions persisted by the Rust director."""
import json, os, sys
from pathlib import Path
from reference_io import inventory, read_project
from scan_audio import dump, scan

def main():
    op=sys.argv[1]
    config=json.loads(Path(sys.argv[2]).read_text())
    work=Path(config['output']).resolve()
    work.mkdir(parents=True,exist_ok=True)
    if op in ('review-pages','review-submit'):
        from review_pages import prepare, commit
        if op=='review-pages':
            print(json.dumps(prepare(config,work), ensure_ascii=False))
        else:
            commit(config,work,sys.argv[3],sys.stdin)
        return
    if op=='work-submit':
        from work_dispatch import submit
        from auto import register,checkpoint
        register(config,work)
        completed=submit(work,sys.argv[3],json.load(sys.stdin),config)
        if not completed['inFlight']:
            from auto import run
            run(config,work)
        else:
            import fcntl
            with (work/'.auto.lock').open('a') as lock:
                fcntl.flock(lock,fcntl.LOCK_EX)
                task=register(config,work)
                if task['stage']==completed['stage'] and task['status']=='waiting':
                    completed['pending']=max(0,(task.get("pending") or 0)-completed["count"])
                    completed["inFlight"]=max(0,(task.get("inFlight") or 0)-1)
                    checkpoint(config,task,completed)
            print(json.dumps(completed,ensure_ascii=False))
        return
    if op=='sync-library':
        from work_batch import existing
        from library_link import checked,sync
        from scan_audio import digest
        lib=config['libraryId']
        root=Path(config['folder']).resolve(strict=True)
        candidates={}
        for row in existing(lib):
            if row.get("reading"):
                candidates.setdefault(row['file'],set()).add(row['source']['originalSha256'])
        selected={}
        for name,versions in candidates.items():
            if not (root/name).is_file():continue
            source=checked(root,name)
            sha=next(iter(versions)) if len(versions)==1 else digest(source)
            if sha not in versions: raise ValueError("原片已变更，请重新理解 "+name)
            selected[name]=sha
        def report(n,total,value):
            print(f"原片 {n}/{total} · 新增分镜 {value['created']}",file=sys.stderr,flush=True)
        result=sync(lib,root,selected,report)
        dump(work/"managed.json",result)
        print(json.dumps({k:v for k,v in result.items() if k!="items"},ensure_ascii=False))
        return
    if op=='auto':
        from auto import run
        run(config,work)
        return
    if op in ('intake','save-intake','package'):
        from work_batch import intake, package
        if op=='package':package(config,work)
        else:intake(config,work,op=='save-intake')
        return
    if op in ('compose','inspect-input'):
        refs=inventory(config,work)
        rows=scan(config['folder'],config['memory'],work/'核验',refresh=op=='inspect-input' or config.get('cold',False))
        summary=dict(files=len(rows),silent=sum(bool(x['audio']) and x['audio'][0]['peak']< -90 for x in rows),
                     references=refs,readable=sum('origin'in r for r in refs))
        dump(work/'inputs.json',summary)
        if op=='inspect-input':
            print(json.dumps(summary,ensure_ascii=False))
            return
    from cut_io import compose, verify
    if op=='verify-cut': verify(config,work)
    elif op in ('compose','review'):compose(config,work,op=='review')
    else: raise ValueError('无法识别的制作指令')

if __name__=='__main__':
    os.umask(0o077)
    main()
