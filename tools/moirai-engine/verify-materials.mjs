// Run the pinned media tests against the app's actual installed code, not a source checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
const [dist, archive] = process.argv.slice(2);
assert(
	dist && archive,
	"Use verify-materials.mjs <Moirai folder> <pinned tar.gz>",
);
const resources = realpathSync(join(dist, "Moirai Cut.app/Contents/Resources"));
const engine = join(resources, "engine");
const node = join(resources, "bin/node");
const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
assert.equal(
	digest,
	"8d0d68606b97c3e984d3a8aa4012b9ad410ccb9e53720579de7680b6ce3afca7",
);
const root = mkdtempSync(join(tmpdir(), "moirai-material-tests-"));
const fixtures = join(root, "fixtures");
const run = join(root, "run");
const media =
	process.env.MOIRAI_MEDIA_BIN || join(homedir(), ".local/share/moirai-cut/bin");
const bin = ["ffmpeg", "ffprobe"].every((n) => existsSync(join(media, n)))
	? media + ":"
	: "";
const options = {
	cwd: run,
	stdio: "inherit",
	env: { ...process.env, PATH: bin + process.env.PATH },
};
function link(path, src) {
	const real = realpathSync(src);
	assert(real.startsWith(engine + "/"));
	mkdirSync(dirname(path), { recursive: true });
	symlinkSync(real, path, "dir");
}
try {
	mkdirSync(fixtures);
	mkdirSync(join(run, "test"), { recursive: true });
	for (const n of ["ffmpeg", "ffprobe"])
		execFileSync(n, ["-version"], { ...options, stdio: "ignore" });
	execFileSync("tar", [
		"-xzf",
		resolve(archive),
		"--strip-components=1",
		"-C",
		fixtures,
	]);
	cpSync(
		join(fixtures, "test/fixture-resource.ts"),
		join(run, "test/fixture-resource.ts"),
	);
	for (const pkg of ["tsx", "linkedom", "@hypit/hypit"])
		link(join(run, "node_modules", pkg), join(engine, "node_modules", pkg));
	const { entries } = JSON.parse(readFileSync(join(engine, "manifest.json")));
	assert.equal(entries.length, 90);
	const modules = new Set([
		"media-operations",
		"image-operations",
		"narrative-speech-alignment",
		"whisperx",
		"html-program",
		"html-video",
		"script",
		"narrative-temporal",
		"speech-evidence",
		"region-evidence",
		"generation",
		"text",
		"media-local",
	]);
	const specs = [];
	for (const { name, folder } of entries) {
		const path = join(engine, folder);
		link(join(run, "node_modules", name), path);
		const pkg = name.split("/").pop();
		if (!modules.delete(pkg)) continue;
		const copy = join(run, "packages", pkg);
		const src = join(fixtures, "packages", pkg, "test");
		link(
			join(copy, "src"),
			join(path, existsSync(join(path, "dist")) ? "dist" : "src"),
		);
		const selected = {
			whisperx: "whisperx",
			"html-video": "presentation",
			"media-local": "provider",
		}[pkg];
		for (const f of readdirSync(src)) {
			if (!f.endsWith(".test.ts") || f.includes("studio")) continue;
			if (selected && f !== selected + ".test.ts") continue;
			const test = join(copy, "test", f);
			cpSync(join(src, f), test);
			if (pkg !== "media-local") specs.push(test);
		}
	}
	assert.equal(modules.size, 0);
	writeFileSync(join(run, "package.json"), '{"type":"module","private":true}');
	writeFileSync(
		join(run, "boot.mjs"),
		[
			'import {register} from "tsx/esm/api";',
			'import {realpathSync} from "node:fs";',
			'import {pathToFileURL} from "node:url";',
			"register();",
			'const d=realpathSync("node_modules/@hypit/hypit");',
			'const m=await import(pathToFileURL(d+"/packages/loader/src/node/distribution-resolution.ts").href);',
			"m.installDistributionPackageResolution([d]);",
		].join("\n"),
	);
	const args = ["--import", "./boot.mjs", "--test", "--test-concurrency=4"];
	execFileSync(node, [...args, ...specs.sort()], options);
	execFileSync(
		node,
		[
			...args,
			"--test-name-pattern=^StillVideo|^a video-only generated",
			"packages/media-local/test/provider.test.ts",
		],
		options,
	);
} finally {
	rmSync(root, { force: true, recursive: true });
}
