// Adapt verified Moirai transcript revisions and Jianying word ranges to one
// clock. Authored text is data. Never interpret it as project markup.
import { registerSoundActions } from "./sound-actions.mjs";
import { z } from "zod";
import { id, request, respond, tool, localOrigin } from "./footage-tools.mjs";
import { readProject } from "./project-file.mjs";
import { engine } from "./production-jobs.mjs";
const HZ = 120000;
const integer = z
	.number()
	.int()
	.nonnegative()
	.max(3600 * 8 * HZ);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const rate = z.strictObject({
	numerator: integer.min(1).max(240000),
	denominator: integer.min(1).max(10000),
});
const phrase = z.string().trim().min(1).max(320);
const link = z.strictObject({
	id,
	kind: z.enum(["caption", "effect", "card", "video", "emphasis"]),
	key: id,
	term: phrase,
	occurrence: integer.positive().optional(),
	offsetTicks: z
		.number()
		.int()
		.min(-HZ * 3600)
		.max(HZ * 3600)
		.optional(),
	durationTicks: integer.positive().optional(),
	lockedStartTicks: integer.optional(),
});
const check = (ok, msg) => {
	if (!ok) throw Error(msg);
};
const toFrame = (ticks, r, ceil = false) => {
	const d = BigInt(HZ) * BigInt(r.denominator);
	return Number(
		(BigInt(ticks) * BigInt(r.numerator) + (ceil ? d - 1n : d / 2n)) / d,
	);
};
function eventFor(anchor, lines, normalize, clock, timeline) {
	const row = lines.find((l) => l.key === anchor.key);
	check(row, "没有对应台词");
	const phrase = normalize(anchor.term);
	check(phrase.length > 0, "关键词不能为空");
	const matches = [];
	// A keyword must match complete measured words. Never estimate a boundary
	// inside an ASR token or resolve repeated terms by taking the first match.
	for (let i = 0; i < row.words.length; i++) {
		let text = "";
		for (let j = i; j < row.words.length; j++) {
			text += normalize(row.words[j].text);
			if (text === phrase) {
				matches.push([row.words[i].startTicks, row.words[j].endTicks]);
				break;
			}
			if (!phrase.startsWith(text)) break;
		}
	}
	check(matches.length > 0, "关键词缺少词时");
	check(
		anchor.occurrence || matches.length === 1,
		"关键词重复，请指定 occurrence",
	);
	const hit = matches[(anchor.occurrence ?? 1) - 1];
	check(hit, "关键词序号越界");
	const startTicks = hit[0] + (anchor.offsetTicks ?? 0);
	const durationTicks = anchor.durationTicks ?? hit[1] - hit[0];
	check(
		startTicks >= 0 && startTicks + durationTicks <= HZ * 3600 * 8,
		"关联项超出制作时长",
	);
	check(
		anchor.lockedStartTicks === undefined ||
			anchor.lockedStartTicks === startTicks,
		"锁定的对象不能跟随移动",
	);
	const startFrame = toFrame(startTicks, clock.frameRate);
	const endFrameExclusive = toFrame(
		startTicks + durationTicks,
		clock.frameRate,
	);
	check(endFrameExclusive > startFrame, "关联项短于一帧");
	return {
		...anchor,
		startTicks,
		durationTicks,
		startFrame,
		endFrameExclusive,
		audioSample48k: timeline.clockFrameSampleBoundary(clock, startFrame, 48000),
	};
}

export async function synchronizeLines(lines, frameRate, links = [], loader) {
	rate.parse(frameRate);
	check(
		frameRate.numerator >= frameRate.denominator &&
			frameRate.numerator <= 120 * frameRate.denominator,
		"帧率不支持",
	);
	check(
		lines.length <= 500 &&
			new Set(lines.map((l) => l.key)).size === lines.length,
		"台词过多或重复",
	);
	check(new Set(links.map((l) => l.id)).size === links.length, "关联项重复");
	const host = loader ? null : await engine();
	const load = loader ?? ((n) => host.load("@hypit/" + n));
	const [script, align, evidence, timeline, temporal, narrative, caption] =
		await Promise.all(
			[
				"script",
				"narrative-speech-alignment",
				"speech-evidence",
				"timeline",
				"temporal",
				"narrative-temporal",
				"narrative-caption",
			].map(load),
		);
	const norm = align.normalizeForAlignment,
		clock = timeline.sealClock({ frameRate });
	const rows = [],
		review = [],
		events = [];
	let last = 0;
	for (const [i, line] of lines.entries()) {
		const { key, text } = line;
		try {
			const words = line.words.filter((w) => norm(w.text));
			check(
				words.length > 0 && words.length <= 128 && text.length <= 320,
				"缺可用词时或单句过长",
			);
			const a = words[0].startTicks,
				b = words.at(-1).endTicks;
			let p = last;
			for (const w of words) {
				check(
					Number.isSafeInteger(w.startTicks) &&
						Number.isSafeInteger(w.endTicks) &&
						w.startTicks >= p &&
						w.endTicks > w.startTicks &&
						w.endTicks <= HZ * 3600 * 8,
					"缺失、重叠或越界的词时",
				);
				check(w.score === undefined || w.score >= 0.5, "识别置信度过低");
				p = w.endTicks;
			}
			last = b;
			const spoken = text.split(/\s+/u).map(norm).filter(Boolean).join(" ");
			const parsed = script.parseScript(
				"spoken-" + i,
				"<line>" + spoken + "</line>",
			);
			const source = script.narrativeValue(parsed, "spoken-" + i);
			const excerpt = script.narrativeSegmentExcerptValue(
				parsed,
				parsed.segments[0],
				source.id,
			);
			const groups = align.alignWordGroups(excerpt.id, source.tokens, words);
			check(
				norm(text) === norm(words.map((w) => w.text).join("")) &&
					!groups.some((g) =>
						["source-omission", "evidence-insertion"].includes(g.relation),
					),
				"口播与文案不一致",
			);
			// Round absolute endpoints independently. Per-clip frame accumulation
			// would drift on a 30000/1001 timeline.
			const startFrame = toFrame(a, frameRate),
				endFrameExclusive = toFrame(b, frameRate, true);
			const film = timeline.sealTimeline({
				id: "film",
				frameRate,
				frameCount: endFrameExclusive,
			});
			const domain = temporal.sealLocalTemporalDomain({
				id: "speech-" + i,
				frameRate,
				frameCount: endFrameExclusive - startFrame,
			});
			const sampleFrames = timeline.clockFrameSampleBoundary(
				clock,
				domain.frameCount,
				16000,
			);
			const sample = (t) => Math.round(((t - a) * 16000) / HZ);
			const recorded = evidence.sealAlignedTranscriptEvidence({
				domainId: domain.id,
				sampleFrames,
				passages: [
					{
						chars: [],
						words: words.map((w) => ({
							text: w.text,
							startSample: sample(w.startTicks),
							endSampleExclusive: Math.min(sampleFrames, sample(w.endTicks)),
						})),
					},
				],
			});
			const aligned = align.alignNarrative(source, excerpt, domain, recorded);
			const instant = (id, frame) =>
				temporal.resolvedInstant({ id, subjectId: domain.id }, film, frame);
			const window = temporal.composeTemporalWindow(
				{ id: "line", subjectId: domain.id },
				instant("a", startFrame),
				instant("b", endFrameExclusive),
			);
			const part = narrative.projectNarrativeAlignment(
				aligned,
				domain,
				window,
				film,
			);
			const projection = narrative.createNarrativeProjection(
				"projection",
				source.id,
				film,
				[part],
			);
			const document = script.captionDocument(parsed, "caption", source.id);
			const binding = script.narrativeCaptionBinding(
				parsed,
				document.id,
				source.id,
			);
			const timing = caption.projectNarrativeCaptionTiming(
				document,
				binding,
				projection,
			);
			const units = timing.units.map((u, j) => ({
				...u,
				text: document.words
					.filter((w) => w.unitId === u.unitId)
					.map((w) => w.text)
					.join(""),
				index: j,
			}));
			rows.push({
				key,
				text,
				words,
				startTicks: a,
				endTicks: b,
				startFrame,
				endFrameExclusive,
				units,
			});
		} catch (err) {
			review.push({ key, reason: String(err.message).slice(0, 220) });
		}
	}
	for (const anchor of links) {
		try {
			events.push(eventFor(anchor, rows, norm, clock, timeline));
		} catch (err) {
			review.push({ key: anchor.key, id: anchor.id, reason: err.message });
		}
	}
	const ready = lines.length > 0 && !review.length;
	return {
		clock: HZ,
		frameRate,
		ready,
		review,
		lines: rows,
		events: ready ? events : [],
		planWords: ready
			? rows.map(({ key, text, startTicks, endTicks }) => ({
					key,
					text,
					startTicks,
					endTicks,
				}))
			: [],
	};
}

export function fromTranscript(data, q) {
	const { entry } = data;
	check(
		data.sourceSha256 === q.sourceSha256 &&
			entry?.sourceSha256 === q.sourceSha256 &&
			entry.revision === q.revision,
		"录音或词稿版本不一致",
	);
	check(entry.granularity === "word", "需要逐词证据，SRT 不能充当逐词时间");
	const passages = entry.document.passages;
	if (q.lines)
		check(q.lines.length === passages.length, "逐句文本与词稿段数不一致");
	return passages.map((p, i) => ({
		key: q.lines?.[i].key ?? "shot-" + (i + 1),
		text: q.lines?.[i].text ?? (p.text || p.words.map((w) => w.text).join(" ")),
		words: p.words.map((w) => ({
			text: w.text,
			startTicks: Number.isFinite(w.start_seconds)
				? Math.round(w.start_seconds * HZ)
				: null,
			endTicks: Number.isFinite(w.end_seconds)
				? Math.round(w.end_seconds * HZ)
				: null,
			...(w.score != null ? { score: w.score } : {}),
		})),
	}));
}

export function fromProject(doc) {
	const native = doc.production?.native;
	check(native?.captions?.length, "缺少可追溯的字幕");
	const bindings =
		doc.studio?.scenes?.find((s) => s.sceneId === doc.scenes[0].id)
			?.voiceBindings ?? {};
	const tracks = doc.scenes[0].tracks;
	const current = new Map(
		[...tracks.overlay, ...tracks.audio].flatMap((t) =>
			t.elements.map((e) => [e.id, e]),
		),
	);
	const unchanged = (row, e) =>
		e && row.startTicks === e.startTime && row.durationTicks === e.duration;
	for (const a of native.audio.filter((a) => a.kind === "narration")) {
		const e = current.get(a.elementId);
		const saved = Object.values(bindings).find(
			(v) => v.voiceId === a.elementId,
		);
		if (saved) {
			check(
				unchanged(saved, e) &&
					e.mediaId === saved.mediaId &&
					!e.trimStart &&
					!e.retime,
				"换音记录与工程不一致，请重新对齐",
			);
			continue;
		}
		check(
			unchanged(a, e) &&
				!e.trimStart &&
				!e.retime &&
				(!a.mediaId || a.mediaId === e.mediaId),
			"原工程口播已改变，请重新对齐",
		);
	}
	return native.captions.map((c, i) => {
		const e = current.get(c.elementId);
		const saved = bindings[c.elementId];
		if (saved) {
			const v = current.get(saved.voiceId);
			check(
				unchanged(saved, v) &&
					v.mediaId === saved.mediaId &&
					!v.trimStart &&
					!v.retime,
				"口播已改变，请重新对齐",
			);
			const words = saved.words.map((w) => ({
				...w,
				startTicks: w.startTicks + v.startTime,
				endTicks: w.endTicks + v.startTime,
			}));
			const ok =
				e &&
				e.startTime === words[0].startTicks &&
				e.duration === words.at(-1).endTicks - e.startTime &&
				e.params?.content === saved.text;
			return { key: saved.key, text: saved.text, words: ok ? words : [] };
		}
		const valid =
			unchanged(c, e) &&
			!c.needsVoice &&
			e.params?.content?.replace(/\n/g, "") === c.text.replace(/\n/g, "");
		return {
			key: "line-" + (i + 1),
			text: c.text,
			words: valid ? c.words : [],
		};
	});
}

async function audioLines(q) {
	check(q.sourceId && q.sourceSha256 && q.revision, "缺录音摘要或逐词转写版本");
	const data = await request(
		q.libraryId,
		"sources/" + q.sourceId + "/transcript?revision=" + q.revision,
	);
	return fromTranscript(data, q);
}

export function moveLinkedObjects(doc, q, sync) {
	check(sync.ready && sync.events.length === 1, "缺少唯一、已核准的词时");
	check(doc.revision === q.baseRevision, "工程已更新，请重新预览");
	const scene = doc.scenes.find((s) => s.id === q.sceneId);
	check(scene, "场景不存在");
	const members = q.members;
	check(
		members.length && new Set(members).size === members.length,
		"同一组对象编号重复",
	);
	const e = sync.events[0];
	const audio = doc.production?.native?.audio ?? [];
	const locks = new Set([
		...(doc.production?.lockedLayers ?? []),
		...(doc.production?.bindings ?? [])
			.filter((x) => x.locked)
			.map((x) => x.elementId),
	]);
	const all = [
		scene.tracks.main,
		...scene.tracks.overlay,
		...scene.tracks.audio,
	].flatMap((t) =>
		t.elements.map((x) => ({ ...x, locked: x.locked || t.locked })),
	);
	const before = members.map((member) => {
		const hits = all.filter((x) => x.id === member);
		check(hits.length === 1, "关联对象缺失或重名");
		check(!hits[0].locked && !locks.has(member), "关联对象已锁定");
		check(
			!audio.some(
				(x) => x.elementId === member && ["narration", "sync"].includes(x.kind),
			),
			"不能移动词时依据所在的口播",
		);
		return hits[0];
	});
	const delta = e.startTicks - before[0].startTime;
	const changes = before.map((m) => ({
		id: m.id,
		from: m.startTime,
		to: m.startTime + delta,
		duration: m.duration,
	}));
	for (const m of changes)
		check(m.to >= 0 && m.to + m.duration <= 8 * 3600 * HZ, "超出工程时长");
	return {
		changes,
		edit: {
			op: "time",
			edge: "move",
			id: members[0],
			tick: e.startTicks,
			shared: members.length > 1,
			members: members.slice(1),
			key: [q.key, q.term, q.occurrence ?? 1].join("/").slice(0, 150),
		},
	};
}

export async function followWord(q) {
	const base = localOrigin();
	const doc = await readProject({ projectId: q.projectId, base });
	const source = q.sourceId ? await audioLines(q) : fromProject(doc);
	if (!q.sourceId) check(!q.sourceSha256 && !q.revision, "缺少录音来源编号");
	const sync = await synchronizeLines(
		source,
		q.frameRate ?? { numerator: 30, denominator: 1 },
		[
			{
				id: "sync",
				key: q.key,
				term: q.term,
				kind: "card",
				occurrence: q.occurrence,
				offsetTicks: q.offsetTicks,
			},
		],
	);
	if (!sync.ready) return { applied: false, review: sync.review };
	const { changes, edit } = moveLinkedObjects(doc, q, sync);
	const preview = {
		projectId: q.projectId,
		sceneId: q.sceneId,
		baseRevision: q.baseRevision,
		anchor: edit.key,
		source: q.sourceId
			? { id: q.sourceId, revision: q.revision, sha256: q.sourceSha256 }
			: { projectRevision: doc.revision },
		changes,
	};
	if (!q.apply || changes[0].to === changes[0].from)
		return { ...preview, applied: false };
	const response = await fetch(
		base + "/api/projects/" + q.projectId + "/studio",
		{
			method: "PATCH",
			redirect: "error",
			headers: {
				"content-type": "application/json",
				"if-match": String(q.baseRevision),
			},
			body: JSON.stringify({ sceneId: q.sceneId, edit }),
		},
	);
	const result = await response.json();
	check(response.ok && result.ok, result.error ?? "工程并发修改或关联冲突");
	return { ...preview, applied: true, revision: result.revision };
}

export function registerSpeechTools(server) {
	registerSoundActions(server, synchronizeLines);
	tool(
		server,
		"moirai_follow_word",
		"在原 Moirai 工程按一个已定位的关键词移动一组对象。members 首项定位到词时，其余保持相对偏移。默认只预览，明确 apply 后按 baseRevision 一次写回。依赖有词时的原工程，或指定已入库的录音及词稿版本。不会替换音轨。",
		{
			libraryId: id,
			projectId: id,
			sceneId: id,
			baseRevision: integer.positive(),
			sourceId: id.optional(),
			sourceSha256: hash.optional(),
			revision: hash.optional(),
			frameRate: rate.optional(),
			members: z.array(z.string().min(1).max(256)).min(1).max(200),
			key: id,
			term: phrase,
			occurrence: integer.positive().optional(),
			offsetTicks: z
				.number()
				.int()
				.min(-HZ * 3600)
				.max(HZ * 3600)
				.optional(),
			apply: z.boolean().optional(),
		},
		async (q) => respond(await followWord(q)),
	);
	tool(
		server,
		"moirai_speech_sync",
		"从素材库的逐词转写或已有工程词时投影到字幕、画面、商品卡、音效等时间点。用 sourceId、sourceSha256 和 revision 绑定录音，或提供 projectId。对齐失败只报告待核，成功后 planWords 可用于 moirai_plan 的 words。只读，不改工程。",
		{
			libraryId: id,
			sourceId: id.optional(),
			sourceSha256: hash.optional(),
			revision: hash.optional(),
			projectId: id.optional(),
			frameRate: rate.optional(),
			lines: z
				.array(z.strictObject({ key: id, text: phrase }))
				.min(1)
				.max(500)
				.optional(),
			links: z.array(link).max(500).optional(),
		},
		async (q) => {
			let lines, origin;
			if (q.projectId) {
				check(
					!q.sourceId && !q.revision && !q.sourceSha256 && !q.lines,
					"不能混用工程与外部词稿",
				);
				const doc = await readProject({
					projectId: q.projectId,
					base: localOrigin(),
				});
				const native = doc.production?.native;
				check(native?.captions?.length, "缺少可追溯的字幕");
				origin = {
					projectId: q.projectId,
					projectRevision: doc.revision,
					reference: native.reference.sha256,
				};
				lines = fromProject(doc);
			} else {
				lines = await audioLines(q);
				origin = {
					sourceId: q.sourceId,
					sourceSha256: q.sourceSha256,
					revision: q.revision,
				};
			}
			return respond({
				origin,
				...(await synchronizeLines(
					lines,
					q.frameRate ?? { numerator: 30, denominator: 1 },
					q.links,
				)),
			});
		},
		true,
	);
}
