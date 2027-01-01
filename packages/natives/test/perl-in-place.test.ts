import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Shell } from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();
const original = "draft:one\ndraft:two\ndraft:three\n";

function runPerl(cwd: string, code: string) {
	const shell = new Shell({ sessionEnv: { OMP_PERL_FALLBACK: "0" } });
	return shell.run({ command: `perl -i -p -e "${code}" inventory`, cwd });
}

describe("Perl in-place termination", () => {
	it("preserves every input record when exit stops before EOF", async () => {
		const cwd = tempDir("pi-perl-in-place-exit-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);

		const result = await runPerl(cwd, "s/^draft:/changed:/; exit 41 if /two/");

		expect(result.exitCode).toBe(41);
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});

	it("preserves every input record when die stops before EOF", async () => {
		const cwd = tempDir("pi-perl-in-place-die-");
		const file = path.join(cwd, "inventory");
		await fs.writeFile(file, original);

		const result = await runPerl(cwd, "s/^draft:/changed:/; die q(stop) if /two/");

		expect(result.exitCode).toBe(255);
		expect(await fs.readFile(file, "utf8")).toBe(original);
	});
});
