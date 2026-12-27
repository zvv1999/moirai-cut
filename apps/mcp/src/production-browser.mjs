import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { once } from "node:events";
import { callBridge, findEditorTarget, evaluateInPage } from "./cdp.mjs";
import { localOrigin } from "./footage-tools.mjs";

// Dedicated transient browser profile. Never attach to a user's browsing session.
// A fresh Chromium profile may report the requested target URL while its
// document is still about:blank. Only retry startup, never a delivery call.
export async function exportInEditor(input) {
	const result = await exportOnce(input, true);
	if (result !== startupRetry) return result;
	return exportOnce(input, false);
}
const startupRetry = Symbol("retry before dispatch");
async function exportOnce(input, canRetry) {
	const exe = [
		process.env.MOIRAI_CHROME,
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/usr/bin/google-chrome",
		"/usr/bin/chromium",
		...[process.env.ProgramFiles, process.env.LOCALAPPDATA]
			.filter(Boolean)
			.map((p) => join(p, "Google", "Chrome", "Application", "chrome.exe")),
	].find((p) => p && isAbsolute(p) && existsSync(p));
	if (!exe)
		throw Error(
			"自动导出需要本机 Chrome，请通过 MOIRAI_CHROME 配置，或打开编辑器交付",
		);
	const url = localOrigin() + "/editor/" + input.projectId;
	const profile = await mkdtemp(join(tmpdir(), "moirai-export-"));
	const child = spawn(
		exe,
		[
			"--headless=new",
			"--window-size=1600,960",
			"--remote-debugging-port=0",
			"--remote-debugging-address=127.0.0.1",
			"--user-data-dir=" + profile,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-background-networking",
			"--disable-sync",
			"--disable-extensions",
			"--disable-background-timer-throttling",
			"--disable-renderer-backgrounding",
			"--disable-backgrounding-occluded-windows",
			"--disable-component-update",
			"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
			url,
		],
		{ stdio: "ignore", windowsHide: true },
	);
	const stopped = once(child, "exit").catch(() => {});
	try {
		const end = Date.now() + 90000;
		let target, port;
		let blankSince;
		while (Date.now() < end) {
			if (child.exitCode !== null || child.signalCode !== null)
				throw Error(
					"本机编辑器进程提前退出 " + (child.signalCode ?? child.exitCode),
				);
			await wait(300);
			port ??= await readFile(join(profile, "DevToolsActivePort"), "utf8")
				.then((s) => Number(s.split("\n")[0]))
				.catch(() => undefined);
			if (!port) continue;
			const t = await findEditorTarget({
				port,
				projectId: input.projectId,
			}).catch(() => null);
			if (!t || t.url !== url) continue;
			if (canRetry) {
				const blank = await evaluateInPage({
					webSocketDebuggerUrl: t.webSocketDebuggerUrl,
					expression: 'location.href === "about:blank"',
					timeoutMs: 2000,
				}).catch(() => false);
				if (blank === true) {
					blankSince ??= Date.now();
					if (Date.now() - blankSince > 12000) return startupRetry;
					continue;
				}
				blankSince = undefined;
			}
			const state = await callBridge({ method: "getState", target: t }).catch(
				() => null,
			);
			if (
				state?.value?.data?.projectId !== input.projectId ||
				state.value.data.loadedFileRevision == null
			)
				continue;
			if (state.value.data.loadedFileRevision !== input.projectRevision)
				throw Error("工程已有新版本，请重新读取工程");
			target = t;
			break;
		}
		if (!target) throw Error("编辑器未能加载指定工程");
		const { value } = await callBridge({
			target,
			method: "deliverProduction",
			args: [input],
			timeoutMs: 30 * 60 * 1000,
		});
		if (!value.ok) throw Error(value.error.message);
		return value.data;
	} finally {
		if (child.exitCode === null) child.kill("SIGTERM");
		await Promise.race([stopped, wait(4500, undefined, { ref: false })]);
		if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
		await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(
			() => {},
		);
	}
}
