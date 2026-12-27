import { EditorCore } from "@/core";
import { startExportJob, getExportJob } from "@/agent/export-jobs";
import { exportInterchangeProject } from "@/export/render-project-interchange";
import type { TProject } from "@/project/types";
import { waitForDelivery } from "./delivery-ready";

export type DeliveryRequest = {
	libraryId: string;
	taskId: string;
	projectId: string;
	baseRevision: number;
	projectRevision: number;
};
export type DeliveryResult = {
	projectId: string;
	projectRevision: number;
	mp4: string;
	draft: string;
	exportId: string;
	warnings: string[];
};
const running = new Set<string>();
async function json<T>(r: Response): Promise<T> {
	if (!r.ok) throw Error((await r.text()).slice(0, 470));
	return r.json();
}
export async function deliverProduction(
	input: DeliveryRequest,
	progress = (msg: string) => {
		void msg;
	},
): Promise<DeliveryResult> {
	const { projectId, taskId, libraryId, projectRevision } = input;
	if (running.has(projectId)) throw Error("此工程正在交付");
	running.add(projectId);
	let loadedFont: FontFace | undefined;
	try {
		const editor = EditorCore.getInstance();
		await waitForDelivery(input, () => {
			const { projectId, loadedFileRevision } = editor.agent.getState();
			return {
				projectId,
				loadedFileRevision,
				dirty: editor.save.getIsDirty(),
				error: editor.save.getState().error,
			};
		});
		const check = () => {
			const s = editor.agent.getState();
			if (
				editor.save.getIsDirty() ||
				s.projectId !== projectId ||
				s.loadedFileRevision !== projectRevision
			)
				throw Error("工程正在编辑或版本已变化，请保存后重试");
		};
		check();
		const rev = editor.agent.revision;
		const project = await json<
			TProject & { revision: number; production?: { taskId: string } }
		>(
			await fetch("/api/projects/" + encodeURIComponent(projectId), {
				cache: "no-store",
			}),
		);
		if (
			project.revision !== projectRevision ||
			project.production?.taskId !== taskId
		)
			throw Error("工程和制作任务未绑定到同一个版本");
		const headers = {
			"x-requested-with": "moirai-footage",
			"x-footage-library": libraryId,
			"content-type": "application/json",
		};
		const task = await json<{
			assets?: {
				content: {
					style?: { font: string; fontSha256?: string; fallback?: string };
				};
			}[];
			run: { revision: number; projectId: string; status: string };
		}>(
			await fetch("/api/footage/productions/" + encodeURIComponent(taskId), {
				headers,
				cache: "no-store",
			}),
		);
		if (
			task.run.revision !== input.baseRevision ||
			task.run.projectId !== projectId ||
			!["editable", "delivered"].includes(task.run.status)
		)
			throw Error("制作任务状态已变化");
		const media = editor.media.getAssets();
		const style = task.assets?.find((a) => a.content.style?.fontSha256)?.content
			.style;
		if (style?.fontSha256) {
			try {
				const response = await fetch(
					"/api/footage/fonts/" + encodeURIComponent(style.fontSha256),
					{ headers, cache: "no-store" },
				);
				if (!response.ok) throw Error("无法读取品牌字体");
				loadedFont = await new FontFace(
					style.font,
					await response.arrayBuffer(),
					{ weight: "bold" },
				).load();
			} catch {
				if (!style.fallback) throw Error("字体不可用且未绑定备用字体");
				progress("字体不可用，改用 " + style.fallback);
				loadedFont = await new FontFace(
					style.font,
					"local(" + JSON.stringify(style.fallback) + ")",
					{ weight: "bold" },
				).load();
			}
			document.fonts.add(loadedFont);
		}
		const active = new Set(media.filter((a) => a.file).map((a) => a.id));
		for (const scene of project.scenes) {
			for (const t of [
				scene.tracks.main,
				...scene.tracks.overlay,
				...scene.tracks.audio,
			]) {
				for (const e of t.elements)
					if (
						"mediaId" in e &&
						typeof e.mediaId === "string" &&
						!active.has(e.mediaId)
					)
						throw Error("工程媒体尚未加载或缺失");
			}
		}
		check();
		const job = startExportJob({
			options: { format: "mp4", quality: "high", includeAudio: true },
			name: "Moirai-" + crypto.randomUUID(),
		});
		let status = getExportJob({ jobId: job.jobId });
		while (status?.status === "running") {
			progress("正在导出 MP4 " + Math.round(status.progress * 100) + "%");
			await new Promise((resolve) => setTimeout(resolve, 450));
			status = getExportJob({ jobId: job.jobId });
		}
		if (status?.status !== "completed" || !status.path || !status.stable)
			throw Error(status?.error ?? "导出时工程发生变化");
		check();
		const video = status.path.split(/[\\/]/).pop();
		const output = await exportInterchangeProject({
			project,
			mediaAssets: media,
			target: "jianying",
			signal: new AbortController().signal,
			update: (s) => progress(s.step ?? "正在打包剪映草稿"),
		});
		check();
		if (rev !== editor.agent.revision)
			throw Error("导出期间发生编辑，未登记为同版交付");
		return await json<DeliveryResult>(
			await fetch("/api/production/delivery", {
				method: "POST",
				headers,
				body: JSON.stringify({ ...input, video, exportId: output.id }),
			}),
		);
	} finally {
		if (loadedFont) document.fonts.delete(loadedFont);
		running.delete(projectId);
	}
}
