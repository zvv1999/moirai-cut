import test from "node:test";
import assert from "node:assert/strict";
import {
	fromProject,
	fromTranscript,
	moveLinkedObjects,
	synchronizeLines,
} from "../speech-sync.mjs";
const rate = { numerator: 30000, denominator: 1001 };
const item = (offset = 0, speed = 1) => ({
	key: "shot-1",
	text: "打开礼盒。",
	words: ["打开", "礼盒"].map((text, i) => ({
		text,
		startTicks: offset + (i * 60000) / speed,
		endTicks: offset + ((i + 1) * 60000) / speed,
	})),
});
const links = ["caption", "video", "card", "effect", "emphasis"].map(
	(kind) => ({ id: kind, key: "shot-1", kind, term: "礼盒" }),
);
const options = {
	skip: process.env.MOIRAI_HYPIT_CLI
		? false
		: "requires the built local engine",
};
test("a single revision covers all dependent objects and preserves hand tuned offsets", () => {
	const q = {
		members: ["a", "b"],
		sceneId: "s",
		baseRevision: 4,
		key: "line-1",
		term: "包装",
	};
	const sync = { ready: true, events: [{ startTicks: 180000 }] };
	const doc = {
		revision: 4,
		scenes: [
			{
				id: "s",
				tracks: {
					main: { elements: [] },
					overlay: [
						{ elements: [{ id: "a", startTime: 60000, duration: 120000 }] },
					],
					audio: [
						{ elements: [{ id: "b", startTime: 64000, duration: 48000 }] },
					],
				},
			},
		],
	};
	const result = moveLinkedObjects(doc, q, sync);
	assert.deepEqual(
		result.changes.map((e) => e.to),
		[180000, 184000],
	);
	assert.deepEqual(result.edit.members, ["b"]);
	assert.throws(
		() => moveLinkedObjects(doc, { ...q, baseRevision: 1 }, sync),
		/工程已更新/,
	);
	assert.throws(
		() =>
			moveLinkedObjects(
				{ ...doc, production: { lockedLayers: ["b"] } },
				q,
				sync,
			),
		/锁定/,
	);
});
test("word evidence only, pinned to exact audio and transcript revisions", () => {
	const q = { sourceSha256: "a".repeat(64), revision: "b".repeat(64) };
	const data = {
		sourceSha256: q.sourceSha256,
		entry: {
			...q,
			granularity: "word",
			document: {
				passages: [
					{ words: [{ text: "茶", start_seconds: 1, end_seconds: 1.5 }] },
				],
			},
		},
	};
	assert.equal(fromTranscript(data, q)[0].words[0].endTicks, 180000);
	assert.throws(
		() => fromTranscript(data, { ...q, revision: "c".repeat(64) }),
		/版本/,
	);
	data.entry.granularity = "line";
	assert.throws(() => fromTranscript(data, q), /SRT/);
});
test("edited media and changed caption text invalidate imported timestamps", () => {
	const caption = {
		elementId: "c",
		startTicks: 0,
		durationTicks: 120000,
		...item(),
	};
	const voice = {
		kind: "narration",
		mediaId: "a",
		elementId: "v",
		startTicks: 0,
		durationTicks: 120000,
	};
	const e = {
		id: "c",
		startTime: 0,
		duration: 120000,
		params: { content: caption.text },
	};
	const m = { id: "v", startTime: 0, duration: 120000, mediaId: "a" };
	const doc = {
		production: { native: { captions: [caption], audio: [voice] } },
		scenes: [
			{ tracks: { overlay: [{ elements: [e] }], audio: [{ elements: [m] }] } },
		],
	};
	assert.equal(fromProject(doc)[0].words.length, 2);
	e.params.content = "换了";
	assert.deepEqual(fromProject(doc)[0].words, []);
	m.mediaId = "b";
	assert.throws(() => fromProject(doc), /口播已改变/);
});
test(
	"one voice change moves five distinct bound objects and supplies Moirai plan words",
	options,
	async () => {
		const slow = await synchronizeLines([item()], rate, links);
		const fast = await synchronizeLines([item(0, 2)], rate, links);
		assert.equal(slow.ready, true, JSON.stringify(slow.review));
		assert.equal(fast.ready, true, JSON.stringify(fast.review));
		assert.equal(slow.lines[0].units.length, 4);
		assert.deepEqual(
			slow.events.map((e) => e.startTicks),
			Array(5).fill(60000),
		);
		assert.deepEqual(
			fast.events.map((e) => e.startTicks),
			Array(5).fill(30000),
		);
		assert.deepEqual(fast.planWords, [
			{ key: "shot-1", text: "打开礼盒。", startTicks: 0, endTicks: 60000 },
		]);
	},
);
test(
	"29.97 fps projects absolute positions after six hours without a per-cut rounding drift",
	options,
	async () => {
		const offset = 6 * 3600 * 120000;
		const result = await synchronizeLines([item(offset)], rate, links);
		assert.equal(result.ready, true, JSON.stringify(result.review));
		const frame = Math.round(((21600 + 0.5) * 30000) / 1001);
		assert.equal(result.events[0].startFrame, frame);
		assert.equal(
			result.events[0].audioSample48k,
			Math.round((frame * 48000 * 1001) / 30000),
		);
	},
);
test(
	"unmeasured, unmatched, ambiguous and locked anchors never create an executable partial plan",
	options,
	async () => {
		const line = item();
		const dup = {
			...line,
			text: "礼盒礼盒",
			words: line.words.map((w) => ({ ...w, text: "礼盒" })),
		};
		for (const [row, events] of [
			[{ ...line, words: [] }, links],
			[{ ...line, text: "打开纸箱" }, links],
			[dup, links],
			[line, [{ ...links[0], lockedStartTicks: 1 }]],
		]) {
			const v = await synchronizeLines([row], rate, events);
			assert.equal(v.ready, false);
			assert.ok(v.review.length);
			assert.deepEqual(v.events, []);
			assert.deepEqual(v.planWords, []);
		}
		const chosen = await synchronizeLines([dup], rate, [
			{ ...links[0], occurrence: 2 },
		]);
		assert.equal(chosen.events[0].startTicks, 60000);
	},
);
