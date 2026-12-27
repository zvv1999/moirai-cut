import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, realpath, readFile, readdir } from "node:fs/promises";
import { join, isAbsolute, extname } from "node:path";
const exec = promisify(execFile);
const bound = 30 * 1024 * 1024;
const unreadable =
	"无法核实剪映工程时间线。请用官方剪映打开并另存可读草稿目录，提供含 tracks 的 draft_content.json 或 draft_info.json。不会从预览视频推断。";
const zipReader = String.raw`
import sys,json
from pathlib import Path
sys.path.insert(0,sys.argv[2])
from reference_io import read_project,packed_hashes
try:
    doc=read_project(Path(sys.argv[1]))
    doc.pop('_packedHashes',None)
    if sys.argv[3]=='compare':doc['_packedHashes']=packed_hashes(Path(sys.argv[1]),doc)
    print(json.dumps(doc,ensure_ascii=False,separators=(",",":")))
except ValueError as exc:
    sys.exit(3 if "多套" in str(exc) else 2)
`;
export async function readReferenceFile(
	filePath,
	{ openOfficial = false, compare = false } = {},
) {
	if (!isAbsolute(filePath) || (await lstat(filePath)).isSymbolicLink())
		throw Error("请指定真实的本机草稿文件或目录");
	const path = await realpath(filePath);
	const ext = extname(path).toLowerCase();
	if ((await lstat(path)).isDirectory()) {
		const names = await readdir(path);
		for (const name of ["draft_content.json", "draft_info.json"]) {
			if (names.includes(name)) {
				const draft = await readReferenceFile(join(path, name)).catch(
					() => null,
				);
				if (draft) return draft;
			}
		}
	} else if (ext === ".json") {
		const file = await lstat(path);
		if (!file.isFile() || file.size > bound)
			throw Error("工程过大或不是普通文件");
		const doc = JSON.parse(
			(await readFile(path, "utf8")).replace(/^\uFEFF/, ""),
		);
		if (Array.isArray(doc?.tracks) && doc.tracks.length) {
			delete doc._packedHashes;
			return doc;
		}
	} else if (ext === ".zip" || ext === ".jypack") {
		try {
			const { stdout } = await exec(
				process.platform === "win32" ? "python" : "python3",
				[
					"-I",
					"-B",
					"-c",
					zipReader,
					path,
					existsSync(join(import.meta.dirname, "../../reference_io.py"))
						? join(import.meta.dirname, "../..")
						: join(import.meta.dirname, "../../../tools/moirai-engine"),
					compare ? "compare" : "read",
				],
				{
					timeout: 30000,
					maxBuffer: bound,
					encoding: "utf8",
					windowsHide: true,
				},
			);
			return JSON.parse(stdout);
		} catch (e) {
			if (e.code === 3) throw Error("含多个同级草稿，请选择一个工程目录");
			if (e.code === "ENOENT")
				throw Error("读取压缩包需要 Python 3，也可以直接选择解压后的草稿目录");
			if (openOfficial && ext === ".jypack" && process.platform === "darwin") {
				try {
					await exec("/usr/bin/open", ["-b", "com.lemon.lvpro", path], {
						timeout: 15000,
					});
				} catch {
					throw Error("官方剪映未能打开。" + unreadable);
				}
				throw Error(
					"已请求官方剪映打开。请核对工程，如需登录由用户本人操作，再提供可读草稿。",
				);
			}
		}
	}
	throw Error(unreadable);
}
