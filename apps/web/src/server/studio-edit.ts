import { randomUUID } from "node:crypto";
import { agentAnalysis } from "../../../../rust/agent-analysis.mjs";
import { sceneSoundState } from "../../../mcp/src/sound-document.mjs";
import { refreshDerivedMetadata } from "../../../mcp/src/document.mjs";

type Row = Record<string, unknown>;
function record(value: unknown): value is Row {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function list(value: unknown): Row[] {
	return Array.isArray(value) ? value.filter(record) : [];
}

// The caller supplies only an operation. Scene, locked identities, previous
// review state, revision and mutation ID are all owned by the project store.
export async function applyStudioEdit(document: Row, body: unknown) {
	if (!record(body) || typeof body.sceneId !== "string" || !record(body.edit))
		throw Error("请选择场景并提交单次编辑");
	const scenes = list(document.scenes);
	const scene = scenes.find((s) => s.id === body.sceneId);
	if (
		!scene ||
		scenes.filter((s) => s.id === scene.id).length !== 1 ||
		!Array.isArray(document.scenes) ||
		scenes.length !== document.scenes.length
	)
		throw Error("场景缺失或存在重名编号");
	const meta = document.studio;
	if (
		meta !== undefined &&
		(!record(meta) || meta.version !== 1 || !Array.isArray(meta.scenes))
	)
		throw Error("审片数据版本无法识别，请先升级编辑器");
	const reviews = record(meta) ? list(meta.scenes) : [];
	const prev = reviews.find((s) => s.sceneId === scene.id);
	if (
		record(meta) &&
		Array.isArray(meta.scenes) &&
		(reviews.length !== meta.scenes.length ||
			reviews.filter((s) => s.sceneId === scene.id).length > 1)
	)
		throw Error("审片数据不完整，停止回写");
	const production = record(document.production) ? document.production : {};
	const locked = list(production.bindings)
		.filter((x) => x.locked)
		.map((x) => x.elementId);
	if (Array.isArray(production.lockedLayers))
		locked.push(...production.lockedLayers);
	const now = new Date().toISOString();
	const result = await agentAnalysis<{
		scene: Row;
		studio: Row;
		changed: string[];
		span: [number, number] | null;
	}>({
		command: "studio_edit",
		scene,
		studio: sceneSoundState(prev, scene, production),
		locked,
		edit: body.edit,
		revision: document.revision,
		now,
		uid: randomUUID(),
	});
	if (result.scene.id !== scene.id || !record(result.studio))
		throw Error("编辑结果无效");
	const next = refreshDerivedMetadata({
		document: {
			...document,
			scenes: scenes.map((s) => (s === scene ? result.scene : s)),
		},
		now,
	});
	const state = { ...result.studio, sceneId: scene.id };
	const studio = {
		...(record(meta) ? meta : {}),
		version: 1,
		scenes: prev
			? reviews.map((s) => (s === prev ? state : s))
			: [...reviews, state],
	};
	return { next, studio, changed: result.changed, span: result.span };
}
