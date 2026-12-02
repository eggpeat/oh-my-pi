/**
 * Built-in status-line presets, rather than the stored custom segment lists,
 * decide which session facts the interactive status model collects: the
 * `hostname` fact under `full`, and no pull-request lookup under `minimal`
 * (which omits `pr`).
 */
import * as os from "node:os";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import { cfgGitEnabled, cfgStatusLinePreset } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { VcsGitRepo, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, flushStatus, statusLine, statusSession } from "./helpers/session-status-line";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(() => {
	disposeStatusLines();
	cfgStatusLinePreset.clearOverride(Settings.instance);
	cfgGitEnabled.clearOverride(Settings.instance);
	vi.restoreAllMocks();
});

/** A git checkout on `feature/preset-facts` with default branch `main`. */
function mockCheckout(): void {
	const git = {
		headSync: () => ({ kind: "ref", branch: "feature/preset-facts" }),
		linkedWorktree: () => null,
		defaultBranch: async () => "main",
	};
	const repository = {
		asGit: () => git,
		statusSummary: async () => ({ staged: 0, unstaged: 0, untracked: 0 }),
	};
	vi.spyOn(vcs, "repoForDisplay").mockReturnValue(repository as unknown as VcsRepo);
	vi.spyOn(vcs, "repo").mockReturnValue(repository as unknown as VcsRepo);
	vi.spyOn(vcs, "git").mockReturnValue(git as unknown as VcsGitRepo);
}

describe("status line built-in preset facts", () => {
	it("collects the hostname a saved full preset shows", () => {
		cfgStatusLinePreset.override(Settings.instance, "full");
		const line = statusLine(statusSession());

		expect(line.facts().hostname).toBe(os.hostname().split(".")[0]);
	});

	it("omits the hostname for a saved preset without the segment", () => {
		cfgStatusLinePreset.override(Settings.instance, "minimal");
		const line = statusLine(statusSession());

		expect(line.facts().hostname).toBeUndefined();
	});

	it("does not look up pull requests omitted by the minimal preset", async () => {
		cfgGitEnabled.override(Settings.instance, true);
		cfgStatusLinePreset.override(Settings.instance, "minimal");
		mockCheckout();
		const lookup = vi.spyOn(statusLineHost, "lookupPullRequest").mockResolvedValue({ exitCode: 1, stdout: "" });
		const line = statusLine(statusSession());

		line.facts();
		await flushStatus();

		expect(line.facts().git?.branch).toBe("feature/preset-facts");
		expect(lookup).not.toHaveBeenCalled();
	});
});
