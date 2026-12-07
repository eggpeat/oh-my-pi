import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	findScopedSettings,
	resolveSettings,
	resetSettingsForTest,
	Settings,
} from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { runSearchQuery, webSearchCustomTool } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import {
	ExaProvider,
	resetExaSearchThrottleForTest,
	searchExa,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/exa";
import { OpenAIProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/openai";
import type { SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { cfgExaSearchDelayMs } from "@oh-my-pi/pi-coding-agent/web/settings";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const ENV_KEYS = [
	"EXA_API_KEY",
	"SEARXNG_ENDPOINT",
	"SEARXNG_TOKEN",
	"SEARXNG_BASIC_USERNAME",
	"SEARXNG_BASIC_PASSWORD",
] as const;
const savedEnv = new Map<string, string | undefined>();
const storages = new Set<{ close(): void }>();

function authStorage() {
	const storage = createInMemoryAuthStorage();
	storages.add(storage);
	return storage;
}

beforeEach(() => {
	resetSettingsForTest();
	resetExaSearchThrottleForTest();
	for (const key of ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	resetExaSearchThrottleForTest();
	for (const storage of storages) storage.close();
	storages.clear();
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	savedEnv.clear();
});

/** A scripted engine: answers every search with one source, recording the model it ran as. */
function scriptedEngine(attempted: string[], reply: SearchResponse): provider.SearchProvider {
	return {
		id: "public",
		label: "Scripted",
		isAvailable: () => true,
		isExplicitlyAvailable: () => true,
		isKeyless: () => false,
		search: (params: SearchParams) => {
			attempted.push(`${params.model.provider}/${params.model.id}`);
			return Promise.resolve(reply);
		},
	};
}

const reply: SearchResponse = {
	provider: "public",
	sources: [{ title: "Scripted result", url: "https://scripted.example/result" }],
};

describe("runSearchQuery without global settings", () => {
	it("resolves the search instead of throwing for one-shot callers that never initialize Settings", async () => {
		const attempted: string[] = [];
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(scriptedEngine(attempted, reply));
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(scriptedEngine(attempted, reply));
		const storage = authStorage();
		const result = await runSearchQuery({ query: "one-shot" }, { authStorage: storage });
		expect(result.details.error).toBeUndefined();
		expect(result.content[0]?.text).toContain("https://scripted.example/result");
		expect(attempted.length).toBeGreaterThan(0);
	});
});

describe("provider configuration reads the session settings", () => {
	it("searches the SearXNG endpoint of the session settings, not the global one", async () => {
		const requested: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | Request | URL): Promise<Response> => {
					requested.push(String(input instanceof Request ? input.url : input));
					return Response.json({ results: [{ title: "r", url: "https://example.com/r" }] });
				},
				{ preconnect: fetch.preconnect },
			),
		);
		const session = Settings.isolated({
			modelRoles: { web: "web/searxng" },
			"retry.fallbackChains": { web: [] },
			"searxng.endpoint": "https://searx.session.example",
		});
		const result = await runSearchQuery(
			{ query: "session endpoint" },
			{ authStorage: authStorage(), settings: session },
		);
		expect(result.details.error).toBeUndefined();
		expect(result.content[0]?.text).toContain("https://example.com/r");
		expect(requested.some(url => url.startsWith("https://searx.session.example/search"))).toBe(true);
	});

	it("admits no Exa candidate when the session settings disable it", () => {
		const storage = authStorage();
		const exa = new ExaProvider();
		const disabled = Settings.isolated({ "exa.enabled": false });
		expect(exa.isAvailable(storage, undefined, disabled)).toBe(false);
		expect(exa.isExplicitlyAvailable(storage, undefined, disabled)).toBe(false);
		// Enabled by default: without a toggle the provider joins the chain.
		expect(exa.isAvailable(storage, undefined, Settings.isolated({}))).toBe(true);
	});

	it("joins the chain without any settings resolution at all", () => {
		const storage = authStorage();
		expect(new ExaProvider().isAvailable(storage)).toBe(true);
	});

	it("paces requests by the session's own exa.searchDelayMs, not the process default", async () => {
		// The session disables pacing; the fallback default is one second. With the
		// session honored, both requests start inside the first event-loop turn —
		// no clock reads, just microtask ordering.
		process.env.EXA_API_KEY = "test-key";
		const session = Settings.isolated({ "exa.searchDelayMs": 0 });
		const started: string[] = [];
		const fetchImpl: FetchImpl = async (_input, init) => {
			started.push((JSON.parse(String(init?.body)) as { query?: string }).query ?? "");
			return Response.json({ requestId: "req-1", results: [] });
		};
		const first = searchExa({ query: "one", fetch: fetchImpl, settings: session });
		const second = searchExa({ query: "two", fetch: fetchImpl, settings: session });
		await Bun.sleep(0);
		expect(started).toEqual(["one", "two"]);
		await Promise.all([first, second]);
	});

	it("marks OpenAI hosted search external_web_access off when the session settings disable it", async () => {
		const storage = authStorage();
		storage.keys.setRuntime("openai", "test-openai-key");
		const modelRegistry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true });
		const model: Model<Api> = buildModel({
			id: "gpt-5.6-luna",
			name: "Selected OpenAI API model",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://openai-grounding.example.test/v1/",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		const seen: { body?: Record<string, unknown> } = {};
		const fetchImpl: FetchImpl = async (_input, init) => {
			seen.body = JSON.parse(String(init?.body));
			return Response.json({
				id: "resp-1",
				model: "gpt-5.6-luna",
				output: [
					{ type: "web_search_call", status: "completed", action: { type: "search", query: "q" } },
					{
						type: "message",
						content: [
							{
								type: "output_text",
								text: "answer",
								annotations: [{ type: "url_citation", url: "https://example.com", title: "t" }],
							},
						],
					},
				],
			});
		};
		const session = Settings.isolated({ "providers.openaiExternalWebAccess": false });
		const params: SearchParams = {
			query: "q",
			systemPrompt: "",
			authStorage: storage,
			modelRegistry,
			model,
			fetch: fetchImpl,
			settings: session,
		};
		await new OpenAIProvider().search(params);
		const tools = seen.body?.tools as Array<Record<string, unknown>> | undefined;
		expect(tools?.[0]?.external_web_access).toBe(false);
	});
});

describe("webSearchCustomTool", () => {
	it("searches with the calling context's settings, not the process-global role", async () => {
		await Settings.init({
			inMemory: true,
			overrides: { modelRoles: { web: "web/exa" }, "retry.fallbackChains": { web: [] } },
		});
		const attempted: string[] = [];
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(scriptedEngine(attempted, reply));
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(scriptedEngine(attempted, reply));
		const storage = authStorage();
		const modelRegistry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true });
		const session = Settings.isolated({
			modelRoles: { web: "web/tavily" },
			"retry.fallbackChains": { web: [] },
		});
		const ctx = {
			sessionManager: { getSessionId: () => "test-session" },
			modelRegistry,
			model: undefined,
			settings: session,
		} as unknown as CustomToolContext;
		const result = await webSearchCustomTool.execute("call-1", { query: "context settings" }, undefined, ctx);
		expect(result.details?.error).toBeUndefined();
		expect(attempted).toEqual(["web/tavily"]);
	});
});

describe("one-shot defaults never leak between callers", () => {
	it("gives each one-shot caller its own defaults and keeps them out of directory lookups", () => {
		const session = Settings.isolated();
		const first = resolveSettings(undefined);
		const second = resolveSettings(undefined);
		expect(second).not.toBe(first);
		// A write through one caller's defaults stays there.
		cfgExaSearchDelayMs.override(first, 5_000);
		expect(cfgExaSearchDelayMs.get(first)).toBe(5_000);
		expect(cfgExaSearchDelayMs.get(second)).toBe(cfgExaSearchDelayMs.default);
		// …and a directory lookup still resolves to the real session, not to throwaway defaults
		// constructed after it.
		expect(findScopedSettings(session.getCwd(), session.getAgentDir())).toBe(session);
	});
});

describe("credential store of a caller that brought only settings", () => {
	let agentDir = "";
	afterEach(async () => {
		if (agentDir) await removeWithRetries(agentDir);
		agentDir = "";
	});

	it("opens in the caller's own agent directory", async () => {
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-search-store-"));
		// In memory: this instance never opens agent.db itself, so only the search can create it.
		const settings = await Settings.loadIsolated({ inMemory: true, agentDir });
		expect(existsSync(path.join(agentDir, "agent.db"))).toBe(false);

		const attempted: string[] = [];
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(scriptedEngine(attempted, reply));
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(scriptedEngine(attempted, reply));
		const result = await runSearchQuery({ query: "store" }, { settings });
		expect(result.details.error).toBeUndefined();
		expect(existsSync(path.join(agentDir, "agent.db"))).toBe(true);
	});
});

describe("SearXNG rate limits are per server", () => {
	it("keeps one session's 429 from sidelining another session's healthy server", async () => {
		const requested: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | Request | URL): Promise<Response> => {
					const url = String(input instanceof Request ? input.url : input);
					requested.push(url);
					return url.startsWith("https://searx-a.example")
						? new Response("rate limited", { status: 429 })
						: Response.json({ results: [] });
				},
				{ preconnect: fetch.preconnect },
			),
		);
		const session = (endpoint: string) =>
			Settings.isolated({
				modelRoles: { web: "web/searxng" },
				"retry.fallbackChains": { web: [] },
				"searxng.endpoint": endpoint,
			});
		const storage = authStorage();
		const limited = session("https://searx-a.example");
		const healthy = session("https://searx-b.example");

		const first = await runSearchQuery({ query: "q" }, { authStorage: storage, settings: limited });
		expect(first.details.failures?.length ?? 0).toBeGreaterThan(0);
		expect(requested.filter(url => url.startsWith("https://searx-a.example"))).toHaveLength(1);

		// The rate-limited server stays skipped for the cooldown…
		await runSearchQuery({ query: "q" }, { authStorage: storage, settings: limited });
		expect(requested.filter(url => url.startsWith("https://searx-a.example"))).toHaveLength(1);

		// …while the other session's own server is still searched.
		await runSearchQuery({ query: "q" }, { authStorage: storage, settings: healthy });
		expect(requested.some(url => url.startsWith("https://searx-b.example"))).toBe(true);
	});
});

describe("Exa pacing is per account", () => {
	it("starts two accounts at once and spaces one account's own requests", async () => {
		const session = Settings.isolated({ "exa.searchDelayMs": 60_000 });
		const started: string[] = [];
		const fetchImpl: FetchImpl = async (_input, init) => {
			started.push((JSON.parse(String(init?.body)) as { query?: string }).query ?? "");
			return Response.json({ requestId: "req-1", results: [] });
		};
		const accountA = authStorage();
		accountA.keys.setRuntime("exa", "alpha");
		const accountB = authStorage();
		accountB.keys.setRuntime("exa", "beta");

		const first = searchExa({ query: "a1", fetch: fetchImpl, settings: session, authStorage: accountA });
		const second = searchExa({ query: "b1", fetch: fetchImpl, settings: session, authStorage: accountB });
		await Bun.sleep(0);
		expect(started).toEqual(["a1", "b1"]);
		await Promise.all([first, second]);

		// Within one account the second request still waits for the first's slot.
		resetExaSearchThrottleForTest();
		started.length = 0;
		const controller = new AbortController();
		const spaced = searchExa({ query: "a2", fetch: fetchImpl, settings: session, authStorage: accountA });
		const queued = searchExa({
			query: "a3",
			fetch: fetchImpl,
			settings: session,
			authStorage: accountA,
			signal: controller.signal,
		});
		await Bun.sleep(0);
		expect(started).toEqual(["a2"]);
		controller.abort(new Error("test done"));
		await expect(queued).rejects.toThrow();
		await spaced;
	});
});
