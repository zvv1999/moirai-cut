type Snapshot = {
	projectId: string | null;
	loadedFileRevision: number | null;
	dirty: boolean;
	error: string | null;
};

// The timeline's first layout may schedule a view-state save after project load.
// Sample a quiet interval before capturing the render revision, never follow edits.
export async function waitForDelivery(
	expected: { projectId: string; projectRevision: number },
	read: () => Snapshot,
	wait: () => Promise<void> = () =>
		new Promise((resolve) => setTimeout(resolve, 150)),
) {
	let quiet = 0;
	for (let attempt = 0; attempt < 80; attempt++) {
		const s = read();
		if (
			s.projectId !== expected.projectId ||
			s.loadedFileRevision !== expected.projectRevision
		)
			throw Error("工程已有新版本，请重新读取工程");
		if (s.error) throw Error(s.error);
		quiet = s.dirty ? 0 : quiet + 1;
		if (quiet >= 6) return;
		await wait();
	}
	throw Error("工程仍在保存或编辑，请保存后重试");
}
