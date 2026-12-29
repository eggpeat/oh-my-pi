import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { toolSession } from "../helpers/ucodingagen7";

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
		["a missing directory", false, "cd target && pwd"],
		["a file target", true, "cd target && pwd"],
	] as const)("returns the shell error result for a plain host chain with %s", async (_name, fileTarget, command) => {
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

		expect(result.isError).toBe(true);
		expect(result.details?.exitCode).toBe(1);
	});
});
