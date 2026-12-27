import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as utilsEnv from "@oh-my-pi/pi-utils/env";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { LocalModuleLoader } from "../../src/eval/js/shared/local-module-loader";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) await dir.remove();
});

async function project(): Promise<string> {
	const dir = await TempDir.create("omp-local-module-loader-");
	tempDirs.push(dir);
	return dir.path();
}

/** Source of a helper that runs real eval cells through the compiled process entry. */
function processSessionSource(processEntryModule: string, root: string, managed: string): string {
	return [
		`import { startJsEvalProcess } from ${JSON.stringify(processEntryModule)};`,
		"type Handler = (message: any) => void;",
		"const handlers: Handler[] = [];",
		"const sent: any[] = [];",
		"const waiters: (() => void)[] = [];",
		"const transport = {",
		"	send(message: any) {",
		"		sent.push(message);",
		"		for (const wake of waiters.splice(0)) wake();",
		"	},",
		"	onMessage(handler: Handler) {",
		"		handlers.push(handler);",
		"		return () => {};",
		"	},",
		"};",
		"const intercept = (handler: (reason: unknown) => boolean) => {",
		"	const listener = (reason: unknown) => handler(reason);",
		'	process.on("unhandledRejection", listener);',
		'	return () => process.off("unhandledRejection", listener);',
		"};",
		"export async function runProcessSession(): Promise<unknown> {",
		"	startJsEvalProcess(transport, intercept);",
		`	const snapshot = { cwd: ${JSON.stringify(root)}, sessionId: "probe-session", packageRoot: ${JSON.stringify(managed)} };`,
		'	handlers[0]({ type: "init", snapshot });',
		"	const nextResult = async (runId: string) => {",
		"		for (;;) {",
		'			const found = sent.find(message => message.type === "result" && message.runId === runId);',
		"			if (found) return found;",
		"			await new Promise<void>(resolve => waiters.push(resolve));",
		"		}",
		"	};",
		"	const runCell = async (runId: string, code: string) => {",
		"		handlers[0]({ type: 'run', runId, code, filename: `${snapshot.cwd}/${runId}.ts`, snapshot });",
		"		const result = await nextResult(runId);",
		'		const text = sent.filter(message => message.type === "text" && message.runId === runId).map(message => message.chunk).join("");',
		"		return result.ok ? { ok: true, text: text.trim() } : { ok: false, error: result.error.message };",
		"	};",
		"	return [",
		`		await runCell("cell-plain", 'import { value } from "plain-dep"; console.log(value);'),`,
		`		await runCell("cell-managed", 'import { value } from "managed-dep"; console.log(value);'),`,
		`		await runCell("cell-local-helper", 'const m = await import("./entry-helper.cjs"); console.log((m.default ?? m).loaded);'),`,
		`		await runCell("cell-cjs-default", 'import getTargets from "babel-style-cjs"; console.log(typeof getTargets === "function" ? getTargets() : "not-a-function");'),`,
		"	];",
		"}",
		"",
	].join("\n");
}

async function installPackage(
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

describe("LocalModuleLoader bare package resolution", () => {
	it("prefers the manifest entry over a root index.js the compiled resolver finds", async () => {
		const root = await project();
		await installPackage(
			root,
			"plain-dep",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{
				"index.js": "export const value = 'root';\n",
				"dist/index.js": "export const value = 1;\n",
			},
		);
		spyOn(utilsEnv, "isCompiledBinary").mockReturnValue(true);
		spyOn(Bun, "resolveSync").mockReturnValue(path.join(root, "node_modules/plain-dep/index.js"));
		const loader = new LocalModuleLoader("compiled-entry");

		await expect(loader.resolveForRun(root, "plain-dep")).resolves.toEqual({
			mode: "external",
			target: pathToFileURL(path.join(root, "node_modules/plain-dep/dist/index.js")).href,
		});
	});

	it("resolves packages from their manifest when Bun misses, in the project and in the managed folder", async () => {
		const root = await project();
		const managed = await project();
		await installPackage(
			root,
			"plain-dep",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": "export const value = 1;\n" },
		);
		await installPackage(
			managed,
			"managed-dep",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": "export const value = 7;\n" },
		);
		spyOn(utilsEnv, "isCompiledBinary").mockReturnValue(true);
		spyOn(Bun, "resolveSync").mockImplementation(() => {
			throw new Error("Cannot find package");
		});
		const loader = new LocalModuleLoader("manifest-first-entry");
		loader.setPackageRoot(managed);

		await expect(loader.resolveForRun(root, "plain-dep")).resolves.toEqual({
			mode: "external",
			target: pathToFileURL(path.join(root, "node_modules/plain-dep/dist/index.js")).href,
		});
		await expect(loader.resolveForRun(root, "managed-dep")).resolves.toEqual({
			mode: "external",
			target: pathToFileURL(path.join(managed, "node_modules/managed-dep/dist/index.js")).href,
		});
	});

	it("omits reset advice in compiled runs when both lookups miss", async () => {
		const root = await project();
		await installPackage(root, "missing-dep", { type: "module" }, {});
		spyOn(utilsEnv, "isCompiledBinary").mockReturnValue(true);
		spyOn(Bun, "resolveSync").mockImplementation(() => {
			throw new Error("Cannot find package 'missing-dep'");
		});
		const loader = new LocalModuleLoader("compiled-miss-entry");

		const error = await loader.resolveForRun(root, "missing-dep").then(
			() => {
				throw new Error("expected compiled resolution to fail");
			},
			(err: unknown) => err as Error,
		);
		expect(error.message).toContain("Cannot find package 'missing-dep'");
		expect(error.message).not.toContain("reset: true");
	});

	it("loads installed packages and their dependencies in place inside a compiled binary", async () => {
		const root = await fs.realpath(await project());
		const buildDir = await project();
		await Bun.write(path.join(root, "package.json"), JSON.stringify({ name: "host-project", type: "module" }));
		await installPackage(
			root,
			"plain-dep",
			{
				type: "module",
				exports: { ".": { import: "./dist/index.js", require: "./dist/index.cjs" } },
				main: "./dist/index.cjs",
			},
			{
				"dist/index.js": "export const value = 1;\n",
				"dist/index.cjs": "module.exports = { value: 1 };\n",
			},
		);
		await installPackage(
			root,
			"outer",
			{ type: "module", exports: { ".": "./dist/index.js" }, main: "./dist/index.js" },
			{
				"index.js": 'throw new Error("outer root index.js must not load");\n',
				"dist/index.js": [
					'import fs from "node:fs";',
					'import { createRequire } from "node:module";',
					'import { fileURLToPath } from "node:url";',
					'import cjsImported from "outer-cjs";',
					'export { value } from "plain-dep";',
					'export { localDir, localData } from "./local.js";',
					"const require = createRequire(import.meta.url);",
					'export const required = require("plain-dep");',
					'export const requiredPath = require.resolve("plain-dep");',
					'export const cjsRequired = require("outer-cjs");',
					"export { cjsImported };",
					"export const ownPath = fileURLToPath(import.meta.url);",
					'export const ownData = fs.readFileSync(new URL("./own-data.txt", import.meta.url), "utf8").trim();',
					'export function shadowed(require) { return require("plain-dep"); }',
					"",
				].join("\n"),
				"dist/own-data.txt": "outer-data\n",
				"dist/local.js": [
					'import fs from "node:fs";',
					"export const localDir = import.meta.dir;",
					'export const localData = fs.readFileSync(new URL("./local-data.txt", import.meta.url), "utf8").trim();',
					"",
				].join("\n"),
				"dist/local-data.txt": "local-data\n",
			},
		);
		await installPackage(
			root,
			"neighbor-only",
			{ type: "module", exports: { ".": "./dist/index.js" }, main: "./dist/index.js" },
			{
				"index.js": 'throw new Error("neighbor-only root index.js must not load");\n',
				"dist/index.js": [
					'import fs from "node:fs";',
					'export { helperData } from "./helper.js";',
					"export const dir = import.meta.dir;",
					'export const data = fs.readFileSync(new URL("./neighbor-data.txt", import.meta.url), "utf8").trim();',
					"",
				].join("\n"),
				"dist/neighbor-data.txt": "neighbor-data\n",
				"dist/helper.js": [
					'import fs from "node:fs";',
					'export const helperData = fs.readFileSync(new URL("./helper-data.txt", import.meta.url), "utf8").trim();',
					"",
				].join("\n"),
				"dist/helper-data.txt": "helper-data\n",
			},
		);
		await installPackage(
			root,
			"outer-cjs",
			{ exports: { ".": { require: "./lib/index.js" } }, main: "./lib/index.js" },
			{
				"lib/index.js": [
					'const fs = require("node:fs");',
					'const path = require("node:path");',
					"module.exports = {",
					'	value: require("plain-dep").value,',
					"	dirname: __dirname,",
					"	filename: __filename,",
					'	data: fs.readFileSync(path.join(__dirname, "data.txt"), "utf8").trim(),',
					'	side: require("./side.js"),',
					"};",
					"",
				].join("\n"),
				"lib/data.txt": "cjs-data\n",
				"lib/side.js": [
					'const fs = require("node:fs");',
					'const path = require("node:path");',
					"module.exports = {",
					"	dirname: __dirname,",
					'	data: fs.readFileSync(path.join(__dirname, "side-data.txt"), "utf8").trim(),',
					"};",
					"",
				].join("\n"),
				"lib/side-data.txt": "side-data\n",
			},
		);
		await installPackage(
			root,
			"plain-cjs-mid",
			{ main: "./lib/index.js" },
			{
				"lib/index.js": 'module.exports = require("./leaf.cjs");\n',
				"lib/leaf.cjs": [
					'const fs = require("node:fs");',
					'const path = require("node:path");',
					"module.exports = {",
					'	value: require("plain-dep").value,',
					"	dirname: __dirname,",
					'	data: fs.readFileSync(path.join(__dirname, "leaf-data.txt"), "utf8").trim(),',
					"};",
					"",
				].join("\n"),
				"lib/leaf-data.txt": "leaf-data\n",
			},
		);
		await installPackage(
			root,
			"no-exec",
			{ main: "./lib/index.cjs" },
			{
				"lib/index.cjs": 'require("plain-dep"); throw new Error("must not execute on resolve");\n',
			},
		);
		await installPackage(
			root,
			"babel-style-cjs",
			{ exports: { ".": { require: "./lib/index.cjs" } }, main: "./lib/index.cjs" },
			{
				"index.js": 'throw new Error("babel-style-cjs root index.js must not load");\n',
				"lib/index.cjs": [
					'Object.defineProperty(exports, "__esModule", { value: true });',
					'const plain = require("plain-dep");',
					"function getTargets() { return plain.value + 17; }",
					"exports.default = getTargets;",
					"exports.helperValue = plain.value;",
					"",
				].join("\n"),
			},
		);
		await installPackage(
			root,
			"fn-style-cjs",
			{ main: "./lib/index.cjs" },
			{
				"index.js": 'throw new Error("fn-style-cjs root index.js must not load");\n',
				"lib/index.cjs": [
					'const plain = require("plain-dep");',
					"function fnExport() { return plain.value * 2; }",
					"module.exports = fnExport;",
					"",
				].join("\n"),
			},
		);
		await installPackage(
			root,
			"width-dep",
			{ main: "./lib/index.cjs" },
			{
				"lib/index.cjs": 'module.exports = { version: "9.0.0", measure: () => "top-level" };\n',
			},
		);
		await installPackage(
			root,
			"width-host",
			{ main: "./lib/index.cjs" },
			{
				"lib/index.cjs": "module.exports = { host: true };\n",
			},
		);
		await installPackage(
			path.join(root, "node_modules/width-host"),
			"width-dep",
			{ main: "./lib/index.cjs" },
			{
				"lib/index.cjs": 'module.exports = { version: "4.2.3", measure: () => "nested" };\n',
			},
		);

		const managed = await project();
		await installPackage(
			managed,
			"managed-dep",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": "export const value = 7;\n" },
		);
		// A plain project CommonJS file Bun loads natively: its bare require can only
		// resolve through the compiled process's global resolver hook.
		await Bun.write(
			path.join(root, "entry-helper.cjs"),
			'const { value } = require("plain-dep");\nmodule.exports = { loaded: value };\n',
		);

		const entry = path.join(buildDir, "probe.ts");
		const loaderModule = path.resolve(import.meta.dir, "../../src/eval/js/shared/local-module-loader.ts");
		const resolverModule = path.resolve(import.meta.dir, "../../src/eval/js/shared/package-resolver.ts");
		const processEntryModule = path.resolve(import.meta.dir, "../../src/eval/js/process-entry.ts");
		await Bun.write(
			entry,
			[
				`import { LocalModuleLoader } from ${JSON.stringify(loaderModule)};`,
				`import { installCompiledPackageResolver } from ${JSON.stringify(resolverModule)};`,
				`import { runProcessSession } from "./process-session";`,
				"const processSession = await runProcessSession();",
				"installCompiledPackageResolver();",
				`const root = ${JSON.stringify(root)};`,
				'const loader = new LocalModuleLoader("compiled-in-place");',
				'const outerResolution = await loader.resolveForRun(root, "outer");',
				'if (outerResolution.mode !== "external") throw new Error("expected external outer");',
				"const outer = await import(outerResolution.target);",
				'const neighborResolution = await loader.resolveForRun(root, "neighbor-only");',
				'if (neighborResolution.mode !== "external") throw new Error("expected external neighbor-only");',
				"const neighbor = await import(neighborResolution.target);",
				"const req = loader.requireForFile(undefined, root);",
				'const cjsResolved = req.resolve("outer-cjs");',
				'const cjs = req("outer-cjs");',
				'const mid = req("plain-cjs-mid");',
				'const noExecResolved = req.resolve("no-exec");',
				'const babelResolution = await loader.resolveForRun(root, "babel-style-cjs");',
				'if (babelResolution.mode !== "external") throw new Error("expected external babel-style-cjs");',
				"const babelNs = await import(babelResolution.target);",
				'const fnResolution = await loader.resolveForRun(root, "fn-style-cjs");',
				'if (fnResolution.mode !== "external") throw new Error("expected external fn-style-cjs");',
				"const fnNs = await import(fnResolution.target);",
				`const nestedWidthResolved = req.resolve("width-dep", { paths: [${JSON.stringify(path.join(root, "node_modules/width-host"))}] });`,
				"const nestedWidth = req(nestedWidthResolved) as { version: string; measure: () => string };",
				"const topWidthResolved = req.resolve('width-dep');",
				"const topWidth = req(topWidthResolved) as { version: string };",
				"console.log(JSON.stringify({",
				"	processSession,",
				"	outerTarget: outerResolution.target,",
				"	outer: {",
				"		value: outer.value,",
				"		required: outer.required,",
				"		requiredPath: outer.requiredPath,",
				"		cjsSameAsCell: outer.cjsImported === cjs && outer.cjsRequired === cjs,",
				"		ownPath: outer.ownPath,",
				"		ownData: outer.ownData,",
				"		localDir: outer.localDir,",
				"		localData: outer.localData,",
				'		shadowed: outer.shadowed((id: string) => "custom:" + id),',
				"	},",
				"	neighborTarget: neighborResolution.target,",
				"	neighbor: { dir: neighbor.dir, data: neighbor.data, helperData: neighbor.helperData },",
				"	cjsResolved,",
				"	cjs,",
				"	mid,",
				"	noExecResolved,",
				"	babelTarget: babelResolution.target,",
				"	babelDefaultType: typeof babelNs.default,",
				"	babelDefaultResult: babelNs.default(),",
				"	babelNamedValue: babelNs.helperValue,",
				"	fnDefaultType: typeof fnNs.default,",
				"	fnDefaultResult: fnNs.default(),",
				"	nestedWidthResolved,",
				"	nestedWidth: { version: nestedWidth.version, measure: nestedWidth.measure() },",
				"	topWidth: { version: topWidth.version },",
				"}));",
				"",
			].join("\n"),
		);
		await Bun.write(path.join(buildDir, "process-session.ts"), processSessionSource(processEntryModule, root, managed));
		const outfile = path.join(buildDir, process.platform === "win32" ? "probe.exe" : "probe");
		const build = await Bun.build({
			entrypoints: [entry],
			compile: {
				outfile,
				autoloadPackageJson: false,
				autoloadDotenv: false,
				autoloadTsconfig: false,
			},
		});
		expect(build.success).toBe(true);
		const nativesDir = path.resolve(import.meta.dir, "../../../natives/native");
		const nativePkg = (await Bun.file(path.join(nativesDir, "../package.json")).json()) as { version: string };
		const versionedDir = path.join(buildDir, "natives", nativePkg.version);
		await fs.mkdir(versionedDir, { recursive: true });
		for (const name of await fs.readdir(nativesDir)) {
			if (name.startsWith("pi_natives.") && name.endsWith(".node")) {
				await fs.copyFile(path.join(nativesDir, name), path.join(versionedDir, name));
			}
		}
		const proc = Bun.spawn([outfile], {
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PI_NATIVES_DIR: path.join(buildDir, "natives") },
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });

		const outerIndex = path.join(root, "node_modules/outer/dist/index.js");
		const outerDist = path.join(root, "node_modules/outer/dist");
		const neighborIndex = path.join(root, "node_modules/neighbor-only/dist/index.js");
		const neighborDist = path.join(root, "node_modules/neighbor-only/dist");
		const cjsIndex = path.join(root, "node_modules/outer-cjs/lib/index.js");
		const cjsLib = path.join(root, "node_modules/outer-cjs/lib");
		const midLib = path.join(root, "node_modules/plain-cjs-mid/lib");
		const noExecIndex = path.join(root, "node_modules/no-exec/lib/index.cjs");
		const babelTarget = path.join(root, "node_modules/babel-style-cjs/lib/index.cjs");
		const nestedWidthLib = path.join(root, "node_modules/width-host/node_modules/width-dep/lib/index.cjs");
		expect(JSON.parse(stdout)).toEqual({
			processSession: [
				{ ok: true, text: "1" },
				{ ok: true, text: "7" },
				{ ok: true, text: "1" },
				{ ok: true, text: "18" },
			],
			outerTarget: pathToFileURL(outerIndex).href,
			outer: {
				value: 1,
				required: { value: 1 },
				requiredPath: path.join(root, "node_modules/plain-dep/dist/index.cjs"),
				cjsSameAsCell: true,
				ownPath: outerIndex,
				ownData: "outer-data",
				localDir: outerDist,
				localData: "local-data",
				shadowed: "custom:plain-dep",
			},
			neighborTarget: pathToFileURL(neighborIndex).href,
			neighbor: { dir: neighborDist, data: "neighbor-data", helperData: "helper-data" },
			cjsResolved: cjsIndex,
			cjs: {
				value: 1,
				dirname: cjsLib,
				filename: cjsIndex,
				data: "cjs-data",
				side: { dirname: cjsLib, data: "side-data" },
			},
			mid: {
				value: 1,
				dirname: midLib,
				data: "leaf-data",
			},
			noExecResolved: noExecIndex,
			babelTarget: pathToFileURL(babelTarget).href,
			babelDefaultType: "function",
			babelDefaultResult: 18,
			babelNamedValue: 1,
			fnDefaultType: "function",
			fnDefaultResult: 2,
			nestedWidthResolved: nestedWidthLib,
			nestedWidth: { version: "4.2.3", measure: "nested" },
			topWidth: { version: "9.0.0" },
		});
	});
});
