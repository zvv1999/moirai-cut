// A provider can use only the artifacts verified by the saved graph. Transfer
// bytes, never file paths or an address supplied by a job or an MCP caller.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { id, importVideos, request } from "./footage-tools.mjs";

const run = promisify(execFile);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const MiB = 1024 * 1024;
const requireMatch = (match) => {
	if (!match) throw Error("候选媒体不符合图中固定的类型、长度或摘要");
};

export async function loadInputs(libraryId, node, graph, step, resources) {
	const product = step.context.product;
	let total = 0;
	for (const { artifact: a, role } of Object.values(
		node.generator.request.ports,
	)
		.flat()
		.filter((v) => v?.artifact)) {
		const hash = a.resource.slice(4);
		requireMatch(/^res_[0-9a-f]{64}$/u.test(a.resource));
		if (await resources.has(a.resource)) continue;
		total += a.size;
		requireMatch(total <= 256 * MiB && a.size > 0);
		const image = product?.images.find((im) => im.sha256 === hash);
		let path;
		if (image)
			path =
				"products/" + id.parse(product.id) + "/images/" + id.parse(image.id);
		else if (role === "video") {
			const source = graph.last.steps.find(
				(s) => node.depends.includes(s.id) && s.output?.sha256 === hash,
			)?.output?.sourceId;
			path = "media/source/" + id.parse(source) + "/original";
		} else path = (role === "audio" ? "layer-media/" : "job-media/") + hash;
		const response = await request(libraryId, path, undefined, {
			streamOut: true,
		});
		const bytes = Buffer.from(await response.arrayBuffer());
		requireMatch(bytes.length === a.size && sha(bytes) === hash);
		await resources.write(a, bytes);
	}
}

const formats = {
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/wave": "wav",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/aac": "aac",
	"audio/mp4": "mov",
	"audio/flac": "flac",
	"audio/ogg": "ogg",
	"audio/opus": "ogg",
	"video/mp4": "mp4",
	"video/quicktime": "mov",
	"video/webm": "webm",
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
};
const prefix = "moirai-provider-";

// A private spool survives a crash between a paid synchronous response and
// committing its candidates. Only the random suffix and digest are persisted.
export async function stageOutputs(node, result, resources) {
	const kind = node.kind === "alpha" ? "image" : node.kind;
	const blobs = result?.value?.value?.[kind + "s"];
	requireMatch(
		result?.value?.kind === "inline" &&
			Array.isArray(blobs) &&
			blobs.length &&
			blobs.length <= 32,
	);
	let total = 0;
	const directory = await mkdtemp(join(tmpdir(), prefix));
	try {
		const manifest = [];
		for (const [i, b] of blobs.entries()) {
			const mime = b.mediaType.split(";")[0].trim().toLowerCase();
			const format = formats[mime];
			total += b.size;
			requireMatch(
				mime.startsWith(kind + "/") &&
					format &&
					b.kind === "blob" &&
					b.size > 0 &&
					total <= 512 * MiB,
			);
			const bytes = await resources.get(b.resource);
			requireMatch(bytes?.length === b.size);
			await writeFile(join(directory, String(i)), bytes, {
				flag: "wx",
				mode: 0o600,
			});
			manifest.push({ mime, hash: sha(bytes), size: b.size });
		}
		const content = JSON.stringify(manifest);
		await writeFile(join(directory, "manifest.json"), content, {
			mode: 0o600,
			flag: "wx",
		});
		return { token: directory.slice(-6), hash: sha(content) };
	} catch (e) {
		await rm(directory, { recursive: true, force: true });
		throw e;
	}
}

async function checkedFile(path, limit) {
	const s = await lstat(path);
	requireMatch(
		s.isFile() && !s.isSymbolicLink() && s.size > 0 && s.size <= limit,
	);
	return readFile(path);
}
async function convertAudio(src, dest, format) {
	await run(
		"ffmpeg",
		[
			"-nostdin",
			"-loglevel",
			"error",
			"-n",
			"-protocol_whitelist",
			"file",
			"-f",
			format,
			"-i",
			src,
			"-map",
			"0:a:0",
			"-vn",
			"-ac",
			"1",
			"-ar",
			"48000",
			"-c:a",
			"pcm_s16le",
			"-map_metadata",
			"-1",
			"-fs",
			String(65 * MiB),
			dest,
		],
		{ timeout: 90_000, maxBuffer: 32 * 1024, windowsHide: true },
	);
}
export async function deliverOutputs({
	libraryId,
	node,
	step,
	stage,
	uploadMedia,
	commit,
}) {
	requireMatch(/^[A-Za-z0-9_-]{6}$/u.test(stage.token));
	const dir = join(tmpdir(), prefix + stage.token);
	const info = await lstat(dir);
	requireMatch(
		info.isDirectory() &&
			!info.isSymbolicLink() &&
			(!process.getuid ||
				(info.uid === process.getuid() && !(info.mode & 0o077))),
	);
	const content = await checkedFile(join(dir, "manifest.json"), 8192);
	requireMatch(sha(content) === stage.hash);
	const items = JSON.parse(content);
	const work = await mkdtemp(join(tmpdir(), "moirai-deliver-"));
	try {
		const deliveries = [];
		for (const [i, item] of items.entries()) {
			const format = formats[item.mime];
			const kind = node.kind === "alpha" ? "image" : node.kind;
			requireMatch(format && item.mime.startsWith(kind + "/"));
			const bytes = await checkedFile(join(dir, String(i)), 512 * MiB);
			requireMatch(bytes.length === item.size && sha(bytes) === item.hash);
			let path = join(
				work,
				"generated-" + step.fingerprint.slice(0, 12) + "-" + i + "." + format,
			);
			await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
			let sourceId;
			if (kind === "audio") {
				const wav = join(work, "line-" + i + ".wav");
				await convertAudio(path, wav, format);
				path = wav;
			}
			if (kind === "video") {
				requireMatch(
					(format === "webm" &&
						bytes.subarray(0, 4).toString("hex") === "1a45dfa3") ||
						(format !== "webm" && bytes.toString("ascii", 4, 8) === "ftyp"),
				);
				const imported = await importVideos({
					libraryId,
					path,
					batch: "生成候选",
					product: step.context.product?.alias || "未指定",
				});
				sourceId = id.parse(imported.items[0]?.sourceId);
			}
			const sha256 =
				kind === "video"
					? item.hash
					: (await uploadMedia({ libraryId, kind: node.kind, path })).media
							.sha256;
			deliveries.push({
				sourceId,
				sha256,
				origin: "generated",
				producer: node.generator.provider,
				version: node.generator.model,
				variant: "v" + (i + 1),
				jobRef: "op_" + step.fingerprint,
				rightsRef: step.permission.authorizationRef,
			});
		}
		const graph = await commit(deliveries);
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		return graph;
	} finally {
		await rm(work, { recursive: true, force: true }).catch(() => {});
	}
}
