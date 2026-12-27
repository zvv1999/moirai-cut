// The seven provider modules own their APIs. No job can override an endpoint,
// add custom headers, choose a credential slot or select a credential store.
import { request as httpsRequest } from "node:https";
import { resolve4 } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";

const apiHosts = {
	beatapi: "api.beatapi.io",
	hiapi: "api.hiapi.ai",
	hypihub: "hypit.ai",
	monid: "api.monid.ai",
	pollo: "pollo.ai",
	sume: "api.sume.com",
	tokendance: "tokendance.space",
};
const excluded = new BlockList();
for (const [ip, bits] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 3],
])
	excluded.addSubnet(ip, bits);

export async function providerFetch(provider, input, options = {}) {
	const url = new URL(input instanceof Request ? input.url : input);
	if (
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password ||
		!Object.hasOwn(apiHosts, provider)
	)
		throw Error("服务地址无效");
	if (url.hostname === apiHosts[provider])
		return fetch(input, { ...options, redirect: "error" });
	return publicAsset(input, options);
}
export async function publicAsset(input, options = {}) {
	const url = new URL(input);
	if (url.protocol !== "https:" || url.port || url.username || url.password)
		throw Error("素材地址必须是无凭据的 HTTPS 地址");
	// Asset URLs are provider data. Pin the connection to a public IP, retain
	// certificate and SNI checks, disallow redirects and withhold API headers.
	const method = options.method || "GET";
	const headers = new Headers(options.headers);
	if (
		input instanceof Request ||
		isIP(url.hostname) ||
		!url.hostname.includes(".") ||
		!["GET", "PUT"].includes(method) ||
		[...headers.keys()].some(
			(h) =>
				![
					"accept",
					"content-type",
					"content-length",
					"user-agent",
					"x-amz-checksum-sha256",
					"content-md5",
				].includes(h),
		)
	)
		throw Error("拒绝向外部素材地址转发凭据或非素材请求");
	const list = await resolve4(url.hostname);
	if (!list.length || list.some((ip) => excluded.check(ip)))
		throw Error("禁止访问内网资源");
	const signal = options.signal ?? AbortSignal.timeout(120000);
	return new Promise((resolve, reject) => {
		const req = httpsRequest(
			url,
			{
				method,
				headers: Object.fromEntries(headers),
				agent: false,
				signal,
				lookup: (_name, opts, done) =>
					opts.all
						? done(null, [{ address: list[0], family: 4 }])
						: done(null, list[0], 4),
			},
			(res) => {
				const status = res.statusCode ?? 500;
				if (
					(status >= 300 && status < 400) ||
					Number(res.headers["content-length"]) > 512 * 1024 * 1024
				) {
					res.destroy();
					reject(Error("素材地址无法安全获取"));
					return;
				}
				const safe = new Headers();
				for (const [key, v] of Object.entries(res.headers))
					if (v !== undefined) safe.set(key, String(v));
				if (status === 204 || status === 205) {
					res.resume();
					resolve(new Response(null, { status, headers: safe }));
					return;
				}
				let seen = 0;
				const body = Readable.toWeb(res).pipeThrough(
					new TransformStream({
						transform(chunk, ctl) {
							seen += chunk.byteLength;
							if (seen > 512 * 1024 * 1024) ctl.error(Error("素材过大"));
							else ctl.enqueue(chunk);
						},
					}),
				);
				resolve(new Response(body, { status, headers: safe }));
			},
		);
		req.on("error", reject);
		if (options.body instanceof Blob)
			Readable.fromWeb(options.body.stream()).pipe(req);
		else
			req.end(
				options.body instanceof ArrayBuffer
					? Buffer.from(options.body)
					: options.body,
			);
	});
}

export async function getCredential(host, service, resolve, provider) {
	const slots = service.credentials;
	if (
		slots.length !== 1 ||
		slots[0].slot !== "apiKey" ||
		slots[0].ref.store !== "local"
	)
		throw Error("未声明连接");
	const ref = slots[0].ref;
	let value;
	if (resolve) value = await resolve(ref);
	else if (process.env.MOIRAI_CREDENTIAL_MODE === "provider-env") {
		if (!Object.hasOwn(apiHosts, provider)) throw Error("未声明的连接");
		const key = "MOIRAI_PROVIDER_" + provider.toUpperCase() + "_KEY";
		const { EnvironmentCredentialStore } = await host.load(
			"@hypit/credential-store-env",
		);
		value = await new EnvironmentCredentialStore({
			[key]: process.env[key],
		}).resolve({ store: "env", key });
	} else {
		const { LocalCredentialStore } = await host.load(
			"@hypit/credential-store-local",
		);
		// A read-only operation on one provider's existing OS entry. Never fall
		// back to environment values, plain files or account enumeration.
		value = await new LocalCredentialStore({
			backend: "system",
			directory: "",
		}).resolve(ref);
	}
	if (!value?.secret) throw Error("缺少服务连接");
	return { apiKey: { secret: value.secret } };
}
