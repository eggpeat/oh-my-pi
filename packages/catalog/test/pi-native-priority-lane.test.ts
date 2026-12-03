import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { AuthGatewayClientTable, createAuthGatewayRouter, hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { realizesPriorityServiceTier, serviceTierFamily } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	GetChatMessageRequestSchema,
	GetChatMessageResponseSchema,
	GetUserJwtResponseSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { fetchPiNativeModels, toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { createModelManager } from "@oh-my-pi/pi-catalog/model-manager";
import { piNativeModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/special";
import type { Model } from "@oh-my-pi/pi-catalog/types";

const STANDARD_UID = "claude-opus-5-medium";
const WIRE_UID = "claude-opus-5-medium-fast";

function devinModel(withLane: boolean): Model<"devin-agent"> {
	return buildModel({
		id: "claude-opus-5",
		name: "Claude Opus 5",
		api: "devin-agent",
		provider: "devin",
		baseUrl: "https://api.devin.ai",
		requestModelId: STANDARD_UID,
		reasoning: true,
		input: ["text"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_000,
		...(withLane
			? {
					priorityLane: {
						id: "claude-opus-5-fast",
						routes: { [STANDARD_UID]: WIRE_UID },
						cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 0 },
					},
				}
			: {}),
	});
}

function frameConnectMessage(payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(5 + payload.length);
	const view = new DataView(out.buffer);
	view.setUint8(0, 0);
	view.setUint32(1, payload.length, false);
	out.set(payload, 5);
	return out;
}

function decodeChatModelUid(body: RequestInit["body"]): string {
	const framed = new Uint8Array(body as ArrayBuffer);
	const length = new DataView(framed.buffer, framed.byteOffset, framed.byteLength).getUint32(1, false);
	const message = framed.subarray(5, 5 + length);
	return fromBinary(GetChatMessageRequestSchema, framed[0] & 0x01 ? gunzipSync(message) : message).chatModelUid;
}

describe("pi-native Devin priority lane", () => {
	test("keeps fast-lane availability and price, sends no routes on the wire, and reads an empty routes map", async () => {
		const model = devinModel(true);
		const lane = model.priorityLane;
		if (lane === undefined) throw new Error("expected a fast lane");
		const [served] = [model].map(toPiNativeModelSpec);

		expect(served.priorityLane).toEqual({
			id: "claude-opus-5-fast",
			cost: lane.cost,
		});
		expect("routes" in served.priorityLane!).toBe(false);
		expect(JSON.stringify(served)).not.toContain(WIRE_UID);

		const fetched = await fetchPiNativeModels({
			providerId: "devin",
			baseUrl: "http://gateway.test",
			fetch: async () => Response.json({ models: [served] }),
		});
		expect(fetched).toHaveLength(1);
		expect(fetched?.[0]?.priorityLane).toEqual({
			...served.priorityLane!,
			routes: {},
		});
		expect(JSON.stringify(fetched)).not.toContain(WIRE_UID);

		const client = buildModel(fetched![0]!);
		if (!client.priorityLane) throw new Error("expected client priority lane");
		expect(client.priorityLane.cost).toEqual(lane.cost);
		expect(client.priorityLane.routes).toEqual({});
		expect(client.priorityLane.routes[STANDARD_UID]).toBeUndefined();
		expect(serviceTierFamily(client)).toBe("devin");
		expect(realizesPriorityServiceTier("priority", client)).toBe(true);
		expect(JSON.stringify(client.priorityLane)).not.toContain(WIRE_UID);
	});

	test("advertises the lane to unrestricted gateway callers, omits it for restricted clients, and keeps the billing restriction", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-native-devin-lane-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("devin", "up");
		const servedModel = devinModel(true);
		const seenChatModelUids: string[] = [];
		const authPayload = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "ok" }));
		const chatFrame = frameConnectMessage(
			toBinary(
				GetChatMessageResponseSchema,
				create(GetChatMessageResponseSchema, {
					messageId: "msg-1",
					stopReason: StopReason.STOP_PATTERN,
				}),
			),
		);
		const router = createAuthGatewayRouter({
			storage,
			resolveModel: () => servedModel,
			listModels: () => [servedModel],
			fetch: async (input, init) => {
				if (String(input).includes("GetUserJwt")) return new Response(authPayload);
				seenChatModelUids.push(decodeChatModelUid(init?.body));
				return new Response(chatFrame);
			},
		});
		const clients = new AuthGatewayClientTable(storage.sessions, new Set(["ops"]));
		clients.set([{ name: "ci", tokenSha256: hashAuthGatewayToken("ci") }]);
		const restricted = clients.authenticate("ci");
		if (!restricted) throw new Error("expected restricted client");
		const release = restricted.retain();

		try {
			const unrestrictedFetched = await fetchPiNativeModels({
				providerId: "devin",
				baseUrl: "http://gateway.test",
				fetch: async input => router.route(new Request(String(input)), "test"),
			});
			const unrestrictedClient = buildModel(unrestrictedFetched![0]!);
			expect(serviceTierFamily(unrestrictedClient)).toBe("devin");
			expect(realizesPriorityServiceTier("priority", unrestrictedClient)).toBe(true);

			const restrictedFetched = await fetchPiNativeModels({
				providerId: "devin",
				baseUrl: "http://gateway.test",
				fetch: async input => router.route(new Request(String(input)), "test", restricted),
			});
			expect(restrictedFetched?.[0]?.priorityLane).toBeUndefined();
			const restrictedClient = buildModel(restrictedFetched![0]!);
			expect(serviceTierFamily(restrictedClient)).toBeUndefined();
			expect(realizesPriorityServiceTier("priority", restrictedClient)).toBe(false);

			const streamBody = JSON.stringify({
				modelId: "devin/claude-opus-5",
				context: { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
				options: { serviceTier: "priority" },
				stream: false,
			});
			const unrestrictedStream = await router.route(
				new Request("http://gateway.test/v1/pi/stream", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: streamBody,
				}),
				"test",
			);
			expect(unrestrictedStream.status).toBe(200);

			const restrictedStream = await router.route(
				new Request("http://gateway.test/v1/pi/stream", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: streamBody,
				}),
				"test",
				restricted,
			);
			expect(restrictedStream.status).toBe(200);
			expect(seenChatModelUids).toEqual([WIRE_UID, STANDARD_UID]);
		} finally {
			release();
			router.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test("replaces wire ids a gateway included on the lane with an empty routes map", async () => {
		const leaked = {
			id: "claude-opus-5",
			name: "Claude Opus 5",
			api: "devin-agent",
			provider: "devin",
			reasoning: true,
			input: ["text"],
			cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
			priorityLane: {
				id: "claude-opus-5-fast",
				routes: { [STANDARD_UID]: WIRE_UID },
				cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 0 },
			},
		};
		const fetched = await fetchPiNativeModels({
			providerId: "devin",
			baseUrl: "http://gateway.test",
			fetch: async () => Response.json({ models: [leaked] }),
		});

		expect(fetched?.[0]?.priorityLane).toEqual({
			id: "claude-opus-5-fast",
			cost: leaked.priorityLane.cost,
			routes: {},
		});
		expect(JSON.stringify(fetched)).not.toContain(WIRE_UID);
		expect(serviceTierFamily(buildModel(fetched![0]!))).toBe("devin");
	});

	test("drops only a malformed priority-lane price schedule while keeping the model", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-native-devin-schedule-"));
		const malformedLaneRow = {
			id: "claude-opus-5",
			name: "Claude Opus 5",
			api: "devin-agent",
			provider: "devin",
			reasoning: true,
			input: ["text"],
			cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
			priorityLane: {
				id: "claude-opus-5-fast",
				cost: {
					input: 10,
					output: 50,
					cacheRead: 1,
					cacheWrite: 0,
					timeBased: {
						offPeakMultiplier: 1,
						peakWindows: [],
						effectiveRates: [
							{ effectiveFrom: -8640000000000000, input: 10, output: 50, cacheRead: 1, cacheWrite: 0 },
							null,
						],
					},
				},
			},
		};

		try {
			const manager = createModelManager({
				...piNativeModelManagerOptions({
					providerId: "devin",
					baseUrl: "http://gateway.test",
					cacheProviderId: "devin:malformed-lane-schedule",
					fetch: async () => Response.json({ models: [malformedLaneRow] }),
				}),
				cacheDbPath: path.join(dir, "models.db"),
			});
			const resolved = await manager.refresh("online");
			expect(resolved.fetchError).toBeUndefined();
			expect(resolved.models.map(model => model.id)).toEqual(["claude-opus-5"]);
			expect(resolved.models[0]?.priorityLane).toBeUndefined();
			expect(serviceTierFamily(resolved.models[0]!)).toBeUndefined();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test("does not advertise a fast lane the served model does not have", async () => {
		const served = toPiNativeModelSpec(devinModel(false));
		expect(served.priorityLane).toBeUndefined();

		const fetched = await fetchPiNativeModels({
			providerId: "devin",
			baseUrl: "http://gateway.test",
			fetch: async () => Response.json({ models: [served] }),
		});
		expect(fetched?.[0]?.priorityLane).toBeUndefined();
		expect(serviceTierFamily(buildModel(fetched![0]!))).toBeUndefined();
		expect(realizesPriorityServiceTier("priority", buildModel(fetched![0]!))).toBe(false);
	});
});
