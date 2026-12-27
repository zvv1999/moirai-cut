"use client";

import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import { FileUp, Mic, Search, Scissors, Images } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "./library-api";
import "./material-study.css";

type Head = {
	revision: string;
	count: number;
	origin: string;
	granularity: "cue" | "word";
};
type Profile = {
	sourceSha256: string;
	durationSeconds: number;
	engineReady: boolean;
	recognizer: string | null;
	probe: {
		streams: {
			width: number;
			height: number;
			frameRate: number;
			hasAudio: boolean;
		};
		durationConflict: boolean;
	} | null;
	transcript: Head | null;
};
type Span = { start: number; end: number };
type Query = {
	result: {
		ranges?: Span[];
		actualSeconds?: number;
		frames?: { at: number }[];
	};
	files: { mime: string; number: number }[];
	reused: boolean;
	digest: string;
};
type Words = {
	entry: {
		document: {
			passages: {
				words: { text: string; start_seconds?: number; end_seconds?: number }[];
			}[];
		};
	} | null;
};
const seconds = (n: number) => Number(n.toFixed(3));
function clipCaptions(words: Words | undefined, start: number, end: number) {
	const stamp = (t: number) =>
		new Date(Math.round((t - start) * 1000)).toISOString().slice(11, 23);
	const cues = words?.entry?.document.passages.flatMap(({ words }) => {
		const active = words.filter(
			(w) =>
				w.start_seconds != null &&
				w.end_seconds != null &&
				w.end_seconds > start &&
				w.start_seconds < end,
		);
		if (!active.length) return [];
		const a = Math.max(start, active[0].start_seconds ?? start);
		const b = Math.min(end, active.at(-1)?.end_seconds ?? end);
		const text = active
			.map((w) => w.text)
			.join("")
			.replace(/\s+/g, " ")
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;");
		return a < b ? [stamp(a) + " --> " + stamp(b) + "\n" + text] : [];
	});
	return cues?.length
		? "data:text/vtt;charset=utf-8," +
				encodeURIComponent("WEBVTT\n\n" + cues.join("\n\n") + "\n")
		: undefined;
}
const message = (e: unknown) =>
	e instanceof Error ? e.message : "处理失败，请重试";
export function MaterialStudy({ sourceId }: { sourceId: string }) {
	const base = "sources/" + sourceId + "/";
	const [profile, setProfile] = useState<Profile>();
	const [words, setWords] = useState<Words>();
	const [busy, setBusy] = useState("");
	const [error, setError] = useState("");
	const [hint, setHint] = useState("");
	const [phrase, setPhrase] = useState("");
	const [hits, setHits] = useState<Span[]>([]);
	const [start, setStart] = useState("0");
	const [end, setEnd] = useState("2");
	const [preview, setPreview] = useState<Query>();
	const file = useRef<HTMLInputElement>(null);
	const head = profile?.transcript;
	const streams = profile?.probe?.streams;
	const read = useCallback(async () => {
		const current = await api<Profile>(base + "material");
		const response = current.transcript
			? await api<Words>(
					base + "transcript?revision=" + current.transcript.revision,
				)
			: undefined;
		return { current, response };
	}, [base]);
	useEffect(() => {
		let live = true;
		void read()
			.then(({ current, response }) => {
				if (live) {
					setProfile(current);
					setWords(response);
					setEnd(
						String(
							Math.min(2, Math.floor(current.durationSeconds * 1000) / 1000),
						),
					);
				}
			})
			.catch((e) => {
				if (live) setError(message(e));
			});
		return () => {
			live = false;
		};
	}, [read]);
	const run = async (label: string, action: () => Promise<void>) => {
		setBusy(label);
		setError("");
		setHint("");
		try {
			await action();
		} catch (e) {
			setError(message(e));
		} finally {
			setBusy("");
		}
	};
	const save = (upload?: File) =>
		void run(upload ? "正在校验台词" : "正在本机转写", async () => {
			if (!profile) return;
			const input = upload ? await upload.text() : "";
			const data = upload
				? /\.srt$/i.test(upload.name)
					? { srt: input }
					: { document: JSON.parse(input) }
				: { transcribe: true };
			const result = await api<{ reused: boolean }>(
				base + "transcript",
				"POST",
				{
					sourceSha256: profile.sourceSha256,
					baseRevision: head?.revision,
					...data,
				},
			);
			const { current, response } = await read();
			setProfile(current);
			setWords(response);
			setHits([]);
			setPreview(undefined);
			setHint(
				result.reused
					? "已复用该原片的台词"
					: "新版本已保存，旧版仍可按版本号读取",
			);
		});
	const choose = (span: Span) => {
		setStart(String(seconds(span.start)));
		setEnd(
			String(seconds(Math.min(span.end, profile?.durationSeconds ?? span.end))),
		);
		setPreview(undefined);
	};
	const study = (kind: "tile" | "clip" | "locate") =>
		void run(
			kind === "locate"
				? "正在定位台词"
				: kind === "clip"
					? "正在裁切预览"
					: "正在提取画面",
			async () => {
				if (!profile) return;
				const locate = kind === "locate";
				if (!locate && (!start || !end || Number(start) >= Number(end)))
					throw Error("请先填写有效起止秒数");
				const r = await api<Query>(base + "study", "POST", {
					kind,
					sourceSha256: profile.sourceSha256,
					...(locate
						? { phrase: phrase.trim(), transcriptRevision: head?.revision }
						: {
								spans: [{ start: Number(start), end: Number(end) }],
								...(kind === "tile"
									? { frames: 6, transcriptRevision: head?.revision }
									: {}),
							}),
				});
				if (locate) {
					const spans = r.result.ranges ?? [];
					setHits(spans);
					if (spans.length === 1) choose(spans[0]);
					setHint(
						spans.length
							? "命中 " +
									spans.length +
									" 处" +
									(spans.length > 1 ? "，请选择时间段" : "，已填入右侧区间")
							: "未找到有时间的完整词组，可直接点击下方台词",
					);
				} else {
					setPreview(r);
					setHint(r.reused ? "已复用缓存" : "已按原片时间生成预览");
				}
			},
		);
	const ready = !!profile?.engineReady && !busy;
	const url = preview?.files.length
		? "/api/footage/" + base + "study/" + preview.digest + "/0"
		: null;
	return (
		<section className="ms-study">
			<div className="ms-status">
				<span>
					{profile ? seconds(profile.durationSeconds) + " 秒" : "正在读取原片"}
					{streams &&
						" · " +
							streams.width +
							" × " +
							streams.height +
							" · " +
							seconds(streams.frameRate) +
							" fps · " +
							(streams.hasAudio ? "有音轨" : "无音轨")}
				</span>
				<span role="status">{busy || hint}</span>
			</div>
			{error && (
				<div role="alert" className="footage-error">
					{error}
				</div>
			)}
			{profile && !profile.engineReady && (
				<p>未配置本机媒体引擎，可以导入或查看字幕。</p>
			)}
			{profile?.probe?.durationConflict && (
				<p>音视频时长有差异，请核对片尾。</p>
			)}
			<div className="ms-panels">
				<div className="ms-card">
					<div className="ms-actions">
						<h2>原声台词</h2>
						<Button
							variant="outline"
							disabled={!!busy || !profile}
							onClick={() => file.current?.click()}
						>
							<FileUp />
							{head ? "导入新版" : "导入字幕"}
						</Button>
						<input
							ref={file}
							type="file"
							hidden
							accept=".srt,.json"
							aria-label="选择字幕文件"
							onChange={(e) => {
								const f = e.target.files?.[0];
								e.target.value = "";
								if (f) save(f);
							}}
						/>
                        {head && words?.entry && head.granularity === "word" && (
                            <Button variant="outline" disabled={!!busy} onClick={() => {
                                const doc = words.entry?.document;
                                if (!doc) return;
                                const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], {type:"application/json"}));
                                const a = document.createElement("a");
                                a.href = url;
                                a.download = "moirai-" + head.revision.slice(0, 12) + ".transcript.json";
                                a.click();
                                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                            }}>导出逐词稿</Button>
                        )}
						{!head && (
							<Button
								disabled={!ready || !profile?.recognizer || !streams?.hasAudio}
								onClick={() => save()}
							>
								<Mic />
								本机转写
							</Button>
						)}
					</div>
					<p>
						{head
							? (head.origin === "srt" ? "字幕" : head.origin === "local" ? "本机转写" : "Moirai 词稿") +
								" · " +
								head.count +
								(head.granularity === "cue"
									? " 句 · 按整句定位"
									: " 词 · 按完整词组定位") +
								" · 版本 " +
								head.revision.slice(0, 8)
							: "可导入 SRT 字幕或 Moirai 逐词稿。" +
								(profile?.recognizer
									? "也可用原声生成词稿。"
									: "")}
					</p>
					<p>台词仅供检索。品牌和商品以画面核验为准。</p>
					{head && (
						<>
							<form
								className="ms-actions"
								onSubmit={(e) => {
									e.preventDefault();
									study("locate");
								}}
							>
								<Input
									placeholder="输入原声词组"
									aria-label="输入原声词组"
									value={phrase}
									onChange={(e) => {
										setPhrase(e.target.value);
										setHits([]);
										setHint("");
									}}
								/>
								<Button type="submit" disabled={!ready || !phrase.trim()}>
									<Search />
									定位台词
								</Button>
							</form>
							{!!hits.length && (
								<div className="ms-actions">
									{hits.map((s, i) => (
										<button
											className="ms-hit"
											type="button"
											key={i}
											disabled={!!busy}
											onClick={() => choose(s)}
										>
											第 {i + 1} 处 · {seconds(s.start)} – {seconds(s.end)} 秒
										</button>
									))}
								</div>
							)}
							<div className="ms-words">
								{words?.entry?.document.passages.map(({ words: ws }, i) => (
									<div key={i}>
										{ws.map((w, j) => {
											const a = w.start_seconds,
												b = w.end_seconds;
											return a == null || b == null ? (
												<span key={j}>{w.text}</span>
											) : (
												<button
													type="button"
													key={j}
													disabled={!!busy}
													aria-pressed={a < Number(end) && b > Number(start)}
													title={a + " – " + b + " 秒"}
													onClick={() => choose({ start: a, end: b })}
												>
													{w.text}
												</button>
											);
										})}
									</div>
								))}
							</div>
						</>
					)}
				</div>
				<div className="ms-card">
					<h2>按原片时间取样</h2>
					<div className="ms-actions">
						<label htmlFor="ms-start">
							开始秒数
							<Input
								id="ms-start"
								type="number"
								min={0}
								step="0.01"
								value={start}
								disabled={!!busy}
								onChange={(e) => {
									setStart(e.target.value);
									setPreview(undefined);
								}}
							/>
						</label>
						<label htmlFor="ms-end">
							结束秒数
							<Input
								id="ms-end"
								type="number"
								min={0}
								step="0.01"
								value={end}
								disabled={!!busy}
								onChange={(e) => {
									setEnd(e.target.value);
									setPreview(undefined);
								}}
							/>
						</label>
						<Button disabled={!ready} onClick={() => study("tile")}>
							<Images />
							取六帧
						</Button>
						<Button
							disabled={!ready}
							variant="outline"
							onClick={() => study("clip")}
						>
							<Scissors />
							裁切预览
						</Button>
					</div>
					{url && preview ? (
						<div className="ms-preview">
							{preview.files[0].mime === "image/jpeg" ? (
								<Image
									src={url}
									alt="按原片时间抽取的六帧"
									unoptimized
									width={1440}
									height={1680}
								/>
							) : (
								<video controls playsInline src={url} aria-label="区间视频预览">
									<track
										kind="captions"
										label="原声台词"
										src={clipCaptions(words, Number(start), Number(end))}
									/>
								</video>
							)}
							<p>
								{preview.result.frames?.map((f) => seconds(f.at)).join(" / ") ??
									preview.result.actualSeconds}{" "}
								秒 ·{" "}
								<a
									href={url}
									download={
										preview.result.frames ? "原片取帧.jpg" : "原片区间.mp4"
									}
								>
									下载{preview.result.frames ? "拼图" : "预览"}
								</a>
							</p>
						</div>
					) : (
						<div className="ms-empty">
							<Images />
							<p>输入区间，或从台词中选择一处。</p>
							<p>拼图显示实际帧时间，裁切预览不改动原片。</p>
						</div>
					)}
				</div>
			</div>
		</section>
	);
}
