import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { id, importVideos, request, respond, tool } from "./footage-tools.mjs";
const name = z.string().trim().min(1);
const nat = z.number().int().nonnegative();
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const common = { libraryId: id };
const pin = z.strictObject({ id, revision: nat.min(1) });
const entry = z.strictObject({ shotId: id, key: sha });
const reading = z.strictObject({
	id: name,
	subject: name,
	action: name,
	scene: name,
	camera: name,
	text: z.string(),
	frame: nat.min(1).max(4),
	evidence: name,
	intent: name,
	role: z.enum(["开场", "展示", "过程", "证明", "收尾", "过渡"]),
	terms: z.array(name).min(1).max(24),
	before: name,
	after: name,
	replace: name,
	avoid: z.array(name).min(1).max(24),
	skuCue: z.string(),
	quality: nat.max(100),
	tags: z.array(name).optional(),
});
const section = z.strictObject({
	key: id,
	purpose: name,
	query: z.string(),
	claim: z.string().optional(),
	words: z
		.array(z.strictObject({ markup: name, startTicks: nat, endTicks: nat }))
		.min(1),
});
const card = z.strictObject({
	key: id,
	kind: z.enum(["text", "price"]),
	text: name,
	first: nat,
	last: nat,
});
export function registerSemanticTools(server) {
	tool(
		server,
		"moirai_semantic_queue",
		"已建分镜的跨项目理解缓存。默认只返回未处理的内容哈希和区间。新片先拆镜并保存观察或完成直接上传。取一批后按 key 在当前 Agent 会话分给子任务，提交后从 offset 0 再取。",
		{
			...common,
			includeDone: z.boolean().optional(),
			sourceId: id.optional(),
			offset: nat.optional(),
			limit: nat.min(1).max(100).optional(),
		},
		async ({ libraryId, ...args }) =>
			respond(
				await request(libraryId, "semantics?" + new URLSearchParams(args)),
			),
		true,
	);
	tool(
		server,
		"moirai_semantic_frames",
		"按传入顺序返回每条分镜 4 帧横排证据。先整体通看再逐镜核实，需要细查用 media_study。每张图对应 rows 同序的一行。",
		{ ...common, rows: z.array(entry).min(1).max(8) },
		async ({ libraryId, rows }) => {
			const images = [];
			for (const { shotId, key } of rows)
				images.push(
					await request(
						libraryId,
						"semantics/" + shotId + "/" + key,
						undefined,
						{ image: true },
					),
				);
			return respond({ rows, positions: [0.1, 0.35, 0.65, 0.9] }, ...images);
		},
		true,
	);
	tool(
		server,
		"moirai_semantic_save",
		"保存 Agent 观察和组接建议。编号取自图，frame 为 1-4，区分可见事实、使用意图、禁用推断。tags 只用词典原文。skuCue 仅为线索，不能代替商品归属审核。",
		{
			...common,
			dictionaryId: sha,
			analysis: name,
			timeline: name,
			rows: z
				.array(entry.extend({ baseRevision: nat, reading }))
				.min(1)
				.max(100),
		},
		async ({ libraryId, ...data }) =>
			respond(await request(libraryId, "semantics", data)),
	);
	tool(
		server,
		"moirai_semantic_report",
		"读取整组分析、时间线及对应的不可变观察快照。",
		{ ...common, reportId: sha },
		async ({ libraryId, reportId }) =>
			respond(await request(libraryId, "semantic-reports/" + reportId)),
		true,
	);
	tool(
		server,
		"moirai_script",
		"按段保存可选镜的版本化规则。每秒 120000 ticks。words.markup 可用 <显示字|读音>，卡片第一和最后词从 0 开始。修改时间时全文提交并带原编号、版本。保留朗读稿，零合成调用。",
		{
			...common,
			id: id.optional(),
			baseRevision: nat,
			name,
			fps: nat.min(1).max(120),
			sections: z.array(section).min(1).max(500),
			cards: z.array(card).optional(),
		},
		async ({ libraryId, ...data }) =>
			respond(await request(libraryId, "scripts", data)),
	);
	tool(
		server,
		"moirai_font",
		"用户有权使用的单个 TTF/OTF 文件入库并绑定文字样式，记录备用字体及使用依据。",
		{
			...common,
			path: name,
			name,
			id: id.optional(),
			baseRevision: nat,
			fallback: name,
			rightsRef: id,
			size: nat.min(6).max(400),
			color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
			y: z.number().int().min(-8192).max(8192),
		},
		async ({
			libraryId,
			path,
			name,
			id,
			baseRevision,
			fallback,
			rightsRef,
			size,
			color,
			y,
		}) => {
			const file = await lstat(path);
			if (!isAbsolute(path) || !file.isFile() || file.size > 33554432)
				throw Error("请使用授权目录内不超过 32 MiB 的字体文件");
			const bytes = await readFile(path),
				fontSha256 = createHash("sha256").update(bytes).digest("hex");
			const font = await request(libraryId, "fonts/" + fontSha256, bytes, {
				stream: true,
			});
			return respond(
				await request(libraryId, "creative", {
					name,
					id,
					baseRevision,
					kind: "style",
					content: {
						notes: rightsRef,
						style: { font: font.family, fontSha256, fallback, size, color, y },
					},
				}),
			);
		},
	);
	tool(
		server,
		"moirai_derivations",
		"查询派生产物、上游变更和当前入库状态。",
		common,
		async ({ libraryId }) => respond(await request(libraryId, "derivations")),
		true,
	);
	tool(
		server,
		"moirai_ingest_result",
		"仅接收已完成的本地视频，登记生成或渲染依赖、授权依据、用量及真实产物，回到入库审核。不调用生成服务。",
		{
			...common,
			path: name,
			product: name,
			origin: z.enum(["render", "generated"]),
			producer: id,
			version: name,
			jobRef: id,
			promptSha256: sha,
			rightsRef: id,
			inputs: z.array(pin),
			sources: z.array(id),
			costMicros: nat.optional(),
			currency: z
				.string()
				.regex(/^[A-Z]{3}$/)
				.optional(),
		},
		async ({ libraryId, path, product, ...data }) => {
			if (
				!isAbsolute(path) ||
				!(await lstat(path)).isFile() ||
				!/\.(mp4|mov|mkv|m4v|webm)$/i.test(path) ||
				!(data.sources.length + data.inputs.length)
			)
				throw Error("需要成片绝对路径及依赖");
			const h = createHash("sha256");
			for await (const chunk of createReadStream(path)) h.update(chunk);
			const outputSha256 = h.digest("hex");
			const { items } = await importVideos({
				libraryId,
				path,
				product,
				batch: "派生-" + data.jobRef,
				limit: 1,
			});
			if (!items[0]?.sourceId) throw Error(items[0]?.error ?? "没有回库结果");
			return respond(
				await request(libraryId, "derivations", {
					...data,
					outputId: items[0].sourceId,
					outputSha256,
				}),
			);
		},
	);
}
