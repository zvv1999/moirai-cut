// Media transport for the Agent driver. Planning and eligibility live in Rust.
import { pathToFileURL } from "node:url";
import { resolve, join } from "node:path";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { text } from "node:stream/consumers";
import { request } from "./footage-tools.mjs";
import { importMedia, mediaIndexOf } from "./media-import.mjs";
import { writeProject, readProject } from "./project-file.mjs";
import { exportInEditor } from "./production-browser.mjs";
import { synchronizeLines } from "./speech-sync.mjs";
import { buildProductionDocument } from "../../web/src/server/production-document.mjs";
const root = resolve(import.meta.dirname, "../..");
const load = (file) =>
	import(pathToFileURL(join(root, "engine/node_modules", file)).href);
const { libraryId, op, body } = JSON.parse(await text(process.stdin));
const hash = (b) => createHash("sha256").update(b).digest("hex");

async function align(native, clips) {
	const { register } = await load("tsx/dist/esm/api/index.mjs");
	register();
	const { installDistributionPackageResolution } = await load(
		"@hypit/hypit/packages/loader/src/node/distribution-resolution.ts",
	);
	installDistributionPackageResolution([
		join(root, "engine/node_modules/@hypit/hypit"),
	]);
	const { sealAudioClipSpec } = await load("@hypit/audio-track/dist/index.js");
	const {
		parseTranscriptWords,
		transcriptDocumentFromEvidence,
		wordsAt,
		phraseRanges,
	} = await load("@hypit/speech-evidence/dist/index.js");
	const duration = native.sections.reduce(
		(a, b) => Math.max(a, b.startTicks + b.durationTicks),
		0,
	);
	const toSamples = (t) => Math.round((t * 16000) / 120000);
	const evidence = transcriptDocumentFromEvidence(
		{
			sampleFrames: toSamples(duration),
			passages: native.captions.map((c) => ({
				startSample: toSamples(c.startTicks),
				endSampleExclusive: toSamples(c.startTicks + c.durationTicks),
				words: c.words.map((w) => ({
					text: w.text,
					startSample: toSamples(w.startTicks),
					endSampleExclusive: toSamples(w.endTicks),
				})),
			})),
		},
		{ source: native.reference.sha256, language: "zh" },
	);
	const words = parseTranscriptWords(evidence);
	const anchors = words
		.filter((w) => w.text.trim())
		.map((w) => ({
			word: w.text,
			at: w.start,
			active: wordsAt(words, (w.start + w.end) / 2).active.map((s) => s.text),
		}));
	const phrases = native.captions.map((c) => ({
		text: c.text,
		ranges: phraseRanges(words, c.text),
	}));
	const seconds = (n) => ({ unit: "seconds", numerator: n, denominator: 1000 });
	const mix = clips.map((s, i) =>
		sealAudioClipSpec({
			id: "sound-" + i,
			mix: {
				gain: s.gain,
				fadeIn: seconds(s.fadeInMs),
				fadeOut: seconds(s.fadeOutMs),
			},
		}),
	);
	const sync = await synchronizeLines(
		native.captions.map((c, i) => ({
			key: "line-" + (i + 1),
			text: c.text,
			words: c.words,
		})),
		{ numerator: 30, denominator: 1 },
		[],
		async (name) => load("@hypit/" + name + "/dist/index.js"),
	);
	return { evidence, phrases, anchors, mix, sync };
}

async function project({ plan, files, layers }) {
	const { run, native } = plan;
	const { projectId, id: taskId } = run;
	const state = async () =>
		(await request(libraryId, "productions/" + taskId)).run;
	let current = await state();
	const change = async (event, data = {}) => {
		await request(libraryId, "productions/" + taskId, {
			baseRevision: current.revision,
			event,
			...data,
		});
		current = await state();
	};
	if (current.status === "failed") await change("resume");
	if (current.status === "ready") await change("checkout");
	if (current.status === "applying") {
		try {
			let existing;
			try {
				existing = await readProject({ projectId });
			} catch (e) {
				if (e.code !== "not_found") throw e;
			}
			if (existing && existing.production?.inputHash !== run.requestHash)
				throw Error("工程来源不一致，已保留原稿");
			if (!existing) {
				const media = new Map();
				const index = await mediaIndexOf({ projectId });
				for (const f of files) {
					const data = await readFile(f.path);
					if (hash(data) !== f.sha256) throw Error("工程资源已更改 " + f.name);
					const prior = Object.values(index).find(
						(v) => v.name === f.name && v.size === data.length &&
                        (!f.name.endsWith(".mp4") || (v.type === "video" && v.duration > 0)),
					);
					if (prior) {
						const u = new URL(
							"/api/media/" + projectId + "/" + prior.id,
							process.env.OPENCUT_BASE_URL,
						);
						const old = await fetch(u);
						if (
							old.ok &&
							hash(new Uint8Array(await old.arrayBuffer())) === f.sha256
						) {
							media.set(f.key, prior);
							continue;
						}
					}
					const m = await importMedia({
						projectId,
						filePath: f.path,
						name: f.name,
					});
					media.set(f.key, {
						...m,
						id: m.assetId,
						duration: m.durationSeconds,
					});
				}
				const group = {
					id: "native-" + run.id,
					revision: 1,
					kind: "tracks",
					content: { layers },
				};
				const style = {
					id: "caption-" + run.id,
					revision: 1,
					kind: "style",
					content: {
						style: {
							font: "PingFang SC",
							color: "#fff9ea",
							size: 46,
							y: Math.round(media.get(run.cuts[0].releaseId).height * 0.255),
						},
					},
				};
				const doc = buildProductionDocument(
					{ ...plan, assets: [group, style] },
					media,
				);
				doc.production.assets = [];
				doc.production.native = native;
				const lockedLayers = [];
				for (const track of doc.scenes[0].tracks.overlay) {
					for (const title of track.elements) {
						if (title.id.startsWith("review-")) continue;
						Object.assign(title.params, {
							"background.enabled": true,
							"background.color": "#221d18b8",
							"background.cornerRadius": 9,
							"background.paddingX": 13,
							"background.paddingY": 7,
						});
						if (title.params.content.length > 15) {
							const s = title.params.content;
							const n = s.search(/[，。！]/u);
							const split =
								n > 4 && n < s.length - 3 ? n + 1 : Math.ceil(s.length / 2);
							title.params.content = s.slice(0, split) + "\n" + s.slice(split);
						}
					}
				}
				const all = [
					...doc.scenes[0].tracks.overlay,
					...doc.scenes[0].tracks.audio,
				].flatMap((t) => t.elements);
				for (const e of all) {
					if (e.id.startsWith("review-")) continue;
					if (
						run.cuts.some(
							(c) =>
								c.locked &&
								e.startTime < c.startTicks + c.durationTicks &&
								e.startTime + e.duration > c.startTicks,
						)
					)
						lockedLayers.push(e.id);
				}
				doc.production.lockedLayers = lockedLayers;
				const byId = Object.fromEntries(all.map((e) => [e.id, e]));
				for (const [i, l] of layers.entries()) {
					const id = "layer-" + group.id + "-" + i;
					if (!byId[id]) throw Error("有图层未进入原生工程");
					const found = (
						l.kind === "caption" ? native.captions : native.audio
					).find(
						(c) =>
							!c.elementId &&
							c.kind === l.kind &&
							c.startTicks === l.startTicks &&
							c.durationTicks === l.durationTicks,
					);
					if (found) {
						found.elementId = id;
						if (byId[id].mediaId) found.mediaId = byId[id].mediaId;
					}
				}
				await writeProject({ projectId, document: doc, baseRevision: 0 });
				existing = await readProject({ projectId });
			}
			if (existing.production?.native?.version !== 1)
				throw Error("源定义回读失败");
			await change("materialized", { projectRevision: existing.revision });
		} catch (e) {
			await change("failure", {
				message: String(e.message).slice(0, 360),
			}).catch(() => {});
			throw e;
		}
	}
	if (!["editable", "delivered"].includes(current.status))
		throw Error("制作未就绪 " + current.status);
	const doc = await readProject({ projectId });
	return {
		taskId,
		projectId,
		libraryId,
		projectRevision: doc.revision,
		baseRevision: current.revision,
		status: current.status,
		tracks: {
			main: doc.scenes[0].tracks.main.elements.length,
			audio: doc.scenes[0].tracks.audio.map((t) => t.elements.length),
			overlay: doc.scenes[0].tracks.overlay.map((t) => t.elements.length),
		},
	};
}
async function main() {
	switch (op) {
		case "attach":
            return request(libraryId,"work-archive/attach",body);
        case "managed":
            return request(libraryId,"work-archive/managed",{});
        case "intake": {
			const rows = body.map((v) => v.row);
			const cards = body.map((v) => v.card);
			const readings = body.map((v) => v.reading);
			await request(libraryId, "work-memory", rows);
			await request(libraryId, "work-archive", cards);
			return request(libraryId, "work-archive/readings", readings);
		}
		case "selectedClip": {
			if (
				!/^[\w-]{1,128}$/.test(body.sourceId) ||
				!/^[a-f0-9]{64}$/.test(body.sha256)
			)
				throw Error("补镜编号无效");
			const catalog = (await request(libraryId, "releases")).releases;
			const released = catalog.find(
				(r) => r.id === body.releaseId && r.shot.sourceId === body.sourceId,
			);
			if (!released) throw Error("补镜版本与授权来源不一致");
			const response = await request(
				libraryId,
				"media/source/" + body.sourceId + "/original",
				undefined,
				{ streamOut: true },
			);
			const data = Buffer.from(await response.arrayBuffer());
			if (hash(data) !== body.sha256 || data.length > 200000000)
				throw Error("补镜内容不符或文件过大");
			return { sha256: body.sha256, clip: data.toString("base64") };
		}
		case "selectedVoice": {
			if (!/^[\w-]{1,128}$/.test(body.id) || !/^[\w-]{1,128}$/.test(body.node))
				throw Error("录音编号无效");
			const graph = await request(libraryId, "jobs/" + body.id);
			const chosen = graph.selected[body.node];
			const candidate = graph.candidates[body.node]?.find(
				(c) => c.id === chosen,
			);
			const step = graph.last.steps.find((s) => s.id === body.node);
			const hash = candidate?.media?.sha256;
			if (
				!chosen ||
				chosen !== body.candidate ||
				candidate?.media?.kind !== "audio" ||
				candidate.fingerprint !== body.fingerprint ||
				!step?.permission ||
				step.permission.expiresAt <= Date.now() / 1000 ||
				!hash ||
				!/^[a-f0-9]{64}$/.test(hash)
			)
				throw Error("授权或录音版本失效");
			const response = await request(
				libraryId,
				"layer-media/" + hash,
				undefined,
				{ streamOut: true },
			);
			const data = Buffer.from(await response.arrayBuffer());
			if (
				createHash("sha256").update(data).digest("hex") !== hash ||
				data.length > 120000000
			)
				throw Error("音频版本不符");
			return {
				sha256: hash,
				wav: data.toString("base64"),
				authorization: step.permission.authorizationRef,
			};
		}
		case "audio":
			return request(libraryId, "sound-index", body);
		case "plan":
			return request(libraryId, "direct", body);
		case "align":
			return align(body.native, body.clips);
		case "project":
			return project(body);
		case "deliver":
			return process.env.MOIRAI_DESKTOP_RENDER === "1"
				? request(libraryId, "productions/" + body.taskId + "/render", {
						baseRevision: body.baseRevision,
						projectRevision: body.projectRevision,
					})
				: exportInEditor(body);
		case "read":
			return readProject({ projectId: body.projectId });
		default:
			throw Error("未知制作阶段");
	}
}
console.log(JSON.stringify(await main()));
