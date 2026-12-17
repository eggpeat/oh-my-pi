import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { JsRuntime, type RuntimeHooks } from "../../src/eval/js/shared/runtime";

const realResolveSync = Bun.resolveSync.bind(Bun);

/** Reproduces the compiled binary's resolver: on-disk packages are invisible to `Bun.resolveSync`. */
function hideFromBun(...packageNames: string[]): void {
	const hidden = new Set(packageNames);
	spyOn(Bun, "resolveSync").mockImplementation((specifier: string, from: string) => {
		if (hidden.has(specifier)) throw new Error(`Cannot find package "${specifier}" from "${from}"`);
		return realResolveSync(specifier, from);
	});
}

function hooks(): RuntimeHooks {
	return { onText: () => {}, onDisplay: () => {}, callTool: async () => undefined };
}

function writeJson(file: string, value: unknown): Promise<number> {
	return Bun.write(file, JSON.stringify(value));
}

afterEach(() => {
	mock.restore();
});

describe("JS eval bare package resolution", () => {
	test("loads an installed package from its manifest when Bun's resolver cannot see it", async () => {
		using project = TempDir.createSync("omp-js-manifest-package-");
		const packageDir = path.join(project.path(), "node_modules", "example-pkg");
		await writeJson(path.join(packageDir, "package.json"), {
			name: "example-pkg",
			type: "module",
			exports: { ".": { import: "./src/index.ts" } },
		});
		await Bun.write(path.join(packageDir, "src", "index.ts"), "export const answer = 41;\n");
		hideFromBun("example-pkg");

		const runtime = new JsRuntime({
			initialCwd: project.path(),
			sessionId: `manifest-package:${crypto.randomUUID()}`,
		});
		try {
			const imported = await runtime.run('(await import("example-pkg")).answer', undefined, hooks());
			expect(imported).toBe(41);
		} finally {
			runtime.dispose();
		}
	});

	test("finds a package installed after a failed import without restarting the runtime", async () => {
		using project = TempDir.createSync("omp-js-late-package-");
		hideFromBun("late-pkg");
		const runtime = new JsRuntime({ initialCwd: project.path(), sessionId: `late-package:${crypto.randomUUID()}` });
		try {
			await expect(runtime.run('await import("late-pkg")', undefined, hooks())).rejects.toThrow(
				"Cannot find package",
			);

			const packageDir = path.join(project.path(), "node_modules", "late-pkg");
			await writeJson(path.join(packageDir, "package.json"), {
				name: "late-pkg",
				type: "module",
				exports: { ".": { import: "./index.ts" } },
			});
			await Bun.write(path.join(packageDir, "index.ts"), "export const answer = 43;\n");

			const imported = await runtime.run('(await import("late-pkg")).answer', undefined, hooks());
			expect(imported).toBe(43);
		} finally {
			runtime.dispose();
		}
	});

	test("loads a workspace package and its transitive bare imports through the manifest resolver", async () => {
		using root = TempDir.createSync("omp-js-manifest-workspace-");
		await writeJson(path.join(root.path(), "package.json"), {
			name: "workspace-root",
			private: true,
			workspaces: ["packages/*"],
		});
		const workspaceDir = path.join(root.path(), "packages", "workspace-dep");
		await writeJson(path.join(workspaceDir, "package.json"), {
			name: "workspace-dep",
			type: "module",
			exports: { ".": { import: "./src/index.ts" } },
		});
		await Bun.write(
			path.join(workspaceDir, "src", "index.ts"),
			'import { base } from "transitive-dep";\nexport const value = base + 1;\n',
		);
		const transitiveDir = path.join(root.path(), "node_modules", "transitive-dep");
		await writeJson(path.join(transitiveDir, "package.json"), {
			name: "transitive-dep",
			type: "module",
			exports: { ".": { import: "./index.ts" } },
		});
		await Bun.write(path.join(transitiveDir, "index.ts"), "export const base = 41;\n");
		hideFromBun("workspace-dep", "transitive-dep");

		const runtime = new JsRuntime({
			initialCwd: root.path(),
			sessionId: `manifest-workspace:${crypto.randomUUID()}`,
		});
		try {
			const imported = await runtime.run('(await import("workspace-dep")).value', undefined, hooks());
			expect(imported).toBe(42);
		} finally {
			runtime.dispose();
		}
	});
});
