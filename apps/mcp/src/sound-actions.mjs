// Local recordings only. Decoding and transport stay here; the editor applies an
// atomic scene mutation after confirming the transcript and all affected tracks.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, isAbsolute, extname, basename } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { sceneSoundState } from "./sound-document.mjs";
import { agentAnalysis } from "../../../rust/agent-analysis.mjs";
import { id, localOrigin, respond, tool } from "./footage-tools.mjs";
import { importMedia } from "./media-import.mjs";
import { readProject } from "./project-file.mjs";

const run = promisify(execFile);
const ensure = (v, m) => {
	if (!v) throw Error(m);
};
const sha = (b) => createHash("sha256").update(b).digest("hex");
const HZ = 120000;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const phrase = z.string().trim().min(1).max(320);
const rate = z.strictObject({
	numerator: z.number().int().positive().max(240000),
	denominator: z.number().int().positive().max(10000),
});
const offset = z
	.number()
	.int()
	.min(-HZ * 10)
	.max(HZ * 3600);
const receipt = z.object({
	format: z.string().refine(v => ["moirai.transcript@1","hypit.transcript@1"].includes(v), "请提供 Moirai 逐词稿"),
	source: hash,
	passages: z
		.array(
			z.object({
				words: z
					.array(
						z.object({
							text: phrase,
							start_seconds: z.number().nonnegative(),
							end_seconds: z.number().positive(),
							score: z.number().min(0).max(1).nullish(),
						}),
					)
					.min(1)
					.max(128),
			}),
		)
		.min(1)
		.max(128),
});
const recording = {
	transcript: receipt.optional(),
	path: z.string().min(1),
	sha256: hash,
	authorization: z.string().trim().min(1).max(512),
	language: z
		.string()
		.regex(/^[a-z]{2,3}$/)
		.optional(),
	key: id.optional(),
	text: phrase,
	frameRate: rate.optional(),
};
const scope = {
	projectId: id,
	sceneId: id,
	baseRevision: z.number().int().nonnegative(),
	apply: z.boolean().optional(),
};
const replacement = {
	...recording,
	...scope,
	voiceId: id,
	captionId: id,
	links: z
		.array(
			z.strictObject({
				id,
				term: phrase,
				kind: z.enum(["caption", "card", "effect", "emphasis", "video"]),
				occurrence: z.number().int().positive().optional(),
				offsetTicks: offset.optional(),
			}),
		)
		.max(128)
		.optional(),
};

async function withRecording(q, call) {
	const ext = extname(q.path).toLowerCase();
	ensure(
		isAbsolute(q.path) &&
			[".wav", ".mp3", ".m4a", ".aac", ".ogg"].includes(ext),
		"请选择本地 WAV、M4A、MP3、AAC 或 OGG 录音",
	);
	const st = await lstat(q.path);
	ensure(
		st.isFile() && st.size > 0 && st.size <= 64 * 1024 * 1024,
		"需要不超过 64 MB 的普通录音",
	);
	const bytes = await readFile(q.path);
	ensure(sha(bytes) === q.sha256, "授权录音内容已变化");
	const temp = await mkdtemp(join(tmpdir(), "moirai-voice-"));
	try {
		const original = join(temp, "source" + ext);
		await writeFile(original, bytes, { mode: 0o600, flag: "wx" });
		return await call(temp, original);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

export function timedTokens(result, durationTicks) {
	const tokens = result.transcription
		.flatMap((p) => p.tokens)
		.filter((t) => !t.text.startsWith("[_") && /[\p{L}\p{N}]/u.test(t.text));
	return tokens.map((t) => ({
		text: t.text.trim(),
		startTicks: t.offsets?.from * 120,
		endTicks: Math.min(t.offsets?.to * 120, durationTicks),
		score: Number.isFinite(t.p) ? t.p : 0,
	}));
}

// Never shorten a 48 kHz receipt to a rounded 16 kHz recognition buffer.
export function nativeWavTicks(stream, frames) {
	const [n, d] = stream.time_base.split("/").map(Number);
	const ticks = Math.round((stream.duration_ts * n * HZ) / d);
	ensure(
		Number.isSafeInteger(ticks) &&
			ticks > 0 &&
			Math.abs(ticks - (frames * HZ) / 16000) <= HZ / 16000,
		"录音源时钟与已解码时长不符",
	);
	return ticks;
}

export function receiptWords(transcript, sha256, durationTicks) {
	const data = receipt.parse(transcript);
	ensure(data.source === sha256, "词稿与实际录音摘要不同");
	return data.passages.flatMap((p) =>
		p.words.map((w) => {
			const startTicks = Math.round(w.start_seconds * HZ),
				endTicks = Math.round(w.end_seconds * HZ);
			ensure(
				startTicks < endTicks && endTicks <= durationTicks,
				"词时越过录音或长度为零",
			);
			return {
				text: w.text,
				startTicks,
				endTicks,
				...(w.score != null ? { score: w.score } : {}),
			};
		}),
	);
}

async function analyze(q, synchronize, temp, source) {
	const {
		sha256,
		text,
		key = "line-1",
		language = "zh",
		frameRate = { numerator: 30, denominator: 1 },
	} = q;
	const wav = join(temp, "voice.wav");
	const format = {
		".wav": "wav",
		".m4a": "mov",
		".mp3": "mp3",
		".aac": "aac",
		".ogg": "ogg",
	}[extname(source)];
	const opt = { timeout: 120000, maxBuffer: 8 * 1024 * 1024 };
	const ff = [
		"-nostdin",
		"-v",
		"error",
		"-xerror",
		"-protocol_whitelist",
		"file,pipe",
		"-f",
		format,
		"-i",
		source,
		"-map",
		"0:a:0",
		"-ac",
		"1",
		"-ar",
		"16000",
		"-t",
		"91",
		"-c:a",
		"pcm_s16le",
	];
	await run(process.env.FFMPEG_BIN ?? "ffmpeg", [...ff, wav], opt);
	const { stdout } = await run(
		process.env.FFPROBE_BIN ?? "ffprobe",
		["-v", "error", "-show_entries", "stream=duration_ts", "-of", "json", wav],
		opt,
	);
	const frames = JSON.parse(stdout).streams[0].duration_ts;
	let durationTicks = Math.round((frames * HZ) / 16000);
	if (format === "wav") {
		const { stdout: original } = await run(
			process.env.FFPROBE_BIN ?? "ffprobe",
			[
				"-v",
				"error",
				"-f",
				"wav",
				"-protocol_whitelist",
				"file,pipe",
				"-select_streams",
				"a:0",
				"-show_entries",
				"stream=duration_ts,time_base",
				"-of",
				"json",
				source,
			],
			opt,
		);
		durationTicks = nativeWavTicks(JSON.parse(original).streams[0], frames);
	}
	ensure(
		Number.isSafeInteger(frames) && frames > 0 && frames <= 16000 * 90,
		"需要 90 秒内单句录音",
	);
	const model =
		process.env.MOIRAI_WHISPER_MODEL ??
		join(
			homedir(),
			"Library/Application Support/Moirai Cut 47/models/ggml-base-q5_1.bin",
		);
	const cli = process.env.MOIRAI_WHISPER_CLI ?? "whisper-cli";
	const resultFile = join(temp, "recognition");
	const origin = {
		key,
		text,
		sha256,
		durationTicks,
		source: "whisper.cpp-token",
		language,
		frameRate,
	};
	if (q.transcript) {
		const words = receiptWords(q.transcript, sha256, durationTicks);
		const { stdout: pcm } = await run(
			process.env.FFMPEG_BIN ?? "ffmpeg",
			[
				"-nostdin",
				"-v",
				"error",
				"-i",
				wav,
				"-map",
				"0:a:0",
				"-f",
				"s16le",
				"-",
			],
			{ ...opt, encoding: "buffer" },
		);
		ensure(
			new Int16Array(
				pcm.buffer,
				pcm.byteOffset,
				Math.floor(pcm.byteLength / 2),
			).some((x) => Math.abs(x) > 41),
			"录音没有可用信号",
		);
		const result = await synchronize([{ key, text, words }], frameRate);
		return {
			...origin,
			source: "moirai.transcript@1",
			ready: result.ready,
			words: result.ready ? result.lines[0].words : [],
			review: result.review,
			recognized: words.map((w) => w.text).join(""),
		};
	}
	try {
		await run(
			cli,
			[
				"-ng",
				"-m",
				model,
				"-l",
				language,
				"-t",
				"4",
				"-ml",
				"1",
				"-ojf",
				...(language === "zh"
					? ["--prompt", "以下是普通话，使用简体中文。"]
					: []),
				"-of",
				resultFile,
				"-f",
				wav,
			],
			opt,
		);
	} catch {
		return {
			...origin,
			ready: false,
			words: [],
			review: [
				{
					key,
					reason:
						"本地语音识别失败，请检查 MOIRAI_WHISPER_CLI、MOIRAI_WHISPER_MODEL 和录音",
				},
			],
		};
	}
	const raw = JSON.parse(await readFile(resultFile + ".json", "utf8"));
	const words = timedTokens(raw, durationTicks);
	const result = await synchronize([{ key, text, words }], frameRate);
	return {
		...origin,
		ready: result.ready,
		words: result.ready ? result.lines[0].words : [],
		review: result.review,
		recognized: words.map((w) => w.text).join(""),
	};
}

export async function voiceCues(input, synchronize) {
	const q = z.object(recording).parse(input);
	return withRecording(q, (dir, src) => analyze(q, synchronize, dir, src));
}

function elements(doc, q) {
	ensure(doc.revision === q.baseRevision, "工程已更新，请重新预览");
	const scene = doc.scenes.find((s) => s.id === q.sceneId);
	ensure(scene, "找不到场景");
	const tracks = [
		scene.tracks.main,
		...scene.tracks.overlay,
		...scene.tracks.audio,
	];
	const all = tracks.flatMap((t) => t.elements);
	const item = (id) => {
		const hits = all.filter((e) => e.id === id);
		ensure(hits.length === 1, "对象缺失或存在重名");
		return hits[0];
	};
	const studio = doc.studio?.scenes?.find((s) => s.sceneId === scene.id);
	return { scene, item, studio };
}

async function preview(doc, q, edit) {
	const { scene, studio, item } = elements(doc, q);
	const locked = [
		...(doc.production?.lockedLayers ?? []),
		...(doc.production?.bindings ?? [])
			.filter((x) => x.locked)
			.map((x) => x.elementId),
	];
	const projected = await agentAnalysis({
		command: "studio_edit",
		uid: "preview",
		scene,
		studio: sceneSoundState(studio, scene, doc.production),
		locked,
		edit,
	});
	const changed = elements({ ...doc, scenes: [projected.scene] }, q);
	return {
		applied: false,
		projectId: q.projectId,
		sceneId: q.sceneId,
		baseRevision: q.baseRevision,
		changes: projected.changed.map((id) => ({
			id,
			from: item(id).startTime,
			to: changed.item(id).startTime,
			duration: changed.item(id).duration,
		})),
	};
}

async function commit(base, q, edit, plan) {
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
	ensure(response.ok && result.ok, result.error ?? "工程并发修改或关联冲突");
	return { ...plan, applied: true, revision: result.revision };
}

function assertEffect(doc, id) {
	const original = doc.production?.native?.audio?.find(
		(a) => a.elementId === id,
	);
	ensure(
		!original || original.kind === "effect",
		"只有独立音效能跟随动作，原声、环境声与口播保持独立",
	);
}

export async function bindAction(q) {
	const base = localOrigin(),
		doc = await readProject({ projectId: q.projectId, base });
	assertEffect(doc, q.effectId);
	const edit = {
		op: "bindAction",
		videoId: q.videoId,
		effectId: q.effectId,
		offsetTicks: q.offsetTicks ?? 0,
	};
	const plan = await preview(doc, q, edit);
	return q.apply ? commit(base, q, edit, plan) : plan;
}

export async function replaceVoice(input, synchronize) {
	const q = z.strictObject(replacement).parse(input);
	const base = localOrigin(),
		doc = await readProject({ projectId: q.projectId, base });
	const { item, studio } = elements(doc, q);
	const previous = studio?.voiceBindings?.[q.captionId];
	const original = doc.production?.native?.audio?.find(
		(a) => a.elementId === q.voiceId,
	);
	ensure(!original || original.kind === "narration", "请选择独立口播");
	const voice = item(q.voiceId),
		label = item(q.captionId);
	ensure(
		voice.type === "audio" &&
			label.type === "text" &&
			voice.startTime < label.startTime + label.duration &&
			voice.startTime + voice.duration > label.startTime,
		"录音与字幕没有交集",
	);
	ensure(!previous || previous.voiceId === q.voiceId, "这条字幕已关联其他口播");
	const nativeCaptions = doc.production?.native?.captions ?? [];
	const n = nativeCaptions.findIndex((x) => x.elementId === q.captionId);
	// Do not silently drop neighbouring speech when Jianying split it differently.
	for (const c of nativeCaptions) {
		if (c.elementId === q.captionId) continue;
		if (
			c.startTicks < voice.startTime + voice.duration &&
			c.startTicks + c.durationTicks > voice.startTime
		)
			throw Error("原口播跨多句，请先按句拆分录音");
	}
	const start = voice.startTime;
	const key = q.key ?? previous?.key ?? "line-" + (n < 0 ? 1 : n + 1);
	const links =
		q.links ??
		previous?.events?.map(({ id, kind, occurrence, term, offsetTicks }) => ({
			id,
			kind,
			occurrence,
			term,
			offsetTicks,
		})) ??
		[];
	for (const link of links)
		if (link.kind === "effect") assertEffect(doc, link.id);
	return withRecording(q, async (temp, source) => {
		const cues = await analyze({ ...q, key }, synchronize, temp, source);
		if (!cues.ready) return { ...cues, applied: false };
		const words = cues.words.map((w) => ({
			...w,
			startTicks: w.startTicks + start,
			endTicks: w.endTicks + start,
		}));
		const aligned = await synchronize(
			[{ key, text: q.text, words }],
			cues.frameRate,
			links.map((l) => ({ ...l, key })),
		);
		if (!aligned.ready)
			return { ...cues, applied: false, ready: false, review: aligned.review };
		const edit = {
			op: "conformVoice",
			voiceId: q.voiceId,
			captionId: q.captionId,
			mediaId: "preview",
			authorization: q.authorization,
			source: cues.source,
			sha256: q.sha256,
			key,
			text: q.text,
			words: cues.words,
			durationTicks: cues.durationTicks,
			events: aligned.events,
		};
		const plan = {
			...(await preview(doc, q, edit)),
			...cues,
			events: aligned.events,
		};
		if (!q.apply) return plan;
		const media = await importMedia({
			projectId: q.projectId,
			filePath: source,
			name: basename(q.path),
			base,
		});
		ensure(media.type === "audio", "导入录音类型异常");
		const copied = await fetch(
			base + "/api/media/" + q.projectId + "/" + media.assetId,
			{ redirect: "error" },
		);
		ensure(
			copied.ok && sha(new Uint8Array(await copied.arrayBuffer())) === q.sha256,
			"导入后的声音文件与授权录音不符",
		);
		edit.mediaId = media.assetId;
		return commit(base, q, edit, { ...plan, mediaId: media.assetId });
	});
}

export function registerSoundActions(server, synchronize) {
	tool(
		server,
		"moirai_voice_cues",
		"按用户授权的单句本地录音自动转写、核词并返回逐词时间。无有效词时、低置信或文案不符需听审。",
		recording,
		async (q) => respond(await voiceCues(q, synchronize)),
		true,
	);
	tool(
		server,
		"moirai_replace_voice",
		"单句授权录音换音。重新识别并更新对应字幕，以及 links 绑定的关键词商品卡、音效、画面。后续换音省略 links 沿用已有绑定。默认预览，apply 才写入。",
		replacement,
		async (q) => respond(await replaceVoice(q, synchronize)),
	);
	tool(
		server,
		"moirai_action_sound",
		"将现有独立音效绑定到指定动作视频，按偏移重定位。后续在 Moirai 主时间线上整体移动该视频时音效跟随，不动跨镜环境声。默认预览，apply 才写入。",
		{ ...scope, videoId: id, effectId: id, offsetTicks: offset.optional() },
		async (q) => respond(await bindAction(q)),
	);
}
