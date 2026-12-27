import { test, expect } from "bun:test";
import { waitForDelivery } from "./delivery-ready";
const request = { projectId: "a", projectRevision: 1 };
const saved = {
	projectId: "a",
	loadedFileRevision: 1,
	error: null,
	dirty: false,
};
test("a late viewport autosave must finish before export starts", async () => {
	let tick = 0;
	await waitForDelivery(
		request,
		() => ({ ...saved, dirty: tick >= 2 && tick < 9 }),
		async () => {
			tick++;
		},
	);
	expect(tick).toBeGreaterThanOrEqual(14);
});
test("a newer project revision or unsaved edit is never adopted by the exporter", async () => {
	let tick = 0;
	await expect(
		waitForDelivery(
			request,
			() => ({ ...saved, loadedFileRevision: tick < 2 ? 1 : 2 }),
			async () => {
				tick++;
			},
		),
	).rejects.toThrow("新版本");
	await expect(
		waitForDelivery(
			request,
			() => ({ ...saved, dirty: true }),
			async () => {},
		),
	).rejects.toThrow("仍在保存");
	await expect(
		waitForDelivery(
			request,
			() => ({ ...saved, error: "写入失败" }),
			async () => {},
		),
	).rejects.toThrow("写入失败");
});
