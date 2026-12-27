import { useState } from "react";
import {
	rate,
	stamp,
	show,
	type Apply,
	type Clip,
	type Row,
	type Review,
} from "./model";

function Members({
	rows,
	chosen,
	fixed,
	toggle,
}: {
	rows: Clip[];
	chosen: string[];
	fixed: boolean;
	toggle: (v: string[]) => void;
}) {
	return (
		<div className="ms-members">
			{rows.map((c) => (
				<label key={c.id}>
					<input
						type="checkbox"
						checked={chosen.includes(c.id)}
						disabled={fixed || !!c.readOnly}
						onChange={(e) =>
							toggle(
								e.target.checked
									? [...chosen, c.id]
									: chosen.filter((s) => s !== c.id),
							)
						}
					/>
					{c.trackName} · {c.name} · {stamp(c.startTime)} {c.readOnly}
				</label>
			))}
			{chosen
				.filter((id) => !rows.some((c) => c.id === id))
				.map((id) => (
					<p role="alert" key={id}>
						引用已失效 · {id}
					</p>
				))}
		</div>
	);
}

export function Parameters({
	clip,
	rows,
	review,
	apply,
	mark,
	duration,
	section,
}: {
	clip: Clip;
	rows: Clip[];
	review: Review;
	apply: Apply;
	mark: () => void;
	duration: number;
	section?: string;
}) {
	const { id, params = {}, type } = clip;
	const anchor = review.anchors?.find((a) => Object.hasOwn(a.offsets, id));
	const style = review.styles?.find((s) => s.members.includes(id));
	const [name, setName] = useState(clip.name);
	const [edge, setEdge] = useState("move");
	const [tick, setTick] = useState(clip.startTime);
	const [key, setKey] = useState(
		anchor?.key ?? clip.slot ?? section ?? clip.name,
	);
	const [sync, setSync] = useState(false);
	const [group, setGroup] = useState(
		Object.keys(anchor?.offsets ?? {}).filter((m) => m !== id),
	);
	const [shared, setShared] = useState(false);
	const [members, setMembers] = useState(
		(style?.members ?? []).filter((m) => m !== id),
	);
	const [values, setValues] = useState<Row>({});
	const field = (
		key: string,
		label: string,
		initial: number,
		min: number,
		max: number,
		step = 1,
	) => (
		<label>
			{label}
			<input
				type="number"
				step={step}
				min={min}
				max={max}
				value={String(values[key] ?? params[key] ?? initial)}
				onChange={(e) =>
					setValues({
						...values,
						[key]: e.target.value === "" ? "" : Number(e.target.value),
					})
				}
			/>
		</label>
	);
	const oldTick =
		edge === "end" ? clip.startTime + clip.duration : clip.startTime;
	const delta = tick - oldTick;
	const start = edge === "end" ? clip.startTime : tick;
	const end =
		edge === "move"
			? tick + clip.duration
			: edge === "end"
				? tick
				: clip.startTime + clip.duration;
	return (
		<div onInput={mark}>
			<section>
				<div className="ms-row">
					<strong>{clip.trackName}</strong>
					<span>
						{clip.type} · {clip.slot ?? clip.id}
					</span>
				</div>
				{clip.readOnly ? (
					<p role="alert">{clip.readOnly}，可在「来源」查看定义。</p>
				) : (
					<div className="ms-row">
						<input
							aria-label="对象名称"
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
						<button
							disabled={!name.trim() || name === clip.name}
							onClick={() => apply({ op: "rename", id, name })}
						>
							重命名
						</button>
					</div>
				)}
			</section>
			{!clip.readOnly && (
				<>
					<section>
						<div className="ms-row">
							<strong>时间</strong>
							{[
								["move", "移动"],
								["start", "裁左"],
								["end", "裁右"],
							].map(([k, t]) => (
								<button
									key={k}
									aria-pressed={edge === k}
									onClick={() => {
										setEdge(k);
										setTick(
											k === "end"
												? clip.startTime + clip.duration
												: clip.startTime,
										);
										if (k !== "move") setSync(false);
									}}
								>
									{t}
								</button>
							))}
						</div>
						<div className="ms-strip">
							<i
								style={{
									left: (100 * start) / duration + "%",
									width: (100 * Math.max(0, end - start)) / duration + "%",
								}}
							/>
							<input
								aria-label="拖动当前时间边缘"
								type="range"
								min={0}
								max={duration}
								step={1}
								value={tick}
								onChange={(e) => setTick(Number(e.target.value))}
							/>
						</div>
						<div className="ms-row">
							<label>
								{edge === "end" ? "终点" : "起点"}（秒）
								<input
									type="number"
									min={0}
									step={0.01}
									value={Number((tick / rate).toFixed(6))}
									onChange={(e) =>
										setTick(Math.round(Number(e.target.value) * rate))
									}
								/>
							</label>
							<span>
								{stamp(start)} – {stamp(end)}
							</span>
						</div>
						{anchor && (
							<div className="ms-row">
								<span>
									锚点 {anchor.key} · {stamp(anchor.tick)} · 偏移{" "}
									{stamp(anchor.offsets[id])}
								</span>
								<button
									onClick={() => apply({ op: "detach", id, kind: "time" })}
								>
									解除关联
								</button>
							</div>
						)}
						{edge === "move" && (
							<label>
								<input
									type="checkbox"
									checked={sync}
									onChange={(e) => setSync(e.target.checked)}
								/>
								移动共享锚点
							</label>
						)}
						{sync ? (
							<>
								<input
									aria-label="锚点来源"
									disabled={!!anchor}
									value={key}
									onChange={(e) => setKey(e.target.value)}
									placeholder="来源段落或锚点名称"
								/>
								<Members
									rows={rows.filter((c) => c.id !== id)}
									chosen={group}
									fixed={!!anchor}
									toggle={setGroup}
								/>
								<p>
									影响 {group.length + 1} 个对象 · 统一偏移 {stamp(delta)}
								</p>
								{rows
									.filter((c) => group.includes(c.id))
									.map((c) => (
										<small key={c.id}>
											{c.name} · {stamp(c.startTime)} →{" "}
											{stamp(c.startTime + delta)}
										</small>
									))}
							</>
						) : (
							<p>
								仅改当前对象{anchor ? "，保留共享锚点" : ""}
								{edge !== "move" ? "，另一端固定" : ""}。
							</p>
						)}
						<button
							className="ms-go"
							disabled={
								end <= start ||
								(sync ? !group.length || !key.trim() : delta === 0)
							}
							onClick={() =>
								apply({
									op: "time",
									id,
									edge,
									tick,
									shared: sync,
									members: group,
									key,
								})
							}
						>
							{sync ? "保存共享锚点" : "保存当前时间"}
						</button>
					</section>
					<section>
						<strong>位置与样式</strong>
						<div className="ms-fields">
							{type !== "audio" && (
								<>
									{field("transform.positionX", "水平", 0, -100000, 100000)}
									{field("transform.positionY", "垂直", 0, -100000, 100000)}
									{field("opacity", "不透明度", 1, 0, 1, 0.01)}
								</>
							)}
							{(type === "audio" || type === "video") &&
								field("volume", "音量 dB", 0, -60, 20, 0.1)}
							{type === "text" && (
								<>
									{field("fontSize", "字号", 15, 1, 1000)}
									<label>
										颜色
										<input
											type="color"
											value={String(values.color ?? params.color ?? "#ffffff")}
											onChange={(e) =>
												setValues({ ...values, color: e.target.value })
											}
										/>
									</label>
								</>
							)}
						</div>
						{type === "text" && (
							<label>
								脚本或组件文案
								<textarea
									value={String(values.content ?? params.content ?? "")}
									onChange={(e) =>
										setValues({ ...values, content: e.target.value })
									}
								/>
							</label>
						)}
						{style && (
							<div className="ms-row">
								<span>母版 · {style.members.length} 个实例</span>
								<button
									onClick={() => apply({ op: "detach", id, kind: "params" })}
								>
									解除母版
								</button>
							</div>
						)}
						<label>
							<input
								type="checkbox"
								checked={shared}
								onChange={(e) => setShared(e.target.checked)}
							/>
							共享参数
						</label>
						{shared && (
							<>
								<Members
									rows={rows.filter((c) => c.id !== id && c.type === clip.type)}
									chosen={members}
									fixed={!!style}
									toggle={setMembers}
								/>
								<p>
									本次将改动 {members.length + 1} 个实例 ·{" "}
									{rows
										.filter((c) => members.includes(c.id) || c.id === id)
										.map((c) => c.name)
										.join("、")}
								</p>
							</>
						)}
						{Object.keys(values).length > 0 && <pre>{show(values)}</pre>}
						<button
							className="ms-go"
							disabled={
								!Object.keys(values).length || (shared && !members.length)
							}
							onClick={() =>
								apply({ op: "params", id, values, shared, members })
							}
						>
							{shared ? "应用到母版与实例" : "保存当前参数"}
						</button>
					</section>
				</>
			)}
		</div>
	);
}
