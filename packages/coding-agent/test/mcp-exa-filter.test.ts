import { expect, test } from "bun:test";
import type { SourceMeta } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { filterExaMCPServers, shouldFilterBrowserMCPForPrelude } from "@oh-my-pi/pi-coding-agent/mcp/config";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";

test("filters browser MCP only with unrestricted browser and active, registered Eval", () => {
	const active = { restrictToolNames: false, browserEnabled: true, evalRegistered: true, evalActive: true };
	expect(shouldFilterBrowserMCPForPrelude(active)).toBe(true);
	for (const override of [
		{ restrictToolNames: true },
		{ browserEnabled: false },
		{ evalRegistered: false },
		{ evalActive: false },
	]) {
		expect(shouldFilterBrowserMCPForPrelude({ ...active, ...override })).toBe(false);
	}
});

const source: SourceMeta = { provider: "test", providerName: "Test", path: "/tmp/mcp.json", level: "user" };
const native = "web_search_exa";
const extra = `${native},web_fetch_exa`;

function http(query = ""): MCPServerConfig {
	return { type: "http", url: `https://mcp.exa.ai/mcp${query}` };
}

function stdio(...args: string[]): MCPServerConfig {
	return { type: "stdio", command: "npx", args: ["-y", "exa-mcp-server", ...args] };
}

test.each([
	["unrestricted HTTP", http(), false, []],
	["native HTTP tools", http(`?tools=${native}&exaApiKey=test-key`), false, ["test-key"]],
	["extra HTTP tools", http(`?tools=${extra}&exaApiKey=test-key`), true, ["test-key"]],
	["inline extra stdio tools", stdio(`--tools=${extra}`), true, []],
	["separate extra stdio tools", stdio("--tools", extra), true, []],
] as const)("keeps Exa MCP when it adds tools beyond native search (%s)", (_case, exa, kept, keys) => {
	const result = filterExaMCPServers({ exa }, { exa: source });
	expect(result.configs).toEqual(kept ? { exa } : {});
	if (kept) expect(result.sources.exa).toEqual(source);
	expect(result.exaApiKeys).toEqual([...keys]);
});

test("keeps a keyless exa server when native Exa is disabled", () => {
	const configs: Record<string, MCPServerConfig> = {
		exa: http(),
	};
	const settings = Settings.isolated({ "exa.enabled": false });
	const result = filterExaMCPServers(configs, { exa: source }, settings);

	expect(result.configs).toEqual(configs);
	expect(result.sources).toEqual({ exa: source });
	expect(result.exaApiKeys).toEqual([]);
});

test("keeps Exa servers and their credentials in MCP when keyless web services are disabled", () => {
	const configs: Record<string, MCPServerConfig> = {
		keyless: http(),
		exa: {
			type: "stdio",
			command: "exa-mcp",
			env: { EXA_API_KEY: "configured-key" },
		},
	};
	const sources = { keyless: source, exa: source };
	const settings = Settings.isolated({ "providers.webKeyless": false });
	const result = filterExaMCPServers(configs, sources, settings);

	expect(result.configs).toEqual(configs);
	expect(result.sources).toEqual(sources);
	const saved = "env" in configs.exa ? configs.exa.env?.EXA_API_KEY : undefined;
	if (saved === undefined) throw new Error("fixture lost its saved value");
	expect(result.exaApiKeys).toEqual([saved]);

	const disabled = filterExaMCPServers(configs, sources, Settings.isolated({ "exa.enabled": false }));
	expect(disabled.configs).toEqual(configs);
	expect(disabled.exaApiKeys).toEqual([]);
});

test("filters a keyless exa server when native keyless search is enabled", () => {
	const configs: Record<string, MCPServerConfig> = {
		exa: http(),
	};
	const settings = Settings.isolated({ "exa.enabled": true, "providers.webKeyless": true });
	const result = filterExaMCPServers(configs, { exa: source }, settings);

	expect(result.configs).toEqual({});
	expect(result.sources).toEqual({});
});
