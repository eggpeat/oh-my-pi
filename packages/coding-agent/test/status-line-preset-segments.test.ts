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
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { mockFeatureCheckout } from "./helpers/ucodingagen13";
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

/** A saved preset with git off, so a fact read cannot start a real checkout or `gh pr view`. */
function savedPreset(preset: "full" | "minimal") {
	cfgGitEnabled.override(Settings.instance, false);
	cfgStatusLinePreset.override(Settings.instance, preset);
	const repo = vi.spyOn(vcs, "repo");
	const display = vi.spyOn(vcs, "repoForDisplay");
	return {
		line: statusLine(statusSession()),
		gitReads: () => repo.mock.calls.length + display.mock.calls.length,
	};
}

describe("status line built-in preset facts", () => {
	it("collects the hostname a saved full preset shows", () => {
		const { line, gitReads } = savedPreset("full");

		expect(line.facts().hostname).toBe(os.hostname().split(".")[0]);
		expect(gitReads()).toBe(0);
	});

	it("omits the hostname for a saved preset without the segment", () => {
		const { line, gitReads } = savedPreset("minimal");

		expect(line.facts().hostname).toBeUndefined();
		expect(gitReads()).toBe(0);
	});

	it("does not look up pull requests omitted by the minimal preset", async () => {
		cfgGitEnabled.override(Settings.instance, true);
		cfgStatusLinePreset.override(Settings.instance, "minimal");
		mockFeatureCheckout();
		const lookup = vi.spyOn(statusLineHost, "lookupPullRequest").mockResolvedValue({ exitCode: 1, stdout: "" });
		const line = statusLine(statusSession());

		line.facts();
		await flushStatus();

		expect(line.facts().git?.branch).toBe("feature/preset-facts");
		expect(lookup).not.toHaveBeenCalled();
	});
});
