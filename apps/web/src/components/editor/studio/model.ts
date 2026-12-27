import type { MediaAsset } from "@/media/types";

export type Row = Record<string, unknown>;
export type Edit = Row & {
	op: string;
	id?: string;
	members?: string[];
	values?: Row;
};
export type Apply = (edit: Edit) => Promise<boolean>;
export type Section = {
	key: string;
	startTicks: number;
	durationTicks: number;
	caption?: string;
	purpose?: string;
	words?: {
		text: string;
		startTicks: number;
		endTicks: number;
		source?: string;
		confidence?: number;
	}[];
};
export type Card = {
	id: string;
	name: string;
	type: string;
	params?: Row;
	startTime: number;
	duration: number;
	trimStart?: number;
	mediaId?: string;
	animations?: Row;
	retime?: Row;
	compound?: Row;
	transitionIn?: Row;
	groupId?: string;
	linkGroupId?: string;
	hidden?: boolean;
};
export type Track = {
	id: string;
	name: string;
	locked?: boolean;
	hidden?: boolean;
	muted?: boolean;
	elements: Card[];
};
export type Clip = Card & {
	trackId: string;
	trackName: string;
	readOnly?: string;
	media?: MediaAsset;
	slot?: string;
	releaseId?: string;
	muted?: boolean;
};
export type Comment = {
	id: string;
	tick: number;
	revision: number;
	text: string;
	at: { id: string; name: string; mediaId?: string; text?: string }[];
	resolved: boolean;
	checkedRevision?: number;
};
export type Review = {
	sceneId: string;
	anchors?: {
		id: string;
		key: string;
		tick: number;
		offsets: Record<string, number>;
	}[];
	styles?: { id: string; members: string[]; values: Row }[];
	comments?: Comment[];
	names?: Record<string, string>;
};
export type Scene = {
	id: string;
	tracks: { main: Track; overlay: Track[]; audio: Track[] };
	bookmarks?: { time: number; name?: string }[];
};
export type Native = {
	title?: string;
	brief?: unknown;
	sections?: Section[];
	origins?: { key: string; source: unknown; reason: unknown }[];
	issues?: unknown[];
	audio?: {
		kind: string;
		startTicks: number;
		durationTicks: number;
		sha256?: string;
		text?: string;
	}[];
	outputs?: unknown[];
	recipe?: unknown;
	reference?: unknown;
};
export type Project = {
	revision: number;
	metadata: { id: string; name: string; duration: number };
	scenes: Scene[];
	studio?: { scenes: Review[] };
	production?: {
		taskId?: string;
		rule?: { id: string; revision: number };
		assets?: unknown[];
		native?: Native;
		lockedLayers?: string[];
		bindings?: {
			key: string;
			locked?: boolean;
			elementId: string;
			releaseId: string;
		}[];
	};
};
export const rate = 120000;
export const stamp = (tick: number) =>
	Number.isFinite(tick)
		? (tick / rate).toFixed(3).replace(/0$/, "") + "s"
		: "—";
export const activeAt = (c: Card, t: number) =>
	c.startTime <= t && t < c.startTime + c.duration;
export const reviewOf = (d: Project, sceneId: string): Review =>
	d.studio?.scenes?.find((s) => s.sceneId === sceneId) ?? { sceneId };
export const show = (value: unknown) =>
	typeof value === "string" ? value : JSON.stringify(value, null, 2);
export function rowsOf(
	d: Project,
	sceneId: string,
	media: MediaAsset[] = [],
): Clip[] {
	const tracks = d.scenes.find((s) => s.id === sceneId)?.tracks;
	if (!tracks) return [];
	const assets = new Map(media.map((m) => [m.id, m]));
	const bindings = d.production?.bindings ?? [];
	return [...tracks.overlay, tracks.main, ...tracks.audio].flatMap((t) =>
		t.elements.map((e) => {
			const link = bindings.find(
				(b) => e.id === b.elementId || e.id === "title-" + b.elementId,
			);
			const locked =
				t.locked ||
				d.production?.lockedLayers?.includes(e.id) ||
				(link?.locked && e.id === link.elementId);
			const readOnly = locked
				? "对象或轨道已锁定"
				: Object.keys(e.animations ?? {}).length
					? "含关键帧，请在主时间线上调整"
					: e.compound || e.transitionIn || e.groupId || e.linkGroupId
						? "复合片段、转场或成组对象请在主时间线上调整"
						: ![
									"audio",
									"video",
									"text",
									"image",
									"sticker",
									"graphic",
							  ].includes(e.type)
							? "该组件没有独立可写参数"
							: undefined;
			return {
				...e,
				trackId: t.id,
				trackName: t.name,
				readOnly,
				hidden: t.hidden || e.hidden,
				muted: t.muted || e.params?.muted === true,
				media: assets.get(e.mediaId ?? ""),
				slot: link?.key,
				releaseId: link?.releaseId,
			};
		}),
	);
}
const same = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);
// A fresh version always requires confirmation. Reapply only an operation
// whose input fields and dependencies have not changed in the new document.
export function canReapply(
	before: Project,
	after: Project,
	sceneId: string,
	edit: Edit,
) {
	const a = reviewOf(before, sceneId),
		b = reviewOf(after, sceneId);
	if (!same(before.production, after.production)) return false;
	if (edit.op === "comment") return same(before.scenes, after.scenes);
	if (edit.op === "alias" && edit.id)
		return a.names?.[edit.id] === b.names?.[edit.id];
	if (["resolve", "editComment", "removeComment"].includes(edit.op))
		return same(
			a.comments?.find((c) => c.id === edit.id),
			b.comments?.find((c) => c.id === edit.id),
		);
	if (!same(a.anchors, b.anchors) || !same(a.styles, b.styles)) return false;
	const old = rowsOf(before, sceneId),
		next = rowsOf(after, sceneId);
	return [edit.id, ...(edit.members ?? [])].every((id) => {
		const x = old.find((e) => e.id === id),
			y = next.find((e) => e.id === id);
		if (
			!x ||
			!y ||
			x.type !== y.type ||
			x.mediaId !== y.mediaId ||
			x.trackId !== y.trackId ||
			y.readOnly
		)
			return false;
		if (edit.op === "params" && edit.values)
			return Object.keys(edit.values).every((k) =>
				same(x.params?.[k], y.params?.[k]),
			);
		if (edit.op === "rename") return x.name === y.name;
		return (
			["time", "detach"].includes(edit.op) &&
			same(
				{ ...x, params: null, name: null },
				{ ...y, params: null, name: null },
			)
		);
	});
}
