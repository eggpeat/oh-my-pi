/**
 * Session-scoped Exa credentials recovered from MCP configuration.
 *
 * A key found in the user's own Exa server entry belongs to the session tree
 * that discovered it. It is kept off the process environment and out of the
 * shared credential store: the session's MCP manager (shared only with its own
 * subagents) carries it, and web search reads it there.
 */
import { AuthStorage, type AuthStorageBackend, type KeysApi } from "@oh-my-pi/pi-ai";

const sessionExaKeys = new WeakMap<object, string>();

/** Record (or clear) the Exa key recovered for a session tree's MCP manager. */
export function installSessionExaKey(manager: object | undefined, key: string | undefined): void {
	if (!manager) return;
	if (key) sessionExaKeys.set(manager, key);
	else sessionExaKeys.delete(manager);
}

/** Exa key recovered for a session tree, when one is still installed. */
export function sessionExaApiKey(manager: object | undefined): string | undefined {
	return manager ? sessionExaKeys.get(manager) : undefined;
}

function absentKey(key: string | undefined): key is undefined {
	return key === undefined || key.length === 0;
}

/** Wrap `keys` so `fallbackKey` serves `provider` only when no configured source exists. */
function wrapKeysWithFallback(
	keys: KeysApi,
	provider: string,
	fallbackKey: () => string | undefined,
	description: string,
): KeysApi {
	const fallback = (candidate: string): string | undefined => {
		if (candidate !== provider) return undefined;
		const key = fallbackKey();
		return absentKey(key) ? undefined : key;
	};
	const canUseFallback = (candidate: string): boolean =>
		fallback(candidate) !== undefined && keys.source(candidate) === undefined;

	return {
		get: async (candidate, sessionId, options) => {
			const resolved = await keys.get(candidate, sessionId, options);
			if (resolved !== undefined || !canUseFallback(candidate)) return resolved;
			return fallback(candidate);
		},
		prefetchUsage: (candidate, sessionId, options) => keys.prefetchUsage(candidate, sessionId, options),
		getWithCredential: async (candidate, sessionId, options) => {
			const resolved = await keys.getWithCredential(candidate, sessionId, options);
			if (resolved !== undefined || !canUseFallback(candidate)) return resolved;
			const key = fallback(candidate);
			return key === undefined ? undefined : { apiKey: key };
		},
		peek: async (candidate, options) => {
			const resolved = await keys.peek(candidate, options);
			if (resolved !== undefined || !canUseFallback(candidate)) return resolved;
			return fallback(candidate);
		},
		source: (candidate, options) => {
			const resolved = keys.source(candidate, options);
			if (resolved !== undefined || fallback(candidate) === undefined) return resolved;
			return { kind: "runtime", concrete: true };
		},
		keyless: candidate => (fallback(candidate) !== undefined ? false : keys.keyless(candidate)),
		describe: (candidate, sessionId) => {
			const resolved = keys.describe(candidate, sessionId);
			if (resolved !== undefined || !canUseFallback(candidate)) return resolved;
			return description;
		},
		setRuntime: (candidate, apiKey) => keys.setRuntime(candidate, apiKey),
		removeRuntime: candidate => keys.removeRuntime(candidate),
		setConfig: (candidate, apiKeyConfig, options) => keys.setConfig(candidate, apiKeyConfig, options),
		removeConfig: candidate => keys.removeConfig(candidate),
		clearConfig: () => keys.clearConfig(),
		setResolver: resolver => keys.setResolver(resolver),
		resolver: (candidate, options) =>
			canUseFallback(candidate) ? () => fallback(candidate) : keys.resolver(candidate, options),
	};
}

/**
 * Return an AuthStorage facade whose only behavioral difference is a
 * session-local fallback credential for `provider`. The fallback is below
 * runtime, config, OAuth, login, environment, and stored credentials; when one
 * of those sources exists but fails, it still fails rather than being masked.
 */
export function authStorageWithSessionKeyFallback(
	base: AuthStorage,
	provider: string,
	fallbackKey: () => string | undefined,
	description = "session fallback key",
): AuthStorage {
	const backend: AuthStorageBackend = {
		get credentials() {
			return base.credentials;
		},
		get keys() {
			return wrapKeysWithFallback(base.keys, provider, fallbackKey, description);
		},
		get oauth() {
			return base.oauth;
		},
		get sessions() {
			return base.sessions;
		},
		get usage() {
			return base.usage;
		},
		get health() {
			return base.health;
		},
		get limits() {
			return base.limits;
		},
		get resets() {
			return base.resets;
		},
		get blocks() {
			return base.blocks;
		},
		setAccountPolicies: config => base.setAccountPolicies(config),
		replaceStore: (store, options) => base.replaceStore(store, options),
		close: () => base.close(),
	};
	return new AuthStorage(backend);
}
