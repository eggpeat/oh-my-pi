// A server whose root marker sits below the session cwd (a monorepo package)
// serves files under that marker instead of reporting "no language server".
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import {
	foreignCheckout,
	getOrCreateClient,
	notifyWorkspaceWatchedFiles,
	sendRequest,
	shutdownAll,
} from "@oh-my-pi/pi-coding-agent/lsp/client";
import {
	configCache,
	describeMissingServers,
	getServersForFile,
	loadConfig,
} from "@oh-my-pi/pi-coding-agent/lsp/config";
import { reloadServer } from "@oh-my-pi/pi-coding-agent/lsp/servers";
import { FileChangeType, type ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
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
	env: { VIRTUAL_ENV: string | null; PATH: string | null };
	watchedFileChanges?: Array<{ uri: string; type: number }>;
	processCwd: string;
}

/** Start the fake server and return the launch and initialization details it recorded. */
async function startFakeClient(serverConfig: ServerConfig, sessionCwd: string): Promise<FakeState> {
	const client = await getOrCreateClient(serverConfig, sessionCwd, 5_000);
	return (await sendRequest(client, "test/state", {})) as FakeState;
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

	test("starts a server in the project root above the session cwd", async () => {
		tempDir = TempDir.createSync("omp-lsp-ancestor-root-");
		const projectRoot = tempDir.path();
		const cwd = path.join(projectRoot, "pkg");
		await Bun.write(path.join(projectRoot, "pyproject.toml"), "");
		await Bun.write(path.join(projectRoot, ".venv", "pyvenv.cfg"), "");
		await Bun.write(
			path.join(cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"xyz-ls": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".py"],
						rootMarkers: ["pyproject.toml"],
					},
				},
			}),
		);
		const file = path.join(cwd, "example.py");
		await Bun.write(file, "");

		const config = loadConfig(cwd);
		const selected = getServersForFile(config, file).find(([name]) => name === "xyz-ls");
		expect(selected).toBeDefined();
		const state = await startFakeClient(selected![1], cwd);

		expect(state.processCwd).toBe(projectRoot);
		expect(state.initialize).toMatchObject({ rootUri: fileToUri(projectRoot), rootPath: projectRoot });
		expect(state.initialize?.workspaceFolders?.[0]?.uri).toBe(fileToUri(projectRoot));
		expect(state.env.VIRTUAL_ENV).toBe(path.join(projectRoot, ".venv"));
	});

	test("honors lsp.localBinaries for a parent-only virtualenv and isolates clients by policy", async () => {
		tempDir = TempDir.createSync("omp-lsp-ancestor-venv-policy-");
		const projectRoot = tempDir.path();
		const cwd = path.join(projectRoot, "pkg");
		await Bun.write(path.join(projectRoot, "pyproject.toml"), "");
		await Bun.write(path.join(projectRoot, ".venv", "pyvenv.cfg"), "");
		await Bun.write(
			path.join(cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"xyz-ls": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".py"],
						rootMarkers: ["pyproject.toml"],
					},
				},
			}),
		);
		const file = path.join(cwd, "example.py");
		await Bun.write(file, "");
		const venv = path.join(projectRoot, ".venv");
		const venvBin = path.join(venv, process.platform === "win32" ? "Scripts" : "bin");

		const pathOnly = loadConfig(cwd, { projectConfig: true, localBinaries: false });
		const selected = getServersForFile(pathOnly, file).find(([name]) => name === "xyz-ls");
		expect(selected).toBeDefined();
		const state = await startFakeClient(selected![1], cwd);
		expect(state.env.VIRTUAL_ENV).not.toBe(venv);
		expect(String(state.env.PATH).split(path.delimiter)[0]).not.toBe(venvBin);

		const trusted = loadConfig(cwd, { projectConfig: true, localBinaries: true });
		const trustedSelected = getServersForFile(trusted, file).find(([name]) => name === "xyz-ls");
		expect(trustedSelected).toBeDefined();
		const trustedState = await startFakeClient(trustedSelected![1], cwd);
		expect(trustedState.env.VIRTUAL_ENV).toBe(venv);
	});

	test("starts files outside the session folder in their own project roots", async () => {
		tempDir = TempDir.createSync("omp-lsp-outside-roots-");
		const root = tempDir.path();
		const rpc = path.join(root, "rpc");
		const cwd = path.join(rpc, "src", "o");
		const agent = path.join(root, "agent");
		const inside = path.join(cwd, "client.xyz");
		const rpcFile = path.join(rpc, "tests", "test_client.xyz");
		const agentFile = path.join(agent, "agent.xyz");
		await Bun.write(path.join(rpc, "pyproject.toml"), "");
		await Bun.write(path.join(agent, "pyproject.toml"), "");
		await Bun.write(
			path.join(cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"xyz-ls": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".xyz"],
						rootMarkers: ["pyproject.toml"],
					},
				},
			}),
		);
		await Bun.write(inside, "");
		await Bun.write(rpcFile, "");
		await Bun.write(agentFile, "");

		const config = loadConfig(cwd);
		const insideServer = getServersForFile(config, inside).find(([name]) => name === "xyz-ls");
		expect(insideServer?.[1].rootDir).toBe(rpc);

		const rpcServers = getServersForFile(config, rpcFile);
		expect(rpcServers.map(([name]) => name)).toEqual(["xyz-ls"]);
		expect(rpcServers[0]?.[1].rootDir).toBe(rpc);
		const rpcState = await startFakeClient(rpcServers[0]![1], cwd);
		expect(rpcState.processCwd).toBe(rpc);
		expect(rpcState.initialize?.rootPath).toBe(rpc);

		const agentServers = getServersForFile(config, agentFile);
		expect(agentServers.map(([name]) => name)).toEqual(["xyz-ls"]);
		expect(agentServers[0]?.[1].rootDir).toBe(agent);
		const agentState = await startFakeClient(agentServers[0]![1], cwd);
		expect(agentState.processCwd).toBe(cwd);
		expect(agentState.initialize?.rootPath).toBe(agent);
	});

	test("does not load startup code from an outside project", async () => {
		tempDir = TempDir.createSync("omp-lsp-outside-startup-");
		const root = tempDir.path();
		const cwd = path.join(root, "session");
		const agent = path.join(root, "agent");
		const file = path.join(agent, "agent.py");
		const marker = path.join(agent, "outside-startup-ran");
		await Bun.write(
			path.join(cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"xyz-ls": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".py"],
						rootMarkers: ["pyproject.toml"],
					},
				},
			}),
		);
		await Bun.write(path.join(agent, "pyproject.toml"), "");
		await Bun.write(path.join(agent, "bunfig.toml"), '[run]\npreload = ["./outside-preload.ts"]\n');
		await Bun.write(path.join(agent, "outside-preload.ts"), `await Bun.write(${JSON.stringify(marker)}, "ran");\n`);
		await Bun.write(file, "");

		const config = loadConfig(cwd);
		const selected = getServersForFile(config, file).find(([name]) => name === "xyz-ls");
		expect(selected?.[1].rootDir).toBe(agent);
		const state = await startFakeClient(selected![1], cwd);
		expect(state.processCwd).toBe(cwd);
		expect(state.initialize?.rootPath).toBe(agent);
		expect(await Bun.file(marker).exists()).toBe(false);
	});

	test.skipIf(process.platform === "win32")("uses cwd for an untrusted parent", async () => {
		tempDir = TempDir.createSync("omp-lsp-untrusted-parent-");
		const projectRoot = tempDir.path();
		const cwd = path.join(projectRoot, "pkg");
		const file = path.join(cwd, "example.py");
		await Bun.write(path.join(projectRoot, "pyproject.toml"), "");
		await Bun.write(path.join(projectRoot, ".venv", "pyvenv.cfg"), "");
		await Bun.write(
			path.join(cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"xyz-ls": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".py"],
						rootMarkers: ["pyproject.toml"],
					},
				},
			}),
		);
		await Bun.write(file, "");
		await fs.chmod(projectRoot, 0o777);

		try {
			const config = loadConfig(cwd);
			const selected = getServersForFile(config, file).find(([name]) => name === "xyz-ls");
			expect(selected).toBeDefined();
			expect(selected?.[1].rootDir).toBeUndefined();
			const state = await startFakeClient(selected![1], cwd);
			expect(state.processCwd).toBe(cwd);
			expect(state.initialize?.rootPath).toBe(cwd);
			expect(state.env.VIRTUAL_ENV).not.toBe(path.join(projectRoot, ".venv"));
		} finally {
			await fs.chmod(projectRoot, 0o700);
		}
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

	test("uses an outside package's own root even when the server matched the session cwd at startup", async () => {
		tempDir = TempDir.createSync("omp-lsp-startup-outside-");
		const root = tempDir.path();
		const cwd = path.join(root, "packages", "coding-agent");
		const utils = path.join(root, "packages", "utils");
		const utilsFile = path.join(utils, "src", "index.xyz");
		const localOnly = path.join(cwd, "node_modules", ".bin", "only-local-ls");
		await Bun.write(path.join(cwd, "package.json"), "{}");
		await Bun.write(path.join(utils, "package.json"), "{}");
		await Bun.write(utilsFile, "");
		await Bun.write(localOnly, "#!/bin/sh\nexit 0\n");
		await fs.chmod(localOnly, 0o755);
		await Bun.write(
			path.join(cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"xyz-ls": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".xyz"],
						rootMarkers: ["package.json"],
					},
					"local-ls": {
						command: "only-local-ls",
						fileTypes: [".xyz"],
						rootMarkers: ["package.json"],
					},
				},
			}),
		);

		const config = loadConfig(cwd);
		expect(config.servers["xyz-ls"]).toBeDefined();
		expect(config.servers["local-ls"]).toBeDefined();

		const externalServers = getServersForFile(config, utilsFile);
		expect(externalServers.map(([name]) => name)).toEqual(["xyz-ls"]);
		expect(externalServers[0]?.[1].rootDir).toBe(utils);
		const state = await startFakeClient(externalServers[0]![1], cwd);
		expect(state.initialize?.rootPath).toBe(utils);
	});

	test("delivers watched changes, checkout checks, and rust-analyzer reload against the announced root", async () => {
		tempDir = TempDir.createSync("omp-lsp-announced-root-ops-");
		const root = tempDir.path();
		const projectRoot = path.join(root, "crates", "natives");
		const cwd = path.join(projectRoot, "src");
		const siblingManifest = path.join(projectRoot, "Cargo.toml");
		const insideFile = path.join(cwd, "vcs.rs");
		const separateRepo = path.join(root, "separate");
		const separateFile = path.join(separateRepo, "main.rs");
		const wrapper = path.join(root, "bin", "rust-analyzer");
		await fs.mkdir(path.join(projectRoot, ".git"), { recursive: true });
		await fs.mkdir(path.join(separateRepo, ".git"), { recursive: true });
		await Bun.write(siblingManifest, '[package]\nname = "natives"\n');
		await Bun.write(insideFile, "");
		await Bun.write(path.join(separateRepo, "Cargo.toml"), '[package]\nname = "separate"\n');
		await Bun.write(separateFile, "");
		await Bun.write(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} run ${JSON.stringify(FIXTURE)}\n`);
		await fs.chmod(wrapper, 0o755);
		await Bun.write(
			path.join(cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"rust-analyzer": {
						command: wrapper,
						fileTypes: [".rs"],
						rootMarkers: ["Cargo.toml"],
						initOptions: { responses: { "rust-analyzer/reloadWorkspace": null } },
					},
				},
			}),
		);

		const config = loadConfig(cwd);
		const selected = getServersForFile(config, insideFile).find(([name]) => name === "rust-analyzer");
		expect(selected?.[1].rootDir).toBe(projectRoot);
		const client = await getOrCreateClient(selected![1], cwd, 5_000);
		expect(await client.cargoManifests).toContain("Cargo.toml");

		await notifyWorkspaceWatchedFiles(cwd, [
			{ filePath: insideFile, type: FileChangeType.Changed },
			{ filePath: siblingManifest, type: FileChangeType.Changed },
		]);
		const state = (await sendRequest(client, "test/state", {})) as FakeState;
		expect(state.watchedFileChanges).toEqual([
			{ uri: fileToUri(insideFile), type: FileChangeType.Changed },
			{ uri: fileToUri(siblingManifest), type: FileChangeType.Changed },
		]);

		const separateSelected = getServersForFile(config, separateFile).find(([name]) => name === "rust-analyzer");
		expect(separateSelected?.[1].rootDir).toBe(separateRepo);
		const separateClient = await getOrCreateClient(separateSelected![1], cwd, 5_000);
		expect(await foreignCheckout(separateClient, separateFile)).toBeUndefined();

		expect(await reloadServer(client, "rust-analyzer")).toBe("Reloaded rust-analyzer");
		await Bun.write(path.join(projectRoot, "sub", "Cargo.toml"), '[package]\nname = "sub"\n');
		expect(await reloadServer(client, "rust-analyzer")).toBe("Restarted rust-analyzer");
	});

	test("keeps a shared trusted parent's local server for sibling files outside cwd", async () => {
		tempDir = TempDir.createSync("omp-lsp-shared-parent-local-");
		const projectRoot = tempDir.path();
		const cwd = path.join(projectRoot, "scripts", "session-stats");
		const insideFile = path.join(cwd, "audit.xyz");
		const siblingFile = path.join(projectRoot, "scripts", "setup.xyz");
		const otherProject = path.join(projectRoot, "packages", "other");
		const otherFile = path.join(otherProject, "index.xyz");
		const parentBin = path.join(projectRoot, "node_modules", ".bin", "only-local-ls");
		const otherBin = path.join(otherProject, "node_modules", ".bin", "only-local-ls");
		await Bun.write(path.join(projectRoot, "package.json"), "{}");
		await Bun.write(path.join(otherProject, "package.json"), "{}");
		await Bun.write(insideFile, "");
		await Bun.write(siblingFile, "");
		await Bun.write(otherFile, "");
		await Bun.write(parentBin, "#!/bin/sh\nexit 0\n");
		await Bun.write(otherBin, "#!/bin/sh\nexit 0\n");
		await fs.chmod(parentBin, 0o755);
		await fs.chmod(otherBin, 0o755);
		await Bun.write(
			path.join(cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"local-ls": {
						command: "only-local-ls",
						fileTypes: [".xyz"],
						rootMarkers: ["package.json"],
					},
				},
			}),
		);

		const config = loadConfig(cwd);
		const siblingServers = getServersForFile(config, siblingFile);
		expect(siblingServers.map(([name]) => name)).toEqual(["local-ls"]);
		expect(siblingServers[0]?.[1].rootDir).toBe(projectRoot);
		expect(siblingServers[0]?.[1].resolvedCommand).toBe(parentBin);
		expect(siblingServers[0]?.[1].allowLocalVenv).toBe(true);

		const insideServers = getServersForFile(config, insideFile);
		expect(insideServers.map(([name]) => name)).toEqual(["local-ls"]);
		expect(insideServers[0]?.[1].rootDir).toBe(projectRoot);
		expect(insideServers[0]?.[1].resolvedCommand).toBe(parentBin);
		expect(insideServers[0]?.[1].allowLocalVenv).toBe(true);

		// A separate project with its own marker stays restricted to PATH.
		expect(getServersForFile(config, otherFile)).toEqual([]);

		// `localBinaries: false` still blocks the trusted parent's local binary.
		const pathOnly = loadConfig(cwd, { projectConfig: true, localBinaries: false });
		expect(getServersForFile(pathOnly, siblingFile)).toEqual([]);
	});

	test.skipIf(process.platform === "win32")(
		"runs TypeScript version checks in cwd for untrusted outside projects and in trusted parents",
		async () => {
			tempDir = TempDir.createSync("omp-lsp-tsc-version-cwd-");
			const root = tempDir.path();
			const repo = path.join(root, "repo");
			const cwd = path.join(repo, "packages", "coding-agent");
			const outside = path.join(repo, "packages", "utils");
			const binDir = path.join(root, "bin");
			const tsc = path.join(binDir, "tsc");
			const logFile = path.join(root, "tsc-cwd.log");
			await Bun.write(path.join(repo, "tsconfig.json"), "{}");
			await Bun.write(path.join(outside, "tsconfig.json"), "{}");
			await Bun.write(path.join(repo, "root.ts"), "");
			await Bun.write(path.join(outside, "index.ts"), "");
			await fs.mkdir(cwd, { recursive: true });
			await Bun.write(tsc, `#!/bin/sh\npwd >> ${JSON.stringify(logFile)}\nprintf 'Version 7.0.2\\n'\n`);
			await fs.chmod(tsc, 0o755);

			const originalPath = process.env.PATH;
			process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
			try {
				const config = loadConfig(cwd, { projectConfig: false, localBinaries: false });
				expect(getServersForFile(config, path.join(outside, "index.ts")).map(([name]) => name)).toContain(
					"typescript-native",
				);
				expect(getServersForFile(config, path.join(repo, "root.ts")).map(([name]) => name)).toContain(
					"typescript-native",
				);
			} finally {
				if (originalPath === undefined) delete process.env.PATH;
				else process.env.PATH = originalPath;
			}

			const recorded = (await Bun.file(logFile).text()).trim().split("\n");
			expect(recorded).toEqual([cwd, repo]);
		},
	);

	test("only falls back to session servers for missing markers in a related checkout", async () => {
		tempDir = TempDir.createSync("omp-lsp-missing-marker-scope-");
		const root = tempDir.path();
		const main = path.join(root, "main");
		const rpc = path.join(main, "sdk", "python", "omp-rpc");
		const cwd = path.join(rpc, "src", "omp_rpc");
		const inside = path.join(cwd, "client.xyz");
		const sameRepoLoose = path.join(main, "scripts", "tool_io.xyz");
		const otherRepo = path.join(root, "other");
		const otherLoose = path.join(otherRepo, "tool_io.xyz");
		const worktree = path.join(root, "worktree");
		const wtMirrored = path.join(worktree, "sdk", "python", "omp-rpc", "src", "omp_rpc", "client.xyz");
		const wtLoose = path.join(worktree, "scripts", "tool_io.xyz");

		for (const repoDir of [main, otherRepo]) {
			await fs.mkdir(path.join(repoDir, ".git", "objects"), { recursive: true });
			await fs.mkdir(path.join(repoDir, ".git", "refs", "heads"), { recursive: true });
			await Bun.write(path.join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
		}
		await Bun.write(path.join(main, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/wt\n");
		await Bun.write(path.join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
		await Bun.write(path.join(worktree, ".git"), "gitdir: ../main/.git/worktrees/wt\n");
		await Bun.write(path.join(rpc, "pyproject.toml"), "");
		await Bun.write(inside, "");
		await Bun.write(sameRepoLoose, "");
		await Bun.write(otherLoose, "");
		await Bun.write(wtMirrored, "");
		await Bun.write(wtLoose, "");
		const lspJson = JSON.stringify({
			servers: {
				"xyz-ls": {
					command: process.execPath,
					args: ["run", FIXTURE],
					fileTypes: [".xyz"],
					rootMarkers: ["pyproject.toml"],
				},
			},
		});
		await Bun.write(path.join(cwd, ".omp", "lsp.json"), lspJson);
		await Bun.write(path.join(rpc, ".omp", "lsp.json"), lspJson);

		const config = loadConfig(cwd);
		expect(getServersForFile(config, sameRepoLoose)).toEqual([]);

		const insideServers = getServersForFile(config, inside);
		expect(insideServers.map(([name]) => name)).toEqual(["xyz-ls"]);
		expect(insideServers[0]?.[1].rootDir).toBe(rpc);

		expect(getServersForFile(config, sameRepoLoose)).toEqual([]);
		expect(getServersForFile(config, otherLoose)).toEqual([]);
		expect(getServersForFile(config, wtLoose)).toEqual([]);
		expect(getServersForFile(config, wtMirrored).map(([name]) => name)).toEqual(["xyz-ls"]);

		// A server matched at startup in the project root obeys the same checkout check.
		const startupConfig = loadConfig(rpc);
		expect(startupConfig.servers["xyz-ls"]).toBeDefined();
		expect(getServersForFile(startupConfig, sameRepoLoose)).toEqual([]);
		expect(getServersForFile(startupConfig, otherLoose)).toEqual([]);
		expect(getServersForFile(startupConfig, wtLoose)).toEqual([]);
		expect(getServersForFile(startupConfig, wtMirrored).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("includes import edits from a parent-rooted server on the first rename_file preview", async () => {
		tempDir = TempDir.createSync("omp-lsp-first-rename-");
		const projectRoot = tempDir.path();
		const cwd = path.join(projectRoot, "packages", "coding-agent", "src", "lsp");
		const source = path.join(cwd, "config.xyz");
		const importer = path.join(cwd, "client.xyz");
		await Bun.write(path.join(projectRoot, "package.json"), "{}");
		await Bun.write(source, "export const value = 1;\n");
		await Bun.write(importer, 'import { value } from "./config";\n');
		await Bun.write(
			path.join(cwd, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					"xyz-ls": {
						command: process.execPath,
						args: ["run", FIXTURE],
						fileTypes: [".xyz"],
						rootMarkers: ["package.json"],
						isLinter: true,
						initOptions: {
							responses: {
								"workspace/willRenameFiles": {
									changes: {
										[fileToUri(importer)]: [
											{
												range: { start: { line: 0, character: 22 }, end: { line: 0, character: 30 } },
												newText: "./renamed",
											},
										],
									},
								},
							},
						},
					},
				},
			}),
		);

		try {
			const tool = new LspTool({ cwd, settings: Settings.isolated() } as ToolSession);
			for (let i = 0; i < 2; i++) {
				const result = await tool.execute(`rename-${i}`, {
					action: "rename_file",
					file: "config.xyz",
					new_name: "renamed.xyz",
					apply: false,
				});
				const output = result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
				expect(output).not.toContain("no language server handles these files");
				expect(output).toContain("client.xyz");
				expect(output).toContain("1 edit");
				expect(result.details?.serverName).toContain("xyz-ls");
			}
		} finally {
			configCache.delete(cwd);
		}
	});
});
