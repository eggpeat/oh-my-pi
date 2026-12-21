import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { compact, generateBranchSummary } from "@oh-my-pi/pi-agent-core/compaction";
import {
	completeSimple,
	type Context,
	type FetchImpl,
	type Model,
	type ProviderSessionState,
	type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { getOpenAIResponsesProviderSessionState } from "@oh-my-pi/pi-ai/providers/openai-responses";
import * as builtins from "@oh-my-pi/pi-ai/providers/register-builtins";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import * as piUtils from "@oh-my-pi/pi-utils";
import { makePreparation, textReply } from "./helpers/tagent2";

// A local compaction summary is a standalone one-shot, not a turn of the live
// conversation. Forwarding the foreground session's id and provider state lets
// a stateful transport parked on that turn be hijacked (antigravity-acp's host)
// or reset (openai-responses' chain); only Codex keeps them for its metadata.

const SESSION_ID = "demo-session";

// The test pins Responses chaining on for the live turn regardless of the env
// opt-out, so the chain isolation is exercised in every environment.
beforeEach(() => {
	const original = piUtils.$flag;
	vi.spyOn(piUtils, "$flag").mockImplementation((name, fallback) =>
		name === "PI_OPENAI_STATEFUL" ? true : original(name, fallback),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** A catalog model for `api` on its real provider, built from the bundled rules. */
function makeModel<TApi extends Api>(api: TApi, provider: string, baseUrl: string): Model<TApi> {
	const spec: ModelSpec<TApi> = {
		id: "test-model",
		name: "Test Model",
		api,
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
	};
	return buildModel(spec);
}

const responsesModel = () => makeModel("openai-responses", "openai", "https://api.openai.com/v1");
const antigravityModel = () => makeModel("antigravity-acp", "antigravity-cli", "https://antigravity.invalid");
const codexModel = () => makeModel("openai-codex-responses", "openai-codex", "https://chatgpt.example/backend-api");

const userTurn = (text: string) => ({
	role: "user" as const,
	content: [{ type: "text" as const, text }],
	timestamp: Date.now(),
});

/** A streamed assistant text answer in the Responses SSE wire format. */
function textResponse(text: string, responseId: string): Response {
	const item = { type: "message", id: `message-${responseId}`, role: "assistant" };
	const events: Array<Record<string, unknown>> = [
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text }] },
		},
		{
			type: "response.done",
			response: {
				id: responseId,
				status: "completed",
				usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	return new Response(
		events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

interface WireRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

function recordFetch(respond: (attempt: number) => Response): { fetch: FetchImpl; requests: WireRequest[] } {
	const requests: WireRequest[] = [];
	const fetch: FetchImpl = async (input, init) => {
		requests.push({
			url: String(input),
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {},
		});
		return respond(requests.length);
	};
	return { fetch, requests };
}

/** Answers the full summary, then the short summary, with distinct text. */
function summaryFetch(): { fetch: FetchImpl; requests: WireRequest[] } {
	return recordFetch(attempt =>
		textResponse(attempt === 1 ? "history summary" : "short summary", `summary-${attempt}`),
	);
}

describe("local compaction summaries and provider session state", () => {
	test("leaves the live openai-responses chain and its transport session untouched", async () => {
		const model = responsesModel();
		const liveState = new Map<string, ProviderSessionState>();

		// A live turn warms the session's append chain and transport lease.
		const live = recordFetch(() => textResponse("live answer", "live-response"));
		const warm = await completeSimple(
			model,
			{ messages: [userTurn("hello")] },
			{
				apiKey: "test-token",
				sessionId: SESSION_ID,
				providerSessionState: liveState,
				fetch: live.fetch,
				disableReasoning: true,
				cacheRetention: "short",
			},
		);
		expect(warm.stopReason).toBe("stop");
		expect(live.requests[0]?.headers.get("session-id")).toBe(SESSION_ID);
		const providerState = getOpenAIResponsesProviderSessionState(model, liveState);
		expect(providerState?.chains.size).toBe(1);
		const chain = providerState?.chains.values().next().value;
		expect(chain?.lastResponseId).toBe("live-response");
		expect(chain?.canAppend).toBe(true);
		const chainBefore = JSON.stringify(chain);

		const summary = summaryFetch();
		const result = await compact(makePreparation(), model, "test-token", undefined, undefined, {
			fetch: summary.fetch,
			sessionId: SESSION_ID,
			providerSessionState: liveState,
			oneshotRetry: false,
		});

		expect(result.summary).toContain("history summary");
		expect(result.shortSummary).toBe("short summary");
		// The full summary and the short summary, each a standalone request.
		expect(summary.requests.length).toBe(2);
		for (const request of summary.requests) {
			// A standalone request carries its own wire identity, never the live conversation's.
			// Marking it one-off must not drop that id for providers that send it.
			const sessionId = request.headers.get("session-id");
			expect(sessionId).toEqual(expect.any(String));
			expect(sessionId).not.toBe(SESSION_ID);
			expect(request.headers.get("x-client-request-id")).toEqual(sessionId);
			expect(request.body.previous_response_id).toBeUndefined();
			expect(request.body.store).not.toBe(true);
		}
		expect(providerState?.chains.size).toBe(1);
		expect(JSON.stringify(providerState?.chains.values().next().value)).toBe(chainBefore);
	});

	test("does not hand antigravity-cli's live host to a local summary", async () => {
		// Inspect the transport boundary, after `streamSimple` would have minted an
		// inference session id. A summary is marked one-off, so it arrives with no
		// id and the provider disposes that host instead of keeping its files.
		const seen: SimpleStreamOptions[] = [];
		const liveState = new Map<string, ProviderSessionState>();
		vi.spyOn(builtins, "streamAntigravityCli").mockImplementation(((
			_model: Model,
			_context: Context,
			options: SimpleStreamOptions,
		) => {
			seen.push(options);
			const stream = new AssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: "stop",
				message: textReply(seen.length === 1 ? "history summary" : "short summary"),
			});
			return stream;
		}) as never);
		const result = await compact(makePreparation(), antigravityModel(), "test-token", undefined, undefined, {
			sessionId: SESSION_ID,
			providerSessionState: liveState,
			oneshotRetry: false,
		});

		expect(result.summary).toContain("history summary");
		expect(seen.length).toBe(2);
		for (const options of seen) {
			expect(options.sessionId).toBeUndefined();
			expect(options.providerSessionState).toBeUndefined();
		}
	});

	test("does not mint an antigravity session id for a branch summary", async () => {
		const seen: SimpleStreamOptions[] = [];
		vi.spyOn(builtins, "streamAntigravityCli").mockImplementation(((
			_model: Model,
			_context: Context,
			options: SimpleStreamOptions,
		) => {
			seen.push(options);
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: textReply("branch summary") });
			return stream;
		}) as never);
		const result = await generateBranchSummary(
			[
				{
					type: "message",
					id: "entry-0",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					message: userTurn("branch fact"),
				},
			],
			{ model: antigravityModel(), apiKey: "test-token", signal: new AbortController().signal },
		);

		expect(result).toMatchObject({ summary: expect.stringContaining("branch summary") });
		expect(seen).toHaveLength(1);
		expect(seen[0]?.sessionId).toBeUndefined();
	});

	test("still mints a session id for an ordinary antigravity call that has none", async () => {
		// Without an id the provider deletes the saved conversation when the turn
		// ends, so the next turn has to replay it and fails once that exceeds
		// 150,000 bytes. An ordinary call must keep the minted id that retains it.
		const seen: SimpleStreamOptions[] = [];
		vi.spyOn(builtins, "streamAntigravityCli").mockImplementation(((
			_model: Model,
			_context: Context,
			options: SimpleStreamOptions,
		) => {
			seen.push(options);
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: textReply("answer") });
			return stream;
		}) as never);
		const message = await completeSimple(
			antigravityModel(),
			{ messages: [userTurn("hello")] },
			{ apiKey: "test-token" },
		);

		expect(message.stopReason).toBe("stop");
		expect(seen).toHaveLength(1);
		expect(seen[0]?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(seen[0]?.providerSessionState).toBeUndefined();
	});

	test("keeps the live Codex session metadata on a local summary", async () => {
		const seen: SimpleStreamOptions[] = [];
		const liveState = new Map<string, ProviderSessionState>();
		await compact(makePreparation(), codexModel(), "test-token", undefined, undefined, {
			sessionId: SESSION_ID,
			providerSessionState: liveState,
			codexCompaction: {
				operationId: "compaction-operation-1",
				trigger: "auto",
				reason: "context_limit",
				phase: "standalone_turn",
				strategy: "memento",
			},
			oneshotRetry: false,
			completeImpl: async (_model, _context, options) => {
				seen.push(options);
				return textReply(seen.length === 1 ? "history summary" : "short summary");
			},
		});

		expect(seen.length).toBe(2);
		for (const options of seen) {
			expect(options.sessionId).toBe(SESSION_ID);
			expect(options.providerSessionState).toBe(liveState);
		}
	});
});
