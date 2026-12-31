/**
 * Contract: `ci-robo-egg.ts` turns a test command's output into the `suite.json` robo-egg reads,
 * with failing test ids in the shape its own Bun parser (`robo_egg/checks.py`, `failing_tests`)
 * produces: `<file>.test.ts > <name>` under a chunk or a `bun test` file header, each id once, and
 * a report that re-reads to the same ids and the same "cannot tell every failing test" reason.
 *
 * If this regresses, robo-egg compares the wrong ids against the base branch's run and judges a
 * change on failures it does not have (or misses the ones it does).
 */
import { describe, expect, test } from "bun:test";
import {
	buildScopedSuiteSteps,
	capLog,
	formatScopedPackageFailures,
	parseArgs,
	parseBunFailures,
	partitionRelatedChunks,
	suiteReport,
} from "./ci-robo-egg";

const CHUNK_REPORT = [
	"bun test v1.4.4",
	"packages/utils: 12 pass, 0 fail",
	"✗ packages/agent (exit 1)",
	"  ✗ packages/agent/src/loop.test.ts > retries a failed tool call",
	"  ✗ packages/agent/src/loop.test.ts > stops after three tries",
	"✗ packages/tui (exit 1)",
	"  ✗ packages/tui/src/render.test.ts > wraps a long line",
	" 2 chunks passed",
].join("\n");

describe("parseBunFailures", () => {
	test("reads the oh-my-pi runner's chunk report as file > name ids", () => {
		const found = parseBunFailures(CHUNK_REPORT);
		expect(found.ids).toEqual([
			"packages/agent/src/loop.test.ts > retries a failed tool call",
			"packages/agent/src/loop.test.ts > stops after three tries",
			"packages/tui/src/render.test.ts > wraps a long line",
		]);
		expect(found.unread).toBe("");
		expect(found.collectionBroken).toBe(false);
	});

	test("reads raw bun test output under its file header, without colour or timing", () => {
		const found = parseBunFailures(
			[
				"bun test v1.4.4",
				"\u001b[1mpackages/ai/src/client.test.ts:\u001b[0m",
				"(pass) sends a request [2.31ms]",
				"(fail) retries on 429 [12.5ms]",
				" 1 tests failed:",
				"(fail) retries on 429",
			].join("\n"),
		);
		expect(found.ids).toEqual(["packages/ai/src/client.test.ts > retries on 429"]);
		expect(found.unread).toBe("");
	});

	test("names a test once however often the output repeats it", () => {
		const found = parseBunFailures(
			["✗ packages/a (exit 1)", "  ✗ packages/a/x.test.ts > same name", "  ✗ packages/a/x.test.ts > same name"].join("\n"),
		);
		expect(found.ids).toEqual(["packages/a/x.test.ts > same name"]);
	});

	test("says so when a failed chunk names no test", () => {
		const found = parseBunFailures(["✗ packages/natives (exit 134)", " 1 chunks passed"].join("\n"));
		expect(found.ids).toEqual([]);
		expect(found.unread).toBe("Bun test chunk `packages/natives` failed without naming any test");
	});

	test("says so when Bun counts more failed tests than the output names", () => {
		const found = parseBunFailures(
			["✗ packages/a (exit 1)", "  ✗ packages/a/x.test.ts > one", " 3 fail", " 1 chunks passed"].join("\n"),
		);
		expect(found.ids).toEqual(["packages/a/x.test.ts > one"]);
		expect(found.unread).toBe("Bun counts 3 failed tests, but its output names 1");
	});

	test("the report re-reads to the same ids and the same unread reason", () => {
		for (const output of [
			CHUNK_REPORT,
			["bun test v1.4.4", "packages/a/x.test.ts:", "(fail) bare name"].join("\n"),
			["✗ packages/natives (exit 134)", " 1 chunks passed"].join("\n"),
			["✗ packages/a (exit 1)", "  ✗ packages/a/x.test.ts > one", " 3 fail", " 1 chunks passed"].join("\n"),
			"no tests ran here at all",
		]) {
			const found = parseBunFailures(output);
			const again = parseBunFailures(found.report);
			expect(again.ids).toEqual(found.ids);
			expect(again.unread).toBe(found.unread);
			expect(again.report).toBe(found.report);
		}
	});

	test("a bare name from a file-less run survives the round trip", () => {
		const found = parseBunFailures(["bun test v1.4.4", "(fail) no header above me"].join("\n"));
		expect(found.ids).toEqual(["no header above me"]);
		expect(parseBunFailures(found.report).ids).toEqual(["no header above me"]);
	});
});

describe("suiteReport", () => {
	test("carries the verdict, the ids and the normalised report", () => {
		const failures = parseBunFailures(CHUNK_REPORT);
		const report = suiteReport({
			sha: "a".repeat(40),
			mode: "suite",
			exitCode: 1,
			timedOut: false,
			durationS: 12.3456,
			failures,
			runUrl: "https://github.com/eggpeat/oh-my-pi/actions/runs/1",
			runner: "Linux X64",
		});
		expect(report.ok).toBe(false);
		expect(report.exit_code).toBe(1);
		expect(report.duration_s).toBe(12.346);
		expect(report.failures).toEqual(failures.ids);
		expect(report.report).toBe(failures.report);
		expect(report.timed_out).toBe(false);
		expect(report.sha).toBe("a".repeat(40));
	});

	test("a timed-out run has no exit code and is not ok", () => {
		const report = suiteReport({
			sha: "b".repeat(40),
			mode: "named",
			exitCode: null,
			timedOut: true,
			durationS: 1800,
			failures: parseBunFailures(""),
			runUrl: "",
			runner: "Linux X64",
		});
		expect(report.ok).toBe(false);
		expect(report.exit_code).toBe(null);
		expect(report.timed_out).toBe(true);
	});
});

describe("capLog", () => {
	test("keeps the whole output when it fits", () => {
		expect(capLog(["one\n", "two\n"], 1024)).toBe("one\ntwo\n");
	});

	test("keeps the tail and says what was dropped", () => {
		const capped = capLog(["x".repeat(5000), "\nlast line\n"], 2048);
		expect(capped.startsWith("[robo-egg: suite.log keeps only the last 2048 bytes of the output]\n")).toBe(true);
		expect(capped.endsWith("last line\n")).toBe(true);
		expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(2048);
	});

	test("cuts on a character boundary", () => {
		const capped = capLog(["é".repeat(4000)], 1024);
		expect(capped.includes("\uFFFD")).toBe(false);
	});
});

describe("parseArgs", () => {
	test("reads the flags and the command after --", () => {
		const options = parseArgs([
			"--mode",
			"named",
			"--sha",
			"c".repeat(40),
			"--out",
			"/tmp/out",
			"--run-url",
			"https://example.invalid/run/1",
			"--timeout",
			"1800",
			"--",
			"bun",
			"test",
			"packages/a/x.test.ts",
		]);
		expect(options.mode).toBe("named");
		expect(options.sha).toBe("c".repeat(40));
		expect(options.out).toBe("/tmp/out");
		expect(options.timeoutS).toBe(1800);
		expect(options.command).toEqual(["bun", "test", "packages/a/x.test.ts"]);
	});

	test("refuses a sha that is not a full commit id", () => {
		expect(() => parseArgs(["--mode", "suite", "--sha", "abc", "--out", "/tmp/out", "--", "bun", "test"])).toThrow(
			/40-character commit id/,
		);
	});

	test("refuses a command that is missing", () => {
		expect(() => parseArgs(["--mode", "suite", "--sha", "c".repeat(40), "--out", "/tmp/out"])).toThrow(/no command/);
	});

	test("accepts --workspace-packages without a trailing command and --out-prefix/--related flags", () => {
		const scoped = parseArgs([
			"--mode",
			"suite",
			"--sha",
			"d".repeat(40),
			"--out",
			"/tmp/out",
			"--workspace-packages",
			"packages/coding-agent packages/utils",
		]);
		expect(scoped.workspacePackages).toEqual(["packages/coding-agent", "packages/utils"]);
		expect(scoped.outPrefix).toBe("suite");

		const rel = parseArgs([
			"--mode",
			"related",
			"--out-prefix",
			"related",
			"--sha",
			"d".repeat(40),
			"--out",
			"/tmp/out",
			"--prepare-prompts",
			"--related-dir",
			"packages/coding-agent",
			"--related-chunk",
			"10",
			"--related-ui-chunk",
			"5",
			"--",
			"packages/coding-agent/test/a.test.ts",
		]);
		expect(rel.outPrefix).toBe("related");
		expect(rel.preparePrompts).toBe(true);
		expect(rel.relatedDir).toBe("packages/coding-agent");
		expect(rel.relatedUiChunk).toBe(5);
	});
});

describe("partitionRelatedChunks", () => {
	test("isolates singleton suites and caps UI suites at 5 files per process", () => {
		const files = [
			"packages/coding-agent/test/settings-manager.test.ts",
			"packages/coding-agent/test/modes/a.test.ts",
			"packages/coding-agent/test/modes/b.test.ts",
			"packages/coding-agent/test/modes/c.test.ts",
			"packages/coding-agent/test/modes/d.test.ts",
			"packages/coding-agent/test/modes/e.test.ts",
			"packages/coding-agent/test/editor-focus.test.ts",
			"packages/coding-agent/test/tools/read.test.ts",
			"packages/coding-agent/test/tools/edit.test.ts",
		];
		const chunks = partitionRelatedChunks(files, {
			chunkSize: 10,
			uiChunkSize: 5,
			dirPrefix: "packages/coding-agent",
		});
		expect(chunks).toEqual([
			["./test/settings-manager.test.ts"],
			[
				"./test/modes/a.test.ts",
				"./test/modes/b.test.ts",
				"./test/modes/c.test.ts",
				"./test/modes/d.test.ts",
				"./test/modes/e.test.ts",
			],
			["./test/editor-focus.test.ts"],
			["./test/tools/read.test.ts", "./test/tools/edit.test.ts"],
		]);
	});

	test("rejects traversal and non-test paths", () => {
		expect(() => partitionRelatedChunks(["../evil.test.ts"])).toThrow(/unsafe related test file/);
		expect(() => partitionRelatedChunks(["--preload=evil.test.ts"])).toThrow(/unsafe related test file/);
		expect(() => partitionRelatedChunks(["src/index.ts"])).toThrow(/unsafe related test file/);
	});
});

describe("buildScopedSuiteSteps", () => {
	test("skips unrelated fast workspace tests for a coding-agent-only change", () => {
		const steps = buildScopedSuiteSteps(["packages/coding-agent"]);
		expect(steps.map(s => s.label)).toEqual(["gen:prompts", "packages/coding-agent:check:types", "ci:test:smoke"]);
	});

	test("includes only affected fast workspace suites alongside check:types and smoke", () => {
		const steps = buildScopedSuiteSteps(["packages/utils", "packages/coding-agent", "packages/ai"]);
		expect(steps.map(s => s.label)).toEqual([
			"gen:prompts",
			"packages/utils:check:types",
			"packages/coding-agent:check:types",
			"packages/ai:check:types",
			"ci:test:smoke",
			"packages/utils",
			"packages/ai",
		]);
	});

	test("rejects invalid package directories", () => {
		expect(() => buildScopedSuiteSteps(["packages/ai; rm -rf /"])).toThrow(/invalid workspace package/);
		expect(() => buildScopedSuiteSteps(["../packages/ai"])).toThrow(/invalid workspace package/);
	});

	test("formats scoped workspace failure IDs package-relative to match ci-test-ts.ts baseline keys", () => {
		const raw = [
			"bun test v1.5.0",
			"test/client.test.ts:",
			"(fail) retries on 429 [5ms]",
			" 1 fail",
		].join("\n");
		const stepFailures = parseBunFailures(raw);
		const lines = [...formatScopedPackageFailures("packages/ai", 1, stepFailures), " 1 chunks passed"];
		const parsed = parseBunFailures(lines.join("\n"));
		expect(parsed.ids).toEqual(["test/client.test.ts > retries on 429"]);
		expect(parsed.unread).toBe("");
	});
});
