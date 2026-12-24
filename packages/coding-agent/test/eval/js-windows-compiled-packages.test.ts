import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

async function writePackage(
	root: string,
	name: string,
	manifest: Record<string, unknown>,
	files: Record<string, string>,
): Promise<void> {
	const packageDir = path.join(root, "node_modules", ...name.split("/"));
	for (const [relative, content] of Object.entries(files)) {
		const file = path.join(packageDir, relative);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, content);
	}
	await Bun.write(path.join(packageDir, "package.json"), JSON.stringify({ name, ...manifest }));
}

it("resolves nested package entries from package.json in the Windows compiled eval helper process", async () => {
	using projectDir = TempDir.createSync("omp-win-compiled-proj-");
	using scriptDir = TempDir.createSync("omp-win-compiled-script-");
	const root = await fs.realpath(projectDir.path());
	await Bun.write(path.join(root, "package.json"), JSON.stringify({ name: "host-project", type: "module" }));
	await writePackage(
		root,
		"plain-dep",
		{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
		{ "dist/index.js": "export const value = 41;\n" },
	);
	await writePackage(
		root,
		"outer",
		{ type: "module", exports: { ".": "./dist/index.js" }, main: "./dist/index.js" },
		{
			"dist/index.js": 'import { value } from "plain-dep";\nexport const outerValue = value + 1;\n',
		},
	);

	const processEntryUrl = pathToFileURL(path.resolve(import.meta.dir, "../../src/eval/js/process-entry.ts")).href;
	const script = [
		"process.env.PI_COMPILED = '1';",
		"const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');",
		"const realResolveSync = Bun.resolveSync.bind(Bun);",
		"Bun.resolveSync = (specifier, from) => {",
		"  if (specifier === 'plain-dep' || specifier === 'outer') {",
		"    throw new Error('Cannot find package ' + specifier + ' imported from ' + from);",
		"  }",
		"  return realResolveSync(specifier, from);",
		"};",
		"const root = " + JSON.stringify(root) + ";",
		"const listeners = new Set();",
		"const waiters = [];",
		"const transport = {",
		"  send(message) {",
		"    for (const w of [...waiters]) {",
		"      if (!w.predicate(message)) continue;",
		"      waiters.splice(waiters.indexOf(w), 1);",
		"      w.resolve(message);",
		"    }",
		"  },",
		"  onMessage(handler) { listeners.add(handler); return () => listeners.delete(handler); },",
		"};",
		"const send = message => { for (const l of [...listeners]) l(message); };",
		"const waitFor = predicate => {",
		"  const { promise, resolve } = Promise.withResolvers();",
		"  waiters.push({ predicate, resolve });",
		"  return promise;",
		"};",
		`const { startJsEvalProcess } = await import(${JSON.stringify(processEntryUrl)});`,
		"try {",
		"  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });",
		"  startJsEvalProcess(transport, () => () => {});",
		"} finally {",
		"  Object.defineProperty(process, 'platform', originalPlatform);",
		"}",
		"const snapshot = { cwd: root, sessionId: 'win-compiled-helper' };",
		"const ready = waitFor(m => m.type === 'ready' || m.type === 'init-failed');",
		"send({ type: 'init', snapshot });",
		"const initReply = await ready;",
		"if (initReply.type !== 'ready') {",
		"  console.log(JSON.stringify({ initError: initReply.error?.message ?? 'init failed' }));",
		"  process.exit(0);",
		"}",
		"const runCell = async (runId, code) => {",
		"  const resultPromise = waitFor(m => m.type === 'result' && m.runId === runId);",
		"  send({ type: 'run', runId, code, filename: root + '/cell-' + runId + '.mjs', snapshot });",
		"  const result = await resultPromise;",
		"  return result.ok ? { ok: true } : { ok: false, error: result.error?.message ?? 'unknown error' };",
		"};",
		`const r1 = await runCell('r1', 'import { value } from "plain-dep"; globalThis.__ompWinProbe = { direct: value };');`,
		`const r2 = await runCell('r2', 'import { outerValue } from "outer"; globalThis.__ompWinProbe.outer = outerValue;');`,
		"const probe = globalThis.__ompWinProbe ?? {};",
		"console.log(JSON.stringify({",
		"  r1: r1.ok ? { ok: true, value: probe.direct } : r1,",
		"  r2: r2.ok ? { ok: true, value: probe.outer } : r2,",
		"}));",
		"process.exit(0);",
	].join("\n");
	const scriptPath = path.join(scriptDir.path(), "probe.mjs");
	await Bun.write(scriptPath, script);

	const proc = Bun.spawn([process.execPath, scriptPath], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	const watchdog = setTimeout(() => proc.kill("SIGKILL"), 20_000);
	let exitCode: number;
	let stdout: string;
	let stderr: string;
	try {
		[exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
	} finally {
		clearTimeout(watchdog);
	}
	expect(exitCode, stderr).toBe(0);
	const parsed: unknown = stdout.trim() ? JSON.parse(stdout.trim()) : null;
	expect(parsed).toEqual({
		r1: { ok: true, value: 41 },
		r2: { ok: true, value: 42 },
	});
}, 30_000);

it("classifies Windows backslash and UNC paths as local file paths instead of bare packages", async () => {
	let mod: typeof import("@oh-my-pi/pi-utils/package-resolution") | undefined;
	try {
		mod = await import("@oh-my-pi/pi-utils/package-resolution");
	} catch {
		mod = undefined;
	}
	expect(mod).toBeDefined();
	if (!mod) return;

	for (const request of [
		".\\helper.js",
		"..\\shared\\helper.js",
		".\\",
		"..\\",
		"\\\\server\\share\\pkg\\index.js",
		"\\rooted\\helper.js",
		"C:\\proj\\node_modules\\plain-dep\\dist\\index.js",
		"C:/proj/node_modules/plain-dep/dist/index.js",
		"~/helper.js",
		"~\\helper.js",
	]) {
		expect({ request, local: mod.isLocalPathSpecifier(request), bare: mod.isBareSpecifier(request) }).toEqual({
			request,
			local: true,
			bare: false,
		});
	}

	for (const request of ["plain-dep", "plain-dep/sub/path.js", "@scope/plain-dep", "@scope/plain-dep/sub"]) {
		expect({ request, local: mod.isLocalPathSpecifier(request), bare: mod.isBareSpecifier(request) }).toEqual({
			request,
			local: false,
			bare: true,
		});
	}
});
