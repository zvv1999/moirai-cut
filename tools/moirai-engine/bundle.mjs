// Build-time inputs only. Runtime imports must all resolve inside the app.
import {
	cpSync,
	readFileSync,
	writeFileSync,
	existsSync,
	readdirSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	realpathSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, join, dirname, relative } from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { buildResources } from "./resources.mjs";
const { commit } = JSON.parse(
	readFileSync(new URL("./source.lock.json", import.meta.url), "utf8"),
);
const [input, modules, output] = process.argv.slice(2).map((v) => resolve(v));
let source = input;
if (statSync(input).isFile()) {
	// Only the pinned, unmodified source snapshot produced by git archive.
	const sha = createHash("sha256").update(readFileSync(input)).digest("hex");
	assert.equal(
		sha,
		"8d0d68606b97c3e984d3a8aa4012b9ad410ccb9e53720579de7680b6ce3afca7",
		"Unrecognized source snapshot",
	);
	source = mkdtempSync(join(tmpdir(), "moirai-engine-"));
	process.on("exit", () => rmSync(source, { recursive: true, force: true }));
	execFileSync("tar", ["-xzf", input, "--strip-components=1", "-C", source]);
} else {
	const git = (...args) =>
		execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
	assert.equal(git("rev-parse", "HEAD"), commit);
	assert.equal(
		git(
			"status",
			"--porcelain",
			"--untracked-files=all",
			"packages",
			"skills",
			"docs",
			"README.zh-CN.md",
			"LICENSE",
		),
		"",
	);
}
assert(!existsSync(output), "Select a fresh Resources/engine directory");
const expected = readFileSync(new URL("./package-lock.json", import.meta.url));
assert(
	expected.equals(readFileSync(join(dirname(modules), "package-lock.json"))),
);
mkdirSync(output, { recursive: true });
const staged = join(output, "node_modules"),
	scope = join(staged, "@hypit");
const copy = (a, b) =>
	cpSync(a, b, { recursive: true, verbatimSymlinks: true });
copy(modules, staged);
const root = join(scope, "hypit");
// The upstream source loader checks the distribution's own node_modules first.
// npm hoists these packages next to it. Keep relocatable links inside the app.
const lookup = join(root, "node_modules", "@hypit");
mkdirSync(lookup, { recursive: true });
const digest = (p) =>
	createHash("sha256").update(readFileSync(p)).digest("hex");
const pkg = (p) => JSON.parse(readFileSync(join(p, "package.json")));
assert.equal(pkg(root).version, "0.3.8");
const { overrides } = JSON.parse(
	readFileSync(new URL("./package.json", import.meta.url), "utf8"),
);

// The distribution loader checks exact pins, independently of npm overrides.
// Update only the bundled copies, before hashing their manifests.
function alignDependencies(dest) {
	const manifest = pkg(dest);
	const pins = {
		"@hypit/browser-capture": { sharp: "0.35.4", "puppeteer-core": "25.10.0" },
		"@hypit/provider-html-local": { "puppeteer-core": "25.10.0" },
		"@hypit/media-local": { sharp: "0.35.4" },
		"@hypit/studio": { vite: "8.2.2" },
	}[manifest.name];
	if (!pins) return;
	for (const [name, upstream] of Object.entries(pins)) {
		assert.equal(manifest.dependencies[name], upstream);
		assert.equal(pkg(join(staged, name)).version, overrides[name]);
		manifest.dependencies[name] = overrides[name];
	}
	writeFileSync(join(dest, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
}

const entries = [];
for (const name of readdirSync(join(source, "packages")).sort()) {
	const repo = join(source, "packages", name);
	if (!existsSync(join(repo, "package.json"))) continue;
	const info = pkg(repo);
	const core = join(root, "packages", name),
		installed = join(scope, name);
	const dest = existsSync(core) ? core : installed;
	const origin = existsSync(dest)
		? dest === core
			? "core"
			: "distribution"
		: "extension";
	if (origin === "extension") copy(repo, dest);
	assert.equal(pkg(dest).name, info.name);
	alignDependencies(dest);
	if (origin !== "core") {
		const link = join(lookup, name);
		if (!existsSync(link)) symlinkSync(relative(lookup, dest), link, "dir");
		assert.equal(realpathSync(link), realpathSync(dest));
	}
	entries.push({
		name: info.name,
		version: pkg(dest).version,
		origin,
		folder: dest.slice(output.length + 1),
		manifest: digest(join(dest, "package.json")),
	});
}
assert.equal(entries.length, 90);
for (const dir of ["LICENSE"])
	copy(join(source, dir), join(output, dir));
writeFileSync(
	join(output, "manifest.json"),
	JSON.stringify({ commit, version: pkg(root).version, entries }, null, 2),
);
buildResources(source, output);
copy(join(import.meta.dirname, "verify.mjs"), join(output, "verify.mjs"));
execFileSync(process.execPath, [join(output, "verify.mjs")], {
	stdio: "inherit",
	cwd: realpathSync(output),
});
