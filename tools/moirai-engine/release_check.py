"""Build and validate the local Agent ZIP against the same staged app."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZipInfo
import hashlib
import json
import plistlib
import subprocess
import sys
from production_version import APP, COLD, OPENER

HERE = Path(__file__).resolve().parent
FILES = ('SKILL.md', '配置.md')


def require(ok, item):
    if not ok:
        raise ValueError('Moirai 发行版本或内容不一致 '+str(item))


def entries():
    return {name:(HERE/'moirai-audible'/name).read_bytes() for name in FILES}


def package(out):
    with ZipFile(out/'moirai-audible.zip', 'x', ZIP_DEFLATED) as z:
        for name, data in entries().items():
            entry = ZipInfo(name)
            entry.external_attr = 0o100644 << 16
            z.writestr(entry,data,compress_type=ZIP_DEFLATED)


def validate(out):
    main = out/'Moirai Cut.app/Contents'
    resources = main/'Resources'
    for root, version in [(main,APP), (out/'Moirai 导入剪映.app/Contents',OPENER)]:
        require(plistlib.loads((root/'Info.plist').read_bytes())['CFBundleShortVersionString']==version,root)
    schema = json.loads(subprocess.check_output([out/'moirai','production','schema']))
    require((schema['version'],schema.get('coldRevision'))==(APP,COLD),'production schema')
    files = {p.name:p for p in HERE.glob('*.py')
             if p.name not in ('release_check.py','release_retention.py','build_opener.py')}
    require(set(files)=={p.name for p in resources.glob('*.py')}, '运行文件清单')
    for name, path in files.items():
        require((resources/name).read_bytes()==path.read_bytes(),name)
    docs = entries()
    with ZipFile(out/'moirai-audible.zip') as z:
        require(z.namelist()==list(docs) and z.testzip() is None,'Skill ZIP')
        for name, data in docs.items():
            require(data==z.read(name),name)
    require(docs['配置.md']==(out/'配置.md').read_bytes(),'配置')
    for doc in [*docs.values(),(out/'使用说明.md').read_bytes()]:
        require(('双输入更新 '+COLD+'，').encode() in doc,'使用说明')
    return dict(version=APP,coldRevision=COLD,opener=OPENER,
                engine={k:hashlib.sha256(p.read_bytes()).hexdigest() for k,p in files.items()},
                skill={k:hashlib.sha256(data).hexdigest() for k,data in docs.items()},
                archive=hashlib.sha256((out/'moirai-audible.zip').read_bytes()).hexdigest())


if __name__=='__main__':
    dest=Path(sys.argv[1]).resolve(strict=True)
    if sys.argv[2:]==['--create']:
        package(dest)
    print(json.dumps(validate(dest),ensure_ascii=False))
