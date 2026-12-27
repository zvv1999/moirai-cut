import { proxyFootage } from "@/server/footage-proxy";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, dirname, isAbsolute } from "node:path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Published = {
	video: string;
	html: string;
	sha256: string;
	revision: string;
	design: unknown;
	reused: boolean;
};
function localTool(
	node: string,
	origin: string,
	body: string,
): Promise<Published | { items: unknown[] }> {
	// Only the desktop launcher selects the interpreter. No command name or
	// argument from the request is passed to a shell.
	const tool = join(dirname(node), "../work/src/moirai-cli.mjs");
	return new Promise((accept, reject) => {
		const child = execFile(
			node,
			[tool, "moirai_component", "-"],
			{
				env: { ...process.env, OPENCUT_BASE_URL: origin },
				timeout: 300000,
				maxBuffer: 24 * 1024 * 1024,
				encoding: "utf8",
			},
			(err, stdout, stderr) => {
				if (err)
					return reject(
						Error(
							stderr.includes("正在渲染")
								? "另一组件正在渲染，请稍后重试"
								: "组件无法渲染，请检查参数、字体和本机工具",
						),
					);
				try {
					accept(JSON.parse(stdout));
				} catch {
					reject(Error("组件返回格式错误"));
				}
			},
		);
		child.stdin?.on("error", reject);
		child.stdin?.end(body);
	});
}
export async function POST(request: Request) {
	const host = request.headers.get("host");
	const node = process.env.MOIRAI_HYPIT_NODE;
	if (
		!host ||
		!/^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(host) ||
		request.headers.get("origin") !== "http://" + host ||
		request.headers.get("x-requested-with") !== "moirai-timeline" ||
		request.headers.get("content-type") !== "application/json"
	)
		return new Response(null, { status: 403 });
	if (!node || !isAbsolute(node) || !process.env.MOIRAI_HYPIT_CLI)
		return Response.json({ error: "请使用本机 Moirai 打开" }, { status: 503 });
	const size = Number(request.headers.get("content-length"));
	if (!Number.isSafeInteger(size) || size < 2 || size > 21000000)
		return new Response(null, { status: 413 });
	try {
		const body = await request.text();
		if (Buffer.byteLength(body) !== size) throw Error();
		const input = JSON.parse(body);
		if (
			!["history", "render", "reuse", "movie", "adopt"].includes(input.action)
		)
			throw Error();
		const movie = input.action === "movie";
		const selected = await proxyFootage(
			new Request(request.url, { headers: request.headers }),
			["state"],
		);
		if (!selected.ok) throw Error();
		const { libraryId } = await selected.json();
		if (!libraryId) throw Error();
		const out = await localTool(
			node,
			"http://" + host,
			movie
				? JSON.stringify({
						action: "reuse",
						revision: input.revision,
						libraryId,
					})
				: JSON.stringify({ ...input, libraryId }),
		);
		const headers = { "Cache-Control": "no-store" };
		if ("items" in out) return Response.json(out, { headers });
		const { video, design, revision, sha256, reused } = out;
		if (!movie)
			return Response.json({ design, revision, sha256, reused }, { headers });
		const bytes = await readFile(video);
		if (sha256 !== createHash("sha256").update(bytes).digest("hex"))
			throw Error();
		return new Response(new Uint8Array(bytes), {
			headers: {
				...headers,
				"Content-Type": "video/mp4",
				"X-Content-Type-Options": "nosniff",
			},
		});
	} catch (err) {
		return Response.json(
			{
				error:
					err instanceof Error && /^(组件|另一组件)/.test(err.message)
						? err.message
						: "无法读取组件版本，请重新检查参数",
			},
			{ status: 422 },
		);
	}
}
