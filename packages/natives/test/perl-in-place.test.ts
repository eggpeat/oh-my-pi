import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Shell } from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();
const original = "draft:one\ndraft:two\ndraft:three\n";

async function runPerl(cwd: string, args: string[]) {
	const shell = new Shell({ sessionEnv: { OMP_PERL_FALLBACK: "0" } });
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	const command = ["perl", ...args].map(quote).join(" ");
	let output = "";
	const result = await shell.run({ command, cwd }, (error, chunk) => {
		if (error) throw error;
		output += chunk;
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
});
