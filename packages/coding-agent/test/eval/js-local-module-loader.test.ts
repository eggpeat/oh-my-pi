import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

const tempDirs: TempDir[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await dir.remove();
});

async function project(): Promise<string> {
	const dir = await TempDir.create("omp-local-module-loader-");
	tempDirs.push(dir);
	return dir.path();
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
	it("resolves declared entries and require paths inside a compiled binary", async () => {
		const root = await fs.realpath(await project());
		const buildDir = await project();
		await Bun.write(path.join(root, "package.json"), JSON.stringify({ name: "host-project", type: "module" }));
		// `outer` declares a nested entry but also has a root index.js that throws: a compiled
		// resolver finds the root file, and the loader must prefer the declared entry.
		await installPackage(
			root,
			"outer",
			{ type: "module", exports: { ".": "./dist/index.js" }, main: "./dist/index.js" },
			{
				"index.js": 'throw new Error("outer root index.js must not load");\n',
				"dist/index.js": "export const value = 1;\n",
			},
		);
		// `width-dep` has no root index.js anywhere; the nested copy must win when the caller
		// passes its parent in `require.resolve` paths.
		await installPackage(
			root,
			"width-dep",
			{ version: "9.0.0", main: "./lib/index.cjs" },
			{ "lib/index.cjs": 'module.exports = { version: "9.0.0" };\n' },
		);
		await installPackage(
			path.join(root, "node_modules", "width-host"),
			"width-dep",
			{ version: "4.2.3", main: "./lib/index.cjs" },
			{ "lib/index.cjs": 'module.exports = { version: "4.2.3" };\n' },
		);

		const entry = path.join(buildDir, "probe.ts");
		const loaderModule = path.resolve(import.meta.dir, "../../src/eval/js/shared/local-module-loader.ts");
		await Bun.write(
			entry,
			[
				'import * as path from "node:path";',
				`import { LocalModuleLoader } from ${JSON.stringify(loaderModule)};`,
				`const root = ${JSON.stringify(root)};`,
				'const loader = new LocalModuleLoader("probe");',
				'const outerResolution = await loader.resolveForRun(root, "outer");',
				'if (outerResolution.mode !== "external") throw new Error("expected external outer");',
				"const outer = (await import(outerResolution.target)) as { value: number };",
				"const req = loader.requireForFile(undefined, root);",
				'const widthNested = req.resolve("width-dep", { paths: [path.join(root, "node_modules/width-host")] });',
				'const width = req("width-dep") as { version: string };',
				"console.log(JSON.stringify({",
				"	outerTarget: outerResolution.target,",
				"	outerValue: outer.value,",
				"	widthNested,",
				"	widthVersion: width.version,",
				"}));",
				"",
			].join("\n"),
		);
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
		const proc = Bun.spawn([outfile], { stdout: "pipe", stderr: "pipe" });
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		expect(JSON.parse(stdout)).toEqual({
			outerTarget: pathToFileURL(path.join(root, "node_modules/outer/dist/index.js")).href,
			outerValue: 1,
			widthNested: path.join(root, "node_modules/width-host/node_modules/width-dep/lib/index.cjs"),
			widthVersion: "9.0.0",
		});
	});

	it("resolves nested entries and package dependencies inside a compiled eval runtime", async () => {
		const root = await fs.realpath(await project());
		const managed = await fs.realpath(await project());
		const buildDir = await project();
		await Bun.write(path.join(root, "package.json"), JSON.stringify({ name: "host-project", type: "module" }));
		// None of these packages has a root index.js: a compiled resolver must read each
		// package.json to find entries and the dependencies packages import or require.
		await installPackage(
			root,
			"plain-dep",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": "export const value = 1;\n" },
		);
		await installPackage(
			root,
			"inner-dep",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": "export const inner = 7;\n" },
		);
		await installPackage(
			root,
			"outer",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": 'import { inner } from "inner-dep"; export const combined = inner + 1;\n' },
		);
		await installPackage(
			root,
			"brace-expansion",
			{ exports: { ".": { require: "./dist/index.cjs" } }, main: "./dist/index.cjs" },
			{ "dist/index.cjs": 'module.exports = () => "expanded";\n' },
		);
		await installPackage(
			root,
			"minimatch",
			{ exports: { ".": { require: "./dist/index.cjs" } }, main: "./dist/index.cjs" },
			{ "dist/index.cjs": 'const be = require("brace-expansion"); module.exports = { mm: () => be() };\n' },
		);
		await installPackage(
			managed,
			"managed-dep",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": "export const managed = 5;\n" },
		);
		await Bun.write(
			path.join(root, "entry.ts"),
			'import { value } from "plain-dep"; export const entryValue = value + 10;\n',
		);

		const runtimeModule = path.resolve(import.meta.dir, "../../src/eval/js/shared/runtime.ts");
		const entry = path.join(buildDir, "eval-probe.ts");
		await Bun.write(
			entry,
			[
				'import * as path from "node:path";',
				`import { JsRuntime } from ${JSON.stringify(runtimeModule)};`,
				`const root = ${JSON.stringify(root)};`,
				`const runtime = new JsRuntime({ initialCwd: root, sessionId: "eval-probe", packageRoot: ${JSON.stringify(managed)} });`,
				"const hooks = { onText() {}, onDisplay() {}, async callTool() { throw new Error('tools disabled'); } };",
				"async function cell(name: string, code: string) {",
				'	try { return await runtime.run(code, path.join(root, name + ".ts"), hooks, { cwd: root }); }',
				"	catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }",
				"}",
				"const results = {",
				'	direct: await cell("direct", \'import { value } from "plain-dep"; value\'),',
				'	viaLocalFile: await cell("viaLocalFile", \'import { entryValue } from "./entry.ts"; entryValue\'),',
				'	managed: await cell("managed", \'import { managed } from "managed-dep"; managed\'),',
				'	transitiveImport: await cell("transitiveImport", \'import { combined } from "outer"; combined\'),',
				'	transitiveRequire: await cell("transitiveRequire", \'require("minimatch").mm()\'),',
				"};",
				"console.log(JSON.stringify(results));",
				"process.exit(0);",
				"",
			].join("\n"),
		);
		const outfile = path.join(buildDir, process.platform === "win32" ? "eval-probe.exe" : "eval-probe");
		const build = await Bun.build({
			entrypoints: [entry],
			compile: { outfile, autoloadPackageJson: false, autoloadDotenv: false, autoloadTsconfig: false },
		});
		expect(build.success).toBe(true);

		const expected = {
			direct: 1,
			viaLocalFile: 11,
			managed: 5,
			transitiveImport: 8,
			transitiveRequire: "expanded",
		};
		// `reset: true` launches a fresh compiled worker: it must succeed on every launch.
		for (const launch of [1, 2]) {
			const proc = Bun.spawn([outfile], { cwd: root, stdout: "pipe", stderr: "pipe" });
			const [exitCode, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);
			expect({ launch, exitCode, stderr }).toEqual({ launch, exitCode: 0, stderr: "" });
			expect({ launch, results: JSON.parse(stdout) }).toEqual({ launch, results: expected });
		}
	}, 60_000);
});
