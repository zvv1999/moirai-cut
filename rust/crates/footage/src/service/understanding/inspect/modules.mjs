// Private child process. Only the operator's pinned distribution may resolve packages.
// The request file and all file names are chosen by the Rust service.
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const cli = realpathSync(process.argv[1]);
const anchored = createRequire(cli);
const load = async (name) => import(pathToFileURL(anchored.resolve(name)).href);
const { register } = await load("tsx/esm/api");
register();
const resolver = await import(
	new URL(
		"../packages/loader/src/node/distribution-resolution.ts",
		pathToFileURL(cli),
	).href
);
resolver.installDistributionPackageResolution([
	realpathSync(new URL("../", pathToFileURL(cli))),
]);
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const req = read("input.json");
const check = (ok, message) => {
	if (!ok) throw Error(message);
};
const speech = await load("@hypit/speech-evidence");
const transcript = () => read("transcript.json");
const sec = (t) => Math.round(t * 120000);
async function run() {
	if (req.op === "script") {
		const { parseScript, serializeCaption, serializeSpeech } =
			await load("@hypit/script");
		const { sealTimeline } = await load("@hypit/timeline");
		const { createNarrativeProjection, tokenFrameSpan, segmentFrameSpan } =
			await load("@hypit/narrative-temporal");
		const narrativeId = "moirai-script";
		const snap = (t) => Math.round((t * req.fps) / 120000);
		const fromFrame = (f) => Math.round((f * 120000) / req.fps);
		const timeline = sealTimeline({
			id: "moirai-clock",
			frameRate: { numerator: req.fps, denominator: 1 },
			frameCount: snap(req.sections.at(-1).words.at(-1).endTicks),
		});
		const texts = [];
		const parts = req.sections.map(({ key, words }) => {
			const boundaries = [],
				tokens = [],
				display = [],
				spoken = [];
			for (const [i, word] of words.entries()) {
				const parsed = parseScript(key, "<line>" + word.markup + "</line>");
				const caption = serializeCaption(parsed),
					speech = serializeSpeech(parsed);
				check(caption.trim() && speech.trim(), "脚本缺少显示或朗读文本");
				display.push(caption);
				spoken.push(speech);
				const tokenId = key + ":" + i,
					startBoundaryId = tokenId + ":in",
					endBoundaryId = tokenId + ":out";
				const start = snap(word.startTicks),
					end = snap(word.endTicks);
				check(end > start, "时间段投影后不足一帧");
				boundaries.push(
					{ id: startBoundaryId, frame: start },
					{ id: endBoundaryId, frame: end },
				);
				tokens.push({ tokenId, startBoundaryId, endBoundaryId });
			}
			texts.push({ key, caption: display.join(""), speech: spoken.join("") });
			return {
				narrativeId,
				timelineId: timeline.id,
				segment: {
					segmentId: key,
					startBoundaryId: tokens[0].startBoundaryId,
					endBoundaryId: tokens.at(-1).endBoundaryId,
				},
				tokens,
				boundaries,
			};
		});
		const projection = createNarrativeProjection(
			"moirai-edit",
			narrativeId,
			timeline,
			parts,
		);
		const window = ({ startFrame, endFrameExclusive }) => ({
			startTicks: fromFrame(startFrame),
			durationTicks: fromFrame(endFrameExclusive) - fromFrame(startFrame),
			startFrame,
			endFrameExclusive,
		});
		const sections = texts.map((t) => ({
			...t,
			...window(
				segmentFrameSpan(projection, {
					narrativeId,
					kind: "segment",
					id: t.key,
				}),
			),
		}));
		const cards = req.cards.map((c) => {
			const range = tokenFrameSpan(projection, [
				c.key + ":" + c.first,
				c.key + ":" + c.last,
			]);
			check(range, "字词锚点越界");
			return { ...c, ...window(range) };
		});
		return { sections, cards, projection, timeline };
	}
	if (req.op === "regions") {
		const { resolveRegionEvidence } = await load("@hypit/region-evidence");
		const { resolveContentFit, mapSpatialFrameBounds } =
			await load("@hypit/spatial");
		const { sealTimeline } = await load("@hypit/timeline");
		const { frameDigest, width, height, fit, series } = req.projection;
		const canvas = { xPx: 0, yPx: 0, widthPx: width, heightPx: height };
		const extent = { widthPx: req.width, heightPx: req.height };
		const center = { x: 0.5, y: 0.5 };
		const transform = resolveContentFit(canvas, extent, {
			sizing: fit,
			framePoint: center,
			contentPoint: center,
			offsetPx: { x: 0, y: 0 },
			constraint: "bounded",
		});
		// A sampled frame has its own local picture plane. Sparse samples are never a continuous movie.
		const frames = req.times.map((at, i) => {
			const timeline = sealTimeline({
				id: frameDigest + "-" + i,
				frameRate: { numerator: 1, denominator: 1 },
				frameCount: 1,
			});
			const region = resolveRegionEvidence(
				{
					path: "observations",
					properties: {
						series: series.map((s) => ({ id: s.id, regions: [s.boxes[i]] })),
					},
				},
				{ xPx: 0, yPx: 0, ...extent },
				timeline,
			);
			return {
				at,
				regions: region.series.map(({ id, frames }) => {
					const source = frames[0];
					if (!source)
						return { id, source: null, visible: null, cropped: null };
					const box = mapSpatialFrameBounds(source, transform);
					const left = Math.max(0, box.xPx),
						top = Math.max(0, box.yPx);
					const area =
						Math.max(0, Math.min(width, box.xPx + box.widthPx) - left) *
						Math.max(0, Math.min(height, box.yPx + box.heightPx) - top);
					const visible = Math.max(
						0,
						Math.min(1, area / (box.widthPx * box.heightPx)),
					);
					return { id, source, box, visible, cropped: visible < 0.999999 };
				}),
			};
		});
		return {
			frameDigest,
			canvas,
			fit,
			transform,
			frames,
			cropped: frames.some((f) => f.regions.some((r) => r.cropped)),
			unknown: frames.some((f) => f.regions.some((r) => r.cropped === null)),
		};
	}
	if (req.op === "pcm") {
		const { speechEvidenceFile } = await load("@hypit/media-local");
		const audio = await speechEvidenceFile(req.original);
		writeFileSync("voice.wav", audio.bytes, { flag: "wx", mode: 0o600 });
		return { sampleFrames: audio.sampleFrames };
	}
	if (req.op === "recognition") {
		const result = read("recognition.json");
		const passages = [];
		for (const part of result.transcription) {
			const tokens = part.tokens.filter(
				(t) => !t.text.startsWith("[_") && t.text.trim(),
			);
			const words = [];
			for (const token of tokens) {
				const a = token.offsets?.from,
					b = token.offsets?.to;
				const w = {
					text: token.text,
					...(Number.isFinite(token.p)
						? { score: Math.min(1, Math.max(0, token.p)) }
						: {}),
				};
				if (a >= 0 && b > a && a * 16 < req.sampleFrames) {
					w.startSample = a * 16;
					w.endSampleExclusive = Math.min(b * 16, req.sampleFrames);
				}
				words.push(w);
			}
			if (words.length) passages.push({ words });
		}
		return speech.transcriptDocumentFromEvidence(
			{ sampleFrames: req.sampleFrames, passages },
			{ language: req.language, source: req.sha },
		);
	}
	const words = speech.parseTranscriptWords(transcript());
	if (req.op === "validate") return { count: words.length };
	if (req.op === "locate") {
		const clean = (s) =>
			s
				.normalize("NFKC")
				.toLowerCase()
				.replace(/[\p{P}\p{Z}\s]/gu, "");
		const query = clean(req.phrase);
		check(!req.phrase || query, "请输入有效的短语");
		const ranges = !query
			? []
			: req.cue
				? words.filter((w) => clean(w.text).includes(query))
				: speech.phraseRanges(words, req.phrase);
		return {
			ranges: ranges.map(({ start, end }, i) => ({
				start,
				end,
				occurrence: i + 1,
			})),
			frames: req.at.map((at) => ({ at, ...speech.wordsAt(words, at) })),
		};
	}
	if (req.op === "align") {
		// Keep authored segment identities. Never manufacture timings for omissions or substitutions.
		const { normalizeForAlignment, alignWordGroups } = await load(
			"@hypit/narrative-speech-alignment",
		);
		const tokens = req.lines.flatMap(({ key, text }, i) =>
			[...text]
				.map((c, j) => ({
					id: i + "-" + j,
					text: c,
					normalized: normalizeForAlignment(c),
					key,
				}))
				.filter((t) => t.normalized),
		);
		const evidence = words.filter((w) => normalizeForAlignment(w.text));
		check(
			tokens.length &&
				tokens.length <= 256 &&
				evidence.length &&
				evidence.length <= 400,
			"单次对齐上限为 256 个脚本字符与 400 个转写词，请选择较短区间",
		);
		const map = new Map(tokens.map((t) => [t.id, t]));
		const groups = alignWordGroups("script", tokens, evidence);
		const spans = new Map();
		let mismatch = 0;
		for (const g of groups) {
			const ts = g.sourceTokenIds.map((id) => map.get(id)),
				ws = evidence.slice(g.evidenceWordStart, g.evidenceWordEndExclusive);
			const exact =
				ts.length > 0 &&
				ws.length > 0 &&
				new Set(ts.map((t) => t.key)).size === 1 &&
				ts.map((t) => t.normalized).join("") ===
					ws.map((w) => normalizeForAlignment(w.text)).join("") &&
				ws.every((w) => w.start != null && w.end > w.start);
			if (!exact) {
				mismatch++;
				continue;
			}
			const k = ts[0].key;
			const prev = spans.get(k);
			spans.set(k, {
				startTicks: prev?.startTicks ?? sec(ws[0].start),
				endTicks: sec(ws.at(-1).end),
			});
		}
		const aligned = req.lines.map((l) => ({ ...l, ...spans.get(l.key) }));
		const ok =
			!mismatch &&
			aligned.every(
				(s, i) =>
					s.startTicks != null &&
					s.endTicks > s.startTicks &&
					(!i || aligned[i - 1].endTicks <= s.startTicks),
			);
		return { groups, needsReview: !ok, words: ok ? aligned : [] };
	}
	throw Error("未知本地模块");
}
try {
	const out = await run();
	process.stdout.write(JSON.stringify(out));
} catch (err) {
	process.stderr.write(String(err.message).slice(0, 360));
	process.exitCode = 1;
}
