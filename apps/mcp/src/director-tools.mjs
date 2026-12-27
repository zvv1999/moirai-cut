import { z } from "zod";
import { id, request, respond, tool } from "./footage-tools.mjs";
import { readReferenceFile } from "./reference-file.mjs";
import { readProject } from "./project-file.mjs";
import { registerSpeechTools } from "./speech-sync.mjs";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { registerAuthoring } from "./authoring.mjs";
import { registerCapture } from "./capture.mjs";
import { registerTrackCompare } from "./track-compare.mjs";

const int = z.number().int().nonnegative();
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const title = z.string().trim().min(1).max(600);

function author(payload) {
	const executable = resolve(import.meta.dirname, "../../bin/moirai-footage");
	const path = existsSync(executable)
		? executable
		: resolve(import.meta.dirname, "../../../target/debug/moirai-footage");
	return new Promise((done, fail) => {
		const child = execFile(
			path,
			["--author"],
			{ timeout: 30000, maxBuffer: 16e6 },
			(error, stdout, stderr) => {
				if (error) return fail(Error(stderr.slice(-520) || error.message));
				try {
					done(JSON.parse(stdout));
				} catch (err) {
					fail(err);
				}
			},
		);
		child.stdin.on("error", fail);
		child.stdin.end(JSON.stringify(payload));
	});
}
// Compare frozen decisions, not the current catalogue. Historical releases
// and preview receipts have different identity and eligibility semantics.
export function compareSelection(preview, formal) {
	if (
		preview.run.input.mode !== "preview" ||
		formal.run.input.mode === "preview"
	)
		throw Error("需要一个预选任务和一个正式选镜任务");
	if (
		!preview.rule?.sha256 ||
		preview.rule.sha256 !== formal.rule?.sha256 ||
		preview.rule.id !== formal.rule.id ||
		preview.rule.revision !== formal.rule.revision ||
		JSON.stringify(preview.run.input.words ?? []) !==
			JSON.stringify(formal.run.input.words ?? [])
	)
		throw Error("请用同一规则版本及同一份词稿做对照");
	const pick = (run, key) => {
		const c = run.cuts.find((row) => row.key === key);
		if (!c)
			return {
				eligibility: "gap",
				reason: run.gaps.find((row) => row.key === key)?.reason ?? "无候选",
			};
		const raw = c.releaseId.startsWith("preview-");
		if (raw && run.input.mode !== "preview")
			throw Error("正式选镜不能引用未发布的原片预选");
		return {
			eligibility: raw
				? "raw-preview"
				: run.input.mode === "preview"
					? "review-only"
					: "published",
			shotId: c.shotId,
			sourceId: c.sourceId,
			releaseId: raw ? null : c.releaseId,
			reason: c.reason,
			locked: c.locked,
			startTicks: c.startTicks,
			durationTicks: c.durationTicks,
		};
	};
	return {
		rule: preview.run.input.rule,
		previewSkuHint: preview.run.input.reviewSourceProduct,
		productId: formal.run.input.productId,
		slots: preview.rule.content.slots.map((s) => ({
			key: s.key,
			query: s.query,
			claim: s.claim,
			preview: pick(preview.run, s.key),
			formal: pick(formal.run, s.key),
		})),
	};
}
export function registerDirectorTools(server) {
	registerSpeechTools(server);
	registerCapture(server);
	registerTrackCompare(server);
	tool(
		server,
		"moirai_compare_selection",
		"读取同一版本规则下的预选与正式任务，逐镜对照候选资格、依据、锁定和缺口。不会把预选镜头改成已发布素材。",
		{ libraryId: id, previewTask: id, formalTask: id },
		async ({ libraryId, previewTask, formalTask }) => {
			const [a, b] = await Promise.all(
				[previewTask, formalTask].map((k) =>
					request(libraryId, "productions/" + k),
				),
			);
			return respond(compareSelection(a, b));
		},
		true,
	);
	const pin = z.strictObject({ id, revision: int.positive() });
	const editorial = registerAuthoring(server, author, pin);
	tool(
		server,
		"moirai_retarget",
		"将固定品牌模板的节奏和已选文字样式、参数组件迁移到新 SKU。每镜提供新选镜意图，仅 save 时写入独立规则。用返回 pin、productId 和 reusable 创建制作任务，价格必须重新填写，旧媒体、授权和口播不会迁移。",
		{
			libraryId: id,
			name: title,
			brand: pin,
			productId: id,
			productRevision: int.positive(),
			reusable: z.array(pin).max(64).optional(),
			lines: z
				.array(
					z.strictObject({
						key: id,
						query: title,
						caption: title.optional(),
						claim: title.optional(),
					}),
				)
				.min(1)
				.max(500),
			save: z.boolean().optional(),
		},
		async ({ libraryId, ...body }) =>
			respond(await request(libraryId, "retarget", body)),
	);
	tool(
		server,
		"moirai_sound",
		"按原片摘要、真实解码信号或听审词检索分镜。画面上有动作不代表录音中有同类声音。",
		{
			libraryId: id,
			meaning: title.optional(),
			state: z
				.enum(["unknown", "signal", "absent", "silent", "empty"])
				.optional(),
			sha256: sha.optional(),
			limit: int.min(1).max(500).optional(),
			offset: int.optional(),
		},
		async ({ libraryId, ...q }) =>
			respond(await request(libraryId, "sound-search", q)),
		true,
	);
	tool(
		server,
		"moirai_sound_evidence",
		"为已听审而且有信号的原片时间段添加声音标签。须有可核实的听审回执。",
		{
			libraryId: id,
			sha256: sha,
			index: int,
			startTicks: int,
			endTicks: int,
			kind: z.enum(["speech", "music", "ambience", "effect"]),
			text: title,
			receipt: title,
		},
		async ({ libraryId, ...q }) =>
			respond(await request(libraryId, "sound-evidence", q)),
	);
	tool(
		server,
		"moirai_director",
		"将已核实的原片分镜和一个剪映工程转成内部试剪计划，保存独立规则与锁镜。原片摘要请来自已核实的本轮素材清单。完整交付使用包内 moirai compose。",
		{
			libraryId: id,
			requestId: id,
			name: title,
			sku: title,
			folders: z.array(title).min(1),
			sourceHashes: z.array(sha).min(1),
			path: title,
			baseTask: id.optional(),
			briefPin: pin.optional(),
			repairTask: id.optional(),
			replace: z.array(int.positive()).min(1).optional(),
			avoidLabels: z
				.record(z.string().regex(/^[1-9][0-9]*$/), z.array(title))
				.optional(),
			lockNumbers: z.array(int.min(1)).optional(),
			exclusions: z.array(sha).optional(),
			brief: title.optional(),
			decisions: z
				.array(
					z.strictObject({
						field: z.enum([
							"audio",
							"duration",
							"shots",
							"script",
							"style",
							"selection",
							"locks",
						]),
						source: z.enum(["user", "reference", "inferred", "default"]),
						actor: title.optional(),
						value: title,
						reason: title,
					}),
				)
				.max(100)
				.optional(),
			edits: z.record(z.string().regex(/^[1-9][0-9]*$/), title).optional(),
			script: z.array(title).optional(),
		},
		async ({ libraryId, path, ...q }) => {
			const d = await request(libraryId, "direct", {
				...q,
				draft: await readReferenceFile(path),
			});
			return respond({
				taskId: d.run.id,
				projectId: d.run.projectId,
				rule: d.run.input.rule,
				decisions: d.native.decisions,
				shots: d.native.origins.map(({ key, reason, receipt, locked }) => ({
					key,
					reason,
					receipt,
					locked,
				})),
				issues: d.native.issues,
			});
		},
	);
	tool(
		server,
		"moirai_brand",
		"统计原生工程或已显式拆镜的参考节奏。可保存为固定镜位模板，提炼叙事规则用 moirai_knowledge，替换 SKU 时不继承原商品事实、价格和声音授权。",
		{
			libraryId: id,
			title,
			projectIds: z.array(id).max(16).optional(),
			referenceVideoIds: z.array(id).max(16).optional(),
			editorial: editorial.optional(),
			save: z.boolean().optional(),
			opening: title.optional(),
			targetTicks: int.positive().optional(),
			script: z.string().max(8000).optional(),
			pronunciation: z.record(z.string().min(1), title).optional(),
		},
		async ({
			libraryId,
			projectIds = [],
			referenceVideoIds = [],
			save,
			...q
		}) => {
			const samples = [];
			for (const projectId of projectIds) {
				const project = await readProject({ projectId });
				const native = project.production?.native;
				if (!native) throw Error("工程 " + projectId + " 缺少可追溯的源定义");
				const tracks = project.scenes[0].tracks;
				const slots = tracks.main.elements.map((s) => {
					const key = project.production.bindings.find(
						(b) => b.elementId === s.id,
					)?.key;
					return {
						startTicks: s.startTime,
						durationTicks: s.duration,
						purpose: native.sections.find((t) => t.key === key)?.purpose ?? "",
					};
				});
				samples.push({
					origin: projectId,
					revision: project.revision,
					kind: "project",
					slots,
					audioKinds: [...new Set(native.audio.map((a) => a.kind))],
					textStyles: tracks.overlay
						.filter((t) => t.type === "text" && t.name !== "试剪标识")
						.flatMap((t) =>
							t.elements.slice(0, 1).map((e) => {
								const p = e.params;
								return {
									fontFamily: p.fontFamily,
									fontSize: p.fontSize,
									color: p.color,
									y: p["transform.positionY"],
								};
							}),
						),
				});
			}
			for (const sourceId of referenceVideoIds) {
				const { referenceId, slots, facts } = await request(
					libraryId,
					"references",
					{
						sourceId,
					},
				);
				samples.push({
					origin: referenceId,
					kind: "video",
					revision: facts.index,
					slots,
				});
			}
			const result = await author({ op: "brand", samples, ...q });
			if (referenceVideoIds.length)
				result.recipe.videoSources = samples
					.filter((s) => s.kind === "video")
					.map((s, i) => ({
						id: s.origin,
						sourceId: referenceVideoIds[i],
						revision: s.revision,
					}));
			if (save) {
				const { id, revision } = await request(libraryId, "creative", {
					baseRevision: 0,
					name: q.title,
					kind: "template",
					content: {
						slots: result.slots,
						notes: JSON.stringify(result.recipe),
					},
				});
				result.pin = { id, revision };
			}
			return respond(result);
		},
	);
	tool(
		server,
		"moirai_conform",
		"按完整字幕句选择可用口播区间。输出保留、舍弃句、音效和词时。跨 SKU 拒绝继承声音。",
		{
			libraryId: id,
			projectId: id,
			sku: title,
			targetTicks: int.positive(),
			trimIntro: z.boolean().optional(),
		},
		async ({ libraryId, projectId, ...q }) => {
			const project = await readProject({ projectId });
			const native = project.production?.native;
			if (!native) throw Error("未找到已核实的工程声音");
			const { run } = await request(
				libraryId,
				"productions/" + project.production.taskId,
			);
			if (run.projectId !== projectId) throw Error("制作来源不一致");
			return respond(await author({ op: "conform", native, ...q }));
		},
		true,
	);
}
