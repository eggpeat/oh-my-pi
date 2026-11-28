/**
 * Catalog half of the pi-native auth-gateway protocol: `GET /v1/pi/models`.
 *
 * A gateway serves every model it can route as a {@link PiNativeModelSpec}:
 * the facts a client acts on locally (identity, limits, thinking ladder,
 * pricing, and whether a model has a fast lane). Routing state stays on the
 * gateway: base URLs, headers, account entitlements, and provider wire ids
 * (including a fast lane's `routes`) never cross the wire, so a client learns
 * no credential or account detail.
 *
 * A client whose provider rides `transport: "pi-native"` takes that provider's
 * roster from here ({@link fetchPiNativeModels}, wired by
 * `piNativeModelManagerOptions`), so models the gateway discovered at runtime
 * are selectable without being bundled in the client.
 */
import { toModelSpec } from "../provider-models/bundled-references";
import type { Api, FetchImpl, Model, ModelCost, ModelSpec } from "../types";
import { discoveryFetch, isRecord } from "../utils";

/** Fast-lane price a client can act on. The wire-id map stays on the gateway. */
export interface PiNativePriorityLane {
	/** Logical id the lane was listed under; `buildModel` prices it under this id's catalog rules. */
	id: string;
	/** Lane rate card. */
	cost: ModelCost;
}

/** One routable model on the `/v1/pi/models` wire. */
export type PiNativeModelSpec = Pick<
	ModelSpec<Api>,
	| "id"
	| "name"
	| "kind"
	| "api"
	| "provider"
	| "reasoning"
	| "thinking"
	| "input"
	| "contextWindow"
	| "maxContextWindow"
	| "contextWindowAuthoritative"
	| "maxTokens"
	| "cost"
	| "pricingStatus"
	| "premiumMultiplier"
	| "supportsTools"
	| "serviceTiers"
	| "priority"
	| "description"
	| "isNew"
	| "isBeta"
	| "isRecommended"
> & {
	/**
	 * Fast lane the gateway can route, without the wire-id map. Absent when the
	 * served model has no fast lane. A pi-native client uses it to offer `/fast`
	 * and sends `serviceTier: "priority"`; the gateway holds the wire map and
	 * routes the request.
	 */
	priorityLane?: PiNativePriorityLane;
};

/** `GET /v1/pi/models` response body. */
export interface PiNativeModelsResponse {
	models: PiNativeModelSpec[];
}

/** The {@link PiNativeModelSpec} fields of `spec`; both ends drop everything else, including a fast lane's wire ids. */
function pickPiNativeSpec(spec: PiNativeModelSpec): PiNativeModelSpec {
	const priorityLane = piNativePriorityLane(spec.priorityLane);
	return {
		id: spec.id,
		name: spec.name,
		kind: spec.kind,
		api: spec.api,
		provider: spec.provider,
		reasoning: spec.reasoning,
		thinking: spec.thinking,
		input: spec.input,
		contextWindow: spec.contextWindow,
		maxContextWindow: spec.maxContextWindow,
		contextWindowAuthoritative: spec.contextWindowAuthoritative,
		maxTokens: spec.maxTokens,
		cost: spec.cost,
		pricingStatus: spec.pricingStatus,
		premiumMultiplier: spec.premiumMultiplier,
		supportsTools: spec.supportsTools,
		serviceTiers: spec.serviceTiers,
		priority: spec.priority,
		description: spec.description,
		isNew: spec.isNew,
		isBeta: spec.isBeta,
		isRecommended: spec.isRecommended,
		...(priorityLane !== undefined ? { priorityLane } : {}),
	};
}

/** `{ id, cost }` from a lane, or `undefined` when the lane cannot be priced. Wire ids are never copied. */
function piNativePriorityLane(lane: unknown): PiNativePriorityLane | undefined {
	if (!isRecord(lane)) return undefined;
	const id = lane.id;
	const cost = lane.cost;
	if (typeof id !== "string" || id.length === 0 || !isLaneCost(cost)) return undefined;
	return { id, cost };
}

function isLaneCost(value: unknown): value is ModelCost {
	return (
		isRecord(value) &&
		typeof value.input === "number" &&
		Number.isFinite(value.input) &&
		typeof value.output === "number" &&
		Number.isFinite(value.output) &&
		typeof value.cacheRead === "number" &&
		Number.isFinite(value.cacheRead) &&
		typeof value.cacheWrite === "number" &&
		Number.isFinite(value.cacheWrite)
	);
}

/**
 * Project a gateway-served model onto the `/v1/pi/models` wire. Goes through
 * {@link toModelSpec}, so unverified thinking never reaches a client as
 * reasoning capability.
 */
export function toPiNativeModelSpec(model: Model<Api>): PiNativeModelSpec {
	return pickPiNativeSpec(toModelSpec(model));
}

/** Where and as whom to read one provider's roster from a gateway. */
export interface PiNativeModelDiscoveryOptions {
	/** Provider whose rows to keep; the gateway lists every provider it routes. */
	providerId: string;
	/** Gateway root: the `baseUrl` the provider's `/v1/pi/stream` requests post to. */
	baseUrl: string;
	/** Gateway bearer; omitted for a gateway serving without auth. */
	apiKey?: string;
	fetch?: FetchImpl;
}

/**
 * Read `providerId`'s roster from a gateway's `GET /v1/pi/models`, as specs
 * routed at the gateway.
 *
 * Returns `null` when the gateway predates the route (404): the provider then
 * keeps its bundled roster. Malformed rows are skipped. A fast lane is kept as its id and price; wire ids on the row are dropped.
 *
 * @throws when the request fails, the gateway answers any other non-2xx
 * status (e.g. 401 for a wrong bearer), or the body is not a model list.
 */
export async function fetchPiNativeModels(options: PiNativeModelDiscoveryOptions): Promise<ModelSpec<Api>[] | null> {
	const baseUrl = options.baseUrl.replace(/\/+$/, "");
	const url = `${baseUrl}/v1/pi/models`;
	const response = await discoveryFetch(options.fetch)(url, {
		headers: options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {},
	});
	if (response.status === 404) return null;
	if (!response.ok) throw new Error(`auth-gateway answered ${response.status} for ${url}`);
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		throw new Error(`auth-gateway sent no model list from ${url}`);
	}
	const models: ModelSpec<Api>[] = [];
	for (const row of payload.models) {
		if (
			row?.provider !== options.providerId ||
			typeof row.id !== "string" ||
			typeof row.name !== "string" ||
			typeof row.api !== "string" ||
			!Array.isArray(row.input) ||
			typeof row.cost !== "object" ||
			row.cost === null
		) {
			continue;
		}
		models.push({ ...pickPiNativeSpec(row), baseUrl });
	}
	return models;
}
