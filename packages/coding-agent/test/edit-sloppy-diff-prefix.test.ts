import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { fileToolSession } from "./helpers/Ucodingagen24";

const SOURCE = "class Example:\n    @property\n    def value(self):\n        return 1\n";
const EDITED = "class Example:\n    @property\n    def value(self):\n        return 2\n";

let tempDir: string;

beforeEach(async () => {
	resetSettingsForTest();
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-edit-sloppy-diff-"));
});

afterEach(async () => {
	resetSettingsForTest();
	await removeWithRetries(tempDir);
});

async function sloppyEdit(find: string, replacement: string) {
	const file = path.join(tempDir, "example.py");
	await Bun.write(file, SOURCE);
	const tool = new EditTool(fileToolSession(tempDir, Settings.isolated()), "sloppy");
	const result = await tool.execute("edit", {
		input: `@@:open example.py\n@@:find\n${find}\n@@:rep\n${replacement && `${replacement}\n`}`,
	});
	return { result, text: await Bun.file(file).text() };
}

describe("sloppy edit with diff prefixes", () => {
	test.each([
		[
			"an unprefixed replacement",
			"    @property\n-    def value(self):\n-        return 1",
			"    @property\n    def value(self):\n        return 2",
		],
		[
			"an unprefixed replacement of fully marked rows",
			"-    def value(self):\n-        return 1",
			"    def value(self):\n        return 2",
		],
		[
			"only the changed rows marked on both sides",
			"    @property\n    def value(self):\n-        return 1",
			"    @property\n    def value(self):\n+        return 2",
		],
		[
			"a unified diff with prefixed context rows",
			"     @property\n     def value(self):\n-        return 1",
			"     @property\n     def value(self):\n+        return 2",
		],
		[
			"a unified diff eliding rows with …",
			" class Example:\n …\n-        return 1",
			" class Example:\n …\n+        return 2",
		],
	])("keeps the file's indentation for %s", async (_shape, find, replacement) => {
		const { result, text } = await sloppyEdit(find, replacement);
		expect(result.isError).not.toBe(true);
		expect(text).toBe(EDITED);
	});

	test("keeps the file's indentation when a marked row is only removed", async () => {
		const { result, text } = await sloppyEdit(
			"    @property\n    def value(self):\n-        return 1",
			"    @property\n    def value(self):",
		);
		expect(result.isError).not.toBe(true);
		expect(text).toBe("class Example:\n    @property\n    def value(self):\n");
	});

	test("still deletes a hunk whose context indentation is off, since a deletion writes nothing", async () => {
		const { result, text } = await sloppyEdit("  def value(self):\n-        return 1", "");
		expect(result.isError).not.toBe(true);
		expect(text).toBe("class Example:\n    @property\n");
	});

	test.each([
		[
			"the added row lacks its `+`",
			"     def value(self):\n-        return 1",
			"     def value(self):\n        return 2",
		],
		[
			"the context rows are indented like neither reading",
			"  def value(self):\n-        return 1",
			"  def value(self):\n+        return 2",
		],
	])("leaves the file alone when %s", async (_shape, find, replacement) => {
		const { result, text } = await sloppyEdit(find, replacement);
		expect(result.isError).toBe(true);
		expect(text).toBe(SOURCE);
	});
});
