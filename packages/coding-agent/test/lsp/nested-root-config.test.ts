// A server whose root marker sits below the session cwd (a monorepo package)
// serves files under that marker instead of reporting "no language server".
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { getOrCreateClient, sendRequest, shutdownAll, unservedCheckout } from "@oh-my-pi/pi-coding-agent/lsp/client";
import { getLinterClient } from "@oh-my-pi/pi-coding-agent/lsp/clients";
import {
	describeMissingServers,
	getServersForFile,
	type LspConfig,
	loadConfig,
} from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import type { LspParams } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";

const SERVER = {
	command: process.execPath,
	fileTypes: [".xyz"],
	rootMarkers: ["xyz.project"],
};

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts");

interface FakeState {
	initialize: {
		rootUri?: string;
		rootPath?: string;
		workspaceFolders?: Array<{ uri: string; name: string }>;
	} | null;
	env?: { VIRTUAL_ENV?: string | null; PATH?: string | null };
	didChangeConfiguration?: { settings?: { python?: { pythonPath?: string } } };
}

/** A server process that records the `initialize` parameters it was sent. */
async function startFakeClient(serverConfig: ServerConfig, sessionCwd: string): Promise<FakeState> {
	const client = await getOrCreateClient(serverConfig, sessionCwd, 5_000);
	return (await sendRequest(client, "test/state", {})) as FakeState;
}

/** Write an `.omp/lsp.json` defining `xyz-ls` as a Python server for the fixture. */
async function configureFakeServer(
	cwd: string,
	rootMarkers: string[],
	args: string[] = ["run", FIXTURE],
	overrides: Partial<ServerConfig> = {},
): Promise<void> {
	await Bun.write(
		path.join(cwd, ".omp", "lsp.json"),
		JSON.stringify({
			servers: {
				"xyz-ls": {
					command: process.execPath,
					args,
					fileTypes: [".py"],
					rootMarkers,
					...overrides,
				},
			},
		}),
	);
}

/**
 * The fake server's config for `file`. A default Python server (pyright, basedpyright,
 * ruff) may also claim `.py` and come first when its binary is installed.
 */
function fakeServerConfig(config: LspConfig, file: string): ServerConfig {
	const found = getServersForFile(config, file).find(([name]) => name === "xyz-ls");
	expect(found).toBeDefined();
	return found![1];
}

const lspTestSettings = Settings.isolated();

function makeLspSession(cwd: string): ToolSession {
	return { cwd, settings: lspTestSettings } as ToolSession;
}

async function runLspTool(cwd: string, params: LspParams): Promise<string> {
	const result = await new LspTool(makeLspSession(cwd)).execute("lsp", params);
	return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
}

describe("nested project roots", () => {
	let tempDir: TempDir | undefined;
	afterEach(async () => {
		await shutdownAll();
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function project(): Promise<string> {
		tempDir = TempDir.createSync("omp-lsp-nested-root-");
		const root = tempDir.path();
		await Bun.write(path.join(root, ".omp", "lsp.json"), JSON.stringify({ servers: { "xyz-ls": SERVER } }));
		await Bun.write(path.join(root, "apps", "web", "xyz.project"), "");
		await Bun.write(path.join(root, "apps", "web", "src", "main.xyz"), "");
		await Bun.write(path.join(root, "scripts", "loose.xyz"), "");
		return root;
	}

	test("enables a server for files under a marker below the cwd", async () => {
		const root = await project();
		const config = loadConfig(root);
		expect(config.servers["xyz-ls"]).toBeUndefined();

		const servers = getServersForFile(config, path.join(root, "apps", "web", "src", "main.xyz"));
		expect(servers.map(([name]) => name)).toEqual(["xyz-ls"]);
		expect(config.servers["xyz-ls"]?.resolvedCommand).toBe(process.execPath);
	});

	test("names the missing marker when no ancestor has one", async () => {
		const root = await project();
		const config = loadConfig(root);
		const loose = path.join(root, "scripts", "loose.xyz");

		expect(getServersForFile(config, loose)).toEqual([]);
		expect(describeMissingServers(config, loose)).toContain("xyz-ls: no xyz.project");
	});

	test("finds a marker created in the cwd after the config loaded, for a relative path", async () => {
		const root = await project();
		const config = loadConfig(root);
		const loose = path.join("scripts", "loose.xyz");
		expect(getServersForFile(config, loose)).toEqual([]);

		await Bun.write(path.join(root, "xyz.project"), "");
		expect(getServersForFile(config, loose).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("finds a marker above a cwd that is a project subdirectory", async () => {
		const root = await project();
		await Bun.write(path.join(root, "xyz.project"), "");
		const cwd = path.join(root, "scripts");
		await Bun.write(path.join(cwd, ".omp", "lsp.json"), JSON.stringify({ servers: { "xyz-ls": SERVER } }));
		const config = loadConfig(cwd);

		expect(getServersForFile(config, path.join(cwd, "loose.xyz")).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("serves a file outside the cwd once its project gains the server's marker", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-later-");
		const root = tempDir.path();
		const other = { command: process.execPath, fileTypes: [".abc"], rootMarkers: ["abc.project"] };
		await Bun.write(
			path.join(root, "session", ".omp", "lsp.json"),
			JSON.stringify({ servers: { "xyz-ls": SERVER, "abc-ls": other } }),
		);
		await Bun.write(path.join(root, "checkout", "abc.project"), "");
		const config = loadConfig(path.join(root, "session"));
		expect(getServersForFile(config, path.join(root, "checkout", "a.abc")).map(([name]) => name)).toEqual(["abc-ls"]);

		const external = path.join(root, "checkout", "src", "main.xyz");
		expect(describeMissingServers(config, external)).toContain("xyz-ls: no xyz.project");
		await Bun.write(path.join(root, "checkout", "xyz.project"), "");
		expect(getServersForFile(config, external).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("announces the project root above the session cwd as the server workspace", async () => {
		tempDir = TempDir.createSync("omp-lsp-ancestor-root-");
		const projectRoot = tempDir.path();
		const cwd = path.join(projectRoot, "pkg");
		await Bun.write(path.join(projectRoot, "pyproject.toml"), "");
		await configureFakeServer(cwd, ["pyproject.toml"]);
		const file = path.join(cwd, "example.py");
		await Bun.write(file, "");

		const config = loadConfig(cwd);
		// The session project is resolved when the config loads, before any file lookup.
		expect(config.servers["xyz-ls"]?.rootDir).toBe(projectRoot);

		const state = await startFakeClient(fakeServerConfig(config, file), cwd);
		expect(state.initialize).toMatchObject({ rootUri: fileToUri(projectRoot), rootPath: projectRoot });
		expect(state.initialize?.workspaceFolders?.[0]?.uri).toBe(fileToUri(projectRoot));
	});

	test("activates the project's virtualenv above the session cwd", async () => {
		tempDir = TempDir.createSync("omp-lsp-ancestor-venv-");
		const projectRoot = tempDir.path();
		const cwd = path.join(projectRoot, "pkg");
		await Bun.write(path.join(projectRoot, "pyproject.toml"), "");
		await Bun.write(path.join(projectRoot, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
		await configureFakeServer(cwd, ["pyproject.toml"]);
		const file = path.join(cwd, "example.py");
		await Bun.write(file, "");

		const config = loadConfig(cwd);
		const state = await startFakeClient(fakeServerConfig(config, file), cwd);

		expect(state.env?.VIRTUAL_ENV).toBe(path.join(projectRoot, ".venv"));
	});

	test("roots each external project's server at its own marker directory", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-root-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const projects = [path.join(root, "alpha"), path.join(root, "beta")];
		await configureFakeServer(session, ["pyproject.toml"]);
		for (const project of projects) {
			await Bun.write(path.join(project, "pyproject.toml"), "");
			await Bun.write(path.join(project, "src", "main.py"), "");
		}
		const config = loadConfig(session);
		const fileOf = (project: string) => path.join(project, "src", "main.py");

		const first = fakeServerConfig(config, fileOf(projects[0]));
		const second = fakeServerConfig(config, fileOf(projects[1]));
		const firstClient = await startFakeClient(first, session);
		const secondClient = await startFakeClient(second, session);

		for (const [state, project] of [
			[firstClient, projects[0]],
			[secondClient, projects[1]],
		] as const) {
			expect(state.initialize).toMatchObject({ rootUri: fileToUri(project), rootPath: project });
		}
	});

	test("treats an external project's own files as served by its rooted client", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-served-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		// Distinct repositories, so a client rooted at the session would call the external file foreign.
		await Bun.write(path.join(session, ".git", "HEAD"), "");
		await Bun.write(path.join(external, ".git", "HEAD"), "");
		await configureFakeServer(session, ["pyproject.toml"]);
		await Bun.write(path.join(external, "pyproject.toml"), "");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");

		const config = loadConfig(session);
		const client = await getOrCreateClient(fakeServerConfig(config, file), session);

		expect(await unservedCheckout(client, file)).toBeUndefined();
	});

	test("finds the marker above a file outside the cwd but never runs that project's local binary", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-root-");
		const root = tempDir.path();
		const server = { command: "xyz-ls", fileTypes: [".xyz"], rootMarkers: ["pyproject.toml"] };
		await Bun.write(
			path.join(root, "session", ".omp", "lsp.json"),
			JSON.stringify({ servers: { "xyz-ls": server } }),
		);
		await Bun.write(path.join(root, "a", "pyproject.toml"), "");
		await Bun.write(path.join(root, "a", ".venv", "bin", "xyz-ls"), "");
		const config = loadConfig(path.join(root, "session"));
		const external = path.join(root, "a", "src", "main.xyz");
		const loose = path.join(root, "loose", "main.xyz");

		// The marker is found (the reason is the binary, not the marker), and the project's `.venv` is not used.
		expect(getServersForFile(config, external)).toEqual([]);
		expect(describeMissingServers(config, external)).toContain("xyz-ls: `xyz-ls` not found on PATH");
		expect(describeMissingServers(config, loose)).toContain("xyz-ls: no pyproject.toml");
	});

	test("serves an external project with its own server when the session also has the marker", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-shared-marker-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		await configureFakeServer(session, ["pyproject.toml"]);
		await Bun.write(path.join(session, "pyproject.toml"), "");
		await Bun.write(path.join(external, "pyproject.toml"), "");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");

		const config = loadConfig(session);
		expect(config.servers["xyz-ls"]?.rootDir).toBeUndefined();
		const matches = getServersForFile(config, file).filter(([name]) => name === "xyz-ls");
		expect(matches).toHaveLength(1);
		expect(matches[0]![1].rootDir).toBe(external);

		const state = await startFakeClient(matches[0]![1], session);
		expect(state.initialize).toMatchObject({ rootPath: external });
	});

	test("anchors a relative launcher script to the session folder for an external project", async () => {
		tempDir = TempDir.createSync("omp-lsp-launcher-anchor-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		// The launcher script lives in the trusted session folder; the server starts in the project.
		await Bun.write(path.join(session, "lsp-server.ts"), `await import(${JSON.stringify(FIXTURE)});\n`);
		await configureFakeServer(session, ["pyproject.toml"], ["run", "./lsp-server.ts"]);
		await Bun.write(path.join(external, "pyproject.toml"), "");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");

		const config = loadConfig(session);
		const state = await startFakeClient(fakeServerConfig(config, file), session);

		expect(state.initialize).toMatchObject({ rootPath: external });
	});

	test("resolves the session project before any file lookup, in either order", async () => {
		for (const order of [
			["nested", "loose"],
			["loose", "nested"],
		] as const) {
			tempDir = TempDir.createSync("omp-lsp-root-order-");
			const root = tempDir.path();
			const projectRoot = path.join(root, "project");
			const cwd = path.join(projectRoot, "pkg");
			await Bun.write(path.join(projectRoot, "pyproject.toml"), "");
			await Bun.write(path.join(cwd, "sub", "pyproject.toml"), "");
			await configureFakeServer(cwd, ["pyproject.toml"]);
			const files = { nested: path.join(cwd, "sub", "a.py"), loose: path.join(cwd, "b.py") };
			await Bun.write(files.nested, "");
			await Bun.write(files.loose, "");

			const config = loadConfig(cwd);
			for (const which of order) {
				expect(fakeServerConfig(config, files[which]).rootDir).toBe(projectRoot);
			}
			await shutdownAll();
			tempDir.removeSync();
			tempDir = undefined;
		}
	});

	test("never roots a server at the home directory that holds the only marker", async () => {
		tempDir = TempDir.createSync("omp-lsp-home-root-");
		const home = path.join(tempDir.path(), "home");
		const cwd = path.join(home, "sub");
		await Bun.write(path.join(home, ".git", "HEAD"), "");
		await configureFakeServer(cwd, [".git"]);
		const file = path.join(cwd, "example.py");
		await Bun.write(file, "");
		const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			const config = loadConfig(cwd);
			expect(getServersForFile(config, file)).toEqual([]);
		} finally {
			homedir.mockRestore();
		}
	});

	test("keeps a discovered project's server usable across a workspace reload", async () => {
		tempDir = TempDir.createSync("omp-lsp-reload-discovered-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		await configureFakeServer(session, ["pyproject.toml"]);
		await Bun.write(path.join(external, "pyproject.toml"), "");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");

		const config = loadConfig(session);
		const serverConfig = fakeServerConfig(config, file);
		const client = await getOrCreateClient(serverConfig, session, 5_000);

		const output = await runLspTool(session, { action: "reload", file: "*" });
		expect(output).toContain("No language server found for this action");
		const again = await getOrCreateClient(serverConfig, session, 5_000);
		expect(again).toBe(client);
		expect(await sendRequest(again, "test/state", {})).toMatchObject({
			initialize: { rootPath: external },
		});
	});

	test("keeps a parent project's server in the reload list and usable", async () => {
		tempDir = TempDir.createSync("omp-lsp-reload-parent-");
		const projectRoot = tempDir.path();
		const cwd = path.join(projectRoot, "pkg");
		await Bun.write(path.join(projectRoot, "pyproject.toml"), "");
		await configureFakeServer(cwd, ["pyproject.toml"]);
		const file = path.join(cwd, "example.py");
		await Bun.write(file, "");

		const config = loadConfig(cwd);
		const serverConfig = config.servers["xyz-ls"]!;
		const client = await getOrCreateClient(serverConfig, cwd, 5_000);
		expect(serverConfig.rootDir).toBe(projectRoot);

		const output = await runLspTool(cwd, { action: "reload", file: "*" });
		expect(output).toContain("Reloaded xyz-ls");
		expect(await getOrCreateClient(serverConfig, cwd, 5_000)).toBe(client);
	});

	test("runs and caches a CLI linter per discovered folder and binary", async () => {
		tempDir = TempDir.createSync("omp-lsp-linter-root-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const projects = [path.join(root, "alpha"), path.join(root, "beta")];
		const seen: string[] = [];
		const base: ServerConfig = {
			command: "biome",
			fileTypes: [".ts"],
			rootMarkers: ["biome.json"],
			createClient: (_config, dir) => {
				seen.push(dir);
				return { format: async () => "", lint: async () => [] };
			},
		};
		const name = `xyz-lint-${path.basename(root)}`;
		const alpha = getLinterClient(name, { ...base, resolvedCommand: "/bin/alpha", rootDir: projects[0] }, session);
		const alphaAgain = getLinterClient(
			name,
			{ ...base, resolvedCommand: "/bin/alpha", rootDir: projects[0] },
			session,
		);
		const beta = getLinterClient(name, { ...base, resolvedCommand: "/bin/beta", rootDir: projects[1] }, session);
		const sameBinaryOtherRoot = getLinterClient(
			name,
			{ ...base, resolvedCommand: "/bin/alpha", rootDir: projects[1] },
			session,
		);
		const sameRootOtherBinary = getLinterClient(
			name,
			{ ...base, resolvedCommand: "/bin/beta", rootDir: projects[0] },
			session,
		);

		expect(seen).toEqual([projects[0], projects[1], projects[1], projects[0]]);
		expect(alphaAgain).toBe(alpha);
		expect(beta).not.toBe(alpha);
		expect(sameBinaryOtherRoot).not.toBe(alpha);
		expect(sameRootOtherBinary).not.toBe(alpha);
	});

	test("does not give an unrelated external project the session's virtualenv", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-venv-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		await Bun.write(path.join(session, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
		await configureFakeServer(session, ["pyproject.toml"]);
		await Bun.write(path.join(external, "pyproject.toml"), "");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");

		const config = loadConfig(session);
		const state = await startFakeClient(fakeServerConfig(config, file), session);

		expect(state.env?.VIRTUAL_ENV ?? null).not.toBe(path.join(session, ".venv"));
	});

	test("falls back to the session virtualenv when the parent project has none", async () => {
		tempDir = TempDir.createSync("omp-lsp-ancestor-venv-fallback-");
		const projectRoot = tempDir.path();
		const cwd = path.join(projectRoot, "pkg");
		await Bun.write(path.join(projectRoot, "pyproject.toml"), "");
		await Bun.write(path.join(cwd, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
		await configureFakeServer(cwd, ["pyproject.toml"]);
		const file = path.join(cwd, "example.py");
		await Bun.write(file, "");

		const config = loadConfig(cwd);
		const state = await startFakeClient(fakeServerConfig(config, file), cwd);

		expect(state.env?.VIRTUAL_ENV).toBe(path.join(cwd, ".venv"));
	});

	test("asks an external project's server to update imports on its first rename", async () => {
		tempDir = TempDir.createSync("omp-lsp-rename-external-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		// A linter never enters the project-load wait before willRenameFiles.
		await configureFakeServer(session, ["pyproject.toml"], undefined, { isLinter: true });
		await Bun.write(path.join(external, "pyproject.toml"), "");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");
		const renamed = path.join(external, "src", "renamed.py");

		await runLspTool(session, { action: "rename_file", file, new_name: renamed });

		const config = loadConfig(session);
		const client = await getOrCreateClient(fakeServerConfig(config, file), session, 5_000);
		const state = (await sendRequest(client, "test/state", {})) as {
			willRenameFiles: Array<{ files: Array<{ oldUri: string; newUri: string }> }>;
		};
		expect(state.willRenameFiles).toEqual([{ files: [{ oldUri: fileToUri(file), newUri: fileToUri(renamed) }] }]);
		expect(await Bun.file(renamed).exists()).toBe(true);
	});

	test("names an external project's documents the way its rooted client opens them", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-link-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const realProject = path.join(root, "real-project");
		const linkProject = path.join(root, "link-project");
		await fs.symlink(realProject, linkProject, "junction");
		// A separate repository, so a session-relative spelling would resolve the link.
		await Bun.write(path.join(realProject, ".git", "HEAD"), "");
		await Bun.write(path.join(realProject, "pyproject.toml"), "");
		await Bun.write(path.join(realProject, "src", "main.py"), "");
		await configureFakeServer(session, ["pyproject.toml"]);
		const file = path.join(linkProject, "src", "main.py");

		const config = loadConfig(session);
		const serverConfig = fakeServerConfig(config, file);
		expect(serverConfig.rootDir).toBe(linkProject);
		const client = await getOrCreateClient(serverConfig, session, 5_000);
		await runLspTool(session, { action: "diagnostics", file, timeout: 1 });
		const state = (await sendRequest(client, "test/state", {})) as { didOpen: Record<string, number> };

		expect(Object.keys(state.didOpen)).toEqual([fileToUri(file)]);
	});

	test("keeps an external project's programs off the server's launch path", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-launch-env-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		await configureFakeServer(session, ["pyproject.toml"], undefined, {
			settings: { python: { analysis: { diagnosticMode: "openFilesOnly" } } },
		});
		const venv = path.join(external, ".venv");
		await Bun.write(path.join(external, "pyproject.toml"), "");
		await Bun.write(path.join(venv, "pyvenv.cfg"), "home = /usr/bin\n");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");

		const config = loadConfig(session);
		const state = await startFakeClient(fakeServerConfig(config, file), session);
		const bin = path.join(venv, process.platform === "win32" ? "Scripts" : "bin");

		expect(state.env?.VIRTUAL_ENV ?? null).not.toBe(venv);
		expect(String(state.env?.PATH ?? "").split(path.delimiter)[0]).not.toBe(bin);
		expect(state.didChangeConfiguration?.settings?.python?.pythonPath).toBe(
			path.join(bin, process.platform === "win32" ? "python.exe" : "python"),
		);
	});

	test("leaves package names and module paths in a launcher's arguments alone", async () => {
		tempDir = TempDir.createSync("omp-lsp-launcher-args-");
		const cwd = tempDir.path();
		await Bun.write(path.join(cwd, "pyproject.toml"), "");
		const recorded = path.join(cwd, "args.json");
		await Bun.write(
			path.join(cwd, "record-args.ts"),
			`await Bun.write(${JSON.stringify(recorded)}, JSON.stringify(Bun.argv.slice(2)));\nawait import(${JSON.stringify(FIXTURE)});\n`,
		);
		const extraArgs = ["@vue/language-server", "--stdio", "ghcr.io/org/image", "github.com/org/tool"];
		await configureFakeServer(cwd, ["pyproject.toml"], ["run", "./record-args.ts", ...extraArgs]);
		const file = path.join(cwd, "example.py");
		await Bun.write(file, "");

		const config = loadConfig(cwd);
		await startFakeClient(fakeServerConfig(config, file), cwd);

		expect(JSON.parse(await Bun.file(recorded).text())).toEqual(extraArgs);
	});

	test.skipIf(process.platform === "win32")(
		"serves a sibling file in the session server's project with that server",
		async () => {
			tempDir = TempDir.createSync("omp-lsp-sibling-root-");
			const projectRoot = tempDir.path();
			const cwd = path.join(projectRoot, "src");
			const sibling = path.join(projectRoot, "tests", "test_a.py");
			await Bun.write(path.join(projectRoot, "pyproject.toml"), "");
			await Bun.write(path.join(projectRoot, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
			await Bun.write(sibling, "");
			const launcher = path.join(projectRoot, ".venv", "bin", "xyz-python-ls");
			await Bun.write(
				launcher,
				`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} run ${JSON.stringify(FIXTURE)} "$@"\n`,
			);
			await fs.chmod(launcher, 0o755);
			await Bun.write(
				path.join(cwd, ".omp", "lsp.json"),
				JSON.stringify({
					servers: {
						"xyz-ls": { command: "xyz-python-ls", fileTypes: [".py"], rootMarkers: ["pyproject.toml"] },
					},
				}),
			);

			const config = loadConfig(cwd);
			expect(config.servers["xyz-ls"]?.rootDir).toBe(projectRoot);
			expect(config.servers["xyz-ls"]?.resolvedCommand).toBe(launcher);

			const found = fakeServerConfig(config, sibling);
			expect(found.resolvedCommand).toBe(launcher);
			const state = await startFakeClient(found, cwd);
			expect(state.initialize).toMatchObject({ rootPath: projectRoot });
		},
	);
});
