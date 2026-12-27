import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
	materialOperation,
	registerMaterialOperations,
} from "../material-operations.mjs";

const libraryId = "legacy";
test("renamed playlist is rejected before invoking a media provider", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "moirai-reject-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "fixture.mp4");
	await writeFile(path, "#EXTM3U\n#EXTINF:2,\nunknown.ts\n");
	await assert.rejects(
		materialOperation({
			libraryId,
			action: "inspect",
			outputDir: dir,
			inputs: [{ id: "demo", path }],
		}),
		/播放列表/,
	);
});
test("material API rejects source ambiguity, file URLs and executable inputs before I/O", async () => {
	const args = { libraryId, action: "inspect", outputDir: tmpdir() };
	await assert.rejects(
		materialOperation({
			...args,
			inputs: [{ id: "a", path: "/a", sourceId: "b" }],
		}),
		/一个本地文件/,
	);
	await assert.rejects(
		materialOperation({
			...args,
			inputs: [{ id: "a", path: "https://example.invalid" }],
		}),
		/绝对路径/,
	);
	await assert.rejects(
		materialOperation({ ...args, browserScript: "invalid" }),
		/browserScript/,
	);
	await assert.rejects(
		materialOperation({
			...args,
			action: "render",
			recipe: {
				kind: "component",
				product: "test",
				origin: "test",
				rightsRef: "demo",
				shared: { font: "font;url(x)" },
			},
		}),
		/font/,
	);
});
test("material API requires a recipe revision before binding a production asset", async () => {
	await assert.rejects(
		materialOperation({ libraryId, action: "get", recipeId: "../unsafe" }),
		/recipeId/,
	);
	await assert.rejects(
		materialOperation({ libraryId, action: "regions" }),
		/采样框/,
	);
});

async function listen(server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server.address().port;
}
// Run with MOIRAI_FOOTAGE_BIN, MOIRAI_HYPIT_CLI and optionally MOIRAI_MATERIAL_QA.
// A disposable database and the actual Next transport isolate this from user libraries.
async function isolatedService(t, dir) {
	const { proxyFootage } =
		await import("../../../web/src/server/footage-proxy.ts");
	const reservation = createServer();
	const port = await listen(reservation);
	await new Promise((done) => reservation.close(done));
	const config = join(dir, "test-runtime.json");
	await writeFile(
		config,
		JSON.stringify({
			port,
			dataDir: join(dir, "service"),
			ffmpeg: "ffmpeg",
			ffprobe: "ffprobe",
		}),
	);
	const proc = spawn(process.env.MOIRAI_FOOTAGE_BIN, [], {
		cwd: dir,
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			PATH: process.env.PATH,
			HOME: dir,
			MOIRAI_FOOTAGE_CONFIG: config,
			MOIRAI_FOOTAGE_BIND: "127.0.0.1",
		},
	});
	let logs = "";
	proc.stderr.on("data", (s) => {
		logs += s;
	});
	t.after(async () => {
		if (proc.exitCode === null) {
			proc.kill();
			await once(proc, "exit");
		}
		if (logs) await writeFile(join(dir, "service.log"), logs);
	});
	const previous = { ...process.env };
	process.env.MOIRAI_FOOTAGE_CONFIG = config;
	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url, "http://" + req.headers.host);
			assert.ok(url.pathname.startsWith("/api/footage/"));
			const segments = url.pathname.slice("/api/footage/".length).split("/");
			const request = new Request(url, {
				headers: req.headers,
				method: req.method,
				...(req.method === "GET"
					? {}
					: { body: Readable.toWeb(req), duplex: "half" }),
			});
			const response = await proxyFootage(request, segments);
			res.writeHead(response.status, Object.fromEntries(response.headers));
			if (!response.body) res.end();
			else Readable.fromWeb(response.body).pipe(res);
		} catch (e) {
			res.writeHead(500);
			res.end(e.message);
		}
	});
	process.env.OPENCUT_BASE_URL = "http://127.0.0.1:" + (await listen(server));
	t.after(() => {
		server.closeAllConnections();
		server.close();
		for (const key of ["OPENCUT_BASE_URL", "MOIRAI_FOOTAGE_CONFIG"]) {
			if (previous[key]) process.env[key] = previous[key];
			else delete process.env[key];
		}
	});
	for (let i = 0; i < 500; i++) {
		if (proc.exitCode != null) throw Error("Isolated service stopped " + logs);
		const r = await fetch(process.env.OPENCUT_BASE_URL + "/api/footage/state");
		if (r.ok) {
			assert.equal((await r.json()).libraryId, libraryId);
			return;
		}
		await r.text();
		await delay(120);
	}
	throw Error("Isolated service failed to start " + logs);
}
function ffmpeg(...args) {
	return execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-n", ...args], {
		timeout: 15000,
	});
}
function fixtures(dir) {
	const red = join(dir, "red.jpg"),
		green = join(dir, "green.png"),
		multi = join(dir, "multi.mp4");
	for (const [path, color] of [
		[red, "red"],
		[green, "green"],
	]) {
		ffmpeg(
			"-f",
			"lavfi",
			"-i",
			"color=c=" + color + ":size=96x72",
			"-frames:v",
			"1",
			path,
		);
	}
	// Digital silence only, with two independent time bases and a delayed second stream.
	ffmpeg(
		"-f",
		"lavfi",
		"-i",
		"testsrc2=size=160x96:rate=20:duration=2",
		"-f",
		"lavfi",
		"-i",
		"testsrc2=size=128x80:rate=20:duration=2",
		"-f",
		"lavfi",
		"-t",
		"2",
		"-i",
		"anullsrc=r=48000:cl=stereo",
		"-itsoffset",
		"0.3",
		"-f",
		"lavfi",
		"-t",
		"1.4",
		"-i",
		"anullsrc=r=32000:cl=mono",
		"-i",
		red,
		"-map",
		"0:v",
		"-map",
		"1:v",
		"-map",
		"2:a",
		"-map",
		"3:a",
		"-map",
		"4:v",
		"-c:v",
		"libx264",
		"-c:v:2",
		"copy",
		"-c:a",
		"aac",
		"-disposition:v:0",
		"default",
		"-disposition:v:1",
		"0",
		"-disposition:v:2",
		"attached_pic",
		"-disposition:a:0",
		"default",
		"-disposition:a:1",
		"0",
		"-metadata:s:a:0",
		"language=eng",
		"-metadata:s:a:1",
		"language=zho",
		multi,
	);
	return { red, green, multi };
}
const enabled = Boolean(
	process.env.MOIRAI_FOOTAGE_BIN && process.env.MOIRAI_HYPIT_CLI,
);
test(
	"real isolated material renders and library roundtrip",
	{ skip: !enabled, timeout: 300000 },
	async (t) => {
		const keep = process.env.MOIRAI_MATERIAL_QA;
		const dir = await realpath(
			await mkdtemp(join(keep ?? tmpdir(), "qa-materials-")),
		);
		if (!keep) t.after(() => rm(dir, { recursive: true, force: true }));
		t.diagnostic(dir);
		await isolatedService(t, dir);
		const { red, green, multi } = fixtures(dir);
		const mcp = new McpServer({ name: "moirai-qa", version: "1" });
		registerMaterialOperations(mcp);
		const client = new Client({ name: "moirai-qa", version: "1" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await mcp.connect(a);
		await client.connect(b);
		t.after(async () => {
			await client.close();
			await mcp.close();
		});
		const invoke = async (args, name) => {
			const input = { libraryId, outputDir: dir, ...args };
			const result = await client.callTool({
				name: "moirai_material",
				arguments: input,
			});
			if (result.isError) throw Error(result.content[0].text);
			const out = JSON.parse(result.content[0].text);
			if (name)
				await writeFile(
					join(dir, name + ".json"),
					JSON.stringify({ input, out }, null, 2),
				);
			return out;
		};
		const base = {
			product: "QA",
			origin: "local fixture",
			rightsRef: "self-made",
			width: 320,
			height: 180,
			fps: 20,
			frames: 40,
		};
		const image = {
			id: "product",
			type: "image",
			x: 8,
			y: 4,
			width: 80,
			height: 80,
			params: { input: "A", rotation: "90", flip: true },
		};
		const overlay = {
			id: "logo",
			type: "image",
			x: 200,
			y: 90,
			width: 80,
			height: 80,
			params: { input: "B", opacity: 0.6 },
		};
		const args = (recipeId, kind, inputs, opts = {}) => ({
			action: "render",
			recipeId,
			baseRevision: 0,
			inputs,
			recipe: { ...base, kind, ...opts },
		});
		await t.test(
			"D01/D02 preserve action marks, independently timed speech and an unbroken protected caption",
			async () => {
				const vertical = join(dir, "vertical.mp4");
				ffmpeg(
					"-f",
					"lavfi",
					"-i",
					"testsrc2=size=160x240:rate=20:duration=3",
					"-f",
					"lavfi",
					"-i",
					"anoisesrc=d=3:a=0.08:r=48000:s=1",
					"-c:v",
					"libx264",
					"-c:a",
					"aac",
					vertical,
				);
				const regions = [{ id: "pack", box: [0.43, 0.75, 0.13, 0.12] }];
				const visual = {
					shots: [
						{
							input: "wide",
							frames: 20,
							regions,
							points: [
								{ targetFrame: 0, sourceFrame: 0, curve: "ease-in" },
								{ targetFrame: 10, sourceFrame: 25 },
								{ targetFrame: 20, sourceFrame: 40 },
							],
							motion: [
								{ at: 0 },
								{ at: 0.5, zoom: 1.1, focus: [0.49, 0.5] },
								{ at: 1 },
							],
						},
						{ input: "tall", frames: 20, regions },
					],
					soundtrack: "tall",
					fontSize: 16,
					captions: [
						{
							key: "speech",
							text: "新茶礼盒，今天送到家",
							emphasize: [1],
							words: [
								{ text: "新茶", startTicks: 24000, endTicks: 84000 },
								{ text: "礼盒", startTicks: 84000, endTicks: 144000 },
								{ text: "今天送到家", startTicks: 144000, endTicks: 216000 },
							],
						},
					],
				};
				const input = args(
					"camera",
					"visual",
					[
						{ id: "wide", path: multi },
						{ id: "tall", path: vertical },
					],
					{ width: 180, height: 240, visual },
				);
				const out = await invoke(input, "D01-D02");
				const saved = await invoke({
					action: "get",
					recipeId: "camera",
					revision: 1,
				});
				const frames = saved.recipe.projection.frames;
				assert.equal(frames.length, 40);
				assert.deepEqual(
					[5, 10, 20, 30].map((f) => frames[f].sourceFrame),
					[6, 25, 0, 30],
				);
				assert.ok(frames[10].crop.width < frames[0].crop.width);
				assert.deepEqual(out.plan.cropped, []);
				assert.equal(out.plan.captions.length, 1);
				const c = out.plan.captions[0];
				assert.deepEqual([c.startFrame, c.endFrameExclusive], [4, 36]);
				assert.deepEqual(c.highlights, [
					{ index: 1, startFrame: 14, endFrameExclusive: 24 },
				]);
				assert(
					frames
						.slice(4, 36)
						.every((f) => c.top + c.height < f.regions[0].box.yPx),
				);
				assert(
					out.receipt.evidence.probe.streams.some(
						(s) => s.codec_type === "audio",
					),
				);
				const decoded = ffmpeg(
					"-i",
					out.alpha,
					"-vf",
					"select='eq(n,12)+eq(n,19)+eq(n,20)+eq(n,24)'",
					"-fps_mode",
					"passthrough",
					"-pix_fmt",
					"rgba",
					"-f",
					"rawvideo",
					"-",
				);
				const bytes = 180 * 240 * 4;
				assert.equal(decoded.length, 4 * bytes);
				assert.deepEqual(
					decoded.subarray(0, bytes),
					decoded.subarray(bytes * 3),
				);
				assert.deepEqual(
					decoded.subarray(bytes, bytes * 2),
					decoded.subarray(bytes * 2, bytes * 3),
				);
				assert.notDeepEqual(
					decoded.subarray(0, bytes),
					decoded.subarray(bytes, bytes * 2),
				);
				const preview = structuredClone({ ...input, action: "plan" });
				preview.recipe.visual.shots[0].regions[0].box = [0.05, 0.75, 0.2, 0.12];
				const warning = await invoke(preview, "D01-cropped");
				assert.equal(warning.plan.cropped[0].frame, 0);
				await assert.rejects(
					invoke({ ...preview, action: "render", baseRevision: 1 }),
					/保护区域被裁切/,
				);
				preview.recipe.visual.shots[0].regions = [];
				await assert.rejects(invoke(preview), /缺少包装观测/);
				preview.recipe.visual.shots[0].regions = [
					{ id: "full", box: [0, 0, 1, 1] },
				];
				await assert.rejects(invoke(preview), /无连续安全位置/);
				preview.recipe.visual.shots[0].points.at(-1).sourceFrame = 80;
				await assert.rejects(invoke(preview), /动作点.*超界/);
			},
		);
		await t.test(
			"B01 selects the delayed language track, excludes cover, aligns audio and retains stream ticks",
			async () => {
				const inputs = [{ id: "v", path: multi }];
				const inspect = await invoke(
					{ action: "inspect", inputs },
					"B01-inspection",
				);
				assert.equal(inspect.streams.length, 5);
				assert.equal(inspect.streams[4].role, "attached-picture");
				assert.equal(inspect.streams[3].language, "zho");
				assert.ok(Number(inspect.streams[3].startPts.ticks) > 0);
				await assert.rejects(
					invoke(args("cover", "video", inputs, { videoStream: 4 })),
					/moving/,
				);
				const classified = await invoke(
					args("language", "video", inputs, {
						videoStream: 1,
						audioLanguage: "zh-CN",
					}),
					"B01-language",
				);
				assert.equal(
					classified.receipt.evidence.streams.selection.audioStreamIndex,
					3,
				);
				assert.equal(classified.receipt.evidence.streams.sampleFrames, 96000);
				await assert.rejects(
					invoke(args("missing", "video", inputs, { audioLanguage: "ja" })),
					/语种/,
				);
				const out = await invoke(
					{
						...args("multi", "video", inputs, {
							videoStream: 1,
							audioStream: 3,
						}),
						importForReview: true,
					},
					"B01-video",
				);
				assert.equal(
					out.receipt.evidence.streams.selection.audioStreamIndex,
					3,
				);
				assert.equal(out.receipt.evidence.streams.sampleFrames, 96000);
				assert.equal(out.receipt.evidence.probe.streams[0].width, 128);
				assert.equal(out.receipt.evidence.probe.streams[1].codec_type, "audio");
				assert.ok(out.receipt.shotId);
				const back = await invoke(
					{
						action: "inspect",
						inputs: [{ id: "source", sourceId: out.receipt.sourceId }],
					},
					"B01-library",
				);
				assert.equal(back.input.sha256, out.receipt.sha256);
				const cut = await invoke(
					args("screen", "recording", inputs, {
						startSeconds: 0.2,
						endSeconds: 1.2,
					}),
					"B05-recording",
				);
				assert.equal(
					Number(cut.receipt.evidence.probe.streams[0].nb_frames),
					20,
				);
			},
		);
		await t.test(
			"B03 projects observed boxes only, handles crop, subtitle conflict and missing boxes",
			async () => {
				const projection = {
					width: 1920,
					height: 1080,
					fps: 30,
					sourceStartTicks: 120000,
					speed: 2,
					views: [
						{ width: 1080, height: 1920 },
						{ width: 1920, height: 1080 },
					],
					samples: [
						{
							sourceTicks: 240000,
							regions: [{ id: "sku", box: [0, 0.78, 0.35, 0.2] }],
						},
						{ sourceTicks: 300000, regions: [{ id: "sku", box: null }] },
					],
				};
				const out = await invoke(
					{ action: "regions", projection },
					"B03-geometry",
				);
				assert.equal(out.samples.length, 4);
				assert.equal(out.samples[0].regions[0].state, "cropped");
				assert.equal(out.samples[0].frame, 15);
				assert.equal(out.samples[1].regions[0].state, "unknown");
				assert.equal(out.samples[1].suggestedSubtitle, null);
				assert.equal(out.samples[2].suggestedSubtitle.position, "top");
				const inset = await invoke(
					{
						action: "regions",
						projection: {
							...projection,
							crop: { x: 850, y: 0, width: 700, height: 1080 },
							views: [{ width: 1920, height: 1080, fit: "contain" }],
						},
					},
					"B03-crop",
				);
				assert.equal(inset.samples[0].regions[0].visible, 0);
			},
		);
		await t.test(
			"B04 still clip, image substitution, layer reuse and immutable history",
			async () => {
				const first = args(
					"still",
					"still",
					[
						{ id: "A", path: red },
						{ id: "B", path: green },
					],
					{ layers: [image, overlay] },
				);
				const out = await invoke(
					{ ...first, importForReview: true },
					"B04-review",
				);
				assert.equal(Number(out.receipt.evidence.probe.format.duration), 2);
				assert.ok(out.receipt.shotId);
				const state = await (
					await fetch(process.env.OPENCUT_BASE_URL + "/api/footage/state")
				).json();
				const draft = state.shots.find((s) => s.id === out.receipt.shotId);
				assert.equal(draft.status, "draft");
				assert.equal(draft.inputMode, "recipe");
				assert.equal(draft.keepOriginalAudio, false);
				assert.equal(draft.labelsConfirmed, false);
				await writeFile(
					join(dir, "B04-draft.json"),
					JSON.stringify(draft, null, 2),
				);
				const next = {
					...first,
					inputs: [{ id: "A", path: green }, first.inputs[1]],
					baseRevision: 1,
				};
				const change = await invoke({ ...next, action: "plan" }, "B04-impact");
				assert.deepEqual(change.plan.changedLayers, ["product"]);
				const revised = await invoke(next, "B04-revised");
				assert.equal(revised.receipt.evidence.layers[1].reused, true);
				assert.notEqual(revised.receipt.sha256, out.receipt.sha256);
				const history = await invoke(
					{ action: "get", recipeId: "still", revision: 1 },
					"B04-history",
				);
				assert.equal(history.receipt.sha256, out.receipt.sha256);
				await assert.rejects(invoke(next), /baseRevision/);
			},
		);
		await t.test(
			"B05 offline HTML capture refuses scripts and deduplicates repeated review imports",
			async () => {
				const path = join(dir, "owned.html");
				const input = {
					...args("page", "page", [{ id: "html", path }]),
					importForReview: true,
				};
				await writeFile(path, "<script>throw 1</script>");
				await assert.rejects(invoke(input), /静态页面/);
				await writeFile(
					path,
					'<body style="background:#124834;color:white"><h1>Demo</h1></body>',
				);
				const first = await invoke(input, "B05-page");
				const second = await invoke(
					{ ...input, baseRevision: 1 },
					"B05-duplicate",
				);
				assert.equal(first.receipt.sourceId, second.receipt.sourceId);
				assert.equal(second.duplicate, true);
				assert.equal(first.receipt.shotId, second.receipt.shotId);
			},
		);
		await t.test(
			"D03/D04 retain overrides, seekable transparent output, change isolation and real editable text asset",
			async () => {
				const first = args("brand", "component", [{ id: "A", path: green }], {
					fps: 12,
					frames: 18,
					shared: { price: "19", fontSize: 22 },
					layers: [
						image,
						{
							id: "offer",
							type: "price",
							x: 100,
							y: 12,
							width: 192,
							height: 58,
							motion: "rise",
							params: { text: "Offer" },
						},
						{
							id: "fixed",
							type: "price",
							x: 100,
							y: 90,
							width: 192,
							height: 58,
							startFrame: 5,
							params: { text: "Fixed", price: "25" },
						},
					],
				});
				const preflight = await invoke(
					{ ...first, action: "plan" },
					"D04-preflight",
				);
				assert.deepEqual(
					preflight.plan.export.layers.map((e) => e.jianyingAfterTextBinding),
					["excluded", "baked", "editable text"],
				);
				const out = await invoke(
					{ ...first, importForReview: true },
					"D03-master",
				);
				assert.equal(out.receipt.evidence.layers.length, 3);
				const second = {
					...first,
					baseRevision: 1,
					recipe: {
						...first.recipe,
						shared: { ...first.recipe.shared, price: "12" },
					},
				};
				const revised = await invoke(second, "D04-render");
				assert.deepEqual(revised.plan.changedLayers, ["offer"]);
				assert.deepEqual(
					revised.receipt.evidence.layers.map((l) => l.reused),
					[true, false, true],
				);
				assert.notEqual(revised.receipt.sha256, out.receipt.sha256);
				const rgba = ffmpeg(
					"-ss",
					"0.8",
					"-i",
					revised.alpha,
					"-frames:v",
					"1",
					"-f",
					"rawvideo",
					"-pix_fmt",
					"rgba",
					"pipe:1",
				);
				assert.equal(rgba[3], 0);
				assert.ok(rgba[(320 * 30 + 130) * 4 + 3] > 0);
				const bind = await invoke(
					{
						action: "bind",
						recipeId: "brand",
						revision: 2,
						binding: { kind: "textTracks", name: "QA captions" },
					},
					"D04-creative",
				);
				assert.equal(bind.asset.content.layers[1].text, "Fixed  25");
				assert.equal(bind.asset.content.layers[1].startTicks, 50000);
				const notes = JSON.parse(bind.asset.content.notes);
				assert.equal(notes.materialLayers[1].x, 100);
				assert.equal(notes.materialLayers[1].fontSize, 22);
				assert.equal(notes.materialLayers[0].motionTicks, 40000);
				await assert.rejects(
					invoke({
						action: "bind",
						recipeId: "brand",
						revision: 2,
						binding: { kind: "approvedLayer", name: "no publish" },
					}),
					/审核/,
				);
			},
		);
		const cli = fileURLToPath(new URL("../moirai-cli.mjs", import.meta.url));
		const schema = JSON.parse(
			execFileSync(process.execPath, [cli, "moirai_material", "--schema"], {
				encoding: "utf8",
			}),
		);
		assert.ok(schema.properties.action.enum.includes("render"));
		const records = await invoke({ action: "list" }, "receipts");
		assert.ok(records.items.length >= 4);
		t.diagnostic("Retained fixtures " + basename(dir));
	},
);

test("material text maps to editable Moirai coordinates, ordinary notes stay inert and sound lanes retain roles", async () => {
	const { buildProductionDocument } =
		await import("../../../web/src/server/production-document.mjs");
	const layer = {
		id: "card",
		x: 30,
		y: 10,
		width: 50,
		height: 40,
		font: "Arial",
		color: "#123456",
		fontSize: 12,
		opacity: 0.65,
		background: "#121212",
		motion: "rise",
		motionTicks: 32000,
	};
	const meta = {
		schema: "moirai.material.text.v1",
		width: 200,
		height: 100,
		materialLayers: [layer],
	};
	const asset = {
		id: "fixture",
		revision: 1,
		kind: "tracks",
		name: "Fixture",
		content: {
			notes: JSON.stringify(meta),
			layers: [
				{ kind: "caption", text: "Card", startTicks: 0, durationTicks: 60000 },
			],
		},
	};
	const audio = {
		id: "sound",
		revision: 1,
		kind: "tracks",
		content: {
			layers: ["ambience", "music"].map((kind) => ({
				kind,
				startTicks: 0,
				durationTicks: 60000,
				trimStart: 0,
				mediaSha256: "audio",
			})),
		},
	};
	const data = {
		rule: { id: "rule", revision: 1 },
		assets: [asset, audio],
		run: {
			id: "t",
			projectId: "p",
			gaps: [],
			input: { name: "QA", parameters: {} },
			cuts: [
				{
					key: "main",
					elementId: "clip",
					releaseId: "v",
					startTicks: 0,
					trimStart: 0,
					durationTicks: 120000,
				},
			],
		},
	};
	const media = new Map([
		["v", { id: "v", duration: 2, width: 400, height: 200 }],
		["audio", { id: "a", duration: 2 }],
	]);
	const editor = () => buildProductionDocument(data, media).scenes[0].tracks;
	const { overlay, audio: lanes } = editor();
	const item = overlay[0].elements[0];
	assert.equal(item.type, "text");
	assert.equal(item.params.content, "Card");
	assert.equal(item.params.fontSize, 10.8);
	assert.equal(item.params["transform.positionX"], -90);
	assert.equal(item.params["transform.positionY"], -40);
	assert.equal(item.params["background.color"], "#121212");
	assert.equal(item.params.opacity, 0.65);
	assert.equal(item.animations.opacity.keys[1].time, 32000);
	assert.equal(item.animations["transform.positionY"].keys[0].value, -8);
	assert.equal(item.animations["transform.positionY"].keys[1].value, -40);
	assert.deepEqual(
		lanes.map((a) => a.name),
		["环境声", "背景音乐"],
	);
	asset.content.notes = '{"ordinary":"preserve"}';
	assert.equal(
		editor().overlay[0].elements[0].params["transform.positionX"],
		undefined,
	);
	layer.font = 'x";url(1)';
	asset.content.notes = JSON.stringify(meta);
	assert.throws(editor, /图层参数无效/);
});

test(
	"pinned OpenCV provider executes image transform, multiple layers and video review",
	{
		skip: !enabled || !process.env.MOIRAI_OPENCV_PYTHON,
		timeout: 150000,
	},
	async (t) => {
		const keep = process.env.MOIRAI_MATERIAL_QA;
		const dir = await realpath(
			await mkdtemp(join(keep ?? tmpdir(), "qa-opencv-")),
		);
		if (!keep) t.after(() => rm(dir, { recursive: true, force: true }));
		t.diagnostic(dir);
		await isolatedService(t, dir);
		const { red, green } = fixtures(dir);
		const input = {
			libraryId,
			outputDir: dir,
			action: "render",
			baseRevision: 0,
			recipeId: "opencv",
			importForReview: true,
			inputs: [
				{ id: "red", path: red },
				{ id: "green", path: green },
			],
			recipe: {
				kind: "still",
				imageBackend: "opencv",
				product: "QA",
				origin: "test fixture",
				rightsRef: "owned",
				width: 320,
				height: 180,
				fps: 20,
				frames: 40,
				layers: [
					{
						id: "base",
						type: "image",
						x: 0,
						y: 0,
						width: 320,
						height: 180,
						params: { input: "green", fit: "cover" },
					},
					{
						id: "overlay",
						type: "image",
						x: 20,
						y: 20,
						width: 90,
						height: 120,
						params: { input: "red", rotation: "90", flip: true, opacity: 0.8 },
					},
				],
			},
		};
		const out = await materialOperation(input);
		await writeFile(
			join(dir, "B04-opencv.json"),
			JSON.stringify({ input, out }, null, 2),
		);
		assert.equal(out.receipt.evidence.imageBackend, "opencv");
		assert.equal(out.receipt.evidence.layers.length, 2);
		assert.ok(out.receipt.shotId);
		const pixels = ffmpeg(
			"-i",
			out.preview,
			"-frames:v",
			"1",
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgb24",
			"pipe:1",
		);
		const spot = (x, y) => [
			...pixels.subarray((320 * y + x) * 3, (320 * y + x) * 3 + 3),
		];
		assert.ok(spot(50, 50)[0] > 150);
		assert.ok(spot(270, 50)[1] > 95);
	},
);
