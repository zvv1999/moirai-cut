import { createHash } from "node:crypto";
import { proxyFootage } from "@/server/footage-proxy";
import { buildProductionDocument } from "@/server/production-document.mjs";
import { GET as read, PUT as write } from "../projects/[[...segments]]/route";
import {
	PUT as upload,
	PATCH as merge,
} from "../media/[projectId]/[[...assetId]]/route";
import type { Production } from "@/footage/production-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function result<T>(r: Response): Promise<T> {
	if (!r.ok) throw Error((await r.text()).slice(0, 500));
	return await r.json();
}
type Released = {
	width: number;
	height: number;
	duration: number;
	name: string;
	mediaUrl: string;
	footage: { outputSha256: string; releaseId: string };
};
const safe = /^[A-Za-z0-9_-]{1,128}$/;
export async function POST(input: Request) {
	const libraryId = input.headers.get("x-footage-library");
	if (
		!libraryId ||
		!safe.test(libraryId) ||
		input.headers.get("x-requested-with") !== "moirai-footage"
	)
		return Response.json({ error: "请指定当前素材库" }, { status: 403 });
	// Use the same origin, host and pinned library checks as the rest of the library facade.
	const call = (parts: string[], body?: unknown) =>
		proxyFootage(
			new Request(input.url, {
				method: body ? "POST" : "GET",
				headers: {
					host: input.headers.get("host") ?? "",
					...(input.headers.has("origin")
						? { origin: input.headers.get("origin")! }
						: {}),
					"x-requested-with": "moirai-footage",
					"x-footage-library": libraryId,
					"content-type": "application/json",
				},
				body: body ? JSON.stringify(body) : undefined,
			}),
			parts,
		);
	try {
		const { taskId, baseRevision } = await input.json();
		if (
			typeof taskId !== "string" ||
			!safe.test(taskId) ||
			!Number.isSafeInteger(baseRevision)
		)
			throw Error("缺少任务和版本");
		const path = ["productions", taskId];
		const data = await result<Production>(await call(path));
		const { run, assets } = data;
		const { projectId } = run;
		if (!safe.test(projectId) || run.revision !== baseRevision)
			throw Error("任务已更新，请刷新后重试");
		const context = { params: Promise.resolve({ segments: [projectId] }) };
		const current = await result<{
			revision: number;
			production?: { taskId: string; inputHash: string };
		} | null>(await read(input, context));
		const change = async (
			event: string,
			revision: number,
			fields: Record<string, unknown> = {},
		) =>
			result<Production["run"]>(
				await call(path, { event, baseRevision: revision, ...fields }),
			);
		if (current) {
			if (
				current.production?.taskId !== run.id ||
				current.production?.inputHash !== run.requestHash
			)
				throw Error("已有人工版本，已停止写入");
			if (run.status === "applying")
				await change("materialized", baseRevision, {
					projectRevision: current.revision,
				});
			return Response.json({
				projectId,
				revision: current.revision,
				reused: true,
			});
		}
		if (run.status !== "ready" && run.status !== "applying")
			throw Error("请先处理缺口、暂停状态或失败步骤");
		const task =
			run.status === "ready" ? await change("checkout", baseRevision) : run;
		let committed = false;
		try {
			const releases = new Set(run.cuts.map((c) => c.releaseId));
			for (const a of assets)
				if (a.content.component?.kind === "layer")
					releases.add(a.content.component.renderedReleaseId);
			const media = new Map();
			for (const layer of assets.flatMap((a) => a.content.layers ?? [])) {
				const sha = layer.mediaSha256;
				if (layer.kind === "caption" || media.has(sha)) continue;
				if (!/^[a-f0-9]{64}$/.test(sha)) throw Error("音轨摘要无效");
				const bytes = await call(["layer-media", sha]);
				if (!bytes.ok) throw Error("无法读取音轨");
				const buffer = await bytes.arrayBuffer();
				const duration = Number(bytes.headers.get("x-moirai-ticks")) / 120000;
				if (
					!duration ||
					createHash("sha256").update(new Uint8Array(buffer)).digest("hex") !==
						sha
				)
					throw Error("音轨校验失败");
				const id = "audio-" + sha;
				const ctx = { params: Promise.resolve({ projectId, assetId: [id] }) };
				const url = new URL(input.url);
				url.searchParams.set("ext", "wav");
				const metadata = {
					id,
					type: "audio",
					duration,
					hasAudio: true,
					name: layer.kind + "-" + sha.slice(0, 8) + ".wav",
					size: buffer.byteLength,
					lastModified: Date.now(),
				};
				await result(
					await upload(
						new Request(url, {
							method: "PUT",
							body: buffer,
							headers: { "content-type": "audio/wav" },
						}),
						ctx,
					),
				);
				await result(
					await merge(
						new Request(url, {
							method: "PATCH",
							body: JSON.stringify({ action: "merge", value: metadata }),
						}),
						ctx,
					),
				);
				media.set(sha, metadata);
			}
			for (const rid of releases) {
				if (!safe.test(rid)) throw Error("无效素材版本");
				const raw = await result<Released>(await call(["releases", rid]));
				const ext = raw.name.split(".").pop()?.toLowerCase();
				if (
					!ext ||
					!["mp4", "mov", "webm", "mkv", "m4v"].includes(ext) ||
					raw.footage.releaseId !== rid
				)
					throw Error("不支持该媒体格式或版本");
				const bytes = await call(["media", "release", rid, "master"]);
				if (!bytes.ok) throw Error("无法读取已发布文件");
				const buffer = await bytes.arrayBuffer();
				if (
					createHash("sha256").update(new Uint8Array(buffer)).digest("hex") !==
					raw.footage.outputSha256
				)
					throw Error("发布文件内容已变化");
				const metadata = {
					...raw,
					id: rid,
					size: buffer.byteLength,
					lastModified: Date.now(),
				};
				const ctx = { params: Promise.resolve({ projectId, assetId: [rid] }) };
				const url = new URL(input.url);
				url.searchParams.set("ext", ext);
				await result(
					await upload(
						new Request(url, {
							method: "PUT",
							body: buffer,
							headers: {
								"content-type":
									ext === "mov"
										? "video/quicktime"
										: ext === "mkv"
											? "video/x-matroska"
											: ext === "webm"
												? "video/webm"
												: "video/mp4",
							},
						}),
						ctx,
					),
				);
				await result(
					await merge(
						new Request(url, {
							method: "PATCH",
							body: JSON.stringify({ action: "merge", value: metadata }),
						}),
						ctx,
					),
				);
				media.set(rid, metadata);
			}
			const document = buildProductionDocument(data, media);
			const saved = await result<{ revision: number }>(
				await write(
					new Request(input.url, {
						method: "PUT",
						headers: { "if-match": "0" },
						body: JSON.stringify(document),
					}),
					context,
				),
			);
			committed = true;
			await change("materialized", task.revision, {
				projectRevision: saved.revision,
			});
			return Response.json({
				projectId,
				revision: saved.revision,
				reused: false,
			});
		} catch (error) {
			if (!committed && !(await result(await read(input, context))))
				await change("failure", task.revision, {
					message: String(error).slice(0, 450),
				});
			throw error;
		}
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "创建工程失败" },
			{ status: 400 },
		);
	}
}
