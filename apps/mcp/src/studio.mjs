import { z } from "zod";
import { id, request, respond, tool } from "./footage-tools.mjs";
const count = z.number().int().nonnegative();
const pin = z.strictObject({ id, revision: count.positive() });
const edit = {
	key: id,
	query: z.string().optional(),
	purpose: z.string().optional(),
	caption: z.string().optional(),
	durationTicks: count.positive().optional(),
	locked: z.boolean().optional(),
};
export function registerStudio(server) {
	tool(
		server,
		"moirai_rule",
		"固定镜位模板和复刻指令。可迁移规则请使用 moirai_knowledge。extract 只读指定参考，capture 保存主轨。history 读版本。对话修改按镜头 key 调 patch，preview 预览，携 base 和原因保存，restore 新增回退版本。返回的 pin 可交 moirai_plan。sequence 按已发布分镜顺序生成主工程制作任务。",
		{
			libraryId: id,
			action: z.enum([
				"capture",
				"extract",
				"patch",
				"restore",
				"history",
				"sequence",
			]),
			name: z.string().optional(),
			id: id.optional(),
			reference: z
				.strictObject({
					draft: z.record(z.string(), z.unknown()).optional(),
					sourceId: id.optional(),
					track: count.optional(),
				})
				.optional(),
			projectId: id.optional(),
			slots: z
				.array(
					z.strictObject({
						...edit,
						startTicks: count,
						durationTicks: count.positive(),
					}),
				)
				.optional(),
			changes: z.array(z.strictObject(edit)).optional(),
			base: pin.optional(),
			revision: count.optional(),
			reason: z.string().optional(),
			preview: z.boolean().optional(),
			requestId: id.optional(),
			productId: z.string().optional(),
			releaseIds: z.array(id).optional(),
		},
		async ({ libraryId, ...args }) =>
			respond(await request(libraryId, "studio-rules", args)),
	);
	tool(
		server,
		"moirai_tasks",
		"统一查询制作、生成和 Agent 任务。按 kind、id、baseRevision 暂停、恢复或取消。恢复只放行调度，继续执行原 auto 工单。open 和 checkpoint 供本机执行器记录进度，不授予发布或付费权限。",
		{
			libraryId: id,
			action: z.enum([
				"list",
				"read",
				"pause",
				"resume",
				"cancel",
				"open",
				"checkpoint",
			]),
			kind: z.enum(["work", "job", "production"]).optional(),
			id: id.optional(),
			baseRevision: count.optional(),
			inputHash: z.string().optional(),
			name: z.string().optional(),
			sku: z.string().optional(),
			stage: id.optional(),
			inFlight: count.optional(),
			pending: count.optional(),
			job: id.optional(),
			node: id.optional(),
			round: count.optional(),
			runs: z.array(id).optional(),
		},
		async ({ libraryId, ...args }) =>
			respond(await request(libraryId, "studio-tasks", args)),
	);
}
