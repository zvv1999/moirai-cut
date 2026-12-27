import { createReadStream } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { homedir } from "node:os";
import { proxyFootage } from "@/server/footage-proxy";
import { projectExportArchive } from "@/server/project-interchange";

export const runtime = "nodejs";
const safe = /^[a-zA-Z0-9_-]{1,128}$/;
async function digest(file: string) {
	const hash = createHash("sha256");
	let n = 0;
	for await (const chunk of createReadStream(file)) {
		hash.update(chunk);
		n += chunk.length;
	}
	if (!n) throw Error("交付文件为空");
	return hash.digest("hex");
}
export async function POST(req: Request) {
	try {
		const {
			projectId,
			taskId,
			projectRevision,
			baseRevision,
			video,
			exportId,
		} = await req.json();
		const libraryId = req.headers.get("x-footage-library");
		if (
			![projectId, taskId, libraryId, exportId].every(
				(v) => typeof v === "string" && safe.test(v),
			) ||
			typeof video !== "string" ||
			!/^Moirai-[a-zA-Z0-9_-]+\.mp4$/.test(video) ||
			req.headers.get("x-requested-with") !== "moirai-footage"
		)
			throw Error("交付参数无效");
		const call = (body?: unknown) =>
			proxyFootage(
				new Request(req.url, {
					method: body ? "POST" : "GET",
					headers: {
						host: req.headers.get("host") ?? "",
						"x-footage-library": libraryId!,
						"x-requested-with": "moirai-footage",
						"content-type": "application/json",
						...(req.headers.has("origin")
							? { origin: req.headers.get("origin")! }
							: {}),
					},
					body: body ? JSON.stringify(body) : undefined,
				}),
				["productions", taskId],
			);
		const response = await call();
		if (!response.ok) return response;
		const { run } = await response.json();
		if (run.projectId !== projectId || run.revision !== baseRevision)
			throw Error("任务与工程不一致");
		const root = path.resolve(
			process.env.OPENCUT_PROJECTS_DIR ??
				path.join(homedir(), "OpenCutProjects"),
			projectId,
		);
		const archive = await projectExportArchive(projectId, exportId);
		const folder = path.join(root, "exports", "nle-" + exportId);
		async function file(p: string) {
			const r = await realpath(p);
			if (!r.startsWith((await realpath(root)) + path.sep))
				throw Error("工程路径越界");
			return r;
		}
		const result = JSON.parse(
			await readFile(await file(path.join(folder, ".result.json")), "utf8"),
		);
		if (result.target !== "jianying" || result.id !== exportId)
			throw Error("未找到此版本的剪映工程");
		const snapshot = await file(path.join(folder, "source-project.json"));
		const mp4 = await file(path.join(root, "exports", video));
		const draft = await file(archive.filePath);
		const [snapshotSha256, videoSha256, packageSha256] = await Promise.all([
			digest(snapshot),
			digest(mp4),
			digest(draft),
		]);
		const d = await readFile(
			await file(path.join(root, "project.json")),
			"utf8",
		);
		const current = JSON.parse(d);
		if (
			current.production?.taskId !== taskId ||
			current.revision !== projectRevision ||
			createHash("sha256")
				.update(JSON.stringify(current, null, 2))
				.digest("hex") !== snapshotSha256
		)
			throw Error("剪映快照与当前工程不一致");
		const receipt = await call({
			baseRevision,
			event: "delivered",
			output: {
				projectRevision,
				snapshotSha256,
				videoSha256,
				packageSha256,
				exportRef: exportId,
				issues: result.warnings,
				videoName: video,
			},
		});
		if (!receipt.ok) return receipt;
		return Response.json({
			projectId,
			projectRevision,
			mp4,
			draft,
			exportId,
			warnings: result.warnings,
		});
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "交付核验失败" },
			{ status: 400 },
		);
	}
}
