import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { toolSession } from "../helpers/ucodingagen7";

function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text ?? "")
		.join("\n");
}

describe("bash leading cd && with an unusable host target", () => {
	let workspace = "";

	beforeEach(async () => {
		workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bash-leading-cd-")));
	});

	afterEach(async () => {
		if (workspace) await fs.rm(workspace, { recursive: true, force: true });
		workspace = "";
	});

	it.each([
		["an || fallback", false, "cd target && echo ok || echo fallback", "fallback"],
		["a following ; statement", false, "cd target && echo ok; echo after", "after"],
		["a following line", false, "cd target && echo ok\necho after", "after"],
		["a file target with an || fallback", true, "cd target && echo ok || echo fallback", "fallback"],
	] as const)("leaves the command to the shell with %s", async (_name, fileTarget, command, expected) => {
		if (fileTarget) await Bun.write(path.join(workspace, "target"), "not a directory\n");
		const tool = new BashTool(
			toolSession(workspace, {
				settings: Settings.isolated({
					"bash.direnv": "off",
					"bashInterceptor.enabled": false,
				}),
			}),
		);

		const result = await tool.execute("leading-cd", { command });

		expect(result.isError).toBeUndefined();
		expect(textOf(result)).toContain(expected);
	});
});
