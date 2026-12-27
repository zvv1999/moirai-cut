// File-only comparison. Never inspect a rendered preview to fill missing tracks.
import { createHash } from "node:crypto";
import { z } from "zod";
import { tool, respond } from "./footage-tools.mjs";
import { readReferenceFile } from "./reference-file.mjs";

const hash = (x) =>
	createHash("sha256")
		.update(JSON.stringify(x ?? null))
		.digest("hex");
function extract(doc) {
	const mats = new Map(),
		tracks = [];
	for (const [group, rows] of Object.entries(doc.materials ?? {})) {
		if (!Array.isArray(rows)) continue;
		for (const x of rows) {
			if (!x.id) continue;
			const { id, path, content, ...params } = x;
			const file = path?.split(/[\\/]/).at(-1);
			const bytes = Object.hasOwn(doc._packedHashes ?? {}, file)
				? doc._packedHashes[file]
				: undefined;
			mats.set(id, {
				group,
				kind: x.type,
				file,
				bytes,
				content: content ? hash(content) : null,
				attributes: hash(params),
				identity:
					bytes ??
					hash([
						group,
						x.type,
						x.material_id || x.local_material_id,
						path?.split(/[\\/]/).at(-1),
						content,
					]),
			});
		}
	}
	const count = new Map();
	for (const track of doc.tracks) {
		const { type, segments, id, ...state } = track;
		const index = count.get(type) ?? 0;
		if (!Array.isArray(segments)) throw Error("轨道缺少可读片段");
		count.set(type, index + 1);
		tracks.push({
			key: type + "-" + index,
			kind: type,
			trackState: hash(state),
			segments: segments.map((seg) => {
				const {
					target_timerange: t,
					source_timerange: from,
					material_id: resource,
					extra_material_refs: refs = [],
					id,
					...properties
				} = seg;
				if (
					!Number.isSafeInteger(t?.duration) ||
					t.duration <= 0 ||
					!Number.isSafeInteger(t.start ?? 0) ||
					(t.start ?? 0) < 0
				)
					throw Error("存在无效的时间范围");
				return {
					start: t.start ?? 0,
					duration: t.duration,
					from: from ?? null,
					speed: seg.speed ?? 1,
					volume: seg.volume ?? 1,
					visible: seg.visible !== false,
					main: mats.get(resource) ?? null,
					linked: refs.map((k) => mats.get(k)?.identity ?? null),
					parameters: hash(properties),
				};
			}),
		});
	}
	return {
		fps: doc.fps,
		width: doc.canvas_config?.width,
		height: doc.canvas_config?.height,
		tracks,
		origin: doc.origin?.scope ?? "root",
	};
}
export function compareTracks(a, b, crossSku = false) {
	const x = extract(a),
		y = extract(b);
	const unresolved = [],
		retained = [],
		diff = [];
	const lhs = new Map(x.tracks.map((t) => [t.key, t])),
		rhs = new Map(y.tracks.map((t) => [t.key, t]));
	const originals = new Set(
		x.tracks
			.flatMap((t) => t.segments.map((s) => s.main?.identity))
			.filter(Boolean),
	);
	for (const key of new Set([...lhs.keys(), ...rhs.keys()])) {
		const left = lhs.get(key),
			right = rhs.get(key),
			before = left?.segments ?? [],
			after = right?.segments ?? [];
		const slots = [];
		for (let i = 0; i < Math.max(before.length, after.length); i++) {
			const l = before[i],
				r = after[i],
				ref = { track: key, shot: i + 1 };
			const fields =
				l && r
					? Object.keys(l).filter((k) => hash(l[k]) !== hash(r[k]))
					: [l ? "removed" : "added"];
			if (
				(l && (!l.main || l.linked.includes(null))) ||
				(r && (!r.main || r.linked.includes(null)))
			)
				unresolved.push(ref);
			if (r?.main && originals.has(r.main.identity))
				retained.push({ ...ref, group: r.main.group, file: r.main.file });
			slots.push({
				...ref,
				fields,
				startDeltaUs: l && r ? r.start - l.start : null,
				durationDeltaUs: l && r ? r.duration - l.duration : null,
				source: l?.main?.file,
				target: r?.main?.file,
				sameMediaBytes:
					l?.main?.bytes && r?.main?.bytes
						? l.main.bytes === r.main.bytes
						: null,
			});
		}
		diff.push({
			key,
			before: before.length,
			after: after.length,
			stateChanged: left?.trackState !== right?.trackState,
			slots,
		});
	}
	const formatChange = ["width", "height", "fps"].filter((k) => x[k] !== y[k]);
	const trackOrderChanged =
		x.tracks.map((t) => t.key).join(",") !==
		y.tracks.map((t) => t.key).join(",");
	const timingIntact =
		!formatChange.length &&
		!trackOrderChanged &&
		diff.every((t) =>
			t.slots.every((s) => s.startDeltaUs === 0 && s.durationDeltaUs === 0),
		);
	return {
		basis: "declared-files-only",
		left: { scope: x.origin, sha256: hash(a) },
		right: { scope: y.origin, sha256: hash(b) },
		formatChange,
		trackOrderChanged,
		timingIntact,
		diff,
		unresolved,
		retained,
		requiresReview:
			!timingIntact ||
			!!unresolved.length ||
			(crossSku && !!retained.length) ||
			diff.some(
				(t) =>
					t.stateChanged ||
					t.slots.some((s) => s.fields.some((f) => f !== "main")),
			),
		warning:
			"按轨道类型和顺序比较。文件名和资源标识仅供排查，不能证明授权或商品归属。",
	};
}
export function registerTrackCompare(server) {
	tool(
		server,
		"moirai_compare_tracks",
		"对照两份用户指定的可读工程。逐轨报告起止偏移、变速、音量、隐藏、关联资源、丢失轨道及疑似沿用的媒体。不会读取预览视频。",
		{
			before: z.string().min(1),
			after: z.string().min(1),
			crossSku: z.boolean().optional(),
		},
		async ({ before, after, crossSku }) =>
			respond(
				compareTracks(
					await readReferenceFile(before, { compare: true }),
					await readReferenceFile(after, { compare: true }),
					crossSku,
				),
			),
		true,
	);
}
