import { useEffect, useRef, useState } from "react";
import { useEditor } from "@/editor/use-editor";
import { roundMediaTime } from "@/wasm";
import { activeAt, rate, stamp, type Clip } from "./model";

export function Frame({
	clip,
	tick,
	revision,
	ready,
}: {
	clip?: Clip;
	tick: number;
	revision: number;
	ready: boolean;
}) {
	const editor = useEditor();
	const [mode, setMode] = useState("合成");
	const [frame, setFrame] = useState<{
		key: string;
		url?: string;
		error?: string;
	}>();
	const media = clip?.media;
	const Player = media?.type === "audio" ? "audio" : "video";
	const [source, setSource] = useState("");
	const [error, setError] = useState("");
	const node = useRef<HTMLMediaElement | null>(null);
	const key = [mode, tick, clip?.id, revision].join("-");
	const active = clip && activeAt(clip, tick);
	const at = clip ? (tick - clip.startTime + (clip.trimStart ?? 0)) / rate : 0;
	useEffect(() => {
		if (!media || mode !== "原片") return;
		const url = URL.createObjectURL(media.file);
		setSource(url);
		setError("");
		return () => {
			URL.revokeObjectURL(url);
			setSource("");
		};
	}, [mode, media]);
	useEffect(() => {
		const player = node.current;
		if (player && active && at >= 0 && Number.isFinite(at)) {
			player.pause();
			player.currentTime = at;
		}
	}, [source, at, active]);
	useEffect(() => {
		setFrame(undefined);
		setError("");
	}, [key, ready]);
	const take = async () => {
		editor.playback.pause();
		setFrame({ key });
		try {
			const result = await editor.renderer.renderFrame({
				time: roundMediaTime({ time: tick }),
				...(mode === "单层" ? { onlyElementId: clip?.id } : {}),
			});
			if (
				editor.save.getIsDirty() ||
				editor.playback.getCurrentTime() !== tick ||
				editor.project.getKnownFileRevision(
					editor.project.getActive().metadata.id,
				) !== revision
			)
				return;
			setFrame(
				result.success
					? { key, url: result.dataUrl }
					: { key, error: result.error },
			);
		} catch (e) {
			setFrame({ key, error: String(e) });
		}
	};
	return (
		<section>
			<div className="ms-row">
				<strong>帧对照</strong>
				<span>
					v{revision} · {stamp(tick)}
				</span>
				{["合成", "单层", "原片"].map((m) => (
					<button key={m} aria-pressed={mode === m} onClick={() => setMode(m)}>
						{m}
					</button>
				))}
			</div>
			{!ready ? (
				<p role="alert">当前画面与磁盘版本不一致，保存并载入后可取帧。</p>
			) : mode === "原片" ? (
				!active || !media ? (
					<p>请选择本帧有原片的图层。</p>
				) : clip.retime ? (
					<p>变速素材请在主预览核对源时刻。</p>
				) : (
					<>
						<p>
							{media.name} · 原片 {stamp(at * rate)}
						</p>
						{source &&
							(media.type === "image" ? (
								<img className="ms-frame" src={source} alt={media.name} />
							) : (
								<Player
									ref={(e: HTMLMediaElement | null) => {
										node.current = e;
									}}
									className="ms-frame"
									src={source}
									onLoadedMetadata={(e) => {
										e.currentTarget.currentTime = at;
									}}
									onError={() => setError("原片无法解码")}
									preload="metadata"
									playsInline
									controls
								/>
							))}
						{error && <p role="alert">{error}</p>}
					</>
				)
			) : mode === "单层" &&
			  (!active || clip.type === "audio" || clip.type === "effect") ? (
				<p>请选择本帧可见的画面对象。声音可在原片模式试听。</p>
			) : (
				<>
					<div className="ms-row">
						<button onClick={take}>取当前帧</button>
						{frame?.key === key && frame.url && (
							<a
								href={frame.url}
								download={"v" + revision + "-" + tick + "-" + mode + ".png"}
							>
								保存 PNG
							</a>
						)}
					</div>
					{frame?.key === key &&
						(frame.url ? (
							<img
								className="ms-frame"
								src={frame.url}
								alt={mode + "帧 " + stamp(tick)}
							/>
						) : (
							<p role="status">{frame.error ?? "正在读取当前帧…"}</p>
						))}
				</>
			)}
		</section>
	);
}
