import {
	activeAt,
	stamp,
	show,
	type Clip,
	type Project,
	type Review,
	type Section,
} from "./model";

export function Timeline({
	project,
	rows,
	tick,
	seek,
	choose,
	review,
	sceneId,
}: {
	project: Project;
	rows: Clip[];
	tick: number;
	seek: (n: number) => void;
	choose: (c: Clip) => void;
	review: Review;
	sceneId: string;
}) {
	const native = project.production?.native;
	const scene = project.scenes.find((s) => s.id === sceneId);
	const sections: Section[] = native?.sections?.length
		? native.sections
		: (scene?.tracks.main.elements ?? []).map((e) => ({
				key: e.id,
				startTicks: e.startTime,
				durationTicks: e.duration,
				caption: e.name,
			}));
	const events = [
		...(scene?.bookmarks ?? []).map((b) => ({
			name: b.name ?? "标记",
			time: b.time,
		})),
		...(review.anchors ?? []).map((a) => ({ name: a.key, time: a.tick })),
		...(review.comments ?? []).map((c) => ({
			name: "批注 · " + c.text,
			time: c.tick,
		})),
		...(native?.audio ?? []).map((a) => ({
			name: a.kind + " · " + (a.text ?? a.sha256?.slice(0, 8) ?? ""),
			time: a.startTicks,
		})),
		...rows
			.filter((c) => c.type === "text" && !c.slot)
			.map((c) => ({
				name: String(c.params?.content ?? c.name),
				time: c.startTime,
			})),
	]
		.filter((e) => Number.isSafeInteger(e.time) && e.time >= 0)
		.sort((a, b) => a.time - b.time);
	return (
		<>
			<section>
				<strong>{native?.title ?? project.metadata.name}</strong>
				<p>
					{native?.sections?.length
						? "脚本段落与词时来自已保存的工程定义。"
						: "当前工程没有脚本时码，按主轨显示片段。"}
				</p>
				{sections.map((s, i) => {
					const link = project.production?.bindings?.find(
						(b) => b.key === s.key,
					);
					const main = scene?.tracks.main.elements.find(
						(c) => c.id === (link?.elementId ?? s.key),
					);
					const caption = rows.find(
						(c) => c.type === "text" && c.slot === s.key,
					);
					const t = main?.startTime ?? s.startTicks,
						d = main?.duration ?? s.durationTicks;
					if (!Number.isSafeInteger(t) || !Number.isSafeInteger(d))
						return (
							<p key={i} role="alert">
								段落 {s.key} 缺少时间依据
							</p>
						);
					const words = (s.words ?? []).filter(
						(w) =>
							Number.isSafeInteger(w.startTicks) &&
							Number.isSafeInteger(w.endTicks) &&
							w.startTicks >= 0 &&
							w.endTicks > w.startTicks,
					);
					const edited = caption && caption.params?.content !== s.caption;
					return (
						<article
							className={tick >= t && tick < t + d ? "ms-live" : ""}
							key={s.key + "-" + i}
						>
							<div className="ms-row">
								<button onClick={() => seek(t)}>
									{stamp(t)} – {stamp(t + d)}
								</button>
								<span>{s.purpose || s.key}</span>
								{caption && (
									<button onClick={() => choose(caption)}>改文案</button>
								)}
							</div>
							<div>
								{String(caption?.params?.content ?? s.caption ?? s.key)}
							</div>
							{edited && <p>原稿 · {s.caption}（原始词时未重新对齐）</p>}
							{words.length ? (
								<>
									<small>工程词证据 · 绝对时刻</small>
									<div className="ms-words">
										{words.map((w, j) => (
											<button
												aria-pressed={tick >= w.startTicks && tick < w.endTicks}
												key={j}
												onClick={() => seek(w.startTicks)}
												title={[
													w.source ?? "工程词时",
													stamp(w.startTicks) + " – " + stamp(w.endTicks),
													w.confidence !== undefined
														? "置信度 " + w.confidence
														: "",
												].join(" ")}
											>
												{w.text}
												<small>{stamp(w.startTicks)}</small>
											</button>
										))}
									</div>
								</>
							) : (
								<small>无可核验词时，可按段落定位</small>
							)}
						</article>
					);
				})}
			</section>
			<section>
				<strong>事件 · {events.length}</strong>
				{events.map((e, i) => (
					<button key={i} className="ms-event" onClick={() => seek(e.time)}>
						{stamp(e.time)} · {e.name}
					</button>
				))}
			</section>
			<section>
				<strong>全部轨道对象</strong>
				{rows.map((c) => (
					<button
						key={c.id}
						className="ms-event"
						aria-pressed={activeAt(c, tick)}
						onClick={() => choose(c)}
					>
						{stamp(c.startTime)} · {c.trackName} · {c.name}
					</button>
				))}
			</section>
		</>
	);
}

export function Source({
	project,
	review,
	rows,
	clip,
	choose,
}: {
	project: Project;
	review: Review;
	rows: Clip[];
	clip?: Clip;
	choose: (c: Clip) => void;
}) {
	const pin = project.production;
	const native = pin?.native;
	const groups =
		review.anchors?.filter((a) => !clip || Object.hasOwn(a.offsets, clip.id)) ??
		[];
	const styles =
		review.styles?.filter((a) => !clip || a.members.includes(clip.id)) ?? [];
	return (
		<>
			<section>
				<strong>{clip?.name ?? project.metadata.name}</strong>
				{clip?.readOnly && <p role="alert">{clip.readOnly}</p>}
				<p>
					当前工程 v{project.revision} ·{" "}
					{pin?.rule
						? "规则 " + pin.rule.id + " v" + pin.rule.revision
						: "未绑定素材库规则"}
				</p>
				<p>
					原始规则、运行快照和素材版本只读。调时、文案和共享参数保存在本工程。
				</p>
				{clip && (
					<details open>
						<summary>对象与来源</summary>
						<pre>
							{show({
								id: clip.id,
								track: clip.trackName,
								slot: clip.slot,
								start: stamp(clip.startTime),
								end: stamp(clip.startTime + clip.duration),
								media: clip.mediaId,
								release: clip.releaseId ?? clip.media?.footage?.releaseId,
								params: clip.params,
								origin: native?.origins?.filter((o) => o.key === clip.slot),
							})}
						</pre>
					</details>
				)}
			</section>
			<section>
				<strong>可写依赖 · 选中对象</strong>
				{!styles.length && !groups.length && (
					<p>尚无共享绑定。可在「参数」中指定同一锚点或共享样式的对象。</p>
				)}
				{[
					...groups.map((a) => ({
						id: a.id,
						name: a.key + " · " + stamp(a.tick),
						values: a.offsets,
						targets: Object.keys(a.offsets),
					})),
					...styles.map((s) => ({
						id: s.id,
						name: "共享参数",
						values: s.values,
						targets: s.members,
					})),
				].map((g) => (
					<article key={g.id}>
						<p>{g.name}</p>
						{g.targets.map((id) => {
							const target = rows.find((r) => r.id === id);
							return target ? (
								<button key={id} onClick={() => choose(target)}>
									{target.trackName} · {target.name}
								</button>
							) : (
								<p key={id} role="alert">
									缺失对象 {id}
								</p>
							);
						})}
						<pre>{show(g.values)}</pre>
					</article>
				))}
			</section>
			<section>
				<strong>创作定义与运行</strong>
				{native?.issues?.map((x, i) => (
					<p key={i} role="alert">
						{show(x)}
					</p>
				))}
				{!native && <p>该版本没有可读的创作源定义，仍可调整工程轨道。</p>}
				{Object.entries({
					规则: pin?.rule,
					任务: pin?.taskId,
					目标与配方: native?.recipe,
					参考输入: native?.reference,
					创作要求: native?.brief,
					脚本: native?.sections,
					声音: native?.audio,
					素材版本: pin?.assets,
					镜头绑定: pin?.bindings,
					候选来源: native?.origins,
					产物: native?.outputs,
				})
					.filter(([, v]) => v != null)
					.map(([k, v]) => (
						<details key={k}>
							<summary>{k}</summary>
							<pre>{show(v)}</pre>
						</details>
					))}
			</section>
		</>
	);
}
