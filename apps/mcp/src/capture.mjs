// Explicitly authorized, anonymous captures. Only the requested document is fetched.
// Page scripts are isolated in a fresh offline browser with no user profile.
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import {
	lstat,
	mkdir,
	readFile,
	realpath,
	rename,
	writeFile,
	rm,
} from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { isAbsolute, join } from "node:path";
import { engine } from "./production-jobs.mjs";
import { publicAsset } from "./provider-transport.mjs";
import { id, importVideos, tool, respond } from "./footage-tools.mjs";

const exec = promisify(execFile);
const hash = (b) => createHash("sha256").update(b).digest("hex");
const dim = z.number().int().min(64).max(2160).multipleOf(2);
const int = z.number().int().min(0).max(16384);
const schema = {
	libraryId: id,
	action: z.enum(["start", "status", "resume"]),
	captureId: id,
	outputDir: z.string().min(1),
	source: z
		.discriminatedUnion("kind", [
			z.strictObject({
				kind: z.literal("page"),
				path: z.string().optional(),
				url: z.string().optional(),
				scripts: z.boolean().default(false),
				width: dim,
				height: dim,
				seconds: z.number().int().min(1).max(20),
				fps: z.number().int().min(1).max(15),
			}),
			z.strictObject({
				kind: z.literal("screen"),
				x: int,
				y: int,
				width: dim,
				height: dim,
				seconds: z.number().int().min(1).max(60),
				allowScreen: z.literal(true),
			}),
			z.strictObject({
				kind: z.literal("hosted"),
				url: z.string().url().max(1536),
				sha256: z
					.string()
					.regex(/^[a-f0-9]{64}$/)
					.optional(),
				ownerPermission: z.literal(true),
			}),
			z.strictObject({
				kind: z.literal("video"),
				url: z.string(),
				sha256: z.string().regex(/^[a-f0-9]{64}$/),
			}),
		])
		.optional(),
	rightsRef: id.optional(),
	product: z.string().trim().min(1).max(128).optional(),
	allowNetwork: z.literal(true).optional(),
};
async function fileHash(p) {
	if (!(await lstat(p)).isFile()) throw Error("需要普通文件");
	const h = createHash("sha256");
	for await (const chunk of createReadStream(p)) h.update(chunk);
	return h.digest("hex");
}
async function pageInput(s) {
	if (Boolean(s.path) === Boolean(s.url))
		throw Error("指定一份本机 HTML 或授权公开页面");
	const limit = 4 * 1024 * 1024;
	if (s.path) {
		if (!isAbsolute(s.path) || !/[.]html?$/i.test(s.path))
			throw Error("需要 HTML 绝对路径");
		const info = await lstat(s.path);
		if (!info.isFile() || info.size > limit) throw Error("文件无效");
		return readFile(s.path, "utf8");
	}
	const res = await publicAsset(s.url, { signal: AbortSignal.timeout(15000) });
	if (!res.ok || !res.headers.get("content-type")?.startsWith("text/html"))
		throw Error("需要可读 HTML");
	const chunks = [];
	let n = 0;
	for await (const b of res.body) {
		n += b.byteLength;
		if (n > limit) throw Error("页面超出 4 MiB");
		chunks.push(b);
	}
	return Buffer.concat(chunks).toString("utf8");
}
async function recordPage(s, html, dir, movie) {
	const { withCapture } = await (await engine()).load("@hypit/browser-capture");
	const flags = [
		"--disable-background-networking",
		"--disable-sync",
		"--disable-extensions",
		"--no-first-run",
		"--mute-audio",
		"--host-resolver-rules=MAP * ~NOTFOUND",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
	];
	const executablePath =
		process.env.MOIRAI_CHROME_PATH ??
		(process.platform === "darwin"
			? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
			: undefined);
	await withCapture(
		{
			timeoutMs: 60000,
			launch: { executablePath, headless: true, args: flags },
		},
		async ({ page, screenshot }) => {
			await page.setViewport({
				width: s.width,
				height: s.height,
				deviceScaleFactor: 1,
			});
			await page.setJavaScriptEnabled(s.scripts);
			await page.setRequestInterception(true);
			page.on("request", (r) => {
				void (
					r.url().startsWith("data:image/") ? r.continue() : r.abort()
				).catch(() => {});
			});
			await page.setOfflineMode(true);
			const csp =
				"default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none';form-action 'none';script-src " +
				(s.scripts ? "'unsafe-inline'" : "'none'");
			await page.setContent(
				'<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
					csp +
					'">' +
					html,
				{ waitUntil: "load", timeout: 12000 },
			);
			const start = performance.now();
			for (let i = 0; i < s.fps * s.seconds; i++) {
				await wait(Math.max(0, start + (i * 1000) / s.fps - performance.now()));
				await screenshot({
					path: join(dir, "frame-" + String(i).padStart(4, "0") + ".png"),
					type: "png",
				});
			}
		},
	);
	await exec(
		process.env.FFMPEG_BIN ?? "ffmpeg",
		[
			"-nostdin",
			"-v",
			"error",
			"-framerate",
			String(s.fps),
			"-i",
			join(dir, "frame-%04d.png"),
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-an",
			"-movflags",
			"+faststart",
			movie,
		],
		{ timeout: 120000 },
	);
}
// Accept only canonical, single video links. Redirectors, embed/playlist
// parameters, local addresses and anonymous arbitrary extractors are excluded.
export function hostedLink(raw) {
	const url = new URL(raw);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		url.hash
	)
		throw Error("只接受无凭据的公开视频链接");
	if (
		["www.youtube.com", "youtube.com"].includes(url.hostname) &&
		url.pathname === "/watch" &&
		/^\?v=[\w-]{11}$/.test(url.search)
	)
		return url.href;
	if (
		!url.search &&
		((url.hostname === "www.bilibili.com" &&
			/^\/video\/(?:BV\w{10}|av\d+)\/?$/.test(url.pathname)) ||
			(url.hostname === "www.tiktok.com" &&
				/^\/@[\w.-]+\/video\/\d+$/.test(url.pathname)) ||
			(url.hostname === "www.instagram.com" &&
				/^\/reel\/[\w-]+\/?$/.test(url.pathname)))
	)
		return url.href;
	throw Error("请提供单条自有视频的标准页面链接，不含分享参数");
}
export async function capture(raw) {
	const q = z.strictObject(schema).parse(raw);
	if (!isAbsolute(q.outputDir) || !(await lstat(q.outputDir)).isDirectory())
		throw Error("需要本机输出目录");
	const dir = join(await realpath(q.outputDir), "capture-" + q.captureId);
	const state = join(dir, "capture.json");
	async function read() {
		if (!(await lstat(dir)).isDirectory() || !(await lstat(state)).isFile())
			throw Error("采集目录异常");
		const log = JSON.parse(await readFile(state, "utf8"));
		if (log.libraryId !== q.libraryId || log.captureId !== q.captureId)
			throw Error("库或采集编号不一致");
		return log;
	}
	if (q.action === "status") return read();
	const s = q.source;
	if (!s || !q.rightsRef || !q.product)
		throw Error("请绑定来源、产品和使用依据");
	if (s.url && !q.allowNetwork) throw Error("访问外部素材需要明确授权");
	const fingerprint = hash(
		JSON.stringify([q.libraryId, s, q.rightsRef, q.product]),
	);
	const output = join(dir, s.kind === "screen" ? "screen.mov" : "source.mp4");
	let log;
	if (q.action === "start") {
		await mkdir(dir, { mode: 0o700 });
		log = {
			libraryId: q.libraryId,
			captureId: q.captureId,
			kind: s.kind,
			rightsRef: q.rightsRef,
			product: q.product,
			fingerprint,
			events: [],
		};
	} else {
		log = await read();
		if (log.fingerprint !== fingerprint)
			throw Error("输入不同，请创建新采集编号");
		if (!log.sha256 || (await fileHash(output)) !== log.sha256)
			throw Error("没有可恢复的完整文件，请重新采集");
		if (log.stage === "imported") return log;
	}
	async function event(stage) {
		log.stage = stage;
		log.events.push({ stage, at: Date.now() });
		const temp = state + "." + randomUUID();
		await writeFile(temp, JSON.stringify(log, null, 2), {
			mode: 0o600,
			flag: "wx",
		});
		await rename(temp, state);
	}
	try {
		if (!log.sha256) {
			await event("recording");
			if (s.kind === "page") {
				const html = await pageInput(s);
				log.documentSha256 = hash(html);
				const frames = join(dir, "frames");
				await mkdir(frames, { mode: 0o700 });
				try {
					await recordPage(s, html, frames, output);
				} finally {
					await rm(frames, { recursive: true, force: true });
				}
			} else if (s.kind === "hosted") {
				const url = hostedLink(s.url);
				const { downloadVideo } = await (await engine()).load("@hypit/yt-dlp");
				await downloadVideo(url, output, {
					signal: AbortSignal.timeout(600000),
				});
				if (s.sha256 && (await fileHash(output)) !== s.sha256)
					throw Error("授权视频摘要不符");
				log.extractor = "yt-dlp";
			} else if (s.kind === "screen") {
				if (process.platform !== "darwin")
					throw Error("当前系统请使用已授权的录屏文件");
				await exec(
					"/usr/sbin/screencapture",
					[
						"-x",
						"-v",
						"-V" + s.seconds,
						"-R" + [s.x, s.y, s.width, s.height].join(","),
						output,
					],
					{ timeout: s.seconds * 1000 + 20000 },
				);
			} else {
				const response = await publicAsset(s.url);
				if (
					!response.ok ||
					!["video/mp4", "video/quicktime"].includes(
						response.headers.get("content-type")?.split(";")[0],
					)
				)
					throw Error(
						"需要自有视频单页 hosted（需 ownerPermission 和预装提取器）、自有视频直链",
					);
				await pipeline(
					response.body,
					createWriteStream(output, { mode: 0o600, flags: "wx" }),
				);
				if ((await fileHash(output)) !== s.sha256)
					throw Error("授权视频摘要不符");
			}
			const head = await new Promise((ok, fail) => {
				const b = createReadStream(output, { start: 0, end: 15 });
				b.once("data", ok);
				b.once("error", fail);
				b.once("end", () => ok(Buffer.alloc(0)));
			});
			if (!["ftyp", "moov", "wide"].includes(head.toString("ascii", 4, 8)))
				throw Error("不是有效视频文件");
			log.sha256 = await fileHash(output);
			await event("recorded");
		}
		await event("importing");
		const [row] = (
			await importVideos({
				libraryId: q.libraryId,
				path: output,
				product: q.product,
				batch: q.captureId,
			})
		).items;
		if (!row?.sourceId) throw Error("待审入库失败，确认库可用后 resume");
		log.sourceId = row.sourceId;
		log.duplicate = row.duplicate;
		await event("imported");
		return log;
	} catch (e) {
		await event("failed");
		if (s.url)
			throw Error(
				"授权网页或视频采集失败，请检查地址、摘要、文件类型和来源状态",
			);
		throw e;
	}
}
export function registerCapture(server) {
	tool(
		server,
		"moirai_capture",
		"把已授权的自有页面、自有视频直链或用户明确指定的 macOS 录屏区域导入待审。仅加载一份 HTML，脚本默认关闭，开启后仍离线运行。status 查看采集阶段。入库中断用 resume。",
		schema,
		async (q) => respond(await capture(q)),
		false,
		true,
	);
}
