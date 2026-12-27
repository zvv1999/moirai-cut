// Resolve a source-verified location recording to its original slot exactly once.
// The Rust studio command owns all later moves and detach operations.
export function sceneSoundState(previous, scene, production) {
	const native = production?.native;
	if (
		previous?.actionDefaultsVersion ||
		!Array.isArray(native?.audio) ||
		!Array.isArray(native?.sections) ||
		!Array.isArray(production?.bindings)
	)
		return previous;
	const takes = native.audio.filter(
		(a) => a?.kind === "effect" && a.locationReceipt,
	);
	if (!takes.length) return previous;
	const anchors = previous?.anchors ?? [];
	if (!Array.isArray(anchors)) throw Error("审片锚点损坏");
	const tracks = scene.tracks;
	const elements = [tracks.main, ...tracks.audio].flatMap((t) => t.elements);
	const taken = new Set(anchors.flatMap((a) => Object.keys(a.offsets)));
	const actions = new Map();
	const digest = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
	for (const take of takes) {
		const section = native.sections[take.shot - 1];
		if (
			!section ||
			!Number.isSafeInteger(take.shot) ||
			!Number.isSafeInteger(take.offsetTicks) ||
			typeof section.key !== "string" ||
			(take.anchorKey != null && section.key !== take.anchorKey) ||
			!digest(take.locationReceipt) ||
			!digest(take.originalSha256) ||
			!digest(take.sha256) ||
			!take.mediaId ||
			taken.has(take.elementId)
		)
			continue;
		const matches = production.bindings.filter((b) => b.key === section.key);
		if (matches.length !== 1 || taken.has(matches[0].elementId)) continue;
		const video = elements.find((e) => e.id === matches[0].elementId);
		const sound = elements.find((e) => e.id === take.elementId);
		if (
			video?.type !== "video" ||
			sound?.type !== "audio" ||
			sound.mediaId !== take.mediaId ||
			sound.trimStart ||
			sound.retime ||
			video.retime ||
			sound.duration !== take.durationTicks ||
			video.startTime !== section.startTicks ||
			video.duration !== section.durationTicks ||
			sound.startTime !== take.startTicks ||
			sound.startTime !== video.startTime + take.offsetTicks
		)
			continue;
		const anchor = actions.get(video.id) ?? {
			id: "action-" + take.locationReceipt,
			key: video.id,
			tick: video.startTime,
			offsets: { [video.id]: 0 },
		};
		anchor.offsets = { ...anchor.offsets, [sound.id]: take.offsetTicks };
		actions.set(video.id, anchor);
		taken.add(sound.id);
	}
	return {
		...previous,
		actionDefaultsVersion: 1,
		anchors: [...anchors, ...actions.values()],
	};
}
