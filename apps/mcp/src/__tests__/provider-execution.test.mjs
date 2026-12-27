import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerProductionJobs } from "../production-jobs.mjs";
import { request } from "../footage-tools.mjs";
import { providerFetch } from "../provider-transport.mjs";

const libraryId = "legacy";
const scope = "internal";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const quote = {
	micros: 522500,
	currency: "USD",
	expiresAt: Math.floor(Date.now() / 1000) + 600,
};

test("the supplier boundary rejects local IPs, forwarded credentials and non-HTTPS assets before opening a socket", async () => {
	for (const [url, options] of [
		["https://127.0.0.1/path"],
		["http://hypit.ai"],
		["https://cdn.example.invalid", { headers: { authorization: "rejected" } }],
		["https://hypit.ai:8080/path"],
	]) {
		await assert.rejects(providerFetch("hypihub", url, options));
	}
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
async function media(dir) {
	const files = [];
	// No generated speech, music or real biometrics. The two synthetic silence
	// lengths distinguish a reference upload from the delivered audio.
	for (const [key, args] of [
		["voice.wav", ["-i", "anullsrc=r=16000:cl=mono", "-t", "1"]],
		["sample.wav", ["-i", "anullsrc=r=16000:cl=mono", "-t", "2"]],
		[
			"clip.mp4",
			[
				"-i",
				"color=c=blue:size=192x256:r=24",
				"-t",
				"5",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
			],
		],
	]) {
		const path = join(dir, key);
		execFileSync(
			"ffmpeg",
			["-v", "error", "-nostdin", "-n", "-f", "lavfi", ...args, path],
			{ timeout: 15000 },
		);
		files.push(await readFile(path));
	}
	return files;
}
function fixture(voice, sample, video) {
	const events = [];
	const key = randomUUID();
	let missing = false,
		reject = false;
	const runtime = {
		resolveCredential: async () => {
			events.push("credential");
			return missing ? undefined : { secret: key };
		},
		fetch: async (input, init = {}) => {
			const url = new URL(input);
			const path = url.pathname;
			const host = url.hostname;
			const output = "https://media.example.invalid/out.mp4?token=" + key;
			const json = (data) =>
				Response.json(
					["api.beatapi.io", "api.hiapi.ai", "api.sume.com"].includes(host)
						? { data }
						: data,
				);
			const body = () => JSON.parse(String(init.body));
			if (host === "media.example.invalid") {
				events.push("collect");
				return new Response(video, {
					headers: { "Content-Type": "video/mp4" },
				});
			}
			if (host === "uploads.example.invalid") {
				if (sha(Buffer.from(init.body)) !== sha(sample))
					throw Error("unexpected uploaded media");
				events.push("uploaded-verified-sample");
				return new Response(null, {
					headers: {
						etag: "part-one",
						"x-amz-checksum-sha256": init.headers["x-amz-checksum-sha256"],
					},
				});
			}
			if (
				!Object.values(init.headers || {}).some((value) =>
					String(value).includes(key),
				)
			)
				throw Error("missing authorization");
			if (path.endsWith("/pricing"))
				return json({
					object: "model_pricing",
					model: "seedance-2",
					pricing: { mode: "per_second", per_second_usd: 0.1045, secret: key },
				});
			if (path.includes("/models/"))
				return json({ endpoints: ["audio_speech", "videos"] });
			if (path.endsWith("/files/uploads"))
				return json({
					upload_mode: "s3_multipart",
					upload_id: "sample",
					part_size: sample.length,
					part_count: 1,
					concurrency: 1,
				});
			if (path.endsWith("/sample/parts"))
				return json({
					parts: body().parts.map((part) => ({
						part_number: part.part_number,
						url: "https://uploads.example.invalid/sample?token=" + key,
						headers: {
							"content-length": String(part.bytes),
							"x-amz-checksum-sha256": part.checksum_sha256,
						},
					})),
				});
			if (path.endsWith("/sample/complete"))
				return json({ url: "https://hypit.ai/files/sample.wav" });
			if (path.endsWith("/audio/speech")) {
				if (reject) throw Error(key);
				await runtime.onSpeech?.();
				const payload = body();
				events.push(payload.model);
				if (payload.model === "eleven_ttv_v3")
					return json({
						object: "audio.voice_previews",
						previews: [1, 2].map(() => ({
							b64_json: voice.toString("base64"),
							mime_type: "audio/wav",
						})),
					});
				if (
					payload.model === "noiz-voice-clone" &&
					!JSON.stringify(payload).includes("files/sample.wav")
				)
					throw Error("missing sample");
				return json({
					object: "audio.speech",
					b64_json: voice.toString("base64"),
					mime_type: "audio/wav",
				});
			}
			events.push((init.method || "GET") + " " + host + path);
			if (init.method === "POST")
				return json({
					id: "op1",
					taskId: "op1",
					runId: "op1",
					request_id: "op1",
					status: "queued",
				});
			if (host === "hypit.ai")
				return path.endsWith("/assets")
					? json({ items: [{ url: output }] })
					: json({ id: "op1", status: "succeeded" });
			if (host === "api.beatapi.io")
				return json({
					status: "succeeded",
					output: { media: [{ url: output }] },
				});
			if (host === "api.hiapi.ai")
				return json({ status: "success", output: [{ url: output }] });
			if (host === "api.monid.ai")
				return json({ status: "COMPLETED", output: { video_url: output } });
			if (host === "pollo.ai")
				return json({ generations: [{ status: "succeed", url: output }] });
			if (host === "api.sume.com")
				return path.endsWith("/status")
					? json({ sume_status: "completed" })
					: json({ result: { artifacts: [{ type: "video", url: output }] } });
			if (host === "tokendance.space")
				return json({ status: "succeeded", content: { video_url: output } });
			throw Error("no fixture response");
		},
	};
	return {
		runtime,
		events,
		key,
		missing(v) {
			missing = v;
		},
		reject(v) {
			reject = v;
		},
	};
}
const optIn = Boolean(
	process.env.MOIRAI_FOOTAGE_BIN && process.env.MOIRAI_HYPIT_CLI,
);
test(
	"isolated database, real Moirai MCP and pinned providers with injected offline transport",
	{ skip: !optIn },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "moirai-provider-qa-"));
		await isolatedService(t, dir);
		t.after(() => rm(dir, { force: true, recursive: true }));
		const files = await media(dir);
		const fake = fixture(...files);
		const service = new McpServer({ name: "isolated", version: "1" });
		registerProductionJobs(service, fake.runtime);
		const client = new Client({ name: "provider-tests", version: "1" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await service.connect(a);
		await client.connect(b);
		t.after(async () => {
			await client.close();
			await service.close();
		});
		const call = async (name, args) => {
			const r = await client.callTool({
				name,
				arguments: { libraryId, ...args },
			});
			assert(
				!JSON.stringify(r).includes(fake.key),
				"fixture credential escaped",
			);
			if (r.isError) throw Error(r.content[0].text);
			return JSON.parse(r.content[0].text);
		};
		const job = (id, action, args = {}) =>
			call("moirai_job", { id, action, ...args });
		const op = (id, action, args = {}) =>
			call("moirai_provider", { id, action, node: "line", ...args });
		const grant = (id, kind, assetRef, baseRevision = 0) =>
			request(libraryId, "creative", {
				kind,
				id,
				baseRevision,
				name: id,
				content: {
					grant: {
						scope,
						assetRef,
						authorizationRef: "license",
						expiresAt: quote.expiresAt,
					},
				},
			});
		const plan = (id, generator, kind = "audio", args = {}) =>
			job(id, "save", {
				baseRevision: 0,
				plan: {
					projectId: id,
					scope,
					nodes: [{ kind, id: "line", generator, ...args }],
				},
			});
		const approval = (check) => ({
			baseRevision: check.revision,
			allowNetwork: true,
			approval: {
				acceptUpload: true,
				micros: quote.micros,
				currency: quote.currency,
				fingerprint: check.fingerprint,
			},
		});
		const tts = {
			module: "noiz-audio",
			model: "noiz-tts",
			provider: "hypihub",
			ports: { text: ["茶叶"], voiceId: ["actor"] },
			quote,
			grant: { id: "voice", revision: 1 },
		};
		await grant("voice", "voice", "actor");
		await grant("video", "rights", "sample");
		await t.test(
			"offline preflight, no grant, wrong voice, revoked quote, wrong approved amount, missing account",
			async () => {
				for (const [i, g] of [
					{ ...tts, grant: undefined },
					{ ...tts, ports: { ...tts.ports, voiceId: ["someone"] } },
					{ ...tts, quote: { ...quote, expiresAt: 1 } },
				].entries()) {
					const id = "denied" + i;
					await plan(id, g);
					const check = await op(id, "check");
					assert(check.issues.length > 0);
					await assert.rejects(op(id, "start", approval(check)), /授权|报价/);
				}
				await plan("tts", tts);
				const check = await op("tts", "check");
				assert.deepEqual(check.issues, []);
				assert.equal(check.supported, true);
				const invalid = approval(check);
				invalid.approval.micros += 1;
				await assert.rejects(op("tts", "start", invalid), /金额/);
				await assert.rejects(
					op("tts", "start", { ...approval(check), allowNetwork: false }),
					/联网/,
				);
				assert.deepEqual(fake.events, []);
				fake.missing(true);
				assert.equal(
					(await op("tts", "check", { inspectCredential: true })).credential,
					"missing",
				);
				await assert.rejects(op("tts", "start", approval(check)), /系统凭据/);
				fake.missing(false);
				assert.equal((await job("tts", "read")).revision, 1);
			},
		);
		await t.test(
			"approved speech concurrently requested twice produces one submission, a playable WAV, reselectable across projects, and an immutable invoice",
			async () => {
				const check = await op("tts", "check");
				const attempts = await Promise.allSettled([
					op("tts", "start", approval(check)),
					op("tts", "start", approval(check)),
				]);
				const out = attempts.find((r) => r.status === "fulfilled")?.value;
				assert(out, JSON.stringify(attempts.map((r) => r.reason?.message)));
				assert.equal(out.state, "completed");
				assert.equal(fake.events.filter((x) => x === "noiz-tts").length, 1);
				const { id: choice, media } = out.candidates[0];
				const wav = await request(libraryId, media.preview, undefined, {
					streamOut: true,
				});
				assert.equal(sha(Buffer.from(await wav.arrayBuffer())), media.sha256);
				assert.equal(media.durationTicks, 120000);
				await job("tts", "select", {
					node: "line",
					choice,
					baseRevision: out.revision,
				});
				const done = await job("tts", "run", {
					baseRevision: out.revision + 1,
				});
				assert.equal(done.last.steps[0].output.voiceAssetRef, "actor");
				const bill = {
					jobRef: out.jobRef,
					invoiceLine: "invoice1",
					currency: "USD",
					micros: 600000,
				};
				const paid = await op("tts", "reconcile", {
					baseRevision: done.revision,
					bill,
				});
				assert.equal(paid.bill.differenceMicros, 77500);
				assert.equal(paid.bill.overBudget, true);
				await assert.rejects(
					op("tts", "reconcile", {
						baseRevision: paid.revision,
						bill: { ...bill, micros: 1 },
					}),
					/冲突/,
				);
				await plan("reuse", tts);
				const reused = await op(
					"reuse",
					"start",
					approval(await op("reuse", "check")),
				);
				assert.equal(reused.reused, true);
				assert.equal(reused.candidates[0].id, choice);
				await job("reuse", "select", { node: "line", choice, baseRevision: 1 });
				assert.equal(
					(await job("reuse", "run", { baseRevision: 2 })).status,
					"completed",
				);
				assert.equal(fake.events.filter((x) => x === "noiz-tts").length, 1);
			},
		);
		await t.test(
			"consented one-shot clone uses only the grant-pinned audio sample, and revocation blocks reuse",
			async (cloneTest) => {
				const { artifact, media } = await call("moirai_job_media", {
					kind: "audio",
					path: join(dir, "sample.wav"),
				});
				await grant("clone", "voice", media.sha256);
				const generator = {
					...tts,
					grant: { id: "clone", revision: 1 },
					model: "noiz-voice-clone",
					ports: {
						text: ["茶礼"],
						voiceReference: [{ role: "audio", artifact }],
					},
				};
				await plan("wrongSample", { ...generator, grant: tts.grant });
				const wrong = await op("wrongSample", "check");
				await assert.rejects(
					op("wrongSample", "start", approval(wrong)),
					/授权对象/,
				);
				await plan("clone", generator);
				const check = await op("clone", "check");
				assert.deepEqual(check.issues, []);
				const out = await op("clone", "start", approval(check));
				assert.equal(out.state, "completed");
				assert(fake.events.includes("uploaded-verified-sample"));
				assert(fake.events.includes("noiz-voice-clone"));
				for (const [module, model] of [
					["fishaudio-speech", "voice-clone"],
					["mimo-speech", "mimo-v2.5-tts-voiceclone"],
				]) {
					await cloneTest.test(
						module +
							" compiles uploaded references through its own model adapter",
						async () => {
							await plan(module, { ...generator, module, model });
							const check = await op(module, "check");
							assert.deepEqual(check.issues, []);
							const response = await op(module, "start", approval(check));
							assert.equal(response.candidates.length, 1);
						},
					);
				}
				await grant("clone", "voice", media.sha256, 1);
				await assert.rejects(
					job("clone", "select", {
						baseRevision: out.revision,
						node: "line",
						choice: out.candidates[0].id,
					}),
					/授权/,
				);
			},
		);
		await t.test(
			"transport errors do not leak credentials or silently resubmit",
			async () => {
				fake.reject(true);
				await plan("unknown", {
					...tts,
					ports: { ...tts.ports, text: ["another"] },
				});
				const args = approval(await op("unknown", "check"));
				await assert.rejects(op("unknown", "start", args), /中断/);
				await assert.rejects(
					op("unknown", "start", { ...args, baseRevision: 2 }),
					/重复/,
				);
				assert(
					!JSON.stringify(await job("unknown", "read")).includes(fake.key),
				);
				fake.reject(false);
			},
		);
		await t.test(
			"word evidence is pinned to the actual provider WAV and yields versioned narration and timed captions",
			async () => {
				const ttsResult = await job("tts", "read");
				const { id: choice, media } = ttsResult.candidates.line[0];
				const words = join(dir, "words.json");
				await writeFile(
					words,
					JSON.stringify({
						audioSha256: media.sha256,
						words: [
							{ text: "茶", startTicks: 0, endTicks: 60000 },
							{ text: "叶", startTicks: 60000, endTicks: 120000 },
						],
					}),
				);
				await job("sync", "save", {
					baseRevision: 0,
					plan: {
						projectId: "another",
						scope,
						nodes: [
							{ kind: "audio", id: "line", generator: tts },
							{ kind: "words", id: "words" },
							{
								kind: "captions",
								id: "timed",
								startTicks: 24000,
								depends: ["line", "words"],
							},
						],
					},
				});
				await job("sync", "select", { baseRevision: 1, node: "line", choice });
				const { graph } = await call("moirai_job_media", {
					kind: "words",
					path: words,
					bind: {
						id: "sync",
						node: "words",
						baseRevision: 2,
						receipt: {
							origin: "local",
							producer: "fixture",
							version: "1",
							jobRef: "words",
							variant: "a",
							rightsRef: "license",
						},
					},
				});
				await job("sync", "select", {
					baseRevision: 3,
					node: "words",
					choice: graph.last.outcome.candidateId,
				});
				const complete = await job("sync", "run", { baseRevision: 4 });
				const tracks = complete.last.steps.find((s) => s.id === "timed");
				assert.equal(complete.status, "completed", tracks.reason);
				assert(tracks.output.srt.includes("00:00:00,200 --> 00:00:00,700"));
				const { asset } = await request(
					libraryId,
					"creative/" + tracks.output.asset.id + "/1",
				);
				assert.deepEqual(
					asset.content.layers.map((row) => row.startTicks),
					[24000, 24000, 84000],
				);
				assert.equal(asset.content.layers[0].mediaSha256, media.sha256);
				assert.equal(asset.content.layers[0].voiceAssetRef, "actor");
			},
		);
		await t.test(
			"one missing slot returns to its original Moirai production while the locked cut stays identical",
			async () => {
				const publishFixture = async (sourceId) => {
					let shot;
					for (let i = 0; i < 100; i++) {
						const state = await request(libraryId, "state");
						const source = state.sources.find((s) => s.id === sourceId);
						if (
							source.previewReady &&
							["review", "failed"].includes(source.status)
						) {
							shot =
								state.shots.find((s) => s.sourceId === sourceId) ??
								(await request(
									libraryId,
									"sources/" + sourceId + "/manual",
									{},
								));
							break;
						}
						if (i === 99)
							throw Error(
								"fixture source never ready: " + JSON.stringify(source),
							);
						await delay(100);
					}
					await request(libraryId, "shots/" + shot.id + "/confirm", {
						baseRevision: shot.revision,
						name: "fixture",
						description: "tea",
						startTicks: 0,
						endTicks: 240000,
						tags: ["tea"],
						roles: [],
						unsupportedClaims: [],
						recipe: { ...shot.recipe, colorMode: "preserve" },
					});
					for (let i = 0; i < 150; i++) {
						const state = await request(libraryId, "state");
						const row = state.shots.find((s) => s.id === shot.id);
						if (row.status === "failed") throw Error(row.error);
						if (row.status === "published")
							return (await request(libraryId, "releases")).releases.find(
								(r) => r.shot.id === shot.id,
							).id;
						if (i === 149)
							throw Error("fixture publishing not ready: " + row.status);
						await delay(100);
					}
				};
				const seed = async (color) => {
					const src = join(dir, color + ".mp4");
					execFileSync("ffmpeg", [
						"-v",
						"error",
						"-nostdin",
						"-n",
						"-f",
						"lavfi",
						"-i",
						"color=c=" + color + ":size=192x256:r=24",
						"-t",
						"3",
						"-c:v",
						"libx264",
						"-pix_fmt",
						"yuv420p",
						src,
					]);
					const imported = await request(
						libraryId,
						"imports?breakdown=true&filename=" + color + ".mp4",
						await readFile(src),
						{ stream: true },
					);
					return publishFixture(imported.sourceId);
				};
				const [first, second] = await Promise.all([seed("red"), seed("green")]);
				const rule = { id: "rule", revision: 1 };
				await request(libraryId, "creative", {
					kind: "rule",
					id: "rule",
					baseRevision: 0,
					name: "test",
					content: {
						slots: [
							{
								key: "fixed",
								startTicks: 0,
								durationTicks: 120000,
								purpose: "intro",
							},
							{
								key: "line",
								startTicks: 120000,
								durationTicks: 120000,
								purpose: "display",
								query: "tea",
							},
						],
					},
				});
				const base = await request(libraryId, "productions", {
					requestId: "a",
					name: "base",
					mode: "reference",
					scope,
					rule,
					choices: { fixed: first, line: second },
				});
				const variation = await request(libraryId, "productions", {
					requestId: "b",
					name: "variation",
					mode: "variation",
					scope,
					rule,
					baseTask: base.id,
					lockNumbers: [1],
					choices: { line: "missing" },
				});
				assert.equal(variation.gaps.length, 1);
				assert.equal(variation.cuts[0].locked, true);
				const gaps = {
					id: "refill",
					taskId: variation.id,
					save: true,
					provider: "hypihub",
					grant: { id: "video", revision: 1 },
					quote,
				};
				await assert.rejects(
					call("moirai_job_gaps", { ...gaps, slots: ["fixed"] }),
					/锁定/,
				);
				const plan = await call("moirai_job_gaps", gaps);
				assert.deepEqual(
					plan.graph.plan.nodes.map((n) => n.id),
					["line"],
				);
				const checked = await op("refill", "check");
				assert.deepEqual(checked.issues, []);
				const started = await op("refill", "start", approval(checked));
				const done = await op("refill", "resume", {
					baseRevision: started.revision,
					allowNetwork: true,
				});
				assert.equal(done.state, "completed");
				const { media, id: choice } = done.candidates[0];
				const accepted = await job("refill", "select", {
					baseRevision: done.revision,
					node: "line",
					choice,
				});
				const releaseId = await publishFixture(media.sourceId);
				const refilled = await job("refill", "refill", {
					baseRevision: accepted.revision,
					node: "line",
					releaseId,
					productionRevision: variation.revision,
				});
				const actual = refilled.last.outcome;
				assert.equal(actual.projectId, variation.projectId);
				assert.equal(actual.status, "ready");
				assert.deepEqual(actual.cuts[0], variation.cuts[0]);
				assert.equal(actual.cuts[1].releaseId, releaseId);
				assert.equal(actual.gaps.length, 0);
			},
		);
		await t.test(
			"cancelling one unsubmitted node is local, reversible and never bills the service",
			async () => {
				await plan("stop", { ...tts, ports: { ...tts.ports, text: ["止"] } });
				const before = fake.events.length;
				const stopped = await op("stop", "cancel", { baseRevision: 1 });
				assert.equal(stopped.localOnly, true);
				assert.equal(stopped.state, "stopped");
				await assert.rejects(
					op("stop", "start", approval(stopped)),
					/取消提交/,
				);
				const released = await op("stop", "resume", { baseRevision: 2 });
				assert.equal(released.localOnly, true);
				assert.equal(released.submitted, false);
				assert.equal(fake.events.length, before);
			},
		);
		await t.test(
			"a pause racing a paid synchronous response resumes the stored bytes without an account lookup or a second request",
			async () => {
				await plan("paused", {
					...tts,
					ports: { ...tts.ports, text: ["暂停"] },
				});
				const args = approval(await op("paused", "check"));
				fake.runtime.onSpeech = () =>
					job("paused", "pause", { baseRevision: 2 });
				try {
					await assert.rejects(op("paused", "start", args), /候选回库失败/);
				} finally {
					delete fake.runtime.onSpeech;
				}
				const before = fake.events.length;
				const snapshot = await op("paused", "check");
				assert.equal(snapshot.recovery, "local-delivery");
				const resumed = await job("paused", "resume", {
					baseRevision: snapshot.revision,
				});
				const restored = await op("paused", "resume", {
					baseRevision: resumed.revision,
				});
				assert.equal(restored.candidates.length, 1);
				assert.equal(restored.submitted, false);
				assert.equal(fake.events.length, before);
			},
		);
		await t.test(
			"ElevenLabs preview variants are delivered separately and Noiz sound effects use media rights",
			async () => {
				const items = [
					[
						"design",
						{
							...tts,
							module: "elevenlabs-speech",
							model: "eleven_ttv_v3",
							ports: {
								text: [
									"This is a clear conversational voice sample, with enough room to hear the speaker's warmth, energy and natural rhythm.",
								],
								voiceDescription: [
									"A warm adult voice with clear conversational delivery.",
								],
							},
						},
						2,
					],
					[
						"sfx",
						{
							...tts,
							grant: { id: "video", revision: 1 },
							model: "noiz-text-to-sound",
							ports: { prompt: ["A single door closes."], duration: [1] },
						},
						1,
					],
				];
				for (const [id, generator, count] of items) {
					await plan(id, generator);
					const checked = await op(id, "check");
					assert.deepEqual(checked.issues, []);
					const delivered = await op(id, "start", approval(checked));
					assert.equal(delivered.candidates.length, count);
					assert.equal(
						new Set(delivered.candidates.map((c) => c.id)).size,
						count,
					);
				}
			},
		);
		for (const provider of [
			"hypihub",
			"beatapi",
			"hiapi",
			"monid",
			"pollo",
			"sume",
			"tokendance",
		]) {
			await t.test(
				provider +
					" real route: check, price, start, resume, download, import, select, run, no duplicate billing",
				async () => {
					const generator = {
						provider,
						quote,
						grant: { id: "video", revision: 1 },
						...(provider === "pollo"
							? {
									module: "minimax-h3",
									model: "minimax-h3",
									ports: {
										prompt: ["tea"],
										duration: [6],
										aspectRatio: ["9:16"],
										resolution: ["2K"],
									},
								}
							: {
									module: "seedance",
									model: "seedance-2",
									ports: {
										prompt: ["tea"],
										resolution: ["720p"],
										aspectRatio: ["9:16"],
										duration: [5],
										generateAudio: [false],
										webSearch: [false],
									},
								}),
					};
					await plan(provider, generator, "video", { durationTicks: 120000 });
					const check = await op(provider, "check");
					assert.deepEqual(check.issues, []);
					const priced = await op(provider, "pricing", { allowNetwork: true });
					assert.equal(priced.price.live, provider === "hypihub");
					if (provider === "hypihub")
						assert.equal(
							priced.price.materials[0].estimate.micros,
							quote.micros,
						);
					const count = () =>
						fake.events.filter((x) => x.startsWith("POST ")).length;
					const before = count();
					const started = await op(provider, "start", approval(check));
					assert.equal(started.state, "running", JSON.stringify(started));
					assert.equal(count(), before + 1);
					const cancellation = await op(provider, "cancel", {
						baseRevision: started.revision,
					});
					assert.equal(cancellation.cancelled, false);
					await assert.rejects(
						op(provider, "start", {
							...approval(check),
							baseRevision: started.revision,
						}),
						/重复/,
					);
					const done = await op(provider, "resume", {
						baseRevision: started.revision,
						allowNetwork: true,
					});
					assert.equal(done.state, "completed", JSON.stringify(done));
					assert.equal(done.candidates[0].media.sha256, sha(files[2]));
					assert.equal(done.candidates[0].media.kind, "video");
					assert.equal(count(), before + 1);
					await job(provider, "select", {
						node: "line",
						choice: done.candidates[0].id,
						baseRevision: done.revision,
					});
					const graph = await job(provider, "run", {
						baseRevision: done.revision + 1,
					});
					assert.equal(graph.status, "completed");
					assert.equal(graph.last.steps[0].eligibleAsCaptureEvidence, false);
					assert(!JSON.stringify(graph).includes(fake.key));
				},
			);
		}
	},
);

test(
	"offline authorization lifecycle with no transport substitute",
	{ skip: !optIn },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "moirai-native-preflight-"));
		await isolatedService(t, dir);
		t.after(() => rm(dir, { force: true, recursive: true }));
		const server = new McpServer({ name: "native-preflight", version: "1" });
		registerProductionJobs(server);
		const client = new Client({ name: "local", version: "1" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.connect(a);
		await client.connect(b);
		t.after(async () => {
			await client.close();
			await server.close();
		});
		const call = async (name, args) => {
			const result = await client.callTool({
				name: "moirai_" + name,
				arguments: { libraryId, ...args },
			});
			if (result.isError) throw Error(result.content[0].text);
			return JSON.parse(result.content[0].text);
		};
		const requestProfile = (action, baseRevision, extra = {}) =>
			call("voice_profile", { id: "narrator", action, baseRevision, ...extra });
		await requestProfile("save", 0, {
			spec: {
				sku: "A",
				role: "旁白",
				voiceId: "sample",
				provider: "hypihub",
				module: "noiz-audio",
				model: "noiz-tts",
				scope,
				authorizationRef: "testonly",
				expiresAt: quote.expiresAt,
			},
		});
		assert.equal(
			(await requestProfile("read", 1)).generator.ports.voiceId[0],
			"sample",
		);
		assert.equal((await requestProfile("revoke", 1)).localRevoked, true);
		await assert.rejects(requestProfile("read", 1), /已变化/);
		await assert.rejects(requestProfile("read", 2), /撤销/);
		const id = "saved_voice";
		const node = "line";
		const saveGrant = (baseRevision) =>
			request(libraryId, "creative", {
				kind: "voice",
				id,
				baseRevision,
				name: "local test",
				content: {
					grant: {
						scope,
						assetRef: "actor",
						authorizationRef: "license",
						expiresAt: quote.expiresAt,
					},
				},
			});
		await saveGrant(0);
		const plan = {
			projectId: "local",
			scope,
			nodes: [
				{
					kind: "audio",
					id: node,
					generator: {
						provider: "hypihub",
						module: "noiz-audio",
						model: "noiz-tts",
						ports: { text: ["测量"], voiceId: ["actor"] },
						grant: { id, revision: 1 },
						quote,
					},
				},
			],
		};
		const graph = await call("job", {
			id,
			action: "save",
			plan,
			baseRevision: 0,
		});
		const check = await call("advance", { id, node });
		assert.equal(check.stage, "needs-approval", JSON.stringify(check));
		assert.equal(check.check.submitted, false);
		assert.equal(
			(await call("job", { id, action: "read" })).revision,
			graph.revision,
		);
		await assert.rejects(
			call("advance", {
				id,
				node,
				allowNetwork: true,
				approval: {
					micros: 1,
					currency: "USD",
					fingerprint: check.check.fingerprint,
					acceptUpload: true,
				},
			}),
			/报价/,
		);
		const row = {
			node,
			id,
			provider: "hypihub",
			invoiceLine: "not-an-invoice",
			jobRef: "unknown",
			currency: "USD",
			micros: 0,
		};
		const audit = await call("bills", { rows: [row] });
		assert.equal(audit.rows[0].status, "unmatched");
		await assert.rejects(call("bills", { rows: [row, row] }), /重复/);
		const offer = {
			id,
			node,
			model: "noiz-tts",
			provider: "hypihub",
			fingerprint: check.check.fingerprint,
			baseRevision: graph.revision,
			rate: {
				unit: "codepoint",
				evidence: "isolated",
				micros: 3,
				currency: "USD",
				expiresAt: quote.expiresAt,
			},
		};
		const preview = await call("job_quote", offer);
		assert.equal(preview.quote.micros, 6);
		await assert.rejects(
			call("job_quote", { ...offer, provider: "beatapi" }),
			/报价对象/,
		);
		const stored = await call("job_quote", { ...offer, save: true });
		assert.equal(
			(await call("advance", { id, node })).check.quote.evidence,
			"isolated",
		);
		const cancel = await call("provider", {
			id,
			node,
			action: "cancel",
			baseRevision: stored.revision,
		});
		assert.equal(cancel.localOnly, true);
		assert.equal((await call("advance", { id, node })).stage, "stopped");
		await call("provider", {
			id,
			node,
			action: "resume",
			baseRevision: cancel.revision,
		});
		await saveGrant(1);
		const stale = await call("advance", { id, node });
		assert.equal(stale.stage, "needs-preflight");
		assert.ok(!stale.check.permission);
	},
);
