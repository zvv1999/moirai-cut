// Private build inputs are compiled from the validated edit decision. Never
// execute documents or read result pointers supplied by a project.
import { z } from "zod";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, delimiter, sep } from "node:path";
import {
	access,
	mkdir,
	readFile,
	writeFile,
	realpath,
	symlink,
	lstat,
	rm,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { engine } from "./production-jobs.mjs";
import { id, request, respond, tool } from "./footage-tools.mjs";
import { graphics, designSchema, digest } from "./timeline-graphics.mjs";
const execute = promisify(execFile);
const check = (v, msg) => {
	if (!v) throw Error(msg);
};
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const shape = {
	action: z.enum(["render", "history", "reuse", "adopt"]),
	libraryId: id.optional(),
	design: designSchema.optional(),
	revision: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
};
const cli =
	process.env.MOIRAI_HYPIT_CLI ??
	resolve(
		import.meta.dirname,
		"../../engine/node_modules/@hypit/hypit/bin/hypit.mjs",
	);
const font = "@fontsource-variable/noto-sans-sc";
async function binary(name) {
	for (const path of (process.env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)) {
		const candidate = join(
			path,
			process.platform === "win32" ? name + ".exe" : name,
		);
		try {
			await access(candidate);
			return await realpath(candidate);
		} catch {}
	}
	throw Error("缺少 " + name);
}
async function launch(root, reuse, retryBrowser = true) {
	const env = Object.fromEntries(
		[
			"PATH",
			"HOME",
			"TMPDIR",
			"SystemRoot",
			"LOCALAPPDATA",
			"USERPROFILE",
			"LANG",
		]
			.filter((k) => process.env[k])
			.map((k) => [k, process.env[k]]),
	);
	const command = reuse
		? ["plan", "reuse.svrun"]
		: ["build", "build.svrun", "--follow", "--max-wait-ms", "240000"];
	try {
		const result = await execute(
			process.env.MOIRAI_HYPIT_NODE ?? process.execPath,
			[cli, ...command, "--json"],
			{
				cwd: root,
				env: { ...env, HYPIT_STATE_HOME: join(root, ".state"), NO_COLOR: "1" },
				timeout: 260000,
				maxBuffer: 32 * 1024 * 1024,
			},
		);
		const parsed = JSON.parse(result.stdout);
		if (
			!reuse &&
			retryBrowser &&
			parsed.build?.result?.state !== "complete" &&
			/waiting for the WS endpoint URL/.test(result.stdout)
		)
			return launch(root, false, false);
		return parsed;
	} catch (e) {
		// A local browser can time out before producing its first frame.
		// Retry that specific startup error once, never a supplier operation.
		if (
			!reuse &&
			retryBrowser &&
			/waiting for the WS endpoint URL/.test(
				String(e.stdout) + String(e.stderr),
			)
		)
			return launch(root, false, false);
		throw Error(
			"本机组件构建失败 " +
				String(e.stdout || e.stderr || e.message).slice(-700),
		);
	}
}
// Published documents refer only to our PNGs and the single locked typeface.
async function materialize(host, dir, output, fonts, root) {
	const value = await read(join(dir, output.path));
	const resources = new Map(),
		uris = new Map();
	for (const { at, file } of value.resources ?? []) {
		check(
			at.at(-1) === "artifact" &&
				((at.length === 3 && at[0] === "bindings") ||
					(at.length === 4 && at[0] === "program" && at[1] === "artifacts")) &&
				Number.isInteger(at.at(-2)),
			"无效资源绑定",
		);
		const filePath = await realpath(
			file.kind === "external-file"
				? fileURLToPath(file.uri)
				: join(dir, file.path),
		);
		const allowed =
			(filePath.startsWith(fonts + sep) && file.mediaType === "font/woff2") ||
			((dirname(filePath) === root || filePath.startsWith(dir + sep)) &&
				file.mediaType === "image/png");
		check(allowed, "组件资源越界 " + file.mediaType);
		if (!resources.has(filePath)) {
			const bytes = await readFile(filePath);
			check(bytes.length === file.size, "资源长度不一致");
			const ref = {
				kind: "blob",
				resource: "res_" + randomUUID(),
				size: file.size,
				mediaType: file.mediaType,
			};
			uris.set(
				ref.resource,
				"data:" + file.mediaType + ";base64," + bytes.toString("base64"),
			);
			resources.set(filePath, ref);
		}
		at.slice(0, -1).reduce((obj, k) => obj[k], value.value).artifact =
			resources.get(filePath);
	}
	const { materializeHtmlDocument } = await host.load("@hypit/html-document");
	return materializeHtmlDocument(value.value, (blob) => {
		const uri = uris.get(blob.resource);
		check(uri, "资源不可读");
		return uri;
	});
}
async function captions(host, fonts, d, windows) {
	const { sealTimeline } = await host.load("@hypit/timeline");
	const { composeTemporalWindow, resolvedInstant } =
		await host.load("@hypit/temporal");
	const { captionDocument, parseScript } = await host.load("@hypit/script");
	const { scheduleFineCaption, fineCaptionStyle, renderFineCaption } =
		await host.load("@hypit/caption-fine");
	const timeline = sealTimeline({
		id: "main",
		frameCount: d.frames,
		frameRate: { numerator: d.fps, denominator: 1 },
	});
	const document = captionDocument(
		parseScript(
			"text.svml",
			"<line>" +
				d.lines
					.map((s) =>
						s
							.replaceAll("&", "&amp;")
							.replaceAll("<", "&lt;")
							.replaceAll(">", "&gt;"),
					)
					.join(" || ") +
				"</line>",
		),
		"words",
		"text",
	);
	const bytes = await readFile(
		join(fonts, "files/noto-sans-sc-latin-wght-normal.woff2"),
	);
	const style = fineCaptionStyle(
		"mainText",
		{
			path: "titles.caption",
			properties: {
				align: "center",
				background: "#00000000",
				fill: d.foreground,
				"line-height": 1.2,
				padding: "0",
				radius: 0,
				size: d.size,
				"stack-order": 40,
				width: 0.92,
				x: 0.5,
				y: 0.8,
				"lead-frames": 2,
				"tail-frames": 2,
				handoff: "cut",
			},
		},
		[
			{
				sources: [
					{
						artifact: {
							kind: "blob",
							size: bytes.length,
							mediaType: "font/woff2",
							resource: "res_" + randomUUID(),
						},
					},
				],
				weight: 700,
				style: "normal",
			},
		],
	);
	const instant = (id, n) =>
		resolvedInstant({ id, subjectId: "main" }, timeline, n);
	const window = composeTemporalWindow(
		{ id: "show", subjectId: "main" },
		instant("first", 0),
		instant("last", d.frames),
	);
	const program = {
		id: "lines",
		documentId: document.id,
		styles: [style],
		uses: [{ id: "show", styleId: style.id, window }],
	};
	check(document.cues.length === windows.length, "字幕断句不一致");
	const units = document.cues.flatMap(({ unitIds }, i) => {
		const [start, end] = windows[i];
		check(end - start >= unitIds.length, "字幕过密，请延长时间");
		const at = (n) => start + Math.floor((n * (end - start)) / unitIds.length);
		return unitIds.map((unitId, j) => ({
			unitId,
			startFrame: at(j),
			endFrameExclusive: at(j + 1),
		}));
	});
	const schedule = scheduleFineCaption(
		{ documentId: document.id, timelineId: timeline.id, units },
		program,
		document,
	);
	const track = renderFineCaption(schedule, program, document, timeline, {
		xPx: 0,
		yPx: 0,
		widthPx: d.width,
		heightPx: d.height,
	});
	check(track.presents.length === windows.length, "字幕时间线缺少片段");
	return track.presents.map(({ span }) => [
		span.startFrame,
		span.endFrameExclusive,
	]);
}
async function verified(host, root, fonts, id) {
	check(/^bld_\d{8}T\d{9}Z_[0-9A-F]+$/.test(id), "构建编号错误");
	const dir = join(
		root,
		".hypit/results",
		id.slice(4, 8) + "-" + id.slice(8, 10) + "-" + id.slice(10, 12),
		id,
	);
	const { decodeBuildResultManifest } = await host.load("@hypit/result");
	const result = decodeBuildResultManifest(
		await read(join(dir, "result.json")),
		id,
	);
	const movie = result.outputs["final.video"]?.value,
		page = result.outputs["preview.document"]?.value;
	check(
		result.outcome === "complete" &&
			movie?.kind === "build-file" &&
			movie.mediaType === "video/mp4" &&
			page?.kind === "value",
		"构建缺少完整结果 " + id,
	);
	const video = await realpath(join(dir, movie.path));
	check(
		video.startsWith(dir + sep) &&
			(await realpath(join(dir, page.path))).startsWith(dir + sep),
		"结果路径异常",
	);
	const bytes = await readFile(video);
	check(movie.size === bytes.length && bytes.length > 0, "视频长度错误");
	return { dir, video, page, sha256: digest(bytes) };
}
const run = (prior) =>
	`<?svml using="@hypit/markup/run@1"?><svrun version="1"><author source="./main.svml"/><target output="preview.document"/><target output="final.video"/>${prior ? '<build-record id="prior" build="' + prior + '" output="final.video"/><satisfy output="final.video" candidate="prior"/>' : ""}</svrun>`;
async function readHistory(index) {
	return read(index).catch((e) => {
		if (e.code === "ENOENT") return [];
		throw e;
	});
}
async function locked(host, root, args) {
	const { replaceFile } = await host.load("@hypit/atomic-file");
	async function publish(path, bytes) {
		const tmp = path + "." + randomUUID();
		await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
		await replaceFile(tmp, path);
	}
	const index = join(root, "history.json");
	const history = await readHistory(index);
	const selected = history.find((row) => row.revision === args.revision);
	if (args.action === "reuse") check(selected, "没有该组件版本");
	const design = designSchema.parse(
		args.action === "reuse" ? selected.design : args.design,
	);
	const modules = resolve(dirname(cli), "../../..");
	const fonts = await realpath(
		join(process.env.MOIRAI_FONT_ROOT ?? modules, font),
	);
	check(
		(await read(join(fonts, "package.json"))).version === "5.3.2",
		"需要锁定的思源黑体字库",
	);
	await mkdir(join(root, "node_modules/@fontsource-variable"), {
		recursive: true,
	});
	const target = join(root, "node_modules", font);
	try {
		await symlink(fonts, target, "junction");
	} catch (e) {
		if (e.code !== "EEXIST") throw e;
		if ((await realpath(target).catch(() => null)) !== fonts) {
			check((await lstat(target)).isSymbolicLink(), "字库位置冲突");
			await rm(target);
			await symlink(fonts, target, "junction");
		}
	}
	const { source, style, images } = await graphics(
		design,
		createRequire(cli)("sharp"),
		(d, ranges) => captions(host, fonts, d, ranges),
	);
	const revision = digest(
		JSON.stringify([host.manifest.commit, "5.3.2", design, source, style]),
	);
	check(
		args.action !== "reuse" || revision === args.revision,
		"旧版本已变化，需重新渲染",
	);
	const cached = history.find((row) => row.revision === revision);
	await mkdir(join(root, ".hypit"), { recursive: true });
	const chromePath =
		process.env.MOIRAI_CHROME_PATH ??
		(process.platform === "darwin"
			? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
			: process.platform === "win32"
				? join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe")
				: "/usr/bin/google-chrome");
	const config = {
		chromePath,
		workers: 1,
		browserGpu: "software",
		ffmpegPath: await binary("ffmpeg"),
		ffprobePath: await binary("ffprobe"),
	};
	const runtime = {
		format: "hypit.runtime-local@1",
		dataRoot: ".hypit/runtimes/local",
		credentials: {},
		bindings: {},
		endpoints: {
			"media.local": { use: "@hypit/media-local" },
			"html.local": { use: "@hypit/provider-html-local", config },
		},
	};
	for (const [name, body] of [
		["package.json", '{"private":true,"hypit":{"project":true}}'],
		[".hypit/runtime", "hypit.runtime.json\n"],
		["hypit.runtime.json", JSON.stringify(runtime)],
		["main.svml", source],
		["look.svs", style],
		...images,
	])
		await publish(join(root, name), body);
	if (cached) {
		const { video, dir, sha256 } = await verified(
			host,
			root,
			fonts,
			cached.build,
		);
		const html = join(dir, "preview.html");
		check(
			sha256 === cached.sha256 &&
				digest(await readFile(html)) === cached.previewHash,
			"历史文件已变化，拒绝复用",
		);
		await publish(join(root, "reuse.svrun"), run(cached.build));
		const plan = await launch(root, true);
		check(
			plan.ok &&
				plan.requestCount === 0 &&
				!plan.producerFailureCount &&
				plan.preflight.ok,
			"历史结果无法直接转用",
		);
		return { ...cached, video, html, reused: true };
	}
	await publish(join(root, "build.svrun"), run());
	const { build } = await launch(root, false);
	check(build?.result?.state === "complete", "本机渲染未完成 " + build?.id);
	const { dir, video, page, sha256 } = await verified(
		host,
		root,
		fonts,
		build.id,
	);
	const html = join(dir, "preview.html");
	const preview = await materialize(host, dir, page, fonts, root);
	await publish(html, preview);
	const record = {
		revision,
		build: build.id,
		kind: design.kind,
		title: design.lines[0],
		design,
		sha256,
		previewHash: digest(preview),
		created: Date.now(),
	};
	await publish(index, JSON.stringify([record, ...history]));
	return { ...record, video, html, reused: false };
}
async function cachedComponent(input) {
	const args = z.strictObject(shape).parse(input);
	const folder =
		process.env.MOIRAI_COMPONENT_ROOT ??
		join(homedir(), ".moirai", "timeline-components");
	await mkdir(folder, { recursive: true, mode: 0o700 });
	const root = await realpath(folder);
	// The writer replaces the index atomically. Browsing only the last
	// published list need not claim the render workspace.
	if (args.action === "history") {
		const history = await readHistory(join(root, "history.json"));
		return {
			items: history.map(({ revision, kind, title, created }) => ({
				revision,
				kind,
				title,
				created,
			})),
		};
	}
	const lock = join(root, ".editor.lock");
	// A crashed editor must not permanently disable rendering. Advisory
	// ownership is reclaimed only for a dead process after the render timeout.
	try {
		await mkdir(lock);
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		const info = await lstat(lock);
		const owner = await read(join(lock, "owner")).catch(() => null);
		let dead = !owner;
		if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
			try {
				process.kill(owner.pid, 0);
			} catch (e) {
				dead = e.code === "ESRCH";
			}
		}
		if (!info.isDirectory() || !dead || Date.now() - info.mtimeMs < 300000)
			throw Error("另一个组件正在渲染，请稍后重试");
		const { rename } = await import("node:fs/promises");
		const retired = lock + "." + randomUUID();
		await rename(lock, retired);
		await rm(retired, { recursive: true, force: true });
		await mkdir(lock);
	}
	try {
		await writeFile(join(lock, "owner"), JSON.stringify({ pid: process.pid }), {
			flag: "wx",
			mode: 0o600,
		});
		return await locked(await engine(), root, args);
	} finally {
		await rm(lock, { recursive: true, force: true });
	}
}
// The workspace is disposable. A library revision binds both the validated
// edit parameters and the original playable result. Never open package HTML.
export async function timelineComponent(input) {
	const args = z.strictObject(shape).parse(input);
	const { libraryId, action, revision } = args;
	if (!libraryId) {
		check(action !== "adopt", "请选择素材库");
		return cachedComponent(args);
	}
	const library = (payload) => request(libraryId, "studio-components", payload);
	if (action === "history") return library({ action: "list" });
	const reopen = async (key) => {
		const { record, design, movie } = await library({
			action: "read",
			revision: key,
		});
		const bytes = Buffer.from(movie, "base64");
		check(
			record.revision === key && digest(bytes) === record.sha256,
			"组件内容损坏",
		);
		const folder = join(
			process.env.MOIRAI_COMPONENT_ROOT ??
				join(homedir(), ".moirai", "timeline-components"),
			"restored",
			libraryId,
		);
		await mkdir(folder, { recursive: true, mode: 0o700 });
		const video = join(folder, record.sha256 + ".mp4");
		if (
			!(await readFile(video).then(
				(b) => digest(b) === record.sha256,
				() => false,
			))
		) {
			const tmp = video + "." + randomUUID();
			await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
			const { rename } = await import("node:fs/promises");
			await rename(tmp, video);
		}
		return {
			...record,
			design: designSchema.parse(design),
			video,
			reused: true,
			libraryId,
		};
	};
	if (action === "reuse") {
		check(revision, "缺少组件版本");
		return reopen(revision);
	}
	const built = await cachedComponent(
		action === "adopt" ? { action: "reuse", revision } : args,
	);
	const { design, video, html, reused, ...record } = built;
	const bytes = await readFile(video);
	check(digest(bytes) === record.sha256, "组件内容损坏");
	const existing = (await library({ action: "list" })).items.find(
		(v) => v.revision === record.revision,
	);
	if (existing) return reopen(record.revision);
	const stored = await library({
		action: "commit",
		record,
		design,
		movie: bytes.toString("base64"),
	});
	return { ...built, libraryId, stamp: stored.stamp };
}
export function registerTimelineComponent(server) {
	tool(
		server,
		"moirai_component",
		"在主时间线上按参数生成标题、字幕、评论、排行榜、叠卡或逐项揭示。传 libraryId 持久化参数和 MP4。history 查询库内版本，reuse 从库恢复，adopt 迁移旧缓存版本。",
		shape,
		async (args) => {
			const libraryId =
				args.libraryId ?? (await request(undefined, "state")).libraryId;
			return respond(
				await timelineComponent({ ...args, libraryId: id.parse(libraryId) }),
			);
		},
	);
}
