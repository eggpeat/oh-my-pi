import { afterEach, expect, test, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as mcpConfig from "@oh-my-pi/pi-coding-agent/mcp/config";
import { createExtensionDashboardRuntime } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/dashboard-runtime";
import { createMcpManagerStub } from "./helpers/interactive-mode-context";

afterEach(() => vi.restoreAllMocks());

test("dashboard enable forwards session extension roots before connecting", async () => {
	const roots = {
		explicit: ["/session/extension"],
		mode: "explicit-only" as const,
		configured: [],
		configuredLevel: "user" as const,
	};
	const config = { extensionserver: { type: "stdio" as const, command: "extension-mcp" } };
	const connectServers = vi.fn(async (_configs: typeof config) => ({
		tools: [],
		errors: new Map(),
		connectedServers: [],
		exaApiKeys: [],
	}));
	vi.spyOn(mcpConfig, "loadAllMCPConfigs").mockImplementation(async (_cwd, options) => ({
		configs: options?.extensionRoots === roots ? config : {},
		sources: {},
		exaApiKeys: [],
	}));
	const manager = createMcpManagerStub({
		getConnectionStatus: () => "disconnected",
		connectServers,
	});
	const runtime = createExtensionDashboardRuntime({
		cwd: "/project",
		settings: Settings.isolated(),
		mcpManager: manager,
		extensionRoots: () => roots,
	});

	await runtime.applyMcpToggle("extensionserver", true);

	expect(connectServers).toHaveBeenCalledTimes(1);
	expect(connectServers.mock.calls[0]?.[0]).toEqual(config);
});
