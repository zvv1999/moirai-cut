// Planning and media imports stay local. Only the dedicated provider tool can
// run a pinned, authorized supplier operation.
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { recipeKey, recipes, jobView, capabilitiesView } from "./production-contract.mjs";
import { registerProgress } from "./production-progress.mjs";
import { registerProvider } from "./production-provider.mjs";
import { id, request, respond, tool } from "./footage-tools.mjs";

const root = process.env.MOIRAI_HYPIT_CLI
	? resolve(dirname(process.env.MOIRAI_HYPIT_CLI), "../../../..")
	: resolve(import.meta.dirname, "..", "..", "engine");
const fileUrl = (s) => pathToFileURL(s).href;
const sha = (data) => createHash("sha256").update(data).digest("hex");
const readJson = async (p) => JSON.parse(await readFile(p, "utf8"));
const modelModules = [
	"bach",
	"seedance",
	"gpt-image",
	"seedream",
	"nano-banana",
	"wan",
	"happywan",
	"grok-imagine",
	"minimax-h3",
	"pixverse",
	"volcengine-matting",
	"noiz-audio",
	"fishaudio-speech",
	"elevenlabs-speech",
	"mimo-speech",
];
const providers = [
	"beatapi",
	"hiapi",
	"hypihub",
	"monid",
	"pollo",
	"sume",
	"tokendance",
];
const isMusic = (name) => /(?:music|yue2)/iu.test(name);
const ensure = (ok, message) => {
	if (!ok) throw Error(message);
};

let loading;
async function bootstrap() {
	const directory = await realpath(root);
	const core = join(directory, "node_modules/@hypit/hypit");
	if (!process.versions.bun) {
		const anchored = createRequire(join(core, "bin/hypit.mjs"));
		const { register } = await import(fileUrl(anchored.resolve("tsx/esm/api")));
		register();
	}
	const { installDistributionPackageResolution } = await import(
		fileUrl(join(core, "packages/loader/src/node/distribution-resolution.ts"))
	);
	installDistributionPackageResolution([core]);
	return directory;
}
export async function engine() {
	const dir = await (loading ??= bootstrap()).catch((e) => {
		loading = undefined;
		throw Error(
			"缺少可执行的内置组件，请使用完整 Moirai 本机包。" +
				e.message.slice(0, 180),
		);
	});
	const manifest = await readJson(join(dir, "manifest.json"));
	const entries = new Map(manifest.entries.map((m) => [m.name, m]));
	const memo = new Map();
	const within = async (path, folder = dir) => {
		const absolute = await realpath(path);
		ensure(absolute.startsWith(folder + sep), "组件路径不在安装目录");
		return absolute;
	};
	async function component(name) {
		if (memo.has(name)) return memo.get(name);
		const row = entries.get(name);
		ensure(row, "缺少组件 " + name);
		const folder = await within(resolve(dir, row.folder));
		const bytes = await readFile(
			await within(join(folder, "package.json"), folder),
		);
		ensure(sha(bytes) === row.manifest, "组件声明摘要不符 " + name);
		const pkg = JSON.parse(bytes);
		ensure(
			pkg.name === name && pkg.version === row.version,
			"组件版本不一致 " + name,
		);
		const dependencies = Object.keys(pkg.dependencies ?? {}).filter(
			(k) => k.startsWith("@hypit/") && k !== "@hypit/hypit",
		);
		const entry =
			typeof pkg.exports === "string"
				? pkg.exports
				: (pkg.exports?.["."] ??
					pkg.exports?.["./cli"] ??
					pkg.hypit?.activation);
		const executor = typeof entry === "string" ? entry : (entry?.import ?? "");
		const file = executor
			? await within(resolve(folder, executor), folder)
			: null;
		const item = {
			folder,
			file,
			lock: {
				name,
				version: row.version,
				manifest: row.manifest,
				executor,
				executorSha256: file ? sha(await readFile(file)) : "",
				dependencies,
				fields: [],
			},
		};
		memo.set(name, item);
		return item;
	}
	async function load(name) {
		const { file } = await component(name);
		ensure(file, "组件缺少执行入口 " + name);
		return import(fileUrl(file));
	}
	async function lock(names, fields = {}) {
		const used = new Map();
		async function collect(name) {
			if (used.has(name)) return;
			const { lock } = await component(name);
			used.set(name, { ...lock, fields: fields[name] ?? [] });
			for (const dep of lock.dependencies) await collect(dep);
		}
		for (const name of names) await collect(name);
		return Array.from(used.values()).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
	}
	async function inspect(name) {
		const m = await load("@hypit/" + name);
		return Object.values(m)
			.filter((o) => o?.endpoints && o?.manifest?.name === "@hypit/" + name)
			.flatMap((def) =>
				Object.entries(def.endpoints)
					.filter(([k, e]) => e?.ports && !isMusic(k + e.ports.model))
					.map(([operation, endpoint]) => ({
						module: name,
						operation,
						endpoint,
						manifest: def.manifest,
					})),
			);
	}
	async function openProvider(provider, fetch) {
		ensure(providers.includes(provider), "未声明的供应商");
		const m = await load("@hypit/provider-" + provider);
		const create = Object.entries(m).find(
			([k, v]) => /^create.+Provider$/u.test(k) && typeof v === "function",
		)?.[1];
		ensure(create, "找不到供应商能力声明 " + provider);
		return create({ fetch });
	}
	async function service(provider) {
		const endpoint = await openProvider(provider, async () => {
			throw Error("预检禁止发出请求");
		});
		return {
			provider,
			credential: "unverified",
			canSubmit: false,
			pricing: endpoint.pricing?.kind ?? "unknown",
			offers: endpoint.offers
				.map(({ capability }) => ({
					module: capability.module.name,
					model: capability.name,
				}))
				.filter((x) => !isMusic(x.model)),
		};
	}
	async function kit(key, bindings) {
        const id = recipes[recipeKey(key)][0];
		const library = await readJson(join(dir, "library.json"));
		ensure(library.commit === manifest.commit, "提示词资料与组件版本不同");
		const item = library.resources.find((x) => x.id === id && x.kind === "kit");
		ensure(item && sha(item.body) === item.sha256, "缺少套件或校验失败 " + id);
		const { parseRecipe } = await load("@hypit/recipe");
		const text = await load("@hypit/text");
		const entries = parseRecipe(
			id,
			item.body.slice(item.body.indexOf("<sheet")),
		).recipes.map((r) => r.value);
		const template = text.textTemplateFromRecipes(
			entries,
			id
				.split("/")
				.at(-1)
				.replace(/\.svs$/u, ""),
		);
		const fields = Array.from(text.textTemplateBindingNames(template));
		if (bindings === undefined) return { id, sha256: item.sha256, fields };
		for (const k of Object.keys(bindings))
			ensure(fields.includes(k), "套件不支持参数 " + k);
		const prompt = text.renderText(
			template,
			text.sealTextBindings(bindings),
		).value;
		return { id, sha256: item.sha256, fields, prompt };
	}
	return {
		manifest,
		load,
		component,
		lock,
		inspect,
		service,
		openProvider,
		kit,
	};
}

const text = z.string().trim().min(1);
const natural = z.number().int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const pin = z.strictObject({ id, revision: natural.min(1) });
const money = {
	costMicros: natural.optional(),
	currency: z
		.string()
		.regex(/^[A-Z]{3}$/u)
		.optional(),
};
const candidate = {
	producer: id,
	version: text,
	jobRef: id,
	variant: id,
	rightsRef: id,
	origin: z.enum(["local", "generated", "render"]),
	...money,
};
const scalars = z.union([z.string(), z.number(), z.boolean()]);
const mediaPort = z.strictObject({
	role: z.enum(["audio", "video", "image"]),
	artifact: z.strictObject({
		kind: z.literal("blob"),
		resource: z.string().regex(/^res_[a-f0-9]{64}$/u),
		size: natural,
		mediaType: text,
	}),
	fields: z.record(id, scalars).optional(),
});
const options = {
	provider: z.enum(providers).optional(),
	grant: pin.optional(),
	quote: z
		.strictObject({
			micros: natural,
			currency: z.string().regex(/^[A-Z]{3}$/u),
			expiresAt: natural.min(1),
			evidence: id.optional(),
		})
		.optional(),
	invariants: z.array(text).max(50).optional(),
};
const generator = z.strictObject({
	...options,
	module: z.enum(modelModules),
	model: text,
	ports: z.record(id, z.array(z.union([scalars, mediaPort])).max(100)),
	kit: text.optional(),
	bindings: z.record(id, z.union([z.string(), z.array(z.string())])).optional(),
	skuReferences: z.boolean().optional(),
});
const planSchema = z.strictObject({
	projectId: id,
	productionId: id.optional(),
	scope: id,
	productId: id.optional(),
	productRevision: natural.optional(),
	targets: z.array(id).max(256).optional(),
	nodes: z
		.array(
			z.strictObject({
				id,
				kind: z.enum([
					"audio",
					"video",
					"image",
					"alpha",
					"words",
					"font",
					"asset",
					"label",
					"captions",
					"manifest",
				]),
				depends: z.array(id).max(128).optional(),
				text: text.optional(),
				durationTicks: natural.optional(),
				startTicks: natural.optional(),
				slot: id.optional(),
				asset: pin.optional(),
				sha256: digest.optional(),
				generator: generator.optional(),
				modules: z.array(id).max(90).optional(),
			}),
		)
		.min(1)
		.max(256),
});
async function compileNode(node, host, images) {
	const { generator: g, modules = [], ...out } = node;
	const names = modules.map((m) => "@hypit/" + m);
	const fields = {};
	if (g) {
		const matches = await host.inspect(g.module);
		const item = matches.find((x) => x.endpoint.ports.model === g.model);
		ensure(item, "模型没有对应的可用端口声明 " + g.model);
		const { endpoint, operation, manifest } = item;
		ensure(
			endpoint.ports.result === (node.kind === "alpha" ? "image" : node.kind),
			"模型输出类型和任务不一致",
		);
		const module = "@hypit/" + g.module;
		names.push(module, ...manifest.dependencies.map((d) => d.module.name));
		fields[module] = endpoint.ports.ports.map((p) => p.name);
		if (g.provider) {
			const service = await host.service(g.provider);
			ensure(
				service.offers.some(
					(o) => o.module === module && o.model === endpoint.capability.name,
				),
				"指定服务未声明这个模型",
			);
			names.push("@hypit/provider-" + g.provider);
		}
		const ports = { ...g.ports };
		if (g.skuReferences) {
			const refs = endpoint.ports.ports.find(
				(p) =>
					["referenceImage", "images", "image"].includes(p.name) &&
					p.value.kind === "media",
			);
			ensure(refs && images.length, "模型不接收商品参考图或 SKU 未登记参考图");
			const bound = [...(ports[refs.name] ?? [])];
			ensure(
				bound.length + images.length <= refs.maxItems,
				"参考图数量超出模型限制",
			);
			for (const artifact of images)
				bound.push({
					role: "image",
					artifact,
					...(refs.value.itemFields?.some((f) => f.name === "personReference")
						? { fields: { personReference: false } }
						: {}),
				});
			ports[refs.name] = bound;
		}
		const config = {
			module,
			model: g.model,
			provider: g.provider ?? "unassigned",
			operation,
			invariants: g.invariants,
			grant: g.grant,
			quote: g.quote,
		};
		if (g.kit) {
            const kit = recipes[recipeKey(g.kit)][0];
            const template = await host.kit(kit, g.bindings ?? {});
			names.push(
				"@hypit/" + kit.split("/")[0],
				"@hypit/text",
				"@hypit/recipe",
			);
			fields["@hypit/" + kit.split("/")[0]] = template.fields;
			config.kit = kit;
			config.kitSha256 = template.sha256;
			ports.prompt = [template.prompt];
		}
		if (g.invariants?.length) {
			ensure(ports.prompt?.length === 1, "不可改项需要提示词端口");
			ports.prompt = [
				ports.prompt[0] + "\n保持不变：" + g.invariants.join("、"),
			];
		}
		// Exact-model admission enforces declared scalar limits, media role, item
		// cardinality and cross-port rules before the request can enter the graph.
		config.request = endpoint.sealRequest(ports);
		out.generator = config;
	}
	if (names.length) out.components = await host.lock(names, fields);
	return out;
}
async function compilePlan(plan, libraryId) {
	const needsEngine = plan.nodes.some((n) => n.generator || n.modules?.length);
	const host = needsEngine ? await engine() : null;
	const images = [];
	if (plan.nodes.some((n) => n.generator?.skuReferences)) {
		const sku = (await request(libraryId, "state")).products.find(
			(p) => p.id === plan.productId,
		);
		ensure(
			sku && sku.revision === plan.productRevision,
			"请核对 SKU 与商品图版本",
		);
		for (const ref of sku.images) {
			const image = await request(
				libraryId,
				"products/" + id.parse(sku.id) + "/images/" + id.parse(ref.id),
				undefined,
				{ image: true },
			);
			const bytes = Buffer.from(image.data, "base64");
			images.push({
				kind: "blob",
				resource: "res_" + sha(bytes),
				size: bytes.length,
				mediaType: image.mimeType,
			});
		}
	}
	return {
		...plan,
		nodes: await Promise.all(
			plan.nodes.map((n) => compileNode(n, host, images)),
		),
	};
}
async function compatibility(plan) {
	const locked = plan.nodes.filter((n) => n.components?.length);
	const incompatible = {};
	if (!locked.length) return incompatible;
	let host;
	for (const n of locked) {
		try {
			host ??= await engine();
			for (const m of n.components) {
				const { lock } = await host.component(m.name);
				ensure(
					m.version === lock.version &&
						m.manifest === lock.manifest &&
						m.executor === lock.executor &&
						m.executorSha256 === lock.executorSha256,
					"版本不兼容 " +
						m.name +
						"，需要 " +
						m.version +
						"，当前 " +
						lock.version,
				);
			}
			if (n.generator?.kit) {
				const kit = await host.kit(n.generator.kit);
				ensure(kit.sha256 === n.generator.kitSha256, "提示词套件内容已更改");
			}
		} catch (e) {
			incompatible[n.id] = e.message.slice(0, 480);
		}
	}
	return incompatible;
}

async function capabilities({
	module,
	model,
	provider,
	kit,
	bindings,
	modules,
	details = false,
}) {
	const host = await engine();
	const models = [],
		services = [],
		unavailable = [];
	for (const name of module ? [module] : modelModules) {
		try {
			const items = await host.inspect(name);
			ensure(items.length, "未发现 exact-model 声明");
			for (const { operation, endpoint: e } of items) {
				if (model && e.ports.model !== model) continue;
				models.push({
					module: name,
					model: e.ports.model,
					result: e.ports.result,
					operation,
					capability: e.capability.name,
					required: e.ports.ports
						.filter((p) => p.minItems > 0)
						.map((p) => p.name),
					...(details || model ? { constraints: e.ports } : {}),
				});
			}
		} catch (e) {
			unavailable.push({ module: name, reason: e.message.slice(0, 180) });
		}
	}
	for (const name of provider ? [provider] : providers) {
		try {
			const s = await host.service(name);
			s.offers = s.offers.filter((x) =>
				models.some(
					(m) => "@hypit/" + m.module === x.module && m.capability === x.model,
				),
			);
			services.push(s);
		} catch (e) {
			unavailable.push({ provider: name, reason: e.message.slice(0, 180) });
		}
	}
	const rendered = kit ? await host.kit(kit, bindings) : undefined;
    const template = rendered ? {...rendered,id:recipeKey(kit)} : undefined;
	return {
		version: host.manifest.version,
		commit: host.manifest.commit,
		models,
		services,
		unavailable,
		template,
		components: modules?.length
			? await host.lock(modules.map((n) => "@hypit/" + n))
			: undefined,
		canSubmit: false,
		notice: "仅检查本机模块、套件与服务声明，未验证账号、额度或在线报价。",
	};
}

async function command({ libraryId, ...input }) {
	if (input.action === "list") return request(libraryId, "jobs");
	const key = id.parse(input.id);
	if (input.action === "read") return request(libraryId, "jobs/" + key);
	if (input.plan) input.plan = await compilePlan(input.plan, libraryId);
	const plan = input.plan ?? (await request(libraryId, "jobs/" + key)).plan;
	const incompatible = await compatibility(plan);
	return request(libraryId, "jobs", { ...input, incompatible });
}

async function gapPlan({
	libraryId,
	id: graphId,
	taskId,
	save = false,
	baseRevision = 0,
	slots,
	scope,
	aspectRatio = "9:16",
	...args
}) {
	const { run } = await request(libraryId, "productions/" + taskId);
	ensure(run.status === "gaps" && run.gaps?.length, "当前任务没有待补镜头");
	const productId = run.input.productId;
	const sku = productId
		? (await request(libraryId, "state")).products.find(
				(p) => p.id === productId,
			)
		: null;
	if (productId) ensure(sku, "原 SKU 已不存在");
	const nodes = [],
		manual = [];
	for (const gap of run.gaps) {
		if (slots?.length && !slots.includes(gap.key)) continue;
		const seconds = Math.ceil(gap.durationTicks / 120000);
		const proof =
			gap.claim || ["证明", "实拍证明", "proof"].includes(gap.purpose);
		if (proof || !gap.durationTicks || seconds > 30) {
			manual.push({
				slot: gap.key,
				reason: proof
					? "此镜为证明镜，必须补拍或补充实拍素材"
					: "超过一次生成时长，请先拆分槽位",
			});
			continue;
		}
		const story = [sku?.alias, sku?.appearance, gap.purpose, gap.query]
			.filter(Boolean)
			.join("，");
		ensure(story, "缺镜没有描述，无法形成生成任务");
		nodes.push({
			id: gap.key,
			kind: "video",
			slot: gap.key,
			durationTicks: gap.durationTicks,
			generator: {
				...args,
				skuReferences: Boolean(sku?.images?.length),
				module: "seedance",
				model: seconds > 15 ? "seedance-2.5" : "seedance-2",
				ports: {
					resolution: ["720p"],
					aspectRatio: [aspectRatio],
					duration: [Math.max(seconds, 4)],
					generateAudio: [false],
					webSearch: [false],
				},
				kit: "seedance-kits/broll-v1.svs",
				bindings: { story },
			},
		});
	}
	if (slots?.length)
		ensure(
			slots.every((k) => run.gaps.some((g) => g.key === k)),
			"请求的槽位已选、锁定或不存在",
		);
	if (!nodes.length) return { manual, submitted: false };
	const plan = planSchema.parse({
		projectId: run.projectId,
		productionId: taskId,
		scope: run.input.scope || scope,
		productId: productId || undefined,
		productRevision: sku?.revision,
		nodes,
	});
	return {
		manual,
		graph: await command({
			libraryId,
			id: graphId,
			action: save ? "save" : "preflight",
			baseRevision,
			plan,
		}),
	};
}

async function uploadMedia({ libraryId, path, kind, bind, sourceId }) {
	if (kind === "video") {
		id.parse(sourceId);
		ensure(bind && !path, "视频候选使用已导入的 sourceId 和 bind");
		const source = (await request(libraryId, "state")).sources.find(
			(s) => s.id === sourceId,
		);
		ensure(source, "视频未导入或已移除");
		const graph = await command({
			libraryId,
			action: "attach",
			id: bind.id,
			node: bind.node,
			baseRevision: bind.baseRevision,
			receipt: { ...bind.receipt, sourceId, sha256: source.sha256 },
		});
		const media = graph.candidates[bind.node].find(
			(row) => row.id === graph.last.outcome.candidateId,
		).media;
		const artifact = {
			kind: "blob",
			resource: "res_" + media.sha256,
			size: media.size,
			mediaType: media.mediaType,
		};
		return { media, artifact, graph };
	}
	ensure(path && !sourceId, "请选择本地素材路径");

	ensure(isAbsolute(path), "请指定已授权的本机绝对路径");
	const stat = await lstat(path);
	const wav = kind === "audio";
	const allowed = wav
		? [".wav"]
		: kind === "words"
			? [".json"]
			: [".png", ".jpg", ".jpeg", ".webp"];
	ensure(
		allowed.includes(extname(path).toLowerCase()) &&
			stat.isFile() &&
			!stat.isSymbolicLink() &&
			stat.size > 0 &&
			stat.size <= (wav ? 64 : 16) * 1024 * 1024,
		"素材类型、大小或文件位置不符",
	);
	const bytes = await readFile(path);
	const sha256 = sha(bytes);
	const target = (wav ? "layer-media/" : "job-media/") + sha256;
	const meta = await request(libraryId, target, bytes, { stream: true });
	const media = wav
		? {
				...meta,
				kind,
				mediaType: "audio/wav",
				size: bytes.length,
				preview: target,
			}
		: meta;
	ensure(
		kind === media.kind || (kind === "alpha" && media.alpha),
		"实际素材类型不符",
	);
	const artifact = {
		kind: "blob",
		resource: "res_" + sha256,
		size: media.size,
		mediaType: media.mediaType,
	};
	let result;
	if (kind !== "words" && bind?.receipt.origin === "generated") {
		const generation = await (await engine()).load("@hypit/generation");
		result = wav
			? generation.sealGeneratedAudioSet({ audios: [artifact] })
			: generation.sealGeneratedImageSet({ images: [artifact] });
	}
	const graph = bind
		? await command({
				libraryId,
				action: "attach",
				id: bind.id,
				node: bind.node,
				baseRevision: bind.baseRevision,
				receipt: { ...bind.receipt, sha256 },
			})
		: undefined;
	return { media, artifact, result, graph };
}

export function registerProductionJobs(server, runtime) {
	registerProgress(
		server,
		{ engine, command, uploadMedia, modelModules, providers },
		runtime,
	);
	registerProvider(
		server,
		{ engine, command, uploadMedia, modelModules, providers },
		runtime,
	);
	tool(
		server,
		"moirai_job_capabilities",
		"读取本机实际安装的图像、视频、语音、音效模块和供应商模型声明。model 或 details 可查端口限制。kit 和 bindings 使用 Moirai 补镜模板生成提示词。不连接账号或提交生成。",
		{
			module: z.enum(modelModules).optional(),
			model: text.optional(),
			provider: z.enum(providers).optional(),
			kit: text.optional(),
			bindings: z
				.record(id, z.union([z.string(), z.array(z.string())]))
				.optional(),
			modules: z.array(id).max(90).optional(),
			details: z.boolean().optional(),
		},
		async (args) => respond(capabilitiesView(await capabilities(args))),
		true,
	);
	tool(
		server,
		"moirai_job_gaps",
		"仅把原制作任务中未锁定、非实拍证明的缺镜转为补镜预检，保留 SKU、时长、槽位和提示词版本。save=true 保存任务，不发起付费请求。已发布的候选可经 moirai_job 的 select、refill 回到同一工程。",
		{
			libraryId: id,
			id,
			taskId: id,
			slots: z.array(id).optional(),
			scope: id.optional(),
			aspectRatio: text.optional(),
			save: z.boolean().optional(),
			baseRevision: natural.optional(),
			...options,
		},
		async (args) => respond(await gapPlan(args)),
	);
	tool(
		server,
		"moirai_job_media",
		"只导入已授权的本地图片、带透明通道的图片、PCM WAV 或逐词证据 JSON。字词需 audioSha256 与 words[{text,startTicks,endTicks}]。bind 可回填指定任务候选，需另行 select 验收。视频用已导入的 sourceId 与 bind 关联，候选不会自动发布。",
		{
			libraryId: id,
			path: text.optional(),
			sourceId: id.optional(),
			kind: z.enum(["audio", "image", "alpha", "words", "video"]),
			bind: z
				.strictObject({
					id,
					node: id,
					baseRevision: natural,
					receipt: z.strictObject(candidate),
				})
				.optional(),
		},
		async (args) => respond(await uploadMedia(args)),
	);
	tool(
		server,
		"moirai_job",
		"制作任务。先 preflight 预检再 save 保存。列表用 list，详情 read。变更须带 baseRevision。run 按容量执行本机步骤并按输入摘要复用，直至 completed 或 blocked。attach 登记候选，select 用 choice 验收指定回执。refill 携带发布号和原任务版本补回原槽。report 只登记已授权的外部回执，不发起或取消服务商请求。时间单位每秒 120000 ticks。",
		{
			libraryId: id,
			id: id.optional(),
			baseRevision: natural.optional(),
			action: z.enum([
				"list",
				"read",
				"preflight",
				"save",
				"run",
				"pause",
				"resume",
				"cancel",
				"attach",
				"select",
				"report",
				"refill",
			]),
			plan: planSchema.optional(),
			node: id.optional(),
			choice: digest.optional(),
			capacity: natural.min(1).max(64).optional(),
			productionRevision: natural.min(1).optional(),
			releaseId: id.optional(),
			receipt: z
				.strictObject({ ...candidate, sha256: digest, sourceId: id.optional() })
				.optional(),
			external: z
				.strictObject({
					jobRef: id,
					state: z.enum([
						"submitted",
						"running",
						"completed",
						"failed",
						"cancelRequested",
						"cancelled",
					]),
					detail: text.optional(),
					...money,
				})
				.optional(),
		},
		async (args) => respond(jobView(await command(args))),
	);
}
