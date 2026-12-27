import { test } from "node:test";
import assert from "node:assert/strict";
import {
	nativeWavTicks,
	receiptWords,
	timedTokens,
	voiceCues,
} from "../sound-actions.mjs";
import { fromProject } from "../speech-sync.mjs";
const sha = "b".repeat(64);
const transcript = {
	format: "hypit.transcript@1",
	source: sha,
	passages: [
		{ words: [{ text: "茶", start_seconds: 1.25, end_seconds: 7 / 3 }] },
	],
};
test("48kHz WAV endpoints retain native sample precision across 16kHz recognition", () => {
	const ticks = nativeWavTicks(
		{ duration_ts: 112000, time_base: "1/48000" },
		37333,
	);
	assert.equal(ticks, 280000);
	assert.equal(receiptWords(transcript, sha, ticks)[0].endTicks, ticks);
	assert.throws(
		() => nativeWavTicks({ duration_ts: 112000, time_base: "1/48000" }, 37299),
		/不符/,
	);
	assert.throws(() => receiptWords(transcript, sha, 270000), /越过/);
	assert.throws(() => receiptWords(transcript, "a".repeat(64), ticks), /摘要/);
});
test("raw transcription evidence uses token offsets and keeps uncertain words for review", () => {
	const words = timedTokens(
		{
			transcription: [
				{
					tokens: [
						{ text: "[_BEG_]" },
						{ text: "茶", offsets: { from: 40, to: 180 }, p: 0.31 },
						{ text: "。" },
					],
				},
			],
		},
		21000,
	);
	assert.deepEqual(words, [
		{ text: "茶", startTicks: 4800, endTicks: 21000, score: 0.31 },
	]);
});
test("stale replacement evidence cannot silently revert to the original reference transcript", () => {
	const clip = { id: "a", startTime: 600, duration: 900, mediaId: "new" };
	const caption = {
		id: "c",
		startTime: 700,
		duration: 200,
		params: { content: "茶" },
	};
	const binding = {
		captionId: "c",
		voiceId: "a",
		key: "line-1",
		text: "茶",
		startTicks: 600,
		durationTicks: 900,
		mediaId: "new",
		words: [{ text: "茶", startTicks: 100, endTicks: 300 }],
	};
	const doc = {
		scenes: [
			{
				id: "s",
				tracks: {
					overlay: [{ elements: [caption] }],
					audio: [{ elements: [clip] }],
				},
			},
		],
		production: {
			native: {
				audio: [{ kind: "narration", elementId: "a" }],
				captions: [{ elementId: "c", text: "旧词" }],
			},
		},
		studio: { scenes: [{ sceneId: "s", voiceBindings: { c: binding } }] },
	};
	assert.equal(fromProject(doc)[0].words[0].startTicks, 700);
	caption.params.content = "变了";
	assert.deepEqual(fromProject(doc)[0].words, []);
	clip.mediaId = "other";
	assert.throws(() => fromProject(doc), /换音/);
});
test("unlicensed voice cannot start local ASR", async () => {
	await assert.rejects(
		voiceCues({ path: "a.wav", sha256: sha, text: "示例", authorization: " " }),
		/authorization/,
	);
});
