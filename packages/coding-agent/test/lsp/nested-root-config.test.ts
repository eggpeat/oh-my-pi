// A server whose root marker sits below the session cwd (a monorepo package)
// serves files under that marker instead of reporting "no language server".
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { getOrCreateClient, sendRequest, shutdownAll, unservedCheckout } from "@oh-my-pi/pi-coding-agent/lsp/client";
import { describeMissingServers, getServersForFile, loadConfig } from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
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
}

/** A server process that records the `initialize` parameters it was sent. */
async function startFakeClient(serverConfig: ServerConfig, sessionCwd: string): Promise<FakeState> {
	const client = await getOrCreateClient(serverConfig, sessionCwd, 5_000);
	return (await sendRequest(client, "test/state", {})) as FakeState;
}

/** Write an `.omp/lsp.json` defining `xyz-ls` as a Python server for the fixture. */
async function configureFakeServer(cwd: string, rootMarkers: string[]): Promise<void> {
	await Bun.write(
		path.join(cwd, ".omp", "lsp.json"),
		JSON.stringify({
			servers: {
				"xyz-ls": {
					command: process.execPath,
					args: ["run", FIXTURE],
					fileTypes: [".py"],
					rootMarkers,
				},
			},
		}),
	);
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
		expect(config.servers["xyz-ls"]).toBeUndefined();
		const [name, serverConfig] = getServersForFile(config, file)[0] ?? [];
		expect(name).toBe("xyz-ls");

		const state = await startFakeClient(serverConfig!, cwd);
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
		const [, serverConfig] = getServersForFile(config, file)[0]!;
		const state = await startFakeClient(serverConfig, cwd);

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

		const first = getServersForFile(config, fileOf(projects[0]))[0]!;
		const second = getServersForFile(config, fileOf(projects[1]))[0]!;
		const firstClient = await startFakeClient(first[1], session);
		const secondClient = await startFakeClient(second[1], session);

		expect(firstClient.initialize).toMatchObject({ rootUri: fileToUri(projects[0]), rootPath: projects[0] });
		expect(secondClient.initialize).toMatchObject({ rootUri: fileToUri(projects[1]), rootPath: projects[1] });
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
		const [, serverConfig] = getServersForFile(config, file)[0]!;
		const client = await getOrCreateClient(serverConfig, session);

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
});
