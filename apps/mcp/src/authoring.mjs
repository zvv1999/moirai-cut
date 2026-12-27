import { z } from "zod";
import { id, request, respond, tool } from "./footage-tools.mjs";

const title = z.string().trim().min(1).max(600);
const int = z.number().int().nonnegative();
const roles = z
	.string()
	.trim()
	.min(1)
	.max(14)
	.refine((s) => !["__proto__", "constructor", "prototype"].includes(s));
const framing = z.enum(["特写", "近景", "中景", "全景", "远景"]);
const voice = z.enum(["自然", "沉稳", "明快", "舒缓", "讲解", "对话"]);
const editorial = z.strictObject({
	approvedBy: id,
	evidence: id,
	opening: z.enum(["人物", "产品", "动作", "环境", "细节", "互动"]).optional(),
	framing: z.array(framing).min(1).max(500).optional(),
	voices: z.record(roles, voice).optional(),
	gapFrames: int.max(60).optional(),
	gain: z.number().min(0.1).max(2).optional(),
});
export async function planDialogue(
	{ libraryId, brand, sku, script, pronunciation, overrides },
	author,
) {
	const { asset } = await request(
		libraryId,
		"creative/" + brand.id + "/" + brand.revision,
	);
	if (asset.kind !== "template" || asset.revision !== brand.revision)
		throw Error("品牌模板版本错误");
	const recipe = JSON.parse(asset.content.notes);
	const defaults = recipe.editorial
		? editorial.parse(recipe.editorial)
		: undefined;
	const profile = { ...defaults, ...overrides };
	if (overrides?.voices)
		profile.voices = { ...defaults?.voices, ...overrides.voices };
	const input = asset.content.slots.map(({ startTicks, durationTicks }) => ({
		startTicks,
		durationTicks,
	}));
	const res = await author({
		op: "brand",
		script,
		pronunciation,
		samples: [
			{
				origin: brand.id,
				kind: "template",
				revision: brand.revision,
				slots: input,
			},
		],
	});
	if (!res.script.length) throw Error("缺少台词");
	const lines = res.script.map((s, i) => {
		const k = profile.framing?.length;
		const scale = k
			? profile.framing[
					Math.round((i * (k - 1)) / Math.max(1, res.script.length - 1))
				]
			: undefined;
		const style = Object.hasOwn(profile.voices ?? {}, s.role)
			? profile.voices[s.role]
			: "自然";
		return {
			...s,
			key: res.slots[i].key,
			voiceStyle: style,
			framing: scale,
			query: [!i && profile.opening, scale, s.display]
				.filter(Boolean)
				.join(" "),
			templateTicks: res.slots[i].durationTicks,
			needsRecording: true,
		};
	});
	return {
		brand,
		sku,
		profile,
		confirmed: defaults,
		overrides,
		lines,
		clock: 120000,
		requiresFresh: ["voice", "authorization", "claims", "product", "media"],
	};
}

export function registerAuthoring(server, author, pin) {
	tool(
		server,
		"moirai_brief",
		"按 Agent 轮次追加微调，保留各字段修改人、原因、来源与上次取值。read 读取指定版本，history 按 baseRevision 翻页。",
		{
			libraryId: id,
			action: z.enum(["read", "history", "record"]),
			id,
			sku: title.optional(),
			baseRevision: int.optional(),
			eventId: id.optional(),
			actor: title.optional(),
			source: z.enum(["user", "reference", "inferred", "default"]).optional(),
			evidence: title.optional(),
			reason: title.optional(),
			changes: z.record(id, title).optional(),
		},
		async ({ libraryId, ...q }) =>
			respond(await request(libraryId, "briefs", q)),
	);
	tool(
		server,
		"moirai_dialogue",
		"用固定版品牌模板解析新脚本，每行一个角色，保留原文和词典读音。只继承已确认的通用偏好。逐句返回新录音需求，不触发计费。",
		{
			libraryId: id,
			brand: pin,
			sku: title,
			script: z.string().trim().min(1).max(8000),
			pronunciation: z.record(title, title).optional(),
			overrides: editorial.optional(),
		},
		async (q) => respond(await planDialogue(q, author)),
		true,
	);
	return editorial;
}
