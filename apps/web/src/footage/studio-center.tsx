"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { api } from "./library-api";
import { acceptLibrary } from "./library-session";
import type { AssetSummary, CreativeAsset, ShotSlot } from "./production-types";
type Task = {
	kind: "production" | "job" | "work";
	id: string;
	name: string;
	revision: number;
	status: string;
	stage?: string;
	pending?: number;
	inFlight?: number;
	projectId?: string;
	projectRevision?: number;
	job?: string;
	node?: string;
	nodes?: { id: string; kind: string; status?: string }[];
};
type History = {
	asset: CreativeAsset;
	versions: { revision: number; trace?: { reason: string } }[];
};
const label: Record<string, string> = {
	paused: "已暂停",
	failed: "失败",
	completed: "已完成",
	running: "运行中",
	editable: "可编辑",
	cancelled: "已取消",
	ready: "就绪",
	waiting: "等待中",
	blocked: "受阻",
	gaps: "缺镜",
	"work-intake": "素材识别",
	"work-review": "画面复核",
	"needs-approval": "待授权",
	"needs-voice": "待配音",
	"needs-capture": "待补镜",
	verified: "文件核验通过",
	audio: "音频",
	video: "视频",
	image: "图片",
	words: "字词对齐",
	label: "文字",
	manifest: "结果清单",
	reused: "已复用",
	applying: "写入中",
	delivered: "已交付",
	"production-ready": "制作就绪",
	"needs-review": "待复核",
	"needs-quote": "待报价",
	"needs-readable-draft": "需可读草稿",
	"needs-audio-review": "需复核声音",
	publishing: "等待入库",
};
const row = "flex flex-wrap items-center gap-2";
const field = "rounded border bg-background px-2 py-1.5 text-sm min-w-0";
export function StudioCenter({
	capture,
}: {
	capture?: () => { projectId: string; name: string; slots: unknown[] };
}) {
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false),
		[message, setMessage] = useState("");
	const [tasks, setTasks] = useState<Task[]>([]);
	const [assets, setAssets] = useState<AssetSummary[]>([]);
	const [h, setHistory] = useState<History>();
	const [index, setIndex] = useState(0),
		[draft, setDraft] = useState<ShotSlot>();
	const [reason, setReason] = useState("");
	const [mode, setMode] = useState<"tasks" | "rules">("tasks");
	const current = h?.asset.content.slots[index];
	const base = h && { id: h.asset.id, revision: h.asset.revision };
	async function run(fn: () => Promise<void>) {
		setBusy(true);
		setMessage("");
		try {
			await fn();
		} catch (e) {
			setMessage(e instanceof Error ? e.message : "操作失败");
		} finally {
			setBusy(false);
		}
	}
	async function refresh() {
		const { libraryId } = await api<{ libraryId: string }>("state");
		if (!libraryId || !acceptLibrary(libraryId)) throw Error("请先选择素材库");
		const [a, b] = await Promise.all([
			api<{ tasks: Task[] }>("studio-tasks", "POST", { action: "list" }),
			api<{ assets: AssetSummary[] }>("creative"),
		]);
		setTasks(a.tasks);
		setAssets(b.assets.filter((v) => ["rule", "template"].includes(v.kind)));
	}
	async function load(id: string, at = 0) {
		const history = await api<History>("studio-rules", "POST", {
			action: "history",
			id,
		});
		setHistory(history);
		setIndex(at);
		setDraft(history.asset.content.slots[at]);
		setReason("");
	}
	async function save(preview: boolean) {
		if (!draft || !current || !base) return;
		const changes = {
			key: draft.key,
			...Object.fromEntries(
				(["purpose", "caption", "query", "durationTicks", "locked"] as const)
					.filter((k) => draft[k] !== current[k])
					.map((k) => [k, draft[k]]),
			),
		};
		const r = await api<{ changes: { key: string }[] }>(
			"studio-rules",
			"POST",
			{
				action: "patch",
				base,
				reason: reason.trim() || "编辑器微调",
				preview,
				changes: [changes],
			},
		);
		if (preview) {
			setMessage(
				"将影响 " + r.changes.length + " 镜，包括随时长移动的镜头。尚未保存。",
			);
			return;
		}
		await refresh();
		await load(base.id, index);
		setMessage("已保存新版本。原任务沿用旧版本。");
	}
	async function control(t: Task, action: string) {
		await api("studio-tasks", "POST", {
			action,
			id: t.id,
			kind: t.kind,
			baseRevision: t.revision,
		});
		await refresh();
		if (t.kind === "work")
			setMessage(
				action === "pause"
					? "已暂停后续调度。在途工作会在检查点停止。"
					: "已解除暂停。请在原 Agent 会话继续同一工单。",
			);
	}
	return (
		<>
			<Button
				size="sm"
				variant="ghost"
				onClick={() => {
					setOpen(true);
					setHistory(undefined);
					void run(refresh);
				}}
			>
				制作中心
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="max-h-[85vh] gap-3 overflow-y-auto sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle>制作中心</DialogTitle>
					</DialogHeader>
					<div className="grid min-w-0 gap-4 px-6 pb-6">
						<div className={row}>
							<Button
								size="sm"
								variant={mode === "tasks" ? "default" : "outline"}
								onClick={() => setMode("tasks")}
							>
								制作任务 · {tasks.length}
							</Button>
							<Button
								size="sm"
								variant={mode === "rules" ? "default" : "outline"}
								onClick={() => setMode("rules")}
							>
								剪辑模板 · {assets.length}
							</Button>
							<Button
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() =>
									void run(async () => {
										await refresh();
										if (base) await load(base.id);
									})
								}
							>
								刷新
							</Button>
						</div>
						{message && (
							<p role="status" className="text-sm break-words">
								{message}
							</p>
						)}
						{mode === "tasks" ? (
							<div className="grid gap-2">
								{!tasks.length && !busy && (
									<p className="text-muted-foreground py-6 text-center text-sm">
										当前素材库还没有制作任务
									</p>
								)}
								{tasks.map((t) => (
									<div
										className="grid min-w-0 gap-1 rounded-lg border p-3 text-sm"
										key={t.kind + t.id}
									>
										<div className={row}>
											<span className="text-muted-foreground">
												{
													{
														job: "生成与配音",
														production: "工程",
														work: "Agent",
													}[t.kind]
												}
											</span>
											<strong className="max-w-80 truncate" title={t.name}>
												{t.kind === "job"
													? t.nodes
															?.map((n) => label[n.kind] ?? n.kind)
															.join(" · ") || "制作节点"
													: t.name}
											</strong>
											<span className="rounded-md bg-muted px-2 py-1 text-xs">
												{label[t.status] ?? t.status}
											</span>
											{t.stage && <span>{label[t.stage] ?? t.stage}</span>}
											{((t.kind === "work" &&
												!["completed", "cancelled"].includes(t.status)) ||
												(t.kind === "production" &&
													["paused", "ready", "failed"].includes(t.status)) ||
												(t.kind === "job" &&
													!["completed", "cancelled"].includes(t.status))) && (
												<Button
													size="sm"
													variant="outline"
													disabled={busy}
													onClick={() =>
														void run(() =>
															control(
																t,
																t.status === "paused" ||
																	(t.status === "failed" && t.kind !== "work")
																	? "resume"
																	: "pause",
															),
														)
													}
												>
													{t.status === "paused" ||
													(t.status === "failed" && t.kind !== "work")
														? "恢复"
														: "暂停"}
												</Button>
											)}
											{!!t.projectRevision && t.projectId && (
												<a
													className="underline"
													href={"/editor/" + encodeURIComponent(t.projectId)}
												>
													打开主时间线
												</a>
											)}
										</div>
										<div className="text-muted-foreground text-xs break-all">
											{t.id} · v{t.revision}{" "}
											{t.pending != null && " · 待处理 " + t.pending}
											{t.inFlight != null && " · 已派发 " + t.inFlight}
										</div>
										{t.job && (
											<small className="break-all">
												{t.job} / {t.node}
											</small>
										)}
										{t.nodes?.map((n) => (
											<small key={n.id}>
												{label[n.kind] ?? n.kind} · {n.id}{" "}
												{n.status && (label[n.status] ?? n.status)}
											</small>
										))}
									</div>
								))}
							</div>
						) : (
							<div className="grid min-w-0 gap-3 text-sm">
								<div className={row}>
									<select
										aria-label="选择剪辑模板"
										disabled={busy}
										className={field + " flex-1"}
										value={base?.id ?? ""}
										onChange={(e) => {
											const id = e.target.value;
											if (id) void run(() => load(id));
										}}
									>
										<option value="">选择剪辑模板</option>
										{assets.map((a) => (
											<option key={a.id} value={a.id}>
												{a.name} · v{a.revision}
											</option>
										))}
									</select>
									{capture && (
										<Button
											size="sm"
											disabled={busy}
											onClick={() =>
												void run(async () => {
													const r = await api<{ pin: { id: string } }>(
														"studio-rules",
														"POST",
														{ action: "capture", ...capture() },
													);
													await refresh();
													await load(r.pin.id);
												})
											}
										>
											保存主轨节奏
										</Button>
									)}
								</div>
								{h && draft && (
									<>
										<div className="text-muted-foreground text-xs break-all">
											{h.asset.id} · v{h.asset.revision}
										</div>
										<div className={row}>
											<select
												aria-label="模板镜头"
												className={field}
												value={index}
												onChange={(e) => {
													const i = Number(e.target.value);
													setIndex(i);
													setDraft(h.asset.content.slots[i]);
													setMessage("");
												}}
											>
												{h.asset.content.slots.map((s, i) => (
													<option key={s.key} value={i}>
														第 {i + 1} 镜 · {(s.startTicks / 120000).toFixed(2)}{" "}
														s
													</option>
												))}
											</select>
											<label>
												时长（秒）{" "}
												<input
													className={field + " w-24"}
													type="number"
													step="0.01"
													disabled={current?.locked}
													value={draft.durationTicks / 120000}
													onChange={(e) =>
														setDraft({
															...draft,
															durationTicks: Math.round(
																Number(e.target.value) * 120000,
															),
														})
													}
												/>
											</label>
											<label>
												<input
													type="checkbox"
													checked={draft.locked}
													onChange={(e) =>
														setDraft({ ...draft, locked: e.target.checked })
													}
												/>{" "}
												锁定
											</label>
										</div>
										{(["purpose", "query", "caption"] as const).map((k) => (
											<label key={k} className="grid gap-1">
												{
													{
														purpose: "镜头用途",
														query: "选镜条件",
														caption: "字幕",
													}[k]
												}
												<input
													className={field}
													disabled={current?.locked}
													value={draft[k]}
													onChange={(e) =>
														setDraft({ ...draft, [k]: e.target.value })
													}
												/>
											</label>
										))}
										<input
											className={field}
											aria-label="修改原因"
											placeholder="修改原因（可选）"
											value={reason}
											onChange={(e) => setReason(e.target.value)}
										/>
										<div className={row}>
											<Button
												size="sm"
												disabled={busy}
												variant="outline"
												onClick={() => void run(() => save(true))}
											>
												预览影响
											</Button>
											<Button
												size="sm"
												disabled={busy}
												onClick={() => void run(() => save(false))}
											>
												保存新版本
											</Button>
										</div>
										<details>
											<summary>版本记录 · {h.versions.length}</summary>
											{h.versions.map((v) => (
												<div className={row + " mt-2"} key={v.revision}>
													v{v.revision} · {v.trace?.reason ?? "已保存"}
													{v.revision !== base?.revision && (
														<Button
															variant="outline"
															size="sm"
															disabled={busy}
															onClick={() =>
																void run(async () => {
																	await api("studio-rules", "POST", {
																		action: "restore",
																		base,
																		revision: v.revision,
																		reason: "恢复至 v" + v.revision,
																	});
																	await refresh();
																	await load(h.asset.id);
																})
															}
														>
															恢复为新版本
														</Button>
													)}
												</div>
											))}
										</details>
									</>
								)}
							</div>
						)}
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}
