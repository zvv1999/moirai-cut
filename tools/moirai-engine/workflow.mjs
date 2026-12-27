// Local Work/MCP batch adapter. It accepts data, never an executable or command in the manifest.
import { execFileSync } from "node:child_process";
import {
	readFileSync,
	realpathSync,
	lstatSync,
	copyFileSync,
	constants,
	createReadStream,
	existsSync,
	mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const root = realpathSync(process.argv[2]);
const read = (name) => {
	const p = join(root, name);
	assert(
		lstatSync(p).isFile() && lstatSync(p).size <= 1024 * 1024,
		"Use regular local JSON files",
	);
	return JSON.parse(readFileSync(p, "utf8"));
};
const job = read("batch.json");
const { libraryId, items, script, assets = [], reviewSourceProduct } = job;
const hash = (v) =>
	createHash("sha256").update(JSON.stringify(v)).digest("hex");
const call = (tool, args) => {
	const data = JSON.stringify({ ...args, libraryId });
	const raw = execFileSync(
		process.execPath,
		[
			join(import.meta.dirname, "work/src/moirai-cli.mjs"),
			"moirai_" + tool,
			"-",
		],
		{
			input: data,
			maxBuffer: 24 * 1024 * 1024,
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	return JSON.parse(raw);
};
function run() {
	assert(
		items.length > 0 &&
			items.length <= 100 &&
			job.pages >= 1 &&
			job.pages <= 100 &&
			Number.isInteger(job.pages),
	);
	const rows = Array.from({ length: job.pages }, (_, i) => {
		const page = read("p" + (i + 1) + ".json");
		assert(
			Array.isArray(page) && page.length > 0,
			"第 " + (i + 1) + " 页缺少分镜",
		);
		return page;
	}).flat();
	const byId = new Map(rows.map((r) => [r.id, r]));
	assert(
		rows.length === items.length &&
			byId.size === rows.length &&
			new Set(items.map((r) => r.id)).size === items.length,
		"分镜数量或编号不匹配",
	);
	const { analysis, timeline } = read("summary.json");
	const batch = items.map(({ shotId, key, baseRevision, id }) => {
		const reading = byId.get(id);
		assert(reading, "缺少分镜 " + id);
		return { shotId, key, baseRevision, reading };
	});
	const result = call("semantic_save", {
		dictionaryId: job.dictionaryId,
		analysis,
		timeline,
		rows: batch,
	});
	const { links } = call("semantic_report", { reportId: result.reportId });
	assert(links.length === items.length, "快照回读失败");
	const response = {
		created: result.created,
		reused: result.reused,
		reportId: result.reportId,
	};
	if (!script) return response;
	const searches = script.sections.map((s) => {
		const r = call("catalog", {
			meaning: s.query,
			publishedOnly: true,
			sourceProduct: reviewSourceProduct,
			limit: 3,
		});
		return {
			query: s.query,
			total: r.total,
			candidates: r.items.map((t) => ({ shotId: t.id, why: t.semanticReason })),
		};
	});
	const token = hash([script, assets, reviewSourceProduct, result.reportId]);
	const ruleId = "work-" + token.slice(0, 40);
	const head = call("creative", {});
	const old = head.assets.find((a) => a.id === ruleId);
	if (old) assert(old.revision === 1, "规则版本已变更，请重新确认");
	const rule =
		old ?? call("script", { ...script, id: ruleId, baseRevision: 0 });
	const plan = call("plan", {
		name: "内部试剪 · " + script.name,
		requestId: "preview-" + token,
		mode: "preview",
		reviewSourceProduct,
		assets,
		rule: { id: rule.id, revision: rule.revision },
	});
	const cuts = plan.cuts.map((c) => ({
		key: c.key,
		id: items.find((i) => i.shotId === c.shotId)?.id ?? c.shotId,
		at: c.startTicks,
		duration: c.durationTicks,
		reason: c.reason,
	}));
	Object.assign(response, {
		searches,
		cuts,
		gaps: plan.gaps,
		ruleId: rule.id,
		taskId: plan.id,
	});
	if (plan.gaps.length || !job.assemble) return response;
	const project = call("assemble", {
		taskId: plan.id,
		baseRevision: plan.revision,
	});
	response.project = project;
	if (job.deliver) {
		const { run } = call("productions", { taskId: plan.id });
		response.delivery = call("deliver", {
			taskId: plan.id,
			baseRevision: run.revision,
			projectId: project.projectId,
			projectRevision: project.revision,
		});
	}
	return response;
}
// Keep Work links under the folder that was granted to this turn.
async function publishLocalCopy(result) {
	const { run } = call("productions", { taskId: result.taskId });
	const d = run.delivery;
	assert(
		d &&
			run.projectId === result.project.projectId &&
			d.projectRevision === result.project.revision,
	);
	assert(
		[run.projectId, d.exportRef].every((s) => /^[a-f0-9-]{36}$/.test(s)) &&
			/^Moirai-[a-f0-9-]{36}\.mp4$/.test(d.videoName),
	);
	const exportsRoot = join(
		homedir(),
		"Library",
		"Application Support",
		"Moirai Cut 47",
		"工程",
		run.projectId,
		"exports",
	);
	const target = join(root, "交付-" + d.exportRef);
	if (!existsSync(target)) mkdirSync(target, { mode: 0o700 });
	assert(
		lstatSync(target).isDirectory() && realpathSync(target) === target,
		"请选择真实的交付目录",
	);
	const digest = async (file) => {
		const hash = createHash("sha256");
		for await (const b of createReadStream(file)) hash.update(b);
		return hash.digest("hex");
	};
	const output = {};
	for (const [type, file, name, checksum] of [
		["mp4", d.videoName, "试剪.mp4", d.videoSha256],
		[
			"draft",
			"nle-jianying-" + d.exportRef + ".zip",
			"剪映工程.zip",
			d.packageSha256,
		],
	]) {
		const source = join(exportsRoot, file),
			dest = join(target, name);
		if (!existsSync(dest)) {
			assert(
				lstatSync(source).isFile() &&
					realpathSync(source) === source &&
					(await digest(source)) === checksum,
				"工程产物已变更",
			);
			copyFileSync(source, dest, constants.COPYFILE_EXCL);
		}
		assert(
			lstatSync(dest).isFile() && (await digest(dest)) === checksum,
			"本地副本摘要不符，保留现有文件",
		);
		output[type] = dest;
	}
	return output;
}
try {
	const result = run();
	if (result.delivery) result.files = await publishLocalCopy(result);
	console.log(JSON.stringify(result, null, 2));
	if (result.gaps?.length) process.exitCode = 2;
} catch (e) {
	console.error(String(e.stderr || e.message).slice(-1200));
	process.exitCode = 1;
}
