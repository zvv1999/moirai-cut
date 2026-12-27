"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { FONT_SIZE_SCALE_REFERENCE } from "@/text/typography";
import { useEditor } from "@/editor/use-editor";
import { useElementSelection } from "@/timeline/hooks/element/use-element-selection";
import { api } from "@/footage/library-api";
import { acceptLibrary, libraryHeaders } from "@/footage/library-session";
import {
	buildElementFromMedia,
	buildTextElement,
} from "@/timeline/element-utils";
import { mediaTimeFromSeconds } from "@/wasm";

const kinds = {
	title: "标题",
	caption: "分句字幕",
	comment: "评论卡",
	ranking: "排行榜",
	deck: "叠卡",
	reveal: "逐项揭示",
};
type Kind = keyof typeof kinds;
type Design = {
	kind: Kind;
	lines: string[];
	foreground: string;
	background: string;
	size: number;
	width: number;
	height: number;
	fps: number;
	frames: number;
	author?: string;
	starts?: number[];
	pictures?: string[];
};
type Version = { revision: string; kind: Kind; title: string; created: number };
type Clip = {
	revision: string;
	design: Design;
	sha256: string;
	reused: boolean;
	url: string;
	file: File;
};
async function call(body: unknown) {
	const response = await fetch("/api/production/components", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-requested-with": "moirai-timeline",
			...libraryHeaders(),
		},
		body: JSON.stringify(body),
	});
	if (!response.ok)
		throw Error(
			(await response.json().catch(() => null))?.error ??
				"请用本机桌面版打开组件库",
		);
	return response;
}
function loadPicture(file: File): Promise<string> {
	if (file.size > 1900000) throw Error("每张图片限 1.9 MB");
	return new Promise((accept, reject) => {
		const reader = new FileReader();
		reader.onload = () => accept(String(reader.result).split(",")[1] ?? "");
		reader.onerror = () => reject(Error("无法读取图片"));
		reader.readAsDataURL(file);
	});
}
const editable = "w-full rounded border bg-background px-2 py-1 text-sm";
export function TimelineComponents() {
	const editor = useEditor();
	const { selectedElements } = useElementSelection();
	const [open, setOpen] = useState(false),
		[busy, setBusy] = useState(false),
		[error, setError] = useState("");
	const [versions, setVersions] = useState<Version[]>([]);
	const [preview, setPreview] = useState<Clip>(),
		[prior, setPrior] = useState<Clip>();
	const [design, setDesign] = useState<Design>({
		kind: "title",
		lines: [""],
		width: 720,
		height: 1280,
		frames: 90,
		fps: 30,
		foreground: "#ffe9ad",
		background: "#192436",
		size: 48,
	});
	const [frameText, setFrameText] = useState("");
	const revisionTarget = useRef("");
	const projectId = useRef("");
	const current = () =>
		selectedElements.length === 1
			? editor.timeline.getElementsWithTracks({ elements: selectedElements })[0]
			: undefined;
	const picked = current()?.element;
	const selectedId = picked?.type === "video" ? picked.mediaId : "";
	const selectedAsset = editor.media
		.getAssets()
		.find((a) => a.id === selectedId);
	const update = (p: Partial<Design>) => {
		if (preview) setPrior(preview);
		setDesign((d) => ({ ...d, ...p }));
		setPreview(undefined);
	};
	const urls = useRef(new Set<string>());
	useEffect(() => {
		const owned = urls.current;
		return () => {
			for (const u of owned) URL.revokeObjectURL(u);
		};
	}, []);
	async function during(fn: () => Promise<void>) {
		setBusy(true);
		setError("");
		try {
			await fn();
		} catch (e) {
			setError(e instanceof Error ? e.message : "组件操作失败");
		} finally {
			setBusy(false);
		}
	}
	async function load(revision?: string, imported?: Design) {
		const starts = frameText.trim()
			? frameText
					.trim()
					.split(/[,，\s]+/)
					.map(Number)
			: undefined;
		const form = {
			...design,
			lines: design.lines.map((s) => s.trim()),
			starts,
		};
		if (
			!imported &&
			!revision &&
			(form.lines.some((s) => !s) ||
				form.lines.length > 8 ||
				starts?.some((n) => !Number.isInteger(n)))
		)
			throw Error("请填写 1 至 8 行内容，起始帧用整数");
		const data = (await (
			await call(
				revision
					? { action: "reuse", revision }
					: { action: "render", design: imported ?? form },
			)
		).json()) as Clip;
		const bytes = await (
			await call({ action: "movie", revision: data.revision })
		).arrayBuffer();
		const hash = Array.from(
			new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
			(n) => n.toString(16).padStart(2, "0"),
		).join("");
		if (hash !== data.sha256) throw Error("组件摘要不符，已停止写入");
		const file = new File(
			[bytes],
			kinds[data.design.kind] + "-" + data.revision.slice(0, 10) + ".mp4",
			{ type: "video/mp4" },
		);
		const url = URL.createObjectURL(file);
		urls.current.add(url);
		setPrior(preview ?? prior);
		setPreview({ ...data, file, url });
		setDesign(data.design);
		setFrameText(data.design.starts?.join(", ") ?? "");
		if (!revision)
			setVersions((await (await call({ action: "history" })).json()).items);
	}
	function show() {
		const project = editor.project.getActiveOrNull();
		if (!project) return;
		const { canvasSize, fps } = project.settings;
		const rate = Math.round(fps.numerator / fps.denominator);
		projectId.current = project.metadata.id;
		revisionTarget.current = selectedAsset?.componentRevision ?? "";
		setDesign({
			...design,
			...canvasSize,
			fps: rate,
			frames: rate * 3,
			starts: undefined,
		});
		setFrameText("");
		setPreview(undefined);
		setPrior(undefined);
		setOpen(true);
		void during(async () => {
			const { libraryId } = await api<{ libraryId: string }>("state");
			if (!libraryId || !acceptLibrary(libraryId))
				throw Error("请先选择素材库");
			const data = await (await call({ action: "history" })).json();
			setVersions(data.items);
			if (revisionTarget.current) {
				if (
					data.items.some(
						(item: Version) => item.revision === revisionTarget.current,
					)
				)
					await load(revisionTarget.current);
				else if (selectedAsset?.componentDesign)
					await load(undefined, JSON.parse(selectedAsset.componentDesign));
				else {
					await call({ action: "adopt", revision: revisionTarget.current });
					await load(revisionTarget.current);
				}
			}
		});
	}
	async function exportComponent() {
		if (!preview) return;
		const value = await api("studio-components", "POST", {
			action: "read",
			revision: preview.revision,
		});
		const target = document.createElement("a");
		target.href = URL.createObjectURL(
			new Blob([JSON.stringify({ format: "moirai.motion.v1", value })], {
				type: "application/json",
			}),
		);
		target.download =
			"Moirai-" + preview.revision.slice(0, 12) + ".motion.json";
		target.click();
		setTimeout(() => URL.revokeObjectURL(target.href), 30000);
	}
	async function importComponent(file: File) {
		if (file.size > 48000000) throw Error("组件文件过大");
		const pkg = JSON.parse(await file.text());
		if (pkg.format !== "moirai.motion.v1")
			throw Error("请选择 Moirai 动效组件");
		const { record, design, movie } = pkg.value;
		const { stamp, ...metadata } = record;
		if (typeof stamp !== "string") throw Error("组件缺少校验信息");
		await api("studio-components", "POST", {
			action: "import",
			record: metadata,
			design,
			movie,
			stamp,
		});
		await load(record.revision);
		setVersions((await (await call({ action: "history" })).json()).items);
	}
	function nativeText() {
		if (
			!preview ||
			editor.project.getActiveOrNull()?.metadata.id !== projectId.current
		)
			throw Error("工程已切换");
		const d = preview.design;
		const start = editor.playback.getCurrentTime();
		const ticks = (frame: number) => Math.round((frame * 120000) / d.fps);
		const starts =
			d.starts ??
			d.lines.map((_, i) => Math.floor((i * d.frames) / d.lines.length));
		d.lines.forEach((content, i) => {
			const element = buildTextElement({
				raw: {
					name: content,
					duration: mediaTimeFromSeconds({
						seconds:
							(ticks(starts[i + 1] ?? d.frames) - ticks(starts[i])) / 120000,
					}),
					params: {
						content,
						color: d.foreground,
						fontSize: Math.max(
							1,
							(Math.min(
								d.size,
								(d.width * 0.9) / Math.max(1, Array.from(content).length),
							) *
								FONT_SIZE_SCALE_REFERENCE) /
								d.height,
						),
						fontWeight: "bold",
						"transform.positionY":
							d.kind === "caption"
								? (editor.project.getActiveOrNull()?.settings.canvasSize
										.height ?? d.height) * 0.29
								: 0,
					},
				},
				startTime: mediaTimeFromSeconds({
					seconds: (start + ticks(starts[i])) / 120000,
				}),
			});
			editor.timeline.insertElement({ element, placement: { mode: "auto" } });
		});
		close();
	}
	function close() {
		if (busy) return;
		setOpen(false);
		setPreview(undefined);
		setPrior(undefined);
		for (const u of urls.current) URL.revokeObjectURL(u);
		urls.current.clear();
	}
	async function insert(replace: boolean) {
		if (!preview) return;
		const project = projectId.current;
		const { width, height, frames, fps } = preview.design;
		const duration = frames / fps;
		const startTime = editor.playback.getCurrentTime();
		const target = current();
		const validate = () => {
			if (editor.project.getActiveOrNull()?.metadata.id !== project)
				throw Error("工程已切换");
			if (
				replace &&
				(!target ||
					target.track.locked ||
					!selectedAsset?.componentRevision ||
					selectedAsset.componentRevision !== revisionTarget.current ||
					selectedAsset.duration !== duration ||
					target.element.type !== "video" ||
					target.element.mediaId !== selectedAsset.id)
			)
				throw Error("替换需要选中原组件，解除轨道锁定并保持时长");
		};
		validate();
		let asset = editor.media
			.getAssets()
			.find((a) => a.componentRevision === preview.revision);
		if (!asset) {
			const url = URL.createObjectURL(preview.file);
			asset =
				(await editor.media.addMediaAsset({
					projectId: project,
					asset: {
						file: preview.file,
						name: preview.file.name,
						url,
						width,
						height,
						fps,
						duration,
						componentRevision: preview.revision,
						componentDesign: JSON.stringify(preview.design),
						type: "video",
						hasAudio: false,
					},
				})) ?? undefined;
			if (!asset) {
				URL.revokeObjectURL(url);
				throw Error("工程素材保存失败");
			}
		}
		validate();
		if (replace && target) {
			const latest = editor.timeline.getElementsWithTracks({
				elements: selectedElements,
			})[0];
			if (
				!latest ||
				latest.track.locked ||
				latest.element.type !== "video" ||
				latest.element.mediaId !== selectedId
			)
				throw Error("原片段已更改");
			editor.timeline.updateElements({
				updates: [
					{
						trackId: target.track.id,
						elementId: target.element.id,
						patch: { mediaId: asset.id, name: asset.name },
					},
				],
			});
		} else {
			const element = buildElementFromMedia({
				mediaId: asset.id,
				mediaType: "video",
				name: asset.name,
				startTime,
				duration: mediaTimeFromSeconds({ seconds: duration }),
			});
			editor.timeline.insertElement({ element, placement: { mode: "auto" } });
		}
		close();
	}
	return (
		<>
			<Button variant="ghost" size="sm" onClick={show}>
				动效组件
			</Button>
			<Dialog
				open={open}
				onOpenChange={(value) => {
					if (!value) close();
				}}
			>
				<DialogContent className="max-h-[88vh] overflow-auto p-5 sm:max-w-3xl">
					<DialogHeader>
						<DialogTitle>动效组件</DialogTitle>
					</DialogHeader>
					<div className="grid gap-4 sm:grid-cols-2">
						<fieldset
							disabled={busy}
							className="grid content-start gap-3 text-sm"
						>
							<label>
								类型
								<select
									className={editable}
									value={design.kind}
									onChange={(e) => {
										update({
											kind: e.target.value as Kind,
											lines: ["title", "comment"].includes(e.target.value)
												? [design.lines[0] ?? ""]
												: design.lines,
											pictures: undefined,
											starts: undefined,
											author: undefined,
										});
										setFrameText("");
									}}
								>
									{Object.entries(kinds).map(([k, v]) => (
										<option key={k} value={k}>
											{v}
										</option>
									))}
								</select>
							</label>
							{design.kind === "comment" && (
								<label>
									作者
									<input
										className={editable}
										value={design.author ?? ""}
										onChange={(e) =>
											update({ author: e.target.value || undefined })
										}
									/>
								</label>
							)}
							<label>
								{["title", "comment"].includes(design.kind)
									? "单行文字"
									: "每行一项"}
								<textarea
									className={editable}
									rows={4}
									value={design.lines.join("\n")}
									onChange={(e) =>
										update({ lines: e.target.value.split("\n") })
									}
								/>
							</label>
							{["deck", "reveal"].includes(design.kind) && (
								<label>
									可选图片，按行排序
									<input
										type="file"
										accept="image/png,image/jpeg,image/webp"
										multiple
										className={editable}
										onChange={(e) => {
											const list = Array.from(e.target.files ?? []);
											void during(async () => {
												if (
													list.length !== design.lines.length ||
													list.length > 8
												)
													throw Error("图片数需与行数一致");
												update({
													pictures: await Promise.all(list.map(loadPicture)),
												});
											});
										}}
									/>
									{design.pictures && (
										<Button
											variant="ghost"
											onClick={() => update({ pictures: undefined })}
										>
											改用文字卡
										</Button>
									)}
								</label>
							)}
							<div className="flex gap-3">
								{(["frames", "size"] as const).map((k) => (
									<label key={k}>
										{k === "frames" ? "总帧数" : "字号"}
										<input
											className={editable}
											type="number"
											value={design[k]}
											onChange={(e) => update({ [k]: Number(e.target.value) })}
										/>
									</label>
								))}
							</div>
							{!["title", "comment"].includes(design.kind) && (
								<label>
									每行起始帧
									<input
										className={editable}
										placeholder="留空则等分时长"
										value={frameText}
										onChange={(e) => {
											setFrameText(e.target.value);
											update({});
										}}
									/>
								</label>
							)}
							{design.kind === "caption" && (
								<p className="text-muted-foreground">
									每行对应一个字幕段。按帧设置切点，不推断逐字口型。
								</p>
							)}
							<div className="flex gap-3">
								{(["foreground", "background"] as const).map((k) => (
									<label key={k}>
										{k === "foreground" ? "前景" : "背景"}
										<input
											type="color"
											value={design[k]}
											onChange={(e) => update({ [k]: e.target.value })}
										/>
									</label>
								))}
							</div>
							<Button onClick={() => void during(() => load())}>
								{busy ? "处理中…" : "生成预览"}
							</Button>
						</fieldset>
						<div className="grid min-w-0 content-start gap-3 text-sm">
							<label>
								历史版本
								<select
									className={editable}
									disabled={busy}
									value={preview?.revision ?? ""}
									onChange={(e) => {
										if (e.target.value) void during(() => load(e.target.value));
									}}
								>
									<option value="">选择已有组件</option>
									{versions.map((v) => (
										<option key={v.revision} value={v.revision}>
											{kinds[v.kind]} · {v.title} · {v.revision.slice(0, 6)}
										</option>
									))}
								</select>
							</label>
							{preview ? (
								<>
									<video
										className="max-h-64 w-full bg-black"
										src={preview.url}
										controls
										muted
										loop
										playsInline
									/>
									<p>
										{preview.reused ? "已复用" : "已保存"} ·{" "}
										{preview.design.width} × {preview.design.height} ·{" "}
										{preview.design.fps} fps
									</p>
								</>
							) : (
								<p>
									预览后可插入播放头位置。重新选中组件即可微调或恢复旧版本。
								</p>
							)}
							{prior && prior.revision !== preview?.revision && (
								<details>
									<summary>对照上个版本</summary>
									<video
										src={prior.url}
										controls
										muted
										playsInline
										className="max-h-40 w-full"
									/>
								</details>
							)}
							<Button
								disabled={!preview || busy}
								onClick={() => void during(() => insert(false))}
							>
								插入时间线
							</Button>
							{preview &&
								["title", "caption"].includes(preview.design.kind) && (
									<Button
										variant="outline"
										disabled={busy}
										onClick={() => void during(async () => nativeText())}
									>
										插入可编辑文字
									</Button>
								)}
							<div className="flex flex-wrap gap-2">
								<Button
									size="sm"
									variant="outline"
									disabled={busy || !preview}
									onClick={() => void during(exportComponent)}
								>
									导出组件包
								</Button>
								<label className="cursor-pointer rounded border px-2 py-1 text-sm">
									导入组件包
									<input
										type="file"
										hidden
										disabled={busy}
										accept=".json"
										onChange={(e) => {
											const file = e.target.files?.[0];
											e.target.value = "";
											if (file) void during(() => importComponent(file));
										}}
									/>
								</label>
							</div>
							{selectedAsset?.componentRevision && (
								<Button
									variant="outline"
									disabled={!preview || busy}
									onClick={() => void during(() => insert(true))}
								>
									替换当前组件并保留剪裁
								</Button>
							)}
						</div>
					</div>
					{error && (
						<p role="alert" className="text-destructive text-sm">
							{error}
						</p>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}
