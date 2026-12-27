import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, realpathSync } from "node:fs";
import {
	copyFile,
	lstat,
	mkdtemp,
	open,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { id, importVideos, request, respond, tool } from "./footage-tools.mjs";
import { visualSpec, projectVisual, renderVisual } from "./visual-track.mjs";
import { attachVisual } from "./visual-binding.mjs";

const execute = promisify(execFile);
const text = z.string().trim().min(1).max(300);
const integer = z.number().int().min(0);
const size = integer.min(1).max(4096);
const unit = z.number().min(0).max(1);
const color = z.string().regex(/^#[a-f0-9]{6}([a-f0-9]{2})?$/i);
const rect = z.strictObject({
	x: integer,
	y: integer,
	width: size,
	height: size,
});
const fit = z.enum(["cover", "contain", "stretch"]);
const params = z.strictObject({
	text: z.string().trim().min(1).max(500).optional(),
	price: text.optional(),
	rank: integer.max(1000).optional(),
	font: z
		.string()
		.regex(/^[\p{L}\d _-]{1,80}$/u)
		.optional(),
	fontSize: size.max(400).optional(),
	color: color.optional(),
	background: color.optional(),
	opacity: unit.optional(),
	input: id.optional(),
	fit: fit.optional(),
	rotation: z.enum(["0", "90", "180", "270"]).optional(),
	flip: z.boolean().optional(),
});
const layer = rect.extend({
	id,
	type: z.enum([
		"image",
		"price",
		"comment",
		"ranking",
		"emoji",
		"label",
		"outro",
	]),
	params: params.default({}),
	startFrame: integer.default(0),
	endFrame: integer.optional(),
	motion: z.enum(["none", "fade", "rise"]).default("none"),
});
const recipeSpec = z.strictObject({
	kind: z.enum(["video", "still", "component", "page", "recording", "visual"]),
	visual: visualSpec.optional(),
	product: text,
	origin: text,
	rightsRef: text,
	width: size.default(1080),
	height: size.default(1920),
	background: color.default("#00000000"),
	fps: integer.min(1).max(60).default(30),
	frames: integer.min(1).max(3600).default(60),
	shared: params.default({}),
	layers: z.array(layer).max(24).default([]),
	imageBackend: z.enum(["sharp", "opencv"]).optional(),
	videoStream: integer.optional(),
	audioLanguage: z
		.string()
		.regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z]{2,4})?$/)
		.optional(),
	audioStream: z.union([integer, z.literal("none")]).optional(),
	spanAuthority: z.enum(["video", "audio"]).default("video"),
	startSeconds: z.number().min(0).optional(),
	endSeconds: z.number().positive().optional(),
});
const source = z.strictObject({
	id,
	path: z.string().optional(),
	sourceId: id.optional(),
});
const observation = z.strictObject({
	sourceTicks: integer,
	regions: z
		.array(
			z.strictObject({
				id,
				box: z.tuple([unit, unit, unit, unit]).nullable(),
			}),
		)
		.min(1)
		.max(16),
});
const projection = z.strictObject({
	width: size.max(32768),
	height: size.max(32768),
	fps: integer.min(1).max(120),
	sourceStartTicks: integer.default(0),
	targetStartTicks: integer.default(0),
	speed: z.number().min(0.05).max(20).default(1),
	margin: z.number().min(0).max(0.4).default(0.05),
	crop: rect.optional(),
	views: z
		.array(
			z.strictObject({
				width: size,
				height: size,
				fit: z.enum(["cover", "contain"]).default("cover"),
			}),
		)
		.min(1)
		.max(8),
	samples: z.array(observation).min(1).max(400),
});
const inputSchema = {
	libraryId: id,
	action: z.enum([
		"list",
		"get",
		"inspect",
		"regions",
		"plan",
		"render",
		"bind",
	]),
	recipeId: id.optional(),
	baseRevision: integer.optional(),
	revision: integer.min(1).optional(),
	outputDir: z.string().optional(),
	inputs: z.array(source).max(32).default([]),
	recipe: recipeSpec.optional(),
	projection: projection.optional(),
	importForReview: z.boolean().default(false),
	binding: z
		.strictObject({
			kind: z.enum([
				"textTracks",
				"approvedLayer",
				"alphaTrack",
				"visualTrack",
			]),
			projectId: id.optional(),
			sceneId: id.optional(),
			startTicks: integer.max(8 * 3600 * 120000).default(0),
			name: text,
			id: id.optional(),
			baseRevision: integer.default(0),
			releaseId: id.optional(),
		})
		.optional(),
};

function check(ok, message) {
	if (!ok) throw Error(message);
}
const cliPath = () =>
	process.env.MOIRAI_HYPIT_CLI ??
	resolve(
		import.meta.dirname,
		"../../engine/node_modules/@hypit/hypit/bin/hypit.mjs",
	);
let installed;
async function install() {
	const cli = pathToFileURL(realpathSync(cliPath()));
	const anchored = createRequire(cli);
	const load = (name) => import(pathToFileURL(anchored.resolve(name)).href);
	const core = (name) =>
		import(new URL("../packages/" + name + "/src/index.ts", cli).href);
	const { register } = await load("tsx/esm/api");
	register();
	const resolver = await import(
		new URL("../packages/loader/src/node/distribution-resolution.ts", cli).href
	);
	resolver.installDistributionPackageResolution([
		realpathSync(new URL("../", cli)),
	]);
	return { load, core };
}
async function runtime(temp, imageBackend = "sharp") {
	const { load, core } = await (installed ??= install());
	const { FileResourceStore } = await load("@hypit/runtime-local");
	const resources = new FileResourceStore(join(temp, "resources"));
	const { EndpointRegistry } = await core("executor");
	const registry = new EndpointRegistry();
	const { createLocalMediaProvider } = await load("@hypit/media-local");
	await createLocalMediaProvider({ processTimeoutMs: 600000 }).install(
		registry,
	);
	const media = await load("@hypit/media");
	const operations = await load("@hypit/media-operations");
	const { blobTypes } = await core("blob");
	const { canonicalize } = await core("protocol");
	async function fulfill(
		action,
		returns,
		details,
		capability = operations.mediaOperationsCapabilities[action],
	) {
		const need = {
			id: "need:" + action,
			capability,
			returns,
			constraints: canonicalize(details),
			result: "record:" + action,
		};
		const resolved = registry.resolve(need);
		check(
			resolved.status === "resolved" &&
				resolved.registration.kind === "immediate",
			"本地处理能力不可用 " + action,
		);
		const { value } = await resolved.registration.handler({
			command: { kind: "fulfill-need", id: "command:" + action, need },
			resources,
			credentials: {},
			need,
		});
		return value.kind === "inline" ? value.value : value;
	}
	const exportBlob = async (ref, path) =>
		pipeline(
			await resources.open(ref.resource),
			createWriteStream(path, { flags: "wx", mode: 0o600 }),
		);
	let raster;
	if (imageBackend === "opencv") {
		const { createLocalOpenCvImageProvider } = await load(
			"@hypit/provider-image-opencv-local",
		);
		const { imageOperationsCapabilities } = await load(
			"@hypit/image-operations",
		);
		await createLocalOpenCvImageProvider({
			pythonExecutable: process.env.MOIRAI_OPENCV_PYTHON ?? "python3",
			processTimeoutMs: 120000,
		}).install(registry);
		raster = async (action, details, path) =>
			exportBlob(
				await fulfill(
					"image-" + action,
					blobTypes.blob,
					details,
					imageOperationsCapabilities[action],
				),
				path,
			);
	}
	return {
		load,
		resources,
		operations,
		media,
		fulfill,
		blobTypes,
		exportBlob,
		imageBackend,
		raster,
	};
}
const ffmpeg = async (args) =>
	execute("ffmpeg", ["-nostdin", "-loglevel", "error", "-n", ...args], {
		timeout: 600000,
		maxBuffer: 2 ** 20,
	});
const probe = async (path) =>
	JSON.parse(
		(
			await execute(
				"ffprobe",
				[
					"-v",
					"error",
					"-protocol_whitelist",
					"file,pipe",
					"-show_entries",
					"stream=index,codec_type,width,height,codec_name,time_base,start_time,duration,nb_frames,sample_rate,sample_aspect_ratio:stream_tags=language:stream_side_data=rotation:stream_disposition=attached_pic:format=duration",
					"-of",
					"json",
					path,
				],
				{ timeout: 60000 },
			)
		).stdout,
	);

async function fileDigest(path) {
	const hash = createHash("sha256");
	for await (const bytes of createReadStream(path)) hash.update(bytes);
	return hash.digest("hex");
}
async function regular(path, dir = false) {
	check(path && isAbsolute(path), "需要已授权的本机绝对路径");
	const stat = await lstat(path);
	check(dir ? stat.isDirectory() : stat.isFile(), "路径类型错误，禁止符号链接");
	return realpath(path);
}
const types = {
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".mkv": "video/x-matroska",
	".webm": "video/webm",
	".m4v": "video/mp4",
	".avi": "video/x-msvideo",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".html": "text/html",
	".htm": "text/html",
};
// Never hand a renamed playlist, URL list, or document to a container probe.
async function verifyContainer(path, wave = false) {
	const fd = await open(path, "r");
	try {
		const magic = Buffer.alloc(12);
		const { bytesRead } = await fd.read(magic, 0, magic.length, 0);
		check(
			bytesRead === 12 &&
				(wave
					? magic.toString("ascii", 0, 4) === "RIFF" &&
						magic.toString("ascii", 8, 12) === "WAVE"
					: ["ftyp", "moov", "mdat", "wide", "free", "skip"].includes(
							magic.toString("ascii", 4, 8),
						) ||
						magic.readUInt32BE(0) === 0x1a45dfa3 ||
						(magic.toString("ascii", 0, 4) === "RIFF" &&
							magic.toString("ascii", 8, 12) === "AVI ")),
			"需要本地视频容器，禁止播放列表或外部引用",
		);
	} finally {
		await fd.close();
	}
}
async function collect(libraryId, entries, temp, kind, soundtrack) {
	const files = new Map();
	const inputs = [];
	const family =
		kind === "page"
			? "text/"
			: kind === "video" || kind === "recording" || kind === "visual"
				? "video/"
				: "image/";
	for (const item of entries) {
		check(
			!files.has(item.id) && !!item.path !== !!item.sourceId,
			"同一输入必须选择一个本地文件或原片 ID",
		);
		let path;
		if (item.sourceId) {
			check(family === "video/", "原片 ID 只支持录像或视频");
			const res = await request(
				libraryId,
				"media/source/" + item.sourceId + "/original",
				undefined,
				{ streamOut: true },
			);
			path = join(temp, "source-" + item.id + ".mp4");
			await pipeline(
				res.body,
				createWriteStream(path, { flags: "wx", mode: 0o600 }),
			);
		} else path = await regular(item.path);
		const mime = Object.hasOwn(types, extname(path).toLowerCase())
			? types[extname(path).toLowerCase()]
			: null;
		const audio =
			kind === "visual" && item.id === soundtrack && mime?.startsWith("audio/");
		check(mime?.startsWith(family) || audio, "不支持的素材格式");
		const { size } = await lstat(path);
		check(
			size > 0 &&
				size <=
					(family === "text/"
						? 2 ** 21
						: family === "image/"
							? 64 * 2 ** 20
							: 20 * 2 ** 30),
			"素材过大或为空",
		);
		if (family === "video/") await verifyContainer(path, mime === "audio/wav");
		const sha256 = await fileDigest(path);
		const ref = {
			id: item.id,
			name: basename(path),
			sha256,
			...(item.sourceId ? { sourceId: item.sourceId } : {}),
		};
		files.set(item.id, { ref, path, mime });
		inputs.push(ref);
	}
	return { files, inputs };
}

async function streams(ctx, asset) {
	const { resources, media, fulfill } = ctx;
	const source = await resources.putStream(
		createReadStream(asset.path),
		asset.mime,
	);
	const inspection = await fulfill("inspect", media.mediaTypes.inspection, {
		source,
	});
	media.verifyMediaInspection(inspection);
	const { streams } = await probe(asset.path);
	return {
		source,
		inspection,
		streams: inspection.streams.map((s) => ({
			...s,
			language: streams.find((t) => t.index === s.index)?.tags?.language,
		})),
	};
}
export function audioTrack(channels, recipe) {
	if (!recipe.audioLanguage) return recipe.audioStream;
	if (recipe.audioStream != null) throw Error("语种与音轨编号只能指定一个");
	const aliases = {
		chi: "zh",
		zho: "zh",
		cmn: "zh",
		eng: "en",
		jpn: "ja",
		kor: "ko",
		fra: "fr",
		fre: "fr",
		deu: "de",
		ger: "de",
		spa: "es",
		rus: "ru",
		por: "pt",
	};
	const normal = (tag) => {
		const [lang, ...area] = (tag ?? "").toLowerCase().split("-");
		return [aliases[lang] ?? lang, ...area].join("-");
	};
	const preferred = normal(recipe.audioLanguage);
	const available = channels.filter((c) => c.kind === "audio" && c.language);
	const exact = available.filter((c) => normal(c.language) === preferred);
	const matches = exact.length
		? exact
		: available.filter(
				(c) => normal(c.language).split("-")[0] === preferred.split("-")[0],
			);
	if (matches.length !== 1)
		throw Error(
			matches.length
				? "同一语种存在多路音频，请明确指定音轨编号"
				: "缺少目标语种的音轨，请检查语言标签",
		);
	return matches[0].index;
}
async function normalize(ctx, asset, recipe, temp, dest) {
	const { operations, media, fulfill, exportBlob } = ctx;
	const { source, inspection, streams: channels } = await streams(ctx, asset);
	const {
		fps,
		videoStream,
		spanAuthority,
		startSeconds = 0,
		endSeconds,
	} = recipe;
	const frameRate = { numerator: fps, denominator: 1 };
	const audioStream = audioTrack(channels, recipe);
	const selection = operations.selectMediaStreams(
		inspection,
		operations.sealMediaSelectionRequest({
			video:
				videoStream == null
					? { mode: "primary-moving" }
					: { mode: "stream-index", streamIndex: videoStream },
			audio:
				audioStream === "none" ||
				(audioStream == null && !channels.some((c) => c.kind === "audio"))
					? { mode: "none" }
					: audioStream == null
						? { mode: "default" }
						: { mode: "stream-index", streamIndex: audioStream },
			spanAuthority,
			frameRate,
		}),
	);
	const normalized = await fulfill("normalize", media.mediaTypes.synchronized, {
		source,
		inspection,
		selection,
		frameRate,
		audio: {
			sampleRate: 48000,
			channels: 2,
			codec: "pcm_s16le",
			loudness: "preserve",
		},
	});
	media.verifySynchronizedMedia(normalized);
	const video = join(temp, "normalized.mp4"),
		audio = join(temp, "aligned.wav");
	await exportBlob(normalized.visual.artifact, video);
	if (normalized.audio) await exportBlob(normalized.audio.artifact, audio);
	const from = Math.round(startSeconds * fps),
		to =
			endSeconds == null
				? normalized.frameDomain.frameCount
				: Math.round(endSeconds * fps);
	check(
		to > from && to <= normalized.frameDomain.frameCount,
		"采集时间范围超出原片",
	);
	const cut = from > 0 || to !== normalized.frameDomain.frameCount;
	const args = [
		"-i",
		video,
		...(normalized.audio ? ["-i", audio] : []),
		"-map",
		"0:v:0",
	];
	if (cut)
		args.push(
			"-vf",
			"trim=start_frame=" + from + ":end_frame=" + to + ",setpts=PTS-STARTPTS",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
		);
	else args.push("-c:v", "copy");
	if (normalized.audio) {
		args.push("-map", "1:a:0", "-c:a", "aac", "-b:a", "192k");
		if (cut)
			args.push(
				"-af",
				"atrim=start_sample=" +
					Math.round((48000 * from) / fps) +
					":end_sample=" +
					Math.round((48000 * to) / fps) +
					",asetpts=PTS-STARTPTS",
			);
	}
	await ffmpeg([...args, "-movflags", "+faststart", dest]);
	return {
		channels,
		selection,
		frameDomain: normalized.frameDomain,
		from,
		to,
		sampleFrames: normalized.audio
			? media.synchronizedMediaSampleFrames(normalized)
			: 0,
	};
}

async function renderStill(ctx, path, recipe, dest) {
	const { resources, fulfill, blobTypes, exportBlob } = ctx;
	const source = await resources.putStream(createReadStream(path), "image/png");
	const ref = await fulfill("renderStill", blobTypes.blob, {
		request: {
			frameRate: { numerator: recipe.fps, denominator: 1 },
			frameCount: recipe.frames,
			output: { container: "mp4", codec: "h264", pixelFormat: "yuv420p" },
			segments: [{ startFrame: 0, endFrameExclusive: recipe.frames, source }],
		},
	});
	await exportBlob(ref, dest);
}

async function project(libraryId, p) {
	const { load } = await (installed ??= install());
	const { sealTimeline } = await load("@hypit/timeline");
	const { resolveRegionEvidence } = await load("@hypit/region-evidence");
	const { mapSpatialFrameBounds, resolveContentFit } =
		await load("@hypit/spatial");
	const crop = p.crop ?? { x: 0, y: 0, width: p.width, height: p.height };
	check(
		crop.x + crop.width <= p.width && crop.y + crop.height <= p.height,
		"来源裁切越界",
	);
	const center = { x: 0.5, y: 0.5 };
	const timeline = sealTimeline({
		id: "observed",
		frameRate: { numerator: p.fps, denominator: 1 },
		frameCount: 1,
	});
	const observed = p.samples.map(({ sourceTicks, regions }) => {
		const evidence = resolveRegionEvidence(
			{
				path: "observations",
				properties: {
					series: regions.map(({ id, box }) => ({ id, regions: [box] })),
				},
			},
			{ xPx: 0, yPx: 0, widthPx: p.width, heightPx: p.height },
			timeline,
		);
		return {
			sourceTicks,
			regions: evidence.series.map(({ id, frames }) => ({
				id,
				box: frames[0],
			})),
		};
	});
	const views = p.views.map(({ width, height, fit }) => {
		const canvas = { xPx: 0, yPx: 0, widthPx: width, heightPx: height };
		const transform = resolveContentFit(
			canvas,
			{ widthPx: crop.width, heightPx: crop.height },
			{
				sizing: fit,
				framePoint: center,
				contentPoint: center,
				offsetPx: { x: 0, y: 0 },
				constraint: "bounded",
			},
		);
		const samples = observed.map(({ sourceTicks, regions }) => ({
			sourceTicks,
			regions: regions.map(({ id, box }) => ({
				id,
				box: !box
					? null
					: mapSpatialFrameBounds(
							{ ...box, xPx: box.xPx - crop.x, yPx: box.yPx - crop.y },
							transform,
						),
			})),
		}));
		return {
			canvas,
			samples,
			content: mapSpatialFrameBounds(
				{ xPx: 0, yPx: 0, widthPx: crop.width, heightPx: crop.height },
				transform,
			),
		};
	});
	const { fps, sourceStartTicks, targetStartTicks, speed, margin } = p;
	return request(libraryId, "material-recipes", {
		action: "regions",
		fps,
		sourceStartTicks,
		targetStartTicks,
		speed,
		margin,
		views,
	});
}
const chrome = () =>
	process.env.MOIRAI_CHROME_PATH ??
	(process.platform === "darwin"
		? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
		: process.platform === "win32"
			? join(
					process.env.ProgramFiles ?? "C:\\Program Files",
					"Google",
					"Chrome",
					"Application",
					"chrome.exe",
				)
			: "/usr/bin/google-chrome");
const escapeHtml = (s) =>
	s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function textStyle(entry) {
	const { params: p, type } = entry;
	const background =
		p.background ??
		{ comment: "#fff2dc", price: "#a9182c", ranking: "#152e26" }[type] ??
		"#00000000";
	const color = p.color ?? (type === "comment" ? "#242424" : "#ffffff");
	return {
		color,
		background,
		font: p.font ?? "PingFang SC",
		fontSize:
			p.fontSize ?? Math.max(1, Math.min(48, Math.floor(entry.height * 0.5))),
		opacity: p.opacity ?? 1,
	};
}
function textCard(entry) {
	const { color, background, font, fontSize } = textStyle(entry);
	const radius = { comment: 24, price: 18, ranking: 12 }[entry.type] ?? 0;
	return (
		"<style>html,body{margin:0;background:transparent}div{box-sizing:border-box;display:grid;place-items:center;white-space:pre-wrap;overflow-wrap:anywhere;text-align:center;width:100vw;height:100vh;overflow:hidden;color:" +
		color +
		";border-radius:" +
		radius +
		"px;background:" +
		background +
		";font:700 " +
		fontSize +
		'px/1.15 "' +
		font +
		'",sans-serif}</style><div>' +
		escapeHtml(entry.display) +
		"</div>"
	);
}
// Screenshots are deliberately separate from frame programs. Only the latter
// contain scripts generated by the pinned compiler, never an input document.
async function capture(ctx, pages) {
	if (!pages.length) return;
	const { withCapture } = await ctx.load("@hypit/browser-capture");
	const guard =
		"<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none';style-src 'unsafe-inline';img-src data:;form-action 'none';base-uri 'none'\">";
	await withCapture(
		{
			timeoutMs: 18000,
			launch: {
				executablePath: chrome(),
				headless: true,
				args: [
					"--disable-background-networking",
					"--disable-sync",
					"--disable-extensions",
					"--no-first-run",
				],
			},
		},
		async ({ page, screenshot }) => {
			await page.setJavaScriptEnabled(false);
			await page.setRequestInterception(true);
			page.on("request", (r) => {
				void (
					r.url().startsWith("data:image/") ? r.continue() : r.abort()
				).catch(() => {});
			});
			await page.setOfflineMode(true);
			for (const { width, height, html, path } of pages) {
				await page.setViewport({ width, height, deviceScaleFactor: 1 });
				await page.setContent(
					"<!doctype html><meta charset=utf-8>" + guard + html,
					{ waitUntil: "load" },
				);
				await screenshot({ path, type: "png", omitBackground: true });
			}
		},
	);
}
function localPage(html) {
	check(
		!/<\s*(?:script|iframe|frame|object|embed|form|base|svg|link|video|audio|canvas)\b|http-equiv|\bon[a-z]+\s*=|javascript:|@import|(?:https?|file):\/\/|url\s*\((?!\s*["']?data:image\/(?:png|webp|jpeg);base64)|\bsrc\s*=\s*["']?(?!["']?data:image\/(?:png|webp|jpeg);base64)/i.test(
			html,
		),
		"仅接收自有静态页面和内嵌图片，请先移除脚本、外链和活动内容",
	);
	return (
		html +
		"<style>*{animation:none!important;transition:none!important}</style>"
	);
}
const color8 = (s) => (s.length === 7 ? s + "ff" : s);
async function renderImage(ctx, asset, layer, path) {
	const image = await ctx.load("@hypit/image-operations");
	const { default: sharp } = await ctx.load("sharp");
	const { params: p, width, height } = layer;
	const source = await ctx.resources.putStream(
		createReadStream(asset.path),
		asset.mime,
	);
	const { operations } = image.sealImageTransformProgram({
		operations: [
			...(Number(p.rotation)
				? [{ kind: "rotate", degrees: Number(p.rotation) }]
				: []),
			...(p.flip ? [{ kind: "flip", axis: "horizontal" }] : []),
			{
				kind: "resize",
				width,
				height,
				fit: p.fit ?? "contain",
				interpolation: "lanczos",
				background: "#00000000",
			},
		],
	});
	const program = image.imageTransformRequest(source, operations);
	let picture = sharp(asset.path, {
		limitInputPixels: 60000000,
		failOn: "error",
	});
	const { format, pages } = await picture.metadata();
	check(
		["jpeg", "png", "webp"].includes(format) && (!pages || pages === 1),
		"只支持单帧商品图片",
	);
	if (ctx.raster) return ctx.raster("transform", program, path);
	for (const op of program.operations) {
		if (op.kind === "rotate") picture = picture.rotate(op.degrees);
		if (op.kind === "flip")
			picture = sharp(await picture.png().toBuffer()).flop();
		if (op.kind === "resize")
			picture = picture.resize(op.width, op.height, {
				fit: op.fit === "stretch" ? "fill" : op.fit,
				background: op.background,
				kernel: "lanczos3",
			});
	}
	await picture.ensureAlpha().png().toFile(path);
}
async function rasterLayers(ctx, plan, assets, dir, root, previous) {
	const pages = [],
		files = [],
		evidence = [];
	for (const entry of plan.layers) {
		const { id, type, params: p, cacheKey, width, height } = entry;
		check(/^[a-f0-9]{64}$/.test(cacheKey), "无效图层缓存标识");
		const path = join(dir, "layer-" + cacheKey + ".png");
		if (files.includes(path)) {
			files.push(path);
			evidence.push({ id, cacheKey, reused: true });
			continue;
		}
		const old =
			(previous?.evidence?.imageBackend ?? "sharp") === ctx.imageBackend &&
			previous?.evidence?.layers?.find((l) => l.cacheKey === cacheKey);
		let reused = false;
		if (old && /^[a-f0-9]{64}$/.test(old.sha256)) {
			const folder = previous.evidence.folder;
			if (/^moirai-material-[\w-]+$/.test(folder) && /^[\w-]+$/.test(old.id)) {
				const src = join(root, folder, "layer-" + cacheKey + ".png");
				try {
					check((await regular(src)) === src, "缓存路径已变化");
					if ((await fileDigest(src)) === old.sha256) {
						await copyFile(src, path);
						reused = true;
					}
				} catch (e) {
					if (e.code !== "ENOENT") throw e;
				}
			}
		}
		if (!reused) {
			if (type === "image")
				await renderImage(ctx, assets.get(p.input), entry, path);
			else pages.push({ html: textCard(entry), width, height, path });
		}
		files.push(path);
		evidence.push({ id, cacheKey, reused });
	}
	await capture(ctx, pages);
	for (const [i, path] of files.entries()) {
		const item = evidence[i];
		item.sha256 = await fileDigest(path);
		item.source = await ctx.resources.putStream(
			createReadStream(path),
			"image/png",
		);
	}
	return { files, evidence };
}
async function composite(ctx, recipe, plan, rasters, path) {
	const image = await ctx.load("@hypit/image-operations");
	const { default: sharp } = await ctx.load("sharp");
	const { width, height } = recipe;
	const request = image.imageComposeRequest({
		canvas: { widthPx: width, heightPx: height },
		background: color8(recipe.background),
		layers: plan.layers.map((p, i) => ({
			source: rasters.evidence[i].source,
			frame: { xPx: p.x, yPx: p.y, widthPx: p.width, heightPx: p.height },
			fit: "stretch",
			interpolation: "lanczos",
			opacity: p.params.opacity ?? 1,
		})),
	});
	if (ctx.raster) return ctx.raster("compose", request, path);
	const layers = [];
	for (const [i, l] of request.layers.entries()) {
		const input = await sharp(rasters.files[i])
			.ensureAlpha()
			.linear([1, 1, 1, l.opacity], [0, 0, 0, 0])
			.png()
			.toBuffer();
		layers.push({ input, left: l.frame.xPx, top: l.frame.yPx });
	}
	await sharp({
		create: { width, height, channels: 4, background: request.background },
	})
		.composite(layers)
		.png()
		.toFile(path);
}

function keyframes(entry, fps) {
	if (entry.motion === "none" || entry.endFrame - entry.startFrame < 2)
		return {};
	const style = (amount) => [
		{ name: "opacity", value: amount * (entry.params.opacity ?? 1) },
		...(entry.motion === "rise"
			? [{ name: "transform", value: "translateY(" + (1 - amount) * 40 + "%)" }]
			: []),
	];
	const final = Math.min(
		Math.ceil(fps * 0.32),
		entry.endFrame - entry.startFrame - 1,
	);
	return {
		animation: {
			keyframes: [
				{ atFrame: 0, style: style(0) },
				{ atFrame: final, style: style(1), easing: "ease-out" },
			],
		},
	};
}
async function component(ctx, recipe, plan, rasters, dir, temp, dest) {
	const { sealTimeline } = await ctx.load("@hypit/timeline");
	const { sealComposition, sealVisualTrack, VISUAL_IR_V1 } =
		await ctx.load("@hypit/composition");
	const {
		compileHtmlProgram,
		materializeHtmlProgram,
		assertHtmlProgram,
		assertHtmlFrameIndex,
	} = await ctx.load("@hypit/html-program");
	const { withCapture } = await ctx.load("@hypit/browser-capture");
	const { width, height, frames, fps, background } = recipe;
	check(width * height * frames <= 1500000000, "动效过长，请拆分或降低分辨率");
	const timeline = sealTimeline({
		id: "moirai-material",
		frameRate: { numerator: fps, denominator: 1 },
		frameCount: frames,
	});
	const presents = plan.layers.map((p, i) => ({
		id: p.id,
		order: i,
		z: i,
		span: { startFrame: p.startFrame, endFrameExclusive: p.endFrame },
		elements: [
			{
				id: "art",
				order: 0,
				kind: "image",
				artifact: rasters.evidence[i].source,
				style: [
					{ name: "position", value: "absolute" },
					{ name: "left", value: p.x + "px" },
					{ name: "top", value: p.y + "px" },
					{ name: "width", value: p.width + "px" },
					{ name: "height", value: p.height + "px" },
					{ name: "opacity", value: p.params.opacity ?? 1 },
				],
				...keyframes(p, fps),
			},
		],
	}));
	const track = sealVisualTrack({
		timelineId: timeline.id,
		visualIr: VISUAL_IR_V1,
		id: "components",
		presents,
	});
	const program = compileHtmlProgram(
		sealComposition({
			id: "moirai",
			canvas: { width, height, clearColor: background },
			tracks: [track],
		}),
		timeline,
	);
	assertHtmlProgram(program);
	const data = new Map();
	for (const { artifact } of program.artifacts) {
		const bytes = await ctx.resources.get(artifact.resource);
		data.set(
			artifact.resource,
			"data:image/png;base64," + Buffer.from(bytes).toString("base64"),
		);
	}
	const html = materializeHtmlProgram(program, (artifact) =>
		data.get(artifact.resource),
	);
	const preview = join(dir, "preview.png");
	const alpha = join(dir, "alpha.mov");
	const frame = (i) =>
		join(temp, "frame-" + String(i).padStart(6, "0") + ".png");
	// The provider's normal video path is opaque. Capture this compiler-produced
	// program with a transparent background on its own frame clock.
	await withCapture(
		{
			timeoutMs: 20000,
			launch: {
				executablePath: chrome(),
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
			await page.setRequestInterception(true);
			page.on("request", (r) => {
				void (
					r.url().startsWith("data:image/png;") ? r.continue() : r.abort()
				).catch(() => {});
			});
			await page.setOfflineMode(true);
			await page.setViewport({ width, height, deviceScaleFactor: 1 });
			await page.setContent(html, { waitUntil: "load" });
			await page.evaluate(async () => {
				await Promise.all([...document.images].map((im) => im.decode()));
				await window.__hypitFrameProgram.prepare();
			});
			let previous = "";
			for (let i = 0; i < frames; i++) {
				assertHtmlFrameIndex(program, i);
				const pose = JSON.stringify(
					presents.map(({ span, elements }) =>
						i < span.startFrame || i >= span.endFrameExclusive
							? -1
							: Math.min(
									i - span.startFrame,
									elements[0].animation?.keyframes.at(-1).atFrame ?? 0,
								),
					),
				);
				if (pose === previous) {
					await copyFile(frame(i - 1), frame(i));
					continue;
				}
				await page.evaluate((f) => window.__hypitFrameProgram.applyFrame(f), i);
				await page.screenshot({
					path: frame(i),
					type: "png",
					omitBackground: true,
				});
				previous = pose;
			}
		},
	);
	await copyFile(frame(Math.floor(frames / 2)), preview);
	await ffmpeg([
		"-framerate",
		String(fps),
		"-i",
		join(temp, "frame-%06d.png"),
		"-c:v",
		"qtrle",
		"-pix_fmt",
		"argb",
		alpha,
		"-c:v",
		"libx264",
		"-crf",
		"15",
		"-pix_fmt",
		"yuv420p",
		"-movflags",
		"+faststart",
		dest,
	]);
	return { alpha, preview };
}
async function review(libraryId, dest, recipe, previous) {
	const {
		items: [item],
	} = await importVideos({
		libraryId,
		path: dest,
		product: recipe.product,
		batch: "素材加工",
		limit: 1,
	});
	check(item?.sourceId, item?.error ?? "成品未进入素材库");
	const shotId =
		item.duplicate && item.sourceId === previous?.sourceId
			? previous.shotId
			: undefined;
	return { sourceId: item.sourceId, shotId, duplicate: item.duplicate };
}

async function bind(libraryId, record, b) {
	check(record.recipe.kind === "component", "需要已有组件配方");
	const origin = {
		recipeId: record.id,
		revision: record.revision,
		fingerprint: record.plan.fingerprint,
	};
	const common = {
		name: b.name,
		baseRevision: b.baseRevision,
		...(b.id ? { id: b.id } : {}),
	};
	if (b.kind === "textTracks") {
		const layers = record.plan.captionLayers;
		const materialLayers = record.plan.layers
			.filter((l) => l.type !== "image")
			.map((l) => ({
				id: l.id,
				x: l.x,
				y: l.y,
				width: l.width,
				height: l.height,
				motion: l.motion,
				motionTicks: Math.round(
					((keyframes(l, record.recipe.fps).animation?.keyframes.at(-1)
						.atFrame ?? 0) *
						120000) /
						record.recipe.fps,
				),
				...textStyle(l),
			}));
		const notes = JSON.stringify({
			...origin,
			schema: "moirai.material.text.v1",
			width: record.recipe.width,
			height: record.recipe.height,
			materialLayers,
		});
		check(layers.length, "该组件没有文字图层");
		const asset = await request(libraryId, "creative", {
			...common,
			kind: "tracks",
			content: { notes, layers },
		});
		return {
			asset,
			editable: [
				"text",
				"timing",
				"font",
				"color",
				"position",
				"opacity",
				"motion keyframes",
			],
			baked: [],
			excluded: ["images", "CSS border radius"],
			notes,
		};
	}
	check(
		b.releaseId && record.receipt?.sourceId,
		"需要此配方对应的已审核入库版本",
	);
	const { footage } = await request(libraryId, "releases/" + b.releaseId);
	check(
		footage.sourceId === record.receipt.sourceId &&
			footage.sourceSha256 === record.receipt.sha256,
		"入库版本不是这个配方的渲染结果",
	);
	const component = {
		kind: "layer",
		parameter: "material",
		sourceRef: record.id,
		renderedReleaseId: b.releaseId,
	};
	const notes = JSON.stringify(origin);
	const asset = await request(libraryId, "creative", {
		...common,
		kind: "component",
		content: { notes, component },
	});
	return {
		asset,
		editable: ["clip"],
		baked: ["motion", "text", "layout", "background"],
		notes,
	};
}
async function render(
	{ libraryId, recipeId, recipe, baseRevision, importForReview },
	ctx,
	assets,
	root,
	temp,
	plan,
	previousReceipt,
) {
	const dir = await mkdtemp(join(root, "moirai-material-"));
	const dest = join(dir, "result.mp4");
	let artifacts = {};
	const evidence = {
		folder: basename(dir),
		...(plan.layers.some((l) => l.type === "image")
			? { imageBackend: ctx.imageBackend }
			: {}),
	};
	if (recipe.kind === "visual") {
		artifacts = await renderVisual(
			{ ...ctx, temp, ffmpeg, fileDigest },
			recipe,
			plan,
			assets,
			dir,
			dest,
		);
		evidence.mappingSha256 = await fileDigest(artifacts.mapping);
		if (artifacts.picture)
			evidence.pictureSha256 = await fileDigest(artifacts.picture);
		if (artifacts.alpha)
			evidence.alphaSha256 = await fileDigest(artifacts.alpha);
	} else if (recipe.kind === "video" || recipe.kind === "recording") {
		evidence.streams = await normalize(
			ctx,
			assets.values().next().value,
			recipe,
			temp,
			dest,
		);
	} else {
		const preview = join(dir, "preview.png");
		if (recipe.kind === "page") {
			const input = assets.values().next().value;
			const html = localPage(await readFile(input.path, "utf8"));
			await capture(ctx, [
				{ width: recipe.width, height: recipe.height, html, path: preview },
			]);
			evidence.capture = {
				kind: "static-offline",
				at: new Date().toISOString(),
				sha256: await fileDigest(preview),
			};
		} else {
			const rasters = await rasterLayers(
				ctx,
				plan,
				assets,
				dir,
				root,
				previousReceipt,
			);
			evidence.layers = rasters.evidence.map(
				({ id, reused, sha256, cacheKey }) => ({
					id,
					reused,
					sha256,
					cacheKey,
				}),
			);
			if (recipe.kind === "component") {
				artifacts = await component(
					ctx,
					recipe,
					plan,
					rasters,
					dir,
					temp,
					dest,
				);
				evidence.alphaSha256 = await fileDigest(artifacts.alpha);
			} else await composite(ctx, recipe, plan, rasters, preview);
		}
		if (recipe.kind !== "component") {
			await renderStill(ctx, preview, recipe, dest);
			artifacts = { preview };
		}
	}
	for (const { ref, path } of assets.values())
		check((await fileDigest(path)) === ref.sha256, "加工期间输入已变化");
	const sha256 = await fileDigest(dest);
	evidence.probe = await probe(dest);
	const video = evidence.probe.streams.find((s) => s.codec_type === "video");
	const expectedFrames = evidence.streams
		? evidence.streams.to - evidence.streams.from
		: recipe.frames;
	check(
		video && Number(video.nb_frames) === expectedFrames,
		"导出帧数与配方不一致",
	);
	if (
		evidence.streams?.selection.audioStreamIndex != null ||
		recipe.visual?.soundtrack
	) {
		const audio = evidence.probe.streams.find((s) => s.codec_type === "audio");
		check(
			audio &&
				Math.abs(Number(audio.duration) - expectedFrames / recipe.fps) <= 0.025,
			"音轨缺失或未对齐",
		);
	}
	const manifest = join(dir, "material.json");
	const reviewInfo = importForReview
		? await review(libraryId, dest, recipe, previousReceipt)
		: {};
	const receipt = {
		sha256,
		sourceId: reviewInfo.sourceId,
		shotId: reviewInfo.shotId,
		evidence,
	};
	const recorded = await request(libraryId, "material-recipes", {
		action: "record",
		createDraft: importForReview && !reviewInfo.duplicate,
		id: recipeId,
		baseRevision,
		recipe,
		receipt,
	});
	await writeFile(manifest, JSON.stringify(recorded, null, 2), {
		flag: "wx",
		mode: 0o600,
	});
	return {
		id: recorded.id,
		revision: recorded.revision,
		plan,
		receipt: recorded.receipt,
		duplicate: reviewInfo.duplicate,
		manifest,
		video: dest,
		...artifacts,
	};
}

export async function materialOperation(raw) {
	const args = z.strictObject(inputSchema).parse(raw);
	const {
		action,
		libraryId,
		recipeId,
		recipe,
		inputs,
		baseRevision,
		revision,
	} = args;
	if (action === "list") return request(libraryId, "material-recipes");
	if (action === "regions") {
		check(args.projection, "请提供来源尺寸、采样框与目标画幅");
		return project(libraryId, args.projection);
	}
	if (action === "get" || action === "bind") {
		check(recipeId, "请提供配方 ID");
		const record = await request(
			libraryId,
			"material-recipes/" + recipeId + (revision ? "/" + revision : ""),
		);
		if (action === "get") return record;
		check(args.binding && revision, "绑定时需指定配方版本与目标类型");
		if (["alphaTrack", "visualTrack"].includes(args.binding.kind)) {
			const root = await regular(args.outputDir, true);
			return attachVisual({
				record,
				root,
				binding: args.binding,
				ffmpeg,
				fileDigest,
				regular,
			});
		}
		return bind(libraryId, record, args.binding);
	}
	check(action === "inspect" || (recipeId && recipe), "请指定配方及 ID");
	const root = await regular(args.outputDir, true);
	const temp = await mkdtemp(join(root, ".moirai-processing-"));
	try {
		const { files, inputs: refs } = await collect(
			libraryId,
			inputs,
			temp,
			recipe?.kind ?? "video",
			recipe?.visual?.soundtrack,
		);
		if (action === "inspect") {
			check(refs.length === 1, "请只选择一条原片");
			const { streams: channels } = await streams(
				await runtime(temp),
				files.values().next().value,
			);
			return { input: refs[0], streams: channels };
		}
		const resolved = { ...recipe, inputs: refs };
		let context;
		check(!recipe.visual || recipe.kind === "visual", "仅画面配方支持 visual");
		if (recipe.kind === "visual") {
			context = await runtime(temp);
			resolved.projection = await projectVisual(
				{ ...context, temp, chrome, probe },
				recipe,
				files,
				action === "render",
			);
		}
		const preview = await request(libraryId, "material-recipes", {
			action: "plan",
			id: recipeId,
			recipe: resolved,
		});
		if (action === "plan")
			return { id: preview.id, revision: preview.revision, plan: preview.plan };
		if (preview.plan.cropped?.length && !recipe.visual?.allowCrop) {
			throw Error(
				"保护区域被裁切，请调整构图后重试 " +
					JSON.stringify(preview.plan.cropped[0]),
			);
		}
		check(
			preview.revision === baseRevision,
			"请提供当前配方 baseRevision，新建时填 0",
		);
		return await render(
			{ ...args, recipe: resolved },
			context ?? (await runtime(temp, recipe.imageBackend)),
			files,
			root,
			temp,
			preview.plan,
			preview.previousReceipt,
		);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}
export function registerMaterialOperations(server) {
	tool(
		server,
		"moirai_material",
		"素材加工。inspect 查选轨与原时基。regions 用 Agent 观测框检查裁切。plan 预览可编辑和烘焙清单，render 生成视频、静帧、离线自有页面或品牌组件，需本机 outputDir、素材 inputs、配方 recipe、授权依据 rightsRef 和 baseRevision（新建为 0）。kind=visual 时，visual.shots 按输出帧率填写动作点 points 和运镜 motion，regions 用原片归一化 xywh，from 含 until 不含。visual.soundtrack 选不变速的口播视频、WAV 或 M4A，captions 用逐词证据（每秒 120000 ticks）和从 0 开始的重读词序号 emphasize。字幕连续跨镜并另交透明 MOV。录像或视频默认保留原时长，按 startSeconds/endSeconds 截取。importForReview 只进入待审。get/list 查看历史，bind 把指定版本文字轨或已审核图层送入 Moirai 创作资产。绑定工程请给 outputDir、binding.projectId、sceneId、baseRevision 和 startTicks，binding.kind=alphaTrack 只叠透明轨，visualTrack 将无字画面、原声和透明字幕分轨写入，需画幅和帧率一致、主轨对应时段空闲。",
		inputSchema,
		async (args) => respond(await materialOperation(args)),
	);
}
