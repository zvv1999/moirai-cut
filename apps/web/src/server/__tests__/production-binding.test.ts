import { expect, test } from "bun:test";
import { preserveProduction } from "../production-binding";

const main = (mediaId: string) => ({
	scenes: [
		{
			tracks: {
				main: {
					elements: [{ id: "intro", mediaId, startTime: 0, duration: 120000 }],
				},
			},
		},
	],
});
test("view state saves preserve the production binding and anchored media", () => {
	const production = {
		taskId: "r",
		bindings: [{ elementId: "intro", key: "s1", locked: true }],
	};
	const current = { ...main("a"), production };
	const next = main("a");
	preserveProduction(current, next);
	expect(next).toHaveProperty("production", production);
	expect(() => preserveProduction(current, main("b"))).toThrow("已锁定");
	expect(() => preserveProduction(current, { scenes: [] })).toThrow("已锁定");
});
test("unlocked slots remain editable", () => {
	const current = {
		...main("a"),
		production: { bindings: [{ elementId: "intro", locked: false }] },
	};
	const next = main("b");
	preserveProduction(current, next);
	expect(next.scenes[0].tracks.main.elements[0].mediaId).toBe("b");
});
test("ordinary saves preserve Studio state and linked audio and subtitle locks", () => {
	const scene = (caption: string, start: number) => ({
		scenes: [
			{
				tracks: {
					main: { elements: [] },
					audio: [
						{ elements: [{ id: "voice", mediaId: "v", startTime: start }] },
					],
					overlay: [
						{ elements: [{ id: "text", params: { content: caption } }] },
					],
				},
			},
		],
	});
	const current = {
		...scene("原句", 0),
		studio: { revision: 3 },
		production: { bindings: [], lockedLayers: ["voice", "text"] },
	};
	expect(() => preserveProduction(current, scene("替换", 0))).toThrow("已锁定");
	expect(() => preserveProduction(current, scene("原句", 1))).toThrow("已锁定");
	const next = { ...scene("原句", 0), studio: { revision: 99 } };
	preserveProduction(current, next);
	expect(next.studio).toEqual(current.studio);
});

test("a locked visual keeps its source playback rate", () => {
	const source = main("a");
	Object.assign(source.scenes[0]!.tracks.main.elements[0]!, { retime: { rate: 0.75 } });
	const current = {
		...source,
		production: { taskId: "retimed", bindings: [{ elementId: "intro", key: "a", locked: true }] },
	};
	expect(() => preserveProduction(current, structuredClone(source))).not.toThrow();
	expect(() => preserveProduction(current, main("a"))).toThrow("已锁定");
});
