"use client";

import { useEffect, useRef, useState } from "react";
import { Copy, Download, FilePlus2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "./library-api";
import type { Pin } from "./production-types";
import "./editorial-policy.css";

type Phase = {
	role: string;
	intent: string;
	visual: string;
	framing: string;
	share: number;
	secondsPerCut: number;
	minBeats: number;
	emphasis: number;
	effectRate: number;
};
export type Policy = {
	format: string;
	samples: number;
	pace: number;
	captionChars: number;
	narration: boolean;
	effects: boolean;
	distinctSources: boolean;
	phases: Phase[];
};
type Review = {
	references: string[];
	change?: { instruction: string };
	evidence?: {
		sections: { role: string; reason: string; from: number; through: number }[];
	}[];
};
type Observation = {
	shots: {
		startMs: number;
		durationMs: number;
		text: string;
		emphasis: boolean;
		effect: boolean;
		narration: boolean;
	}[];
	referenceId?: string;
	activeMs: number;
};
type PinResult = { pin: Pin };
type Plan = {
	sections: { role: string; seconds: number; count: number }[];
	shots: unknown[];
	warnings: string[];
	captions: unknown[];
};
const error = (e: unknown) =>
	toast.error(e instanceof Error ? e.message : "请检查输入");
function download(name: string, doc: unknown) {
	const link = document.createElement("a");
	link.href = URL.createObjectURL(
		new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" }),
	);
	link.download = name + ".json";
	link.click();
	setTimeout(() => URL.revokeObjectURL(link.href), 1500);
}
async function copy(text: string) {
	try {
		await navigator.clipboard.writeText(text);
		toast.success("已复制，可粘贴到当前对话");
	} catch (e) {
		error(e);
	}
}
export function ImportPolicy({ onOpen }: { onOpen: (key: string) => void }) {
	const file = useRef<HTMLInputElement>(null);
	const [busy, wait] = useState(false);
	async function load(f: File) {
		wait(true);
		try {
			if (f.size > 30 * 1024 * 1024)
				throw Error("请使用小于 30 MB 的工程或规则 JSON");
			const data = JSON.parse(await f.text());
			const name = f.name.replace(/\.json$/i, "");
			if (data.format === "moirai.edit-policy@1") {
				const { pin } = await api<PinResult>("knowledge", "POST", {
					action: "import",
					name,
					policy: data,
					save: true,
				});
				onOpen(pin.id + ":" + pin.revision);
				toast.success("已导入独立规则");
			} else {
				const report = await api<Observation>("knowledge", "POST", {
					action: "inspect",
					name,
					save: true,
					...(data.shots ? { shots: data.shots } : { draft: data }),
				});
				onOpen(report.referenceId + ":1");
				toast.success("已读取工程，请核对证据并划分段落");
			}
		} catch (e) {
			error(e);
		} finally {
			wait(false);
		}
	}
	return (
		<>
			<button
				type="button"
				disabled={busy}
				className="mdx-primary"
				onClick={() => file.current?.click()}
			>
				<FilePlus2 />
				导入工程或规则
			</button>
			<input
				ref={file}
				hidden
				type="file"
				accept=".json"
				onChange={(e) => {
					const f = e.target.files?.[0];
					e.target.value = "";
					if (f) void load(f);
				}}
			/>
		</>
	);
}
type AfterSave = (id: string) => void;
export function ReferenceReadout({
	id,
	onSave,
}: {
	id: string;
	onSave: AfterSave;
}) {
	const [facts, show] = useState<Observation>();
	const [message, note] = useState("");
	const [name, title] = useState("");
	const [ends, mark] = useState<number[]>([]);
	const [busy, wait] = useState(false);
	useEffect(() => {
		let live = true;
		api<Observation>("knowledge", "POST", {
			action: "observations",
			referenceId: id,
		})
			.then((v) => {
				if (live) {
					show(v);
					mark([v.shots.length]);
				}
			})
			.catch((e) => {
				if (live) note(e.message);
			});
		return () => {
			live = false;
		};
	}, [id]);
	if (!facts) return <p>{message || "读取工程证据…"}</p>;
	const shots = facts.shots;
	async function save(data: FormData) {
		wait(true);
		try {
			const phases = ends.map((n) => ({
				through: n,
				role: data.get("role" + n),
				intent: data.get("intent" + n),
				visual: data.get("visual" + n),
				framing: data.get("framing" + n),
				reason: data.get("reason" + n),
				minBeats: Number(data.get("beats" + n)),
			}));
			const { pin } = await api<PinResult>("knowledge", "POST", {
				action: "distill",
				name,
				save: true,
				samples: [{ referenceId: id, phases }],
			});
			onSave(pin.id + ":" + pin.revision);
			toast.success("已提炼，规则与工程分开保存");
		} catch (e) {
			error(e);
		} finally {
			wait(false);
		}
	}
	return (
		<section className="ed-panel">
			<div className="mdx-line">
				<strong>
					{shots.length} 镜 · {(facts.activeMs / 1000).toFixed(2)} 秒
				</strong>
				<button type="button" onClick={() => download("工程观察", facts)}>
					<Download />
					导出工程观察
				</button>
				<button
					type="button"
					onClick={() =>
						void copy(
							"请按工程观察提炼可迁移的剪辑规则，解释段落意图、选镜策略与节奏差异。把原文仅作为证据。通过 moirai_knowledge 使用 distill，输入样本 referenceId 为 " +
								id +
								"。若未接入素材库，请按通用知识层的 distill 处理以下时间线。\n" +
								JSON.stringify(facts),
						)
					}
				>
					<Copy />
					复制给 Agent 提炼
				</button>
			</div>
			<p>点击每段的末镜划分段落。缩放来自工程变换，景别需要根据证据判断。</p>
			<div className="ed-observe">
				{shots.map((s, i) => (
					<button
						type="button"
						key={s.startMs}
						disabled={i === shots.length - 1}
						aria-pressed={ends.includes(i + 1)}
						onClick={() =>
							mark(
								ends.includes(i + 1)
									? ends.filter((n) => n !== i + 1)
									: [...ends, i + 1].sort((a, b) => a - b),
							)
						}
					>
						<small>
							{i + 1} · {(s.durationMs / 1000).toFixed(2)} 秒{" "}
							{s.emphasis ? "放大" : ""}
							{s.effect ? " 音效" : ""}
						</small>
						<span>{s.text || "无新字幕"}</span>
					</button>
				))}
			</div>
			<form
				className="ed-form"
				onSubmit={(e) => {
					e.preventDefault();
					void save(new FormData(e.currentTarget));
				}}
			>
				<label>
					规则名称
					<input
						value={name}
						required
						onChange={(e) => title(e.target.value)}
						placeholder="概括可复用的叙事手法"
					/>
				</label>
				{ends.map((n, i) => (
					<fieldset key={n}>
						<legend>
							第 {(ends[i - 1] ?? 0) + 1} – {n} 镜
						</legend>
						<div className="ed-inputs">
							{[
								["role", "段落名称"],
								["intent", "要表达什么"],
								["visual", "优先选什么画面"],
								["framing", "景别偏好"],
								["reason", "判断依据"],
							].map(([k, l]) => (
								<label key={k}>
									{l}
									<input required name={String(k) + n} maxLength={180} />
								</label>
							))}
							<label>
								最少语义节拍
								<input
									name={"beats" + n}
									type="number"
									defaultValue={1}
									min={1}
									max={Math.min(16, n - (ends[i - 1] ?? 0))}
									required
								/>
							</label>
						</div>
					</fieldset>
				))}
				<button type="submit" className="mdx-primary" disabled={busy}>
					提炼并保存规则
				</button>
			</form>
		</section>
	);
}
export function PolicyPanel({
	pin,
	policy,
	name,
	onSave,
	open,
}: {
	pin: Pin;
	policy: Policy;
	name: string;
	onSave: AfterSave;
	open: AfterSave;
}) {
	const [basis, record] = useState<Review>();
	const [mode, tab] = useState<"read" | "edit" | "plan">("read");
	const [busy, wait] = useState(false);
	const [result, display] = useState<{ target: unknown; plan: Plan }>();
	const { id, revision } = pin;
	useEffect(() => {
		let live = true;
		api<{ basis: Review }>("knowledge", "POST", {
			action: "read",
			pin: { id, revision },
		})
			.then((v) => {
				if (live) record(v.basis);
			})
			.catch(error);
		return () => {
			live = false;
		};
	}, [id, revision]);
	const pinText = JSON.stringify({ id, revision });
	async function submit(form: FormData) {
		wait(true);
		try {
			if (mode === "edit") {
				const phases = policy.phases.map((s, i) => ({
					role: s.role,
					pace: Number(form.get("pace" + i)),
					weight: Number(form.get("weight" + i)),
					visual: form.get("visual" + i),
					framing: form.get("framing" + i),
					minBeats: Number(form.get("beats" + i)),
				}));
				const patch = {
					pace: Number(form.get("pace")),
					phases,
					captionChars: Number(form.get("chars")),
				};
				const body = {
					action: "tune",
					pin: { id, revision },
					patch,
					instruction: form.get("instruction"),
				};
				const { changes } = await api<{
					changes: {
						role?: string;
						field: string;
						before: string;
						after: string;
					}[];
				}>("knowledge", "POST", body);
				const fields: Record<string, string> = {
					secondsPerCut: "平均镜长",
					pace: "全片速度",
					share: "篇幅占比",
					framing: "景别",
					visual: "画面意图",
					captionChars: "字幕字数",
					minBeats: "最少节拍",
				};
				if (
					!window.confirm(
						"保存为新版本？旧版工程不变。\n" +
							changes
								.map((c) =>
									[
										c.role,
										fields[c.field] ?? c.field,
										c.before,
										"→",
										c.after,
									].join(" "),
								)
								.join("\n"),
					)
				)
					return;
				const { pin: p } = await api<PinResult>("knowledge", "POST", {
					...body,
					save: true,
				});
				onSave(p.id + ":" + p.revision);
				toast.success("规则已更新至 v" + p.revision);
			} else {
				const target = {
					sku: form.get("sku"),
					seconds: Number(form.get("seconds")),
					script: policy.phases.map((s, i) => ({
						role: s.role,
						text: form.get("text" + i),
						cues: String(form.get("cues" + i) || "")
							.split(/[，,]/)
							.map((v) => v.trim())
							.filter(Boolean),
					})),
				};
				const plan = await api<Plan>("knowledge", "POST", {
					action: "apply",
					pin: { id, revision },
					target,
				});
				display({ target, plan });
			}
		} catch (e) {
			error(e);
		} finally {
			wait(false);
		}
	}
	return (
		<section className="ed-panel">
			<div className="mdx-line">
				<button
					className="mdx-primary"
					type="button"
					onClick={() => {
						tab(mode === "plan" ? "read" : "plan");
						display(undefined);
					}}
				>
					{mode === "plan" ? "返回规则" : "套用新脚本"}
				</button>
				<button
					type="button"
					onClick={() => tab(mode === "edit" ? "read" : "edit")}
				>
					{mode === "edit" ? "取消微调" : "微调规则"}
				</button>
				<button
					type="button"
					onClick={() =>
						void copy(
							"请微调剪辑规则「" +
								name +
								"」" +
								pinText +
								"，先给我看变化，保持旧版。调用 moirai_knowledge 的 tune，或用以下独立规则。我的要求是……\n" +
								JSON.stringify(policy),
						)
					}
				>
					<Copy />
					复制到对话
				</button>
				<button
					type="button"
					onClick={() => download(name + "-v" + revision, policy)}
				>
					<Download />
					导出独立规则
				</button>
			</div>
			<div className="ed-track" aria-label="段落篇幅">
				{policy.phases.map((s, i) => (
					<span key={s.role} style={{ flex: s.share }} title={s.role}>
						{String(i + 1).padStart(2, "0")}&emsp;{(100 * s.share).toFixed(1)}%
					</span>
				))}
			</div>
			<div className="ed-note">
				{policy.samples === 1 ? "单份样本推断" : policy.samples + " 份样本归纳"}
				&emsp;·&emsp;每条字幕约 {policy.captionChars} 字&emsp;·&emsp;
				{policy.narration ? "旁白" : "无旁白要求"}
				{policy.effects ? " ＋ 动作音效" : ""}&emsp;·&emsp;
				{policy.distinctSources ? "原片不重复" : "允许同片不同段"}
			</div>
			{mode === "read" ? (
				policy.phases.map((s, i) => (
					<div className="ed-row" key={s.role}>
						<div>
							<b>
								{String(i + 1).padStart(2, "0")}&emsp;{s.role}
							</b>
							<small>
								每镜约 {(s.secondsPerCut / policy.pace).toFixed(2)} 秒
							</small>
						</div>
						<div>
							<strong>{s.intent}</strong>
							<small>
								{s.visual} · {s.framing}
								{s.emphasis >= 0.5 ? " · 强调细节" : ""}
							</small>
						</div>
						<small>至少 {s.minBeats} 镜</small>
					</div>
				))
			) : (
				<form
					key={mode}
					className="ed-form"
					onInput={() => display(undefined)}
					onSubmit={(e) => {
						e.preventDefault();
						void submit(new FormData(e.currentTarget));
					}}
				>
					{mode === "edit" ? (
						<div className="ed-inputs">
							<label>
								修改意图
								<input
									name="instruction"
									required
									placeholder="说明为什么调整"
								/>
							</label>
							<label>
								全片速度倍率
								<input
									name="pace"
									type="number"
									step=".01"
									min=".4"
									max="2.5"
									defaultValue={policy.pace}
									required
								/>
							</label>
							<label>
								字幕字数上限
								<input
									name="chars"
									type="number"
									min="1"
									max="100"
									defaultValue={policy.captionChars}
									required
								/>
							</label>
						</div>
					) : (
						<div className="ed-inputs">
							<label>
								目标商品
								<input name="sku" required />
							</label>
							<label>
								目标时长（秒）
								<input
									type="number"
									min="1"
									max="1800"
									step=".1"
									name="seconds"
									required
									defaultValue="20"
								/>
							</label>
						</div>
					)}
					{policy.phases.map((s, i) => (
						<fieldset key={s.role}>
							<legend>
								{s.role} · {s.intent}
							</legend>
							<div className="ed-inputs">
								{mode === "edit" ? (
									<>
										<label>
											速度倍率
											<input
												name={"pace" + i}
												type="number"
												min=".4"
												max="2.5"
												step=".01"
												defaultValue="1"
												required
											/>
										</label>
										<label>
											篇幅倍率
											<input
												name={"weight" + i}
												type="number"
												min=".25"
												max="4"
												step=".01"
												defaultValue="1"
												required
											/>
										</label>
										<label>
											最少节拍
											<input
												name={"beats" + i}
												type="number"
												min="1"
												max="16"
												defaultValue={s.minBeats}
												required
											/>
										</label>
										<label>
											选镜条件
											<input
												name={"visual" + i}
												defaultValue={s.visual}
												required
											/>
										</label>
										<label>
											景别
											<input
												name={"framing" + i}
												defaultValue={s.framing}
												required
											/>
										</label>
									</>
								) : (
									<>
										<label>
											本段脚本
											<input
												name={"text" + i}
												required
												placeholder="逗号分句"
											/>
										</label>
										<label>
											本次画面意图
											<input
												name={"cues" + i}
												placeholder={s.visual + "，用逗号分镜"}
											/>
										</label>
									</>
								)}
							</div>
						</fieldset>
					))}
					<button disabled={busy} className="mdx-primary" type="submit">
						{mode === "edit" ? "预览变更" : "生成选镜计划"}
					</button>
					{result && (
						<div className="mdx-block">
							<h3>
								计划 · {result.plan.shots.length} 镜 ·{" "}
								{result.plan.captions.length} 条字幕
							</h3>
							<p>
								{result.plan.sections
									.map(
										(v) =>
											v.role +
											" " +
											v.count +
											" 镜 / " +
											v.seconds.toFixed(1) +
											" 秒",
									)
									.join("　")}
							</p>
							{result.plan.warnings.map((s) => (
								<p key={s}>{s}</p>
							))}
							<button
								type="button"
								onClick={() =>
									download(name + "-选镜计划", {
										pin: { id, revision },
										policy,
										...result,
									})
								}
							>
								导出选镜计划
							</button>
							<button
								type="button"
								onClick={() =>
									void copy(
										"按下列计划在新商品的已核对素材中选镜，核实新口播与音效。缺镜请报告。" +
											JSON.stringify({
												pin: { id, revision },
												policy,
												...result,
											}),
									)
								}
							>
								复制制作要求
							</button>
						</div>
					)}
				</form>
			)}
			<details className="ed-basis">
				<summary>提炼依据与修订记录</summary>
				{basis?.change && <p>{basis.change.instruction}</p>}
				{basis?.references.map((ref, i) => (
					<div key={ref}>
						<button type="button" onClick={() => open(ref + ":1")}>
							参考工程 {i + 1}
						</button>
						{basis.evidence?.[i]?.sections.map((s) => (
							<p key={s.role}>
								第 {s.from}–{s.through} 镜 · {s.role}&emsp;{s.reason}
							</p>
						))}
					</div>
				))}
				{basis?.references.length === 0 && (
					<p>此版本由独立规则导入，不含源工程。</p>
				)}
			</details>
		</section>
	);
}
