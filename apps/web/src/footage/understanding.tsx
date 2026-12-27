"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import {
	ArrowRight,
	Check,
	Copy,
	Images,
	RefreshCw,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

import { api } from "./library-api";
import { libraryHeaders } from "./library-session";

import "./understanding.css";

type Review = { onReview: (id: string) => void };
type Sheet = { id: number; times: number[]; engine: string };
type View = {
	revision: string;
	windows: {
		id: number;
		segment: number;
		startTicks: number;
		endTicks: number;
	}[];
	pending: number[];
	priorObservations: {
		label: string;
		framing: string;
		fromTicks: number;
		toTicks: number;
		receiptId: string;
	}[];
	segments: { startTicks: number; endTicks: number }[];
	sheets: Sheet[];
	dictionaryChanged: number[];
	observations: Record<
		string,
		{
			input: {
				unusableReason: string;
				actions: { name: string; evidence: string; editingNotes: string }[];
			};
			links: {
				shotId: string;
				startTicks: number;
				endTicks: number;
				suggestion: boolean;
			}[];
		}
	>;
};

const sec = (t: number) => (t / 120000).toFixed(2);
const issue = (e: unknown) => (e instanceof Error ? e.message : "无法读取素材");

export function workTask(sourceId?: string) {
	const libraryId = libraryHeaders()["x-footage-library"];
	if (!libraryId || !/^[\w-]{1,128}$/.test(libraryId)) {
		throw new Error("请先在素材库选择当前库");
	}
	const sourceTask = sourceId
		? "仅处理原片 " +
			sourceId +
			"。先用 moirai_inspect_source 读取拆镜与待处理编号，查看证据图和商品参考图，按原片绝对秒数用 moirai_save_observations 将新动作存为待审分镜。跳过已处理动作，后续队列必须带同一个 sourceId。"
		: "只处理当前库已建分镜中缺少语义的部分。";
	return [
		"请用 Moirai 素材库工具，固定 libraryId 为 " +
			libraryId +
			"。" +
			sourceTask,
		"用 moirai_semantic_queue 从 offset 0 取待理解项，保留 dictionaryId、shotId、key 和 baseRevision。每批最多 20 条。",
		"在当前 Agent 会话并行分给子任务。每次用 moirai_semantic_frames 取 1 至 3 行，逐行通看四帧，再核实动作变化、画面文字和证据帧。图片过大就单行重试，子任务看不到图时由当前 Agent 主任务看图。不得使用系统 Vision、外部接口、旧描述或文件名代猜。",
		"按 moirai_semantic_save 的字段记录事实、意图、检索同义词、前后衔接、替换条件和不可推断项。标签只用当前词典。商品线索只作候选。主任务核对每行编号与原 key，汇总整体分析和组接建议，提交后用 moirai_semantic_report 回读。",
		"跳过已完成镜头，从头继续取下一批，直到 pending 为零。缺图或无进展时保留缺口并说明原因。不要修改历史审核、发布、精选、保留原声或生成视频。汇报看图数量、复用数量、候选和待核项。",
	].join("\n");
}

export function Evidence({
	sourceId,
	revision,
	onReview,
	onRefresh,
}: Review & {
	sourceId: string;
	revision: string;
	onRefresh: () => Promise<void>;
}) {
	const [view, setView] = useState<View>();
	const [load, setLoad] = useState(0);
	const [busy, setBusy] = useState("");
	const [error, setError] = useState("");
	const [active, setActive] = useState(0);
	const [copied, setCopied] = useState(false);
	const base = "sources/" + sourceId + "/";
	useEffect(() => {
		let live = true;
		const update = () =>
			api<View>(base + "understanding")
				.then((data) => {
					if (!live) return;
					if (data.revision !== revision) {
						setError("原片版本已变，请重新选择原片");
						return;
					}
					setView(data);
				})
				.catch((e: unknown) => {
					if (live) setError(issue(e));
				});
		void update();
		const onFocus = () => void update();
		window.addEventListener("focus", onFocus);
		return () => {
			live = false;
			window.removeEventListener("focus", onFocus);
		};
	}, [base, revision, load]);
	const prepare = async (ids: number[]) => {
		setError("");
		try {
			for (let i = 0; i < ids.length; i += 12) {
				setBusy("取帧 " + (i + 1) + " / " + ids.length);
				await api(base + "evidence", "POST", {
					revision,
					ids: ids.slice(i, i + 12),
				});
				setLoad((v) => v + 1);
			}
		} catch (e) {
			setError(issue(e));
		} finally {
			setBusy("");
		}
	};
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(workTask(sourceId));
			setCopied(true);
			toast.success("已复制，粘贴到已连接 Moirai 的 Agent 对话即可");
		} catch {
			setError("无法复制任务，请检查剪贴板权限");
		}
	};
	if (!view)
		return (
			<div role="status" className="material-blank">
				{error || "正在读取镜头记录"}
			</div>
		);
	const windows = view.windows.filter((w) => w.segment === active);
	const result = view.observations[active];
	const byId = new Map(view.sheets.map((s) => [s.id, s]));
	const remaining = view.windows.filter(
		(w) => !byId.has(w.id) && view.pending.includes(w.segment),
	);
	return (
		<section className="mi-evidence">
			<div className="material-bar">
				<div>
					<strong>
						已理解 {view.segments.length - view.pending.length} /{" "}
						{view.segments.length} 镜
					</strong>
					<p>
						已取帧 {view.sheets.length} / {view.windows.length} 组 · 由 Agent
						看图识别，结果保留在当前素材库
					</p>
				</div>
				<div className="material-bar">
					<Button
						variant="outline"
						disabled={!!busy}
						onClick={() => {
							setError("");
							setLoad((v) => v + 1);
							void onRefresh();
						}}
					>
						<RefreshCw />
						刷新
					</Button>
					{remaining.length > 0 && (
						<Button
							variant="outline"
							disabled={!!busy}
							onClick={() => void prepare(remaining.map((w) => w.id))}
						>
							<Images />
							{busy || "准备所有画面"}
						</Button>
					)}
					{!!view.pending.length && (
						<Button onClick={() => void copy()}>
							{copied ? <Check /> : <Copy />}复制 Agent 任务
						</Button>
					)}
				</div>
			</div>
			{error && (
				<div className="footage-error" role="alert">
					{error}
				</div>
			)}
			<div className="mi-browser">
				<aside className="mi-groups" aria-label="镜头与动作">
					{view.segments.map((_, i) => {
						const record = view.observations[i];
						return (
							<button
								key={i}
								type="button"
								aria-pressed={i === active}
								onClick={() => setActive(i)}
							>
								镜头 {String(i + 1).padStart(2, "0")}
								<small>
									{record
										? record.links.length
											? record.links.length + " 个动作"
											: "无可用画面"
										: "待理解"}
								</small>
							</button>
						);
					})}
				</aside>
				<div className="mi-results">
					<div className="material-bar">
						<strong>镜头 {active + 1} · 原片画面</strong>
						<Button
							variant="outline"
							disabled={!!busy}
							onClick={() => void prepare(windows.map((w) => w.id))}
						>
							<Images />
							{busy ||
								(windows.every((w) => byId.has(w.id))
									? "校验证据图"
									: "查看本镜画面")}
						</Button>
					</div>
					{view.priorObservations
						?.filter(
							(r) =>
								r.toTicks > view.segments[active].startTicks &&
								r.fromTicks < view.segments[active].endTicks,
						)
						.map((r) => (
							<p key={r.receiptId}>
								历史 Agent 标注 · {r.label} · {r.framing} · {sec(r.fromTicks)} –{" "}
								{sec(r.toTicks)} 秒
							</p>
						))}
					{view.dictionaryChanged.includes(active) && (
						<p>商品或标签配置已更新，原有结果保留，可在分镜审核中复核。</p>
					)}
					{result?.links.map((l, i) => (
						<div className="mi-action" key={l.shotId}>
							<div>
								<strong>{result.input.actions[i]?.name}</strong>
								{sec(l.startTicks)} – {sec(l.endTicks)} 秒
								<p>{result.input.actions[i]?.evidence}</p>
							</div>
							<Button variant="outline" onClick={() => onReview(l.shotId)}>
								{l.suggestion ? "查看建议" : "审核分镜"}
								<ArrowRight />
							</Button>
						</div>
					))}
					{result?.input.unusableReason && (
						<p>未选用 {result.input.unusableReason}</p>
					)}
					{windows.map((w) => {
						const sheet = byId.get(w.id);
						if (!sheet)
							return (
								<p key={w.id}>
									{sec(w.startTicks)} – {sec(w.endTicks)} 秒 · 尚未取帧
								</p>
							);
						return (
							<figure key={w.id}>
								<Image
									alt={"镜头 " + (active + 1) + " 采样帧"}
									unoptimized
									width={768}
									height={432}
									src={
										"/api/footage/" + base + "evidence/" + revision + "/" + w.id
									}
								/>
								<figcaption>
									{sheet.times.map((t) => t.toFixed(2) + " 秒").join(" · ")}
								</figcaption>
							</figure>
						);
					})}
				</div>
			</div>
		</section>
	);
}
