import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
	it("resolves a package whose manifest points its entry at a nested file", async () => {
		const root = await project();
		await installPackage(
			root,
			"plain-dep",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": "export const value = 1;\n" },
		);
		// Stand in for the compiled-binary resolver, which only finds a root `index.js`.
		spyOn(utilsEnv, "isCompiledBinary").mockReturnValue(false);
		spyOn(Bun, "resolveSync").mockImplementation(() => {
			throw new Error(`Cannot find package 'plain-dep' imported from ${root}`);
		});
		const loader = new LocalModuleLoader("nested-entry");

		await expect(loader.resolveForRun(root, "plain-dep")).resolves.toEqual({
			mode: "external",
			target: pathToFileURL(path.join(root, "node_modules/plain-dep/dist/index.js")).href,
		});
	});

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

	it("resolves a managed-environment package when the project does not have it", async () => {
		const root = await project();
		const managed = await project();
		await installPackage(
			managed,
			"plain-dep",
			{ type: "module", exports: { ".": { import: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": "export const value = 1;\n" },
		);
		spyOn(utilsEnv, "isCompiledBinary").mockReturnValue(true);
		spyOn(Bun, "resolveSync").mockImplementation(() => {
			throw new Error("Cannot find package 'plain-dep'");
		});
		const loader = new LocalModuleLoader("managed-entry");
		loader.setPackageRoot(managed);

		await expect(loader.resolveForRun(root, "plain-dep")).resolves.toEqual({
			mode: "external",
			target: pathToFileURL(path.join(managed, "node_modules/plain-dep/dist/index.js")).href,
		});
	});

	it("rewrites an installed package's bare imports to the nested entry before the file runs", async () => {
		const root = await project();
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
		const plainImport = path.join(root, "node_modules/plain-dep/dist/index.js").replaceAll("\\", "/");
		const plainRequire = path.join(root, "node_modules/plain-dep/dist/index.cjs").replaceAll("\\", "/");
		await installPackage(
			root,
			"outer",
			{ type: "module", exports: { ".": "./dist/index.js" }, main: "./dist/index.js" },
			{
				"dist/index.js": [
					'export { value } from "plain-dep";',
					'export { local } from "./local.js";',
					'import { createRequire } from "node:module";',
					"const require = createRequire(import.meta.url);",
					'export const required = require("plain-dep");',
					'export function load(require) { return require("plain-dep"); }',
					"",
				].join("\n"),
				"dist/local.js": "export const local = 7;\n",
			},
		);
		await installPackage(
			root,
			"outer-cjs",
			{ exports: { ".": { require: "./index.cjs" } }, main: "./index.cjs" },
			{
				"index.cjs": 'module.exports = { value: require("plain-dep").value, local: require("./side.js") };\n',
				"side.js": "module.exports = 7;\n",
			},
		);
		spyOn(utilsEnv, "isCompiledBinary").mockReturnValue(true);
		const loader = new LocalModuleLoader("package-import-rewrite");

		const resolution = await loader.resolveForRun(root, "outer");
		expect(resolution.mode).toBe("external");
		if (resolution.mode !== "external") return;
		const rewritten = await Bun.file(fileURLToPath(resolution.target)).text();
		expect(rewritten).toContain(plainImport);
		expect(rewritten).toContain(plainRequire);
		expect(rewritten).toContain(path.join(root, "node_modules/outer/dist/local.js").replaceAll("\\", "/"));
		expect(rewritten).toContain('return require("plain-dep")');
		const imported = await import(resolution.target);
		expect(imported.value).toBe(1);
		expect(imported.local).toBe(7);
		expect(imported.required).toEqual({ value: 1 });

		const require = loader.requireForFile(undefined, root);
		const required = require.resolve("outer-cjs");
		const cjs = await Bun.file(required).text();
		expect(cjs).toContain(plainRequire);
		expect(cjs).toContain(path.join(root, "node_modules/outer-cjs/side.js").replaceAll("\\", "/"));
		expect(require("outer-cjs")).toEqual({ value: 1, local: 7 });
	});

	it("requires a package whose manifest points its entry at a nested file", async () => {
		const root = await project();
		await installPackage(
			root,
			"plain-dep",
			{ exports: { ".": { require: "./dist/index.js" } }, main: "./dist/index.js" },
			{ "dist/index.js": "module.exports = { value: 1 };\n" },
		);
		const require = new LocalModuleLoader("require-entry").requireForFile(undefined, root);

		expect(require.resolve("plain-dep")).toBe(path.join(root, "node_modules/plain-dep/dist/index.js"));
		expect(require("plain-dep")).toEqual({ value: 1 });
	});
});
