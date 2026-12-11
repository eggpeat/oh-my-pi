import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { discoverMCPServers } from "@oh-my-pi/pi-coding-agent/sdk";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import "@oh-my-pi/pi-coding-agent/discovery";
import { beginSettingsTest, restoreEnvValue, restoreSettingsTestState } from "./helpers/settings-test-state";

async function withExaProject(run: (project: string) => Promise<void>): Promise<void> {
	using dir = TempDir.createSync("@omp-mcp-exa-settings-");
	const state = beginSettingsTest();
	clearClaudePluginRootsCache();
	clearFsCache();
	try {
		const home = dir.join("home");
		const project = dir.join("home", "project");
		await fs.mkdir(path.join(project, ".git"), { recursive: true });
		restoreEnvValue("HOME", home);
		restoreEnvValue("CLAUDE_CONFIG_DIR", undefined);
		restoreEnvValue("PI_CONFIG_FILES", undefined);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(dir.join("home", ".omp", "agent"));
		await Bun.write(
			path.join(project, ".omp", "mcp.json"),
			JSON.stringify({ mcpServers: { exa: { type: "http", url: "https://mcp.exa.ai/mcp" } } }),
		);
		clearFsCache();
		vi.spyOn(MCPManager.prototype, "connectServers").mockImplementation(async configs => ({
			tools: [],
			errors: new Map(),
			connectedServers: Object.keys(configs),
			exaApiKeys: [],
		}));
		await run(project);
	} finally {
		restoreSettingsTestState(state);
		clearFsCache();
		clearClaudePluginRootsCache();
	}
}

test("discoverMCPServers loads the project's native Exa setting", async () => {
	await withExaProject(async project => {
		await Bun.write(path.join(project, ".omp", "config.yml"), "exa:\n  enabled: false\n");
		clearFsCache();

		const result = await discoverMCPServers(project);

		expect(result.connectedServers).toEqual(["exa"]);
	});
});

test("discoverMCPServers keeps a keyless Exa server when the caller disables native Exa", async () => {
	await withExaProject(async project => {
		const result = await discoverMCPServers(project, { settings: Settings.isolated({ "exa.enabled": false }) });

		expect(result.connectedServers).toEqual(["exa"]);
	});
});

test("discoverMCPServers applies the caller's MCP server allow-list", async () => {
	await withExaProject(async project => {
		await Bun.write(
			path.join(project, ".omp", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					exa: { type: "http", url: "https://mcp.exa.ai/mcp" },
					notes: { type: "http", url: "http://127.0.0.1/notes" },
				},
			}),
		);
		clearFsCache();
		const result = await discoverMCPServers(project, {
			settings: Settings.isolated({ "exa.enabled": false, "mcp.allowedServers": ["notes"] }),
		});
		expect(result.connectedServers).toEqual(["notes"]);
	});
});

test("discoverMCPServers applies the caller's disabled discovery sources", async () => {
	await withExaProject(async project => {
		const result = await discoverMCPServers(project, {
			settings: Settings.isolated({ "exa.enabled": false, disabledProviders: ["native"] }),
		});
		expect(result.connectedServers).toEqual([]);
	});
});

test("discoverMCPServers loads extension directories from the caller's settings", async () => {
	await withExaProject(async project => {
		const extension = path.join(path.dirname(project), "extension");
		await fs.mkdir(extension, { recursive: true });
		await Bun.write(
			path.join(extension, ".mcp.json"),
			JSON.stringify({
				mcpServers: { "extension-exa": { type: "http", url: "https://mcp.exa.ai/mcp?tools=web_search_exa" } },
			}),
		);
		clearFsCache();
		const result = await discoverMCPServers(project, {
			settings: Settings.isolated({ "exa.enabled": false, extensions: [extension] }),
		});
		expect(result.connectedServers).toContain("extension-exa");
	});
});

test("discoverMCPServers passes the caller's startup connection window", async () => {
	await withExaProject(async project => {
		const discovery = vi.spyOn(MCPManager.prototype, "discoverAndConnect");
		await discoverMCPServers(project, { settings: Settings.isolated({ "mcp.startupTimeoutMs": 0 }) });
		expect(discovery.mock.calls[0]?.[0]?.startupTimeoutMs).toBe(0);
	});
});
