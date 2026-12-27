import { expect, test } from "bun:test";
import { evidenceOrigin, usesModelEndpoint } from "./evidence-origin";

test("Agent 的两种证据显示实际来源，独立分析的配置不影响回读", () => {
	expect(evidenceOrigin("work-import", "work-archive")).toBe("Agent · 原片理解回执");
	expect(evidenceOrigin("work", "work-vision")).toBe("Agent · 分镜理解");
	for (const mode of [undefined, "work", "work-import", "manual", "breakdown", "hypit", "ffmpeg"]) {
		expect(usesModelEndpoint(mode)).toBe(false);
	}
});

test("独立模型分析保留端点报错和来源，拆镜保留本地来源", () => {
	for (const mode of ["video", "frames"]) {
		expect(usesModelEndpoint(mode)).toBe(true);
		expect(evidenceOrigin(mode, "test-model")).toStartWith("test-model · ");
	}
	expect(evidenceOrigin("hypit", "test")).toBe("Moirai · 本地拆镜");
	expect(evidenceOrigin("manual", "")).toBe("人工标注");
});
