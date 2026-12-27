import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Fresh process: the route captures its storage root at module import. Never
// borrow a cached route pointed at an actual user's project directory.
test("review edits and normal autosave share one reversible, CAS-protected file", async () => {
	const root = await mkdtemp(join(tmpdir(), "moirai-review-"));
	try {
		const child = spawnSync(
			process.execPath,
			[join(import.meta.dir, "studio-fixture.ts")],
			{
				env: { ...process.env, OPENCUT_PROJECTS_DIR: root },
				encoding: "utf8",
				timeout: 200000,
			},
		);
		if (child.status !== 0)
			throw Error(child.stderr || child.error?.message || "fixture failed");
		expect(child.stdout).toContain("studio verified");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 210000);
