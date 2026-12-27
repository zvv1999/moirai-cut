import { useState } from "react";
import {
	activeAt,
	rate,
	stamp,
	type Apply,
	type Clip,
	type Review,
} from "./model";

export function Comments({
	review,
	apply,
	seek,
	tick,
	rows,
	mark,
}: {
	review: Review;
	apply: Apply;
	seek: (n: number) => void;
	tick: number;
	rows: Clip[];
	mark: () => void;
}) {
	const [mode, setMode] = useState("待处理");
	const [id, setId] = useState("");
	const [text, setText] = useState("");
	const [at, setAt] = useState<number | null>(null);
	const comments = review.comments ?? [];
	const reset = () => {
		setId("");
		setText("");
		setAt(null);
	};
	return (
		<>
			<section>
				<div className="ms-row">
					<strong>{id ? "修改批注" : "添加批注"}</strong>
					{id ? (
						<button onClick={reset}>取消修改</button>
					) : (
						<>
							<input
								aria-label="批注时间（秒）"
								type="number"
								min={0}
								step={0.01}
								value={Number(((at ?? tick) / rate).toFixed(6))}
								onChange={(e) => {
									mark();
									setAt(Math.round(Number(e.target.value) * rate));
								}}
							/>
							<button onClick={() => setAt(tick)}>用播放头</button>
						</>
					)}
				</div>
				<textarea
					placeholder="例如，换闻香镜"
					value={text}
					onChange={(e) => {
						mark();
						setText(e.target.value);
						if (at === null) setAt(tick);
					}}
				/>
				<button
					className="ms-go"
					disabled={!text.trim()}
					onClick={async () => {
						if (
							await apply(
								id
									? { op: "editComment", id, text }
									: { op: "comment", text, tick: at ?? tick },
							)
						)
							reset();
					}}
				>
					{id ? "保存修改" : "记录批注"}
				</button>
			</section>
			<div className="ms-row">
				{["待处理", "已确认", "全部"].map((t) => (
					<button key={t} aria-pressed={mode === t} onClick={() => setMode(t)}>
						{t}{" "}
						{
							comments.filter(
								(c) => t === "全部" || c.resolved === (t === "已确认"),
							).length
						}
					</button>
				))}
			</div>
			{comments
				.filter((c) => mode === "全部" || c.resolved === (mode === "已确认"))
				.map((c) => {
					const now = rows.filter((r) => activeAt(r, c.tick));
					return (
						<section key={c.id}>
							<div className="ms-row">
								<button onClick={() => seek(c.tick)}>
									{stamp(c.tick)} · v{c.revision}
								</button>
								<strong>{c.text}</strong>
							</div>
							<p>
								原帧 ·{" "}
								{c.at.map((r) => r.text ?? r.name).join("、") || "无对象"}
							</p>
							<p>
								现帧 ·{" "}
								{now
									.map((r) => String(r.params?.content ?? r.name))
									.join("、") || "无对象"}
							</p>
							<details>
								<summary>复查对象与素材编号</summary>
								{c.at.map((r) => (
									<small key={r.id}>
										{r.id} · {r.mediaId ?? "文字"} →{" "}
										{now.find((m) => m.id === r.id)?.mediaId ??
											(now.some((m) => m.id === r.id)
												? "文字"
												: "已移除或移动")}
									</small>
								))}
							</details>
							{c.checkedRevision != null && (
								<p>上次复核 · v{c.checkedRevision}</p>
							)}
							<div className="ms-row">
								<button
									onClick={() => {
										setText(c.text);
										setId(c.id);
										seek(c.tick);
									}}
								>
									修改
								</button>
								<button
									onClick={() =>
										apply({ op: "resolve", id: c.id, resolved: !c.resolved })
									}
								>
									{c.resolved ? "重新打开" : "确认完成"}
								</button>
								<button
									onClick={() => {
										if (window.confirm("删除这条批注？"))
											void apply({ op: "removeComment", id: c.id });
									}}
								>
									删除
								</button>
							</div>
						</section>
					);
				})}
		</>
	);
}
