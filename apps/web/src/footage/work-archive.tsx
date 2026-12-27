"use client";
import Image from "next/image";
import { useEffect, useState } from "react";
import { Copy, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "./library-api";
import { libraryHeaders } from "./library-session";
import "./work-archive.css";
type Page = {
	count: number;
	sources: number;
	folders: Record<string, number>;
	detailed: number;
	reviewed: number;
	pending: number;
	total: number;
	items: {
		source: {
			fromTicks: number;
			toTicks: number;
			cardSha256: string;
			label: string;
			receiptId: string;
			framing: string;
		};
		file: string;
		shotId?: string;
		reading?: {
			action: string;
			intent: string;
			role: string;
			terms: string[];
			frame: number;
			text: string;
		};
		why?: string;
		suggestedTags?: string[];
	}[];
};
const size = 18;
const sec = (tick: number) => (tick / 120000).toFixed(2);
export function WorkArchive() {
	const [data, setData] = useState<Page>();
	const [error, setError] = useState("");
	const [folder, choose] = useState("");
	const [meaning, query] = useState("");
	const [pending, filter] = useState(false);
	const [offset, page] = useState(0);
	const [refresh, reload] = useState(0);
	useEffect(() => {
		let live = true;
		const timer = setTimeout(() => {
			const params = new URLSearchParams({
				folder,
				meaning,
				offset: String(offset),
				pendingOnly: String(pending),
				limit: String(size),
			});
			api<Page>("work-archive?" + params)
				.then((v) => {
					if (live) {
						setData(v);
						setError("");
					}
				})
				.catch((e) => {
					if (live)
						setError(e instanceof Error ? e.message : "原片索引读取失败");
				});
		}, 180);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [folder, meaning, offset, pending, refresh]);
	const copy = async () => {
		try {
			const lib = libraryHeaders()["x-footage-library"];
			if (!lib) throw Error("请选择当前素材库");
			await navigator.clipboard.writeText(
				"用 Moirai 素材库，固定 libraryId 为 " +
					lib +
					"。仅复核已有原片索引，使用 moirai_archive 的 pendingOnly=true 从 offset 0 循环取未看项，最多每批18条。用 moirai_archive_frames 分次实际看三帧证据图，在当前 Agent 会话分给子任务。核对主体动作、可见原文、举证帧号、意图、角色和检索词，用原 receiptId、cardSha256 和 baseRevision 经 moirai_archive_save 写回。缺证据就保留缺口，无进展时停止并报缺。不根据目录名推定商品，不使用系统 Vision，不改审核或发布。",
			);
			toast.success("已复制原片复核任务");
		} catch (e) {
			setError(e instanceof Error ? e.message : "复制失败");
		}
	};
	return (
		<section className="ma-library">
			<div className="material-bar">
				<div>
					<strong>原片与 Agent 画面依据</strong>
					<p>
						原片仍在源目录，断开硬盘后可查证据图。目录仅用于筛选，正式选镜需要单独审核。
					</p>
				</div>
				<Button variant="outline" onClick={copy}>
					<Copy />
					复制待复核任务
				</Button>
			</div>
			<div className="ma-filters">
				<Input
					aria-label="检索原片语义"
					placeholder="搜索动作、画面文字或用途"
					value={meaning}
					onChange={(e) => {
						page(0);
						query(e.target.value);
					}}
				/>
				<select
					aria-label="原片目录"
					value={folder}
					onChange={(e) => {
						page(0);
						choose(e.target.value);
					}}
				>
					<option value="">全部目录</option>
					{Object.entries(data?.folders ?? {}).map(([f, n]) => (
						<option key={f} value={f}>
							{f} · {n} 镜
						</option>
					))}
				</select>
				<label>
					<input
						type="checkbox"
						checked={pending}
						onChange={(e) => {
							page(0);
							filter(e.target.checked);
						}}
					/>
					只看待复核
				</label>
				<Button
					variant="outline"
					onClick={() => {
						page(0);
						reload((v) => v + 1);
					}}
				>
					<RefreshCw />
					刷新
				</Button>
			</div>
			{error ? (
				<p role="alert">{error}</p>
			) : data ? (
				<>
					<div className="material-bar">
						<p>
							{data.sources} 个原片 · {data.count} 镜 · 已关联精读{" "}
							{data.detailed} · 已复核 {data.reviewed} · 待复核 {data.pending}
						</p>
						<div className="ma-filters">
							<small>
								{data.total ? offset + 1 : 0}–
								{Math.min(data.total, offset + size)} / {data.total}
							</small>
							<Button
								variant="outline"
								disabled={!offset}
								onClick={() => page(Math.max(0, offset - size))}
							>
								上一页
							</Button>
							<Button
								variant="outline"
								disabled={offset + size >= data.total}
								onClick={() => page(offset + size)}
							>
								下一页
							</Button>
						</div>
					</div>
					{!data.items.length && (
						<p>
							{data.count
								? "没有符合条件的原片片段。"
								: "可以让 Agent 使用 moirai_archive_link 关联已授权的素材文件夹和旧 Agent 素材库。"}
						</p>
					)}
					<div className="ma-grid">
						{data.items.map(
							({ source: s, reading: r, file, shotId, suggestedTags, why }) => (
								<article key={s.receiptId}>
									<Image
										unoptimized
										alt={s.label + "三帧证据"}
										width={582}
										height={220}
										src={"/api/footage/work-archive/cards/" + s.cardSha256}
									/>
									<div className="ma-caption">
										<small>
											{shotId
												? "已关联精读"
												: r
													? "Agent 复核 · 第 " + r.frame + " 帧"
													: "待复核"}
											{" · "}
											{sec(s.fromTicks)}–{sec(s.toTicks)} 秒
										</small>
										<h3>{r?.action ?? s.label}</h3>
										{r && (
											<p>
												{r.role} · {r.intent}
											</p>
										)}
										{why && <p>命中 · {why}</p>}
										<details>
											<summary>查看证据与原片位置</summary>
											<p>{file}</p>
											<p>
												旧标注 · {s.label} / {s.framing}
											</p>
											{r && (
												<>
													<p>画面文字 · {r.text || "未辨明"}</p>
													<p>检索词 · {r.terms.join("、")}</p>
													<p>
														业务标签建议 · {suggestedTags?.join("、") || "无"}
													</p>
												</>
											)}
										</details>
									</div>
								</article>
							),
						)}
					</div>
				</>
			) : (
				<p role="status">正在加载原片索引</p>
			)}
		</section>
	);
}
