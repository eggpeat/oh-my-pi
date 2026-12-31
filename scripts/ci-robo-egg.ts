#!/usr/bin/env bun
/**
 * Runs a test command for robo-egg on a GitHub-hosted runner and writes back the two files it
 * reads: `suite.json` (the verdict, with the failing test ids) and `suite.log` (the output, capped).
 *
 * robo-egg (`robo_egg/checks.py`) parses Bun output with `failing_tests()`, whose Bun branch reads
 * the oh-my-pi runner's chunk reports (`✗ <label> (exit <n>)` followed by indented `✗ <file> > <name>`
 * lines) and raw `bun test` output (`<file>.test.ts:` headers with `(fail) <name>` lines under them).
 * This script never hands robo-egg raw `bun test` text: it parses the whole output here, on the
 * runner, and writes a *normalised report* in exactly that shape, so robo-egg re-reads it with its
 * own parser and gets the same ids, the same `failure_keys` and the same "cannot tell every failing
 * test" reasons (`failures_unread`) it gets from a tower run.
 *
 * It runs from a checkout of the workflow's own ref (`.github/workflows/robo-egg.yml` copies it to
 * `$RUNNER_TEMP` before checking out the commit under test), so it must stay self-contained: node
 * builtins only, no workspace imports.
 *
 * Usage:
 *   bun ci-robo-egg.ts --mode <suite|named> --sha <40-hex> --out <dir> [--run-url <url>]
 *                      [--timeout <seconds>] [--log-bytes <n>] -- <command> [args...]
 *
 * Exit status: the command's own (124 when it was killed for running out of time), so the job's
 * conclusion follows the tests; `suite.json` and `suite.log` are written either way.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** Most bytes of output kept in `suite.log`; the tail, where a failure's report is. */
export const DEFAULT_LOG_BYTES = 10 * 1024 * 1024;

/** Fast workspace packages tested by `bun run ci:test:ts:workspace` (mirrors `scripts/ci-test-ts.ts`). */
export const FAST_WORKSPACE_PACKAGES: readonly string[] = [
	"packages/omptype",
	"packages/utils",
	"packages/catalog",
	"packages/ai",
	"packages/snapcompact",
	"packages/agent",
	"packages/mnemopi",
];

const FAST_WORKSPACE_SET = new Set(FAST_WORKSPACE_PACKAGES);
const SAFE_PKG_RE = /^packages\/[A-Za-z0-9._-]+$/;
const SAFE_OUT_PREFIX_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_TEST_FILE_RE = /^[A-Za-z0-9_./@-]+\.(?:test|spec)\.[cm]?[jt]sx?$/;

// Mirrors `scripts/ci-test-ts.ts`: singleton suites stay isolated, and UI/TUI suites cap at 5 files
// per `bun test` process to stay below Bun's cumulative ghostty-vt heap GC-abort threshold.
const RELATED_SINGLETON_PATTERNS: readonly RegExp[] = [
	/^test\/(settings|config|fast-mode-scope|autocomplete-max-visible)[^/]*\.test\.ts$/,
	/^test\/[^/]*(singleton|global-state|fake-timer)[^/]*\.test\.ts$/,
];
const RELATED_UI_PATTERNS: readonly RegExp[] = [
	/^test\/modes\//,
	/^test\/(interactive-mode|main-interactive|input-controller|streaming|status-line|keybindings|editor|hook|theme|setup-wizard|job-renderer|tool-args-reveal|tool-execution)[^/]*\.test\.ts$/,
];

/** Partition related test files into safe `bun test` chunks: singleton isolated, UI <= uiChunkSize, rest <= chunkSize. */
export function partitionRelatedChunks(
	files: readonly string[],
	options: { chunkSize?: number; uiChunkSize?: number; dirPrefix?: string } = {},
): string[][] {
	const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 10));
	const uiChunkSize = Math.max(1, Math.min(chunkSize, Math.floor(options.uiChunkSize ?? 5)));
	const prefix = options.dirPrefix ? `${options.dirPrefix.replace(/^\/+|\/+$/g, "")}/` : "";
	const seen = new Set<string>();
	const singleton: string[] = [];
	const ui: string[] = [];
	const normal: string[] = [];
	for (const raw of files) {
		let rel = raw.trim().replace(/^\.\//, "");
		if (!rel) continue;
		if (prefix && rel.startsWith(prefix)) rel = rel.slice(prefix.length);
		if (rel.startsWith("-") || rel.startsWith("/") || rel.split("/").includes("..") || !SAFE_TEST_FILE_RE.test(rel)) {
			throw new Error(`unsafe related test file: ${raw}`);
		}
		if (seen.has(rel)) continue;
		seen.add(rel);
		if (RELATED_SINGLETON_PATTERNS.some(re => re.test(rel))) singleton.push(`./${rel}`);
		else if (RELATED_UI_PATTERNS.some(re => re.test(rel))) ui.push(`./${rel}`);
		else normal.push(`./${rel}`);
	}
	const slice = (items: string[], size: number): string[][] => {
		const out: string[][] = [];
		for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
		return out;
	};
	return [...slice(singleton, chunkSize), ...slice(ui, uiChunkSize), ...slice(normal, chunkSize)];
}

export interface ScopedSuiteStep {
	label: string;
	cwd: string;
	command: string[];
	workspacePkg?: string;
}

/** Deterministic suite steps when scoped to a validated set of affected workspace package directories. */
export function buildScopedSuiteSteps(workspacePackages: readonly string[]): ScopedSuiteStep[] {
	const seen = new Set<string>();
	const pkgs: string[] = [];
	for (const raw of workspacePackages) {
		const pkg = raw.trim().replace(/^\.\//, "").replace(/\/+$/, "");
		if (!pkg || pkg === "none") continue;
		if (!SAFE_PKG_RE.test(pkg)) throw new Error(`invalid workspace package: ${raw}`);
		if (!seen.has(pkg)) {
			seen.add(pkg);
			pkgs.push(pkg);
		}
	}
	const steps: ScopedSuiteStep[] = [{ label: "gen:prompts", cwd: ".", command: ["bun", "run", "gen:prompts"] }];
	for (const pkg of pkgs) {
		steps.push({ label: `${pkg}:check:types`, cwd: pkg, command: ["bun", "run", "--if-present", "check:types"] });
	}
	steps.push({ label: "ci:test:smoke", cwd: ".", command: ["bun", "run", "ci:test:smoke"] });
	for (const pkg of pkgs) {
		if (FAST_WORKSPACE_SET.has(pkg)) {
			steps.push({
				label: pkg,
				cwd: pkg,
				command: ["bun", "test", "--only-failures", "--parallel=4", "--timeout=120000"],
				workspacePkg: pkg,
			});
		}
	}
	return steps;
}

/** Format a failed scoped workspace package chunk identically to `scripts/ci-test-ts.ts` (package-relative IDs). */
export function formatScopedPackageFailures(pkg: string, exitCode: number, stepFailures: BunFailures): string[] {
	const lines = [`✗ ${pkg} (exit ${exitCode})`];
	for (const id of stepFailures.ids) {
		lines.push(`  ✗ ${id}`);
	}
	return lines;
}

const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
// Mirrors robo-egg `checks.py` (`_BUN_*`): the same ids from the same lines.
const BUN_TEST_FILE = String.raw`\S.*\.test\.[cm]?[jt]sx?`;
const BUN_FILE_RE = new RegExp(`^(${BUN_TEST_FILE}):$`);
const BUN_FAIL_RE = /^\(fail\)\s+(\S.*?)(?:\s+\[[\d.]+\s*m?s\])?$/;
const BUN_CHUNK_RE = /^✗ (\S.*?) \(exit -?\d+\)$/;
const BUN_CHUNK_TEST_RE = /^[ \t]+✗ (\S.*)$/;
const BUN_FILE_ID_RE = new RegExp(`^${BUN_TEST_FILE} > \\S.*$`);
const BUN_FOOTER_RE = /^ +\d+ chunks passed$/;
const BUN_COUNTS_RE = /^(\d+) (fail|tests? failed:)$/;
/** A chunk header for a run that named tests without one, so bare ids survive robo-egg's re-read. */
const SYNTHETIC_CHUNK = "✗ robo-egg normalised bun output (exit 1)";
const FOOTER = " 1 chunks passed";

export interface BunFailures {
	/** The failing test ids the output names, each once, in the order it first names them. */
	ids: string[];
	/** Those failures as text robo-egg's own Bun parser reads back unchanged. */
	report: string;
	/** Why the list may miss failures ("" when the output names every one). */
	unread: string;
	/** Whether the tests could not be collected: Bun output never says so (always false). */
	collectionBroken: boolean;
}

/** One raw `bun test` run or one chunk of the oh-my-pi runner, as robo-egg's `_BunRun` holds it. */
class BunRun {
	chunk = "";
	chunkLine = "";
	file = "";
	count = 0;
	countWord = "";
	confirmed = false;
	inSummary = false;
	readonly keys = new Set<string>();
	readonly ids: string[] = [];

	/** The failing test id `line` names, or null. */
	read(line: string): string | null {
		const stripped = line.trim();
		let m: RegExpExecArray | null;
		if ((m = BUN_FILE_RE.exec(stripped))) {
			this.file = m[1] ?? "";
			this.confirmed = true;
			this.inSummary = false;
			return null;
		}
		if ((m = BUN_FAIL_RE.exec(stripped))) {
			const name = m[1] ?? "";
			// Bun's trailing "N tests failed:" summary repeats every (fail) without file headers:
			// those replays are ignored, so same-named tests in different files never collapse.
			if (this.inSummary) return null;
			return this.file ? `${this.file} > ${name}` : name;
		}
		if ((m = BUN_CHUNK_TEST_RE.exec(line))) {
			const name = m[1] ?? "";
			return this.chunk || BUN_FILE_ID_RE.test(name) ? name : null;
		}
		if ((m = BUN_COUNTS_RE.exec(stripped))) {
			this.count = Math.max(this.count, Number(m[1]));
			this.countWord = m[2] ?? "";
			if (this.countWord === "fail") {
				this.confirmed = true;
			} else {
				this.file = "";
				this.inSummary = true;
			}
		}
		return null;
	}

	add(id: string): void {
		if (this.keys.has(id)) return;
		this.keys.add(id);
		this.ids.push(id);
	}

	unreadReason(): string {
		if (this.chunk && this.keys.size === 0) {
			return `Bun test chunk \`${this.chunk.replace(/`/g, "'")}\` failed without naming any test`;
		}
		if ((this.confirmed || this.keys.size > 0) && this.count > this.keys.size) {
			return `Bun counts ${this.count} failed tests, but its output names ${this.keys.size}`;
		}
		return "";
	}

	/** This run as lines robo-egg's parser reads back into the same ids and the same unread reason. */
	reportLines(): string[] {
		if (!this.chunk && this.ids.length === 0 && this.count === 0) return [];
		const lines: string[] = [];
		if (this.chunkLine) lines.push(this.chunkLine);
		else if (this.ids.length > 0) lines.push(SYNTHETIC_CHUNK);
		for (const id of this.ids) lines.push(`  ✗ ${id}`);
		if (this.count > 0) lines.push(`${this.count} ${this.countWord}`);
		// Closes the run, so robo-egg asks it for its unread reason exactly where it did here.
		lines.push(FOOTER);
		return lines;
	}
}

/**
 * The failing tests `output` names, in robo-egg's own ids (`<file> > <name>` under a chunk or a
 * `bun test` file header), plus the normalised report robo-egg re-parses.
 */
export function parseBunFailures(output: string): BunFailures {
	const found: string[] = [];
	const seen = new Set<string>();
	const report: string[] = [];
	let unread = "";
	let run = new BunRun();
	const close = (): void => {
		unread = unread || run.unreadReason();
		report.push(...run.reportLines());
	};
	for (const raw of output.split("\n")) {
		const plain = raw.replace(ANSI_SGR_RE, "").replace(/\s+$/, "");
		const chunk = BUN_CHUNK_RE.exec(plain);
		if (chunk || BUN_FOOTER_RE.test(plain)) {
			close();
			run = new BunRun();
			if (chunk) {
				run.chunk = chunk[1] ?? "";
				run.chunkLine = plain;
			}
			continue;
		}
		if (plain.startsWith("bun test v")) {
			if (!run.chunk) {
				close();
				run = new BunRun();
			}
			run.file = "";
			run.confirmed = true;
			run.inSummary = false;
			continue;
		}
		const id = run.read(plain);
		if (id !== null) {
			run.add(id);
			if (!seen.has(id)) {
				seen.add(id);
				found.push(id);
			}
		}
	}
	close();
	return {
		ids: found,
		report: report.length > 0 ? `${report.join("\n")}\n` : "",
		unread,
		collectionBroken: false,
	};
}

export interface SuiteReport {
	sha: string;
	mode: string;
	ok: boolean;
	exit_code: number | null;
	duration_s: number;
	failures: string[];
	report: string;
	collection_broken: boolean;
	failures_unread: string;
	timed_out: boolean;
	runner: string;
	run_url: string;
	tool: string;
}

export function suiteReport(input: {
	sha: string;
	mode: string;
	exitCode: number | null;
	timedOut: boolean;
	durationS: number;
	failures: BunFailures;
	runUrl: string;
	runner: string;
}): SuiteReport {
	return {
		sha: input.sha,
		mode: input.mode,
		ok: input.exitCode === 0,
		exit_code: input.exitCode,
		duration_s: Math.round(input.durationS * 1000) / 1000,
		failures: input.failures.ids,
		report: input.failures.report,
		collection_broken: input.failures.collectionBroken,
		failures_unread: input.failures.unread,
		timed_out: input.timedOut,
		runner: input.runner,
		run_url: input.runUrl,
		tool: "scripts/ci-robo-egg.ts",
	};
}

interface Options {
	mode: string;
	sha: string;
	out: string;
	outPrefix: string;
	runUrl: string;
	timeoutS: number;
	logBytes: number;
	relatedDir: string;
	relatedChunk: number;
	relatedUiChunk: number;
	preparePrompts: boolean;
	workspacePackages: string[];
	command: string[];
}

const SHA_RE = /^[0-9a-f]{40}$/;

export function parseArgs(argv: string[]): Options {
	const options: Options = {
		mode: process.env.ROBO_EGG_MODE ?? "",
		sha: process.env.ROBO_EGG_SHA ?? "",
		out: process.env.ROBO_EGG_OUT ?? "",
		outPrefix: "suite",
		runUrl: process.env.ROBO_EGG_RUN_URL ?? "",
		timeoutS: 0,
		logBytes: DEFAULT_LOG_BYTES,
		relatedDir: "",
		relatedChunk: 10,
		relatedUiChunk: 5,
		preparePrompts: false,
		workspacePackages: [],
		command: [],
	};
	const sep = argv.indexOf("--");
	const flags = sep < 0 ? argv : argv.slice(0, sep);
	options.command = sep < 0 ? [] : argv.slice(sep + 1);
	for (let i = 0; i < flags.length; i++) {
		const flag = flags[i];
		const value = flags[i + 1];
		switch (flag) {
			case "--mode":
				options.mode = value ?? "";
				i++;
				break;
			case "--sha":
				options.sha = value ?? "";
				i++;
				break;
			case "--out":
				options.out = value ?? "";
				i++;
				break;
			case "--out-prefix":
				options.outPrefix = value ?? "";
				i++;
				break;
			case "--run-url":
				options.runUrl = value ?? "";
				i++;
				break;
			case "--timeout":
				options.timeoutS = Number(value);
				i++;
				break;
			case "--log-bytes":
				options.logBytes = Number(value);
				i++;
				break;
			case "--related-dir":
				options.relatedDir = value ?? "";
				i++;
				break;
			case "--related-chunk":
				options.relatedChunk = Number(value);
				i++;
				break;
			case "--related-ui-chunk":
				options.relatedUiChunk = Number(value);
				i++;
				break;
			case "--prepare-prompts":
				options.preparePrompts = true;
				break;
			case "--workspace-packages":
				options.workspacePackages = (value ?? "").split(/[\s,]+/).filter(Boolean);
				i++;
				break;
			default:
				throw new Error(`unknown argument ${flag}`);
		}
	}
	if (!SHA_RE.test(options.sha)) throw new Error(`--sha must be a full 40-character commit id (got ${options.sha || "nothing"})`);
	if (!options.mode) throw new Error("--mode is required");
	if (!options.out) throw new Error("--out is required");
	if (!SAFE_OUT_PREFIX_RE.test(options.outPrefix)) throw new Error(`invalid --out-prefix: ${options.outPrefix}`);
	if (options.workspacePackages.length === 0 && options.command.length === 0) throw new Error("no command followed `--`");
	if (!Number.isFinite(options.logBytes) || options.logBytes < 1024) throw new Error("--log-bytes must be at least 1024");
	if (!Number.isFinite(options.relatedChunk) || options.relatedChunk < 1) throw new Error("--related-chunk must be >= 1");
	if (!Number.isFinite(options.relatedUiChunk) || options.relatedUiChunk < 1) throw new Error("--related-ui-chunk must be >= 1");
	return options;
}

/** The last `limit` bytes of `chunks`, as one buffer with a note where earlier output was dropped. */
export function capLog(chunks: readonly string[], limit: number): string {
	const all = chunks.join("");
	if (Buffer.byteLength(all, "utf8") <= limit) return all;
	const note = `[robo-egg: suite.log keeps only the last ${limit} bytes of the output]\n`;
	const budget = Math.max(0, limit - Buffer.byteLength(note, "utf8"));
	const tail = Buffer.from(all, "utf8").subarray(-budget);
	// Cut on a character boundary: a sliced UTF-8 sequence would read as a replacement character.
	let start = 0;
	while (start < tail.length && ((tail[start] ?? 0) & 0xc0) === 0x80) start++;
	return note + tail.subarray(start).toString("utf8");
}

async function runChild(
	command: readonly string[],
	opts: { cwd: string; env: Record<string, string | undefined>; deadlineMs: number | null },
	chunks: string[],
): Promise<{ exitCode: number | null; timedOut: boolean; output: string; failure: string }> {
	const stepChunks: string[] = [];
	let timedOut = false;
	let exitCode: number | null = null;
	let failure = "";
	const remainingMs = opts.deadlineMs === null ? null : opts.deadlineMs - Date.now();
	if (remainingMs !== null && remainingMs <= 0) {
		return { exitCode: null, timedOut: true, output: "", failure: "" };
	}
	// One stream, in the order the command wrote it: robo-egg's tower sandbox merges them too.
	const child = Bun.spawn(["/bin/sh", "-c", 'exec "$@" 2>&1', "sh", ...command], {
		cwd: opts.cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		env: opts.env,
	});
	const timer =
		remainingMs !== null
			? setTimeout(() => {
					timedOut = true;
					child.kill();
				}, remainingMs)
			: undefined;
	try {
		const decoder = new TextDecoder();
		for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
			const text = decoder.decode(chunk, { stream: true });
			chunks.push(text);
			stepChunks.push(text);
			process.stdout.write(text);
		}
		exitCode = await child.exited;
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	} finally {
		clearTimeout(timer);
	}
	return { exitCode: timedOut ? null : exitCode, timedOut, output: stepChunks.join(""), failure };
}

async function main(argv: string[]): Promise<number> {
	const options = parseArgs(argv);
	fs.mkdirSync(options.out, { recursive: true });
	const chunks: string[] = [];
	const started = Date.now();
	const deadlineMs = options.timeoutS > 0 ? started + options.timeoutS * 1000 : null;
	let exitCode: number | null = 0;
	let timedOut = false;
	let failure = "";
	let parseInput: string | null = null;

	if (options.relatedDir) {
		const fileChunks = partitionRelatedChunks(options.command, {
			chunkSize: options.relatedChunk,
			uiChunkSize: options.relatedUiChunk,
			dirPrefix: options.relatedDir,
		});
		if (options.preparePrompts) {
			const prep = await runChild(["bun", "run", "gen:prompts"], { cwd: process.cwd(), env: process.env, deadlineMs }, chunks);
			if (prep.failure) failure = failure || prep.failure;
			if (prep.timedOut) {
				timedOut = true;
				exitCode = null;
			} else if (prep.exitCode !== 0) {
				exitCode = prep.exitCode ?? 1;
			}
		}
		if (!timedOut && exitCode === 0) {
			const relatedEnv: Record<string, string | undefined> = {
				...process.env,
				PUPPETEER_EXECUTABLE_PATH: "/bin/false",
				PI_TEST_RUNTIME: "1",
				BUN_JSC_useConcurrentGC: "0",
				BUN_JSC_numberOfGCMarkers: "1",
			};
			const cwd = path.resolve(process.cwd(), options.relatedDir);
			for (const group of fileChunks) {
				const cmd = ["bun", "test", "--only-failures", "--parallel=1", "--timeout=120000", ...group];
				const res = await runChild(cmd, { cwd, env: relatedEnv, deadlineMs }, chunks);
				if (res.failure) failure = failure || res.failure;
				if (res.timedOut) {
					timedOut = true;
					exitCode = null;
					break;
				}
				if (res.exitCode !== 0) exitCode = res.exitCode ?? 1;
			}
		}
	} else if (options.workspacePackages.length > 0) {
		const steps = buildScopedSuiteSteps(options.workspacePackages);
		const summaryLines: string[] = [];
		let passedChunks = 0;
		const workspaceSteps = steps.filter(s => s.workspacePkg);
		if (workspaceSteps.length === 0) {
			const note = `[robo-egg: scoped suite (${options.workspacePackages.join(", ")}) skips unrelated fast workspace tests]\n`;
			chunks.push(note);
			process.stdout.write(note);
		}
		for (const step of steps) {
			const header = `$ [${step.label}] ${step.command.join(" ")}\n`;
			chunks.push(header);
			process.stdout.write(header);
			const res = await runChild(step.command, { cwd: path.resolve(process.cwd(), step.cwd), env: process.env, deadlineMs }, chunks);
			if (res.failure) failure = failure || res.failure;
			if (res.timedOut) {
				timedOut = true;
				exitCode = null;
				break;
			}
			if (step.workspacePkg) {
				if (res.exitCode === 0) {
					passedChunks += 1;
				} else {
					exitCode = res.exitCode ?? 1;
					const stepFailures = parseBunFailures(res.output);
					summaryLines.push(...formatScopedPackageFailures(step.workspacePkg, res.exitCode ?? 1, stepFailures));
					if (stepFailures.unread && stepFailures.ids.length > 0) {
						failure = failure || stepFailures.unread;
					}
				}
			} else if (res.exitCode !== 0) {
				exitCode = res.exitCode ?? 1;
				break;
			}
		}
		if (summaryLines.length > 0) {
			summaryLines.push(` ${passedChunks} chunks passed`);
			parseInput = `${summaryLines.join("\n")}\n`;
			chunks.push(parseInput);
			process.stdout.write(parseInput);
		} else if (!timedOut && exitCode === 0) {
			parseInput = "";
		}
	} else {
		const res = await runChild(options.command, { cwd: process.cwd(), env: process.env, deadlineMs }, chunks);
		exitCode = res.exitCode;
		timedOut = res.timedOut;
		failure = res.failure;
	}

	const durationS = (Date.now() - started) / 1000;
	const output = parseInput !== null ? parseInput : chunks.join("");
	const failures = parseBunFailures(output);
	if (timedOut) exitCode = null;
	const report = suiteReport({
		sha: options.sha,
		mode: options.mode,
		exitCode,
		timedOut,
		durationS,
		failures,
		runUrl: options.runUrl,
		runner: [process.env.RUNNER_OS, process.env.RUNNER_ARCH].filter(Boolean).join(" ") || "unknown",
	});
	if (failure) report.failures_unread = report.failures_unread || `the command could not be run: ${failure}`;
	fs.writeFileSync(path.join(options.out, `${options.outPrefix}.log`), capLog(chunks, options.logBytes));
	fs.writeFileSync(path.join(options.out, `${options.outPrefix}.json`), `${JSON.stringify(report, null, 2)}\n`);
	const summary = process.env.GITHUB_STEP_SUMMARY;
	if (summary) {
		const lines = [
			`### robo-egg ${options.mode} ${options.sha.slice(0, 12)}`,
			"",
			`- ok: \`${report.ok}\` (exit ${report.exit_code === null ? "timed out" : report.exit_code})`,
			`- duration: ${report.duration_s} s`,
			`- failing tests: ${report.failures.length}`,
			...(report.failures_unread ? [`- unread: ${report.failures_unread}`] : []),
			...(options.runUrl ? [`- run: ${options.runUrl}`] : []),
			"",
		];
		fs.appendFileSync(summary, lines.join("\n"));
	}
	if (timedOut) return 124;
	return exitCode ?? 1;
}

if (import.meta.main) {
	process.exitCode = await main(process.argv.slice(2));
}
