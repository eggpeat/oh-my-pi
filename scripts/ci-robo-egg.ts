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
	runUrl: string;
	timeoutS: number;
	logBytes: number;
	command: string[];
}

const SHA_RE = /^[0-9a-f]{40}$/;

export function parseArgs(argv: string[]): Options {
	const options: Options = {
		mode: process.env.ROBO_EGG_MODE ?? "",
		sha: process.env.ROBO_EGG_SHA ?? "",
		out: process.env.ROBO_EGG_OUT ?? "",
		runUrl: process.env.ROBO_EGG_RUN_URL ?? "",
		timeoutS: 0,
		logBytes: DEFAULT_LOG_BYTES,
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
			default:
				throw new Error(`unknown argument ${flag}`);
		}
	}
	if (!SHA_RE.test(options.sha)) throw new Error(`--sha must be a full 40-character commit id (got ${options.sha || "nothing"})`);
	if (!options.mode) throw new Error("--mode is required");
	if (!options.out) throw new Error("--out is required");
	if (options.command.length === 0) throw new Error("no command followed `--`");
	if (!Number.isFinite(options.logBytes) || options.logBytes < 1024) throw new Error("--log-bytes must be at least 1024");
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

async function main(argv: string[]): Promise<number> {
	const options = parseArgs(argv);
	fs.mkdirSync(options.out, { recursive: true });
	const chunks: string[] = [];
	const started = Date.now();
	let exitCode: number | null = null;
	let timedOut = false;
	let failure = "";
	// One stream, in the order the command wrote it: robo-egg's tower sandbox merges them too.
	const child = Bun.spawn(["/bin/sh", "-c", 'exec "$@" 2>&1', "sh", ...options.command], {
		cwd: process.cwd(),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		env: process.env,
	});
	const timer =
		options.timeoutS > 0
			? setTimeout(() => {
					timedOut = true;
					child.kill();
				}, options.timeoutS * 1000)
			: undefined;
	try {
		const decoder = new TextDecoder();
		for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
			const text = decoder.decode(chunk, { stream: true });
			chunks.push(text);
			process.stdout.write(text);
		}
		exitCode = await child.exited;
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	} finally {
		clearTimeout(timer);
	}
	const durationS = (Date.now() - started) / 1000;
	const output = chunks.join("");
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
	fs.writeFileSync(path.join(options.out, "suite.log"), capLog(chunks, options.logBytes));
	fs.writeFileSync(path.join(options.out, "suite.json"), `${JSON.stringify(report, null, 2)}\n`);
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
