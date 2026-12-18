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
