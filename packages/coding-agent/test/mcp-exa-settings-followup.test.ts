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
