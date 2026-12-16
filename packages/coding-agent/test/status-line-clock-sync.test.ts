/**
 * The status line's one-second clock starts and stops with what the bar
 * shows: a saved preset that includes `time` (Nerd, not only custom lists)
 * from construction on, a duration-limited loop started while idle, and the
 * viewed session's open activity window across focus switches. A run that
 * ended off-screen must not restart that window, and a restarted countdown
 * must read the current time before its first tick.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import { disposeStatusLines, segmentText, statusLine, statusSession } from "./helpers/session-status-line";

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
		const subagent = statusSession({ runStartedAt: 3_000_000_000 });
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

	it("ticks from construction when the saved Nerd preset shows a clock and no custom lists do", () => {
		vi.useFakeTimers({ now: 6_000_000_000 });
		spyOn(statusLineHost, "getSettings").mockReturnValue({ preset: "nerd" });
		const line = statusLine(statusSession());
		const before = line.facts().now;
		vi.advanceTimersByTime(2_000);
		expect(line.facts().now - before).toBe(2_000);
	});

	it("does not restart the activity timer of a run that ended while another session was on screen", () => {
		vi.useFakeTimers({ now: 5_000_000_000 });
		const main = statusSession();
		const worker = statusSession({
			sessionFile: "/w.jsonl",
			runStartedAt: 5_000_000_000,
			messages: [{ role: "user", timestamp: 5_000_000_000, content: "go" }],
		});
		const line = statusLine(worker, { preset: "custom", leftSegments: ["time_spent"], rightSegments: [] });
		line.markActivityStart();
		vi.advanceTimersByTime(4_000);
		expect(line.facts().activeMs).toBe(4_000);

		line.setSession(main);
		vi.advanceTimersByTime(60_000);
		// The response started at 4s (its timestamp) and finished at 40s (`completedAt`).
		// The finish never reaches this line.
		Object.assign(worker, {
			runStartedAt: undefined,
			isStreaming: false,
			messages: [
				{ role: "user", timestamp: 5_000_000_000, content: "go" },
				{
					role: "assistant",
					timestamp: 5_000_004_000,
					completedAt: 5_000_040_000,
					content: [{ type: "text", text: "done" }],
				},
			],
		});
		line.setSession(worker);
		expect(line.facts().activeMs).toBe(40_000);
		const frozen = line.facts().now;
		vi.advanceTimersByTime(5_000);
		expect(line.facts().now).toBe(frozen);
		expect(line.facts().activeMs).toBe(40_000);
	});

	it("shows a new loop's countdown from the current time when the clock restarts after a long idle", () => {
		vi.useFakeTimers({ now: 4_000_000_000 });
		const line = statusLine(statusSession(), { preset: "custom", leftSegments: [], rightSegments: [] });
		vi.advanceTimersByTime(3_600_000);
		const deadline = Date.now() + 60_000;
		line.setModes({
			loop: { state: "running", limit: { kind: "duration", durationMs: 60_000, deadlineMs: deadline } },
		});
		expect(line.facts().now).toBe(deadline - 60_000);
		expect(segmentText("mode", line.facts(), line.settings())).toContain("1m left");
	});
});
