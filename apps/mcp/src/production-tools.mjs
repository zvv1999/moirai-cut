import { z } from "zod";
import { id, request, respond, tool, localOrigin } from "./footage-tools.mjs";
import { readReferenceFile } from "./reference-file.mjs";
import { exportInEditor } from "./production-browser.mjs";
const revision = z.number().int().min(1),
	ticks = z.number().int().nonnegative();
const pin = z.strictObject({ id, revision });
const label = z.string().trim().min(1);
const common = { libraryId: id };
const shot = z.strictObject({
	key: id,
	startTicks: ticks,
	durationTicks: revision,
	caption: z.string().optional(),
	query: z.string().optional(),
	purpose: z.string().optional(),
	claim: z.string().optional(),
	locked: z.boolean().optional(),
});
const run = { ...common, taskId: id, baseRevision: revision };
const assets = z.strictObject({
	slots: z.array(shot).max(500).optional(),
	referenceId: z.string().optional(),
	derivation: z.strictObject({ pin, target: z.record(z.string(), z.unknown()) }).optional(),
	notes: z.string().optional(),
	style: z
		.strictObject({
			font: label,
			fontSha256: z.string().optional(),
			fallback: z.string().optional(),
			size: revision,
			y: z.number().int(),
			color: label,
		})
		.nullish(),
	component: z
		.strictObject({
			kind: z.enum(["layer", "price", "text"]),
			parameter: id,
			sourceRef: z.string().optional(),
			renderedReleaseId: z.string().optional(),
		})
		.nullish(),
	grant: z
		.strictObject({
			assetRef: id,
			scope: id,
			authorizationRef: id,
			expiresAt: revision,
		})
		.nullish(),
});
export function registerProductionTools(server) {
    tool(server,"moirai_knowledge","工程证据、可移植剪辑规则与脚本编排。inspect 返回工程事实，distill 关联证据，tune 按修订号微调，apply 生成新时间线，select 校验目标商品与选镜。只有 save=true 持久化。",
        {...common,action:z.enum(["inspect","observations","distill","read","tune","import","apply","select","check"]),name:label.optional(),pin:pin.optional(),save:z.boolean().optional(),payload:z.record(z.string(),z.unknown()).optional()},
        async ({libraryId,action,name,pin,save,payload})=>respond(await request(libraryId,"knowledge",{...payload,action,name,pin,save})));

	tool(
		server,
		"moirai_reference",
		"工程文件优先，只读用户指定的剪映 JSON、草稿目录、ZIP、JYPACK。openOfficial 仅在获准时请求官方剪映打开不可读的 JYPACK。独立参考视频只能显式指定已拆镜 sourceId。返回工程事实和槽位，不能假设创作意图。",
		{
			...common,
			path: label.optional(),
			openOfficial: z.boolean().optional(),
			sourceId: id.optional(),
			track: ticks.optional(),
		},
		async ({ libraryId, path, openOfficial, sourceId, track }) => {
			if (Boolean(path) === Boolean(sourceId))
				throw Error("请指定一个工程或参考视频");
			const payload = path
				? { draft: await readReferenceFile(path, { openOfficial }), track }
				: { sourceId };
			const { facts, ...v } = await request(libraryId, "references", payload);
			return respond({
				...v,
				kind: facts.kind,
				...(facts.kind === "video"
					? {
							sourceId: facts.sourceId,
							indexRevision: facts.index,
							engine: facts.engine,
							cuts: facts.cuts,
							sourceTicks: facts.cuts.at(-1)?.endTicks,
						}
					: {}),
				track: facts.track,
				sha256: facts.sha256,
				tracks: facts.tracks?.map((t) => ({
					index: t.index,
					kind: t.kind,
					count: t.segments.length,
				})),
			});
		},
	);
	tool(
		server,
		"moirai_creative",
		"directory=true 查全部创作资产版本、参考、字体、动效和工程使用记录。传入 pin 可读取固定版本与依据。独立规则的 policy 和 basis 分开返回。",
		{ ...common, pin: pin.optional(), directory: z.boolean().optional() },
		async ({ libraryId, pin, directory }) =>
			respond(
				await request(
					libraryId,
					directory
						? "asset-directory"
						: pin
							? "creative/" + pin.id + "/" + pin.revision
							: "creative",
				),
			),
		true,
	);
	tool(
		server,
		"moirai_save_creative",
		"保存固定镜位模板、文字样式、组件、已授权音色或媒体权限。新建 baseRevision=0。按用户对话微调时先读取版本，保留未修改字段，沿用 id 并带旧版本号。口播、补镜按已有授权记录，不接收密钥。",
		{
			...common,
			id: id.optional(),
			baseRevision: ticks,
			name: label,
			kind: z.enum([
				"rule",
				"template",
				"style",
				"component",
				"voice",
				"rights",
			]),
			content: assets,
		},
		async ({ libraryId, ...payload }) =>
			respond(await request(libraryId, "creative", payload)),
	);
	tool(
		server,
		"moirai_estimate",
		"估算文案朗读秒数与主时间线时长。实际对齐以录音为准。",
		{
			...common,
			text: label,
			pace: z.enum(["slow", "normal", "fast"]).optional(),
		},
		async ({ libraryId, ...body }) =>
			respond(await request(libraryId, "speech-estimate", body)),
	);
	tool(
		server,
		"moirai_plan",
		"从发布素材创建制作任务。时间单位为每秒 120000 ticks。重复调用沿用 requestId。有缺口先确认补镜。variation 用基础任务和从 1 开始的锁镜序号。script 使用槽位文案或有依据的对齐字词。没有明确许可禁止混用 SKU、重复镜头或付费生成。",
		{
			...common,
			requestId: id,
			name: label,
			mode: z.enum(["reference", "variation", "script", "preview"]),
			reviewSourceProduct: label.optional(),
			rule: pin,
			assets: z.array(pin).optional(),
			productId: id.optional(),
			scope: id.optional(),
			baseTask: id.optional(),
			lockNumbers: z.array(revision).optional(),
			allowRepeat: z.boolean().optional(),
			contextKeys: z.array(id).max(500).optional(),
			choices: z.record(id, id).optional(),
			sourceOffsets: z.record(id, ticks).optional(),
			sourceDurations: z.record(id, revision).optional(),
			phraseCaptions: z.boolean().optional(),
			parameters: z.record(id, label).optional(),
			words: z
				.array(
					z.strictObject({
						key: id,
						text: label,
						startTicks: ticks,
						endTicks: revision,
					}),
				)
				.optional(),
		},
		async ({ libraryId, ...body }) =>
			respond(await request(libraryId, "productions", body)),
	);
	tool(
		server,
		"moirai_productions",
		"usage=true 反查采用区间、规则版本与投放反馈，可传 shotId。传 taskId 获取计划、缺口、绑定版本、外部调用引用与交付记录。",
		{
			...common,
			taskId: id.optional(),
			usage: z.boolean().optional(),
			shotId: id.optional(),
		},
		async ({ libraryId, taskId, usage, shotId }) =>
			respond(
				await request(
					libraryId,
					usage || shotId
						? "usage?" +
								new URLSearchParams({
									...(taskId && { taskId }),
									...(shotId && { shotId }),
								})
						: taskId
							? "productions/" + taskId
							: "productions",
				),
			),
		true,
	);
	tool(
		server,
		"moirai_production_update",
		"任务暂停、恢复、取消或登记外部执行与投放反馈。只记录有凭据的结果，不调用付费服务。外部任务不确定时查原 jobRef。",
		{
			...run,
			action: z.discriminatedUnion("event", [
				z.strictObject({ event: z.enum(["pause", "resume", "cancel"]) }),
				z.strictObject({
					event: z.literal("feedback"),
					creativeId: id,
					note: label,
					metrics: z.record(id, z.number()).optional(),
					campaign: z
						.strictObject({
							channel: label,
							from: ticks,
							to: ticks,
							projectRevision: ticks,
						})
						.optional(),
				}),
				z.strictObject({
					event: z.literal("external"),
					task: z.strictObject({
						step: id,
						providerRef: id,
						jobRef: id,
						state: z.enum([
							"submitted",
							"running",
							"unknown",
							"done",
							"failed",
						]),
						costState: z.enum([
							"free",
							"pending",
							"unknown",
							"charged",
							"refunded",
						]),
						outputRef: id.optional(),
					}),
				}),
			]),
		},
		async ({ libraryId, taskId, baseRevision, action }) =>
			respond(
				await request(libraryId, "productions/" + taskId, {
					baseRevision,
					...action,
				}),
			),
	);
	tool(
		server,
		"moirai_assemble",
		"把已选定的计划装配为 Moirai 原生可编辑工程。重复调用不覆盖人工调整。",
		{ ...run },
		async ({ libraryId, ...data }) => {
			const r = await fetch(localOrigin() + "/api/production", {
				method: "POST",
				redirect: "error",
				headers: {
					"x-requested-with": "moirai-footage",
					"x-footage-library": libraryId,
					"content-type": "application/json",
				},
				body: JSON.stringify(data),
			});
			if (!r.ok) throw Error((await r.text()).slice(0, 500));
			const result = await r.json();
			return respond({
				...result,
				editorUrl: localOrigin() + "/editor/" + result.projectId,
			});
		},
	);
	tool(
		server,
		"moirai_deliver",
		"在临时本机 Chrome 实例内通过 Moirai 编辑器导出同版 MP4 与剪映 ZIP，记录兼容性提示。先检查已交付记录，已有结果直接复用。不会安装或打开剪映。",
		{ ...run, projectId: id, projectRevision: revision },
		async (input) => {
			const { run } = await request(
				input.libraryId,
				"productions/" + input.taskId,
			);
			if (
				run.revision !== input.baseRevision ||
				run.projectId !== input.projectId
			)
				throw Error("任务已变更");
			if (run.delivery?.projectRevision === input.projectRevision)
				return respond({ reused: true, delivery: run.delivery });
			if (process.env.MOIRAI_DESKTOP_RENDER === "1")
				return respond(
					await request(
						input.libraryId,
						"productions/" + input.taskId + "/render",
						{
							baseRevision: input.baseRevision,
							projectRevision: input.projectRevision,
						},
					),
				);
			return respond(await exportInEditor(input));
		},
	);
}
