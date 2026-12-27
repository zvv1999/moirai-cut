import assert from "node:assert/strict";
import {
	GET,
	PUT,
	PATCH,
	POST,
} from "@/app/api/projects/[[...segments]]/route";
const project = "studio-test-project";
const frames = 120000;
const clip = (id: string, type = "text", time = 1, duration = 10) => ({
	id,
	name: id,
	type,
	startTime: time * frames,
	duration: duration * frames,
	params: type === "text" ? { content: id } : {},
	trimStart: 0,
	trimEnd: 0,
	...(type === "text"
		? {}
		: { mediaId: id + "-media", sourceDuration: duration * frames }),
});
const trial = {
	metadata: { id: project, name: "Test" },
	currentSceneId: "scene",
	production: {
		bindings: [{ key: "k", elementId: "locked", locked: true }],
		native: { sections: [{ key: "k", caption: "脚本" }] },
	},
	scenes: [
		{
			id: "scene",
			isMain: true,
			tracks: {
				main: { id: "main", elements: [clip("locked", "video", 0, 12)] },
				overlay: [
					{ id: "sub", elements: [clip("copy"), clip("end", "text", 12, 2)] },
					{ id: "price", elements: [clip("price")] },
				],
				audio: [{ id: "audio", elements: [clip("voice", "audio")] }],
			},
		},
	],
};
const ctx = (...parts: string[]) => ({
	params: Promise.resolve({ segments: [project, ...parts] }),
});
const req = (method: string, data?: unknown, rev?: number) =>
	new Request("http://localhost/api/projects/" + project, {
		method,
		...(data ? { body: JSON.stringify(data) } : {}),
		headers: rev === undefined ? {} : { "if-match": String(rev) },
	});
const get = async () => (await GET(req("GET"), ctx())).json();
const patch = (rev: number | undefined, edit: unknown) =>
	PATCH(req("PATCH", { sceneId: "scene", edit }, rev), ctx("studio"));
const value = async (res: Response) => {
	const v = await res.json();
	assert.equal(res.status, 200, JSON.stringify(v));
	return v;
};
assert.match(process.env.OPENCUT_PROJECTS_DIR ?? "", /moirai-review-/);
assert.equal((await value(await PUT(req("PUT", trial, 0), ctx()))).revision, 1);
const move = {
	op: "time",
	id: "copy",
	edge: "move",
	tick: 2 * frames,
	shared: true,
	members: ["price", "voice"],
	key: "k",
};
assert.equal((await patch(undefined, move)).status, 428);
assert.equal((await patch(1, { ...move, members: ["locked"] })).status, 400);
assert.equal((await patch(1, { ...move, tick: 3 * frames })).status, 400);
assert.equal((await get()).revision, 1);
const moved = await value(await patch(1, move));
assert.deepEqual(moved.changed, ["copy", "price", "voice"]);
assert.deepEqual(moved.span, [frames, 12 * frames]);
assert.equal((await patch(1, move)).status, 409);
const shifted = await get();
assert.equal(shifted.studio.scenes[0].anchors[0].tick, 2 * frames);
assert.equal(
	shifted.scenes[0].tracks.audio[0].elements[0].startTime,
	2 * frames,
);
assert.deepEqual(shifted.production, trial.production);
await value(
	await patch(2, { op: "time", id: "voice", tick: 3 * frames, edge: "start" }),
);
assert.equal(
	(await get()).scenes[0].tracks.audio[0].elements[0].trimStart,
	frames,
);
assert.equal((await get()).studio.scenes[0].anchors[0].offsets.voice, frames);
const style = {
	op: "params",
	id: "copy",
	shared: true,
	members: ["price"],
	values: { fontSize: 25, color: "#0044aa", "transform.positionY": 150 },
};
await value(await patch(3, style));
let current = await get();
assert.equal(
	current.scenes[0].tracks.overlay[1].elements[0].params.fontSize,
	25,
);
assert.equal(
	(await patch(4, { ...style, values: { opacity: 2 } })).status,
	400,
);
await value(
	await patch(4, { op: "params", id: "price", values: { fontSize: 20 } }),
);
assert.equal(
	(await patch(5, { ...style, values: { fontSize: 28 } })).status,
	400,
);
assert.equal(
	(await get()).scenes[0].tracks.overlay[0].elements[0].params.fontSize,
	25,
);
const note = { op: "comment", tick: 1000800, text: "换闻香镜" };
const competing = await Promise.all([patch(5, note), patch(5, note)]);
assert.deepEqual(competing.map((x) => x.status).sort(), [200, 409]);
current = await get();
const comment = current.studio.scenes[0].comments[0];
assert.equal(comment.tick, 8.34 * frames);
assert.equal(comment.revision, 5);
assert.equal(comment.at.length, 4);
await value(
	await patch(6, { op: "editComment", id: comment.id, text: "改闻香特写" }),
);
await value(await patch(7, { op: "resolve", id: comment.id, resolved: true }));
assert.equal((await get()).studio.scenes[0].comments[0].resolved, true);
await value(await patch(8, { op: "resolve", id: comment.id, resolved: false }));
await value(await patch(9, { op: "rename", id: "voice", name: "口播" }));
await value(
	await patch(10, { op: "alias", id: "media:voice-media", name: "口播原声" }),
);
current = await get();
assert.equal(
	current.scenes[0].tracks.audio[0].elements[0].mediaId,
	"voice-media",
);
assert.equal(current.studio.scenes[0].comments[0].resolved, false);
assert.equal(current.studio.scenes[0].names["media:voice-media"], "口播原声");
delete current.studio;
delete current.production;
assert.equal(
	(await value(await PUT(req("PUT", current, 11), ctx()))).revision,
	11,
);
assert.equal((await get()).studio.scenes[0].comments[0].text, "改闻香特写");
await value(await patch(11, { op: "removeComment", id: comment.id }));
assert.equal((await get()).studio.scenes[0].comments.length, 0);
assert.equal(
	(await POST(req("POST", {}, 11), ctx("restore", "11"))).status,
	409,
);
assert.equal(
	(await value(await POST(req("POST", {}, 12), ctx("restore", "11")))).revision,
	13,
);
assert.equal((await get()).studio.scenes[0].comments.length, 1);
assert.deepEqual(
	(await GET(req("GET"), { params: Promise.resolve({ segments: [] }) })).status,
	200,
);
console.log("studio verified");
