import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { localOrigin, importVideos } from "../footage-tools.mjs";
import { readReferenceFile } from "../reference-file.mjs";
import { buildProductionDocument } from "../../../web/src/server/production-document.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createOpenCutMcpServer } from "../server.mjs";

test("Work tools expose a pinned, closed observation schema and never allow auto-publish", async () => {
	const server = createOpenCutMcpServer();
	const client = new Client({ name: "test", version: "1" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	try {
		await server.connect(a);
		await client.connect(b);
		const ts = (await client.listTools()).tools.filter((t) =>
			t.name.startsWith("moirai_"),
		);
		assert(ts.some((t) => t.name === "moirai_deliver"));
		const schema = (name) => ts.find((t) => t.name === name).inputSchema;
		assert(!("path" in schema("moirai_resources").properties));
		assert.equal(
			ts.find((t) => t.name === "moirai_resources").annotations.readOnlyHint,
			true,
		);
		assert(ts.some((t) => t.name === "moirai_assemble"));
		assert(!ts.some((t) => t.name.startsWith("moirai_studio_")));
		const semantic = schema("moirai_semantic_save");
		assert.deepEqual(
			new Set(semantic.required),
			new Set(["libraryId", "dictionaryId", "analysis", "timeline", "rows"]),
		);
		assert.equal(semantic.properties.rows.maxItems, 100);
		const row = semantic.properties.rows.items;
		assert.equal(row.additionalProperties, false);
		assert(row.required.includes("baseRevision"));
		const reading = row.properties.reading;
		assert.equal(reading.additionalProperties, false);
		assert.equal(reading.properties.frame.maximum, 4);
		assert(
			reading.required.includes("avoid") &&
				reading.required.includes("evidence"),
		);
		assert.equal(schema("moirai_semantic_frames").properties.rows.maxItems, 8);
		assert.equal(schema("moirai_archive_frames").properties.keys.maxItems, 8);
		assert.deepEqual(
			new Set(schema("moirai_archive_link").required),
			new Set(["libraryId", "database", "originals"]),
		);
		const original = schema("moirai_archive_save").properties.rows.items;
		const brief = schema("moirai_archive_shortlist").properties.slots;
		assert.equal(brief.maxItems, 32);
		assert.equal(brief.items.additionalProperties, false);
		assert.deepEqual(
			new Set(brief.items.required),
			new Set(["durationTicks", "query"]),
		);
		assert(
			original.required.includes("receiptId") &&
				original.required.includes("cardSha256"),
		);
		assert.equal(original.properties.reading.properties.frame.maximum, 3);
		assert.equal(original.properties.reading.additionalProperties, false);
		assert(!("productId" in original.properties.reading.properties));
		assert(!("publishedOnly" in schema("moirai_archive").properties));
		const filters = schema("moirai_catalog").properties;
		assert(filters.meaning && filters.candidateId && filters.suggestedTag);
		assert(schema("moirai_ingest_result").required.includes("promptSha256"));
		assert(schema("moirai_font").required.includes("rightsRef"));
		assert(schema("moirai_script").required.includes("sections"));
		assert(schema("moirai_plan").properties.mode.enum.includes("preview"));
		const invalidFrames = await client.callTool({
			name: "moirai_semantic_frames",
			arguments: {
				libraryId: "library",
				rows: [{ shotId: "s", key: "0".repeat(64), path: "untrusted.mp4" }],
			},
		});
		assert.equal(invalidFrames.isError, true);
		const study = ts.find((t) => t.name === "moirai_media_study").inputSchema;
		assert.deepEqual(
			new Set(study.required),
			new Set(["libraryId", "sourceId", "sourceSha256", "kind"]),
		);
		assert(
			ts
				.find((t) => t.name === "moirai_transcript")
				.inputSchema.properties.mode.enum.includes("srt"),
		);
		assert(
			ts.find((t) => t.name === "moirai_catalog").inputSchema.properties.speech,
		);
		const denied = await client.callTool({
			name: "moirai_transcript",
			arguments: {
				libraryId: "library",
				sourceId: "source",
				mode: "transcribe",
			},
		});
		assert.equal(denied.isError, true);
		assert(!ts.some((t) => t.name.includes("publish")));
		const save = ts.find(
			(t) => t.name === "moirai_save_observations",
		).inputSchema;
		assert.deepEqual(
			new Set(save.required),
			new Set([
				"libraryId",
				"sourceId",
				"revision",
				"dictionaryId",
				"observations",
			]),
		);
		const out = await client.callTool({
			name: "moirai_inspect_source",
			arguments: { libraryId: "bad\nlib", sourceId: "../outside" },
		});
		assert.equal(out.isError, true);
	} finally {
		await client.close();
		await server.close();
	}
});
test("only exact loopback origins are used for local media", () => {
	assert.equal(localOrigin("http://127.0.0.1:3000/"), "http://127.0.0.1:3000");
	for (const u of [
		"https://example.com",
		"http://localhost.example.com",
		"http://me@localhost/",
		"http://localhost/a",
	])
		assert.throws(() => localOrigin(u));
});
test("unreadable drafts never feed a preview into reference extraction", async () => {
	const path = await mkdtemp(join(tmpdir(), "moirai-test-"));
	try {
		await writeFile(
			join(path, "draft_content.json"),
			JSON.stringify({ preview: "clip.mp4" }),
		);
		await assert.rejects(readReferenceFile(path), /不会从预览/);
		const draft = { tracks: [{ type: "video", segments: [] }] };
		await writeFile(join(path, "draft_info.json"), JSON.stringify(draft));
		assert.deepEqual(await readReferenceFile(path), draft);
		await assert.rejects(
			importVideos({ path, libraryId: "lib" }),
			/没有可导入/,
		);
	} finally {
		await rm(path, { recursive: true, force: true });
	}
});
test("materialize locked source timings plus independently editable captions, price and narration", () => {
	const data = {
		run: {
			id: "t",
			projectId: "p",
			gaps: [],
			input: { name: "test", parameters: { price: "98" } },
			cuts: [
				{
					key: "open",
					elementId: "clip",
					releaseId: "v",
					startTicks: 0,
					durationTicks: 120000,
					trimStart: 12000,
					caption: "茶",
					locked: true,
				},
			],
		},
		rule: { id: "template", revision: 2 },
		assets: [
			{
				id: "style",
				kind: "style",
				content: {
					style: { font: "Arial", size: 48, y: 520, color: "#ffffff" },
				},
			},
			{
				id: "price",
				kind: "component",
				content: { component: { kind: "price", parameter: "price" } },
			},
			{
				id: "audio",
				kind: "tracks",
				content: {
					layers: [
						{
							kind: "narration",
							mediaSha256: "audio",
							startTicks: 0,
							durationTicks: 120000,
							trimStart: 0,
						},
					],
				},
			},
		],
	};
	const media = new Map([
		["v", { id: "v", duration: 2, width: 1080, height: 1920 }],
		["audio", { id: "voice", duration: 1 }],
	]);
	const doc = buildProductionDocument(data, media);
	const { main, overlay, audio } = doc.scenes[0].tracks;
	assert.equal(main.elements[0].id, "clip");
	assert.equal(main.elements[0].trimEnd, 108000);
	assert.equal(main.elements[0].isSourceAudioEnabled, false);
	assert.equal(doc.production.bindings[0].locked, true);
	assert.equal(overlay[0].elements[0].params.content, "98");
	assert.equal(overlay[1].elements[0].params.fontSize, 2.25);
	assert.equal(audio[0].elements[0].mediaId, "voice");
	media.get("v").duration = 1;
	assert.throws(() => buildProductionDocument(data, media), /短于计划/);
});

test("short captions preserve spoken words and exactly cover each editable shot", () => {
	const layers = [
		{ kind: "caption", text: "下班早一点", startTicks: 0, durationTicks: 90000 },
		{ kind: "caption", text: "多聊一会儿", startTicks: 90000, durationTicks: 150000 },
	];
	const data = {
		run: {
			id: "t", projectId: "p", gaps: [],
			input: { name: "test", phraseCaptions: true },
			cuts: [{
				key: "a", elementId: "clip", releaseId: "v",
				startTicks: 0, durationTicks: 240000, trimStart: 0,
				caption: "下班早一点，多聊一会儿。",
			}],
		},
		rule: { id: "template", revision: 2 },
		assets: [{ id: "spoken", kind: "audio", content: { layers } }],
	};
	const media = new Map([["v", { id: "v", width: 1080, height: 1920, duration: 4 }]]);
	const build = () => buildProductionDocument(data, media);
	const titles = build().scenes[0].tracks.overlay[0].elements;
	assert.deepEqual(titles.map((t) => t.params.content), layers.map((l) => l.text));
	assert.equal(new Set(titles.map((t) => t.id)).size, 2);
	assert(titles.every((t) => t.params["background.enabled"]));
	layers[0].text = "擅改";
	assert.throws(build, /旁白不一致/);
	layers[0].text = "超".repeat(13);
	assert.throws(build, /边界不匹配/);
	layers[0].text = "下班早一点";
	layers[1].startTicks++;
	assert.throws(build, /边界不匹配/);
});

test("approved 2s visual fills a 3s cut without stretching voices or changing lock timing", () => {
	const cut = {
		key: "a", elementId: "clip", releaseId: "v", startTicks: 0,
		durationTicks: 360000, sourceDuration: 240000, trimStart: 0, caption: "今晚见",
	};
	const data = {
		run: { id: "t", projectId: "p", gaps: [], input: { name: "test" }, cuts: [cut] },
		rule: { id: "reference", revision: 2 }, assets: [],
	};
	const media = new Map([["v", { id: "v", width: 1080, height: 1920, duration: 2 }]]);
	const build = () => buildProductionDocument(data, media);
	const row = build().scenes[0].tracks.main.elements[0];
	assert.equal(row.trimEnd, 0);
	assert.equal(row.retime.rate, 2 / 3);
	assert.equal(row.duration, 360000);
	cut.keepOriginalAudio = true;
	assert.throws(build, /无效视频变速/);
	cut.keepOriginalAudio = false;
	cut.sourceDuration = 210000;
	assert.throws(build, /无效视频变速/);
});
