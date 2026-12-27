import { test } from "node:test";
import assert from "node:assert/strict";
import { applyStudioEdit } from "../studio-edit";
const fixture = () => {
	const action = {
		id: "action",
		type: "video",
		startTime: 2000,
		duration: 30000,
	};
	const effect = {
		id: "effect",
		type: "audio",
		startTime: 3200,
		duration: 3000,
		mediaId: "s",
	};
	const room = {
		id: "room",
		type: "audio",
		startTime: 0,
		duration: 60000,
		mediaId: "r",
	};
	const scene = {
		id: "s",
		tracks: {
			main: { elements: [action] },
			overlay: [],
			audio: [{ elements: [effect] }, { elements: [room] }],
		},
	};
	const take = {
		elementId: effect.id,
		kind: "effect",
		mediaId: "s",
		startTicks: 3200,
		durationTicks: 3000,
		shot: 1,
		anchorKey: "shot-1",
		offsetTicks: 1200,
		locationReceipt: "f".repeat(64),
		originalSha256: "c".repeat(64),
		sha256: "d".repeat(64),
	};
	return {
		currentSceneId: "s",
		revision: 1,
		metadata: {},
		scenes: [scene],
		production: {
			bindings: [{ elementId: "action", key: "shot-1" }],
			native: {
				sections: [{ key: "shot-1", startTicks: 2000, durationTicks: 30000 }],
				audio: [take],
			},
		},
	};
};
const move = {
	sceneId: "s",
	edit: { op: "time", edge: "move", id: "action", tick: 5000 },
};
test("a source-bound location effect follows a shot by default and leaves the room bed alone", async () => {
	const out = await applyStudioEdit(fixture(), move);
	assert.deepEqual(out.changed.sort(), ["action", "effect"]);
	assert.equal(out.next.scenes[0].tracks.audio[0].elements[0].startTime, 6200);
	assert.equal(out.next.scenes[0].tracks.audio[1].elements[0].startTime, 0);
});
test("studio does not infer sound relationships from an unverified take", async () => {
	const doc = fixture();
	doc.production.native.audio[0].locationReceipt = "";
	assert.deepEqual((await applyStudioEdit(doc, move)).changed, ["action"]);
});
test("detaching a location effect is persistent", async () => {
	const first = await applyStudioEdit(fixture(), {
		sceneId: "s",
		edit: { op: "detach", kind: "time", id: "effect" },
	});
	const moved = await applyStudioEdit(
		{ ...first.next, studio: first.studio },
		move,
	);
	assert.deepEqual(moved.changed, ["action"]);
});
