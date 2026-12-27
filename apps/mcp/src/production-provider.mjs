// Only this tool crosses the supplier boundary. A deterministic request is
// reserved in the same database as the project *before* any paid invocation.
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { userError } from "./production-contract.mjs";
import { id, respond, productTools } from "./footage-tools.mjs";
import { getCredential, providerFetch } from "./provider-transport.mjs";
import { loadInputs, stageOutputs, deliverOutputs } from "./provider-media.mjs";

const fingerprint = z.string().regex(/^[0-9a-f]{64}$/u);
const amount = {
	micros: z.number().int().nonnegative(),
	currency: z.string().regex(/^[A-Z]{3}$/u),
};
const schema = z.strictObject({
	libraryId: id,
	id,
	node: id,
	baseRevision: z.number().int().positive().optional(),
	action: z.enum([
		"check",
		"pricing",
		"start",
		"resume",
		"cancel",
		"reconcile",
	]),
	inspectCredential: z.boolean().optional(),
	allowNetwork: z.boolean().optional(),
	approval: z
		.strictObject({ fingerprint, acceptUpload: z.literal(true), ...amount })
		.optional(),
	bill: z.strictObject({ invoiceLine: id, jobRef: id, ...amount }).optional(),
});
const ensure = (ok, reason) => {
	if (!ok) throw Error(reason);
};
const terminal = new Set(["completed", "cancelled", "failed"]);
const now = () => Math.floor(Date.now() / 1000);
const safePart = z.string().regex(/^[\w.:@#/+-]{1,180}$/u);

// Never store a signed URL, an upstream error body or arbitrary provider
// metadata. Polling the saved remote id obtains fresh collection URLs.
function handleFor(h, provider) {
	const name =
		provider === "monid"
			? "runId"
			: ["sume", "hypihub"].includes(provider)
				? "jobId"
				: "taskId";
	return {
		contract: z.literal("hypit." + provider + "-operation@1").parse(h.contract),
		route: safePart.parse(h.route),
		startedAt: z.number().int().positive().parse(h.startedAt),
		[name]: safePart.parse(h[name]),
	};
}

function readCheckpoint(remote, provider) {
	if (!remote) return {};
	try {
		const { handle, stage } = JSON.parse(remote.detail);
		return {
			...(handle ? { handle: handleFor(handle, provider) } : {}),
			...(stage
				? {
						stage: z
							.strictObject({
								token: z.string().regex(/^[\w-]{6}$/u),
								hash: fingerprint,
							})
							.parse(stage),
					}
				: {}),
		};
	} catch {
		return {};
	}
}
function safeRate(docs, ports) {
	const out = [];
	for (const doc of docs) {
		const pricing = doc.data?.pricing;
		if (!pricing || typeof pricing !== "object") continue;
		const rates = Object.fromEntries(
			Object.entries(pricing).filter(
				([k, v]) =>
					/^[a-z0-9_]{1,64}$/iu.test(k) && Number.isFinite(v) && v >= 0,
			),
		);
		const seconds = ports.duration?.[0];
		const estimate =
			pricing.mode === "per_second" &&
			Number.isFinite(seconds) &&
			Number.isFinite(rates.per_second_usd)
				? {
						micros: Math.ceil(rates.per_second_usd * seconds * 1e6),
						currency: "USD",
					}
				: undefined;
		out.push({ rates, estimate });
	}
	return out;
}
async function resolve(host, g, node, api, transport) {
	const module = g.module.slice(7);
	ensure(
		g.module === "@hypit/" + module &&
			api.modelModules.includes(module) &&
			api.providers.includes(g.provider),
		"请在制作任务中指定可用的模型和供应商",
	);
	for (const name of [g.module, "@hypit/provider-" + g.provider])
		ensure(
			node.components.some((c) => c.name === name && c.executorSha256),
			"模型或供应商没有锁定组件版本，请重新保存计划",
		);
	const match = (await host.inspect(module)).find(
		(v) => v.operation === g.operation && v.endpoint.ports.model === g.model,
	);
	ensure(
		match &&
			match.endpoint.ports.result ===
				(node.kind === "alpha" ? "image" : node.kind),
		"模型结果与节点不匹配",
	);
	const constraints = match.endpoint.sealRequest(g.request.ports);
	ensure(
		isDeepStrictEqual(JSON.parse(JSON.stringify(constraints)), g.request),
		"模型请求已变更",
	);
	const { EndpointRegistry, MemoryResourceStore } =
		await host.load("@hypit/executor");
	const registry = new EndpointRegistry();
	const service = await host.openProvider(g.provider, transport);
	await service.install(registry);
	const need = {
		id: "need:" + node.id,
		capability: match.endpoint.capability,
		returns: match.endpoint.returns,
		constraints,
		result: "record:" + node.id,
	};
	const resolution = registry.resolve(need);
	ensure(resolution.status === "resolved", "该供应商不支持此模型或当前参数");
	return {
		service,
		registration: resolution.registration,
		need,
		resources: new MemoryResourceStore(),
	};
}

export async function executeProvider(input, api, runtime = {}) {
	const args = schema.parse(input);
	const { action, libraryId, node: nodeId, id: jobId, approval, bill } = args;
	const command = (action, params = {}) =>
		api.command({ libraryId, id: jobId, node: nodeId, action, ...params });
	const saved = await command("read");
	let graph = await command("preflight");
	const node = graph.plan.nodes.find((n) => n.id === nodeId);
	const step = graph.last.steps.find((s) => s.id === nodeId);
	const g = node?.generator;
	ensure(g && step, "找不到该目标生成节点");
	const jobRef = "op_" + step.fingerprint;
	const remote = step.remote;
	let baseRevision = graph.revision;
	const checkpoint = readCheckpoint(remote, g.provider);
	const result = () => {
		const current = graph.last.steps.find((s) => s.id === nodeId);
		const candidates = (graph.candidates[nodeId] || []).filter(
			(c) => c.fingerprint === step.fingerprint,
		);
		const state = current.remote?.state;
		const { handle: ack, stage } = readCheckpoint(current.remote, g.provider);
		const unknown = state && !terminal.has(state) && !ack && !stage;
		return {
			id: jobId,
			node: nodeId,
			revision: graph.revision,
			fingerprint: step.fingerprint,
			provider: g.provider,
			model: g.model,
			state: state ?? current.status,
			jobRef: current.remote?.jobRef,
			supplierId: ack?.jobId ?? ack?.taskId ?? ack?.runId,
			recovery: unknown
				? "unconfirmed"
				: stage
					? "local-delivery"
					: ack && !terminal.has(state)
						? "remote-poll"
						: undefined,
			bill: current.bill,
			permission: current.permission,
			reason: current.authorizationIssue || current.reason,
			quote: current.quote,
			submitted: false,
			candidates: candidates.map((c) => ({ id: c.id, media: c.media })),
			selected: graph.selected[nodeId],
			next: unknown
				? "请先从供应商账单核实实际提交状态，勿重复提交"
				: candidates.length
					? node.slot
						? "moirai_job select → 审核发布 → refill"
						: "moirai_job select → run"
					: state && !terminal.has(state)
						? "moirai_provider resume"
						: undefined,
		};
	};
	if (action !== "check" && action !== "pricing")
		ensure(
			args.baseRevision === graph.revision && graph.revision === saved.revision,
			"任务版本有变化，请先重新检查",
		);
	if (action === "reconcile") {
		ensure(
			bill && bill.jobRef === remote?.jobRef,
			"需要同一任务的实际账单明细",
		);
		graph = await command("reconcile", {
			baseRevision,
			choice: bill.invoiceLine,
			external: {
				jobRef: bill.jobRef,
				state: remote.state,
				costMicros: bill.micros,
				currency: bill.currency,
			},
		});
		return result();
	}
	const issues = [];
	if (!step.fingerprint || graph.incompatible[nodeId])
		issues.push(step.reason || "前置输入或组件未就绪");
	if (!step.permission) issues.push(step.authorizationIssue || "缺少授权");
	if (!remote && !(step.quote?.expiresAt > now())) issues.push("没有有效报价");
	if (["paused", "cancelled"].includes(saved.status))
		issues.push("任务已暂停或取消");
	if (graph.selected[nodeId] || graph.filled[nodeId])
		issues.push("已选中或已回填此槽位");
	if (
		!remote &&
		step.fingerprint &&
		(action === "cancel" || (action === "resume" && step.status === "stopped"))
	) {
		graph = await command(action === "cancel" ? "stopNode" : "allowNode", {
			baseRevision,
			choice: step.fingerprint,
		});
		return { ...result(), cancelled: action === "cancel", localOnly: true };
	}
	if (step.status === "stopped")
		issues.push("本机节点已取消提交，请先 resume 恢复");
	if (remote && action !== "resume" && action !== "cancel")
		issues.push("该请求已有记录，禁止重复提交");
	if (!remote && result().candidates.length) issues.push("已有候选待验收");

	let context, host;
	try {
		host = await api.engine();
		context = await resolve(host, g, node, api, (...args) => {
			ensure(input.allowNetwork === true, "缺少联网许可");
			return runtime.fetch
				? runtime.fetch(...args)
				: providerFetch(g.provider, ...args);
		});
	} catch {
		const message =
			"无法解析供应商、模型、端口或锁定的组件，请检查 moirai_job_capabilities";
		if (action === "check")
			return { ...result(), supported: false, issues: [...issues, message] };
		throw Error(message);
	}
	const { service, registration, need, resources } = context;
	const endpoint = registration.endpoint;
	const price = {
		page: service.pricing?.url,
		live: typeof service.readPricing === "function",
		source:
			typeof service.readPricing === "function"
				? "provider-api"
				: "external-quote-required",
		expiresAt: step.quote?.expiresAt,
		valid: !!step.quote && step.quote.expiresAt > now(),
	};
	let credentials;
	const connect = async () => {
		if (!credentials) {
			try {
				credentials = await getCredential(
					host,
					service,
					runtime.resolveCredential,
					g.provider,
				);
			} catch {
				throw Error(
					"缺少可用的供应商系统凭据，请在供应商的登录界面完成连接，不要在对话中发送密钥",
				);
			}
		}
		return credentials;
	};
	if (action === "check") {
		let credential = "unchecked";
		if (args.inspectCredential) {
			try {
				await connect();
				credential = "available";
			} catch {
				credential = "missing";
				issues.push("缺少系统凭据");
			}
		}
		return {
			...result(),
			supported: true,
			credential,
			price,
			issues,
			canCancelRemote: Boolean(endpoint?.cancel),
			lifecycle: registration.kind,
			requiresApproval: true,
		};
	}
	if (action === "pricing") {
		if (!price.live) return { ...result(), price };
		ensure(args.allowNetwork, "实时查价需要联网许可");
		await connect();
		try {
			const docs = await service.readPricing({
				request: need,
				credentials: connect,
			});
			return {
				...result(),
				price: { ...price, materials: safeRate(docs, g.request.ports) },
			};
		} catch {
			throw Error("供应商未返回有效报价，请检查连接、登录状态和官方价格页");
		}
	}
	if (remote && terminal.has(remote.state))
		return { ...result(), reused: true };
	if (action === "cancel" && !endpoint?.cancel)
		return {
			...result(),
			cancelled: false,
			reason: remote
				? "供应商未提供远端取消接口。请在其控制台确认，未确认前不视为退款或已取消。"
				: "尚未提交，可通过 moirai_job cancel 停止整个本地计划",
		};
	if (action === "start") {
		ensure(!issues.length, issues.join("。"));
		ensure(
			approval &&
				approval.fingerprint === step.fingerprint &&
				approval.micros === step.quote.micros &&
				approval.currency === step.quote.currency,
			"提交前须经用户明确同意上传素材与本次报价，再提供匹配的请求摘要、金额和币种",
		);
	} else {
		ensure(
			remote?.jobRef === jobRef && (checkpoint.handle || checkpoint.stage),
			"没有可恢复的供应商回执。请核对供应商后台，禁止重复提交",
		);
		ensure(!issues.length, issues.join("。"));
	}

	const update = async (action, params) => {
		graph = await command(action, { baseRevision, ...params });
		baseRevision = graph.revision;
	};
	let handle = checkpoint.handle;
	const save = async (state, stage) => {
		const detail = JSON.stringify({ handle, stage });
		ensure(detail.length <= 500, "供应商回执长度超限");
		const external = { jobRef, state, detail };
		const previous = graph.last.steps.find((s) => s.id === nodeId)?.remote;
		if (previous?.state === state && previous.detail === detail) return;
		try {
			await update("report", { external });
		} catch (e) {
			// A pause or an edit to a different node can race the supplier's ACK.
			// Retry only the local receipt, never the supplier operation. Never
			// overwrite a newer checkpoint or bind a paid result to a new input.
			const latest = await command("preflight");
			const live = latest.last.steps.find((s) => s.id === nodeId);
			if (
				latest.revision === baseRevision ||
				live?.fingerprint !== step.fingerprint ||
				!isDeepStrictEqual(live.remote, previous)
			)
				throw e;
			baseRevision = latest.revision;
			await update("report", { external });
		}
	};
	const deliver = async (stage) => {
		try {
			ensure(
				!["paused", "cancelled"].includes(graph.status),
				"本地任务已暂停或取消",
			);
			graph = await deliverOutputs({
				libraryId,
				node,
				stage,
				step,
				uploadMedia: api.uploadMedia,
				commit: async (deliveries) =>
					command("collect", {
						baseRevision,
						choice: step.fingerprint,
						deliveries,
						external: {
							jobRef,
							state: "completed",
							detail: JSON.stringify({ handle }),
						},
					}),
			});
			return { ...result(), submitted: action === "start" };
		} catch {
			throw Error(
				"供应商已返回结果，候选回库失败。请核对版本、授权、媒体格式与实际时长，使用 resume 恢复，不要重复提交",
			);
		}
	};
	if (checkpoint.stage && action === "resume") return deliver(checkpoint.stage);
	ensure(args.allowNetwork, "调用供应商需要明确的联网许可");
	if (action === "start")
		await loadInputs(libraryId, node, graph, step, resources);
	await connect();
	if (action === "start")
		await update("reserve", {
			choice: step.fingerprint,
			external: { jobRef, state: "submitted", detail: "reserved" },
		});
	const invocation = {
		need,
		command: { kind: "fulfill-need", id: "command:" + node.id, need },
		operation: jobRef,
		resources,
		credentials,
		handle,
		checkpoint: async (c) => {
			handle = handleFor(c.handle, g.provider);
			await save("running");
		},
	};
	let outcome;
	try {
		if (action === "cancel") {
			const cancellation = await endpoint.cancel(invocation);
			const confirmed = cancellation.status === "confirmed";
			if (confirmed || cancellation.status === "accepted")
				await save(confirmed ? "cancelled" : "cancelRequested");
			return { ...result(), cancelled: confirmed };
		}
		if (action === "resume") outcome = await endpoint.poll(invocation);
		else if (registration.kind === "immediate")
			outcome = {
				status: "completed",
				result: await registration.handler(invocation),
			};
		else outcome = await endpoint.start(invocation);
		if (outcome.status === "ready") {
			handle = handleFor(outcome.handle, g.provider);
			await save("running");
			outcome = await endpoint.collect({
				...invocation,
				handle: outcome.handle,
			});
		}
		if (outcome.status === "pending") {
			handle = handleFor(outcome.handle, g.provider);
			await save("running");
			return {
				...result(),
				submitted: action === "start",
				wakeAt: outcome.wakeAt,
			};
		}
		if (outcome.status === "failed") {
			// A transport timeout is not proof that the provider rejected a charge.
			// A valid handle can be polled again. Never call start to recover.
			const definitive =
				handle &&
				/(?:JOB_FAILED|TASK_FAILED|REJECTED|CANCELLED|CANCELED|MODERATION)/u.test(
					outcome.failure?.code || "",
				);
			await save(definitive ? "failed" : "running");
			return {
				...result(),
				submitted: action === "start",
				reason: definitive
					? "供应商确认任务失败，请核对实扣账单"
					: handle
						? "供应商状态未确认，请稍后 resume 查询"
						: "提交状态未知，请在供应商后台核对，不要重提",
			};
		}
	} catch {
		throw Error(
			"调用中断，请先 check 查询原回执。状态不明时核对供应商后台，禁止再次提交",
		);
	}
	let stage;
	try {
		stage = await stageOutputs(node, outcome.result, resources);
		await save("running", stage);
	} catch {
		throw Error("供应商已响应，结果暂未能保存。请核对服务端记录，不要重复提交");
	}
	return deliver(stage);
}

export function registerProvider(server, api, runtime) {
	const description = "操作一个已保存的制作节点。check 离线核验授权、报价和模型，inspectCredential=true 只查该连接。pricing 查价。start 必须先得到明确的素材上传与费用授权，携带 check 的 fingerprint、确认金额 micros、币种 currency、acceptUpload=true 和 allowNetwork=true。resume 只恢复已提交任务，不另扣费提交。cancel 区分远端确认和不支持。reconcile 按账单行号核销实际费用。变更带 baseRevision。禁止传入密钥、服务地址或擅自批准费用。";
	productTools(server).set("moirai_provider",{name:"moirai_provider",description,readOnly:false});
	server.registerTool(
		"moirai_provider",
		{
			description,
			inputSchema: schema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				openWorldHint: true,
				idempotentHint: false,
			},
		},
		async (input) => {
			try {
				return respond(await executeProvider(input, api, runtime));
			} catch (e) {
				return {
					...respond({
						error: e instanceof z.ZodError ? "参数或服务回执无效" : userError(e),
					}),
					isError: true,
				};
			}
		},
	);
}
