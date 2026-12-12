import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { AnthropicFallbackCreditHandle, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { textEvents } from "./helpers/tai10-anthropic";
import { testModel } from "./helpers/uai2";

const context: Context = {
	messages: [{ role: "user", content: "live prompt", timestamp: 0 }],
};

const responsesModel = testModel("openai-responses", "openai", "gpt-5-mini", {
	baseUrl: "https://api.openai.com/v1",
});
const azureModel = testModel("azure-openai-responses", "azure", "gpt-5-mini", {
	baseUrl: "https://example.openai.azure.com/openai/v1",
});
const anthropicModel = testModel("anthropic-messages", "anthropic", "claude-sonnet-4-5", {
	baseUrl: "https://api.anthropic.com",
});

const REQUESTED_INCLUDE = "web_search_call.action.sources" as const;

/** The payload `streamSimple` hands the provider, aborted before the request is sent. */
async function builtPayload(
	model: Model<typeof responsesModel.api | typeof azureModel.api>,
): Promise<Record<string, unknown>> {
	const controller = new AbortController();
	let captured: Record<string, unknown> | undefined;
	await streamSimple(model, context, {
		apiKey: "test-key",
		include: [REQUESTED_INCLUDE],
		signal: controller.signal,
		onPayload: payload => {
			captured = payload as Record<string, unknown>;
			controller.abort();
		},
	})
		.result()
		.catch(() => {});
	if (!captured) throw new Error("streamSimple did not build a payload");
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
