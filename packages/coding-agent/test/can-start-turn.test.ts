/**
 * `ctx.canStartTurn()`: an extension that sends right after `true` gets a turn of its own, so every state in
 * which the message would join, wait for or cut across something else has to read `false`.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type {
	ExtensionAPI,
	ExtensionContext,
	TurnCourtesy,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { disableStartupChrome } from "./helpers/Ucodingagen27";
import { createModeTerminal } from "./helpers/mode-terminal";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	createExtensionSession,
	disposeTestSessions,
	holdApiKey,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";

const wake = { customType: "wake", content: "WAKE", display: true };

async function start(responses: TestSessionOptions["responses"] = [], setup?: (api: ExtensionAPI) => void) {
	let pi: ExtensionAPI | undefined;
	let inCommand: boolean | undefined;
	const harness = await createExtensionSession(
		api => {
			pi = api;
			setup?.(api);
			api.registerCommand("probe", {
				handler: async (_args, ctx) => {
					inCommand = ctx.canStartTurn();
				},
			});
		},
		{ agent: { convertToLlm }, responses },
	);
	await initializeExtensions(harness.session, {
		mode: "rpc",
		reportSendError: (_, error) => {
			throw error;
		},
		reportRuntimeError: event => {
			throw event.error;
		},
	});
	const ctx: ExtensionContext = harness.session.extensionRunner!.createContext();
	return { ...harness, pi: pi!, ctx, inCommand: () => inCommand };
}

/** False by default, and true once exactly that courtesy is skipped. */
function expectOnly(ctx: ExtensionContext, courtesy: TurnCourtesy): void {
	const others = (["draft", "dialog", "interrupt", "planMode", "shell"] as const).filter(name => name !== courtesy);
	expect(ctx.canStartTurn()).toBe(false);
	expect(ctx.canStartTurn({ ignore: others })).toBe(false);
	expect(ctx.canStartTurn({ ignore: [courtesy] })).toBe(true);
}

const everything = { ignore: ["draft", "dialog", "interrupt", "planMode", "shell"] } as const;

describe("ctx.canStartTurn", () => {
	afterEach(async () => {
		agentPauseGate.resume();
		vi.restoreAllMocks();
		await disposeTestSessions();
	});

	it("turns false in the same tick a message is sent, and true again once its turn is over", async () => {
		const { session, mock, pi, ctx } = await start([{ content: ["ok"] }]);
		expect(ctx.canStartTurn()).toBe(true);
		pi.sendMessage(wake, { triggerTurn: true });
		expect(ctx.canStartTurn(everything)).toBe(false);
		await session.waitForAdmittedSubmissions();
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(ctx.canStartTurn()).toBe(true);
	});

	it("is false from the moment a prompt is submitted, before the session streams", async () => {
		const { session, modelRegistry, ctx } = await start([{ content: ["ok"] }]);
		const key = holdApiKey(modelRegistry);
		const prompt = session.prompt("human");
		expect(ctx.isIdle()).toBe(true);
		expect(ctx.canStartTurn(everything)).toBe(false);
		await key.reached;
		expect(ctx.canStartTurn(everything)).toBe(false);
		key.release();
		await prompt;
		await session.waitForIdle();
		expect(ctx.canStartTurn()).toBe(true);
	});

	it("is false inside a slash command's handler and true after it", async () => {
		const { session, ctx, inCommand } = await start();
		await session.prompt("/probe");
		expect(inCommand()).toBe(false);
		expect(ctx.canStartTurn()).toBe(true);
	});

	it("a command's follow-up starts a turn when idle and waits for a running one", async () => {
		const streaming = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { session, mock } = await start(
			[
				{ content: ["first"] },
				async () => {
					streaming.resolve();
					await finish.promise;
					return { content: ["second"] };
				},
				{ content: ["third"] },
			],
			api =>
				api.registerCommand("takeover", {
					handler: async () => api.sendMessage(wake, { triggerTurn: true, deliverAs: "followUp" }),
				}),
		);
		const settle = async () => {
			await session.waitForAdmittedSubmissions();
			await session.waitForIdle();
		};
		await session.prompt("/takeover");
		await settle();
		expect(mock.calls).toHaveLength(1);

		const run = session.prompt("human");
		await streaming.promise;
		await session.prompt("/takeover");
		finish.resolve();
		await run;
		await settle();
		expect(mock.calls).toHaveLength(3);
		const wakes = mock.calls.map(call => JSON.stringify(call.context.messages).split("WAKE").length - 1);
		expect(wakes).toEqual([1, 1, 2]);
	});

	it("is false while a follow-up for an idle session still prepares its images", async () => {
		const { session, ctx } = await start([{ content: ["ok"] }]);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			reached.resolve();
			await release.promise;
			return images;
		});
		const followUp = session.followUp("look", [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }]);
		await reached.promise;
		expect(ctx.isIdle()).toBe(true);
		expect(ctx.canStartTurn(everything)).toBe(false);
		release.resolve();
		await followUp;
		await session.waitForIdle();
		expect(ctx.canStartTurn()).toBe(true);
	});

	it("is false while the session is being replaced", async () => {
		const { session, ctx } = await start();
		const replaced = session.newSession();
		expect(ctx.isIdle()).toBe(true);
		expect(ctx.canStartTurn(everything)).toBe(false);
		await replaced;
		expect(ctx.canStartTurn()).toBe(true);
	});

	it("is false while the session compacts, though nothing streams", async () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, ctx } = await start([{ content: ["first"] }, { content: ["second"] }], api => {
			api.on("session_before_compact", async event => {
				reached.resolve();
				await release.promise;
				const { firstKeptEntryId, tokensBefore } = event.preparation;
				return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore } };
			});
		});
		await session.prompt(`one ${"word ".repeat(30_000)}`);
		await session.prompt(`two ${"word ".repeat(30_000)}`);
		await session.waitForIdle();
		expect(ctx.canStartTurn()).toBe(true);
		const compaction = session.compact();
		await reached.promise;
		expect(ctx.isIdle()).toBe(true);
		expect(ctx.canStartTurn(everything)).toBe(false);
		release.resolve();
		await compaction;
		await session.waitForIdle();
		expect(ctx.canStartTurn()).toBe(true);
	});

	it("is false for a client that starts no turns for extensions, and while agents are paused", async () => {
		const { session, ctx } = await start();
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		expect(ctx.isIdle()).toBe(true);
		expect(ctx.canStartTurn(everything)).toBe(false);
		session.setClientBridge(undefined);
		agentPauseGate.pause();
		expect(ctx.canStartTurn(everything)).toBe(false);
		agentPauseGate.resume();
		expect(ctx.canStartTurn()).toBe(true);
	});

	it("leaves a run the user stopped alone until a turn finishes", async () => {
		const streaming = Promise.withResolvers<void>();
		const { session, ctx } = await start([
			() => {
				streaming.resolve();
				return { content: ["working"], delayMs: 60_000 };
			},
			{ content: ["ok"] },
		]);
		const run = session.prompt("human").catch(() => {});
		await streaming.promise;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await run;
		await session.waitForIdle();
		expectOnly(ctx, "interrupt");
		await session.prompt("go on");
		await session.waitForIdle();
		expect(ctx.canStartTurn()).toBe(true);
	});

	it("leaves plan mode to the user", async () => {
		const { session, ctx } = await start();
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		expectOnly(ctx, "planMode");
	});

	it("waits for the user's answer to an open question", async () => {
		const { session, ctx } = await start();
		const answer = Promise.withResolvers<void>();
		const question = session.waitForUser(() => answer.promise);
		expectOnly(ctx, "dialog");
		answer.resolve();
		await question;
		expect(ctx.canStartTurn()).toBe(true);
	});

	it("in the TUI, waits for a draft, an open dialog, and a prompt Enter took that the session has not seen", async () => {
		const state = beginSettingsTest();
		const agentRoot = TempDir.createSync("omp-can-start-turn-");
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		setAgentDir(agentRoot.path());
		let mode: InteractiveMode | undefined;
		const term = createModeTerminal({ columns: 120, rows: 40 });
		try {
			HistoryStorage.close();
			await initTheme();
			await Settings.init({ inMemory: true, cwd: agentRoot.path() });
			const { session } = await createExtensionSession(
				api => {
					api.on("input", async event => {
						if (event.text.startsWith("!")) return undefined;
						reached.resolve();
						await release.promise;
						return { handled: true };
					});
				},
				{ agent: { convertToLlm } },
			);
			disableStartupChrome(session.settings);
			mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
			await mode.init({ suppressWelcomeIntro: true });
			await term.settle();
			const ctx = session.extensionRunner!.createContext();
			expect(ctx.canStartTurn()).toBe(true);

			mode.composer.setText("half a thought");
			expectOnly(ctx, "draft");
			mode.composer.setText("");

			term.press("ctrl+r");
			await term.settle();
			expectOnly(ctx, "dialog");
			term.press("escape");
			await term.settle();
			expect(ctx.canStartTurn()).toBe(true);

			for (const command of ["!sleep 600", "!cd elsewhere"]) {
				const shell = Promise.withResolvers<void>();
				vi.spyOn(mode, "handleBashCommand").mockImplementation(() => shell.promise);
				mode.composer.setText(command);
				mode.composer.submit();
				await term.settle();
				// `!cd` moves the session itself, which no option may overlap.
				if (command.startsWith("!cd")) expect(ctx.canStartTurn(everything)).toBe(false);
				else expectOnly(ctx, "shell");
				shell.resolve();
				await mode.waitForSubmissionDispatches();
				expect(ctx.canStartTurn()).toBe(true);
			}

			mode.composer.setText("a finished thought");
			mode.composer.submit();
			await reached.promise;
			expect(mode.composer.text()).toBe("");
			expect(session.hasAdmittedSubmission).toBe(false);
			expect(ctx.canStartTurn(everything)).toBe(false);
			release.resolve();
			await mode.waitForSubmissionDispatches();
			expect(ctx.canStartTurn()).toBe(true);
		} finally {
			release.resolve();
			mode?.stop();
			await mode?.shell.stop();
			term.dispose();
			await disposeTestSessions();
			AgentStorage.close();
			HistoryStorage.close();
			closeSessionIndex();
			closeModelCache();
			restoreSettingsTestState(state);
			__resetDirsFromEnvForTests();
			agentRoot.removeSync();
		}
	});

	it("waits for the user's own shell command", async () => {
		const { session, ctx } = await start();
		const command = session.executeBash("sleep 30");
		expect(session.isBashRunning).toBe(true);
		expectOnly(ctx, "shell");
		session.abortBash();
		await command;
		expect(ctx.canStartTurn()).toBe(true);
	});
});
