// Build a closed, read-only catalog from the pinned source; never resolve paths from tool inputs.
import { createHash } from "node:crypto";
import {
	readFileSync,
	readdirSync,
	writeFileSync,
	realpathSync,
} from "node:fs";
import { join, sep } from "node:path";
import assert from "node:assert/strict";

export function buildResources(source, output) {
	const { commit, version, entries } = JSON.parse(
		readFileSync(join(output, "manifest.json")),
	);
	const resources = [];
	const root = realpathSync(source);
	function add(kind, id, path) {
		const target = realpathSync(path);
		assert(target.startsWith(root + sep));
		const body = readFileSync(target, "utf8");
		assert(body.trim() && body.length <= 1024 * 1024 && !body.includes("\0"));
		const title = (body.match(/^#\s+(.+)$/m)?.[1] ?? id).slice(0, 140);
		resources.push({
			kind,
			id,
			title,
			sha256: createHash("sha256").update(body).digest("hex"),
			body,
		});
	}
	for (const item of entries) {
		const name = item.name.split("/").at(-1);
		const base = join(root, "packages", name);

		if (["gpt-image-kits", "seedance-kits"].includes(name)) {
			for (const filename of readdirSync(join(base, "kits")).sort()) {
				if (filename.endsWith(".svs"))
					add("kit", name + "/" + filename, join(base, "kits", filename));
			}
		}
	}
    assert.equal(new Set(resources.map((x) => x.id)).size, 8);
    assert.equal(resources.length, 8);
	writeFileSync(
		join(output, "library.json"),
		JSON.stringify({ commit, version, resources }),
	);
}
