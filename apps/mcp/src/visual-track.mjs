// The visual authoring adapter works in output-rate frames, including all
// source marks. Audio and measured words stay on the 120 kHz project clock.
import { join } from "node:path";
import { copyFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { id } from "./footage-tools.mjs";
import { synchronizeLines } from "./speech-sync.mjs";

const frame = z.number().int().nonnegative().max(2000000);
const fraction = z.number().min(0).max(1);
const curve = z
	.enum(["linear", "ease-in", "ease-out", "ease-in-out"])
	.default("linear");
const point = z.tuple([fraction, fraction]);
const shot = z.strictObject({
	input: id,
	frames: frame.min(1).max(3600),
	points: z
		.array(z.strictObject({ targetFrame: frame, sourceFrame: frame, curve }))
		.min(2)
		.max(128)
		.optional(),
	motion: z
		.array(
			z.strictObject({
				at: fraction,
				focus: point.default([0.5, 0.5]),
				anchor: point.default([0.5, 0.5]),
				zoom: z.number().min(1).max(8).default(1),
				curve,
			}),
		)
		.max(100)
		.default([]),
	regions: z
		.array(
			z.strictObject({
				id,
				from: frame.default(0),
				until: frame.optional(),
				box: z.tuple([fraction, fraction, fraction, fraction]),
			}),
		)
		.max(512)
		.default([]),
});
const ticks = z.number().int().nonnegative().max(7200000);
const caption = z.strictObject({
	key: id,
	text: z.string().min(1).max(320),
	words: z
		.array(
			z.strictObject({
				text: z.string().min(1).max(320),
				startTicks: ticks,
				endTicks: ticks,
				score: fraction.optional(),
			}),
		)
		.min(1)
		.max(128),
	emphasize: z.array(frame).max(128).optional(),
});
export const visualSpec = z.strictObject({
	shots: z.array(shot).min(1).max(32),
	soundtrack: id.optional(),
	captions: z.array(caption).max(128).default([]),
	fontSize: z.number().int().min(8).max(240).optional(),
	accent: z
		.string()
		.regex(/^#[a-f0-9]{6}$/i)
		.default("#ffda40"),
	allowCrop: z.boolean().default(false),
});
function verify(ok, msg) {
	if (!ok) throw Error(msg);
}
const at = (offsetFrames) => ({ edge: "start", offsetFrames });
const interval = (a, b) => ({ from: at(a), until: at(b) });
function ease(curve, t) {
	if (curve === "ease-in") return t * t;
	if (curve === "ease-out") return 1 - (1 - t) ** 2;
	if (curve === "ease-in-out") return t * t * (3 - 2 * t);
	return t;
}
function sourceMap(track, timeline, shot, sourceFrameCount, label) {
	const points = shot.points ?? [
		{ targetFrame: 0, sourceFrame: 0 },
		{ targetFrame: shot.frames, sourceFrame: sourceFrameCount },
	];
	verify(
		!points[0].targetFrame && points.at(-1).targetFrame === shot.frames,
		label + " 动作点未覆盖首尾",
	);
	const relations = points.slice(1).map((b, i) => {
		const a = points[i];
		verify(
			a.targetFrame < b.targetFrame &&
				a.sourceFrame < b.sourceFrame &&
				b.sourceFrame <= sourceFrameCount,
			label +
				" 动作点 " +
				(i + 1) +
				" 超界或逆序，原片终点 " +
				sourceFrameCount +
				"，请求 " +
				b.sourceFrame,
		);
		return {
			kind: "fit",
			target: interval(a.targetFrame, b.targetFrame),
			source: interval(a.sourceFrame, b.sourceFrame),
		};
	});
	const map = track.resolveVisualSourceTime({
		timeline,
		sourceFrameRate: timeline.frameRate,
		sourceFrameCount,
		targetFrameCount: shot.frames,
		spec: { relations },
	});
	return map.pieces.map((piece, i) => ({
		...piece,
		curve: points[i].curve ?? "linear",
	}));
}
function sample(pieces, f) {
	const p = pieces.find((p) => f < p.target.endFrameExclusive);
	const n = p.target.endFrameExclusive - p.target.startFrame;
	const local = f - p.target.startFrame;
	const offset = p.curve === "linear" ? local : n * ease(p.curve, local / n);
	return Math.floor(
		p.sourceAtStart.numerator / p.sourceAtStart.denominator +
			(offset * p.rate.numerator) / p.rate.denominator,
	);
}
function camera(track, shot, label) {
	const keys = shot.motion.map((k) => ({
		...k,
		frame: track.resolveVisualMotionPosition(
			{ kind: "progress", value: k.at },
			shot.frames,
		),
	}));
	verify(
		keys.every((k, i) => !i || k.frame > keys[i - 1].frame),
		label + " 运镜关键帧重叠或逆序",
	);
	if (!keys.length)
		keys.push({ frame: 0, focus: [0.5, 0.5], anchor: [0.5, 0.5], zoom: 1 });
	return (f) => {
		const b = keys.findIndex((k) => k.frame > f);
		if (b <= 0) return b === 0 ? keys[0] : keys.at(-1);
		const l = keys[b - 1],
			r = keys[b];
		const t = ease(l.curve, (f - l.frame) / (r.frame - l.frame));
		const mix = (a, b) => a + t * (b - a);
		const pair = (k) => l[k].map((v, i) => mix(v, r[k][i]));
		return {
			zoom: mix(l.zoom, r.zoom),
			focus: pair("focus"),
			anchor: pair("anchor"),
		};
	};
}
function projectFrame(
	spatial,
	canvas,
	extent,
	pose,
	regions,
	sourceFrame,
	label,
) {
	const { focus, anchor, zoom } = pose;
	const map = spatial.resolveContentFit(canvas, extent, {
		sizing: "cover",
		constraint: "bounded",
		framePoint: { x: anchor[0], y: anchor[1] },
		contentPoint: { x: focus[0], y: focus[1] },
		offsetPx: { x: 0, y: 0 },
	});
	const crop = (from, to, k, focus, anchor) => {
		const n = Math.max(1, Math.round(to / k / zoom));
		return [
			Math.max(0, Math.min(from - n, Math.round(from * focus - n * anchor))),
			n,
		];
	};
	const [left, width] = crop(
		extent.widthPx,
		canvas.widthPx,
		map.xx,
		focus[0],
		anchor[0],
	);
	const [top, height] = crop(
		extent.heightPx,
		canvas.heightPx,
		map.yy,
		focus[1],
		anchor[1],
	);
	const xx = canvas.widthPx / width,
		yy = canvas.heightPx / height;
	const transform = { xx, yy, xy: 0, yx: 0, tx: -left * xx, ty: -top * yy };
	const projected = regions
		.filter(
			(r) =>
				r.from <= sourceFrame && (r.until == null || sourceFrame < r.until),
		)
		.map(({ id, box: [x, y, w, h] }) => {
			verify(
				w > 0 && h > 0 && x + w <= 1.000001 && y + h <= 1.000001,
				label + " 原片第 " + sourceFrame + " 帧 " + id + " 包装框越界",
			);
			const bound = {
				xPx: x * extent.widthPx,
				yPx: y * extent.heightPx,
				widthPx: w * extent.widthPx,
				heightPx: h * extent.heightPx,
			};
			return { id, box: spatial.mapSpatialFrameBounds(bound, transform) };
		});
	verify(projected.length <= 16, label + " 同帧最多 16 个保护框");
	return {
		sourceFrame,
		crop: { left, top, width, height },
		regions: projected,
	};
}
function captionSegments(cue) {
	const segments = [];
	let cursor = 0;
	for (const [index, word] of cue.words.entries()) {
		const at = cue.text.indexOf(word.text, cursor);
		verify(at >= cursor, cue.key + " 词稿不能无损对应原句，请校对词 " + index);
		if (at > cursor) segments.push({ text: cue.text.slice(cursor, at) });
		segments.push({ text: word.text, index });
		cursor = at + word.text.length;
	}
	if (cursor < cue.text.length) segments.push({ text: cue.text.slice(cursor) });
	return segments;
}
const tile = (temp, i, k) => join(temp, "caption-" + i + "-" + k + ".png");
async function measure(ctx, recipe, render) {
	const { width, height, visual, fps } = recipe;
	if (!visual.captions.length) return [];
	const sync = await synchronizeLines(
		visual.captions,
		{ numerator: fps, denominator: 1 },
		[],
		(n) => ctx.load("@hypit/" + n),
	);
	verify(sync.ready, "词时核验未通过 " + JSON.stringify(sync.review));
	const { withCapture } = await ctx.load("@hypit/browser-capture");
	const captions = [];
	await withCapture(
		{
			timeoutMs: 60000,
			launch: {
				executablePath: ctx.chrome(),
				headless: true,
				args: [
					"--disable-background-networking",
					"--disable-extensions",
					"--disable-sync",
					"--no-first-run",
				],
			},
		},
		async ({ page }) => {
			await page.setOfflineMode(true);
			await page.setRequestInterception(true);
			page.on("request", (req) => void req.abort().catch(() => {}));
			const w = Math.floor(width * 0.84);
			const fontSize = visual.fontSize ?? Math.max(12, Math.round(width / 17));
			await page.setViewport({ width: w, height, deviceScaleFactor: 1 });
			// No user markup, code, URLs, font names, or CSS declarations are evaluated.
			await page.setContent(
				'<style>*{margin:0}body{background:transparent}div{box-sizing:border-box;padding:.3em .55em;overflow-wrap:anywhere;white-space:pre-wrap;text-align:center;background:#10141acc;color:white;border-radius:.45em;font:700 16px/1.3 "PingFang SC","Microsoft YaHei",sans-serif}</style><div></div>',
			);
			for (const [i, cue] of visual.captions.entries()) {
				const line = sync.lines[i];
				const h = await page.evaluate(
					async ({ segments, fontSize }) => {
						const root = document.querySelector("div");
						root.style.fontSize = fontSize + "px";
						root.replaceChildren(
							...segments.map((s) => {
								const el = document.createElement("span");
								el.textContent = s.text;
								if (s.index != null) el.dataset.index = String(s.index);
								return el;
							}),
						);
						await document.fonts.ready;
						if (root.scrollWidth > root.clientWidth)
							throw Error("字幕单字宽度超过排版范围");
						return Math.ceil(root.getBoundingClientRect().height);
					},
					{ segments: captionSegments(cue), fontSize },
				);
				verify(h <= height, cue.key + " 排字超出画布");
				const indices = cue.emphasize ?? cue.words.map((_, k) => k);
				verify(
					new Set(indices).size === indices.length &&
						indices.every((k) => k < cue.words.length),
					cue.key + " 重读词序号无效",
				);
				const highlights = indices
					.map((k) => {
						const word = cue.words[k];
						const startFrame = Math.max(
							line.startFrame,
							Math.round((word.startTicks * fps) / 120000),
						);
						const endFrameExclusive = Math.min(
							line.endFrameExclusive,
							Math.max(
								startFrame + 1,
								Math.round((word.endTicks * fps) / 120000),
							),
						);
						verify(endFrameExclusive > startFrame, cue.key + " 词时不足一帧");
						return { index: k, startFrame, endFrameExclusive };
					})
					.sort((a, b) => a.startFrame - b.startFrame);
				verify(
					highlights.every(
						(v, i) => !i || v.startFrame >= highlights[i - 1].endFrameExclusive,
					),
					cue.key + " 重读词落在同一帧，请提高帧率",
				);
				captions.push({
					key: cue.key,
					width: w,
					height: h,
					startFrame: line.startFrame,
					endFrameExclusive: line.endFrameExclusive,
					highlights,
				});
				if (render)
					for (const k of [-1, ...indices]) {
						await page.evaluate(
							({ k, accent }) => {
								for (const el of document.querySelectorAll("span[data-index]"))
									el.style.color = Number(el.dataset.index) === k ? accent : "";
							},
							{ k, accent: visual.accent },
						);
						await page.screenshot({
							path: tile(ctx.temp, i, k),
							clip: { x: 0, y: 0, width: w, height: h },
							type: "png",
							omitBackground: true,
						});
					}
			}
		},
	);
	return captions;
}

export async function projectVisual(ctx, recipe, files, render) {
	const { width, height, fps, visual } = recipe;
	verify(visual, "请提供 visual 镜头配方");
	verify(
		visual.shots.reduce((n, s) => n + s.frames, 0) === recipe.frames,
		"所有镜头帧数之和必须等于配方帧数",
	);
	verify(
		width * height * recipe.frames <= 1500000000,
		"帧数过多，请拆分或降低分辨率",
	);
	verify(!visual.captions.length || visual.soundtrack, "动态字幕需要口播轨道");
	const [track, spatial, { sealTimeline }] = await Promise.all(
		["@hypit/visual-track", "@hypit/spatial", "@hypit/timeline"].map(ctx.load),
	);
	const timeline = sealTimeline({
		id: "moirai-visual",
		frameRate: { numerator: fps, denominator: 1 },
		frameCount: recipe.frames,
	});
	const probes = new Map();
	for (const [id, file] of files) probes.set(id, await ctx.probe(file.path));
	if (visual.soundtrack) {
		const a = probes
			.get(visual.soundtrack)
			?.streams.find((s) => s.codec_type === "audio");
		verify(
			a && (!a.duration || Number(a.duration) + 0.025 >= recipe.frames / fps),
			"口播轨缺失或短于画面",
		);
	}
	const canvas = { xPx: 0, yPx: 0, widthPx: width, heightPx: height };
	const frames = [],
		maps = [];
	let pixels = 0;
	for (const [i, shot] of visual.shots.entries()) {
		const info = probes.get(shot.input);
		const video = info?.streams.find(
			(s) => s.codec_type === "video" && !s.disposition?.attached_pic,
		);
		const label = "镜头 " + i + " (" + shot.input + ")";
		verify(video, label + " 缺少视频轨");
		const rotation = Math.abs(
			video.side_data_list?.find((d) => d.rotation != null)?.rotation ?? 0,
		);
		verify(
			rotation % 90 === 0 &&
				["1:1", "N/A", undefined].includes(video.sample_aspect_ratio),
			label + " 请先规范旋转和像素比例",
		);
		const [w, h] =
			rotation % 180
				? [video.height, video.width]
				: [video.width, video.height];
		const sourceFrames = Math.round(
			Number(video.duration ?? info.format.duration) * fps,
		);
		verify(
			Number.isSafeInteger(sourceFrames) && sourceFrames > 0,
			label + " 无法确定原片帧数",
		);
		const pieces = sourceMap(track, timeline, shot, sourceFrames, label);
		const pose = camera(track, shot, label);
		const start = frames.length;
		for (let f = 0; f < shot.frames; f++) {
			const s = sample(pieces, f);
			frames.push(
				projectFrame(
					spatial,
					canvas,
					{ widthPx: w, heightPx: h },
					pose(f),
					shot.regions,
					s,
					label,
				),
			);
		}
		const first = frames[start].sourceFrame,
			last = frames.at(-1).sourceFrame;
		pixels += w * h * (last - first + 1);
		verify(pixels <= 2000000000, label + " 原片解码范围过大，请先规范裁切");
		maps.push({
			input: shot.input,
			stream: video.index,
			first,
			last,
			start,
			end: frames.length,
			pieces,
		});
	}
	return { frames, maps, captions: await measure(ctx, recipe, render) };
}

export async function renderVisual(ctx, recipe, plan, files, dir, dest) {
	const { width, height, fps, visual, projection } = recipe;
	const { default: sharp } = await ctx.load("sharp");
	const { temp, ffmpeg } = ctx;
	const framePath = (type, f) =>
		join(temp, type + "-" + String(f).padStart(7, "0") + ".png");
	const seen = new Map();
	let previous;
	for (const [i, m] of projection.maps.entries()) {
		const name = "source" + i;
		await ffmpeg([
			"-protocol_whitelist",
			"file,pipe",
			"-i",
			files.get(m.input).path,
			"-map",
			"0:" + m.stream,
			"-vf",
			"setpts=PTS-STARTPTS,fps=" +
				fps +
				",trim=start_frame=" +
				m.first +
				":end_frame=" +
				(m.last + 1),
			"-start_number",
			String(m.first),
			join(temp, name + "-%07d.png"),
		]);
		for (let f = m.start; f < m.end; f++) {
			const { sourceFrame, crop } = projection.frames[f];
			const raw = framePath(name, sourceFrame);
			const frame = framePath("out", f);
			let overlay = [];
			if (plan.captions.length) {
				const idx = plan.captions.findIndex(
					(c) => c.startFrame <= f && f < c.endFrameExclusive,
				);
				const c = plan.captions[idx];
				const k =
					c?.highlights.find(
						(h) => h.startFrame <= f && f < h.endFrameExclusive,
					)?.index ?? -1;
				const key = idx + "/" + k;
				const alpha = framePath("alpha", f);
				if (seen.has(key)) await copyFile(seen.get(key), alpha);
				else {
					const part = c
						? [{ left: c.left, top: c.top, input: tile(temp, idx, k) }]
						: [];
					await sharp({
						create: { width, height, channels: 4, background: "#00000000" },
					})
						.composite(part)
						.png()
						.toFile(alpha);
					seen.set(key, alpha);
				}
				overlay = [{ input: alpha }];
			}
			const key = JSON.stringify([raw, crop]);
			const clean = overlay.length ? framePath("clean", f) : frame;
			if (key === previous)
				await copyFile(
					framePath(overlay.length ? "clean" : "out", f - 1),
					clean,
				);
			else
				await sharp(raw)
					.extract(crop)
					.resize(width, height, { fit: "fill" })
					.png()
					.toFile(clean);
			if (overlay.length)
				await sharp(clean).composite(overlay).png().toFile(frame);
			previous = key;
		}
	}
	const input = (type) => [
		"-framerate",
		String(fps),
		"-i",
		join(temp, type + "-%07d.png"),
	];
	const result = {};
	if (plan.captions.length) {
		result.alpha = join(dir, "captions.mov");
		await ffmpeg([
			...input("alpha"),
			"-c:v",
			"qtrle",
			"-pix_fmt",
			"argb",
			result.alpha,
		]);
	}
	const sound = visual.soundtrack
		? [
				"-protocol_whitelist",
				"file,pipe",
				"-i",
				files.get(visual.soundtrack).path,
				"-map",
				"0:v:0",
				"-map",
				"1:a:0",
				"-af",
				"aresample=48000,atrim=end_sample=" +
					Math.round((recipe.frames / fps) * 48000) +
					",asetpts=PTS-STARTPTS",
				"-ar",
				"48000",
				"-c:a",
				"aac",
			]
		: [];
	const encode = (src, out) =>
		ffmpeg([
			...input(src),
			...sound,
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-crf",
			"15",
			"-movflags",
			"+faststart",
			out,
		]);
	await encode("out", dest);
	if (result.alpha) {
		result.picture = join(dir, "picture.mp4");
		await encode("clean", result.picture);
	}
	result.mapping = join(dir, "visual-track.json");
	await writeFile(result.mapping, JSON.stringify({ projection, plan }), {
		mode: 0o600,
		flag: "wx",
	});
	return result;
}
