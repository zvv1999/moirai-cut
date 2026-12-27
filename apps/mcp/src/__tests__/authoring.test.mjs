import assert from "node:assert/strict";
import test from "node:test";
import { compareTracks } from "../track-compare.mjs";
import { capture } from "../capture.mjs";
import { publicAsset } from "../provider-transport.mjs";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

const sample = {
	fps: 30,
	canvas_config: { width: 640, height: 360 },
	materials: {
		videos: [{ id: "v", path: "a.mp4", type: "video" }],
		audios: [{ id: "a", path: "voice.wav", type: "voiceover" }],
	},
	tracks: ["video", "audio"].map((type, i) => ({
		type,
		segments: [
			{
				material_id: i ? "a" : "v",
				target_timerange: { start: 0, duration: 1000000 },
			},
		],
	})),
};
test("同时间线上更换商品时查出新资源编号背后沿用的原声", () => {
	const next = structuredClone(sample);
	next.materials.videos[0].path = "different.mp4";
	next.materials.audios[0].id = "newid";
	next.tracks[1].segments[0].material_id = "newid";
	const x = compareTracks(sample, next, true);
	assert.equal(x.timingIntact, true);
	assert.equal(x.retained.length, 1);
	assert.equal(x.retained[0].file, "voice.wav");
	assert.equal(x.requiresReview, true);
});
test("掉轨、遮蔽、变速、微秒错位和断开的链接逐项报告", () => {
	const next = structuredClone(sample);
	next.tracks.pop();
	const s = next.tracks[0].segments[0];
	s.target_timerange.start = 750;
	s.visible = false;
	s.speed = 1.5;
	s.extra_material_refs = ["missing"];
	const x = compareTracks(sample, next);
	assert.equal(x.timingIntact, false);
	assert.equal(x.diff[0].slots[0].startDeltaUs, 750);
	assert.ok(
		x.diff[0].slots[0].fields.includes("speed") &&
			x.diff[0].slots[0].fields.includes("visible"),
	);
	assert.equal(x.unresolved.length, 1);
	assert.deepEqual(x.diff[1].slots[0].fields, ["removed"]);
});
test("外部采集必须有显式许可，不能读取本地服务或带凭证地址", async (t) => {
	const outputDir = await mkdtemp(join(tmpdir(), "capture-test-"));
	t.after(() => rm(outputDir, { recursive: true, force: true }));
	const q = {
		action: "start",
		outputDir,
		captureId: "A",
		libraryId: "legacy",
		product: "test",
		rightsRef: "owned",
		source: {
			kind: "page",
			url: "https://example.invalid",
			width: 640,
			height: 360,
			seconds: 1,
			fps: 2,
		},
	};
	await assert.rejects(capture(q), /明确授权/);
	for (const u of [
		"http://example.invalid",
		"https://localhost",
		"https://127.0.0.1",
		"https://x@example.invalid",
		"file:///x",
	]) {
		await assert.rejects(publicAsset(u));
	}
	await assert.rejects(
		capture({
			...q,
			source: {
				kind: "screen",
				x: 0,
				y: 0,
				width: 640,
				height: 360,
				seconds: 1,
			},
		}),
	);
});
