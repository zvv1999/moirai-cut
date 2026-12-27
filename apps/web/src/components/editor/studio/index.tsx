"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Layers3, X } from "lucide-react";
import { useEditor } from "@/editor/use-editor";
import { roundMediaTime } from "@/wasm";
import { compareProjectRevisions } from "@/project/revision-diff";
import {
	activeAt,
	stamp,
	rowsOf,
	reviewOf,
	canReapply,
	type Edit,
	type Clip,
	type Project,
} from "./model";
import { Frame } from "./frame";
import { Parameters } from "./parameters";
import { Comments } from "./comments";
import { Timeline, Source } from "./timeline";
import { Library } from "./library";
import "./studio.css";

export function StudioButton() {
	const [open, setOpen] = useState(false);
	const id = useEditor((e) => e.project.getActiveOrNull()?.metadata.id);
	const sceneId = useEditor((e) => e.scenes.getActiveSceneOrNull()?.id);
	return (
		<>
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(true)}
				className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs hover:bg-accent"
			>
				<Layers3 size={14} />
				审片与编辑
			</button>
			{open &&
				id &&
				sceneId &&
				createPortal(
					<Panel
						key={id + ":" + sceneId}
						id={id}
						sceneId={sceneId}
						close={() => setOpen(false)}
					/>,
					document.body,
				)}
		</>
	);
}
const changeNames = {
	added: "新增",
	removed: "移除",
	renamed: "重命名",
	moved: "移动",
	changed: "参数变动",
};
const tabs = ["语义", "参数", "批注", "任务与产物", "来源"];
function Panel({
	id,
	sceneId,
	close,
}: {
	id: string;
	sceneId: string;
	close: () => void;
}) {
	const editor = useEditor();
	const url = "/api/projects/" + encodeURIComponent(id);
	const tick = useEditor((e) => e.playback.getCurrentTime());
	const known = useEditor((e) => e.project.getKnownFileRevision(id));
	const dirty = useEditor(
		(e) => e.save.getIsDirty() || e.save.getState().status === "error",
	);
	const selected = useEditor(
		(e) => e.selection.getSelectedElementAnchor()?.elementId,
	);
	const media = useEditor((e) => e.media.getAssets());
	const [project, setProject] = useState<Project>();
	const [incoming, setIncoming] = useState<Project>();
	const [pending, setPending] = useState<Edit>();
	const [undo, setUndo] = useState<{ from: number; to: number }>();
	const [busy, setBusy] = useState(false);
	const [notice, notify] = useState("");
	const [error, fail] = useState("");
	const [tab, setTab] = useState(tabs[0]);
	const [details, show] = useState(false);
	const [modified, mark] = useState(false);
	const [pinned, pin] = useState<string>();
	const [epoch, bump] = useState(0);
	const serial = useRef(0);
	const read = useCallback(async () => {
		const response = await fetch(url, { cache: "no-store" });
		if (!response.ok) throw Error("无法读取工程");
		const doc: Project = await response.json();
		if (!doc || doc.metadata.id !== id || !Number.isSafeInteger(doc.revision))
			throw Error("请先保存工程再开始审片");
		return doc;
	}, [url, id]);
	const reset = () => {
		mark(false);
		pin(undefined);
		setIncoming(undefined);
		setPending(undefined);
		bump((n) => n + 1);
	};
	const accept = (doc: Project) => {
		setProject(doc);
		fail("");
		reset();
	};
	useEffect(() => {
		if (
			project?.revision === known ||
			busy ||
			(project &&
				(known == null ||
					project.revision > known ||
					incoming?.revision === known))
		)
			return;
		const request = ++serial.current;
		let live = true;
		void read()
			.then((doc) => {
				if (!live || request !== serial.current) return;
				if (project && doc.revision !== project.revision) {
					const changes = compareProjectRevisions({
						current: project,
						target: doc,
					}).changes;
					notify(
						"v" +
							project.revision +
							" → v" +
							doc.revision +
							" · " +
							(changes.length
								? changes
										.map((c) => c.name + " · " + changeNames[c.kind])
										.join("、")
								: "审片或工程元数据更新"),
					);
					if (modified || pending) {
						setIncoming(doc);
						return;
					}
				}
				setProject(doc);
			})
			.catch((e) => {
				if (live) fail(String(e));
			});
		return () => {
			live = false;
		};
	}, [known, project, read, modified, busy, pending, incoming]);
	const rows = project ? rowsOf(project, sceneId, media) : [];
	const live = rows.filter((c) => activeAt(c, tick));
	const clip =
		rows.find((c) => c.id === (pinned ?? selected)) ?? live[0] ?? rows[0];
	const choose = (c: Clip) => {
		if (modified && !window.confirm("放弃草稿并切换对象？")) return;
		reset();
		editor.selection.setSelectedElements({
			elements: [{ trackId: c.trackId, elementId: c.id }],
		});
		if (!activeAt(c, tick)) seek(c.startTime);
		setTab("参数");
	};
	const seek = (n: number) => {
		if (!Number.isFinite(n) || n < 0) return;
		editor.playback.pause();
		editor.playback.seek({ time: roundMediaTime({ time: n }) });
	};
	const save = async (
		edit: Edit,
		base = project,
		restore?: number,
	): Promise<boolean> => {
		if (!base || busy) return false;
		++serial.current;
		setBusy(true);
		fail("");
		notify("");
		try {
			if (editor.save.getIsDirty()) await editor.save.flush();
			if (editor.save.getIsDirty() || editor.save.getState().status === "error")
				throw Error("主编辑器仍有未保存内容，请先处理保存冲突");
			const response = await fetch(
				url + (restore ? "/restore/" + restore : "/studio"),
				{
					method: restore ? "POST" : "PATCH",
					headers: {
						"content-type": "application/json",
						"if-match": String(base.revision),
					},
					body: JSON.stringify(restore ? {} : { sceneId, edit }),
				},
			);
			const data = await response.json();
			if (response.status === 409) {
				setIncoming(await read());
				setPending(restore ? undefined : edit);
				mark(true);
				throw Error("版本冲突，未覆盖磁盘修改。请核对下方差异。");
			}
			if (!response.ok) throw Error(data.error ?? "工程写回失败");
			const doc = await read();
			if (editor.project.getActiveOrNull()?.metadata.id !== id) return false;
			if (
				!editor.save.getIsDirty() &&
				editor.project.getKnownFileRevision(id) !== doc.revision
			) {
				if (!(await editor.project.applyExternalDocument()))
					throw Error("磁盘已保存，请重新载入主工程");
			}
			accept(doc);
			setUndo(
				!restore && data.versionCreated && data.revision === doc.revision
					? { from: base.revision, to: data.revision }
					: undefined,
			);
			const span = data.span;
			notify(
				(restore
					? "已撤销 · "
					: data.versionCreated === false
						? "内容未变化 · "
						: "已保存 · ") +
					"v" +
					data.revision +
					(span
						? " · " +
							data.changed.length +
							" 个对象 · 重新预览 " +
							stamp(span[0]) +
							" – " +
							stamp(span[1])
						: ""),
			);
			return true;
		} catch (e) {
			fail(e instanceof Error ? e.message : String(e));
			return false;
		} finally {
			setBusy(false);
		}
	};
	const review = project && reviewOf(project, sceneId);
	const ready =
		!!project && known === project.revision && !dirty && !incoming && !busy;
	const delta =
		project &&
		incoming &&
		compareProjectRevisions({ current: project, target: incoming }).changes;
	return (
		<aside className="moirai-studio" aria-label="审片与编辑">
			<div className="ms-top">
				<div className="ms-row">
					<strong>审片与编辑</strong>
					<span>
						{project ? "v" + project.revision : "读取中"} · {stamp(tick)}
					</span>
					{undo && undo.to === project?.revision && (
						<button
							disabled={busy || modified || !!incoming}
							onClick={() => save({ op: "restore" }, project, undo.from)}
						>
							撤销至 v{undo.from}
						</button>
					)}
					<button
						aria-label="关闭审片"
						disabled={busy}
						onClick={() => {
							if (!modified || window.confirm("关闭并放弃尚未保存的草稿？"))
								close();
						}}
					>
						<X size={15} />
					</button>
				</div>
				<div className="ms-tabs">
					{tabs.map((t) => (
						<button
							key={t}
							aria-pressed={tab === t}
							onClick={() => {
								if (
									t !== tab &&
									(!modified ||
										window.confirm("切换面板将放弃未保存的草稿，继续？"))
								) {
									reset();
									setTab(t);
								}
							}}
						>
							{t}
						</button>
					))}
				</div>
				{notice && <p role="status">{notice}</p>}
				{error && <p role="alert">{error}</p>}
				{busy && <p role="status">写入主工程…</p>}
				{incoming && project && (
					<section>
						<strong>磁盘已更新至 v{incoming.revision}</strong>
						<p>
							当前草稿基于 v{project.revision}。
							{delta?.length
								? delta
										.map((c) => c.name + " · " + changeNames[c.kind])
										.join("、")
								: "批注或其他工程信息已变更。"}
						</p>
						{pending && canReapply(project, incoming, sceneId, pending) ? (
							<button onClick={() => save(pending, incoming)} disabled={busy}>
								保留双方修改并保存
							</button>
						) : (
							pending && (
								<p role="alert">所编辑的字段或依赖也已变化，不能自动合并。</p>
							)
						)}
						<button onClick={() => accept(incoming)}>
							放弃草稿，载入新版本
						</button>
					</section>
				)}
				{!project && error && (
					<button
						onClick={() =>
							read()
								.then(accept)
								.catch((e) => fail(String(e)))
						}
					>
						重试
					</button>
				)}
			</div>
			{project && review && (
				<div key={tab} className="ms-content">
					<fieldset disabled={busy} className="ms-group">
						<section>
							<div className="ms-row">
								<strong>当前帧 · {live.length} 个对象</strong>
								<button aria-pressed={details} onClick={() => show(!details)}>
									帧对照
								</button>
							</div>
							<div className="ms-layers">
								{live.map((c) => (
									<button
										key={c.id}
										aria-pressed={clip?.id === c.id}
										title={[
											c.id,
											c.readOnly,
											stamp(c.startTime),
											stamp(c.startTime + c.duration),
										].join(" ")}
										onClick={() => choose(c)}
									>
										{c.media?.thumbnailUrl?.startsWith("data:image/") ? (
											<img
												width={26}
												height={26}
												src={c.media.thumbnailUrl}
												alt=""
											/>
										) : (
											<b>
												{c.type === "text"
													? "T"
													: c.type === "audio"
														? "♫"
														: "◫"}
											</b>
										)}
										<span>
											{c.trackName} · {String(c.params?.content ?? c.name)}
											{c.hidden ? " · 隐藏" : ""}
											{c.muted ? " · 静音" : ""}
											<small>
												{stamp(c.startTime)} – {stamp(c.startTime + c.duration)}
											</small>
										</span>
									</button>
								))}
							</div>
						</section>
						{details && (
							<Frame
								clip={clip}
								tick={tick}
								revision={project.revision}
								ready={ready}
							/>
						)}
						{tab === "语义" && (
							<Timeline
								{...{ project, rows, tick, seek, choose, review, sceneId }}
							/>
						)}
						{tab === "参数" &&
							(clip ? (
								<Parameters
									key={[clip.id, project.revision, epoch].join(":")}
									{...{ clip, rows, review }}
									apply={save}
									mark={() => {
										pin(clip.id);
										mark(true);
									}}
									duration={Math.max(
										project.metadata.duration,
										...rows.map((c) => c.startTime + c.duration),
										1,
									)}
									section={
										project.production?.native?.sections?.find(
											(s) =>
												s.startTicks <= tick &&
												tick < s.startTicks + s.durationTicks,
										)?.key
									}
								/>
							) : (
								<p>选择时间线对象后即可调整参数。</p>
							))}
						{tab === "批注" && (
							<Comments
								key={epoch}
								{...{ review, seek, tick, rows }}
								apply={save}
								mark={() => mark(true)}
							/>
						)}
						{tab === "任务与产物" && (
							<Library
								{...{ project, review, rows, clip, choose, tick }}
								apply={save}
							/>
						)}
						{tab === "来源" && (
							<Source {...{ project, review, rows, clip, choose }} />
						)}
					</fieldset>
				</div>
			)}
		</aside>
	);
}
