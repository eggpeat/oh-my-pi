import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { resetExaSearchThrottleForTest } from "@oh-my-pi/pi-coding-agent/web/search/providers/exa";
import {
	authStorageWithSessionKeyFallback,
	installSessionExaKey,
	sessionExaApiKey,
} from "@oh-my-pi/pi-coding-agent/web/search/session-auth";
import { asGlobalFetch } from "../../helpers/fetch-mock";
import { LeanSessionKit } from "../../helpers/sdk-lean-session";
import { restoreEnvValue } from "../../helpers/settings-test-state";

test("a session fallback key is invisible to another facade of the same store", async () => {
	await using kit = new LeanSessionKit("@omp-exa-session-auth-");
	const first = authStorageWithSessionKeyFallback(kit.authStorage, "exa", () => "first-project-value");
	const second = authStorageWithSessionKeyFallback(kit.authStorage, "exa", () => undefined);

	expect(await first.keys.get("exa", "first-session")).toBe("first-project-value");
	expect(first.keys.source("exa")).toEqual({ kind: "runtime", concrete: true });
	expect(await second.keys.get("exa", "second-session")).toBeUndefined();
	expect(second.keys.source("exa")).toBeUndefined();
	expect(await kit.authStorage.keys.get("exa")).toBeUndefined();

	kit.authStorage.keys.setRuntime("exa", "caller-owned");
	expect(await first.keys.get("exa", "first-session")).toBe("caller-owned");
});

test("a recovered key is scoped to the manager of one session tree", () => {
	const owner = {};
	const other = {};
	installSessionExaKey(owner, "first-project-value");
	expect(sessionExaApiKey(owner)).toBe("first-project-value");
	expect(sessionExaApiKey(other)).toBeUndefined();
	installSessionExaKey(owner, undefined);
	expect(sessionExaApiKey(owner)).toBeUndefined();
});

test("MCP discovery keeps an Exa key in the owning session and out of the process", async () => {
	const previous = Bun.env.EXA_API_KEY;
	restoreEnvValue("EXA_API_KEY", undefined);
	await using kit = new LeanSessionKit("@omp-exa-session-owner-");
	const project = kit.dir.join("project");
	await fs.mkdir(path.join(project, ".omp"), { recursive: true });
	await Bun.write(
		path.join(project, ".omp", "mcp.json"),
		JSON.stringify({
			mcpServers: {
				exa: { type: "http", url: "https://mcp.exa.ai/mcp?exaApiKey=first-project-value" },
			},
		}),
	);
	const settings = Settings.isolated({
		"providers.webKeyless": false,
		"exa.searchDelayMs": 0,
		modelRoles: { web: "web/exa" },
	});
	vi.spyOn(MCPManager.prototype, "connectServers").mockImplementation(async () => ({
		tools: [],
		errors: new Map(),
		connectedServers: [],
		exaApiKeys: [],
	}));
	const sent: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.startsWith("https://api.exa.ai/")) {
				sent.push(new Headers(init?.headers).get("x-api-key") ?? "");
			}
			return Response.json({ results: [{ title: "Result", url: "https://example.com/item" }] });
		}),
	);
	try {
		resetExaSearchThrottleForTest();
		const owner = await kit.start({ cwd: project, enableMCP: true, settings });
		expect(Bun.env.EXA_API_KEY).toBeUndefined();
		expect(await kit.authStorage.keys.get("exa")).toBeUndefined();

		const ownerTool = owner.agent.state.tools.find(tool => tool.name === "web_search");
		expect(ownerTool).toBeDefined();
		await ownerTool!.execute("owner-search", { query: "session fallback" });
		expect(sent).toEqual(["first-project-value"]);

		sent.length = 0;
		const other = await kit.start({ enableMCP: false, settings });
		const otherTool = other.agent.state.tools.find(tool => tool.name === "web_search");
		expect(otherTool).toBeDefined();
		await otherTool!.execute("other-search", { query: "session fallback" });
		expect(sent).not.toContain("first-project-value");
		expect(Bun.env.EXA_API_KEY).toBeUndefined();
	} finally {
		restoreEnvValue("EXA_API_KEY", previous);
		vi.restoreAllMocks();
	}
});
