import { expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { AudioManager } from "../audio-manager";

test("pausing cancels buffered audio before splitting disposes the input", () => {
	const subscribe = () => () => {};
	const editor = {
		playback: {
			getVolume: () => 1,
			getPlaybackRate: () => 1,
			getIsPlaying: () => false,
			subscribe,
			onSeek: subscribe,
		},
		timeline: { subscribe },
		media: { subscribe },
	};
	const manager = new AudioManager(editor as unknown as EditorCore);
	const playing = manager["playbackSessionId"];
	const order: string[] = [];
	manager["clipIterators"].set("clip", {
		return: async () => {
			order.push("cancel");
			return { done: true, value: undefined };
		},
	} as AsyncGenerator<never, void, unknown>);
	manager["inputs"].set("input", {
		dispose: () => order.push("dispose"),
	} as unknown as import("mediabunny").Input);
	manager["lastIsPlaying"] = true;
	manager["handlePlaybackChange"]();
	manager["handleTimelineChange"]();
	expect(order).toEqual(["cancel", "dispose"]);
	expect(manager["playbackSessionId"]).not.toBe(playing);
	manager.dispose();
});
