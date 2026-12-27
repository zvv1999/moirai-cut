"use client";
import { useEffect, useRef, useState } from "react";
import { useEditor } from "@/editor/use-editor";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { stamp } from "@/components/editor/studio/model";
import type { GroupResizeUpdate, ResizeSide } from "@/timeline/group-resize";

type Intent = {
	projectId: string;
	sceneId: string;
	revision: number;
	elementId: string;
	key: string;
	members: string[];
	start: number;
	end: number;
	side: ResizeSide;
	delta: number;
};
export function linkedTimeEdit(intent: Intent, shared: boolean) {
	const { elementId: id, side, start, end, delta, key, members } = intent;
	const edge = shared ? "move" : side === "left" ? "start" : "end";
	return {
		op: "time",
		id,
		edge,
		tick: (edge === "end" ? end : start) + delta,
		shared,
		key,
		members: shared ? members : [],
	};
}

// Preserve the exact membership/revision from pointer down, even when a
// background save arrives during a drag. The server is the only writer.
export function useLinkedResize() {
	const editor = useEditor();
	const id = useEditor((e) => e.project.getActiveOrNull()?.metadata.id);
	const sceneId = useEditor((e) => e.scenes.getActiveSceneOrNull()?.id);
	const drag = useRef<Omit<Intent, "delta"> | null>(null);
	const [intent, setIntent] = useState<Intent>();
	const [busy, setBusy] = useState(false);
	const [warning, setWarning] = useState("");
	const [saved, setSaved] = useState<number>();
	const url = id ? "/api/projects/" + encodeURIComponent(id) : "";
	useEffect(() => {
		setIntent(undefined);
		setSaved(undefined);
		drag.current = null;
	}, [id, sceneId]);

	function start(
		element: { id: string; startTime: number; duration: number },
		side: ResizeSide,
		standard: boolean,
	) {
		drag.current = null;
		if (!standard || !id || !sceneId) return;
		const revision = editor.project.getKnownFileRevision(id);
		const doc = editor.project.getActiveOrNull();
		if (!revision || doc?.metadata.id !== id) return;
		const review = doc.studio?.scenes.find((s) => s.sceneId === sceneId);
		const anchor = review?.anchors?.find((a) =>
			Object.hasOwn(a.offsets, element.id),
		);
		if (!anchor) return;
		drag.current = {
			projectId: id,
			sceneId,
			revision,
			elementId: element.id,
			key: anchor.key,
			members: Object.keys(anchor.offsets).filter((k) => k !== element.id),
			start: element.startTime,
			end: element.startTime + element.duration,
			side,
		};
	}
	function intercept(updates: GroupResizeUpdate[]) {
		const pending = drag.current;
		drag.current = null;
		if (
			!pending ||
			updates.length !== 1 ||
			updates[0].elementId !== pending.elementId
		)
			return false;
		if (pending.projectId !== id || pending.sceneId !== sceneId) return true;
		const { patch } = updates[0];
		const delta =
			pending.side === "left"
				? patch.startTime - pending.start
				: patch.startTime + patch.duration - pending.end;
		if (!delta) return true;
		setSaved(undefined);
		setWarning("");
		setIntent({ ...pending, delta });
		return true;
	}
	async function commit(shared: boolean, restore = false) {
		if (!intent || busy) return;
		const expected = restore ? saved : intent.revision;
		setBusy(true);
		setWarning("");
		try {
			if (
				!id ||
				intent.projectId !== id ||
				sceneId !== intent.sceneId ||
				editor.project.getKnownFileRevision(id) !== expected ||
				editor.save.getIsDirty() ||
				editor.save.getState().status === "error"
			)
				throw Error("工程状态已变，请先同步或保存，再重新拖动。");
			const response = await fetch(
				url + (restore ? "/restore/" + intent.revision : "/studio"),
				{
					method: restore ? "POST" : "PATCH",
					headers: {
						"content-type": "application/json",
						"if-match": String(expected),
					},
					body: JSON.stringify(
						restore ? {} : { sceneId, edit: linkedTimeEdit(intent, shared) },
					),
				},
			);
			const data = await response.json();
			if (response.status === 409)
				throw Error("版本冲突，未覆盖其他修改。请重新载入工程。");
			if (!response.ok) throw Error(data.error ?? "修改失败");
			if (!restore && data.versionCreated) setSaved(data.revision);
			if (editor.project.getActiveOrNull()?.metadata.id !== id) return;
			if (
				editor.save.getIsDirty() ||
				(editor.project.getKnownFileRevision(id) !== data.revision &&
					!(await editor.project.applyExternalDocument()))
			)
				throw Error("已保存到磁盘，请重新载入后核对。");
			if (restore || !data.versionCreated) setIntent(undefined);
		} catch (e) {
			setWarning(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	}
	const dialog = intent && (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) setIntent(undefined);
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{saved ? "联动时间已保存" : "选择拖边的作用范围"}
					</DialogTitle>
					<DialogDescription>
						{intent.key} · {intent.side === "left" ? "左边缘" : "右边缘"}{" "}
						{intent.delta > 0 ? "+" : ""}
						{stamp(intent.delta)}
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					{saved ? (
						<p>原工程更新到 v{saved}，已保留修改前的快照。</p>
					) : (
						<div className="space-y-2 text-sm">
							<p>
								仅改当前片段，
								{intent.side === "left" ? "调整入点和相对偏移" : "调整出点"}
								，其余片段不动。
							</p>
							<p>
								移动共享锚点，{intent.members.length + 1}{" "}
								个片段保留时长和相对间距，整体平移。
							</p>
						</div>
					)}
					{warning && (
						<p role="alert" className="text-destructive">
							{warning}
						</p>
					)}
				</DialogBody>
				<DialogFooter>
					<Button
						variant="ghost"
						disabled={busy}
						onClick={() => setIntent(undefined)}
					>
						{saved ? "完成" : "取消"}
					</Button>
					{saved ? (
						<Button disabled={busy} onClick={() => commit(false, true)}>
							撤销至 v{intent.revision}
						</Button>
					) : (
						<>
							<Button
								variant="outline"
								disabled={busy}
								onClick={() => commit(false)}
							>
								仅改当前片段
							</Button>
							<Button disabled={busy} onClick={() => commit(true)}>
								移动共享锚点
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
	return { start, intercept, dialog };
}
