import { execFile } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, basename } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { id, request, tool, respond, importVideos } from "./footage-tools.mjs";
const run = promisify(execFile);

export async function migrate({
	libraryId,
	database,
	archive,
	product,
	originals,
}) {
	const dir = await mkdtemp(join(tmpdir(), "moirai-history-"));
	try {
		const args = [
			"-I",
			fileURLToPath(new URL("./work-library.py", import.meta.url)),
			database,
			...(originals
				? ["--verify-originals", originals, dir]
				: archive
					? [archive, dir]
					: []),
		];
		const { stdout } = await run(
			process.platform === "win32" ? "python" : "python3",
			args,
			{
				timeout: originals ? 1700000 : 150000,
				maxBuffer: 32 * 1024 * 1024,
				encoding: "utf8",
				windowsHide: true,
			},
		);
		const { rows, items, files, names, samples, unmatched } =
			JSON.parse(stdout);
		let added = 0,
			reused = 0;
		for (let i = 0; i < rows.length; i += 1000) {
			const part = await request(
				libraryId,
				"work-memory",
				rows.slice(i, i + 1000),
			);
			added += part.added;
			reused += part.reused;
		}
		if (originals) {
			let linked = 0,
				retained = 0,
				batch = [],
				size = 0;
			const flush = async () => {
				if (!batch.length) return;
				const saved = await request(libraryId, "work-archive", batch);
				linked += saved.linked;
				retained += saved.reused;
				size = 0;
				batch = [];
			};
			for (const { mediaSha256, receiptId, cardSha256 } of rows) {
				if (!/^[a-f0-9]{64}$/.test(cardSha256)) throw Error("无效证据图摘要");
				const card = (await readFile(join(dir, cardSha256 + ".jpg"))).toString(
					"base64",
				);
				if (size + card.length > 800000 || batch.length >= 12) await flush();
				batch.push({
					sha256: mediaSha256,
					sampleTicks: samples[receiptId],
					file: names[mediaSha256],
					receiptId,
					card,
				});
				size += card.length;
			}
			await flush();
			return {
				files,
				unique: Object.keys(names).length,
				unmatched,
				added,
				reused,
				linked,
				retained,
			};
		}
		for (const f of items) {
			if (f.unmatched) continue;
			if (basename(f.file) !== f.file) throw Error("无效归档名称");
			const { items: files } = await importVideos({
				libraryId,
				path: join(dir, f.file),
				product,
				batch: "Agent 历史工程",
			});
			Object.assign(f, files[0]);
			if (f.sourceId)
				Object.assign(
					f,
					await request(
						libraryId,
						"sources/" + f.sourceId + "/work-memory",
						{},
					),
				);
		}
		return {
			added,
			reused,
			items,
			inventory: await request(libraryId, "work-memory"),
		};
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
export function registerHistoryTools(server) {
	tool(
		server,
		"moirai_archive_link",
		"只读指定目录原片，按 SHA 校验历史 Agent 证据和时间区间，保存静态证据和相对文件名到当前库。不会复制整盘或发布。",
		{
			libraryId: id,
			database: z.string().min(1),
			originals: z.string().min(1),
		},
		async (args) => respond(await migrate(args)),
	);
	tool(
		server,
		"moirai_archive",
		"检索外置盘索引。目录名只用作过滤，候选尚未过审，不能直接作为选镜发布版本。",
		{
			libraryId: id,
			meaning: z.string().optional(),
			folder: z.string().optional(),
			pendingOnly: z.boolean().optional(),
			limit: z.number().int().min(1).max(100).optional(),
			offset: z.number().int().nonnegative().optional(),
		},
		async ({ libraryId, ...q }) =>
			respond(
				await request(libraryId, "work-archive?" + new URLSearchParams(q)),
			),
		true,
	);
	tool(
		server,
		"moirai_archive_shortlist",
		"从原片索引对 1 至 32 个镜头逐段语义选材。durationTicks 按每秒 120000 计，folder 可限定拍摄组。同一原片只用一次。按原片时轴返回候选和缺口，只供复核，不能认定 SKU 或发布。",
		{
			libraryId: id,
			folder: z.string().optional(),
			slots: z
				.array(
					z.strictObject({
						query: z.string().trim().min(1).max(1600),
						durationTicks: z.number().int().min(1).max(432000000),
					}),
				)
				.min(1)
				.max(32),
		},
		async ({ libraryId, ...body }) =>
			respond(await request(libraryId, "work-archive/shortlist", body)),
		true,
	);
	const sha = z.string().regex(/^[a-f0-9]{64}$/);
	tool(
		server,
		"moirai_archive_frames",
		"按顺序取回经验证的三帧原片证据图。",
		{ libraryId: id, keys: z.array(sha).min(1).max(8) },
		async ({ libraryId, keys }) => {
			const images = [];
			for (const key of keys)
				images.push(
					await request(libraryId, "work-archive/cards/" + key, undefined, {
						image: true,
						digest: key,
					}),
				);
			return respond({ keys }, ...images);
		},
		true,
	);
	const term = z.string().trim().min(1);
	tool(
		server,
		"moirai_archive_save",
		"按图片证据保存 Agent 的原片语义复核。frame 是第 1 至 3 帧，文字看不清用空串。遇到多商品或证据不足不确认 SKU。",
		{
			libraryId: id,
			rows: z
				.array(
					z.strictObject({
						receiptId: sha,
						cardSha256: sha,
						baseRevision: z.number().int().nonnegative(),
						reading: z.strictObject({
							action: term,
							text: z.string(),
							frame: z.number().int().min(1).max(3),
							intent: term,
							role: z.enum(["开场", "展示", "过程", "证明", "过渡", "收尾"]),
							terms: z.array(term).min(1).max(16),
						}),
					}),
				)
				.min(1)
				.max(100),
		},
		async ({ libraryId, rows }) =>
			respond(await request(libraryId, "work-archive/readings", rows)),
	);
	tool(
		server,
		"moirai_import_work",
		"从指定的 Agent SQLite 只读迁移已校验的历史画面标注。可指定一个含 remix.json 的素材 ZIP，按原片摘要、实际区间和媒体 SHA 关联待审核分镜。产品提示不代表认定商品。",
		{
			libraryId: id,
			database: z.string(),
			archive: z.string().optional(),
			product: z.string().optional(),
		},
		async (args) => respond(await migrate(args)),
	);
	tool(
		server,
		"moirai_reuse_work",
		"当前原片按 SHA 关联历史 Agent 识别，复用已有证据。matched=0 或未覆盖的片段才需要再次看图。",
		{ libraryId: id, sourceId: id },
		async ({ libraryId, sourceId }) =>
			respond(
				await request(libraryId, "sources/" + sourceId + "/work-memory", {}),
			),
	);
}
