import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { lookupResource } from "../engine-library.mjs";
const body = "背景".repeat(2999) + "茶🍵叶";
const row = {
	kind: "kit",
	id: "example.svs",
	title: "示例",
	body,
	sha256: createHash("sha256").update(body).digest("hex"),
};
const library = {
	version: "test",
	commit: "build",
	resources: [row, { ...row, id: "example.md", kind: "guide" }],
};
test("catalog search returns only pinned metadata, and Unicode pagination preserves content", () => {
	const result = lookupResource(library, { query: "茶", kind: "kit" });
	assert.equal(result.total, 1);
	assert.equal(result.items[0].body, undefined);
	const a = lookupResource(library, { id: row.id });
	const b = lookupResource(library, { id: row.id, offset: a.next });
	assert.equal(a.body + b.body, body);
	assert.equal(a.next, 6000);
	assert.equal(b.next, null);
});
test("external paths, mismatched kinds, unverified bytes and bad offsets fail closed", () => {
	for (const arg of [
		{ id: "../file" },
		{ id: row.id, kind: "guide" },
		{ id: row.id, offset: 99999 },
	])
		assert.throws(() => lookupResource(library, arg));
	assert.throws(() =>
		lookupResource({ resources: [{ ...row, body: "new" }] }, { id: row.id }),
	);
});
