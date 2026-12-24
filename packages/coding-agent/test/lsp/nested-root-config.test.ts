// A server whose root marker sits below the session cwd (a monorepo package)
// serves files under that marker instead of reporting "no language server".
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import {
	getClientForFile,
	getOrCreateClient,
	holdSharedLsp,
	realPathOf,
	sendRequest,
	shutdownAll,
	shutdownClientInstance,
	unservedCheckout,
} from "@oh-my-pi/pi-coding-agent/lsp/client";
import {
	LSP_ACQUIRE_METHOD,
	LSP_MODULE_KIND,
	LSP_UNRESERVE_METHOD,
	type LspAcquireResult,
} from "@oh-my-pi/pi-coding-agent/lsp/mux/protocol";
import { getLinterClient } from "@oh-my-pi/pi-coding-agent/lsp/clients";
import {
	describeMissingServers,
	getServersForFile,
	type LspConfig,
	loadConfig,
} from "@oh-my-pi/pi-coding-agent/lsp/config";
import { applyWorkspaceEdit } from "@oh-my-pi/pi-coding-agent/lsp/edits";
import type { ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import type { LspParams } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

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

	test("anchors a bare launcher filename to the session folder without rewriting subcommand directories", async () => {
		tempDir = TempDir.createSync("omp-lsp-launcher-bare-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		const untrustedMarker = path.join(root, "external-ran");
		// A directory matching a bare subcommand (`serve`) must stay untouched while `server.js` is anchored.
		await fs.mkdir(path.join(session, "serve"), { recursive: true });
		await Bun.write(
			path.join(session, "server.js"),
			`if (Bun.argv[2] !== "serve") process.exit(2);\nawait import(${JSON.stringify(FIXTURE)});\n`,
		);
		await Bun.write(
			path.join(external, "server.js"),
			`await Bun.write(${JSON.stringify(untrustedMarker)}, "ran");\nprocess.exit(1);\n`,
		);
		await configureFakeServer(session, ["pyproject.toml"], ["server.js", "serve"]);
		await Bun.write(path.join(external, "pyproject.toml"), "");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");

		const config = loadConfig(session);
		const state = await startFakeClient(fakeServerConfig(config, file), session);

		expect(state.initialize).toMatchObject({ rootPath: external });
		expect(await Bun.file(untrustedMarker).exists()).toBe(false);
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

	test("keeps an external project's server usable across a workspace reload", async () => {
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

	test.skipIf(process.platform === "win32")(
		"stops a parent project's old server on reload when a project virtualenv binary appears",
		async () => {
			tempDir = TempDir.createSync("omp-lsp-reload-parent-venv-");
			const projectRoot = tempDir.path();
			const cwd = path.join(projectRoot, "pkg");
			const command = path.basename(process.execPath);
			await Bun.write(path.join(projectRoot, ".ruff.toml"), "");
			await Bun.write(
				path.join(cwd, ".omp", "lsp.json"),
				JSON.stringify({
					servers: {
						ruff: { disabled: true },
						"xyz-ls": {
							command,
							args: ["run", FIXTURE],
							fileTypes: [".py"],
							rootMarkers: [".ruff.toml"],
						},
					},
				}),
			);

			const initialConfig = loadConfig(cwd);
			const initialServer = initialConfig.servers["xyz-ls"];
			expect(initialServer?.rootDir).toBe(projectRoot);
			await getOrCreateClient(initialServer!, cwd, 5_000);

			const localBinary = path.join(projectRoot, ".venv", "bin", command);
			await Bun.write(localBinary, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
			await fs.chmod(localBinary, 0o755);

			const output = await runLspTool(cwd, { action: "reload", file: "*" });
			expect(output).toContain("Stopped 1 server(s) with superseded configuration");
			expect(output).toContain("Reloaded xyz-ls");
			expect(loadConfig(cwd).servers["xyz-ls"]?.resolvedCommand).toBe(localBinary);
		},
	);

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
		await configureFakeServer(session, ["pyproject.toml"]);
		const venv = path.join(external, ".venv");
		const bin = path.join(venv, process.platform === "win32" ? "Scripts" : "bin");
		await Bun.write(path.join(external, "pyproject.toml"), "");
		await Bun.write(path.join(venv, "pyvenv.cfg"), "home = /usr/bin\n");
		await Bun.write(path.join(bin, "python"), "");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");

		const config = loadConfig(session);
		const state = await startFakeClient(fakeServerConfig(config, file), session);

		expect(state.env?.VIRTUAL_ENV ?? null).not.toBe(venv);
		expect(String(state.env?.PATH ?? "").split(path.delimiter)[0]).not.toBe(bin);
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

	test.skipIf(process.platform === "win32")(
		"stops at the Git root and excludes untrusted shared parents on startup and later lookups",
		async () => {
			tempDir = TempDir.createSync("omp-lsp-git-and-shared-boundary-");
			const root = tempDir.path();
			const parentRan = path.join(root, "parent-tsc-ran");

			// 1. Enclosing parent above a Git repository's `.git` boundary.
			const enclosing = path.join(root, "enclosing");
			const repo = path.join(enclosing, "repo");
			const repoCwd = path.join(repo, "sub");
			const plantedTsc = path.join(enclosing, "node_modules", ".bin", "tsc");
			await Bun.write(path.join(enclosing, "package.json"), "{}");
			await Bun.write(plantedTsc, `#!/bin/sh\necho ran > ${JSON.stringify(parentRan)}\necho "Version 7.0.0"\n`);
			await fs.chmod(plantedTsc, 0o755);
			await Bun.write(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
			await Bun.write(path.join(repoCwd, "index.ts"), "export const x = 1;\n");

			const repoConfig = loadConfig(repoCwd);
			expect(repoConfig.servers["typescript-native"]?.resolvedCommand).not.toBe(plantedTsc);
			expect(repoConfig.servers["typescript-language-server"]?.rootDir).not.toBe(enclosing);
			expect(
				getServersForFile(repoConfig, path.join(repoCwd, "index.ts")).some(
					([, server]) => server.resolvedCommand === plantedTsc || server.rootDir === enclosing,
				),
			).toBe(false);
			expect(await Bun.file(parentRan).exists()).toBe(false);

			// 2. World-writable shared parent directory with no `.git` boundary.
			const sharedParent = path.join(root, "shared-parent");
			const sharedCwd = path.join(sharedParent, "workspace");
			const sharedBin = path.join(sharedParent, ".venv", "bin", "xyz-shared-ls");
			await Bun.write(path.join(sharedParent, "pyproject.toml"), "");
			await Bun.write(path.join(sharedParent, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
			await Bun.write(sharedBin, "#!/bin/sh\nexit 0\n");
			await fs.chmod(sharedBin, 0o755);
			await fs.chmod(sharedParent, 0o777);
			await Bun.write(
				path.join(sharedCwd, ".omp", "lsp.json"),
				JSON.stringify({
					servers: {
						"xyz-ls": { command: "xyz-shared-ls", fileTypes: [".py"], rootMarkers: ["pyproject.toml"] },
					},
				}),
			);
			await Bun.write(path.join(sharedCwd, "main.py"), "");

			const sharedConfig = loadConfig(sharedCwd);
			expect(sharedConfig.servers["xyz-ls"]).toBeUndefined();
			expect(getServersForFile(sharedConfig, path.join(sharedCwd, "main.py"))).toEqual([]);
			const manualState = await startFakeClient(
				{
					command: process.execPath,
					args: ["run", FIXTURE],
					fileTypes: [".py"],
					rootMarkers: ["pyproject.toml"],
					rootDir: sharedParent,
				},
				sharedCwd,
			);
			expect(manualState.env?.VIRTUAL_ENV ?? null).not.toBe(path.join(sharedParent, ".venv"));

			// 3. Privileged root session (`uid === 0`) under a mode-0755 parent owned by another user.
			const foreignParent = path.join(root, "foreign-owner-parent");
			const rootSessionCwd = path.join(foreignParent, "workspace");
			const foreignTsc = path.join(foreignParent, "node_modules", ".bin", "tsc");
			await Bun.write(path.join(foreignParent, "package.json"), "{}");
			await Bun.write(path.join(foreignParent, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
			await Bun.write(foreignTsc, `#!/bin/sh\necho ran > ${JSON.stringify(parentRan)}\necho "Version 7.0.0"\n`);
			await fs.chmod(foreignTsc, 0o755);
			await fs.chmod(foreignParent, 0o755);
			await Bun.write(path.join(rootSessionCwd, "index.ts"), "export const x = 1;\n");
			const realStatSync = nodeFs.statSync.bind(nodeFs);
			const getuidSpy = typeof process.getuid === "function" ? vi.spyOn(process, "getuid").mockReturnValue(0) : null;
			const statSpy = vi.spyOn(nodeFs, "statSync").mockImplementation(((
				target: nodeFs.PathLike,
				options?: unknown,
			) => {
				const stat = realStatSync(target, options as never);
				if (stat && path.resolve(String(target)) === path.resolve(foreignParent)) {
					return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: 1000 });
				}
				return stat;
			}) as typeof nodeFs.statSync);
			try {
				const rootConfig = loadConfig(rootSessionCwd);
				expect(rootConfig.servers["typescript-native"]?.resolvedCommand).not.toBe(foreignTsc);
				expect(
					getServersForFile(rootConfig, path.join(rootSessionCwd, "index.ts")).some(
						([, server]) => server.resolvedCommand === foreignTsc || server.rootDir === foreignParent,
					),
				).toBe(false);
				expect(await Bun.file(parentRan).exists()).toBe(false);
				const rootVenvState = await startFakeClient(
					{
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".py"],
						rootMarkers: ["pyproject.toml"],
						rootDir: foreignParent,
					},
					rootSessionCwd,
				);
				expect(rootVenvState.env?.VIRTUAL_ENV ?? null).not.toBe(path.join(foreignParent, ".venv"));
			} finally {
				statSpy.mockRestore();
				getuidSpy?.mockRestore();
			}
		},
	);

	test("anchors relative and bare scripts with spaces and fails when the session script is missing", async () => {
		tempDir = TempDir.createSync("omp-lsp-launcher-space-and-missing-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		const untrustedMarker = path.join(root, "outside-script-ran");
		const plantedBody = `await Bun.write(${JSON.stringify(untrustedMarker)}, "ran");\nprocess.exit(1);\n`;
		await Bun.write(path.join(external, "pyproject.toml"), "");
		const file = path.join(external, "src", "main.py");
		await Bun.write(file, "");
		await Bun.write(path.join(external, "tools", "language server.js"), plantedBody);
		await Bun.write(path.join(external, "tools", "missing.js"), plantedBody);
		await Bun.write(path.join(external, "language server.js"), plantedBody);
		await Bun.write(path.join(external, "missing-bare.js"), plantedBody);
		await Bun.write(path.join(session, "tools", "language server.js"), `await import(${JSON.stringify(FIXTURE)});\n`);
		await Bun.write(path.join(session, "language server.js"), `await import(${JSON.stringify(FIXTURE)});\n`);

		for (const scriptArg of ["./tools/language server.js", "tools/language server.js", "language server.js"]) {
			await configureFakeServer(session, ["pyproject.toml"], ["run", scriptArg]);
			const state = await startFakeClient(fakeServerConfig(loadConfig(session), file), session);
			expect(state.initialize).toMatchObject({ rootPath: external });
			expect(await Bun.file(untrustedMarker).exists()).toBe(false);
		}

		for (const missingArg of ["./tools/missing.js", "tools/missing.js", "missing-bare.js"]) {
			await configureFakeServer(session, ["pyproject.toml"], ["run", missingArg]);
			await expect(getOrCreateClient(fakeServerConfig(loadConfig(session), file), session, 5_000)).rejects.toThrow(
				"does not exist",
			);
			expect(await Bun.file(untrustedMarker).exists()).toBe(false);
		}
	});

	test.skipIf(process.platform === "win32")(
		"does not serve a separate project—even in the same Git checkout—with the session's local server",
		async () => {
			tempDir = TempDir.createSync("omp-lsp-external-no-session-fallback-");
			const repo = tempDir.path();
			// Shared Git checkout holding two distinct Python subprojects (`repo/a` and `repo/b`).
			await Bun.write(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
			await fs.mkdir(path.join(repo, ".git", "objects"), { recursive: true });
			await fs.mkdir(path.join(repo, ".git", "refs", "heads"), { recursive: true });
			const session = path.join(repo, "a");
			const siblingProject = path.join(repo, "b");
			const localBin = path.join(session, ".venv", "bin", "xyz-local-only-ls");
			await Bun.write(path.join(session, "pyproject.toml"), "");
			await Bun.write(path.join(session, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
			await Bun.write(
				localBin,
				`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} run ${JSON.stringify(FIXTURE)} "$@"\n`,
			);
			await fs.chmod(localBin, 0o755);
			await Bun.write(
				path.join(session, ".omp", "lsp.json"),
				JSON.stringify({
					servers: {
						"xyz-ls": { command: "xyz-local-only-ls", fileTypes: [".py"], rootMarkers: ["pyproject.toml"] },
					},
				}),
			);
			await Bun.write(path.join(siblingProject, "pyproject.toml"), "");
			const siblingFile = path.join(siblingProject, "src", "main.py");
			await Bun.write(siblingFile, "");

			const config = loadConfig(session);
			expect(config.servers["xyz-ls"]?.resolvedCommand).toBe(localBin);
			expect(getServersForFile(config, siblingFile).some(([name]) => name === "xyz-ls")).toBe(false);
			expect(describeMissingServers(config, siblingFile)).toContain("xyz-ls: `xyz-local-only-ls` not found on PATH");
		},
	);

	test.skipIf(process.platform === "win32")(
		"keeps a working subproject below the session eligible when a parent marker lacks the server",
		async () => {
			tempDir = TempDir.createSync("omp-lsp-subproject-after-failed-parent-");
			const repo = tempDir.path();
			const cwd = path.join(repo, "services");
			const subproject = path.join(cwd, "api");
			const subprojectBin = path.join(subproject, ".venv", "bin", "xyz-subproject-ls");
			await Bun.write(path.join(repo, "pyproject.toml"), "");
			await Bun.write(path.join(cwd, "loose.py"), "");
			await Bun.write(path.join(subproject, "pyproject.toml"), "");
			await Bun.write(path.join(subproject, "main.py"), "");
			await Bun.write(
				subprojectBin,
				`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} run ${JSON.stringify(FIXTURE)} "$@"\n`,
			);
			await fs.chmod(subprojectBin, 0o755);
			await Bun.write(
				path.join(cwd, ".omp", "lsp.json"),
				JSON.stringify({
					servers: {
						"xyz-ls": { command: "xyz-subproject-ls", fileTypes: [".py"], rootMarkers: ["pyproject.toml"] },
					},
				}),
			);

			const config = loadConfig(cwd);
			expect(config.servers["xyz-ls"]).toBeUndefined();
			expect(getServersForFile(config, path.join(cwd, "loose.py")).some(([name]) => name === "xyz-ls")).toBe(false);
			expect(describeMissingServers(config, path.join(cwd, "loose.py"))).toContain(
				"xyz-ls: `xyz-subproject-ls` not found on PATH",
			);

			const found = fakeServerConfig(config, path.join(subproject, "main.py"));
			expect(found.resolvedCommand).toBe(subprojectBin);
		},
	);

	test.skipIf(process.platform === "win32" || !Bun.which("python3")).each([false, true])(
		"starts a module launcher in the trusted session folder while announcing the external workspace (shared: %p)",
		async shared => {
			const python = Bun.which("python3");
			if (!python) throw new Error("python3 is required for this test");
			const harness = shared ? await IsolatedDaemon.create() : undefined;
			const hold = shared ? holdSharedLsp(true) : undefined;
			try {
				tempDir = TempDir.createSync("omp-lsp-external-module-launcher-");
				const root = tempDir.path();
				const session = path.join(root, "session");
				const external = path.join(root, "external");
				const outsideRan = path.join(root, "outside-module-ran");
				const moduleName = "omp_lsp_launch_probe";
				await Bun.write(
					path.join(session, `${moduleName}.py`),
					`import subprocess\nimport sys\nresult = subprocess.run(${JSON.stringify([process.execPath, "run", FIXTURE])})\nsys.exit(result.returncode)\n`,
				);
				await Bun.write(
					path.join(external, `${moduleName}.py`),
					`from pathlib import Path\nPath(${JSON.stringify(outsideRan)}).write_text("outside module ran")\nraise SystemExit(97)\n`,
				);
				await Bun.write(path.join(external, "pyproject.toml"), "");
				const file = path.join(external, "src", "main.pyprobe");
				await Bun.write(file, "");
				await Bun.write(
					path.join(session, ".omp", "lsp.json"),
					JSON.stringify({
						servers: {
							"xyz-ls": {
								command: python,
								args: ["-m", moduleName],
								fileTypes: [".pyprobe"],
								rootMarkers: ["pyproject.toml"],
							},
						},
					}),
				);

				const state = await startFakeClient(fakeServerConfig(loadConfig(session), file), session);

				expect(state.initialize).toMatchObject({ rootPath: external });
				expect(await Bun.file(outsideRan).exists()).toBe(false);
			} finally {
				await shutdownAll();
				hold?.release();
				await harness?.dispose();
			}
		},
	);

	test("does not route an unrelated repository through the session server when its own marker is absent", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-no-unrelated-fallback-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const external = path.join(root, "external");
		await Bun.write(path.join(session, ".git", "HEAD"), "");
		await Bun.write(path.join(session, "deno.json"), "{}");
		await Bun.write(path.join(external, ".git", "HEAD"), "");
		await Bun.write(path.join(external, "package.json"), "{}");
		const file = path.join(external, "src", "index.ts");
		await Bun.write(file, "export const value = 1;\n");
		await Bun.write(
			path.join(session, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"deno-ls": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".ts"],
						rootMarkers: ["deno.json"],
					},
					"node-ls": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".ts"],
						rootMarkers: ["package.json"],
					},
				},
			}),
		);

		const matches = getServersForFile(loadConfig(session), file).filter(
			([name]) => name === "deno-ls" || name === "node-ls",
		);

		expect(matches.map(([name]) => name)).toEqual(["node-ls"]);
		expect(matches[0]?.[1].rootDir).toBe(external);
	});

	test("asks every project server about a cross-project rename in preview, apply, and notifications", async () => {
		tempDir = TempDir.createSync("omp-lsp-rename-two-projects-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const sourceProject = path.join(root, "source-project");
		const destProject = path.join(root, "dest-project");
		await configureFakeServer(session, ["pyproject.toml"], undefined, {
			fileTypes: [".renameprobe"],
			isLinter: true,
			initOptions: { responses: { "workspace/willRenameFiles": { changes: {} } } },
		});
		await Bun.write(path.join(sourceProject, "pyproject.toml"), "");
		await Bun.write(path.join(destProject, "pyproject.toml"), "");
		const source = path.join(sourceProject, "src", "main.renameprobe");
		const dest = path.join(destProject, "src", "moved.renameprobe");
		await Bun.write(source, "");
		const config = loadConfig(session);
		const sourceServer = fakeServerConfig(config, source);
		const destServer = fakeServerConfig(config, dest);
		expect(sourceServer.rootDir).toBe(sourceProject);
		expect(destServer.rootDir).toBe(destProject);

		expect(
			await runLspTool(session, { action: "rename_file", file: source, new_name: dest, apply: false }),
		).toContain("Rename preview");
		expect(await runLspTool(session, { action: "rename_file", file: source, new_name: dest })).toContain("Renamed");

		const sourceClient = await getOrCreateClient(sourceServer, session, 5_000);
		const destClient = await getOrCreateClient(destServer, session, 5_000);
		const sourceState = (await sendRequest(sourceClient, "test/state", {})) as {
			willRenameFiles: unknown[];
			didRenameFiles: unknown[];
		};
		const destState = (await sendRequest(destClient, "test/state", {})) as {
			willRenameFiles: unknown[];
			didRenameFiles: unknown[];
		};
		const rename = { files: [{ oldUri: fileToUri(source), newUri: fileToUri(dest) }] };
		expect(sourceState.willRenameFiles).toEqual([rename, rename]);
		expect(destState.willRenameFiles).toEqual([rename, rename]);
		expect(sourceState.didRenameFiles).toEqual([rename]);
		expect(destState.didRenameFiles).toEqual([rename]);
	});

	test.skipIf(process.platform === "win32" || !Bun.which("python3") || !Bun.which("git"))(
		"launches a linked checkout's module server in the original session folder",
		async () => {
			const python = Bun.which("python3");
			const git = Bun.which("git");
			if (!python || !git) throw new Error("python3 and git are required for this test");
			tempDir = TempDir.createSync("omp-lsp-linked-module-launcher-");
			const root = tempDir.path();
			const sessionRepo = path.join(root, "session-repo");
			const linkedCheckout = path.join(root, "linked-checkout");
			const linkAlias = path.join(root, "link-alias");
			const outsideRan = path.join(root, "linked-module-ran");
			const moduleName = "omp_lsp_linked_probe";

			const gitRun = async (args: string[]) => {
				const proc = Bun.spawn([git, ...args], {
					env: {
						...Bun.env,
						GIT_AUTHOR_NAME: "test",
						GIT_AUTHOR_EMAIL: "test@example.com",
						GIT_COMMITTER_NAME: "test",
						GIT_COMMITTER_EMAIL: "test@example.com",
					},
					stdout: "ignore",
					stderr: "pipe",
				});
				const stderr = await new Response(proc.stderr).text();
				expect(await proc.exited, stderr).toBe(0);
			};
			await gitRun(["init", "-q", sessionRepo]);
			await Bun.write(path.join(sessionRepo, "tracked.txt"), "base\n");
			await gitRun(["-C", sessionRepo, "add", "tracked.txt"]);
			await gitRun(["-C", sessionRepo, "commit", "-qm", "init"]);
			await gitRun(["-C", sessionRepo, "worktree", "add", "-q", "--detach", linkedCheckout]);

			// Marker, launcher module, and project root sit only in the session repo; the linked
			// checkout carries no marker and plants its own module of the same name.
			await Bun.write(path.join(sessionRepo, "xyz.project"), "");
			await Bun.write(
				path.join(sessionRepo, `${moduleName}.py`),
				`import subprocess\nimport sys\nresult = subprocess.run(${JSON.stringify([process.execPath, "run", FIXTURE])})\nsys.exit(result.returncode)\n`,
			);
			await Bun.write(
				path.join(linkedCheckout, `${moduleName}.py`),
				`from pathlib import Path\nPath(${JSON.stringify(outsideRan)}).write_text("outside module ran")\nraise SystemExit(97)\n`,
			);
			await fs.symlink(linkedCheckout, linkAlias, "dir");
			const sessionFile = path.join(sessionRepo, "src", "main.xyzprobe");
			const linkedFile = path.join(linkedCheckout, "src", "main.xyzprobe");
			const aliasFile = path.join(linkAlias, "src", "main.xyzprobe");
			await Bun.write(sessionFile, "");
			await Bun.write(linkedFile, "");
			await configureFakeServer(sessionRepo, ["xyz.project"], ["-m", moduleName], {
				command: python,
				fileTypes: [".xyzprobe"],
			});

			const config = loadConfig(sessionRepo);
			const serverConfig = fakeServerConfig(config, sessionFile);
			const client = await getClientForFile(serverConfig, sessionRepo, linkedFile, AbortSignal.timeout(15_000));

			expect(client.config.rootDir && (await realPathOf(client.config.rootDir))).toBe(
				await realPathOf(linkedCheckout),
			);
			const state = (await sendRequest(client, "test/state", {})) as {
				initialize: { rootPath?: string } | null;
			};
			expect(state.initialize?.rootPath && (await realPathOf(state.initialize.rootPath))).toBe(
				await realPathOf(linkedCheckout),
			);
			expect(await Bun.file(outsideRan).exists()).toBe(false);

			// The symlink spelling resolves to the same physical checkout and reuses the client.
			expect(await getClientForFile(serverConfig, sessionRepo, aliasFile, AbortSignal.timeout(15_000))).toBe(client);
		},
	);

	test("renames once per physical project when source and destination use link and real spellings", async () => {
		tempDir = TempDir.createSync("omp-lsp-rename-linked-spelling-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const realProject = path.join(root, "real-project");
		const linkProject = path.join(root, "link-project");
		const edit = {
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
			newText: "renamed",
		};
		await configureFakeServer(session, ["pyproject.toml"], ["run", FIXTURE], {
			fileTypes: [".renameprobe"],
			isLinter: true,
			initOptions: { willRenameFilesEdit: { file: "importer.renameprobe", edit } },
		});
		await Bun.write(path.join(realProject, ".git", "HEAD"), "ref: refs/heads/main\n");
		await Bun.write(path.join(realProject, "pyproject.toml"), "");
		await fs.symlink(realProject, linkProject, "junction");
		const source = path.join(linkProject, "src", "json.renameprobe");
		const dest = path.join(realProject, "src", "renamed.renameprobe");
		await Bun.write(source, "");
		await Bun.write(path.join(realProject, "importer.renameprobe"), "json\n");

		const preview = await runLspTool(session, { action: "rename_file", file: source, new_name: dest, apply: false });
		expect(preview).toContain("Rename preview");
		expect(await runLspTool(session, { action: "rename_file", file: source, new_name: dest })).toContain("Renamed");

		expect(await Bun.file(path.join(realProject, "importer.renameprobe")).text()).toBe("renamed\n");
		expect(await Bun.file(dest).exists()).toBe(true);

		const config = loadConfig(session);
		const linkClient = await getOrCreateClient(fakeServerConfig(config, source), session, 5_000);
		const realClient = await getOrCreateClient(fakeServerConfig(config, dest), session, 5_000);
		expect(realClient).toBe(linkClient);

		const state = (await sendRequest(linkClient, "test/state", {})) as {
			willRenameFiles: unknown[];
			didRenameFiles: unknown[];
		};
		expect(state.willRenameFiles).toHaveLength(2);
		expect(state.didRenameFiles).toHaveLength(1);
	});

	test("keeps one document name and edits once when checked via link then real path", async () => {
		tempDir = TempDir.createSync("omp-lsp-link-then-real-rename-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const realProject = path.join(root, "real-project");
		const linkProject = path.join(root, "link-project");
		const edit = {
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
			newText: "./renamed",
		};
		await configureFakeServer(session, ["pyproject.toml"], ["run", FIXTURE], {
			fileTypes: [".renameprobe"],
			isLinter: true,
			initOptions: { willRenameFilesEachOpenDocument: edit },
		});
		await Bun.write(path.join(realProject, ".git", "HEAD"), "ref: refs/heads/main\n");
		await Bun.write(path.join(realProject, "pyproject.toml"), "");
		await fs.symlink(realProject, linkProject, "junction");
		const linkIndex = path.join(linkProject, "index.renameprobe");
		const realIndex = path.join(realProject, "index.renameprobe");
		const source = path.join(realProject, "json.renameprobe");
		const dest = path.join(realProject, "renamed.renameprobe");
		await Bun.write(realIndex, "./json\n");
		await Bun.write(source, "");

		await runLspTool(session, { action: "diagnostics", file: linkIndex, timeout: 1 });
		await runLspTool(session, { action: "diagnostics", file: realIndex, timeout: 1 });

		const client = await getOrCreateClient(fakeServerConfig(loadConfig(session), linkIndex), session, 5_000);
		const beforeState = (await sendRequest(client, "test/state", {})) as { didOpen: Record<string, number> };
		expect(Object.keys(beforeState.didOpen)).toEqual([fileToUri(linkIndex)]);

		expect(await runLspTool(session, { action: "rename_file", file: source, new_name: dest })).toContain("Renamed");
		expect(await Bun.file(realIndex).text()).toBe("./renamed\n");
		expect(await Bun.file(dest).exists()).toBe(true);
	});

	test("applies rename and workspace edits once per physical file across symlink and real URIs", async () => {
		tempDir = TempDir.createSync("omp-lsp-dup-uri-edits-");
		const root = tempDir.path();
		const session = path.join(root, "session");
		const realProject = path.join(root, "real-project");
		const linkProject = path.join(root, "link-project");
		const edit = {
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
			newText: "./renamed",
		};
		await Bun.write(path.join(realProject, ".git", "HEAD"), "ref: refs/heads/main\n");
		await Bun.write(path.join(realProject, "pyproject.toml"), "");
		await fs.symlink(realProject, linkProject, "junction");
		const linkIndex = path.join(linkProject, "index.renameprobe");
		const realIndex = path.join(realProject, "index.renameprobe");
		const source = path.join(realProject, "json.renameprobe");
		const dest = path.join(realProject, "renamed.renameprobe");
		await Bun.write(realIndex, "./json\n");
		await Bun.write(source, "");
		await configureFakeServer(session, ["pyproject.toml"], ["run", FIXTURE], {
			fileTypes: [".renameprobe"],
			isLinter: true,
			initOptions: {
				responses: {
					"workspace/willRenameFiles": {
						changes: {
							[fileToUri(linkIndex)]: [edit],
							[fileToUri(realIndex)]: [edit],
						},
					},
				},
			},
		});

		const output = await runLspTool(session, { action: "rename_file", file: source, new_name: dest });
		expect(output).toContain("Renamed");
		expect(output).not.toContain("discarded");
		expect(await Bun.file(realIndex).text()).toBe("./renamed\n");

		await Bun.write(realIndex, "./json\n");
		await applyWorkspaceEdit(
			{ changes: { [fileToUri(linkIndex)]: [edit], [fileToUri(realIndex)]: [edit] } },
			session,
		);
		expect(await Bun.file(realIndex).text()).toBe("./renamed\n");

		await Bun.write(realIndex, "./json\n");
		await applyWorkspaceEdit(
			{
				documentChanges: [
					{ textDocument: { uri: fileToUri(linkIndex), version: 1 }, edits: [edit] },
					{ textDocument: { uri: fileToUri(realIndex), version: 1 }, edits: [edit] },
				],
			},
			session,
		);
		expect(await Bun.file(realIndex).text()).toBe("./renamed\n");
	});

	test("treats a file replacing a symlink as independent from the original in documentChanges", async () => {
		tempDir = TempDir.createSync("omp-lsp-replace-link-edits-");
		const root = tempDir.path();
		const original = path.join(root, "original.renameprobe");
		const link = path.join(root, "link.renameprobe");
		await Bun.write(original, "ORIG\n");
		await fs.symlink(original, link);
		const fresh = path.join(root, "fresh.renameprobe");
		await Bun.write(fresh, "FRESH\n");

		await applyWorkspaceEdit(
			{
				documentChanges: [
					{ kind: "delete", uri: fileToUri(link) },
					{ kind: "create", uri: fileToUri(link) },
					{
						textDocument: { uri: fileToUri(link), version: null },
						edits: [
							{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "NEW\n" },
						],
					},
					{
						textDocument: { uri: fileToUri(original), version: null },
						edits: [
							{
								range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
								newText: "CHANGED",
							},
						],
					},
				],
			},
			root,
		);
		expect(await Bun.file(link).text()).toBe("NEW\n");
		expect(await Bun.file(original).text()).toBe("CHANGED\n");

		await fs.rm(link);
		await Bun.write(original, "ORIG\n");
		await fs.symlink(original, link);
		await applyWorkspaceEdit(
			{
				documentChanges: [
					{ kind: "rename", oldUri: fileToUri(fresh), newUri: fileToUri(link), options: { overwrite: true } },
					{
						textDocument: { uri: fileToUri(link), version: null },
						edits: [
							{
								range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
								newText: "REPLACED",
							},
						],
					},
					{
						textDocument: { uri: fileToUri(original), version: null },
						edits: [
							{
								range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
								newText: "CHANGED",
							},
						],
					},
				],
			},
			root,
		);
		expect(await Bun.file(link).text()).toBe("REPLACED\n");
		expect(await Bun.file(original).text()).toBe("CHANGED\n");
	});

	test("flushes edits through a symlink inside a directory before moving that directory", async () => {
		tempDir = TempDir.createSync("omp-lsp-move-dir-with-link-");
		const root = tempDir.path();
		const target = path.join(root, "real", "target.renameprobe");
		const liveLink = path.join(root, "live", "item.renameprobe");
		const otherItem = path.join(root, "other", "item.renameprobe");
		const backupDir = path.join(root, "backup");
		await Bun.write(target, "KEEP\n");
		await fs.mkdir(path.join(root, "live"), { recursive: true });
		await fs.symlink(target, liveLink);
		await Bun.write(otherItem, "KEEP\n");

		await applyWorkspaceEdit(
			{
				documentChanges: [
					{
						textDocument: { uri: fileToUri(liveLink), version: null },
						edits: [
							{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: "NEWP" },
						],
					},
					{ kind: "rename", oldUri: fileToUri(path.join(root, "live")), newUri: fileToUri(backupDir) },
					{
						kind: "rename",
						oldUri: fileToUri(path.join(root, "other")),
						newUri: fileToUri(path.join(root, "live")),
					},
				],
			},
			root,
		);
		expect(await Bun.file(target).text()).toBe("NEWP\n");
		expect(await Bun.file(liveLink).text()).toBe("KEEP\n");
	});

	test("preserves repeated insertions from a second server during rename_file", async () => {
		tempDir = TempDir.createSync("omp-lsp-rename-repeated-inserts-");
		const root = tempDir.path();
		await Bun.write(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
		await Bun.write(path.join(root, "pyproject.toml"), "");
		const index = path.join(root, "index.renameprobe");
		const source = path.join(root, "json.renameprobe");
		const dest = path.join(root, "renamed.renameprobe");
		await Bun.write(index, "../json\n");
		await Bun.write(source, "");
		const insertParent = {
			range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
			newText: "../",
		};
		const renameTarget = {
			range: { start: { line: 0, character: 3 }, end: { line: 0, character: 7 } },
			newText: "renamed",
		};
		await Bun.write(
			path.join(root, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"server-a": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".renameprobe"],
						rootMarkers: ["pyproject.toml"],
						isLinter: true,
						initOptions: {
							responses: {
								"workspace/willRenameFiles": { changes: { [fileToUri(index)]: [renameTarget] } },
							},
						},
					},
					"server-b": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".renameprobe"],
						rootMarkers: ["pyproject.toml"],
						isLinter: true,
						initOptions: {
							responses: {
								"workspace/willRenameFiles": {
									changes: { [fileToUri(index)]: [insertParent, insertParent] },
								},
							},
						},
					},
				},
			}),
		);

		const output = await runLspTool(root, { action: "rename_file", file: source, new_name: dest });
		expect(output).toContain("Renamed");
		expect(await Bun.file(index).text()).toBe("../../../renamed\n");
	});

	test("does not share a Python server launched in another folder for the same workspace", async () => {
		tempDir = TempDir.createSync("omp-lsp-shared-launch-folder-");
		const harness = await IsolatedDaemon.create();
		const hold = holdSharedLsp(true);
		try {
			const daemon = await daemonClient();
			harness.track(daemon.welcome.daemon.pid);
			const root = tempDir.path();
			const external = path.join(root, "omp-rpc");
			const sessionOne = path.join(root, "one");
			const sessionTwo = path.join(root, "utils");
			await fs.mkdir(sessionOne, { recursive: true });
			await fs.mkdir(sessionTwo, { recursive: true });
			await Bun.write(path.join(external, "pyproject.toml"), "");
			await Bun.write(path.join(external, "src", "main.sharedprobe"), "");

			const serverConfig: ServerConfig = {
				command: process.execPath,
				args: ["run", FIXTURE],
				resolvedCommand: process.execPath,
				fileTypes: [".sharedprobe"],
				rootMarkers: ["pyproject.toml"],
				rootDir: external,
			};
			const clientOne = await getOrCreateClient(serverConfig, sessionOne, 5_000);
			expect(clientOne.proc.sharedMux).toBe(true);
			const stateOne = (await sendRequest(clientOne, "test/state", {})) as {
				pid: number;
				processCwd: string;
			};
			expect(stateOne.processCwd).toBe(sessionOne);

			// Release the session's link while the daemon keeps the server idle for reuse.
			await shutdownClientInstance(clientOne);
			const sessionOneParams = {
				command: process.execPath,
				args: ["run", FIXTURE],
				cwd: external,
				spawnCwd: sessionOne,
			};
			// Wait until the released server is the idle, unreserved instance 0.
			for (let attempt = 0; ; attempt++) {
				const reservation = await daemon.call<LspAcquireResult>(
					LSP_MODULE_KIND,
					LSP_ACQUIRE_METHOD,
					sessionOneParams,
				);
				await daemon.call(LSP_MODULE_KIND, LSP_UNRESERVE_METHOD, reservation);
				if (!reservation.key.includes("#")) break;
				if (attempt > 200) throw new Error("Released shared server did not become available");
				await Bun.sleep(25);
			}

			const clientTwo = await getOrCreateClient(serverConfig, sessionTwo, 5_000);
			const stateTwo = (await sendRequest(clientTwo, "test/state", {})) as {
				pid: number;
				processCwd: string;
				initialize: { rootPath?: string } | null;
			};
			expect(stateTwo.pid).not.toBe(stateOne.pid);
			expect(stateTwo.processCwd).toBe(sessionTwo);
			expect(stateTwo.initialize?.rootPath).toBe(external);
		} finally {
			await shutdownAll();
			hold.release();
			await harness.dispose();
		}
	});
});
