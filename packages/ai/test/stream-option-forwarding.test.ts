import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	AnthropicFallbackCreditHandle,
	Context,
	FetchImpl,
	Model,
	ProviderSessionState,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createCodexModel } from "./helpers";
import {
	type CapturedRequest,
	captureFetch as captureFactoryFetch,
	factoryModel,
	responsesChunks,
	workosJwt,
} from "./helpers/factory-droid";
import { captureFetch, createCodexTestToken } from "./helpers/tai5";
import { textEvents } from "./helpers/tai10-anthropic";
import { sseResponse } from "./helpers/uai5";
import { testModel } from "./helpers/uai2";

const context: Context = {
	messages: [{ role: "user", content: "live prompt", timestamp: 0 }],
};

/** Loopback, not a public host: a dropped fetch still cannot leave this machine. */
const LOOPBACK = "http://127.0.0.1:9";

const responsesModel = testModel("openai-responses", "openai", "gpt-5-mini", {
	baseUrl: LOOPBACK,
	preferWebsockets: false,
});
const azureModel = testModel("azure-openai-responses", "azure", "gpt-5-mini", {
	baseUrl: LOOPBACK,
	preferWebsockets: false,
});
const anthropicModel = testModel("anthropic-messages", "anthropic", "claude-sonnet-4-5", {
	baseUrl: LOOPBACK,
});

const REQUESTED_INCLUDE = "web_search_call.action.sources" as const;

/** The body `streamSimple` sends, answered by a local fetch so a failing assertion never leaves the machine. */
async function builtPayload(
	model: Model<typeof responsesModel.api | typeof azureModel.api>,
): Promise<Record<string, unknown>> {
	let captured: Record<string, unknown> | undefined;
	const fetch: FetchImpl = async (_url, init) => {
		captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return responsesSse("resp_include");
	};
	await streamSimple(model, context, {
		apiKey: "test-key",
		include: [REQUESTED_INCLUDE],
		fetch,
		preferWebsockets: false,
	}).result();
	if (!captured) throw new Error("streamSimple did not send a local request");
	return captured;
}

function anthropicSse(text: string): Response {
	const body = textEvents(text)
		.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream", "request-id": "req_ok" },
	});
}

describe("streamSimple keeps provider options that mapOptionsForApi used to drop", () => {
	// A caller-requested include field never reaches Responses providers if the mapper drops it.
	it.each([
		["openai responses", responsesModel],
		["azure responses", azureModel],
	] as const)("puts the requested include field on the %s request", async (_label, model) => {
		const payload = await builtPayload(model);
		expect(payload.include).toContain(REQUESTED_INCLUDE);
	});

	// Fallback credit is redeemed from the frozen body. A fresh request means the credit was dropped.
	it("redeems Anthropic fallback credit from the frozen request", async () => {
		const redemption: AnthropicFallbackCreditHandle = {
			token: "credit-token",
			prefillClaim: false,
			params: {
				model: "claude-sonnet-4-5",
				messages: [{ role: "user", content: "frozen prompt" }],
				max_tokens: 16,
				stream: true,
			},
			expiresAt: 4_102_444_800_000,
		};
		let body: Record<string, unknown> | undefined;
		const fetch: FetchImpl = async (_url, init) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response("{}", { status: 400 });
		};
		await streamSimple(anthropicModel, context, {
			apiKey: "test-key",
			fetch,
			fallbackCreditRedemption: redemption,
		}).result();
		expect(body?.fallback_credit_token).toBe("credit-token");
		expect(JSON.stringify(body?.messages)).toContain("frozen prompt");
	});

	// Without the caller's wait hook the provider sleeps on its own backoff, so a 529 retry is not instant.
	it("uses the caller's provider retry wait for an Anthropic overload retry", async () => {
		const waits: number[] = [];
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls++;
			if (calls === 1) {
				return new Response(
					JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "overloaded" } }),
					{ status: 529, headers: { "content-type": "application/json" } },
				);
			}
			return anthropicSse("retried");
		};
		const result = await streamSimple(anthropicModel, context, {
			apiKey: "test-key",
			fetch,
			providerRetryWait: async delayMs => {
				waits.push(delayMs);
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(waits.length).toBeGreaterThan(0);
		expect(waits[0]).toBeGreaterThan(0);
	});
});

const effortModel = buildModel({
	id: "gpt-6-astra",
	name: "GPT-6 Astra",
	api: "openai-responses",
	provider: "openai",
	baseUrl: LOOPBACK,
	reasoning: true,
	preferWebsockets: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 272_000,
	maxTokens: 128_000,
	compat: { supportsConfigurationUpdate: true },
});

function responsesSse(id: string): Response {
	return sseResponse([
		{ type: "response.created", response: { id, status: "in_progress" } },
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: `msg_${id}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "ok" }],
			},
		},
		{
			type: "response.completed",
			response: {
				id,
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
			},
		},
	]);
}

function configurationUpdates(body: Record<string, unknown> | undefined): string[] {
	const input = body?.input;
	if (!Array.isArray(input)) return [];
	return input.flatMap(item => {
		if (typeof item !== "object" || item === null || !("type" in item) || item.type !== "configuration_update") {
			return [];
		}
		const reasoning = "reasoning" in item ? item.reasoning : undefined;
		const effort =
			typeof reasoning === "object" && reasoning !== null && "effort" in reasoning ? reasoning.effort : undefined;
		return typeof effort === "string" ? [effort] : [];
	});
}

/**
 * A forked request that shares the main session id must not rewrite that
 * session's effort baseline. The follow-up rewrites the history, so a mutated
 * baseline is discarded and the follow-up re-baselines at "high".
 */
async function assertForkLeavesMainEffortUnchanged(
	model: Model<"openai-responses" | "openai-codex-responses" | "factory-droid-agent">,
	apiKey: string,
	fetch: FetchImpl,
	latestBody: () => Record<string, unknown> | undefined,
): Promise<void> {
	const providerSessionState = new Map<string, ProviderSessionState>();
	const session = {
		apiKey,
		fetch,
		providerSessionState,
		sessionId: "main-session",
		preferWebsockets: false,
		statefulResponses: false,
	};
	const firstUser = { role: "user" as const, content: "one", timestamp: 1 };
	const first = await streamSimple(model, { messages: [firstUser] }, { ...session, reasoning: Effort.Low }).result();
	expect(first.stopReason).toBe("stop");
	const side = await streamSimple(
		model,
		{ messages: [firstUser, first, { role: "user", content: "side", timestamp: 2 }] },
		{ ...session, reasoning: Effort.High, forkEffortControls: true },
	).result();
	expect(side.stopReason).toBe("stop");
	const followUp = await streamSimple(
		model,
		{ messages: [{ role: "user", content: "other", timestamp: 3 }] },
		{ ...session, reasoning: Effort.High },
	).result();
	expect(followUp.stopReason).toBe("stop");
	const last = latestBody();
	expect((last?.reasoning as { effort?: string } | undefined)?.effort).toBe("low");
	expect(configurationUpdates(last)).toContain("high");
}

describe("streamSimple forks effort controls instead of rewriting the main session", () => {
	it("keeps a Responses side request from changing the main session effort", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		const fetch: FetchImpl = async (_url, init) => {
			bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return responsesSse(`resp_${bodies.length}`);
		};
		await assertForkLeavesMainEffortUnchanged(effortModel, "test-key", fetch, () => bodies.at(-1));
	});

	it("keeps a Codex side request from changing the main session effort", async () => {
		const fetch = captureFetch();
		const model = createCodexModel("gpt-6-astra", {
			preferWebsockets: false,
			baseUrl: LOOPBACK,
			compat: { supportsConfigurationUpdate: true },
		});
		await assertForkLeavesMainEffortUnchanged(
			model,
			createCodexTestToken(),
			fetch,
			() => fetch.requests.at(-1)?.body,
		);
	});

	it("keeps a Factory Droid GPT-6 Luna side request from changing the main session effort", async () => {
		const captured: CapturedRequest[] = [];
		const model = {
			...factoryModel("gpt-6-luna", ["openai"]),
			baseUrl: LOOPBACK,
			preferWebsockets: false,
		};
		await assertForkLeavesMainEffortUnchanged(
			model,
			workosJwt({ external_org_id: "org-1" }),
			captureFactoryFetch(captured, responsesChunks("ok")) as FetchImpl,
			() => captured.at(-1)?.body,
		);
	});
});
