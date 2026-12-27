"use client";
import { useState, useRef, useEffect } from "react";
import { toast } from "sonner";
import {
	Check,
	Scissors,
	ListPlus,
	ArrowUp,
	ArrowDown,
	X,
	FileVideo,
	Copy,
	Film,
	History,
} from "lucide-react";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { api } from "./library-api";
import { workTask } from "./understanding";
import type { Shot, LibraryState, ReferenceProduct } from "./types";

export type SkuReview = {
	products: Pick<ReferenceProduct, "id" | "alias" | "revision">[];
	evidence: string;
};
type Group = {
	productId: string;
	alias: string;
	count: number;
	published?: number;
};
export type Index = {
	tier: "exact" | "weak" | "related";
	semanticReason: string;
	releaseId?: string;
	action: {
		bounds: { start: number; end: number };
		derived: boolean;
		group: string;
		origins: {
			shotId: string;
			revision: number;
			receipt: string;
			start: number;
			end: number;
		}[];
		review?: SkuReview & { start: number; end: number };
	};
	suggestedTags?: string[];
	candidateSkus?: Group[];
	atTicks?: number;
	reading?: {
		action?: string;
		subject?: string;
		role?: string;
		intent?: string;
		skuCue?: string;
		scene?: string;
		text?: string;
		evidence?: string;
		avoid?: string[];
		replace?: string;
		camera?: string;
		before?: string;
		after?: string;
	};
};
export type Desk = {
	groups: Group[];
	candidateGroups: Group[];
	tiers: Partial<Record<Index["tier"], number>>;
	independentActions: number;
	unmatched: number;
	sourceProducts: Record<string, number>;
	actions: Record<string, number>;
	suggestedTags: Record<string, number>;
};
export type Picked = {
	id: string;
	name: string;
	group: string;
	duration: number;
};
export type Filters = {
	sku: string;
	source: string;
	distinct: boolean;
	tier: string;
	speech: string;
	more: string;
	featured: boolean;
	min: string;
	max: string;
};
export const reset: Filters = {
	sku: "",
	source: "",
	distinct: false,
	tier: "",
	speech: "",
	more: "",
	featured: false,
	min: "",
	max: "",
};
const sec = (n: number) => Number((n / 120000).toFixed(3));
const issue = (e: unknown) =>
	toast.error(e instanceof Error ? e.message : "操作失败");
export const labels = {
	exact: "文字命中",
	related: "语义相关",
	weak: "弱相关",
};
export function ShotFilters({
	data,
	filter,
	change,
	query,
	clear,
	hasOther,
	children,
}: {
	data: LibraryState;
	filter: Filters;
	change: (patch: Partial<Filters>) => void;
	query: string;
	clear: () => void;
	hasOther: boolean;
	children: React.ReactNode;
}) {
	const d = data.desk;
	const [open, show] = useState(false);
	if (!d) return null;
	const { sku, source, distinct, tier, more } = filter;
	const extra = !!(
		filter.speech ||
		filter.featured ||
		filter.min ||
		filter.max ||
		more
	);
	return (
		<div className="mdx-filters">
			<div className="mdx-line">
				{children}
				<select
					aria-label="按商品分组"
					value={sku}
					onChange={(e) => change({ sku: e.target.value })}
				>
					<option value="">全部商品</option>
					<option value="unmatched">待匹配 · {d.unmatched}</option>
					{data.products?.map((p) => {
						const g = d.groups.find((v) => v.productId === p.id);
						return (
							<option value={p.id} key={p.id}>
								{p.alias} · {g?.count ?? 0} 镜 / {g?.published ?? 0} 入库
							</option>
						);
					})}
				</select>
				<select
					aria-label="限定原片"
					value={source}
					onChange={(e) => change({ source: e.target.value })}
				>
					<option value="">全部原片</option>
					{data.sources.map((s) => (
						<option value={s.id} key={s.id}>
							{s.name}
						</option>
					))}
				</select>
				<button
					type="button"
					aria-pressed={open || extra}
					onClick={() => show(!open)}
				>
					更多筛选{extra ? " · 已选" : ""}
				</button>
				{(query || hasOther || sku || source || extra || distinct) && (
					<button type="button" onClick={clear}>
						清空
					</button>
				)}
				<span className="mdx-space" />
				<label title="每组仅保留一个匹配镜头">
					<input
						type="checkbox"
						checked={distinct}
						onChange={(e) => change({ distinct: e.target.checked })}
					/>
					动作去重
				</label>
				<span className="mdx-muted">{d.independentActions} 组动作</span>
			</div>
			{open && (
				<div className="mdx-line">
					<input
						aria-label="台词关键词"
						placeholder="台词关键词"
						value={filter.speech}
						onChange={(e) => change({ speech: e.target.value })}
					/>
					<select
						value={more}
						aria-label="画面与来源筛选"
						onChange={(e) => change({ more: e.target.value })}
					>
						<option value="">全部画面与来源</option>
						<optgroup label="商品候选 · 待核对">
							{d.candidateGroups.map((g) => (
								<option key={g.productId} value={"candidateId:" + g.productId}>
									{g.alias} · {g.count}
								</option>
							))}
						</optgroup>
						{(
							[
								["sourceProduct", "来源归类", d.sourceProducts],
								["action", "画面动作", d.actions],
								["suggestedTag", "建议标签", d.suggestedTags],
							] as const
						).map(([name, title, opts]) => (
							<optgroup key={name} label={title}>
								{Object.entries(opts).map(([k, n]) => (
									<option key={k} value={name + ":" + k}>
										{k} · {n}
									</option>
								))}
							</optgroup>
						))}
					</select>
					<input
						type="number"
						min="0"
						step="0.1"
						aria-label="最短秒数"
						value={filter.min}
						placeholder="最短秒数"
						onChange={(e) => change({ min: e.target.value })}
					/>
					<span>至</span>
					<input
						type="number"
						min="0"
						step="0.1"
						aria-label="最长秒数"
						placeholder="最长秒数"
						value={filter.max}
						onChange={(e) => change({ max: e.target.value })}
					/>
					<label>
						<input
							type="checkbox"
							checked={filter.featured}
							onChange={(e) => change({ featured: e.target.checked })}
						/>
						只看精选
					</label>
					<button
						type="button"
						onClick={() =>
							navigator.clipboard
								.writeText(workTask(source || undefined))
								.then(() => toast.success("已复制，粘贴到当前 Agent 会话"))
								.catch(issue)
						}
					>
						<Copy />
						复制 Agent 理解任务
					</button>
				</div>
			)}
			{query.trim() && (
				<div className="mdx-line mdx-tier">
					<button
						type="button"
						aria-pressed={!tier}
						onClick={() => change({ tier: "" })}
					>
						推荐
					</button>
					{(Object.keys(labels) as Index["tier"][]).map((k) => (
						<button
							type="button"
							key={k}
							aria-pressed={tier === k}
							onClick={() => change({ tier: k })}
						>
							{labels[k]} {d.tiers[k] ?? 0}
						</button>
					))}
					<span className="mdx-muted">弱相关只供查找线索，不自动选用</span>
				</div>
			)}
		</div>
	);
}
function AudioEvidence({ id, revision }: { id: string; revision: number }) {
	type Evidence = {
		revision: number;
		speech: string;
		sound: { state: string; activeMs?: number };
		events: { startTicks: number; endTicks: number; text: string }[];
	};
	const [entry, load] = useState<Evidence>();
	const [error, fail] = useState("");
	useEffect(() => {
		let live = true;
		api<Evidence>("shot-evidence/" + id)
			.then((v) => {
				if (live) load(v);
			})
			.catch((e) => {
				if (live) fail(e.message);
			});
		return () => {
			live = false;
		};
	}, [id, revision]);
	if (!entry || entry.revision !== revision)
		return <p>{error || "正在核对原片与分镜版本"}</p>;
	return (
		<div className="mdx-sound">
			<div>
				<h4>区间台词</h4>
				<p>{entry.speech || "暂无对应的逐词记录"}</p>
			</div>
			<div>
				<h4>原片声音</h4>
				<p>
					{entry.sound.state === "signal"
						? "可听信号 " + (entry.sound.activeMs ?? 0) / 1000 + " 秒"
						: entry.sound.state === "absent"
							? "没有音轨"
							: entry.sound.state === "unknown"
								? "尚未测量"
								: "未检测到明显声音"}
				</p>
				{entry.events.slice(0, 5).map((v, i) => (
					<small key={i}>
						{sec(v.startTicks)}–{sec(v.endTicks)}s · {v.text}
					</small>
				))}
			</div>
		</div>
	);
}
function Bounds({
	draft,
	duration,
	update,
	close,
}: {
	draft: Shot;
	duration: number;
	update: (s: Partial<Shot>) => void;
	close: () => void;
}) {
	const b = draft.actionRange ?? draft.index!.action.bounds;
	const [values, edit] = useState(
		[
			Math.min(b.start, draft.startTicks),
			draft.startTicks,
			draft.endTicks,
			Math.max(b.end, draft.endTicks),
		].map((n) => String(sec(n))),
	);
	const [a, i, o, z] = values.map((t) => Math.round(Number(t) * 120000)) as [
		number,
		number,
		number,
		number,
	];
	const valid =
		values.every((v) => v !== "") &&
		a >= 0 &&
		i >= a &&
		o - i >= 24000 &&
		z >= o &&
		z <= duration + 60;
	return (
		<div>
			<div className="mdx-line">
				{["动作开始", "可用入点", "可用出点", "动作结束"].map((name, k) => (
					<label key={name}>
						{name}
						<input
							aria-label={name}
							type="number"
							step="0.001"
							min="0"
							max={sec(duration)}
							value={values[k]}
							onChange={(e) =>
								edit(values.map((v, j) => (j === k ? e.target.value : v)))
							}
						/>
					</label>
				))}
			</div>
			<div className="mdx-line">
				<small>
					{valid
						? "前余量 " +
							sec(i - a) +
							" 秒 · 可用 " +
							sec(o - i) +
							" 秒 · 后余量 " +
							sec(z - o) +
							" 秒"
						: "请核对时间顺序，可用范围至少 0.2 秒"}
				</small>
				<button
					type="button"
					disabled={!valid}
					onClick={() => {
						update({
							actionRange: { start: a, end: Math.min(duration, z) },
							startTicks: i,
							endTicks: Math.min(duration, o),
						});
						close();
					}}
				>
					应用到审核草稿
				</button>
			</div>
		</div>
	);
}
export function ShotTools({
	settings,
	onRange,
	duration,
	draft,
	products,
	dirty,
	locked,
	shots,
	onSku,
	onDone,
	usage,
	toggle,
	picked,
	playhead,
	openSource,
	reason,
}: {
	settings: React.ReactNode;
	onRange: (v: Partial<Shot>) => void;
	duration: number;
	draft: Shot;
	products: ReferenceProduct[];
	dirty: boolean;
	locked: boolean;
	shots: Shot[];
	onSku: (value: SkuReview) => void;
	onDone: (id: string) => Promise<void>;
	usage: () => void;
	toggle: (pick: Picked) => void;
	picked: Picked[];
	playhead: number;
	openSource: () => void;
	reason?: string;
}) {
	const [panel, set] = useState<"sku" | "action" | null>(null);
	const [at, setAt] = useState(
		String(sec((draft.startTicks + draft.endTicks) / 2)),
	);
	const [others, select] = useState<string[]>([]);
	const [busy, wait] = useState(false);
	const [keyword, search] = useState("");
	const idx = draft.index;
	if (!idx) return null;
	const { review, origins, derived, group } = idx.action;
	const selected = draft.skuReview ?? review ?? { products: [], evidence: "" };
	const evidence = idx.reading;
	const editable =
		draft.status === "draft" && !draft.labelsConfirmed && !draft.directUpload;
	const active = shots.filter(
		(v) => others.includes(v.id) && v.id !== draft.id,
	);
	const candidates = shots
		.filter(
			(v) =>
				v.id !== draft.id &&
				["draft", "published", "review", "tag_review"].includes(v.status),
		)
		.sort(
			(a, b) =>
				Number(b.sourceId === draft.sourceId) -
					Number(a.sourceId === draft.sourceId) ||
				Math.abs(a.startTicks - draft.startTicks) -
					Math.abs(b.startTicks - draft.startTicks),
		);
	const here = candidates.filter(
		(s) =>
			editable &&
			s.status === "draft" &&
			!s.labelsConfirmed &&
			!s.directUpload &&
			s.sourceId === draft.sourceId,
	);
	const sid = idx.releaseId;
	const current = !!sid && picked.some((p) => p.id === sid);
	async function action(kind: string) {
		wait(true);
		try {
			const members =
				kind === "group" || kind === "merge" ? [draft, ...active] : [draft];
			const result = await api<{ ids: string[] }>("action-edits", "POST", {
				action: kind,
				shots: members.map(({ id, revision, index }) => ({
					id,
					revision,
					group: index?.action.group,
				})),
				...(kind === "split" && { atTicks: Math.round(Number(at) * 120000) }),
			});
			set(null);
			select([]);
			await onDone(
				kind === "group" || kind === "ungroup"
					? draft.id
					: (result.ids[0] ?? draft.id),
			);
			toast.success(
				(
					{
						group: "已标为同一动作",
						ungroup: "已从动作组移出",
						undo: "已还原上一次拆合",
						merge: "已合并，请复核新范围",
						split: "已拆分，请复核新范围",
					} as Record<string, string>
				)[kind],
			);
		} catch (e) {
			issue(e);
		} finally {
			wait(false);
		}
	}
	const stale =
		review &&
		(review.start !== draft.startTicks ||
			review.end !== draft.endTicks ||
			review.products.some(
				(v) =>
					!products.some((p) => p.id === v.id && p.revision === v.revision),
			));
	const summary = selected.products.map((p) => p.alias).join("、") || "未匹配";
	const sku = draft.skuReview
		? "待保存 · " + summary
		: review && !stale
			? "已核对 · " + summary
			: stale
				? "商品待复核"
				: draft.productMatches?.length
					? "识别建议 · " + draft.productMatches.map((p) => p.alias).join("、")
					: "商品待匹配";
	return (
		<>
			<div className="mdx-line mdx-tools">
				<button
					type="button"
					onClick={() => set("sku")}
					title="查看原始观察、商品线索与业务确认"
				>
					{sku} · 看依据
				</button>
				{!draft.directUpload && (
					<button type="button" onClick={() => set("action")}>
						<Scissors />
						动作与区间
					</button>
				)}
				<button type="button" disabled={dirty} onClick={usage}>
					<History />
					使用记录
				</button>
				<span className="mdx-space" />
				{sid ? (
					<button
						type="button"
						className="mdx-primary"
						disabled={locked || dirty}
						onClick={() =>
							toggle({
								id: sid,
								name: draft.name,
								duration: draft.endTicks - draft.startTicks,
								group,
							})
						}
					>
						{current ? <Check /> : <ListPlus />}
						{current ? "已选 · 移除" : "加入选镜"}
					</button>
				) : (
					<span className="mdx-muted">入库后可选镜</span>
				)}
			</div>
			<Dialog
				open={!!panel}
				onOpenChange={(ok) => {
					if (!ok && !busy) set(null);
				}}
			>
				<DialogContent className="mdx-dialog" aria-describedby={undefined}>
					<DialogHeader>
						<DialogTitle>
							{panel === "sku" ? "商品与画面依据" : "动作与可用区间"}
						</DialogTitle>
					</DialogHeader>
					<p>
						{draft.name} · {sec(draft.startTicks)} – {sec(draft.endTicks)} 秒
					</p>
					{panel === "sku" ? (
						<>
							<h4>画面事实</h4>
							<p>
								{evidence?.action ||
									draft.details?.action ||
									draft.description ||
									"暂无画面描述"}
							</p>
							<p>
								{[
									evidence?.subject,
									evidence?.scene,
									evidence?.camera,
									evidence?.text,
									evidence?.evidence,
								]
									.filter(Boolean)
									.join(" · ")}
							</p>
							{idx.atTicks != null && (
								<small>原片定位 {sec(idx.atTicks)} 秒</small>
							)}
							{reason && <small>检索依据 · {reason}</small>}
							<AudioEvidence id={draft.id} revision={draft.revision} />
							<h4>候选与使用建议</h4>
							<p>
								{[
									evidence?.intent,
									evidence?.role,
									evidence?.skuCue,
									...(idx.candidateSkus ?? []).map((p) => p.alias),
									...(idx.suggestedTags ?? []),
								]
									.filter(Boolean)
									.join(" · ") || "暂无候选"}
							</p>
							{evidence?.replace && (
								<small>替换条件 · {evidence.replace}</small>
							)}
							{!!evidence?.avoid?.length && (
								<small>不能据此判断 · {evidence.avoid.join("、")}</small>
							)}
							{draft.productMatches?.map((m) => (
								<small key={m.productId}>
									{m.alias} · {m.evidence}
								</small>
							))}
							<div className="mdx-line">
								<h4>人工核对</h4>
								{settings}
							</div>
							{products.length === 0 ? (
								<p>
									点击「商品与标签」添加商品别名和参考图。此分镜将保留为待匹配。
								</p>
							) : (
								<fieldset disabled={locked || busy}>
									{products.map(
										({ id, alias, revision, images, appearance }) => (
											<label className="mdx-product" key={id}>
												<input
													type="checkbox"
													checked={selected.products.some((p) => p.id === id)}
													onChange={(e) =>
														onSku({
															...selected,
															products: e.target.checked
																? [
																		...selected.products.filter(
																			(p) => p.id !== id,
																		),
																		{ id, alias, revision },
																	]
																: selected.products.filter((p) => p.id !== id),
														})
													}
												/>
												{images[0] && (
													<img
														alt={alias}
														src={images[0].url}
														width={40}
														height={40}
													/>
												)}{" "}
												{alias} · v{revision} <small>{appearance}</small>
											</label>
										),
									)}
									<button
										type="button"
										onClick={() => onSku({ products: [], evidence: "" })}
									>
										清除匹配
									</button>
									<input
										aria-label="商品判断依据"
										placeholder="必填 · 写下画面中能核实的文字或包装特征"
										value={selected.evidence}
										onChange={(e) =>
											onSku({ ...selected, evidence: e.target.value })
										}
									/>
									<small>
										随分镜保存或确认入库生效。仅勾选画面中能核实的商品。
									</small>
								</fieldset>
							)}
							<div className="mdx-line">
								<button
									type="button"
									className="mdx-primary"
									onClick={() => set(null)}
								>
									返回审核
								</button>
							</div>
						</>
					) : (
						<>
							<p>
								用原片秒数标出完整动作及可用范围。拆合会生成待审核分镜，原有回执可追溯。
							</p>
							{!locked && (
								<Bounds
									draft={draft}
									duration={duration}
									update={onRange}
									close={() => set(null)}
								/>
							)}
							{dirty ? (
								<p>请先保存当前修改，再拆合分镜或管理动作分组。</p>
							) : (
								<fieldset disabled={locked || busy}>
									{editable ? (
										<div className="mdx-line">
											<input
												type="number"
												step="0.001"
												value={at}
												aria-label="拆分秒数"
												onChange={(e) => setAt(e.target.value)}
											/>
											<button
												type="button"
												onClick={() => setAt(String(sec(playhead)))}
											>
												用播放位置
											</button>
											<button type="button" onClick={() => action("split")}>
												按秒拆分
											</button>
											{derived && (
												<button type="button" onClick={() => action("undo")}>
													撤销拆合
												</button>
											)}
										</div>
									) : (
										<p>已确认分镜只调整分组。需要拆合时请使用未发布草稿。</p>
									)}
									<h4>选择关联分镜</h4>
									<input
										placeholder="在筛选结果中找分镜"
										aria-label="查找关联分镜"
										value={keyword}
										onChange={(e) => search(e.target.value)}
									/>
									<div className="mdx-scroll">
										{candidates
											.filter((s) => s.name.includes(keyword))
											.map((s) => (
												<label key={s.id}>
													<input
														type="checkbox"
														checked={others.includes(s.id)}
														onChange={(e) =>
															select(
																e.target.checked
																	? [...others, s.id]
																	: others.filter((k) => k !== s.id),
															)
														}
													/>
													{s.sourceId === draft.sourceId ? "同片" : "其他原片"}{" "}
													· {sec(s.startTicks)}–{sec(s.endTicks)}s · {s.name}
												</label>
											))}
										{!candidates.length && (
											<p>暂无可关联分镜，可先清空筛选。</p>
										)}
									</div>
									<div className="mdx-line">
										{editable && (
											<button
												type="button"
												disabled={
													!active.length ||
													active.some((s) => !here.includes(s))
												}
												onClick={() => action("merge")}
											>
												合并相邻段
											</button>
										)}
										<button
											type="button"
											disabled={!active.length}
											onClick={() => action("group")}
										>
											标为同一动作
										</button>
										{!group.startsWith(draft.sourceId + "-") && (
											<button type="button" onClick={() => action("ungroup")}>
												移出动作组
											</button>
										)}
									</div>
								</fieldset>
							)}
						</>
					)}
					<details>
						<summary>来源与回执 · {origins.length}</summary>
						{origins.map((o, i) => (
							<small key={o.shotId + i}>
								{sec(o.start)}–{sec(o.end)} 秒 · v{o.revision} ·{" "}
								{o.receipt || o.shotId}
							</small>
						))}
					</details>
					{!draft.directUpload && (
						<button type="button" disabled={busy || dirty} onClick={openSource}>
							<Film />
							查看原片工具
						</button>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}
export function Tray({
	items,
	update,
	data,
	sku,
	disabled,
}: {
	items: Picked[];
	update: (items: Picked[]) => void;
	data: LibraryState;
	sku: string;
	disabled: boolean;
}) {
	const [name, rename] = useState("分镜组合");
	const [busy, wait] = useState(false);
	const [productId, product] = useState("");
	const request = useRef({ value: "", key: "" });
	const ids = items.map((i) => i.id);
	async function compose() {
		wait(true);
		try {
			if (!data.libraryId) throw Error("请先选择素材库");
			const value = JSON.stringify([name, productId, ids, data.libraryId]);
			if (request.current.value !== value)
				request.current = { value, key: crypto.randomUUID() };
			const task = await api<{
				id: string;
				revision: number;
				projectId: string;
				status: string;
			}>("studio-rules", "POST", {
				action: "sequence",
				requestId: request.current.key,
				productId,
				name,
				releaseIds: ids,
			});
			if (task.status !== "editable") {
				const reply = await fetch("/api/production", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-footage-library": data.libraryId,
						"x-requested-with": "moirai-footage",
					},
					body: JSON.stringify({
						taskId: task.id,
						baseRevision: task.revision,
					}),
				});
				const r = await reply.json();
				if (!reply.ok || r.projectId !== task.projectId)
					throw Error(r.error ?? "工程写入失败，请到制作中心查看任务");
			}
			window.location.assign("/editor/" + encodeURIComponent(task.projectId));
		} catch (e) {
			issue(e);
			wait(false);
		}
	}
	if (items.length === 0) return null;
	return (
		<Dialog
			onOpenChange={(v) => {
				if (v) product(sku === "unmatched" ? "" : sku);
			}}
		>
			<DialogTrigger asChild>
				<button type="button" className="mdx-primary" disabled={disabled}>
					<FileVideo />
					已选 {items.length} · 建工程
				</button>
			</DialogTrigger>
			<DialogContent className="mdx-dialog" aria-describedby={undefined}>
				<DialogHeader>
					<DialogTitle>按选镜顺序建工程</DialogTitle>
				</DialogHeader>
				<div className="mdx-line">
					<input
						value={name}
						aria-label="工程名称"
						onChange={(e) => rename(e.target.value)}
					/>
					<select
						aria-label="工程商品"
						value={productId}
						onChange={(e) => product(e.target.value)}
					>
						<option value="">未指定商品</option>
						{data.products?.map((p) => (
							<option value={p.id} key={p.id}>
								{p.alias}
							</option>
						))}
					</select>
				</div>
				{items.map((s, i) => (
					<div key={s.id} className="mdx-line">
						<span>
							{i + 1}. {s.name} · {sec(s.duration)}s
						</span>
						<span className="mdx-space" />
						{[-1, 1].map((k) => (
							<button
								type="button"
								aria-label={k === 1 ? "下移" : "上移"}
								key={k}
								disabled={busy || !items[i + k]}
								onClick={() => {
									const copy = [...items];
									copy.splice(i, 1);
									copy.splice(i + k, 0, s);
									update(copy);
								}}
							>
								{k === 1 ? <ArrowDown /> : <ArrowUp />}
							</button>
						))}
						<button
							type="button"
							aria-label="移除分镜"
							disabled={busy}
							onClick={() => update(items.filter((v) => v.id !== s.id))}
						>
							<X />
						</button>
					</div>
				))}
				<button
					type="button"
					className="mdx-primary"
					disabled={busy || !name.trim()}
					onClick={compose}
				>
					{busy ? "正在建立…" : "在主时间线打开"}
				</button>
			</DialogContent>
		</Dialog>
	);
}
