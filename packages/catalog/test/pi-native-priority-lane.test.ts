import { describe, expect, test } from "bun:test";
import { realizesPriorityServiceTier, serviceTierFamily } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchPiNativeModels, toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import type { Model } from "@oh-my-pi/pi-catalog/types";

const WIRE_UID = "claude-opus-5-medium-fast";

function devinModel(withLane: boolean): Model<"devin-agent"> {
	return buildModel({
		id: "claude-opus-5",
		name: "Claude Opus 5",
		api: "devin-agent",
		provider: "devin",
		baseUrl: "https://api.devin.ai",
		reasoning: true,
		input: ["text"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_000,
		...(withLane
			? {
					priorityLane: {
						id: "claude-opus-5-fast",
						routes: { "claude-opus-5-medium": WIRE_UID },
						cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 0 },
					},
				}
			: {}),
	});
}

describe("pi-native Devin priority lane", () => {
	test("keeps fast-lane availability and price, and drops wire ids", async () => {
		const model = devinModel(true);
		const lane = model.priorityLane;
		if (lane === undefined) throw new Error("expected a fast lane");
		const served = toPiNativeModelSpec(model);

		expect(served.priorityLane).toEqual({
			id: "claude-opus-5-fast",
			cost: lane.cost,
		});
		expect(JSON.stringify(served)).not.toContain(WIRE_UID);

		const fetched = await fetchPiNativeModels({
			providerId: "devin",
			baseUrl: "http://gateway.test",
			fetch: async () => Response.json({ models: [served] }),
		});
		expect(fetched).toHaveLength(1);
		expect(fetched?.[0]?.priorityLane).toEqual(served.priorityLane);
		expect(JSON.stringify(fetched)).not.toContain(WIRE_UID);

		const client = buildModel(fetched![0]!);
		expect(client.priorityLane?.cost).toEqual(lane.cost);
		expect(serviceTierFamily(client)).toBe("devin");
		expect(realizesPriorityServiceTier("priority", client)).toBe(true);
		expect(client.priorityLane?.routes).toBeUndefined();
		expect(JSON.stringify(client.priorityLane)).not.toContain(WIRE_UID);
	});

	test("drops wire ids a gateway included on the lane", async () => {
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
				routes: { "claude-opus-5-medium": WIRE_UID },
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
		});
		expect(JSON.stringify(fetched)).not.toContain(WIRE_UID);
		expect(serviceTierFamily(buildModel(fetched![0]!))).toBe("devin");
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
