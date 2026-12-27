import { z } from "zod";
import { readFile, lstat, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, sep, isAbsolute } from "node:path";
import { id, request, respond, tool } from "./footage-tools.mjs";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const timing = {
	startTicks: z.number().int().nonnegative(),
	durationTicks: z.number().int().positive(),
};
const clip = z.strictObject({
	...timing,
	kind: z.enum(["narration", "sync", "effect", "ambience", "music"]),
	path: z.string(),
	trimStart: z.number().int().nonnegative().optional(),
	voiceAssetRef: id.optional(),
	jobRef: id.optional(),
	authorization: z.string().trim().min(1).max(512).optional(),
	expectedSha256: id.optional(),
});
const caption = z.strictObject({
	...timing,
	kind: z.literal("caption"),
	text: z.string().min(1),
});
const secretFree = z.union([clip, caption]);
const plain = async (p) => {
	const info = await lstat(p);
	if (
		!isAbsolute(p) ||
		!info.isFile() ||
		info.isSymbolicLink() ||
		info.size > 64 * 1024 * 1024
	)
		throw Error("仅接受本机普通文件，单个文件最大 64 MB");
	return readFile(p);
};
async function packaged(folder) {
	if (!isAbsolute(folder)) throw Error("请选择本机工程目录");
	const root = await realpath(folder);
	const file = await realpath(resolve(root, "remix.json"));
	if (!file.startsWith(root + sep)) throw Error("工程清单越界");
	const metadata = JSON.parse(await plain(file));
	if (
		metadata.format !== "reference-video-remix/1" ||
		!Number.isFinite(metadata.fps) ||
		metadata.fps <= 0
	)
		throw Error("缺少可核验的 Agent 工程清单");
	const ticks = (frames) => Math.round((frames * 120000) / metadata.fps);
	const items = [];
	const roles = new Map([
		["口播", "narration"],
		["现场原声", "sync"],
		["动作音效", "effect"],
	]);
	for (const r of metadata.rows) {
		const t = {
			startTicks: ticks(r.start),
			durationTicks: ticks(r.end) - ticks(r.start),
		};
		if (r.kind === "text" && r.track === "字幕") {
			items.push(caption.parse({ ...t, kind: "caption", text: r.text }));
			continue;
		}
		if (r.kind !== "audio" || !roles.has(r.track)) continue;
		if (
			!/^materials\/audio\/[A-Za-z0-9_-]+\.wav$/i.test(r.file) ||
			!/^[a-f0-9]{64}$/.test(r.sha256)
		)
			throw Error("音频条目无效");
		const path = await realpath(resolve(root, r.file));
		if (!path.startsWith(root + sep)) throw Error("音频引用越界");
		items.push(
			clip.parse({
				...t,
				kind: roles.get(r.track),
				path,
				trimStart: ticks(r.lead ?? 0),
				expectedSha256: r.sha256,
			}),
		);
	}
	return items;
}
export async function storeLayers({
	libraryId,
	name,
	folder,
	items,
	assetId,
	baseRevision = 0,
}) {
	if (Boolean(folder) === Boolean(items)) throw Error("请指定单个来源");
	const layers = [];
	for (const data of folder ? await packaged(folder) : items) {
		if (data.kind === "caption") {
			layers.push(data);
			continue;
		}
		const { path, expectedSha256, ...rest } = data;
		if (
			data.kind === "music" &&
			(!data.authorization?.trim() || !expectedSha256)
		)
			throw Error("授权音乐需本地文件、来源说明及摘要");
		const bytes = await plain(path);
		const key = sha(bytes);
		if (expectedSha256 && key !== expectedSha256) throw Error("音频内容已变化");
		const media = await request(libraryId, "layer-media/" + key, bytes, {
			stream: true,
		});
		if (media.sha256 !== key) throw Error("音频写入校验失败");
		layers.push({ ...rest, mediaSha256: key });
	}
	return request(libraryId, "creative", {
		id: assetId,
		baseRevision,
		name,
		kind: "tracks",
		content: { layers },
	});
}
export function registerLayerTools(server) {
	tool(
		server,
		"moirai_save_tracks",
		"只使用经授权的现有 PCM WAV 或字幕。folder 读取自有 Agent 工程目录中纯口播、同期声、动作音效、字幕，跳过背景音乐。导入自有音乐时须用 items 明确提供 authorization、expectedSha256。独立合成配音必须带已授权音色的 voiceAssetRef 和平台 jobRef，不在本机合成。",
		{
			libraryId: id,
			name: z.string(),
			assetId: id.optional(),
			baseRevision: z.number().int().nonnegative().optional(),
			folder: z.string().optional(),
			items: z.array(secretFree).max(1000).optional(),
		},
		async (input) => {
			const v = await storeLayers(input);
			return respond({
				id: v.id,
				revision: v.revision,
				sha256: v.sha256,
				clips: v.content.layers.length,
			});
		},
	);
}
