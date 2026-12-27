#!/usr/bin/env node
// Local JSON adapter for Agent installations which only expose command and image tools.
import {
	readFile,
	writeFile,
	mkdir,
	mkdtemp,
	realpath,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { text as streamText } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createOpenCutMcpServer } from "./server.mjs";

const [name = "list", arg = "-", output] = process.argv.slice(2);
const server = createOpenCutMcpServer({production:true});
const client = new Client({ name: "moirai-work", version: "1" });
const [a, b] = InMemoryTransport.createLinkedPair();
try {
	await server.connect(a);
	await client.connect(b);
	const tools = (await client.listTools()).tools.filter((t) =>
		t.name.startsWith("moirai_"),
	);
	const tool = tools.find((t) => t.name === name);
	if (name === "list")
		console.log(
			JSON.stringify(
				tools.map(({ name, description }) => ({ name, description })),
				null,
				2,
			),
		);
	else if (!tool) throw Error("未知的 Moirai 工具");
	else if (arg === "--schema")
		console.log(JSON.stringify(tool.inputSchema, null, 2));
	else {
		const raw = arg.startsWith("{")
			? arg
			: arg === "-"
				? await streamText(process.stdin)
				: await readFile(arg, "utf8");
		const input = JSON.parse(raw);
		if (
			(name === "moirai_visual_evidence" ||
				name === "moirai_archive_frames" ||
				name === "moirai_semantic_frames" ||
				(name === "moirai_media_study" &&
					["tile", "tiles", "frames", "recall"].includes(input.kind) &&
					!input.metadataOnly)) &&
			!output
		)
			throw Error("查看证据图需要提供第三个参数，即已授权工作目录");
		const result = await client.callTool(
			{ name, arguments: input },
			undefined,
			{ timeout: 1800000 },
		);
		if (result.isError) throw Error(result.content[0].text);
		const images = result.content.filter((x) => x.type === "image");
		const data = JSON.parse(result.content[0].text);
		if (images.length) {
			const folder = resolve(output);
			await mkdir(folder, { recursive: true, mode: 0o700 });
			const dir = await mkdtemp(
				join(await realpath(folder), "moirai-evidence-"),
			);
			data.imagePaths = [];
			for (const [i, frame] of images.entries()) {
				const suffix =
					frame.mimeType === "image/jpeg"
						? "jpg"
						: frame.mimeType === "image/webp"
							? "webp"
							: "png";
				const p = join(dir, "frame-" + (i + 1) + "." + suffix);
				await writeFile(p, Buffer.from(frame.data, "base64"), {
					flag: "wx",
					mode: 0o600,
				});
				data.imagePaths.push(p);
			}
		}
		console.log(JSON.stringify(data, null, 2));
	}
} catch (error) {
	console.error(JSON.stringify({ error: error.message }));
	process.exitCode = 1;
} finally {
	await client.close();
	await server.close();
}
