/**
 * The status line's one-second clock starts and stops with what the bar
 * shows: a `time` segment in the saved settings from construction on, a
 * duration-limited loop started while idle, and the viewed session's open
 * activity window across focus switches. Every other path that changes those
 * facts (turn starts and ends, settings edits) already resynced the timer;
 * construction, `setSession` and `setModes` must too.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeStatusLines, statusLine, statusSession } from "./helpers/session-status-line";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({
		inMemory: true,
		overrides: { "statusLine.preset": "custom", "statusLine.leftSegments": ["time"] },
	});
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(() => {
	disposeStatusLines();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("status line clock sync", () => {
	it("ticks from construction when the saved settings show a time segment", () => {
		vi.useFakeTimers({ now: 1_000_000_000 });
		const line = statusLine(statusSession());
		const before = line.facts().now;
		vi.advanceTimersByTime(2_000);
		expect(line.facts().now).toBeGreaterThan(before);
	});

	it("runs the clock for a duration-limited loop started while idle and stops it when the loop ends", () => {
		vi.useFakeTimers({ now: 2_000_000_000 });
		const line = statusLine(statusSession(), { preset: "custom", leftSegments: [], rightSegments: [] });
		expect(line.facts().now).toBe(2_000_000_000);

		line.setModes({
			loop: { state: "running", limit: { kind: "duration", durationMs: 60_000, deadlineMs: 2_060_000_000 } },
		});
		vi.advanceTimersByTime(1_000);
		expect(line.facts().now).toBe(2_000_001_000);

		line.setModes({ loop: undefined });
		vi.advanceTimersByTime(5_000);
		expect(line.facts().now).toBe(2_000_001_000);
	});

	it("follows the viewed session's open activity window across focus switches", () => {
		vi.useFakeTimers({ now: 3_000_000_000 });
		const main = statusSession();
		const subagent = statusSession();
		const line = statusLine(subagent, { preset: "custom", leftSegments: ["time_spent"], rightSegments: [] });

		// The subagent is mid-run: its open window keeps the clock ticking.
		line.markActivityStart();
		vi.advanceTimersByTime(1_000);
		expect(line.facts().now).toBe(3_000_001_000);

		// Focusing the idle main session leaves nothing clock-driven shown.
		line.setSession(main);
		vi.advanceTimersByTime(5_000);
		expect(line.facts().now).toBe(3_000_001_000);

		// Focusing the still-running subagent restarts the clock for its window.
		line.setSession(subagent);
		vi.advanceTimersByTime(1_000);
		expect(line.facts().now).toBe(3_000_007_000);
	});
});
