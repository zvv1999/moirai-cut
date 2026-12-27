import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { readFile, writeFile, rm, mkdtemp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hostedLink } from "../capture.mjs";
import { engine } from "../production-jobs.mjs";
import { getCredential } from "../provider-transport.mjs";
import { timelineComponent } from "../timeline-results.mjs";
import { designSchema, digest } from "../timeline-graphics.mjs";
import { audioTrack } from "../material-operations.mjs";

test("reject private captures, URLs outside canonical pages, ambiguous sound and foreign markup", () => {
	for (const v of [
		"https://127.0.0.1",
		"https://www.youtube.com/redirect",
		"https://www.bilibili.com/video/av100?url=http://localhost",
		"http://www.tiktok.com/@x/video/42",
	])
		assert.throws(() => hostedLink(v));
	assert.equal(
		hostedLink("https://www.bilibili.com/video/av123"),
		"https://www.bilibili.com/video/av123",
	);
	assert.throws(() =>
		designSchema.parse({ kind: "title", lines: ["{expression}"] }),
	);
	assert.throws(
		() =>
			audioTrack(
				["zho", "zh"].map((language, index) => ({
					language,
					index,
					kind: "audio",
				})),
				{ audioLanguage: "zh" },
			),
		/多路/,
	);
});
const live = process.env.MOIRAI_NATIVE_TEST === "1";
test(
	"opt-in standalone credential store resolves exactly one real module slot without logging or sending it",
	{ skip: !live },
	async () => {
		const host = await engine();
		const service = await host.openProvider("hypihub", () => {
			throw Error("unexpected request");
		});
		const key = randomUUID();
		process.env.MOIRAI_CREDENTIAL_MODE = "provider-env";
		process.env.MOIRAI_PROVIDER_HYPIHUB_KEY = key;
		try {
			const out = await getCredential(host, service, undefined, "hypihub");
			assert.ok(out.apiKey.secret === key);
			delete process.env.MOIRAI_PROVIDER_HYPIHUB_KEY;
			await assert.rejects(
				getCredential(host, service, undefined, "hypihub"),
				/缺少/,
			);
			await assert.rejects(
				getCredential(host, service, undefined, "PATH"),
				/未声明/,
			);
		} finally {
			delete process.env.MOIRAI_CREDENTIAL_MODE;
			delete process.env.MOIRAI_PROVIDER_HYPIHUB_KEY;
		}
	},
);
test(
	"pinned downloader reads only a temporary owned MP4, never a third party",
	{ skip: !live, timeout: 60000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "moirai-capture-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const original = join(dir, "owned.mp4"),
			copy = join(dir, "new.mp4");
		execFileSync("ffmpeg", [
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=size=160x90:rate=15",
			"-t",
			"1",
			"-c:v",
			"libx264",
			"-movflags",
			"+faststart",
			original,
		]);
		const video = await readFile(original);
		const server = createServer((_q, r) => {
			r.writeHead(200, {
				"Content-Type": "video/mp4",
				"Content-Length": video.length,
			});
			r.end(video);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => server.close());
		const { downloadVideo } = await (await engine()).load("@hypit/yt-dlp");
		await downloadVideo(
			"http://127.0.0.1:" + server.address().port + "/owned.mp4",
			copy,
			{ signal: AbortSignal.timeout(40000) },
		);
		assert.equal(digest(await readFile(copy)), digest(video));
	},
);
test(
	"native rendering, verified reuse, tamper rejection",
	{ skip: !live, timeout: 900000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "moirai-graphics-test-"));
		process.env.MOIRAI_COMPONENT_ROOT = root;
		t.after(async () => {
			delete process.env.MOIRAI_COMPONENT_ROOT;
			await rm(root, { recursive: true, force: true });
		});
		for (const kind of [
			"caption",
			"comment",
			"title",
			"ranking",
			"deck",
			"reveal",
		]) {
			await t.test(kind, async () => {
				const design = {
					kind,
					lines: ["春茶", "金桂"].slice(
						0,
						["title", "comment"].includes(kind) ? 1 : 2,
					),
					frames: 36,
					fps: 30,
					width: 480,
					height: 720,
					size: 30,
				};
				const r = await timelineComponent({ action: "render", design });
				assert.equal(r.reused, false);
				if (kind === "caption") {
					const lock = join(root, ".editor.lock");
					await mkdir(lock);
					try {
						const published = await timelineComponent({ action: "history" });
						assert.equal(published.items[0].revision, r.revision);
						await assert.rejects(
							timelineComponent({ action: "render", design }),
							/正在渲染/,
						);
					} finally {
						await rm(lock, { recursive: true });
					}
				}
				assert.ok(
					(await readFile(r.html, "utf8")).includes("__hypitSeekFrame"),
				);
				const frames = execFileSync("ffprobe", [
					"-v",
					"error",
					"-select_streams",
					"v:0",
					"-count_frames",
					"-show_entries",
					"stream=nb_read_frames",
					"-of",
					"csv=p=0",
					r.video,
				]);
				assert.equal(Number(String(frames).trim()), 36);
				const repeat = await timelineComponent({
					action: "reuse",
					revision: r.revision,
				});
				assert.ok(repeat.reused);
				assert.equal(repeat.sha256, r.sha256);
				const video = await readFile(r.video);
				video[video.length - 1] ^= 1;
				await writeFile(r.video, video);
				await assert.rejects(
					timelineComponent({ action: "reuse", revision: r.revision }),
					/拒绝复用/,
				);
			});
		}
	},
);
