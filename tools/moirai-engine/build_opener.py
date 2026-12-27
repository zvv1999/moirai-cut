"""Developer-only rebuild for the bundled macOS helper. Not used at import or export."""
import sys, subprocess, tempfile, plistlib
from pathlib import Path
from production_version import OPENER
def check(condition, message):
    if not condition: raise ValueError(message)

# The macOS SDK ships the system libarchive library without its public header.
HEADER = """
#include <stdint.h>
#include <stddef.h>
#include <sys/types.h>
struct archive; struct archive_entry;
struct archive *archive_read_new(void);
int archive_read_support_format_zip(struct archive *);
int archive_read_open_filename(struct archive *,const char *,size_t);
int archive_read_next_header(struct archive *,struct archive_entry **);
int archive_read_free(struct archive *);
ssize_t archive_read_data(struct archive *,void *,size_t);
const char *archive_entry_pathname_utf8(struct archive_entry *);
const char *archive_entry_pathname(struct archive_entry *);
int64_t archive_entry_size(struct archive_entry *);
mode_t archive_entry_filetype(struct archive_entry *);
const char *archive_entry_symlink(struct archive_entry *);
const char *archive_entry_hardlink(struct archive_entry *);
int archive_entry_is_encrypted(struct archive_entry *);
"""
def build(out):
    name='Moirai 导入剪映'
    leaf=name+'.app'
    check(sys.platform=='darwin','macOS 才能构建打开器')
    out.mkdir(parents=True,exist_ok=True)
    check(not (out/leaf).exists(),'请使用新输出目录')
    with tempfile.TemporaryDirectory(dir=out) as t:
        tmp=Path(t);header=tmp/'archive.h';header.write_text(HEADER)
        bundle=tmp/leaf
        contents=bundle/'Contents'
        exe=contents/'MacOS'/'OpenRemixZip'
        exe.parent.mkdir(parents=True)
        files=[]
        for arch in ['arm64','x86_64']:
            exe_file=tmp/arch
            subprocess.run(['/usr/bin/swiftc','-target',arch+'-apple-macosx13.0','-O','-import-objc-header',
                    str(header),str(Path(__file__).with_name('import_draft.swift')),'-larchive','-o',str(exe_file)],
                    check=True,timeout=480)
            files.append(str(exe_file))
        subprocess.run(['/usr/bin/lipo','-create',*files,'-output',str(exe)],check=True,timeout=90)
        exe.chmod(0o755)
        info=dict(CFBundleExecutable=exe.name,CFBundleIdentifier='local.moirai.project.zipopen',
            CFBundleName=name,CFBundleDisplayName=name,CFBundlePackageType='APPL',CFBundleVersion=OPENER.replace('.',''),
            CFBundleShortVersionString=OPENER,CFBundleDevelopmentRegion='zh_CN',LSMinimumSystemVersion='13.0',
            NSHighResolutionCapable=True,NSMoviesFolderUsageDescription='把选中的工程 ZIP 还原为独立剪映草稿。',
            CFBundleDocumentTypes=[dict(CFBundleTypeName='剪映混剪工程 ZIP',CFBundleTypeRole='Viewer',
              LSHandlerRank='Alternate',LSItemContentTypes=['public.zip-archive','com.pkware.zip-archive'],CFBundleTypeExtensions=['zip'])])
        (contents/'Info.plist').write_bytes(plistlib.dumps(info))
        subprocess.run(['/usr/bin/codesign','--force','--sign','-','--timestamp=none',str(bundle)],check=True)
        subprocess.run(['/usr/bin/codesign','--verify','--strict',str(bundle)],check=True)
        bundle.rename(out/leaf)
    return out/leaf

if __name__ == '__main__':
    print(build(Path(sys.argv[1]).resolve()))
