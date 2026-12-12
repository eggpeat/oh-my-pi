import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { GetUserJwtResponseSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { modelFixture, sseResponse, userContext } from "./helpers/uai9";

const context: Context = userContext("hi", 1);

// Budget-thinking Gemini models: with reasoning requested, mapOptionsForApi
// takes the thinking-budget branch, which must still forward serviceTier.
const gemini = modelFixture({
	id: "gemini-2.5-pro-test",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	reasoning: true,
	thinking: { mode: "budget", efforts: [Effort.High] },
});
const vertex = modelFixture({
	id: "gemini-2.5-pro-test",
	api: "google-vertex",
	provider: "google-vertex",
	baseUrl: "https://us-central1-aiplatform.googleapis.com",
	reasoning: true,
	thinking: { mode: "budget", efforts: [Effort.High] },
});

interface GoogleWire {
	headers: Headers;
	body: {
		serviceTier?: string;
		generationConfig?: { thinkingConfig?: { includeThoughts?: boolean } };
	};
}

async function captureGoogle(
	model: typeof gemini | typeof vertex,
	options: { reasoning: Effort; serviceTier: "priority" },
): Promise<GoogleWire> {
	let wire: GoogleWire | undefined;
	const fetch: FetchImpl = async (_url, init) => {
		wire = { headers: new Headers(init?.headers), body: JSON.parse(requestBodyText(init) ?? "{}") };
		return sseResponse([{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }]);
	};
	await streamSimple(model, context, { apiKey: "k", fetch, ...options }).result();
	if (!wire) throw new Error("Google request was not captured");
	return wire;
}

describe("Google option mapping (google-generative-ai / google-vertex)", () => {
	it("forwards serviceTier on the budget-thinking branch of google-generative-ai", async () => {
		const wire = await captureGoogle(gemini, { reasoning: Effort.High, serviceTier: "priority" });
		expect(wire.body.generationConfig?.thinkingConfig?.includeThoughts).toBe(true);
		expect(wire.body.serviceTier).toBe("priority");
	});

	it("forwards serviceTier on the budget-thinking branch of google-vertex", async () => {
		const wire = await captureGoogle(vertex, { reasoning: Effort.High, serviceTier: "priority" });
		expect(wire.body.generationConfig?.thinkingConfig?.includeThoughts).toBe(true);
		// Vertex ignores a body serviceTier; the tier rides the documented header.
		expect(wire.body.serviceTier).toBeUndefined();
		expect(wire.headers.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBe("priority");
	});
});

// Only `high` is supported, so a forced-off `low` request would throw in the
// effort lookup if mapOptionsForApi did not skip it once thinking is off.
const ollama = modelFixture({
	id: "test-thinker",
	api: "ollama-chat",
	provider: "ollama",
	baseUrl: "http://127.0.0.1:11434",
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.High] },
});

async function captureOllamaThink(options: {
	reasoning: Effort;
	forceReasoningOff?: boolean;
	disableReasoning?: boolean;
}): Promise<unknown> {
	let body: { think?: unknown } | undefined;
	const fetch: FetchImpl = async (_url, init) => {
		body = JSON.parse(requestBodyText(init) ?? "{}");
		return new Response('{"message":{"content":"ok"},"done":true,"prompt_eval_count":1,"eval_count":1}\n');
	};
	await streamSimple(ollama, context, { apiKey: "k", fetch, ...options }).result();
	if (!body) throw new Error("Ollama request was not captured");
	return body.think;
}

describe("ollama-chat option mapping", () => {
	it("sends think false when forceReasoningOff replaces native thinking", async () => {
		expect(await captureOllamaThink({ reasoning: Effort.High, forceReasoningOff: true })).toBe(false);
	});

	it("sends think false for a forced-off request whose level the model does not support", async () => {
		expect(await captureOllamaThink({ reasoning: Effort.Low, forceReasoningOff: true })).toBe(false);
	});

	it("sends think false for a forced-off persistent request", async () => {
		expect(await captureOllamaThink({ reasoning: Effort.Persistent, forceReasoningOff: true })).toBe(false);
	});

	it("sends think false for a disabled persistent request", async () => {
		expect(await captureOllamaThink({ reasoning: Effort.Persistent, disableReasoning: true })).toBe(false);
	});

	it("sends the effort level when forceReasoningOff is unset", async () => {
		expect(await captureOllamaThink({ reasoning: Effort.High })).toBe("high");
	});
});

// A Devin model whose thinking effort routes to a different wire SKU.
const devin = modelFixture({
	id: "devin-router-test",
	api: "devin-agent",
	provider: "devin",
	baseUrl: "https://server.codeium.com",
	reasoning: true,
	requestModelId: "devin-base-sku",
	thinking: {
		mode: "effort",
		efforts: [Effort.High],
		effortRouting: { off: "devin-base-sku", high: "devin-thinking-sku" },
	},
});

// Captures the chat model uid through the provider's onPayload hook. The chat
// response is irrelevant once the payload is captured, so the turn is aborted.
async function captureDevinChatModelUid(options: { reasoning: Effort; forceReasoningOff?: boolean }): Promise<string> {
	const authPayload = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));
	const controller = new AbortController();
	let chatModelUid: string | undefined;
	const fetch: FetchImpl = async input => {
		if (String(input).includes("GetUserJwt")) return new Response(authPayload);
		return new Response(new Uint8Array());
	};
	await streamSimple(devin, context, {
		apiKey: "token",
		fetch,
		signal: controller.signal,
		...options,
		onPayload: payload => {
			if (payload && typeof payload === "object" && "chatModelUid" in payload) {
				const uid = payload.chatModelUid;
				if (typeof uid === "string") chatModelUid = uid;
			}
			controller.abort();
		},
	}).result();
	if (chatModelUid === undefined) throw new Error("Devin chat model was not captured");
	return chatModelUid;
}

describe("devin-agent option mapping", () => {
	it("resolves the non-thinking wire SKU when forceReasoningOff is set", async () => {
		expect(await captureDevinChatModelUid({ reasoning: Effort.High, forceReasoningOff: true })).toBe(
			"devin-base-sku",
		);
	});

	it("resolves the non-thinking wire SKU for a forced-off persistent request", async () => {
		expect(await captureDevinChatModelUid({ reasoning: Effort.Persistent, forceReasoningOff: true })).toBe(
			"devin-base-sku",
		);
	});

	it("resolves the thinking wire SKU when forceReasoningOff is unset", async () => {
		expect(await captureDevinChatModelUid({ reasoning: Effort.High })).toBe("devin-thinking-sku");
	});
});
