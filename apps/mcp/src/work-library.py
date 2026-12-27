"""Read a legacy Work SQLite cache and, optionally, a verified remix archive.

Outputs JSON and writes only video members explicitly requested by the caller
into a fresh private staging directory. The library and ZIP stay read-only.
"""
import base64
import hashlib
import json
import re
import sqlite3
import sys
import zipfile
import zlib
from contextlib import closing
from pathlib import Path

SAMPLER = "source:9:.22:detail:v2"
LABELS = "action-scale:v2"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encode(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False).encode()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def decode(body, checksum):
    require(sha(body) == checksum, "Work 缓存摘要不匹配")
    decoder = zlib.decompressobj()
    result = decoder.decompress(body, 32 * 1024 * 1024)
    require(decoder.eof and not decoder.unused_data, "历史缓存过大或发生损坏")
    return json.loads(result)


def ticks(s):
    return round(s * 120000)


def load(db, cards=None, samples=None):
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA query_only=ON")
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 32 * 1024 * 1024)
    cursor = db.execute("SELECT id,body,checksum FROM assets WHERE kind=?", (SAMPLER,))
    for key, body, checksum in cursor:
        require(re.fullmatch("[0-9a-f]{64}", key), "原片 SHA 无效")
        source = decode(body, checksum)
        for c in source["clips"]:
            k = c["id"]
            require(k.startswith("M" + key[:9] + "-"), "原片与分镜编号不符")
            pixels = base64.b64decode(source["images"][k + ".jpg"], validate=True)
            image = sha(pixels)
            receipt = sha(encode([SAMPLER, key, k, c["start"], c["end"], c.get("samples"), image]))
            row = db.execute("SELECT body,checksum FROM assets WHERE kind=? AND id=?",
                             (LABELS, receipt)).fetchone()
            if not row:
                continue
            label = decode(*row)
            if cards is not None:
                samples[receipt] = [ticks(v) for v in (c.get("samples") or [])]
                require(len(pixels) <= 524288 and pixels.startswith(b"\xff\xd8\xff"), "旧版证据图无效")
                card = cards / (image + ".jpg")
                if not card.exists():
                    with card.open("xb") as output:
                        output.write(pixels)
            start, end = ticks(c["start"]), ticks(c["end"])
            yield dict(mediaSha256=key, originalSha256=key, receiptId=receipt,
                       cardSha256=image, fromTicks=start, toTicks=end,
                       originalStartTicks=start, originalEndTicks=end,
                       label=label["label"], framing=label["framing"])


def archive(rows, path, dest):
    with zipfile.ZipFile(path) as z:
        docs = [m for m in z.infolist() if Path(m.filename).name == "remix.json"]
        require(len(docs) == 1 and docs[0].file_size <= 4 * 1024 * 1024, "缺少唯一的 remix.json")
        header = docs[0]
        doc = json.loads(z.read(header))
        require(doc["format"] == "reference-video-remix/1" and 0 < doc["fps"] <= 240,
                "不支持的历史工程格式")
        budget = 2 * 1024**3
        for item in doc["rows"]:
            if item["kind"] != "video":
                continue
            file = item["file"]
            require(re.fullmatch(r"materials/video/[A-Za-z0-9_-]+\.(?:mp4|mov)", file),
                    "无效视频条目")
            dest_file = dest / Path(file).name
            meta = z.getinfo(header.filename[:-len("remix.json")] + file)
            begin, end = ticks(item["original_in"]), ticks(item["original_out"])
            matched = [r for r in rows if r["originalSha256"] == item["source_hash"]
                       and r["fromTicks"] <= begin < end <= r["toTicks"]]
            if len(matched) != 1:
                yield None, {"file": file, "unmatched": True}
                continue
            budget -= meta.file_size
            require(budget >= 0 and 0 < meta.file_size <= 512 * 1024**2, "归档视频体积超出限制")
            h = hashlib.sha256()
            with z.open(meta) as source, dest_file.open("xb") as output:
                while block := source.read(1024 * 1024):
                    h.update(block)
                    output.write(block)
            require(h.hexdigest() == item["sha256"], "归档分镜校验失败")
            start = ticks(item["lead"] / doc["fps"])
            length = ticks((item["end"] - item["start"]) / doc["fps"])
            require(0 < length and abs(length - (end - begin)) <= 120000 / doc["fps"],
                    "原片与归档播放时长不一致")
            yield dict(matched[0], mediaSha256=h.hexdigest(), fromTicks=start, toTicks=start + length,
                       originalStartTicks=begin, originalEndTicks=end), {
                "file": dest_file.name, "startFrame": item["start"], "endFrame": item["end"]}


def verified_sources(root):
    require(root.is_absolute() and root.is_dir() and not root.is_symlink(), "请选择实际的原片目录")
    names = {}
    original_count = 0
    for entry in sorted(root.rglob("*")):
        if any(p.startswith(".") for p in entry.relative_to(root).parts):
            continue
        if entry.is_symlink() or entry.suffix.lower() not in {".mov",".mp4",".m4v",".mkv",".webm"} or not entry.is_file():
            continue
        require(entry.resolve().is_relative_to(root.resolve()), "素材超出指定目录")
        before = entry.stat()
        digest = hashlib.sha256()
        with entry.open("rb") as source:
            while block := source.read(4194304):
                digest.update(block)
            require(source.tell() == before.st_size and entry.stat().st_mtime_ns == before.st_mtime_ns, "原片发生变动")
        names.setdefault(digest.hexdigest(), entry.relative_to(root).as_posix())
        original_count += 1
    return names, original_count


def main():
    path = Path(sys.argv[1])
    require(path.is_absolute() and path.is_file() and not path.is_symlink(), "请选择 Work 原始 SQLite 库")
    indexing = len(sys.argv) == 5 and sys.argv[2] == "--verify-originals"
    samples = {}
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        rows = list(load(db, Path(sys.argv[4]) if indexing else None, samples))
    if indexing:
        names, files = verified_sources(Path(sys.argv[3]))
        rows = [r for r in rows if r["mediaSha256"] in names]
        matched = {r["mediaSha256"] for r in rows}
        print(json.dumps(dict(rows=rows, names=names, samples=samples, files=files, unmatched=[v for k,v in names.items() if k not in matched]), ensure_ascii=False))
        return
    items = []
    if len(sys.argv) == 4:
        project = Path(sys.argv[2])
        require(project.is_absolute() and project.is_file() and not project.is_symlink(), "请选择单一工程 ZIP")
        pairs = list(archive(rows, project, Path(sys.argv[3])))
        rows = [row for row, _ in pairs if row]
        items = [item for _, item in pairs]
    print(json.dumps({"rows": rows, "items": items}, ensure_ascii=False))


if __name__ == "__main__":
    main()
