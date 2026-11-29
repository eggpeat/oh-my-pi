import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	findScopedSettings,
	resetSettingsForTest,
	resolveSettings,
	Settings,
} from "@oh-my-pi/pi-coding-agent/config/settings";
import { customToolToDefinition } from "@oh-my-pi/pi-coding-agent/sdk";
import * as brokerConfig from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import {
	__proxyWebSearchForTesting as proxyWebSearchForTesting,
	__webSearchOnMainForTesting as webSearchOnMainForTesting,
} from "@oh-my-pi/pi-coding-agent/thread/services/model-registry-mirror";
import { runSearchQuery, webSearchCustomTool } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { SearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchExa } from "@oh-my-pi/pi-coding-agent/web/search/providers/exa";
import { SearXNGProvider, searchSearXNG } from "@oh-my-pi/pi-coding-agent/web/search/providers/searxng";
import { SearchProviderError, type SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { cfgSearxngEndpoint } from "@oh-my-pi/pi-coding-agent/web/settings";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

/** Fixture strings are assembled at runtime so the test carries no secret-shaped text. */
function placeholder(...parts: string[]): string {
	return parts.join("-");
}
const ENDPOINT_A = "https://searx.global.example";
const ENDPOINT_B = "https://searx.session.example";
const ENV_LOGIN = placeholder("environment", "login");
const SEARCH_ENV = [
	"SEARXNG_ENDPOINT",
	"SEARXNG_BASIC_USERNAME",
	"SEARXNG_BASIC_PASSWORD",
	"SEARXNG_TOKEN",
	"EXA_API_KEY",
];
const savedEnv = new Map<string, string | undefined>();
function setSearchEnv(index: number, value: string | undefined): void {
	if (value === undefined) delete process.env[SEARCH_ENV[index]];
	else process.env[SEARCH_ENV[index]] = value;
}

/** Records the model and settings scope each candidate was attempted under, then fails. */
class RecordingProvider extends SearchProvider {
	readonly id = "exa";
	readonly label = "Recording";

	constructor(private readonly seen: { model: string; settings: Settings | undefined }[]) {
		super();
	}

	isAvailable(): boolean {
		return true;
	}

	async search(params: SearchParams): Promise<SearchResponse> {
		this.seen.push({ model: `${params.model.provider}/${params.model.id}`, settings: params.settings });
		throw new Error("try next");
	}
}

/** Fails every search with an HTTP 429 so the engine is cooldown-marked. */
class RateLimitedProvider extends SearchProvider {
	readonly id = "searxng";
	readonly label = "RateLimited";
	isAvailable(): boolean {
		return true;
	}
	async search(): Promise<SearchResponse> {
		throw new SearchProviderError("searxng", "rate limited", 429);
	}
}

function searxngResult(): Response {
	return new Response(
		JSON.stringify({
			results: [{ title: "SearXNG", url: "https://example.com/result", content: "Metasearch result" }],
		}),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

function exaResult(): Response {
	return new Response(JSON.stringify({ results: [{ title: "t", url: "https://e.example" }] }), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

interface CapturedRequest {
	origin?: string;
	headers: Headers;
}

async function captureSearxngRequest(scope: Settings): Promise<CapturedRequest> {
	const captured: CapturedRequest = { headers: new Headers() };
	const fetchMock: FetchImpl = (input, init) => {
		captured.origin = new URL(input.toString()).origin;
		captured.headers = new Headers(init?.headers);
		return Promise.resolve(searxngResult());
	};
	await searchSearXNG({ query: "scoped search", settings: scope, fetch: fetchMock } as SearchParams);
	return captured;
}

describe("web search session settings", () => {
	let authStorage: AuthStorage;

	beforeEach(() => {
		resetSettingsForTest();
		authStorage = createInMemoryAuthStorage();
		for (const name of SEARCH_ENV) savedEnv.set(name, process.env[name]);
		for (let i = 0; i < SEARCH_ENV.length; i++) setSearchEnv(i, undefined);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		authStorage.close();
		for (const name of SEARCH_ENV) {
			const prev = savedEnv.get(name);
			if (prev === undefined) delete process.env[name];
			else process.env[name] = prev;
		}
		savedEnv.clear();
	});

	it("keeps throwaway default settings stable and out of the session registry", () => {
		const first = resolveSettings();
		const second = resolveSettings();
		expect(first).toBe(second);
		// A scoped lookup for the same directory must not resolve to the default instance.
		expect(findScopedSettings(first.getCwd(), first.getAgentDir()) === first).toBe(false);
	});

	it("runs runSearchQuery without an initialized global settings singleton", async () => {
		// SDK embedders supplying per-session settings never call Settings.init(); the
		// global `settings` proxy throws on read, so the search must not touch it.
		const seen: { model: string; settings: Settings | undefined }[] = [];
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(new RecordingProvider(seen));

		await runSearchQuery({ query: "anything", model: "web/exa" }, { authStorage });

		expect(seen).toHaveLength(1);
		expect(seen[0]!.settings).toBeInstanceOf(Settings);
	});

	it("walks the session's web role for runSearchQuery's settings option", async () => {
		// The initialized global prefers web/exa; the session's own role must win.
		const globalSettings = await Settings.init({ inMemory: true });
		globalSettings.setModelRole("web", "web/exa");
		cfgRetryFallbackChains.set(globalSettings, { web: ["web/duckduckgo"] });
		const session = Settings.isolated({
			modelRoles: { web: "web/tavily" },
			"retry.fallbackChains": { web: ["web/kagi"] },
		});
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: globalSettings });
		const seen: { model: string; settings: Settings | undefined }[] = [];
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(new RecordingProvider(seen));

		await runSearchQuery({ query: "anything" }, { authStorage, modelRegistry, settings: session });

		expect(seen.map(entry => entry.model)).toEqual(["web/tavily", "web/kagi"]);
		expect(seen[0]!.settings).toBe(session);
	});

	it("discovers credentials with the caller's agent directory and settings", async () => {
		// Without the caller's settings, discovery opens the process default store
		// whose account rules ignore the session's config.
		const session = Settings.isolated();
		const calls: { agentDir: string; settings: Settings | undefined }[] = [];
		vi.spyOn(brokerConfig, "discoverSessionAuthStorage").mockImplementation(
			(agentDir?: string, options?: { settings?: Settings }) => {
				calls.push({ agentDir: agentDir ?? "", settings: options?.settings });
				return Promise.resolve(authStorage);
			},
		);
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(new RecordingProvider([]));

		await runSearchQuery({ query: "anything" }, { settings: session });

		expect(calls.length).toBe(1);
		expect(calls[0]!.settings).toBe(session);
		expect(calls[0]!.agentDir).toBe(session.getAgentDir());
	});

	it("forwards session settings through the SDK custom-tool adapter", async () => {
		// createCustomToolContext in sdk.ts must carry ctx.settings into the custom
		// tool call; the adapter is the real bridge a registered extension uses.
		const session = Settings.isolated({
			modelRoles: { web: "web/tavily" },
			"retry.fallbackChains": { web: ["web/kagi"] },
		});
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: session });
		const definition = customToolToDefinition(webSearchCustomTool);
		const seen: { model: string; settings: Settings | undefined }[] = [];
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(new RecordingProvider(seen));

		const ctx = {
			sessionManager: { getSessionId: () => "sdk-session" },
			modelRegistry,
			model: undefined,
			settings: session,
			isIdle: () => true,
			hasPendingMessages: () => false,
			abort: () => {},
		} as unknown as Parameters<NonNullable<typeof definition.execute>>[4];

		await definition.execute!("call-1", { query: "anything" }, undefined, undefined, ctx);

		expect(seen.map(entry => entry.model)).toEqual(["web/tavily", "web/kagi"]);
		expect(seen[0]!.settings).toBe(session);
	});

	it("rebuilds the worker's settings on main for an extension's web search", async () => {
		// The worker side serializes the session's own overlay layers; the main
		// side rebuilds them over the session settings mirrored to main, so a
		// worker's local changes survive the bridge the real call uses.
		const session = Settings.isolated({ "searxng.endpoint": ENDPOINT_A });
		const child = session.overlay({ "searxng.endpoint": ENDPOINT_B, "searxng.language": "all" });
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: session });
		const received: { settings: Settings | undefined }[] = [];
		const onWorker = proxyWebSearchForTesting(
			webSearchOnMainForTesting(params => {
				received.push({ settings: params.settings });
				return Promise.resolve({ provider: "searxng", sources: [], citations: [] });
			}, modelRegistry),
		);
		await onWorker({
			query: "worker search",
			systemPrompt: "",
			settings: child,
			authStorage,
			modelRegistry,
		} as SearchParams);
		expect(received).toHaveLength(1);
		const rebuilt = received[0]!.settings;
		expect(rebuilt).toBeInstanceOf(Settings);
		expect(rebuilt).not.toBe(child);
		expect(cfgSearxngEndpoint.get(rebuilt!)).toBe(ENDPOINT_B);
	});

	it("does not send an environment login to a server the session switched to", async () => {
		// The environment login belongs to the host-configured server A; a session
		// that overrides only the address must not carry it to B.
		setSearchEnv(3, ENV_LOGIN);
		const session = Settings.isolated({ "searxng.endpoint": ENDPOINT_B });
		const captured = await captureSearxngRequest(session);
		expect(captured.origin).toBe(ENDPOINT_B);
		expect(captured.headers.has("Authorization")).toBe(false);
	});

	it("does not send a login configured at a shallower layer to a switched server", async () => {
		const globalSettings = await Settings.init({ inMemory: true });
		cfgSearxngEndpoint.set(globalSettings, ENDPOINT_A);
		setSearchEnv(3, ENV_LOGIN);
		// Session overrides only the server address: the host login was written for A.
		const session = globalSettings.overlay({ "searxng.endpoint": ENDPOINT_B });
		const captured = await captureSearxngRequest(session);
		expect(captured.origin).toBe(ENDPOINT_B);
		expect(captured.headers.has("Authorization")).toBe(false);
	});

	it("sends an environment login when the server address comes from the same host layer", async () => {
		// Same provenance rank on both sides: the login was written for this very server.
		setSearchEnv(0, ENDPOINT_B);
		setSearchEnv(3, ENV_LOGIN);
		const captured = await captureSearxngRequest(resolveSettings());
		expect(captured.origin).toBe(ENDPOINT_B);
		expect(captured.headers.has("Authorization")).toBe(true);
	});

	it("sends an environment login to the globally configured server", async () => {
		setSearchEnv(3, ENV_LOGIN);
		const globalSettings = await Settings.init({ inMemory: true });
		cfgSearxngEndpoint.set(globalSettings, ENDPOINT_A);
		const captured = await captureSearxngRequest(globalSettings);
		expect(captured.origin).toBe(ENDPOINT_A);
		expect(captured.headers.has("Authorization")).toBe(true);
	});

	it("rate-limits one SearXNG server without silencing another session's server", async () => {
		// A 429 from server A marks the cooldown key; a session pointed at server B
		// shares the model but must still be tried.
		const sessionA = Settings.isolated({
			"searxng.endpoint": ENDPOINT_A,
			"retry.fallbackChains": { web: ["web/searxng"] },
		});
		const sessionB = Settings.isolated({
			"searxng.endpoint": ENDPOINT_B,
			"retry.fallbackChains": { web: ["web/searxng"] },
		});
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: sessionA });
		const attempted: string[] = [];
		vi.spyOn(provider, "getSearchProvider").mockImplementation((id: string) => {
			attempted.push(id);
			return Promise.resolve(new RateLimitedProvider());
		});

		await runSearchQuery({ query: "first" }, { authStorage, modelRegistry, settings: sessionA });
		expect(attempted).toContain("searxng");

		const attemptedB: string[] = [];
		vi.restoreAllMocks();
		vi.spyOn(provider, "getSearchProvider").mockImplementation((id: string) => {
			attemptedB.push(id);
			return Promise.resolve(new RateLimitedProvider());
		});
		await runSearchQuery({ query: "second" }, { authStorage, modelRegistry, settings: sessionB });
		expect(attemptedB).toContain("searxng");
	});

	it("paces Exa requests per caller instead of one shared schedule", async () => {
		setSearchEnv(4, placeholder("exa", "cred"));
		const sessionA = Settings.isolated({ "exa.searchDelayMs": 60_000 });
		const sessionB = Settings.isolated({ "exa.searchDelayMs": 60_000 });
		const ac = new AbortController();
		const fetchMock: FetchImpl = () => Promise.resolve(exaResult());
		// Caller A holds the pacing slot; a second A-search queues behind it.
		const a1 = searchExa({ query: "a1", settings: sessionA, fetch: fetchMock, signal: ac.signal } as SearchParams);
		const a2 = searchExa({ query: "a2", settings: sessionA, fetch: fetchMock, signal: ac.signal } as SearchParams);
		await Bun.sleep(20);
		// Caller B must not wait on A's minute-long schedule.
		const b = searchExa({ query: "b", settings: sessionB, fetch: fetchMock, signal: ac.signal } as SearchParams);
		const winner = await Promise.race([b.then(() => "b"), Bun.sleep(500).then(() => "stalled")]);
		expect(winner).toBe("b");
		ac.abort();
		await Promise.allSettled([a1, a2]);
	});

	it("keeps Exa pacing for repeated calls without caller settings", async () => {
		setSearchEnv(4, placeholder("exa", "cred"));
		const ac = new AbortController();
		const fetchMock: FetchImpl = () => Promise.resolve(exaResult());
		// No settings: both calls resolve to the shared default scope, so the
		// second must queue behind the first's delay instead of racing ahead.
		const a1 = searchExa({ query: "d1", fetch: fetchMock, signal: ac.signal } as SearchParams);
		const a2 = searchExa({ query: "d2", fetch: fetchMock, signal: ac.signal } as SearchParams);
		await Bun.sleep(20);
		let secondResolved = false;
		void a2.then(
			() => {
				secondResolved = true;
			},
			() => {},
		);
		await Bun.sleep(30);
		expect(secondResolved).toBe(false);
		ac.abort();
		await Promise.allSettled([a1, a2]);
	});

	it("reads the SearXNG endpoint and filters from the session's settings, not the global's", async () => {
		const globalSettings = await Settings.init({ inMemory: true });
		cfgSearxngEndpoint.set(globalSettings, ENDPOINT_A);
		const session = Settings.isolated({
			"searxng.endpoint": ENDPOINT_B,
			"searxng.language": "de",
		});
		const captured: { url?: URL } = {};
		const fetchMock: FetchImpl = (input, _init) => {
			captured.url = new URL(input.toString());
			return Promise.resolve(searxngResult());
		};

		await searchSearXNG({ query: "session scoped", settings: session, fetch: fetchMock } as SearchParams);

		expect(captured.url?.origin).toBe(ENDPOINT_B);
		expect(captured.url?.pathname).toBe("/search");
		expect(captured.url?.searchParams.get("language")).toBe("de");
	});

	it("resolves endpoint env fallbacks without an initialized global settings singleton", async () => {
		setSearchEnv(0, "https://searx.env.example");
		const captured: { url?: URL } = {};
		const fetchMock: FetchImpl = (input, _init) => {
			captured.url = new URL(input.toString());
			return Promise.resolve(searxngResult());
		};

		await searchSearXNG({ query: "env scoped", fetch: fetchMock } as SearchParams);

		expect(captured.url?.origin).toBe("https://searx.env.example");
	});

	it("reports availability from the caller's settings scope", () => {
		const bare = Settings.isolated();
		const configured = Settings.isolated({ "searxng.endpoint": "https://searx.example.org" });

		expect(new SearXNGProvider().isAvailable(authStorage, undefined, configured)).toBe(true);
		expect(new SearXNGProvider().isAvailable(authStorage, undefined, bare)).toBe(false);
	});
});
