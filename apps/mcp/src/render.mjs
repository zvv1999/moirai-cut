import { exportInEditor } from "./production-browser.mjs";
try {
	const result = await exportInEditor(JSON.parse(process.argv[2]));
	process.stdout.write(JSON.stringify(result));
} catch (e) {
	process.stderr.write(String(e.message).slice(0, 600));
	process.exitCode = 1;
}
