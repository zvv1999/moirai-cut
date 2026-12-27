"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
	ArrowLeft,
	ArrowUpRight,
	ChevronRight,
	History,
	Plus,
	RefreshCw,
} from "lucide-react";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { ImportPolicy, ReferenceReadout, PolicyPanel, type Policy } from "./editorial-policy";
import { api } from "./library-api";
import { StudioCenter } from "./studio-center";
import { ProductionPanel } from "./production-panel";
import type { AssetBody, Pin } from "./production-types";
import type { LibraryState } from "./types";

type Asset = Pin &
	Pick<AssetBody, "component" | "grant" | "style"> & {
		name: string;
		kind: string;
		at?: number;
		tasks: string[];
		slotCount: number;
        policy?:Policy;
		fixed?: boolean;
		referenceId?: string;
		notes?: string;
		sha256: string;
	};
type Cut = {
	originKind: string;
	order: number;
	key: string;
	sourceName: string;
	shotIds: string[];
	fromTicks: number | null;
	endTicks: number | null;
	startTicks: number;
	durationTicks: number;
	reason: string;
	locked: boolean;
	releaseId: string;
	shotRevision?: number;
	alternatives?: { source: string; score: number }[];
};
type Campaign = {
	channel: string;
	from: number;
	to: number;
	projectRevision: number;
};
type Run = {
	referenceId: string;
	id: string;
	name: string;
	at: number;
	revision: number;
	status: string;
	mode: string;
	projectId: string;
	projectRevision: number;
	sku: string;
	cuts: Cut[];
	pins: Pin[];
	gaps: { reason?: string; key: string }[];
	delivery?: {
		projectRevision: number;
		videoName: string;
		videoSha256: string;
	};
	feedback: {
		at: number;
		event: {
			campaign?: Campaign;
			creativeId: string;
			metrics: Record<string, number>;
			note: string;
		};
	}[];
};
const kinds: Record<string, string> = {
	rule: "剪辑规则",
	template: "剪辑模板",
	style: "文字样式",
	font: "品牌字体",
	tracks: "多轨方案",
	component: "组件",
	motion: "动效",
	voice: "音色授权",
	rights: "媒体授权",
	reference: "参考工程",
};
const states: Record<string, string> = {
	ready: "可制作",
	applying: "写入中",
	paused: "已暂停",
	editable: "可编辑",
	cancelled: "已取消",
	failed: "失败",
	gaps: "待补镜",
	delivered: "已交付",
};
const titles: Record<string, string> = {
	views: "播放",
	clicks: "点击",
	orders: "成交",
	spend: "花费",
};
const key = (p: Pin) => p.id + ":" + p.revision;
const date = (n?: number) =>
	n ? new Date(n * 1000).toLocaleDateString("zh-CN") : "";
const secs = (n: number) => Number((n / 120000).toFixed(3)) + "s";
const message = (e: unknown) => (e instanceof Error ? e.message : "读取失败");
function GrantExpiry({ expiresAt }: { expiresAt: number }) {
	const [now, setNow] = useState(Date.now);
	const remaining = expiresAt * 1000 - now;
	useEffect(() => {
		if (remaining <= 0) return;
		// Browser timers are limited to a signed 32-bit delay.
		const timer = window.setTimeout(
			() => setNow(Date.now()),
			Math.min(remaining, 2_147_483_647),
		);
		return () => window.clearTimeout(timer);
	}, [remaining]);
	return remaining > 0 ? "有效至 " + date(expiresAt) : "授权已失效";
}

function Create({ reload, fonts }: { reload: () => void; fonts: Asset[] }) {
	const [open, show] = useState(false);
	const [kind, choose] = useState("style");
	const [busy, wait] = useState(false);
	const [error, fail] = useState("");
	const grant = kind === "voice" || kind === "rights";
	async function save(form: HTMLFormElement) {
		const fields = new FormData(form);
		const read = (name: string) => String(fields.get(name) ?? "").trim();
		wait(true);
		fail("");
		try {
			if (kind === "font") {
				const file = fields.get("file");
				if (
					!(file instanceof File) ||
					!file.size ||
					file.size > 32 * 1024 * 1024
				)
					throw Error("请选择不超过 32 MB 的字体文件");
				const buf = await crypto.subtle.digest(
					"SHA-256",
					await file.arrayBuffer(),
				);
				const hash = Array.from(new Uint8Array(buf), (v) =>
					v.toString(16).padStart(2, "0"),
				).join("");
				await api("fonts/" + hash, "POST", file);
			} else {
				const font = fonts.find((f) => f.id === read("font"));
				await api("creative", "POST", {
					name: read("name"),
					kind,
					baseRevision: 0,
					content: {
						notes: read("notes"),
						...(kind === "style" && {
							style: {
								font: font?.name ?? read("family"),
								size: Number(read("size")),
								color: read("color"),
								y: Number(read("y")),
								...(font && {
									fontSha256: font.sha256,
									fallback: read("family"),
								}),
							},
						}),
						...(kind === "component" && {
							component: { kind: read("type"), parameter: read("parameter") },
						}),
						...(grant && {
							grant: {
								assetRef: read("ref"),
								scope: read("scope"),
								authorizationRef: read("grant"),
								expiresAt:
									new Date(read("expires") + "T23:59:59").valueOf() / 1000,
							},
						}),
					},
				});
			}
			toast.success("创作资产已保存");
			show(false);
			reload();
		} catch (e) {
			fail(message(e));
		} finally {
			wait(false);
		}
	}
	return (
		<Dialog
			open={open}
			onOpenChange={(v) => {
				if (!busy) {
					fail("");
					show(v);
				}
			}}
		>
			<DialogTrigger asChild>
				<button type="button">
					<Plus />
					登记资产
				</button>
			</DialogTrigger>
			<DialogContent className="mdx-dialog" aria-describedby={undefined}>
				<DialogHeader>
					<DialogTitle>登记创作资产</DialogTitle>
				</DialogHeader>
				<form
					className="mdx-form"
					onSubmit={(e) => {
						e.preventDefault();
						void save(e.currentTarget);
					}}
				>
					<label>
						类型
						<select value={kind} onChange={(e) => choose(e.target.value)}>
							{["style", "component", "font", "voice", "rights"].map((k) => (
								<option key={k} value={k}>
									{kinds[k]}
								</option>
							))}
						</select>
					</label>
					{kind === "font" ? (
						<label>
							已授权的本地字体
							<input type="file" name="file" required accept=".otf,.ttf" />
						</label>
					) : (
						<>
							<label>
								名称
								<input name="name" required />
							</label>
							{kind === "style" && (
								<>
									<label>
										字体
										<select name="font">
											<option value="">系统字体</option>
											{fonts.map((f) => (
												<option key={f.id} value={f.id}>
													{f.name}
												</option>
											))}
										</select>
									</label>
									<label>
										系统或回退字体
										<input name="family" required defaultValue="PingFang SC" />
									</label>
									<div className="mdx-line">
										<label>
											字号
											<input
												type="number"
												name="size"
												min="6"
												max="400"
												defaultValue="56"
												required
											/>
										</label>
										<label>
											垂直偏移
											<input
												type="number"
												name="y"
												min="-8192"
												max="8192"
												defaultValue="0"
												required
											/>
										</label>
										<label>
											文字颜色
											<input type="color" name="color" defaultValue="#ffffff" />
										</label>
									</div>
								</>
							)}
							{kind === "component" && (
								<>
									<label>
										组件类型
										<select name="type">
											<option value="text">文案</option>
											<option value="price">价格</option>
										</select>
									</label>
									<label>
										参数名
										<input
											name="parameter"
											required
											pattern="[a-zA-Z0-9_\-]+"
											placeholder="例如 price"
										/>
									</label>
								</>
							)}
							{grant && (
								<>
									<p>
										登记已有授权记录。编号使用英文、数字、下划线或短横线。请勿填写密钥。
									</p>
									<label>
										资产编号
										<input name="ref" required />
									</label>
									<label>
										授权凭据编号
										<input name="grant" required />
									</label>
									<label>
										使用范围编号
										<input name="scope" required />
									</label>
									<label>
										有效至
										<input name="expires" type="date" required />
									</label>
								</>
							)}
							<label>
								说明
								<input name="notes" />
							</label>
						</>
					)}
					{error && <p role="alert">{error}</p>}
					<button className="mdx-primary" type="submit" disabled={busy}>
						保存资产
					</button>
				</form>
			</DialogContent>
		</Dialog>
	);
}
function Feedback({ run, reload }: { run: Run; reload: () => void }) {
	const [busy, wait] = useState(false);
	const delivery = run.delivery;
	async function record(form: HTMLFormElement) {
		if (!delivery) return;
		const d = new FormData(form);
		const get = (k: string) => String(d.get(k) ?? "").trim();
		const metrics = Object.fromEntries(
			Object.keys(titles)
				.filter((k) => get(k))
				.map((k) => [k, Number(get(k))]),
		);
		if (!Object.keys(metrics).length) {
			toast.error("请填写至少一项实际投放数据");
			return;
		}
		wait(true);
		try {
			await api("productions/" + run.id, "POST", {
				baseRevision: run.revision,
				event: "feedback",
				creativeId: get("creative"),
				note: get("note"),
				metrics,
				campaign: {
					channel: get("channel"),
					from: new Date(get("from") + "T00:00:00").valueOf() / 1000,
					to: new Date(get("to") + "T23:59:59").valueOf() / 1000,
					projectRevision: delivery.projectRevision,
				},
			});
			form.reset();
			reload();
			toast.success("已记录到该交付版本");
		} catch (e) {
			toast.error(message(e));
		} finally {
			wait(false);
		}
	}
	return (
		<div className="mdx-block">
			<h3>投放反馈 · {run.feedback.length}</h3>
			{run.feedback.map(({ at, event: v }, i) => (
				<div className="mdx-note" key={i}>
					{v.campaign
						? `${v.campaign.channel} · ${date(v.campaign.from)} – ${date(v.campaign.to)} · 交付 v${v.campaign.projectRevision}`
						: date(at)}{" "}
					· {v.creativeId}
					<p>
						{Object.entries(v.metrics ?? {})
							.map(([k, n]) => (titles[k] ?? k) + " " + n)
							.join(" · ")}
						&emsp;{v.note}
					</p>
				</div>
			))}
			{run.mode === "preview" ||
			run.status !== "delivered" ||
			!delivery ||
			run.gaps.length > 0 ? (
				<p>只有完成正式交付、无缺镜的工程可以记录投放。</p>
			) : (
				<details>
					<summary>登记交付 v{delivery.projectRevision} 的投放数据</summary>
					<form
						className="mdx-form"
						onSubmit={(e) => {
							e.preventDefault();
							void record(e.currentTarget);
						}}
					>
						<div className="mdx-line">
							<input
								placeholder="渠道"
								aria-label="投放渠道"
								name="channel"
								required
							/>
							<input
								name="creative"
								placeholder="创意编号"
								aria-label="创意编号"
								required
							/>
							<label>
								开始
								<input type="date" name="from" required />
							</label>
							<label>
								结束
								<input type="date" name="to" required />
							</label>
						</div>
						<div className="mdx-line">
							{Object.entries(titles).map(([k, n]) => (
								<label key={k}>
									{n}
									<input
										type="number"
										min="0"
										step={k === "spend" ? "0.01" : "1"}
										name={k}
										placeholder="未提供"
									/>
								</label>
							))}
						</div>
						<input
							name="note"
							aria-label="反馈依据"
							placeholder="数据来源或说明"
							required
						/>
						<button type="submit" className="mdx-primary" disabled={busy}>
							保存反馈
						</button>
					</form>
				</details>
			)}
		</div>
	);
}
type Props = {
	dirtyRef: { current: boolean };
	reference?: LibraryState["sources"][number];
	data: LibraryState;
	tab: "assets" | "projects";
	task: string;
	asset: string;
	usage: string;
	sku: string;
	onProjects: (id: string, shot?: string) => void;
	onAsset: (id: string) => void;
	onShot: (id: string) => void;
};
export function CreativeDesk({
	dirtyRef,
	reference,
	data,
	tab,
	task,
	asset,
	usage,
	sku,
	onProjects,
	onAsset,
	onShot,
}: Props) {
	const [assets, list] = useState<Asset[]>([]);
	const [runs, tasks] = useState<Run[]>([]);
	const [error, fail] = useState("");
	const [busy, wait] = useState(true);
	const [query, find] = useState("");
	const [filter, change] = useState("");
	const [version, bump] = useState(0);
	const [editing, edit] = useState<"new" | "rule" | "run" | null>(
		asset === "new" && tab === "assets" ? "new" : null,
	);
	const [history, all] = useState(false);
	const reload = () => bump((i) => i + 1);
	useEffect(() => {
		let live = true;
		wait(true);
		fail("");
		Promise.all([
			api<{ items: Asset[] }>("asset-directory"),
			api<{ runs: Run[] }>(
				"usage" + (usage ? "?shotId=" + encodeURIComponent(usage) : ""),
			),
		])
			.then(([a, b]) => {
				if (live) {
					list(a.items);
					tasks(b.runs);
				}
			})
			.catch((e) => {
				if (live) fail(message(e));
			})
			.finally(() => {
				if (live) wait(false);
			});
		return () => {
			live = false;
		};
	}, [version, usage]);
	const catalogue = tab === "assets";
	const contains = (...v: (string | undefined)[]) =>
		v.join(" ").toLowerCase().includes(query.trim().toLowerCase());
	const versions = new Map<string, number>();
	for (const item of assets)
		versions.set(item.id, Math.max(versions.get(item.id) ?? 0, item.revision));
	const entries = assets.filter(
		(a) =>
			(history || a.revision === versions.get(a.id) || key(a) === asset) &&
			(!filter || filter === a.kind) &&
			contains(
				a.name,
				a.id,
				a.notes,
				a.grant?.scope,
				a.grant?.assetRef,
				kinds[a.kind],
				a.referenceId,
			),
	);
	const records = runs.filter(
		(r) =>
			(!filter ||
				(filter === "preview" ? r.mode === "preview" : r.mode !== "preview")) &&
			contains(
				r.name,
				r.id,
				r.projectId,
				r.sku,
				...r.cuts.map((c) => c.sourceName),
			),
	);
	const a = entries.find((v) => key(v) === asset) ?? entries[0];
	const r = records.find((v) => v.id === task) ?? records[0];
	const selectAsset = (k: string) => {
		change("");
		find("");
		onAsset(k);
	};
	const showSaved=(next:string)=>{reload();selectAsset(next);};
    if (editing)
		return (
			<div className="material-workspace mdx-edit">
				<div className="mdx-line">
					<button
						type="button"
						onClick={() => {
							if (dirtyRef.current && !window.confirm("放弃未保存的模板修改？"))
								return;
							edit(null);
							if (asset === "new") onAsset("");
							reload();
						}}
					>
						<ArrowLeft />
						返回{catalogue ? "创作资产" : "工程与反馈"}
					</button>
				</div>
				<ProductionPanel
					dirtyRef={dirtyRef}
					data={data}
					source={reference}
					initialTask={editing === "run" ? (r?.id ?? "") : ""}
					initialSku={sku}
					initialPin={
						editing === "rule" && a
							? { id: a.id, revision: a.revision }
							: undefined
					}
				/>
			</div>
		);
	const pinned = (p: Pin) => assets.find((v) => key(v) === key(p));
	const matching = (t: Run) => t.cuts.filter((c) => c.shotIds.includes(usage));
	return (
		<div className="mdx-desk">
			<div className="mdx-line mdx-path">
				{usage && !catalogue && (
					<>
						<button type="button" onClick={() => onShot(usage)}>
							<ArrowLeft />
							返回分镜
						</button>
						<button type="button" onClick={() => onProjects("")}>
							清除分镜限定
						</button>
					</>
				)}
				<input
					placeholder={
						catalogue ? "查名称、编号或授权范围" : "查工程、商品或原片"
					}
					aria-label={catalogue ? "搜索创作资产" : "搜索工程"}
					value={query}
					onChange={(e) => find(e.target.value)}
				/>
				<select
					aria-label={catalogue ? "资产类型" : "工程类型"}
					value={filter}
					onChange={(e) => change(e.target.value)}
				>
					<option value="">{catalogue ? "全部类型" : "全部工程"}</option>
					{catalogue ? (
						Object.entries(kinds).map(([k, v]) => (
							<option key={k} value={k}>
								{v} ·{" "}
								{
									assets.filter(
										(i) => i.kind === k && i.revision === versions.get(i.id),
									).length
								}
							</option>
						))
					) : (
						<>
							<option value="preview">内部试剪</option>
							<option value="formal">正式制作</option>
						</>
					)}
				</select>
				{catalogue && (
					<label>
						<input
							checked={history}
							type="checkbox"
							onChange={(e) => all(e.target.checked)}
						/>
						显示历史版本
					</label>
				)}
				<span className="mdx-muted">
					{catalogue ? entries.length + " 项" : records.length + " 个工程"}
				</span>
				<span className="mdx-space" />
				{catalogue ? (
					<>
						<ImportPolicy onOpen={showSaved}/>
                        <Create
							fonts={assets.filter((v) => v.kind === "font")}
							reload={reload}
						/>
						<button
							type="button"
							onClick={() => edit("new")}
						>
							<Plus />
							新建剪辑模板
						</button>
					</>
				) : (
					<StudioCenter />
				)}
				<button
					type="button"
					disabled={busy}
					onClick={reload}
					aria-label="刷新记录"
				>
					<RefreshCw />
				</button>
			</div>
			{error ? (
				<p className="footage-error" role="alert">
					{error}
				</p>
			) : (
				<div className="mdx-split">
					<aside className="mdx-list">
						{catalogue
							? entries.map((v) => (
									<button
										type="button"
										key={key(v)}
										aria-pressed={v === a}
										onClick={() => onAsset(key(v))}
									>
										<small>
											{kinds[v.kind]} ·{" "}
											{v.fixed ? date(v.at) || "固定引用" : "v" + v.revision}
										</small>
										<strong>{v.name}</strong>
										<small>
											{v.slotCount ? v.slotCount + " 镜 · " : ""}
											{v.tasks.length} 个工程引用
										</small>
									</button>
								))
							: records.map((v) => (
									<button
										type="button"
										key={v.id}
										aria-pressed={v === r}
										onClick={() => onProjects(v.id, usage)}
									>
										<small>
											{v.mode === "preview" ? "内部试剪" : "正式制作"} ·{" "}
											{states[v.status] ?? v.status} · {date(v.at)}
										</small>
										<strong>{v.name}</strong>
										<small>
											{v.cuts.length} 镜 ·{" "}
											{usage
												? "当前分镜使用 " + matching(v).length + " 次"
												: v.sku || "未指定商品"}{" "}
											· {v.id.slice(0, 8)}
										</small>
									</button>
								))}
					</aside>
					{catalogue && a ? (
						<main className="mdx-main" key={key(a)}>
							<small>
								{kinds[a.kind]} · {a.fixed ? "固定引用" : "版本 " + a.revision}{" "}
								· {date(a.at)}
							</small>
							<div className="mdx-line">
								<h2>{a.name}</h2>
								<span className="mdx-space" />
								{a.kind==="template" && (
									<button
										type="button"
										className="mdx-primary"
										onClick={() => edit("rule")}
									>
										查看模板与制作
										<ChevronRight />
									</button>
								)}
							</div>
							{a.policy?<PolicyPanel name={a.name} policy={a.policy} pin={a} onSave={showSaved} open={selectAsset}/>:<p>{a.kind==="template"?"固定镜位与时长，可替换素材。跨商品前请检查文案、口播和权益。":a.notes}</p>}
                            {a.kind==="reference"&&<ReferenceReadout id={a.id} onSave={showSaved}/>}
                            <details className="ed-history"><summary>来源、历史版本和工程引用（{a.tasks.length}）</summary>
							<div className="mdx-block">
								<h3>来源与版本</h3>
								<p>资产编号&emsp;{a.id}</p>
								{a.referenceId && (
									<button
										type="button"
										onClick={() => selectAsset(a.referenceId + ":1")}
									>
										查看参考工程 · {a.referenceId.slice(0, 10)}
										<ArrowUpRight />
									</button>
								)}
								{a.style && (
									<p>
										{a.style.font} · {a.style.size}px · {a.style.color} · 偏移{" "}
										{a.style.y}
									</p>
								)}
								{a.component && (
									<p>
										组件参数 · {a.component.parameter}&emsp;{a.component.sourceRef}
									</p>
								)}
								{a.grant && (
									<>
										<p>
											<GrantExpiry expiresAt={a.grant.expiresAt} />
											&emsp;范围 · {a.grant.scope}
										</p>
										<p>
											资产 · {a.grant.assetRef}&emsp;凭据 ·{" "}
											{a.grant.authorizationRef}
										</p>
									</>
								)}
								<div className="mdx-line">
									{!a.fixed &&
										assets
											.filter((v) => v.id === a.id)
											.map((v) => (
												<button
													type="button"
													key={key(v)}
													aria-pressed={a === v}
													onClick={() => selectAsset(key(v))}
												>
													<History />v{v.revision}
												</button>
											))}
								</div>
								<details>
									<summary>文件或内容校验值</summary>
									<small>{a.sha256}</small>
								</details>
							</div>
							<div className="mdx-block">
								<h3>工程引用 · {a.tasks.length}</h3>
								{runs
									.filter((t) => a.tasks.includes(t.id))
									.map((t) => (
										<button
											type="button"
											className="mdx-use"
											key={t.id}
											onClick={() => onProjects(t.id)}
										>
											{t.name} · {date(t.at)} · {t.id.slice(0, 8)} ·{" "}
											{t.mode === "preview" ? "内部试剪" : "正式制作"} ·{" "}
											{t.cuts.length} 镜 <ArrowUpRight />
										</button>
									))}
								{!a.tasks.length && <p>该版本尚无制作记录。</p>}
							</div>
						</details></main>
					) : !catalogue && r ? (
						<main className="mdx-main" key={r.id + usage}>
							<small>
								{r.mode === "preview" ? "内部试剪" : "正式制作"} ·{" "}
								{states[r.status] ?? r.status} · 工程 v{r.projectRevision} ·{" "}
								{date(r.at)}
							</small>
							<div className="mdx-line">
								<h2>{r.name}</h2>
								<span className="mdx-space" />
								<button type="button" onClick={() => edit("run")}>
									制作详情
								</button>
								{r.projectRevision > 0 && (
									<a
										className="mdx-primary"
										href={"/editor/" + encodeURIComponent(r.projectId)}
									>
										打开主时间线
										<ArrowUpRight />
									</a>
								)}
							</div>
							<p>
								{r.sku &&
									((data.products ?? []).find((p) => p.id === r.sku)?.alias ??
										r.sku)}
								&emsp;{r.cuts.length} 镜 · {r.gaps.length} 处缺口&emsp;
								{r.delivery?.videoName}
							</p>
							<div className="mdx-line">
								{r.pins.map((p) => (
									<button
										key={key(p)}
										type="button"
										onClick={() => onAsset(key(p))}
									>
										{pinned(p)?.name ?? p.id} · v{p.revision}
										<ArrowUpRight />
									</button>
								))}
							</div>
							{r.referenceId && (
								<button
									type="button"
									onClick={() => onAsset(r.referenceId + ":1")}
								>
									参考工程 · {r.referenceId.slice(0, 8)}
									<ArrowUpRight />
								</button>
							)}
							{r.gaps.map((g) => (
								<p key={g.key}>
									{g.key} · {g.reason}
								</p>
							))}
							<Feedback run={r} reload={reload} />
							<div className="mdx-block">
								<h3>制作记录中的采用区间</h3>
								<p>
									保留生成时的原片时间和镜头依据。后续手工改剪请在主时间线查看。
								</p>
								{(usage ? matching(r) : r.cuts).map((c) => (
									<section className="mdx-cut" key={c.key}>
										<b>{String(c.order).padStart(2, "0")}</b>
										<div>
											<strong>
												{c.originKind === "sync"
													? "工程同期声源片 · "
													: c.originKind === "generated"
														? "补充镜头 · "
														: ""}
												{c.sourceName ?? "未关联原片"} {c.locked && " · 已锁定"}
											</strong>
											<p>
												原片{" "}
												{c.fromTicks === null || c.endTicks === null
													? "待核对"
													: secs(c.fromTicks) + " – " + secs(c.endTicks)}
												&emsp;工程 {secs(c.startTicks)} 起 · {secs(c.durationTicks)}
												&emsp;{c.shotRevision ? "分镜 v" + c.shotRevision : ""}
											</p>
											<details>
												<summary>选镜依据与版本</summary>
												<p>{c.reason || "按选镜清单采用"}</p>
												<small>{c.releaseId}</small>
												{c.alternatives?.map((v, i) => (
													<p key={i}>
														候选 · {v.source} · {v.score}
													</p>
												))}
											</details>
										</div>
										<div>
											{c.originKind === "sync" && r.referenceId && (
												<button
													type="button"
													onClick={() => onAsset(r.referenceId + ":1")}
												>
													查看参考
													<ArrowUpRight />
												</button>
											)}
											{c.shotIds.map((id, i) => (
												<button
													type="button"
													key={id}
													onClick={() => onShot(id)}
												>
													查看分镜{c.shotIds.length > 1 ? i + 1 : ""}
													<ArrowUpRight />
												</button>
											))}
										</div>
									</section>
								))}
							</div>
						</main>
					) : (
						<div className="footage-empty">
							{busy
								? "正在读取素材库…"
								: usage
									? "该分镜还没有工程使用记录"
									: catalogue
										? "未找到创作资产，可从参考工程提取第一条规则"
										: "未找到工程记录，可在分镜页加入选镜"}
						</div>
					)}
				</div>
			)}
		</div>
	);
}
