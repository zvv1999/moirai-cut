// Produce bounded visual evidence pages for a Work client with only shell/image tools.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import assert from "node:assert/strict";
const [libraryId, path, n = "36", flag, ...rest] = process.argv.slice(2);
const root = import.meta.dirname;
const limit = Number(n);
assert(
	path &&
		/^[\w-]{1,128}$/.test(libraryId) &&
		Number.isInteger(limit) &&
		limit >= 1 &&
		limit <= 100 &&
		(!flag || flag === "--include-done") &&
		!rest.length,
	"moirai prepare <libraryId> <新目录> [1-100] [--include-done]",
);
const dir = resolve(path);
const call = (name, args, folders = []) =>
	JSON.parse(
		execFileSync(
			process.execPath,
			[
				join(root, "work/src/moirai-cli.mjs"),
				"moirai_semantic_" + name,
				"-",
				...folders,
			],
			{
				encoding: "utf8",
				input: JSON.stringify({ ...args, libraryId }),
				maxBuffer: 24 * 1024 * 1024,
			},
		),
	);
const q = call("queue", { limit, includeDone: flag === "--include-done" });
if (!q.items.length) {
	console.log(JSON.stringify({ pending: q.pending, done: q.done, pages: 0 }));
	process.exit(0);
}
const sharp = createRequire(join(root, "engine/package.json"))("sharp");
const spec = q.items.map(({ shotId, key, baseRevision }, i) => ({
	id: "S" + String(i + 1).padStart(2, "0"),
	shotId,
	key,
	baseRevision,
}));
mkdirSync(dir, { mode: 0o700 });
const save = (key, data) =>
	writeFileSync(join(dir, key), data, { flag: "wx", mode: 0o600 });
const width = 880;
const originals = {};
let pages = 0;
for (let first = 0; first < spec.length; first += 3) {
	const rows = spec
		.slice(first, first + 3)
		.map(({ shotId, key }) => ({ shotId, key }));
	const res = call("frames", { rows }, [dir]);
	assert.deepEqual(res.rows, rows);
	assert.equal(res.imagePaths?.length, rows.length);
	const layers = [];
	let top = 0;
	for (const [i, src] of res.imagePaths.entries()) {
		originals[spec[first + i].id] = relative(dir, src);
		const { data, info } = await sharp(src)
			.resize(800, 380, { fit: "inside" })
			.jpeg({ quality: 88 })
			.toBuffer({ resolveWithObject: true });
		layers.push({ input: data, left: width - info.width, top });
		const label =
			'<svg width="80" height="48"><text x="6" y="31" font-family="sans-serif" font-size="22" fill="white">' +
			spec[first + i].id +
			"</text></svg>";
		layers.push({
			input: Buffer.from(label),
			left: 0,
			top: top + Math.max(0, Math.floor((info.height - 48) / 2)),
		});
		top += Math.max(48, info.height) + 4;
	}
	const sheet = sharp({
		create: { width, height: top, channels: 3, background: "#202020" },
	}).composite(layers);
	let bytes;
	for (const quality of [83, 74, 62, 48, 35]) {
		bytes = await sheet.clone().jpeg({ quality }).toBuffer();
		if (bytes.length <= 300 * 1024) break;
	}
	assert(bytes.length <= 300 * 1024, "请缩小单批范围");
	save("p" + ++pages + ".jpg", bytes);
}
save(
	"batch.json",
	JSON.stringify(
		{ libraryId, dictionaryId: q.dictionaryId, pages, items: spec },
		null,
		2,
	),
);
save("标签词典.json", JSON.stringify(q.tagSettings, null, 2));
save("高清帧索引.json", JSON.stringify(originals, null, 2));
save("读图要求.txt", readFileSync(join(root, "work-reading.txt")));
console.log(
	JSON.stringify({
		dir,
		pages,
		rows: spec.length,
		pending: q.pending,
		done: q.done,
	}),
);
