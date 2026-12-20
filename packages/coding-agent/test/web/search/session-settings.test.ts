import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { runSearchQuery, webSearchCustomTool } from "@oh-my-pi/pi-coding-agent/web/search";
import { cfgSearxngEndpoint, cfgSearxngToken } from "@oh-my-pi/pi-coding-agent/web/settings";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { recordingFetch } from "../../helpers/Ucodingagen4";

const ENV_KEYS = ["SEARXNG_ENDPOINT", "SEARXNG_TOKEN"] as const;
const HOST_SERVER = "https://searx-host.example";
const SESSION_SERVER = "https://searx-session.example";
const ONE_RESULT = { results: [{ title: "r", url: "https://example.com/r" }] };

let authStorage: AuthStorage;

beforeEach(() => {
	authStorage = createInMemoryAuthStorage();
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	authStorage.close();
	for (const key of ENV_KEYS) delete process.env[key];
});

/** Answer every search from the fixture and record the requests the providers make. */
function recordSearches() {
	const { fetch, requests } = recordingFetch(() => ONE_RESULT);
	vi.spyOn(globalThis, "fetch").mockImplementation(fetch as typeof globalThis.fetch);
	return requests;
}

/** Global settings whose user config names the host's own SearXNG server and, optionally, its login. */
async function hostSettings(token?: string): Promise<Settings> {
	const host = await Settings.init({ inMemory: true });
	cfgSearxngEndpoint.set(host, HOST_SERVER);
	if (token) cfgSearxngToken.set(host, token);
	return host;
}

/** Servers the search contacted, by origin. */
function contacted(requests: ReturnType<typeof recordSearches>): string[] {
	return requests.map(request => request.url.origin);
}

/** A session whose own settings name another SearXNG server and pin it as the web role. */
function sessionSettings(host: Settings, overrides: Record<string, unknown> = {}): Settings {
	return host.overlay({ "searxng.endpoint": SESSION_SERVER, modelRoles: { web: "web/searxng" }, ...overrides });
}

describe("web search session settings", () => {
	it("searches without initialized global settings", async () => {
		process.env.SEARXNG_ENDPOINT = SESSION_SERVER;
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything", model: "web/searxng" }, { authStorage });
		expect(requests.map(request => request.url.origin)).toEqual([SESSION_SERVER]);
		expect(result.details.response.sources.map(source => source.url)).toEqual(["https://example.com/r"]);
	});

	it("withholds the host config's login from the session's server", async () => {
		const host = await hostSettings("test-host-token");
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings: sessionSettings(host) });
		expect(contacted(requests)).not.toContain(SESSION_SERVER);
		expect(contacted(requests)).not.toContain(HOST_SERVER);
		expect(result.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
			/searxng\.token/,
		);
	});

	it("withholds the environment's login from the session's server", async () => {
		process.env.SEARXNG_TOKEN = "test-env-token";
		const host = await hostSettings();
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings: sessionSettings(host) });
		expect(contacted(requests)).not.toContain(SESSION_SERVER);
		expect(contacted(requests)).not.toContain(HOST_SERVER);
		expect(result.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
			/searxng\.token/,
		);
	});

	it("sends the session's own login to the session's server", async () => {
		const host = await hostSettings("test-host-token");
		const requests = recordSearches();
		const result = await runSearchQuery(
			{ query: "anything" },
			{ authStorage, settings: sessionSettings(host, { "searxng.token": "test-session-token" }) },
		);
		expect(requests.map(request => request.url.origin)).toEqual([SESSION_SERVER]);
		expect(requests[0]!.headers.get("Authorization")).toBe("Bearer test-session-token");
		expect(result.details.response.sources).toHaveLength(1);
	});

	it("searches the session's server through the custom tool", async () => {
		const host = await hostSettings("test-host-token");
		const session = sessionSettings(host, { "searxng.token": "test-session-token" });
		const requests = recordSearches();
		const result = await webSearchCustomTool.execute("call-1", { query: "anything" }, undefined, {
			modelRegistry: new ModelRegistry(authStorage, undefined, { settings: session }),
			sessionManager: { getSessionId: () => "session-1" },
			settings: session,
		} as unknown as CustomToolContext);
		expect(contacted(requests)).toEqual([SESSION_SERVER]);
		expect(requests[0]!.headers.get("Authorization")).toBe("Bearer test-session-token");
		expect(result.details?.response.sources).toHaveLength(1);
	});
});
