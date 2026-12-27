"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
	ArrowUpRight,
	Check,
	Copy,
	FileVideo2,
	Plus,
	Save,
	Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "./library-api";
import { libraryHeaders } from "./library-session";
import type {
	AssetSummary,
	CreativeAsset,
	CreativeKind,
	Production,
	ProductionSummary,
	ShotSlot,
} from "./production-types";
import type { FootageSource, LibraryState } from "./types";
import "./production.css";

const kinds: Record<CreativeKind, string> = {
	template: "模板",
	rule: "剪辑模板",
	voice: "授权音色",
	style: "文字样式",
	component: "组件",
	rights: "媒体授权",
	tracks: "口播与字幕",
};
const states: Record<string, string> = {
	ready: "可生成",
	applying: "装配中",
	editable: "可精修",
	delivered: "已交付",
	gaps: "待补镜",
	paused: "已暂停",
	failed: "失败",
	cancelled: "已取消",
};
const modes: Record<string, string> = {
	reference: "参考混剪",
	variation: "局部裂变",
	script: "脚本剪辑",
};
const seconds = (t: number) => Math.round(t / 120) / 1000;
const errorText = (e: unknown) => (e instanceof Error ? e.message : "请求失败");
const newSlot = (startTicks: number): ShotSlot => ({
	key: crypto.randomUUID(),
	startTicks,
	durationTicks: 240000,
	query: "",
	purpose: "",
	caption: "",
	claim: "",
	locked: false,
});
const blank = (): CreativeAsset => ({
	id: "",
	revision: 0,
	kind: "template",
	name: "",
	sha256: "",
	at: 0,
	content: { slots: [], referenceId: "", notes: "" },
});

export function ProductionPanel({
	data,
	source,
	initialTask,initialPin,initialSku,dirtyRef,
}: {
	data: LibraryState;
	source?: FootageSource;
	dirtyRef?:{current:boolean};initialTask: string;initialPin?:{id:string;revision:number};initialSku?:string;
}) {
	const router = useRouter();
	const [assets, setAssets] = useState<AssetSummary[]>([]);
	const [runs, setRuns] = useState<ProductionSummary[]>([]);
	const [value, setValue] = useState<CreativeAsset>(blank);
	const [dirty, setDirty] = useState(false);
    useEffect(()=>{if(dirtyRef)dirtyRef.current=dirty;return ()=>{if(dirtyRef)dirtyRef.current=false;};},[dirty,dirtyRef]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [task, setTask] = useState<Production>();
	const [sku, setSku] = useState(initialSku??"");
	const [style, setStyle] = useState("");
	const [tracks, setTracks] = useState("");
	const [mode, setMode] = useState("reference");
	const [repeat, setRepeat] = useState(false);
	const [base, setBase] = useState("");
	const [locks, setLocks] = useState("");
	const [tab, setTab] = useState<"assets" | "tasks">(
		initialTask ? "tasks" : "assets",
	);
	const { content } = value;
	const { slots } = content;
	const products = data.products ?? [];
	const mutable = value.kind === "template" || value.kind === "rule";
	const duration = slots.at(-1);
	const total = duration ? duration.startTicks + duration.durationTicks : 0;
	async function refresh() {
		const [a, b] = await Promise.all([
			api<{ assets: AssetSummary[] }>("creative"),
			api<{ runs: ProductionSummary[] }>("productions"),
		]);
		setAssets(a.assets);
		setRuns(b.runs);
	}
	useEffect(() => {
		void refresh().catch((e) => setError(errorText(e)));
        if(initialPin) void load(initialPin).catch(e=>setError(errorText(e)));
	}, []);
	useEffect(() => {
		if (initialTask)
			void showTask(initialTask).catch((e) => setError(errorText(e)));
	}, [initialTask]);
	useEffect(() => {
		const url = new URL(window.location.href);
		if (tab === "tasks" && task?.run.id) {
			url.searchParams.set("task", task.run.id);
			window.history.replaceState(window.history.state, "", url);
		}
		return () => {
			const next = new URL(window.location.href);
			if (
				next.pathname === url.pathname &&
				next.searchParams.get("task") === task?.run.id
			) {
				next.searchParams.delete("task");
				window.history.replaceState(window.history.state, "", next);
			}
		};
	}, [tab, task?.run.id]);
	async function act(f: () => Promise<void>) {
		if (busy) return;
		setError("");
		setBusy(true);
		try {
			await f();
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	}
	const change = (partial: Partial<CreativeAsset>) => {
		setValue({ ...value, ...partial });
		setDirty(true);
	};
	const update = (next: ShotSlot[]) =>
		change({ content: { ...content, slots: next } });
	function revise(i: number, patch: Partial<ShotSlot>) {
		const delta =
			(patch.durationTicks ?? slots[i].durationTicks) - slots[i].durationTicks;
		update(
			slots.map((s, j) =>
				i === j
					? { ...s, ...patch }
					: j > i
						? { ...s, startTicks: s.startTicks + delta }
						: s,
			),
		);
	}
	function clearDraft() {
		return !dirty || window.confirm("当前模板有未保存的修改，确认放弃吗？");
	}
	async function load(a: { id: string; revision: number }) {
		const { asset } = await api<{ asset: CreativeAsset }>(
			"creative/" + a.id + "/" + a.revision,
		);
		setValue(asset);
		setDirty(false);
		setTab("assets");
	}
	async function reference(file?: File) {
		if (!clearDraft()) return;
		let draft;
		if (file) {
			if (file.size > 30 * 1024 * 1024)
				throw Error("请提供小于 30 MB 的工程 JSON");
			try {
				draft = JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
			} catch {
				throw Error("请用官方剪映打开后另存含时间线的草稿目录，不能从预览推断");
			}
		}
		const ref = await api<{ slots: ShotSlot[]; referenceId: string }>(
			"references",
			"POST",
			file ? { draft } : { sourceId: source?.id },
		);
		setValue({
			...blank(),
			name:
				(file?.name ?? source?.name ?? "参考") +
				" · " +
				ref.slots.length +
				" 镜",
			content: {
				...blank().content,
				...{ slots: ref.slots, referenceId: ref.referenceId },
			},
		});
		setDirty(true);
		setTab("assets");
	}
	async function save() {
		const a = await api<CreativeAsset>("creative", "POST", {
			id: value.id,
			name: value.name,
			kind: value.kind,
			baseRevision: value.revision,
			content,
		});
		setValue(a);
		setDirty(false);
		await refresh();
		toast.success("已保存第 " + a.revision + " 版");
	}
	async function showTask(id: string) {
		setTask(await api<Production>("productions/" + id));
		setTab("tasks");
	}
	async function plan() {
		const extra = assets.filter((a) => a.id === style || a.id === tracks);
		const lockNumbers = locks.trim()
			? locks
					.trim()
					.split(/[，、,\s]+/)
					.map(Number)
			: [];
		if (
			mode === "variation" &&
			lockNumbers.some((n) => !Number.isSafeInteger(n) || n < 1)
		)
			throw Error("锁定镜号从 1 开始，用逗号分隔");
		const p = await api<{ id: string }>("productions", "POST", {
			name: value.name + " · " + modes[mode],
			requestId: crypto.randomUUID(),
			rule: { id: value.id, revision: value.revision },
			mode,
			allowRepeat: repeat,
			productId: sku,
			assets: extra.map((a) => ({ id: a.id, revision: a.revision })),
			...(mode === "variation" ? { baseTask: base, lockNumbers } : {}),
		});
		await refresh();
		await showTask(p.id);
	}
	async function assemble(p: Production["run"]) {
		const res = await fetch("/api/production", {
			method: "POST",
			headers: {
				...libraryHeaders(),
				"x-requested-with": "moirai-footage",
				"content-type": "application/json",
			},
			body: JSON.stringify({ taskId: p.id, baseRevision: p.revision }),
		});
		const v = await res.json();
		await refresh();
		await showTask(p.id);
		if (!res.ok) throw Error(v.error);
		toast.success("已生成可编辑工程");
	}
	async function copy(input: string) {
		await navigator.clipboard.writeText(input);
		toast.success("已复制，粘贴到已连接的 Agent 对话即可");
	}
	const running = task?.run;
	return (
		<div className="mi-production">
			<section className="mi-workspace">
				{error && (
					<div className="footage-error" role="alert">
						{error}
					</div>
				)}
				{tab === "assets" ? (
					<>
						<div className="mi-toolbar">
							<strong>
								{value.id
									? kinds[value.kind] + " · v" + value.revision
									: "导入参考或编辑固定镜位"}
							</strong>
							<label className="mi-file">
								<FileVideo2 />
								导入剪映 JSON
								<input
									type="file"
									accept=".json"
									hidden
									onChange={(e) => {
										const file = e.target.files?.[0];
										e.target.value = "";
										if (file) void act(() => reference(file));
									}}
								/>
							</label>
							{source && (
								<Button
									variant="outline"
									disabled={busy}
									title={source.name}
									onClick={() => void act(() => reference())}
								>
									以当前原片为参考
								</Button>
							)}
							{value.id && (
								<Button
									variant="outline"
									onClick={() =>
										void act(() =>
											copy(
												"读取 Moirai 创作资产 " +
													value.id +
													" 的第 " +
													value.revision +
													" 版。按我的下一条要求微调，保留未修改字段，保存新版本并说明差异。",
											),
										)
									}
								>
									<Copy />让 Agent 微调
								</Button>
							)}
						</div>
						<p>
							工程只读取时间线。ZIP 和 JYPACK 可交给 Agent
							读取，无法打开时请从官方剪映另存可读工程。
						</p>
						{mutable ? (
							<>
								<div className="mi-toolbar">
									<Input
										aria-label="模板名称"
										placeholder="模板名称，例如 节礼开箱"
										value={value.name}
										onChange={(e) => change({ name: e.target.value })}
									/>
									<select
										aria-label="创作类型"
										disabled={!!value.id}
										value={value.kind}
										onChange={(e) =>
											change({ kind: e.target.value as CreativeKind })
										}
									>

										<option value="template">模板</option>
									</select>
									<span>
										{slots.length} 镜 · {seconds(total)} 秒
									</span>
									<Button
										disabled={
											busy || !dirty || !value.name.trim() || !slots.length
										}
										onClick={() => void act(save)}
									>
										<Save />
										{value.revision ? "另存新版本" : "保存模板"}
									</Button>
								</div>
								<div className="mi-slot-table">
									<div className="mi-slot mi-head">
										<span>镜号</span>
										<span>起点</span>
										<span>秒数</span>
										<span>镜头用途</span>
										<span>选材关键词</span>
										<span>脚本文字</span>
										<span />
									</div>
									{slots.map((s, i) => (
										<div key={s.key} className="mi-slot">
											<span>{i + 1}</span>
											<span>{seconds(s.startTicks)}</span>
											<Input
												aria-label={"第 " + (i + 1) + " 镜秒数"}
												type="number"
												min={0.04}
												max={3600}
												step="0.001"
												value={seconds(s.durationTicks) || ""}
												onChange={(e) =>
													revise(i, {
														durationTicks: Math.round(
															Number(e.target.value) * 120000,
														),
													})
												}
											/>
											{(["purpose", "query", "caption"] as const).map(
												(field, j) => (
													<Input
														key={field}
														aria-label={"第 " + (i + 1) + " 镜 " + field}
														placeholder={
															["如 产品亮相", "如 开盒 特写", "可留空"][j]
														}
														value={s[field]}
														onChange={(e) =>
															revise(i, { [field]: e.target.value })
														}
													/>
												),
											)}
											<button
												type="button"
												title="移除镜头"
												onClick={() =>
													update(
														slots
															.filter((_, j) => j !== i)
															.map((m, j) =>
																j < i
																	? m
																	: {
																			...m,
																			startTicks:
																				m.startTicks - s.durationTicks,
																		},
															),
													)
												}
											>
												<Trash2 />
											</button>
										</div>
									))}
									<Button
										variant="ghost"
										onClick={() => update([...slots, newSlot(total)])}
									>
										<Plus />
										添加镜头
									</Button>
								</div>
								<div className="mi-plan">
									<div className="mi-toolbar">
										<select
											aria-label="制作模式"
											value={mode}
											onChange={(e) => setMode(e.target.value)}
										>
											{Object.entries(modes).map(([k, v]) => (
												<option value={k} key={k}>
													{v}
												</option>
											))}
										</select>
										<select
											aria-label="筛选商品"
											value={sku}
											onChange={(e) => setSku(e.target.value)}
										>
											<option value="">
												{products.length ? "请选择 SKU" : "当前库未配置 SKU"}
											</option>
											{products.map((p) => (
												<option value={p.id} key={p.id}>
													{p.alias}
												</option>
											))}
										</select>
										<select
											aria-label="字幕样式"
											value={style}
											onChange={(e) => setStyle(e.target.value)}
										>
											<option value="">默认字幕</option>
											{assets
												.filter((a) => a.kind === "style")
												.map((a) => (
													<option value={a.id} key={a.id}>
														{a.name} v{a.revision}
													</option>
												))}
										</select>
										<select
											aria-label="复用声音与字幕"
											value={tracks}
											onChange={(e) => setTracks(e.target.value)}
										>
											<option value="">不附加音轨或字幕</option>
											{assets
												.filter((a) => a.kind === "tracks")
												.map((a) => (
													<option value={a.id} key={a.id}>
														{a.name} v{a.revision}
													</option>
												))}
										</select>
										<label>
											<input
												type="checkbox"
												checked={repeat}
												onChange={(e) => setRepeat(e.target.checked)}
											/>
											允许复用镜头
										</label>
									</div>
									{mode === "variation" && (
										<div className="mi-toolbar">
											<select
												value={base}
												aria-label="基础任务"
												onChange={(e) => setBase(e.target.value)}
											>
												<option value="">选择基础任务</option>
												{runs
													.filter(
														(r) =>
															r.rule.id === value.id &&
															!r.gaps &&
															r.status !== "cancelled",
													)
													.map((r) => (
														<option key={r.id} value={r.id}>
															{r.name} · {r.id.slice(0, 6)}
														</option>
													))}
											</select>
											<Input
												placeholder="保留镜号，例如 1,3,5"
												value={locks}
												onChange={(e) => setLocks(e.target.value)}
											/>
										</div>
									)}
									<div className="mi-toolbar">
										<Button
											disabled={
												busy ||
												dirty ||
												!value.revision ||
												!!(products.length && !sku) ||
												(mode === "variation" && !base)
											}
											onClick={() => void act(plan)}
										>
											创建选镜计划
										</Button>
										<p>
											{dirty
												? "请先保存当前修改。"
												: "只用已发布版本，素材不足会列出缺口。"}
										</p>
									</div>
								</div>
							</>
						) : (
							<>
								<h2>{value.name}</h2>
								<pre>{JSON.stringify(value.content, null, 2)}</pre>
							</>
						)}
					</>
				) : running && task ? (
					<>
						<div className="mi-toolbar">
							<h2>{running.input.name}</h2>
							<strong>{states[running.status]}</strong>
							{["ready", "applying"].includes(running.status) && (
								<Button
									disabled={busy}
									onClick={() => void act(() => assemble(running))}
								>
									生成可编辑工程
								</Button>
							)}
							{["paused", "failed", "ready"].includes(running.status) && (
								<Button
									disabled={busy}
									variant="outline"
									onClick={() =>
										void act(async () => {
											await api("productions/" + running.id, "POST", {
												baseRevision: running.revision,
												event: running.status === "ready" ? "pause" : "resume",
											});
											await refresh();
											await showTask(running.id);
										})
									}
								>
									{running.status === "ready" ? "暂停" : "恢复"}
								</Button>
							)}
							{running.projectRevision > 0 && (
								<>
									<a className="mi-file" href={"/editor/" + running.projectId}>
										打开编辑器 <ArrowUpRight />
									</a>
									<Button
										variant="outline"
										disabled={busy}
										onClick={() => {
											sessionStorage.setItem(
												"moirai-delivery-" + running.projectId,
												JSON.stringify({
													taskId: running.id,
													libraryId: data.libraryId,
													baseRevision: running.revision,
													projectId: running.projectId,
												}),
											);
											router.push("/editor/" + running.projectId);
										}}
									>
										导出 MP4 和剪映工程
									</Button>
								</>
							)}
						</div>
						<p>
							{task.rule.name} · v{task.rule.revision} {running.cuts.length} 镜{" "}
							{running.gaps.length} 个缺口 任务 {running.id.slice(0, 8)}
						</p>
						{running.delivery && (
							<div className="mi-toolbar">
								<Check />
								<span>已交付 · 工程 v{running.delivery.projectRevision}</span>
								<a
									download
									className="mi-file"
									href={
										"/api/exports/" +
										running.projectId +
										"/" +
										encodeURIComponent(running.delivery.videoName)
									}
								>
									下载 MP4
								</a>
								<a
									download
									className="mi-file"
									href={
										"/api/project-interchange/" +
										running.projectId +
										"?download=1&id=" +
										running.delivery.exportRef
									}
								>
									下载剪映 ZIP
								</a>
							</div>
						)}
						{!!running.delivery?.issues?.length && (
							<details>
								<summary>查看兼容性提示</summary>
								{Array.from(new Set(running.delivery.issues)).map((s) => (
									<p key={s}>{s}</p>
								))}
							</details>
						)}
						{running.gaps.map((g) => (
							<p key={g.key}>
								{g.key} · {g.reason}
							</p>
						))}
						{running.cuts.map((c, i) => (
							<div key={c.key} className="mi-cut">
								<strong>
									{i + 1}
									{c.locked ? " · 锁定" : ""}
								</strong>
								<span>
									{seconds(c.startTicks)} –{" "}
									{seconds(c.startTicks + c.durationTicks)} 秒
								</span>
								<div title={c.reason}>
									{c.caption || c.reason.split(/ (?:Work|Agent) 历史回执 /)[0] || c.key}
									{/ (?:Work|Agent) 历史回执 /.test(c.reason) ? (
										<p>
											Agent 历史标注 · 原素材 {c.reason.split("原素材 ").at(-1)}
										</p>
									) : c.caption ? (
										<p>{c.reason}</p>
									) : null}
								</div>
								<small>版本 {c.releaseId.slice(-8)}</small>
							</div>
						))}
					</>
				) : (
					<p>从左侧选择一条制作任务。</p>
				)}
			</section>
		</div>
	);
}
