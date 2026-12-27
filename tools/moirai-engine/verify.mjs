import {
	realpathSync,
	readFileSync,
	existsSync,
	readdirSync,
	mkdtempSync,
	rmdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { register } from "tsx/esm/api";
import { createHash } from "node:crypto";
register();
const dir = realpathSync(import.meta.dirname);
// Check the browser protocol before loading providers. A mismatched parser
// can accept valid requests but throw TypeError instead of a protocol error.
const { BrowsingContext } = await import(
	"chromium-bidi/out/Default/gen/src/protocol-parser/protocol-parser.js"
);
const navigate = BrowsingContext.parseNavigateParams;
assert.equal(navigate({ context: "tab", url: "about:blank" }).url, "about:blank");
assert.throws(() => navigate({ context: 1, url: 2 }), { error: "invalid argument" });

const core = resolve(dir, "node_modules/@hypit/hypit");
const { installDistributionPackageResolution } = await import(
	pathToFileURL(
		resolve(core, "packages/loader/src/node/distribution-resolution.ts"),
	)
);
installDistributionPackageResolution([core]);
const { locateNodePackage, resolveNodePackageSource } = await import(
	pathToFileURL(resolve(core, "packages/loader/src/node/location.ts"))
);
const { loadNodePackageSelection } = await import(
	pathToFileURL(resolve(core, "packages/loader/src/node/loader.ts"))
);
const project = mkdtempSync(resolve(tmpdir(), "moirai-isolated-"));
const from = resolve(project, "demo.svml");
const selected = [],
	templates = [];
const { entries } = JSON.parse(readFileSync(resolve(dir, "manifest.json")));
const errors = [];
try {
	for (const e of entries) {
		try {
			const p = realpathSync(resolve(dir, e.folder));
			if (!p.startsWith(dir + "/")) throw Error("outside bundle");
			assert.equal(realpathSync(locateNodePackage(e.name, { from }).root), p);
			const bytes = readFileSync(resolve(p, "package.json"));
			if (createHash("sha256").update(bytes).digest("hex") !== e.manifest)
				throw Error("wrong package");
			const pkg = JSON.parse(bytes);
			if (pkg.hypit?.activation) selected.push(e.name);
			if (e.name.endsWith("-kits")) {
				for (const sub of Object.keys(pkg.exports)) {
					const spec = e.name + sub.slice(1);
					const file = resolveNodePackageSource(spec, { from }).source;
					assert(
						realpathSync(file).startsWith(p + "/kits/") &&
							readFileSync(file, "utf8").trim(),
					);
					templates.push(spec);
				}
			}
			const relative =
				pkg.hypit?.activation ??
				(typeof pkg.exports === "string"
					? pkg.exports
					: (pkg.exports?.["."] ?? pkg.exports?.["./cli"])) ??
				(existsSync(resolve(p, "src/index.ts")) ? "src/index.ts" : null);
			if (typeof relative === "string") {
				await import(pathToFileURL(resolve(p, relative)));
			} else if (
				existsSync(resolve(p, "kits")) &&
				readdirSync(resolve(p, "kits")).some((v) => v.endsWith(".svs"))
			) {
				continue;
			} else throw Error("Missing activation/entry");
		} catch (err) {
			errors.push([e.name, err.message.slice(0, 220)]);
		}
	}
	console.log(
		"Loaded",
		entries.length - errors.length,
		"of",
		entries.length,
		errors,
	);
	if (errors.length || entries.length !== 90) process.exitCode = 1;
	else {
		const loaded = await loadNodePackageSelection(selected, project, {
			fallbackRoots: [core],
		});
		assert.equal(loaded.length, 63);
		assert.equal(templates.length, 8);
		const catalog = JSON.parse(readFileSync(resolve(dir, "library.json")));
		assert.equal(catalog.resources.length, 8);
		assert(catalog.resources.every(r => r.kind === "kit"));
		for (const row of catalog.resources)
			assert.equal(
				createHash("sha256").update(row.body).digest("hex"),
				row.sha256,
			);
		console.log(
			"Isolated project",
			entries.length,
			"activated",
			loaded.length,
			"templates",
			templates.length,
			"catalog",
			catalog.resources.length,
		);
	}
} finally {
	rmdirSync(project);
}
