import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { createExtensionDashboardRuntime } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/dashboard-runtime";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import "@oh-my-pi/pi-coding-agent/discovery";
import { createMcpManagerStub } from "./helpers/interactive-mode-context";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";

test("dashboard enable connects a server from the session extension roots", async () => {
	using dir = TempDir.createSync("@omp-mcp-dashboard-roots-");
	const state = beginSettingsTest();
	clearClaudePluginRootsCache();
	clearFsCache();
	try {
		const project = dir.join("project");
		const extension = dir.join("extension");
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(extension, { recursive: true });
		setAgentDir(dir.join("agent"));
		await Bun.write(
			path.join(extension, ".mcp.json"),
			JSON.stringify({ mcpServers: { extensionserver: { type: "stdio", command: "extension-mcp" } } }),
		);
		clearFsCache();

		const connectServers = vi.fn(async (_configs: Record<string, MCPServerConfig>) => ({
			tools: [],
			errors: new Map<string, string>(),
			connectedServers: [],
			exaApiKeys: [],
		}));
		const manager = createMcpManagerStub({
			getConnectionStatus: () => "disconnected",
			connectServers,
		});
		const runtime = createExtensionDashboardRuntime({
			cwd: project,
			settings: Settings.isolated(),
			mcpManager: manager,
			extensionRoots: () => ({
				explicit: [extension],
				mode: "explicit-only",
				configured: [],
				configuredLevel: "user",
			}),
		});

		await runtime.applyMcpToggle("extensionserver", true);

		expect(connectServers).toHaveBeenCalledTimes(1);
		expect(connectServers.mock.calls[0]?.[0].extensionserver).toMatchObject({
			type: "stdio",
			command: "extension-mcp",
		});
	} finally {
		restoreSettingsTestState(state);
		clearFsCache();
		clearClaudePluginRootsCache();
	}
});
