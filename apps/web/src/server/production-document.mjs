import {
	buildNewProjectDocument,
	refreshDerivedMetadata,
	TICKS_PER_SECOND,
} from "../../../mcp/src/document.mjs";

const track = (type, name, id, elements) => ({
	id,
	type,
	name,
	elements,
	hidden: false,
	...(type === "video" ? { muted: false } : {}),
});
function video(asset, clip) {
	const sourceDuration = Math.round(asset.duration * TICKS_PER_SECOND);
	const length = clip.sourceDuration ?? clip.durationTicks;
	const rate = length / clip.durationTicks;
	if (!Number.isSafeInteger(length) || !(rate >= 0.65 && rate <= 1) ||
		(rate !== 1 && clip.keepOriginalAudio))
		throw Error("无效视频变速 " + clip.key);
	const trimEnd = sourceDuration - clip.trimStart - length;
	if (!Number.isSafeInteger(trimEnd) || trimEnd < 0)
		throw Error("已发布分镜短于计划，不能自动拉伸 " + clip.key);
	return {
		type: "video",
		name: asset.name,
		mediaId: asset.id,
		id: clip.elementId,
		startTime: clip.startTicks,
		duration: clip.durationTicks,
		trimStart: clip.trimStart,
		trimEnd,
		sourceDuration,
		...(rate === 1 ? {} : { retime: { rate, maintainPitch: false } }),
		params: { muted: !clip.keepOriginalAudio },
		isSourceAudioEnabled: !!clip.keepOriginalAudio,
		hidden: false,
	};
}
function title(id, name, content, startTime, duration, style) {
	const channel = (property, from, to) => ({
		keys: [from, to].map((value, i) => ({
			id: id + "-" + property + "-" + i,
			time: i ? style.motionTicks : 0,
			value,
			segmentToNext: "linear",
			tangentMode: "flat",
		})),
	});
	return {
		id,
		name,
		type: "text",
		startTime,
		duration,
		trimStart: 0,
		trimEnd: 0,
		...(style.motionTicks
			? {
					animations: {
						opacity: channel("opacity", 0, style.opacity),
						...(style.motion === "rise"
							? {
									"transform.positionY": channel(
										"rise",
										style.y + style.rise,
										style.y,
									),
								}
							: {}),
					},
				}
			: {}),
		params: {
			content,
			fontSize: style.size,
			fontFamily: style.font ?? "Arial",
			fontWeight: "bold",
			color: style.color ?? "#ffffff",
			"transform.positionY": style.y,
			...(style.x == null
				? {}
				: {
						"transform.positionX": style.x,
						opacity: style.opacity,
						textAlign: "center",
						"background.enabled": style.background !== "#00000000",
						"background.color": style.background,
					}),
		},
	};
}
// Generated text assets carry a typed, versioned description in their notes.
// Ordinary notes, including other JSON templates, have no effect on a project.
function materialStyles(content, canvas) {
	let source;
	try {
		if (!content.notes?.startsWith("{")) return [];
		source = JSON.parse(content.notes);
	} catch {
		return [];
	}
	if (source?.schema !== "moirai.material.text.v1") return [];
	const { width, height, materialLayers } = source;
	if (
		![width, height].every(
			(n) => Number.isSafeInteger(n) && n > 0 && n <= 4096,
		) ||
		!Array.isArray(materialLayers) ||
		materialLayers.length !== content.layers?.length
	)
		throw Error("素材组件画幅或图层数量不一致");
	const ids = new Set();
	return materialLayers.map((p, i) => {
		const layer = content.layers[i];
		if (
			!p ||
			layer.kind !== "caption" ||
			typeof p.id !== "string" ||
			ids.has(p.id) ||
			!/^[\w-]{1,128}$/.test(p.id) ||
			![p.x, p.y, p.width, p.height, p.fontSize].every(Number.isSafeInteger) ||
			p.x < 0 ||
			p.y < 0 ||
			p.width < 1 ||
			p.height < 1 ||
			p.x + p.width > width ||
			p.y + p.height > height ||
			p.fontSize < 1 ||
			p.fontSize > 400 ||
			!Number.isFinite(p.opacity) ||
			p.opacity < 0 ||
			p.opacity > 1 ||
			(p.motion != null && !["fade", "rise", "none"].includes(p.motion)) ||
			(p.motionTicks != null &&
				(!Number.isSafeInteger(p.motionTicks) ||
					p.motionTicks < 0 ||
					p.motionTicks >= layer.durationTicks)) ||
			![p.color, p.background].every(
				(c) => typeof c === "string" && /^#[a-f\d]{6}([a-f\d]{2})?$/i.test(c),
			) ||
			typeof p.font !== "string" ||
			!/^[\p{L}\d _-]{1,80}$/u.test(p.font)
		)
			throw Error("素材组件图层参数无效");
		ids.add(p.id);
		return {
			id: p.id,
			font: p.font,
			size: Math.max(1, (p.fontSize * 90) / height),
			opacity: p.opacity,
			color: p.color,
			background: p.background,
			motion: p.motion,
			motionTicks:
				p.motion === "fade" || p.motion === "rise" ? p.motionTicks : 0,
			rise: Math.round((0.4 * p.height * canvas.height) / height),
			x: Math.round(((p.x + p.width / 2 - width / 2) * canvas.width) / width),
			y: Math.round(
				((p.y + p.height / 2 - height / 2) * canvas.height) / height,
			),
		};
	});
}
// Keep the full spoken line on the cut. The timed layer is the sole visible
// text lane and must preserve every word and boundary of the approved script.
function phraseTitles(cuts, assets, style) {
	const lanes = assets.flatMap((asset) =>
		(asset.content.layers ?? []).filter((layer) => layer.kind === "caption"),
	);
	lanes.sort((a, b) => a.startTicks - b.startTicks);
	const clean = (s) => s.replace(/[\s，、,。！？!?；;：:…“”‘’]/gu, "");
	const titles = [];
	let index = 0;
	for (const cut of cuts) {
		let cursor = cut.startTicks;
		const end = cursor + cut.durationTicks;
		let content = "";
		let part = 0;
		while (cursor < end) {
			const row = lanes[index++];
			if (
				!row || row.startTicks !== cursor ||
				!Number.isSafeInteger(row.durationTicks) || row.durationTicks <= 0 ||
				cursor + row.durationTicks > end ||
				!row.text.trim() || Array.from(row.text).length > 12
			) throw Error("短字幕与分镜边界不匹配 " + cut.key);
			titles.push(title(
				"title-" + cut.elementId + (part ? "-" + part : ""),
				cut.key, row.text, cursor, row.durationTicks,
				{ ...style, x: 0, opacity: 1, background: "#151619cc" },
			));
			content += row.text;
			part++;
			cursor += row.durationTicks;
		}
		if (!clean(content) || clean(content) !== clean(cut.caption))
			throw Error("短字幕与原旁白不一致 " + cut.key);
	}
	if (lanes.length !== index) throw Error("存在多余字幕片段");
	return titles;
}

// Map the approved Rust plan to the same editable document authored by the editor.
export function buildProductionDocument({ run, assets, rule }, media) {
	if (run.gaps.length || !run.cuts.length) throw Error("素材缺口尚未补齐");
	const main = run.cuts.map((c) => video(media.get(c.releaseId), c));
	const first = media.get(run.cuts[0].releaseId);
	const document = buildNewProjectDocument({
		name: run.input.name,
		id: run.projectId,
		sceneId: run.id,
		mainTrackId: "main-" + run.id,
		canvasSize: { width: first.width, height: first.height },
	});
	const tracks = document.scenes[0].tracks;
	tracks.main.elements = main;
	const end = main.at(-1).startTime + main.at(-1).duration;
	const chosen = assets.find((a) => a.kind === "style")?.content.style;
	// Library styles are pixels. The editor scales text from a 90-unit baseline.
	const style = {
		...chosen,
		size: chosen ? Math.max(1, (chosen.size * 90) / first.height) : 2.7,
		y: chosen?.y ?? Math.round(first.height * 0.3),
	};
	const captions = run.input.phraseCaptions
		? phraseTitles(run.cuts, assets, style)
		: run.cuts
		.filter((c) => c.caption)
		.map((c) =>
			title(
				"title-" + c.elementId,
				c.key,
				c.caption,
				c.startTicks,
				c.durationTicks,
				style,
			),
		);
	if (captions.length)
		tracks.overlay.push(
			track("text", "脚本字幕", "titles-" + run.id, captions),
		);
	for (const [i, c] of (
		rule.content?.script?.projection?.cards ?? []
	).entries()) {
		const id = "anchor-" + rule.id + "-" + i;
		const name = c.kind === "price" ? "价格卡" : "词级标注";
		tracks.overlay.unshift(
			track("text", name, "track-" + id, [
				title(id, name, c.text, c.startTicks, c.durationTicks, {
					...style,
					y: -Math.round(first.height * 0.32),
				}),
			]),
		);
	}
	for (const a of assets) {
		const labels = {
			caption: "字幕",
			narration: "口播",
			sync: "同期声",
			effect: "动作音效",
			ambience: "环境声",
			music: "背景音乐",
		};
		const styles = materialStyles(a.content, first);
		for (const [i, layer] of (a.content.layers ?? []).entries()) {
			const {
				kind,
				startTicks: startTime,
				durationTicks: duration,
				trimStart,
			} = layer;
			if (kind === "caption" && run.input.phraseCaptions) continue;
			if (kind === "caption" && styles[i]) {
				const style = styles[i];
				const id = "material-" + a.id + "-" + style.id;
				const name = a.name + " · " + style.id;
				tracks.overlay.unshift(
					track("text", name, "track-" + id, [
						title(id, name, layer.text, startTime, duration, style),
					]),
				);
				continue;
			}
			const name = labels[kind],
				id = "layer-" + a.id + "-" + i;
			const list = kind === "caption" ? tracks.overlay : tracks.audio;
			const lane =
				list.find(
					(t) =>
						t.name === name &&
						t.elements.every(
							(e) =>
								e.startTime + e.duration <= startTime ||
								startTime + duration <= e.startTime,
						),
				) ??
				track(kind === "caption" ? "text" : "audio", name, "track-" + id, []);
			if (!list.includes(lane)) list.push(lane);
			if (kind === "caption")
				lane.elements.push(
					title(id, name, layer.text, startTime, duration, style),
				);
			else {
				const m = media.get(layer.mediaSha256);
				const sourceDuration = Math.round(m.duration * TICKS_PER_SECOND);
				if (duration + trimStart > sourceDuration + 2)
					throw Error("音轨原文件时长不足");
				lane.muted = false;
				lane.elements.push({
					id,
					name,
					type: "audio",
					sourceType: "upload",
					mediaId: m.id,
					startTime,
					duration,
					sourceDuration,
					trimStart,
					trimEnd: Math.max(0, sourceDuration - duration - trimStart),
					params: { volume: 0, muted: false },
				});
			}
		}
		const c = a.content.component;
		if (!c) continue;
		const id = "part-" + a.id;
		if (c.kind === "layer") {
			const clip = video(media.get(c.renderedReleaseId), {
				elementId: id,
				key: c.parameter,
				startTicks: 0,
				trimStart: 0,
				durationTicks: end,
				keepOriginalAudio: false,
			});
			tracks.overlay.push(track("video", a.name, "overlay-" + a.id, [clip]));
		} else {
			const text = run.input.parameters[c.parameter];
			if (!text) throw Error("组件缺少文字参数");
			tracks.overlay.unshift(
				track("text", a.name, "overlay-" + a.id, [
					title(id, a.name, text, 0, end, {
						...style,
						y:
							c.kind === "price"
								? -Math.round(first.height * 0.32)
								: Math.round(first.height * 0.32),
					}),
				]),
			);
		}
	}
	if (run.input.mode === "preview") {
		tracks.overlay.unshift(
			track("text", "试剪标识", "review-track-" + run.id, [
				title(
					"review-" + run.id,
					"仅供内部选镜",
					"内部试剪  ·  商品待核",
					0,
					end,
					{ ...style, size: 1.45, y: -Math.round(first.height * 0.421) },
				),
			]),
		);
	}
	document.production = {
		...(run.input.mode === "preview"
			? { reviewSourceProduct: run.input.reviewSourceProduct }
			: {}),
		taskId: run.id,
		inputHash: run.requestHash,
		rule: { id: rule.id, revision: rule.revision },
		...(chosen?.fontSha256
			? {
					font: {
						family: chosen.font,
						sha256: chosen.fontSha256,
						fallback: chosen.fallback,
					},
				}
			: {}),
		assets: assets.map((a) => ({ id: a.id, revision: a.revision })),
		bindings: run.cuts.map(({ key, elementId, releaseId, locked }) => ({
			key,
			elementId,
			releaseId,
			locked,
		})),
	};
	return refreshDerivedMetadata({ document, now: new Date().toISOString() });
}
