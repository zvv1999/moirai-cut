type Doc = Record<string, unknown>;
function isObject(v: unknown): v is Doc {
	return !!v && typeof v === "object" && !Array.isArray(v);
}
const list = (v: unknown) => (Array.isArray(v) ? v.filter(isObject) : []);
const clips = (d: Doc) =>
	list(d.scenes).flatMap((scene) => {
		const tracks = scene.tracks;
		return isObject(tracks) && isObject(tracks.main)
			? list(tracks.main.elements)
			: [];
	});

// Editor serialization drops fields outside TProject. Restore the immutable plan
// binding from the current revision before comparing or snapshotting a save.
export function preserveProduction(current: Doc | undefined, next: Doc) {
	if (current) {
		if (current.studio !== undefined) next.studio = current.studio;
		else delete next.studio;
	}
	const pin = current?.production;
	if (!current || !isObject(pin) || !Array.isArray(pin.bindings)) return;
	const before = clips(current),
		after = clips(next);
	for (const b of list(pin.bindings)) {
		if (!b.locked) continue;
		const src = before.find((c) => c.id === b.elementId),
			dest = after.find((c) => c.id === b.elementId);
		if (
			!src ||
			!dest ||
			JSON.stringify(src.retime ?? null) !== JSON.stringify(dest.retime ?? null) ||
			[
				"type",
				"mediaId",
				"startTime",
				"duration",
				"trimStart",
				"trimEnd",
				"sourceDuration",
			].some((key) => src[key] !== dest[key])
		)
			throw Error(
				"镜头 " + b.key + " 已锁定，请在制作任务中调整锁镜范围后生成新版本",
			);
	}
	const layers = (d: Doc) =>
		list(d.scenes).flatMap((scene) => {
			const t = scene.tracks;
			return isObject(t)
				? [...list(t.overlay), ...list(t.audio)].flatMap((lane) =>
						list(lane.elements),
					)
				: [];
		});
	for (const id of Array.isArray(pin.lockedLayers) ? pin.lockedLayers : []) {
		const src = layers(current).find((c) => c.id === id);
		const dest = layers(next).find((c) => c.id === id);
		if (
			!src ||
			!dest ||
			["type", "mediaId", "startTime", "duration", "trimStart", "trimEnd"].some(
				(key) => src[key] !== dest[key],
			) ||
			(isObject(src.params) &&
				src.params.content !==
					(isObject(dest.params) ? dest.params.content : undefined))
		)
			throw Error("已锁定的字幕或音轨不可替换或移动");
	}
	next.production = pin;
}
