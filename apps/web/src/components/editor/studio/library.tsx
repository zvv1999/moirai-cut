import { useEffect, useState } from "react";
import { useEditor } from "@/editor/use-editor";
import { api } from "@/footage/library-api";
import { getBrowserExportHistory } from "@/export/history";
import type { Production } from "@/footage/production-types";
import {
	show,
	stamp,
	rate,
	type Project,
	type Clip,
	type Review,
	type Apply,
} from "./model";

type Job = {
	id: string;
	status: string;
	projectId: string;
	productionId?: string;
	total: number;
	completed: number;
	revision: number;
};
type Candidate = {
	id: string;
	receipt: {
		origin: string;
		producer: string;
		version: string;
		jobRef: string;
	};
	media: { sha256: string; kind: string; preview: string };
};
type Task = {
	plan: { nodes: { id: string; slot?: string }[] };
	last?: {
		steps?: { id: string; status: string; reason?: string; output?: unknown }[];
	};
	candidates?: Record<string, Candidate[]>;
	selected?: Record<string, string>;
	events?: unknown[];
};
type FileRow = { name: string; sizeBytes: number };
const statusText: Record<string, string> = {
	running: "进行中",
	completed: "完成",
	planned: "计划中",
	cancelled: "已取消",
	blocked: "已阻塞",
	failed: "失败",
	paused: "暂停",
	reused: "已复用",
	ready: "就绪",
	waiting: "等待中",
};
const status = (s: string) => statusText[s] ?? s;

function JobDetail({
	id,
	version,
	slot,
}: {
	id: string;
	version: number;
	slot?: string;
}) {
	const [data, set] = useState<Task>();
	const [error, fail] = useState("");
	useEffect(() => {
		let live = true;
		api<Task>("jobs/" + encodeURIComponent(id))
			.then((r) => {
				if (live) {
					set(r);
					fail("");
				}
			})
			.catch((e) => {
				if (live) fail(String(e));
			});
		return () => {
			live = false;
		};
	}, [id, version]);
	if (error) return <p role="alert">{error}</p>;
	if (!data) return <p>读取任务…</p>;
	return (
		<>
			{data.plan.nodes.map((n) => {
				const step = data.last?.steps?.find((s) => s.id === n.id);
				const seen = new Set<string>();
				return (
					<details key={n.id} open={!!slot && n.slot === slot}>
						<summary>
							{n.slot || n.id} · {status(step?.status ?? "planned")} · 候选{" "}
							{data.candidates?.[n.id]?.length ?? 0}
						</summary>
						{step?.reason && <p role="alert">{step.reason}</p>}
						{step?.output != null && (
							<details>
								<summary>查看输出详情</summary>
								<pre>{show(step.output)}</pre>
							</details>
						)}
						{data.candidates?.[n.id]?.map((c) => {
							const { sha256, kind, preview } = c.media;
							const Player = kind === "audio" ? "audio" : "video";
							const valid = /^job-media\/[0-9a-f]{64}$/.test(preview);
							const src = "/api/footage/" + preview;
							const current = data.selected?.[n.id] === c.id;
							const key = sha256 + ":" + c.receipt.origin;
							if (seen.has(key) && !current) return null;
							seen.add(key);
							return (
								<article key={c.id}>
									<p>
										{current ? "已选" : "历史候选"} · {kind} ·{" "}
										{c.receipt.origin} · {c.receipt.producer}{" "}
										{c.receipt.version}
									</p>
									{valid &&
										(kind === "image" || kind === "alpha" ? (
											<img className="ms-frame" src={src} alt={c.id} />
										) : kind === "audio" || kind === "video" ? (
											<Player
												className="ms-frame"
												src={src}
												preload="none"
												controls
											/>
										) : (
											<a href={src} download={c.id}>
												下载候选
											</a>
										))}
									<small>{sha256}</small>
								</article>
							);
						})}
					</details>
				);
			})}
			<details>
				<summary>任务历史</summary>
				<pre>{show(data.events)}</pre>
			</details>
		</>
	);
}

function OutputFrame({
	url,
	tick,
	version,
	current,
}: {
	url: string;
	tick: number;
	version?: number;
	current: number;
}) {
	const [frame, set] = useState("");
	const [error, fail] = useState("");
	const [node, setNode] = useState<HTMLVideoElement | null>(null);
	useEffect(() => {
		set("");
		fail("");
		if (!node) return;
		const seek = () => {
			const at = tick / rate;
			if (!Number.isFinite(node.duration) || at >= node.duration) {
				fail("播放头超过产物范围");
				return;
			}
			node.pause();
			node.currentTime = at;
		};
		if (node.readyState) seek();
		else node.addEventListener("loadedmetadata", seek, { once: true });
		return () => node.removeEventListener("loadedmetadata", seek);
	}, [tick, node, url, current]);
	const capture = () => {
		if (
			!node ||
			!node.videoWidth ||
			node.seeking ||
			Math.abs(node.currentTime - tick / rate) > 0.05
		) {
			fail("画面尚未定位，请稍后重试");
			return;
		}
		const c = document.createElement("canvas");
		c.width = node.videoWidth;
		c.height = node.videoHeight;
		c.getContext("2d")?.drawImage(node, 0, 0);
		set(c.toDataURL("image/png"));
		fail("");
	};
	return (
		<article>
			<p>
				{version === undefined
					? "产物版本未知，仅供对照"
					: version === current
						? "对应当前版本"
						: "历史版本 v" + version + "，当前为 v" + current}{" "}
				· {stamp(tick)}
			</p>
			<video
				ref={setNode}
				muted
				src={url}
				className="ms-frame"
				onError={() => fail("产物无法解码")}
				playsInline
				preload="auto"
			/>
			<button onClick={capture}>提取产物帧</button>
			{error && <p role="alert">{error}</p>}
			{frame && (
				<a href={frame} download={"output-" + tick + ".png"}>
					保存 PNG
				</a>
			)}
		</article>
	);
}

export function Library({
	project,
	review,
	apply,
	rows,
	clip,
	choose,
	tick,
}: {
	project: Project;
	review: Review;
	apply: Apply;
	rows: Clip[];
	clip?: Clip;
	choose: (c: Clip) => void;
	tick: number;
}) {
	const id = project.metadata.id,
		task = project.production?.taskId;
	const [jobs, setJobs] = useState<Job[]>([]);
	const [production, setProduction] = useState<Production>();
	const [files, setFiles] = useState<FileRow[]>([]);
	const [errors, setErrors] = useState<string[]>([]);
	const [filter, filterBy] = useState("全部");
	const [type, typeBy] = useState("");
	const [job, expand] = useState("");
	const [output, view] = useState("");
	const [history, refresh] = useState(() => getBrowserExportHistory().list());
	const active = useEditor((e) => e.project.getExportState());
	const assets = useEditor((e) => e.media.getAssets());
	const outputs = "/api/exports/" + encodeURIComponent(id);
	useEffect(
		() =>
			getBrowserExportHistory().subscribe(() =>
				refresh(getBrowserExportHistory().list()),
			),
		[],
	);
	useEffect(() => {
		let live = true;
		async function load() {
			const [index, run, exports] = await Promise.allSettled([
				api<{ jobs: Job[] }>("jobs"),
				task
					? api<Production>("productions/" + encodeURIComponent(task))
					: Promise.resolve(undefined),
				fetch(outputs, { cache: "no-store" }).then(async (r) => {
					if (!r.ok) throw Error("导出目录无法读取");
					return (await r.json()) as { files: FileRow[] };
				}),
			]);
			if (!live) return;
			setErrors(
				[index, run, exports].flatMap((v) =>
					v.status === "rejected" ? [String(v.reason)] : [],
				),
			);
			setJobs(
				index.status === "fulfilled"
					? index.value.jobs.filter(
							(j) => j.projectId === id || (!!task && j.productionId === task),
						)
					: [],
			);
			setProduction(
				run.status === "fulfilled" && run.value?.run.projectId === id
					? run.value
					: undefined,
			);
			setFiles(exports.status === "fulfilled" ? exports.value.files : []);
		}
		void load();
		const timer = setInterval(() => {
			if (!document.hidden) void load();
		}, 5000);
		return () => {
			live = false;
			clearInterval(timer);
		};
	}, [id, task, outputs]);
	const rename = (key: string, name: string) => {
		const alias = window
			.prompt(
				"仅修改工程内显示名，保留原文件和编号",
				review.names?.[key] ?? name,
			)
			?.trim();
		if (alias) void apply({ op: "alias", id: key, name: alias });
	};
	const log = history.filter((e) => e.projectId === id);
	const release =
		clip?.slot && production?.run.cuts.find((c) => c.key === clip.slot);
	const valid = (s: string) =>
		filter === "全部" ||
		(filter === "失败或阻塞" && ["failed", "blocked"].includes(s)) ||
		(filter === "进行中" &&
			["running", "planned", "paused", "applying", "waiting"].includes(s)) ||
		status(s) === filter;
	const origins = new Map(
		assets
			.filter((a) => !type || a.type === type)
			.map((a) => [a.footage?.sourceSha256 || a.id, a]),
	);
	return (
		<>
			<section>
				<strong>当前镜头 · {clip?.name ?? "尚未选择"}</strong>
				{release && (
					<p>
						{release.reason} · {release.releaseId}
					</p>
				)}
				{project.production?.native?.origins
					?.filter((o) => o.key === clip?.slot)
					.map((o, i) => (
						<p key={i}>
							{show(o.source)} · {show(o.reason)}
						</p>
					))}
				{clip?.media?.footage && (
					<details>
						<summary>
							{clip.media.footage.sourceName} · 发布{" "}
							{clip.media.footage.shotRevision}
						</summary>
						<pre>{show(clip.media.footage)}</pre>
					</details>
				)}
			</section>
			<section>
				<div className="ms-row">
					<strong>关联任务</strong>
					<select
						aria-label="任务状态"
						value={filter}
						onChange={(e) => filterBy(e.target.value)}
					>
						{["全部", "进行中", "失败或阻塞", "完成", "已取消"].map((s) => (
							<option key={s}>{s}</option>
						))}
					</select>
				</div>
				{errors.map((e, i) => (
					<p role="alert" key={i}>
						{e}
					</p>
				))}
				{production && valid(production.run.status) && (
					<details>
						<summary>
							{production.run.input.name} · {status(production.run.status)}
						</summary>
						<pre>
							{show({
								gaps: production.run.gaps,
								delivery: production.run.delivery,
								external: production.run.external,
								events: production.events,
							})}
						</pre>
					</details>
				)}
				{jobs
					.filter((j) => valid(j.status))
					.map((j) => (
						<article key={j.id}>
							<div className="ms-row">
								<button onClick={() => expand(job === j.id ? "" : j.id)}>
									{review.names?.["job:" + j.id] ?? j.id} · {status(j.status)} ·{" "}
									{j.completed}/{j.total}
								</button>
								<button onClick={() => rename("job:" + j.id, j.id)}>
									重命名
								</button>
							</div>
							{job === j.id && (
								<JobDetail id={j.id} version={j.revision} slot={clip?.slot} />
							)}
						</article>
					))}
				{active.isExporting && valid("running") && (
					<p>编码中 · {Math.round(active.progress * 100)}%</p>
				)}
				{log
					.filter((e) => valid(e.status))
					.map((e) => (
						<p key={e.id}>
							{e.label} · v{e.projectRevision} · {status(e.status)} {e.error}
						</p>
					))}
			</section>
			<section>
				<strong>已写入导出目录</strong>
				{files.length === 0 && <p>暂未发现本地导出</p>}
				{files.map((f) => {
					const video = /\.(mp4|mov|webm)$/i.test(f.name),
						key = "export:" + f.name;
					const url = outputs + "/" + encodeURIComponent(f.name);
					const version =
						log.find((e) => e.destinationName === f.name)?.projectRevision ??
						(production?.run.delivery?.videoName === f.name
							? production.run.delivery.projectRevision
							: undefined);
					return (
						<article key={f.name}>
							<div className="ms-row">
								<span>
									{review.names?.[key] ?? f.name} ·{" "}
									{(f.sizeBytes / 1048576).toFixed(1)} MB
								</span>
								{video && (
									<button onClick={() => view(output === f.name ? "" : f.name)}>
										对照帧
									</button>
								)}
								{f.name.includes(".") && (
									<a href={url} download={f.name}>
										下载
									</a>
								)}
								<button onClick={() => rename(key, f.name)}>重命名</button>
							</div>
							{output === f.name && video && (
								<OutputFrame
									url={url}
									tick={tick}
									version={version}
									current={project.revision}
								/>
							)}
						</article>
					);
				})}
			</section>
			<section>
				<div className="ms-row">
					<strong>原片来源 · {origins.size}</strong>
					<select
						aria-label="素材类型"
						value={type}
						onChange={(e) => typeBy(e.target.value)}
					>
						<option value="">全部类型</option>
						<option value="video">视频</option>
						<option value="audio">音频</option>
						<option value="image">图片</option>
					</select>
				</div>
				{[...origins].map(([key, a]) => (
					<details key={key}>
						<summary>
							{a.footage?.sourceName ??
								review.names?.["media:" + a.id] ??
								a.name}
						</summary>
						{assets
							.filter((m) => (m.footage?.sourceSha256 || m.id) === key)
							.map((m) => (
								<article key={m.id}>
									<p>
										{review.names?.["media:" + m.id] ?? m.name} · {m.id}
									</p>
									<button onClick={() => rename("media:" + m.id, m.name)}>
										重命名
									</button>
									{rows
										.filter((c) => c.mediaId === m.id)
										.map((c) => (
											<button key={c.id} onClick={() => choose(c)}>
												{stamp(c.startTime)} {c.name}
											</button>
										))}
								</article>
							))}
					</details>
				))}
			</section>
		</>
	);
}
