import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveSettings, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersOpenaiExternalWebAccess } from "@oh-my-pi/pi-coding-agent/session/settings";
import { authService } from "@oh-my-pi/pi-coding-agent/thread/services/auth";
import { settingsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/settings";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import type { MirrorProbe } from "../fixtures/model-registry-mirror-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const PROVIDER = "unit-search-settings-mirror";
const SOURCE = "unit-search-settings-mirror-extension";

/** A provider whose `webSearch` hook reports what the caller's settings say about live web access. */
function searchConfig(): ProviderConfigInput {
	return {
		baseUrl: "https://unit-search-settings.example.invalid/v1",
		api: "unit-search-settings-api",
		apiKey: "fixture",
		models: [
			{
				id: "runtime-model",
				name: "Runtime model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8_000,
				maxTokens: 1_024,
			},
		],
		webSearch: async params => ({
			provider: "exa",
			answer: String(cfgProvidersOpenaiExternalWebAccess.get(resolveSettings(params.settings))),
			sources: [],
		}),
	};
}

describe("worker search hook settings", () => {
	let dir = "";
	let authStorage: AuthStorage;
	let registry: ModelRegistry;
	let fixture: ServiceWorker<MirrorProbe>;
	let probe: MirrorProbe;

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-search-settings-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		authStorage = createInMemoryAuthStorage();
		registry = new ModelRegistry(authStorage, path.join(dir, "models.yml"), {
			cacheDbPath: path.join(dir, "models.db"),
		});
		// Main's own configuration leaves live web access on; a worker session turns it off.
		await Settings.init({ inMemory: true, overrides: { "providers.openaiExternalWebAccess": true } });
		fixture = await startServiceWorker<MirrorProbe>(
			new URL("../fixtures/model-registry-mirror-worker.ts", import.meta.url),
			[authService, settingsThreadService],
		);
		probe = fixture.probe;
		registry.registerProvider(PROVIDER, searchConfig(), SOURCE);
		// Main batches changes per microtask; let that flush post them ahead of the first probe call.
		await Promise.resolve();
	});

	afterEach(async () => {
		await fixture.stop();
		registry.clearSourceRegistrations([SOURCE]);
		authStorage.close();
		removeSyncWithRetries(dir);
	});

	it("runs with the calling session's settings, not the registry owner's", async () => {
		// One registry mirror, two sessions: the one that turned live web access off must not have
		// it turned back on by the owner's settings.
		const sessionThatDisabledIt = await probe.search(registry, PROVIDER, {
			overrides: { "providers.openaiExternalWebAccess": false },
		});
		const sessionThatKeptIt = await probe.search(registry, PROVIDER);
		expect(sessionThatDisabledIt).toBe("false");
		expect(sessionThatKeptIt).toBe("true");
	});

	it("runs with a worker-local session's own settings", async () => {
		// A session whose settings never came from main at all.
		const detached = await probe.search(registry, PROVIDER, {
			workerLocal: true,
			overrides: { "providers.openaiExternalWebAccess": false },
		});
		expect(detached).toBe("false");
	});
});
