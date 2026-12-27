// Write through the existing revision-checked project and media APIs. Chromium
// uses the WebM preview. Project interchange copies the untouched alpha master.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { localOrigin } from "./footage-tools.mjs";
import { readProject, writeProject } from "./project-file.mjs";
import { refreshDerivedMetadata } from "./document.mjs";
import { importMedia } from "./media-import.mjs";

function requireValue(ok, message) {
	if (!ok) throw Error(message);
}
async function mutate(url, body, method = "PATCH") {
	const upload = method === "PUT";
	const response = await fetch(url, {
		method,
		redirect: "error",
		headers: {
			"content-type": upload ? "video/quicktime" : "application/json",
		},
		body: upload ? body : JSON.stringify(body),
	});
	requireValue(response.ok, "透明动效归档失败 " + response.status);
}
export async function attachVisual({
	record,
	root,
	binding,
	ffmpeg,
	fileDigest,
	regular,
}) {
	const base = localOrigin();
	const { projectId, baseRevision, sceneId, name, startTicks } = binding;
	requireValue(
		projectId && sceneId && baseRevision > 0,
		"请给出工程、场景和当前工程版本",
	);
	const doc = await readProject({ base, projectId });
	requireValue(doc.revision === baseRevision, "工程版本已变，请重新预览");
	const scene = doc.scenes.find((s) => s.id === sceneId);
	requireValue(
		scene && doc.scenes.filter((s) => s.id === sceneId).length === 1,
		"场景缺失或重名",
	);
	const { width, height, fps, frames, kind } = record.recipe;
	const settings = doc.settings;
	requireValue(
		width === settings.canvasSize.width &&
			height === settings.canvasSize.height &&
			fps * settings.fps.denominator === settings.fps.numerator,
		"工程画幅或帧率与配方不同，请按工程规格渲染",
	);
	const duration = Math.round((frames * 120000) / fps);
	requireValue(startTicks + duration <= 8 * 3600 * 120000, "超出工程时长");
	const full = binding.kind === "visualTrack";
	const main = scene.tracks.main;
	if (full) {
		requireValue(kind === "visual", "画面轨需要 visual 配方");
		requireValue(
			!main.locked &&
				!main.elements.some(
					(e) =>
						e.startTime < startTicks + duration &&
						e.startTime + e.duration > startTicks,
				),
			"本段主轨锁定或已有画面",
		);
	}
	const evidence = record.receipt?.evidence;
	requireValue(
		evidence && /^moirai-material-[a-z0-9_-]+$/i.test(evidence.folder),
		"找不到渲染回执",
	);
	const folder = await regular(join(root, evidence.folder), true);
	requireValue(dirname(folder) === root, "输出路径越界");
	async function checked(name, hash) {
		const file = await regular(join(folder, name));
		requireValue(
			dirname(file) === folder && hash && (await fileDigest(file)) === hash,
			"渲染素材与原回执不一致 " + name,
		);
		requireValue(
			(await stat(file)).size <= 512 * 1024 * 1024,
			"单轨超过 512 MB，请分段处理",
		);
		return file;
	}
	const alpha = evidence.alphaSha256
		? await checked(
				kind === "visual" ? "captions.mov" : "alpha.mov",
				evidence.alphaSha256,
			)
		: null;
	requireValue(alpha || full, "此版本没有透明动效");
	const picture = full
		? await checked(
				alpha ? "picture.mp4" : "result.mp4",
				alpha ? evidence.pictureSha256 : record.receipt.sha256,
			)
		: null;
	const temp = await mkdtemp(join(root, ".moirai-overlay-"));
	const ids = [];
	let writing = false;
	try {
		async function insert(filePath, title, isAlpha) {
			const imported = await importMedia({
				projectId,
				filePath,
				name: title,
				base,
			});
			const mediaId = imported.assetId;
			ids.push(mediaId);
			requireValue(
				imported.type === "video" &&
					imported.width === width &&
					imported.height === height,
				"媒体尺寸发生变化",
			);
			if (isAlpha) {
				const url = base + "/api/media/" + projectId + "/" + mediaId;
				const original = {
					role: "moirai-alpha",
					ext: "mov",
					width,
					height,
					sha256: evidence.alphaSha256,
					previewSha256: await fileDigest(filePath),
					recipeId: record.id,
					revision: record.revision,
				};
				await mutate(url + "-original?ext=mov", await readFile(alpha), "PUT");
				await mutate(url, { action: "merge", value: { original } });
				await mutate(url + "-original", { action: "remove" });
			}
			return {
				id: randomUUID(),
				type: "video",
				name: title,
				mediaId,
				startTime: startTicks,
				duration,
				sourceDuration: duration,
				trimStart: 0,
				trimEnd: 0,
				params: { muted: isAlpha },
				hidden: false,
				isSourceAudioEnabled: !isAlpha && !!imported.hasAudio,
			};
		}
		if (alpha) {
			const preview = join(temp, "overlay.webm");
			await ffmpeg([
				"-protocol_whitelist",
				"file,pipe",
				"-i",
				alpha,
				"-an",
				"-c:v",
				"libvpx-vp9",
				"-lossless",
				"1",
				"-pix_fmt",
				"yuva420p",
				"-auto-alt-ref",
				"0",
				"-speed",
				"6",
				preview,
			]);
			const title = name + " · 透明动效";
			scene.tracks.overlay.unshift({
				id: randomUUID(),
				name: title,
				type: "video",
				hidden: false,
				muted: true,
				elements: [await insert(preview, title, true)],
			});
		}
		if (picture) {
			main.elements.push(await insert(picture, name, false));
			main.elements.sort((a, b) => a.startTime - b.startTime);
		}
		const document = refreshDerivedMetadata({
			document: doc,
			now: new Date().toISOString(),
		});
		writing = true;
		const receipt = await writeProject({
			base,
			projectId,
			document,
			baseRevision,
		});
		return {
			projectId,
			sceneId,
			revision: receipt.revision,
			mediaIds: ids,
			editability: record.plan.export,
			pictureTrack: !!picture,
			alphaTrack: !!alpha,
			recipeId: record.id,
			recipeRevision: record.revision,
		};
	} catch (error) {
		// Never remove media after an ambiguous write (e.g. lost HTTP response).
		if (!writing)
			await Promise.allSettled(
				ids.map((id) =>
					fetch(base + "/api/media/" + projectId + "/" + id, {
						method: "DELETE",
						redirect: "error",
					}),
				),
			);
		throw error;
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}
