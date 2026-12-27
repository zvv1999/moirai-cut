"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
	ArrowRight,
	Images,
	Check,
	Film,
	Loader2,
	Play,
	Scissors,
	ScanSearch,
	Upload,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "./library-api";
import { Evidence } from "./understanding";
import { WorkArchive } from "./work-archive";
import { MaterialStudy } from "./material-study";


import type { FootageSource, LibraryState, Shot } from "./types";
import "./material-workspace.css";

type Segment = {
	startTicks: number;
	endTicks: number;
	change: number | null;
	shotId: string | null;
};
type Index = {
	engine: string;
	sourceId: string;
	revision: string;
	segments: Segment[];
};
type Result = { index: Index; cached: boolean };
type Status = { engine: string; error: string | null; indexed: string[] };
type Release = { id: string; current: boolean; shot: Shot };

const seconds = (ticks: number) => (ticks / 120000).toFixed(2);
const message = (e: unknown) =>
	e instanceof Error ? e.message : "操作失败，请重试";
export function canSplit(source: FootageSource) {
	return (
		!!source.previewReady &&
		!source.directUpload &&
		["review", "failed", "ready", "published"].includes(source.status)
	);
}

export function MaterialPanel({
	data,
	sourceId,
	onSource,
	onRefresh,
	onReview,
}: {
	data: LibraryState;
	sourceId: string;
	onSource: (key: string) => void;
	onRefresh: () => Promise<void>;
	onReview: (id: string) => void;
}) {
	const params = useSearchParams();
    const view = params.get("view");
    const [mode,setMode]=useState<"split"|"evidence"|"study"|"archive">(view==="study"||view==="evidence"||view==="archive"?view:params.get("archive")==="1"?"archive":"split");
    useEffect(()=>{const url=new URL(window.location.href);url.searchParams.set("view",mode);window.history.replaceState(window.history.state,"",url);},[mode]);
	const [info, setInfo] = useState<Status>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState("");
	const [product, setProduct] = useState("");
	const [result, setResult] = useState<Result>();
	const file = useRef<HTMLInputElement>(null);
	const sources = data.sources.filter(canSplit);
	const current =
		sources.find((s) => s.id === sourceId) ??
		(!sourceId ? sources[0] : undefined);
	const key = current?.id;
	const index = result?.index.sourceId === key ? result?.index : undefined;

	useEffect(() => {
		let live = true;
		api<Status>("breakdown/status")
			.then((value) => {
				if (live) setInfo(value);
			})
			.catch((e) => {
				if (live) setError(message(e));
			});
		return () => {
			live = false;
		};
	}, []);
	useEffect(() => {
		if (!key || index || busy) return;
		let live = true;
		api<Result | { index: null }>("sources/" + key + "/breakdown")
			.then((value) => {
				if (live && value.index)
					setResult({ index: value.index, cached: true });
			})
			.catch((e) => {
				if (live) setError(message(e));
			});
		return () => {
			live = false;
		};
	}, [key, index, busy]);

	const run = async (label: string, action: () => Promise<void>) => {
		if (busy) return;
		setError("");
		setBusy(label);
		try {
			await action();
		} catch (e) {
			setError(message(e));
		} finally {
			setBusy("");
		}
	};
	const analyze = async (id: string) => {
		setBusy("正在本机检测切点");
		const value = await api<Result>("sources/" + id + "/breakdown", "POST");
		setResult(value);
		setInfo((old) =>
			old && !old.indexed.includes(id)
				? { ...old, indexed: [...old.indexed, id] }
				: old,
		);
	};
	const disabled = !!busy || !info;
	const upload = (files: FileList | null) => {
		if (disabled || !files?.length) return;
		const inputs = Array.from(files);
		void run("正在导入并生成预览", async () => {
			const failures: string[] = [];
			let reused = 0;
			for (const [i, input] of inputs.entries()) {
				setBusy("导入 " + (i + 1) + " / " + inputs.length);
				try {
					const params = new URLSearchParams({
						filename: input.name,
						product: product.trim(),
						batch: "素材理解",
						breakdown: "true",
					});
					const value = await api<{ sourceId: string; duplicate: boolean }>(
						"imports?" + params,
						"POST",
						input,
					);
					if (value.duplicate) reused++;
					onSource(value.sourceId);
					setResult(undefined);
					await analyze(value.sourceId);
				} catch (e) {
					failures.push(input.name + " · " + message(e));
				}
			}
			await onRefresh();
			if (failures.length) setError(failures.join(" · "));
			if (failures.length < inputs.length) {
				setProduct("");
				toast.success(
					"完成 " +
						(inputs.length - failures.length) +
						" 条，重复文件 " +
						reused +
						" 条",
				);
			}
		});
	};
	return (
		<main
			className="material-workspace"
			onDrop={(e) => {
				e.preventDefault();
				e.stopPropagation();
				if (mode === "split" || mode === "evidence")
					upload(e.dataTransfer.files);
			}}
		>
			<div className="material-bar">
				<div className="material-switch">
					<button
						type="button"
						aria-pressed={mode === "split"}
						disabled={!!busy}
						onClick={() => {
							setMode("split");
							setError("");
						}}
					>
						<Scissors />
						原片拆镜
					</button>
					<button
						type="button"
						aria-pressed={mode === "evidence"}
						disabled={!!busy}
						onClick={() => {
							setMode("evidence");
							setError("");
						}}
					>
						<Images />
						动作理解
					</button>
					<button
						type="button"
						aria-pressed={mode === "study"}
						disabled={!!busy}
						onClick={() => {
							setMode("study");
							setError("");
						}}
					>
						<ScanSearch />
						台词与取帧
					</button>
					<button
						type="button"
						aria-pressed={mode === "archive"}
						disabled={!!busy}
						onClick={() => {
							setMode("archive");
							setError("");
						}}
					>
						<Images />
						原片索引
					</button>
				</div>
				{busy ? (
					<span role="status" className="material-running">
						<Loader2 className="animate-spin" />
						{busy}
					</span>
				) : (
					info && (
						<span className="footage-subtle">
							本机处理 ·{" "}
							{index?.engine === "ffmpeg-scene-v1" ||
							(info.error)
								? "基础拆镜"
								: "智能拆镜"}
						</span>
					)
				)}
			</div>
			{error && (
				<div className="footage-error" role="alert">
					{error || info?.error}
				</div>
			)}
			{mode === "archive" ? (
				<WorkArchive />
			) : (
				<>
					<div className="material-tools">
						<select
							aria-label="选择已有原片"
							value={key ?? ""}
							disabled={!!busy}
							onChange={(e) => {
								onSource(e.target.value);
								setResult(undefined);
								setError("");
							}}
						>
							<option value="" disabled>
								{sources.length ? "选择已有原片" : "暂无可拆镜原片"}
							</option>
							{sources.map((s) => (
								<option key={s.id} value={s.id}>
									{s.name}
                                    {s.linkedOriginal && (s.originalOnline ? " · 原路径引用" : " · 原片离线")}
									{s.product ? " · " + s.product : ""}
									{info?.indexed.includes(s.id) ? " 已拆镜" : ""}
								</option>
							))}
						</select>
						<Button
							variant="outline"
							disabled={disabled || !key || !!index}
							onClick={() =>
								key && void run("正在读取原片", () => analyze(key))
							}
						>
							{index ? <Check /> : <Scissors />}
							{index ? "已拆镜" : "开始拆镜"}
						</Button>
						<div className="material-divider" />
						<Input
							aria-label="新原片商品或 SKU"
							placeholder="新原片商品 / SKU（选填）"
							value={product}
							disabled={disabled}
							onChange={(e) => setProduct(e.target.value)}
						/>
						<input
							ref={file}
							type="file"
							hidden
							multiple
							aria-label="选择原片视频"
							accept=".mp4,.mov,.m4v,.webm,.mkv,.avi"
							onChange={(e) => {
								upload(e.target.files);
								e.target.value = "";
							}}
						/>
						<Button disabled={disabled} onClick={() => file.current?.click()}>
							<Upload />
							导入并拆镜
						</Button>
					</div>
					{current && mode === "study" ? (
						<MaterialStudy key={current.id} sourceId={current.id} />
					) : current && index && mode === "evidence" ? (
						<Evidence
							key={current.id}
							sourceId={current.id}
							revision={index.revision}
							onRefresh={onRefresh}
							onReview={onReview}
						/>
					) : current ? (
						<Segments
							key={current.id}
							source={current}
							index={index}
							cached={!!result?.cached}
							disabled={!!busy}
							onReview={onReview}
							onSave={(indices) =>
								void run("正在添加到分镜", async () => {
									if (!index) return;
									const value = await api<{
										index: Index;
										created: number;
										shotIds: string[];
									}>("sources/" + current.id + "/breakdown/select", "POST", {
										revision: index.revision,
										indices,
									});
									setResult({ index: value.index, cached: !!result?.cached });
									await onRefresh();
									toast.success(
										"新增 " +
											value.created +
											" 条待审核分镜，复用 " +
											(value.shotIds.length - value.created) +
											" 条",
									);
								})
							}
						/>
					) : (
						<div className="material-blank">
							<Film size={36} />
							<h2>
								{sources.length
									? "请选择可用的原片"
									: "拖入一个或多个视频，按画面变化拆镜"}
							</h2>
							<p>
								可从原片列表进入。拆镜后在「动作理解」查看证据，或勾选片段进入审核。
							</p>
							<Button
								variant="outline"
								disabled={disabled}
								onClick={() => file.current?.click()}
							>
								选择视频
							</Button>
							<small>MP4、MOV、M4V、WebM、MKV、AVI · 最长 60 分钟</small>
						</div>
					)}
				</>
			)}
		</main>
	);
}

function Segments({
	source,
	index,
	cached,
	onReview,
	onSave,
	disabled,
}: {
	source: FootageSource;
	index?: Index;
	cached: boolean;
	disabled: boolean;
	onReview: (id: string) => void;
	onSave: (indices: number[]) => void;
}) {
	const video = useRef<HTMLVideoElement>(null);
	const stop = useRef<number | null>(null);
	useEffect(() => {
		const v = video.current;
		if (!v) return;
		let raf = 0;
		// timeupdate alone may arrive several frames into the next shot.
		const tick = () => {
			if (v.paused || stop.current === null) return;
			if (!v.seeking && v.currentTime >= stop.current) {
				const last = stop.current;
				stop.current = null;
				v.pause();
				v.currentTime = last;
				return;
			}
			raf = requestAnimationFrame(tick);
		};
		const start = () => {
			cancelAnimationFrame(raf);
			tick();
		};
		const pause = () => {
			if (v.paused) stop.current = null;
		};
		v.addEventListener("playing", start);
		v.addEventListener("timeupdate", start);
		v.addEventListener("pause", pause);
		return () => {
			cancelAnimationFrame(raf);
			v.removeEventListener("playing", start);
			v.removeEventListener("timeupdate", start);
			v.removeEventListener("pause", pause);
		};
	}, []);
	const [active, setActive] = useState<number | null>(null);
	const [picked, setPicked] = useState<number[]>([]);
	const segments = index?.segments ?? [];
	const pending = segments.flatMap((s, i) => (s.shotId ? [] : [i]));
	const selection = picked.filter((i) => segments[i] && !segments[i].shotId);
	const saved = segments.filter((s) => s.shotId);
	const play = (s: Segment, i: number) => {
		const v = video.current;
		if (!v) return;
		setActive(i);
		stop.current = Math.max(
			s.startTicks / 120000,
			s.endTicks / 120000 - 1 / (source.fps || 30),
		);
		v.currentTime = s.startTicks / 120000;
		void v.play().catch((e) => {
			if (e.name !== "AbortError") toast.error("无法播放这段预览");
		});
	};
	return (
		<div className="material-grid">
			<section className="material-preview">
				<div className="material-bar">
					<strong title={source.name}>{source.name}</strong>
					<small>
						{source.width} × {source.height} · {seconds(source.durationTicks)}{" "}
						秒
					</small>
				</div>
				<video
					controls
					playsInline
					muted
					preload="metadata"
					ref={video}
					src={"/api/footage/media/source/" + source.id + "/preview"}
					poster={"/api/footage/media/source/" + source.id + "/poster"}
				/>
				<div className="material-bar">
					<small>{source.product || "未指定商品"}</small>
					<small>
						{index
							? cached
								? "已复用上次拆镜"
								: "拆镜结果已保存"
							: "原片预览"}
					</small>
				</div>
			</section>
			<section className="material-cuts">
				<div className="material-bar">
					<strong>候选镜头 {index ? "· " + segments.length : ""}</strong>
					{!!pending.length && (
						<button
							type="button"
							disabled={disabled}
							onClick={() =>
								setPicked(selection.length === pending.length ? [] : pending)
							}
						>
							{selection.length === pending.length ? "取消全选" : "全选未添加"}
						</button>
					)}
				</div>
				{index ? (
					<>
						<p>
							{segments.length === 1
								? "没有检测到明显切点，已保留完整原片。"
								: "点击时间段预览。切点按画面变化估算，可在分镜审核时微调。"}
						</p>
						<div className="material-rows">
							{segments.map((s, i) => (
								<div
									key={s.startTicks}
									className="material-row"
									data-active={i === active}
								>
									<input
										type="checkbox"
										aria-label={"选择镜头 " + (i + 1)}
										disabled={disabled || !!s.shotId}
										checked={!!s.shotId || selection.includes(i)}
										onChange={(e) =>
											setPicked(
												e.target.checked
													? [...selection, i]
													: selection.filter((n) => n !== i),
											)
										}
									/>
									<button
										type="button"
										className="material-play"
										onClick={() => play(s, i)}
									>
										<small>{String(i + 1).padStart(2, "0")}</small>
										<Play size={14} />
										<span>
											{seconds(s.startTicks)} – {seconds(s.endTicks)} 秒
										</span>
										<small>{seconds(s.endTicks - s.startTicks)} 秒</small>
									</button>
									{s.shotId && (
										<button
											type="button"
											className="material-link"
											onClick={() => s.shotId && onReview(s.shotId)}
										>
											查看分镜
										</button>
									)}
								</div>
							))}
						</div>
						<div className="material-bar">
							<small>已添加 {saved.length} 条</small>
							{pending.length > 0 ? (
								<Button
									disabled={disabled || !selection.length}
									onClick={() => onSave(selection)}
								>
									添加到分镜{selection.length ? " · " + selection.length : ""}
									<ArrowRight />
								</Button>
							) : (
								<Button
									onClick={() => saved[0]?.shotId && onReview(saved[0].shotId)}
								>
									查看分镜
									<ArrowRight />
								</Button>
							)}
						</div>
					</>
				) : (
					<div className="material-blank">
						<Scissors size={28} />
						<h2>选择「开始拆镜」检测切点</h2>
						<p>原片保持完整。只将勾选的片段添加到分镜列表。</p>
					</div>
				)}
			</section>
		</div>
	);
}
