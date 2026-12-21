/**
 * SessionStatusLine gates the facts it computes on the segments the selected
 * preset renders. Built-in presets ignore the stored custom segment lists, so
 * `full`/`nerd` must still produce their hostname, cache and clock facts, and
 * `minimal` must not start work for segments it does not show.
 */
import * as os from "node:os";
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { CUSTOM_STATUS_LINE_DEFAULTS } from "../src/config/status-line-schema";
import { Settings } from "../src/config/settings";
import { cfgGitEnabled } from "../src/modes/settings";
import { statusLineHost } from "../src/modes/status-line-host";
import { github } from "../src/utils/github";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { CLEAN, gitRepo, mockRepos, PR_7, refHead, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	cfgGitEnabled.clearOverride(Settings.instance);
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** The stored custom lists a built-in preset must ignore. */
const STORED_CUSTOM = {
	leftSegments: [...CUSTOM_STATUS_LINE_DEFAULTS.left],
	rightSegments: [...CUSTOM_STATUS_LINE_DEFAULTS.right],
};

/** Keep git reads off the developer's checkout while the preset is exercised. */
function disableGitReads() {
	cfgGitEnabled.override(Settings.instance, false);
	// `git.childRepoDiscovery` would otherwise scan the real cwd for a checkout.
	spyOn(statusLineHost, "resolveActiveRepo").mockReturnValue(null);
	const repo = spyOn(vcs, "repo").mockReturnValue(null);
	const display = spyOn(vcs, "repoForDisplay").mockReturnValue(null);
	return { repo, display };
}

function cacheSession() {
	return statusSession({
		getContextUsage: () => ({ tokens: 300, contextWindow: 20_000, percent: 1.5 }),
		getPromptCacheStatus: (_now: number, nextTokens: number) => ({ nextTokens }),
	});
}

describe("built-in preset segment facts", () => {
	it.each(["full", "nerd"] as const)("computes hostname and prompt cache for the %s preset", preset => {
		const { repo, display } = disableGitReads();
		const line = statusLine(cacheSession(), { preset, ...STORED_CUSTOM });
		const facts = line.facts();

		expect(facts.hostname).toBe(os.hostname().split(".")[0]);
		expect(facts.promptCache).toMatchObject({ nextTokens: 300 });
		expect(repo).not.toHaveBeenCalled();
		expect(display).not.toHaveBeenCalled();
	});

	it.each(["full", "nerd"] as const)("advances the clock and active time for the %s preset", preset => {
		vi.useFakeTimers({ now: 1_000_000 });
		disableGitReads();
		const line = statusLine(statusSession(), { preset, ...STORED_CUSTOM });
		const started = line.facts().now;
		line.markActivityStart();

		vi.advanceTimersByTime(2_000);

		expect(line.facts().now - started).toBe(2_000);
		expect(line.facts().activeMs).toBe(2_000);
	});

	it("does not look up a pull request for the minimal preset", async () => {
		const statusSummary = vi.fn(async () => CLEAN);
		mockRepos(
			gitRepo("/repo/minimal-preset", () => refHead("feature/minimal"), statusSummary, {
				defaultBranch: async () => "main",
			}),
		);
		spyOn(vcs, "git").mockReturnValue(null);
		// No child-repo discovery: the only repository is the mocked one.
		spyOn(statusLineHost, "resolveActiveRepo").mockReturnValue(null);
		const gh = spyOn(github, "run").mockResolvedValue(PR_7);
		const line = statusLine(statusSession(), { preset: "minimal", ...STORED_CUSTOM });

		lineText(line);
		await flushStatus();

		expect(statusSummary).toHaveBeenCalled();
		expect(gh).not.toHaveBeenCalled();
	});

	it("does not arm the tariff timer for the minimal preset", () => {
		vi.useFakeTimers({ now: Date.UTC(2026, 0, 5, 7, 59, 0) });
		disableGitReads();
		const cost = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			timeBased: {
				offPeakMultiplier: 0.5,
				peakWindows: [{ weekdays: [1], startMinute: 8 * 60, endMinute: 17 * 60 }],
			},
		};
		const model = { id: "m", provider: "p", input: ["text"], contextWindow: 1_000, cost };
		const line = statusLine(statusSession({ model, state: { messages: [], model } }), {
			preset: "minimal",
			...STORED_CUSTOM,
		});
		const timers = vi.getTimerCount();

		line.facts();

		expect(vi.getTimerCount()).toBe(timers);
	});
});
