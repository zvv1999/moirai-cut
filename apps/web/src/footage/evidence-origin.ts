export function usesModelEndpoint(mode?: string) {
	return mode === "video" || mode === "frames";
}

export function evidenceOrigin(mode: string, model: string) {
	switch (mode) {
		case "work-import":
			return "Agent · 原片理解回执";
		case "work":
			return "Agent · 分镜理解";
		case "breakdown":
		case "hypit":
		case "ffmpeg":
			return "Moirai · 本地拆镜";
		case "video":
		case "frames":
			return [model, mode === "video" ? "视频分析" : "采样帧分析"]
				.filter(Boolean)
				.join(" · ");
		default:
			return "人工标注";
	}
}
