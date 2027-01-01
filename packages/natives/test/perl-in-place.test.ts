import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Shell } from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();
const original = "draft:one\ndraft:two\ndraft:three\n";

async function runPerl(
	cwd: string,
	args: string[],
	options: { signal?: AbortSignal; onOutput?: (output: string) => void } = {},
) {
	const shell = new Shell({ sessionEnv: { OMP_PERL_FALLBACK: "0" } });
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	const command = ["perl", ...args].map(quote).join(" ");
	let output = "";
	const result = await shell.run({ command, cwd, signal: options.signal }, (error, chunk) => {
		if (error) throw error;
		output += chunk;
		options.onOutput?.(output);
	});
	return { result, output };
}

describe("Perl in-place termination", () => {
	it("preserves every input record when exit stops before EOF", async () => {
		const cwd = tempDir("pi-perl-in-place-exit-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);

		const { result } = await runPerl(cwd, ["-i", "-p", "-e", "s/^draft:/changed:/; exit 41 if /two/", "inventory"]);

		expect(result.exitCode).toBe(41);
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});

	it("preserves every input record when die stops before EOF", async () => {
		const cwd = tempDir("pi-perl-in-place-die-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);

		const { result } = await runPerl(cwd, [
			"-i",
			"-p",
			"-e",
			"s/^draft:/changed:/; die q(stop) if /two/",
			"inventory",
		]);

		expect(result.exitCode).toBe(255);
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});

	it("saves output written before a clean exit 0", async () => {
		const cwd = tempDir("pi-perl-in-place-clean-exit-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);

		const { result } = await runPerl(cwd, ["-i", "-ne", "s/^draft:/changed:/; print; exit if /two/", "inventory"]);

		expect(result.exitCode).toBe(0);
		expect(await fs.readFile(file, "utf8")).toBe("changed:one\nchanged:two\n");
	});

	it("discards staged output when a signal ends the process", async () => {
		const cwd = tempDir("pi-perl-in-place-signal-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);

		const { result } = await runPerl(cwd, [
			"-i",
			"-p",
			"-e",
			"s/^draft:/changed:/; kill q(TERM), $$ if /two/",
			"inventory",
		]);

		expect(result.exitCode).toBe(143);
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});

	it("surfaces a save failure on exit 0 instead of reporting success", async () => {
		const cwd = tempDir("pi-perl-in-place-save-error-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);

		const code =
			"s/^draft:/changed:/; rename q(inventory), q(saved) or die $!; mkdir q(inventory) or die $!; exit 0 if /one/";
		const { result, output } = await runPerl(cwd, ["-i", "-p", "-e", code, "inventory"]);

		expect(result.exitCode).toBeDefined();
		expect(result.exitCode).not.toBe(0);
		expect(output).toContain("Can't rename in-place work file");
		expect(await fs.readFile(path.join(cwd, "saved"), "utf8")).toBe(original);
	});

	it("saves output written before a clean exit 0 during BEGIN", async () => {
		const cwd = tempDir("pi-perl-in-place-begin-exit-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);

		const code = "BEGIN { $_ = <>; s/^draft:/changed:/; print; exit 0 }";
		const { result } = await runPerl(cwd, ["-i", "-p", "-e", code, "inventory"]);

		expect(result.exitCode).toBe(0);
		expect(await fs.readFile(file, "utf8")).toBe("changed:one\n");
	});

	it("preserves every input record when the shell cancels an edit", async () => {
		const cwd = tempDir("pi-perl-in-place-cancel-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);
		const controller = new AbortController();
		const code =
			"s/^draft:/changed:/; if (/two/) { pipe(R, W) or die $!; print STDERR qq(ready\\n); my $unused = <R>; }";

		const { result } = await runPerl(cwd, ["-i", "-p", "-e", code, "inventory"], {
			signal: controller.signal,
			onOutput: output => {
				if (output.includes("ready")) controller.abort();
			},
		});

		expect(result.cancelled).toBe(true);
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});

	it("preserves unread input when an END block exits nonzero", async () => {
		const cwd = tempDir("pi-perl-in-place-end-exit-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);
		const code = "$_ = <>; s/^draft:/changed:/; print; END { exit 41 }";

		const { result } = await runPerl(cwd, ["-i", "-e", code, "inventory"]);

		expect(result.exitCode).toBe(41);
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});

	it("preserves unread input when an END block dies", async () => {
		const cwd = tempDir("pi-perl-in-place-end-die-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);
		const code = "$_ = <>; s/^draft:/changed:/; print; END { die q(boom) }";

		const { result, output } = await runPerl(cwd, ["-i", "-e", code, "inventory"]);

		expect(result.exitCode).toBe(255);
		expect(output).toContain("boom");
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});

	it("saves a partial edit after a clean END block and restores output", async () => {
		const cwd = tempDir("pi-perl-in-place-end-clean-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);
		const code = "$_ = <>; s/^draft:/changed:/; print; END { print qq(after\\n) }";

		const { result, output } = await runPerl(cwd, ["-i", "-e", code, "inventory"]);

		expect(result.exitCode).toBe(0);
		expect(output).toBe("after\n");
		expect(await fs.readFile(file, "utf8")).toBe("changed:one\n");
	});

	it("keeps ARGV writes staged when END reads remaining records", async () => {
		const cwd = tempDir("pi-perl-in-place-end-read-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);
		const code = "$_ = <>; s/^draft:/changed:/; print; END { while (<>) { s/^draft:/changed:/; print; } }";

		const { result, output } = await runPerl(cwd, ["-i", "-e", code, "inventory"]);

		expect(result.exitCode).toBe(0);
		expect(output).toBe("");
		expect(await fs.readFile(file, "utf8")).toBe("changed:one\nchanged:two\nchanged:three\n");
	});

	it("preserves unread input when an END block sets a failing status", async () => {
		const cwd = tempDir("pi-perl-in-place-end-status-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);
		const code = "$_ = <>; s/^draft:/changed:/; print; END { $? = 41 }";

		const { result } = await runPerl(cwd, ["-i", "-e", code, "inventory"]);

		expect(result.exitCode).toBe(41);
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});

	it("keeps a selected output handle when END reads remaining ARGV records", async () => {
		const cwd = tempDir("pi-perl-in-place-end-select-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);
		const code = "$_ = <>; print; END { select STDERR; while (<>) { print qq(log:$_); print ARGVOUT $_ } }";

		const { result, output } = await runPerl(cwd, ["-i", "-e", code, "inventory"]);

		expect(result.exitCode).toBe(0);
		expect(output).toBe("log:draft:two\nlog:draft:three\n");
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});

	it("preserves the exit status when closing a command pipe input", async () => {
		const cwd = tempDir("pi-perl-pipe-status-");

		const { result, output } = await runPerl(cwd, ["-e", "$_ = <>; print; exit 41", "echo test|"]);

		expect(result.exitCode).toBe(41);
		expect(output).toBe("test\n");
	});
});
