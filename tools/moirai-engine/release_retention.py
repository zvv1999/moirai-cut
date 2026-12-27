"""Local Moirai macOS acceptance. Preview by default. Never scan the user's home."""
import argparse
import fcntl
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import zipfile
from dataclasses import dataclass

ARCHIVE = re.compile(r"Moirai-(\d+\.\d+\.\d+)(?:-cold(\d+(?:\.\d+)*))?-macOS\.zip")
PACK = "PASS full archive roundtrip and signed apps"
SWITCH = "PASS switched, unchanged assets and shot revisions"
APP = "Moirai Cut.app"


@dataclass(frozen=True)
class Release:
    job: Path
    path: Path
    sha: str
    version: tuple


def read(path):
    if path.resolve() != path or not path.is_file():
        return ""
    return path.read_text(errors="replace").strip()


def accepted(root):
    records = {}
    for pattern in ("Moirai-*-验收", "Moirai-*-正式验收", "冷启动核查-*/*"):
        for job in root.glob(pattern):
            if not job.is_dir() or job.resolve() != job:
                continue
            receipt = read(job / "发行校验.txt").splitlines()
            if not receipt:
                continue
            sha, _, raw = receipt[0].partition("  ")
            path = Path(raw)
            match = ARCHIVE.fullmatch(path.name)
            if not match or path.parent != root or not re.fullmatch("[0-9a-f]{64}", sha):
                continue
            if not path.is_file() or path.is_symlink():
                continue
            pack = read(job / "打包核验.log") or read(job / "pack.log")
            switch = read(job / "切换.log") or read(job / "switch.log")
            # One pre-cold release used the UI round-trip check instead.
            legacy = (job.name == "Moirai-0.9.0-验收" and match[1] == "0.9.1"
                      and "PASS main timeline capture:" in read(job / "91-ui.log"))
            if not legacy and not (pack.endswith(PACK) and switch.split("\n")[-1].startswith(SWITCH)):
                continue
            if match[2] and "OK" not in read(job / "tests.log").splitlines():
                continue
            key = tuple(map(int, (match[1] + "." + (match[2] or "0")).split(".")))
            if key in records:
                raise ValueError(f"ambiguous release {path.name}")
            records[key] = Release(job, path, sha, key)
    return sorted(records.values(), key=lambda r: r.version, reverse=True)


def fingerprint(path):
    s = path.lstat()
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns


def validate(r):
    before = fingerprint(r.path)
    h = hashlib.sha256()
    with r.path.open("rb") as data:
        for block in iter(lambda: data.read(1024 * 1024), b""):
            h.update(block)
    if h.hexdigest() != r.sha or fingerprint(r.path) != before:
        raise ValueError(f"archive changed: {r.path.name}")
    with zipfile.ZipFile(r.path) as z:
        if z.testzip() is not None:
            raise ValueError(f'bad CRC: {r.path.name}')
        for item in ("moirai", "moirai-audible.zip", APP + "/Contents/Info.plist"):
            if z.getinfo("Moirai/" + item).file_size == 0:
                raise ValueError(f"empty member: {item}")
    return before


def backups(r):
    # The previous installed app lives in the CURRENT job's pre-switch directory.
    # Never delete the surrounding folder: it also contains SQLite and local config.
    for folder in ("冷启动更新前运行包", "回退"):
        base = r.job / folder
        if base.resolve() == base and base.is_dir():
            for child in base.iterdir():
                if re.fullmatch(r"Moirai-\d+\.\d+\.\d+", child.name):
                    yield child / APP



def copies(r, current, rollback):
    if r != current:
        yield from backups(r)
    if r not in (current, rollback):
        for folder in ("发行", "解压验证"):
            yield r.job / folder / "Moirai" / APP


def open_files():
    result = subprocess.run(["lsof", "-nP", "-Fn"], capture_output=True, check=True)
    return {os.fsdecode(line[1:]) for line in result.stdout.splitlines() if line.startswith(b"n/")}


def verify_installation(release, folder):
    # A re-pack may have a fresh checksum but still have the previous switch log.
    # Match the signed resource manifest and launcher to the running kit.
    with zipfile.ZipFile(release.path) as archive:
        for part in ("moirai", "moirai-audible.zip", APP + "/Contents/MacOS/MoiraiCut",
                     APP + "/Contents/_CodeSignature/CodeResources"):
            if (folder / part).read_bytes() != archive.read("Moirai/" + part):
                raise ValueError(f"installed kit does not match {release.path.name}: {part}")


def prune(root, apply=False, trigger=None, installed=None):
    root = root.resolve(strict=True)
    # Lock the directory inode so independent acceptance tasks can't rotate together.
    fd = os.open(root, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        releases = accepted(root)
        if len(releases) < 2:
            print("No rotation: fewer than two accepted versions")
            return
        current, rollback = releases[:2]
        if trigger and trigger.resolve() != current.job:
            raise ValueError("not the newest fully accepted job")
        print("KEEP", current.path.name, rollback.path.name, flush=True)
        stamps = {r.path: validate(r) for r in releases}
        if installed:
            verify_installation(current, installed)
            prior = [p.parent for p in backups(current) if p.is_dir()]
            if len(prior) != 1:
                raise ValueError("missing or ambiguous pre-switch kit")
            verify_installation(rollback, prior[0])
        if accepted(root) != releases:
            raise ValueError("acceptance records changed during validation")
        busy = open_files() if apply else set()
        # Process oldest first. A failed deletion leaves the archive for a retry.
        for r in reversed(releases[1:]):
            paths = [p for p in copies(r, current, rollback) if p.exists() or p.is_symlink()]
            if any(p.resolve() != p or not (p / "Contents/Info.plist").is_file()
                   or (p / ".git").exists() for p in paths):
                print("SKIP unexpected bundle", r.job)
                continue
            if str(r.path) in busy or any(s == str(r.job) or s.startswith(str(r.job) + "/") for s in busy):
                print("SKIP active", r.job)
                continue
            if r != rollback:
                paths.append(r.path)
            for path in paths:
                print("REMOVE" if apply else "PLAN", path.relative_to(root), flush=True)
                if not apply:
                    continue
                if path.resolve() != path or any(fingerprint(item.path) != stamps[item.path]
                                                 for item in (current, rollback, r)):
                    raise ValueError("paths changed during rotation")
                if path == r.path:
                    path.unlink()
                else:
                    shutil.rmtree(path)
    finally:
        os.close(fd)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[3])
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--accepted", type=Path, help="require this job to be the latest successful release")
    parser.add_argument("--installed", type=Path, help="check installed and pre-switch kits against both archives")
    args = parser.parse_args()
    try:
        prune(args.root, args.apply, args.accepted, args.installed)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile, subprocess.CalledProcessError) as e:
        sys.exit(f"Retention paused: {e}")
