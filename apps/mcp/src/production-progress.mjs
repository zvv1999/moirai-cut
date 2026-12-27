// Resume from authoritative library receipts. Agent may supply explicit grants
// and reviews, never an endpoint, a remote job handle or an invented release.
import { z } from "zod";
import { id, request, respond, tool } from "./footage-tools.mjs";
import { executeProvider } from "./production-provider.mjs";
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const money = {
	micros: z.number().int().min(0).safe(),
	currency: z.string().regex(/^[A-Z]{3}$/),
};
const approval = z.strictObject({
	...money,
	acceptUpload: z.literal(true),
	fingerprint: hash,
});
const review = z.strictObject({
	candidate: hash,
	fingerprint: hash,
	evidence: z.string().trim().min(1).max(400),
	publish: z.literal(true).optional(),
	name: z.string().trim().min(1).max(80).optional(),
	releaseId: id.optional(),
});
const base = { libraryId: id, id };
const line = z.strictObject({
	node: id,
	id,
	provider: id,
	jobRef: id,
	invoiceLine: id,
	...money,
});
const ensure = (value, error) => {
	if (!value) throw Error(error);
};
async function advance(input, api, runtime) {
	const {
		libraryId,
		id: job,
		node,
		allowNetwork = false,
		approval,
		review,
	} = input;
	const key = { libraryId, id: job, node };
	const op = (action, extra = {}) =>
		executeProvider({ ...key, action, ...extra }, api, runtime);
	const jobCommand = (action, extra = {}) =>
		api.command({ ...key, action, ...extra });
	const graph = await jobCommand("read");
	const spec = graph.plan.nodes.find((n) => n.id === node);
	ensure(spec?.generator, "缺少生成节点");
	if (graph.filled[node]) return { stage: "refilled", ...graph.filled[node] };
	let check = await op("check");
	const response = (stage, extra = {}) => ({ stage, check, ...extra });
	if (check.recovery === "unconfirmed") return response("verify-external");
	if (
		check.state === "failed" ||
		check.state === "cancelled" ||
		check.state === "stopped"
	)
		return response("stopped");
	if (!check.candidates?.length) {
		if (
			check.recovery === "remote-poll" ||
			check.recovery === "local-delivery"
		) {
			if (!allowNetwork && check.recovery === "remote-poll")
				return response("poll-permission");
			await op("resume", { baseRevision: check.revision, allowNetwork });
		} else if (check.jobRef) return response("verify-external");
		else {
			if (check.supported && check.permission && !check.price?.valid)
				return response("needs-quote");
			if (!check.supported || !check.permission || check.issues?.length)
				return response("needs-preflight");
			if (!allowNetwork || !approval) return response("needs-approval");
			await op("start", {
				baseRevision: check.revision,
				allowNetwork,
				approval,
			});
		}
		check = await op("check");
		if (!check.candidates?.length)
			return response(
				check.recovery === "unconfirmed" ? "verify-external" : "pending",
			);
	}
	ensure(
		check.permission &&
			check.supported &&
			!graph.incompatible[node] &&
			!["paused", "cancelled"].includes(graph.status),
		"授权、组件或任务状态已变化",
	);
	let choice = check.selected;
	const approved =
		review &&
		review.fingerprint === check.fingerprint &&
		check.candidates.some((c) => c.id === review.candidate);
	if (review)
		ensure(
			approved && (!choice || choice === review.candidate),
			"复核证据与当前候选版本不符",
		);
	if (!choice) {
		if (!approved) return response("needs-review");
		choice = review.candidate;
		await jobCommand("select", { baseRevision: check.revision, choice });
		check = await op("check");
	}
	const candidate = check.candidates.find((c) => c.id === choice);
	ensure(candidate && choice === check.selected, "候选已改变");
	if (spec.kind === "audio") return response("voice-ready", { candidate });
	ensure(
		spec.kind === "video" && candidate.media.sourceId,
		"需要已入库的视频候选",
	);
	const source = candidate.media.sourceId;
	const state = await request(libraryId, "state");
	const shots = state.shots.filter((s) => s.sourceId === source);
	const releases = (await request(libraryId, "releases")).releases.filter(
		(r) =>
			shots.some((s) => s.id === r.shot.id && s.status === "published") &&
			(!review?.releaseId || r.id === review.releaseId),
	);
	if (!releases.length) {
		if (review?.releaseId) throw Error("指定发布号不属于复核候选");
		if (!approved || !review.publish)
			return response("needs-publication", { candidate });
		if (shots.some((s) => s.status === "published"))
			return response("publishing");
		if (shots.length > 1) return response("choose-release");
		const record = state.sources.find((s) => s.id === source);
		if (!record?.previewReady) return response("waiting-for-preview");
		const shot =
			shots[0] ??
			(await request(libraryId, "sources/" + id.parse(source) + "/manual", {}));
		if (!["review", "draft", "pending"].includes(shot.status))
			return response("publishing", { status: shot.status });
		ensure(
			shot.sourceId === source &&
				candidate.media.durationTicks >= spec.durationTicks,
			"候选不覆盖所需的时间范围",
		);
		await request(libraryId, "shots/" + id.parse(shot.id) + "/confirm", {
			baseRevision: shot.revision,
			name: review.name ?? "合成补镜",
			description: review.evidence,
			startTicks: 0,
			endTicks: candidate.media.durationTicks,
			tags: ["合成补镜"],
			roles: [],
			unsupportedClaims: ["实拍证明"],
			recipe: { ...shot.recipe, colorMode: "preserve" },
		});
		return response("publishing");
	}
	if (releases.length !== 1) return response("choose-release");
	const releaseId = id.parse(releases[0].id);
	if (!spec.slot) return response("published", { candidate, releaseId });
	const { run } = await request(
		libraryId,
		"productions/" + id.parse(graph.plan.productionId),
	);
	ensure(
		run.projectId === graph.plan.projectId &&
			run.status === "gaps" &&
			run.gaps.some((g) => g.key === spec.slot && !g.claim),
		"原工程、缺口或锁镜状态已变化",
	);
	const done = await jobCommand("refill", {
		baseRevision: check.revision,
		productionRevision: run.revision,
		releaseId,
	});
	return {
		stage: "refilled",
		releaseId,
		taskId: run.id,
		projectId: run.projectId,
		remaining: done.last.outcome.gaps.length,
	};
}
async function updateQuote(input, api, runtime) {
	const { libraryId, id, node, baseRevision, rate } = input;
	const graph = await api.command({ libraryId, id, action: "read" });
	ensure(
		graph.revision === baseRevision &&
			!["paused", "cancelled", "completed"].includes(graph.status),
		"任务状态已变化",
	);
	const spec = graph.plan.nodes.find((n) => n.id === node);
	const provider = spec?.generator;
	const check = await executeProvider(
		{ libraryId, id, node, action: "check" },
		api,
		runtime,
	);
	ensure(
		provider &&
			check.supported &&
			check.fingerprint === input.fingerprint &&
			provider.model === input.model &&
			provider.provider === input.provider,
		"报价对象与当前模型、输入或供应商不符",
	);
	ensure(
		!check.jobRef &&
			!check.candidates.length &&
			!graph.selected[node] &&
			!graph.filled[node],
		"已有请求的原始报价不可替换",
	);
	ensure(rate.expiresAt > Math.floor(Date.now() / 1000), "报价已过期");
	const ports = provider.request.ports;
	let units = 1;
	if (rate.unit === "second") {
		const value = ports.duration?.[0];
		ensure(
			typeof value === "number" && Number.isFinite(value) && value > 0,
			"模型未指定计费秒数",
		);
		units = Math.ceil(value);
	} else if (rate.unit === "codepoint") {
		ensure(
			typeof ports.text?.[0] === "string" && ports.text.length === 1,
			"缺少明确的计费文字",
		);
		units = Array.from(ports.text[0]).length;
	}
	const micros = units * rate.micros;
	ensure(Number.isSafeInteger(micros) && units > 0, "金额超出可计算范围");
	const quote = {
		micros,
		currency: rate.currency,
		expiresAt: rate.expiresAt,
		evidence: rate.evidence,
	};
	const out = {
		source: "supplied-rate",
		quote,
		units,
		unit: rate.unit,
		submitted: false,
		revision: graph.revision,
	};
	if (!input.save) return out;
	provider.quote = quote;
	// This is the stored, already compiled plan. Never pass a fresh request body
	// or re-compile a provider's constraints as if they were editor ports.
	const saved = await request(libraryId, "jobs", {
		id,
		action: "save",
		baseRevision,
		plan: graph.plan,
	});
	return { ...out, revision: saved.revision };
}
async function reconcile(libraryId, rows, commit, api, runtime) {
	const keys = new Set(),
		jobs = new Set(),
		result = [];
	for (const row of rows) {
		const { id, node, provider, ...bill } = row;
		const stamp = provider + "/" + bill.invoiceLine;
		ensure(!keys.has(stamp) && !jobs.has(bill.jobRef), "账单行或任务重复");
		keys.add(stamp);
		jobs.add(bill.jobRef);
	}
	for (const row of rows) {
		const { id, node, provider, ...bill } = row;
		const op = (action, extra = {}) =>
			executeProvider({ libraryId, id, node, action, ...extra }, api, runtime);
		let current;
		try {
			current = await op("check");
		} catch {
			result.push({
				id,
				node,
				provider,
				invoiceLine: bill.invoiceLine,
				jobRef: bill.jobRef,
				status: "unresolved",
			});
			continue;
		}
		const original = current.bill;
		const same =
			original &&
			original.invoiceLine === bill.invoiceLine &&
			original.actualMicros === bill.micros &&
			original.currency === bill.currency;
		const matched =
			provider === current.provider &&
			bill.jobRef === current.jobRef &&
			current.quote?.currency === bill.currency &&
			["failed", "completed", "cancelled"].includes(current.state);
		let status = !matched
			? "unmatched"
			: same
				? "already-applied"
				: original
					? "conflict"
					: "matched";
		if (status === "matched" && commit) {
			try {
				const r = await op("reconcile", {
					baseRevision: current.revision,
					bill,
				});
				status = r.bill ? "applied" : "unconfirmed";
			} catch {
				status = "conflict";
			}
		}
		result.push({
			provider,
			id,
			node,
			invoiceLine: bill.invoiceLine,
			jobRef: bill.jobRef,
			status,
			quoted: current.quote?.micros,
			actual: bill.micros,
			currency: bill.currency,
		});
	}
	return {
		rows: result,
		allApplied: result.every((r) =>
			["already-applied", "applied"].includes(r.status),
		),
	};
}
const voiceSpec = z.strictObject({
	role: z.string().trim().min(1).max(64),
	sku: z.string().trim().min(1).max(200),
	provider: id,
	module: id,
	model: z.string().trim().min(1).max(100),
	scope: id,
	authorizationRef: id,
	expiresAt: z.number().int().positive(),
	language: z.string().max(18).optional(),
	voiceId: id.optional(),
	sampleSha256: hash.optional(),
});
async function profile(
	{ action, libraryId, id: assetId, baseRevision, spec },
	api,
) {
	const write = (name, grant, notes) =>
		request(libraryId, "creative", {
			id: assetId,
			kind: "voice",
			baseRevision,
			name,
			content: { notes, grant },
		});
	if (action === "save") {
		const v = voiceSpec.parse(spec);
		ensure(
			Boolean(v.voiceId) !== Boolean(v.sampleSha256),
			"只选择一个已授权的音色或样本",
		);
		const host = await api.engine();
		ensure(
			api.providers.includes(v.provider) && api.modelModules.includes(v.module),
			"未知语音组件",
		);
		const item = (await host.inspect(v.module)).find(
			(m) => m.endpoint.ports.model === v.model,
		);
		ensure(
			item?.endpoint.ports.result === "audio" &&
				item.endpoint.ports.ports.some(
					(p) => p.name === (v.voiceId ? "voiceId" : "voiceReference"),
				),
			"模型未声明此音色端口",
		);
		ensure(
			(await host.service(v.provider)).offers.some(
				(o) =>
					o.module === "@hypit/" + v.module &&
					o.model === item.endpoint.capability.name,
			),
			"供应商未声明该音色模型",
		);
		if (v.sampleSha256) {
			const r = await request(
				libraryId,
				"layer-media/" + v.sampleSha256,
				undefined,
				{ streamOut: true },
			);
			await r.body?.cancel();
		}
		const saved = await write(
			v.sku + " · " + v.role,
			{
				assetRef: v.voiceId ?? v.sampleSha256,
				scope: v.scope,
				authorizationRef: v.authorizationRef,
				expiresAt: v.expiresAt,
			},
			JSON.stringify({ format: "moirai.voice-profile@1", profile: v }),
		);
		return { id: saved.id, revision: saved.revision, remoteCreated: false };
	}
	const head = (await request(libraryId, "creative")).assets.find(
		(a) => a.id === assetId && a.kind === "voice",
	);
	ensure(head && head.revision === baseRevision, "音色授权版本已变化");
	const { asset } = await request(
		libraryId,
		"creative/" + assetId + "/" + head.revision,
	);
	const { grant, notes } = asset.content;
	if (action === "revoke") {
		const revoked = await write(asset.name, { ...grant, expiresAt: 0 }, notes);
		return {
			id: assetId,
			revision: revoked.revision,
			localRevoked: true,
			remoteDeleted: false,
		};
	}
	ensure(grant.expiresAt > Math.floor(Date.now() / 1000), "音色已撤销或到期");
	const data = JSON.parse(notes);
	ensure(data.format === "moirai.voice-profile@1", "无音色模板");
	const v = voiceSpec.parse(data.profile);
	ensure(
		(v.voiceId ?? v.sampleSha256) === grant.assetRef &&
			v.authorizationRef === grant.authorizationRef &&
			v.scope === grant.scope &&
			v.expiresAt === grant.expiresAt,
		"预设与授权不一致",
	);
	let ports;
	if (v.sampleSha256) {
		const r = await request(
			libraryId,
			"layer-media/" + v.sampleSha256,
			undefined,
			{ streamOut: true },
		);
		const bytes = Buffer.from(await r.arrayBuffer());
		const { createHash } = await import("node:crypto");
		ensure(
			createHash("sha256").update(bytes).digest("hex") === v.sampleSha256,
			"授权样本已改变",
		);
		ports = {
			voiceReference: [
				{
					role: "audio",
					artifact: {
						kind: "blob",
						resource: "res_" + v.sampleSha256,
						size: bytes.length,
						mediaType: "audio/wav",
					},
				},
			],
		};
	} else ports = { voiceId: [v.voiceId] };
	return {
		role: v.role,
		sku: v.sku,
		scope: v.scope,
		language: v.language,
		generator: {
			grant: { id: assetId, revision: baseRevision },
			module: v.module,
			model: v.model,
			provider: v.provider,
			ports,
		},
	};
}
export function registerProgress(server, api, runtime) {
	tool(
		server,
		"moirai_voice_profile",
		"在当前素材库保存、读取或撤销同一 SKU 和角色的音色预设，绑定已授权的供应商音色号或本库录音。仅管理本地授权，不创建或删除远端声音。",
		{
			...base,
			action: z.enum(["save", "read", "revoke"]),
			baseRevision: z.number().int().nonnegative(),
			spec: voiceSpec.optional(),
		},
		async (args) => respond(await profile(args, api)),
	);
	tool(
		server,
		"moirai_job_quote",
		"按用户提供的有效报价单计算指定请求金额，核对供应商、版本和请求摘要。save 仅保存报价，不提交生成。计价单位为单次、向上取整的秒或 Unicode 码点。",
		{
			...base,
			node: id,
			model: z.string().min(1),
			provider: id,
			fingerprint: hash,
			baseRevision: z.number().int().positive(),
			save: z.literal(true).optional(),
			rate: z.strictObject({
				...money,
				unit: z.enum(["request", "second", "codepoint"]),
				evidence: id,
				expiresAt: z.number().int().positive(),
			}),
		},
		async (args) => respond(await updateQuote(args, api, runtime)),
	);
	tool(
		server,
		"moirai_advance",
		"推进 Moirai 任务中的一个补镜或语音节点。读取当前版本和授权，按已确认请求提交或续查。仅在提供经复核的候选号和依据后选择，publish 另需发布许可。已发布视频按来源和槽位回填原工程。",
		{
			...base,
			node: id,
			allowNetwork: z.boolean().optional(),
			approval: approval.optional(),
			review: review.optional(),
		},
		async (args) => respond(await advance(args, api, runtime)),
	);
	tool(
		server,
		"moirai_bills",
		"按供应商、任务和外部账单行核对真实扣费。默认预览。commit 只核销匹配行，重试时保留已有凭据。不发起支付。",
		{
			libraryId: id,
			rows: z.array(line).min(1).max(100),
			commit: z.literal(true).optional(),
		},
		async (args) =>
			respond(
				await reconcile(args.libraryId, args.rows, args.commit, api, runtime),
			),
	);
}
