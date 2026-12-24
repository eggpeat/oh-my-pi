/**
 * Contract: `SessionMaintenance.contextFitsModel(model)` judges the request `model` itself would receive.
 * Native Responses reasoning replays only to its producing model while its session replays native history,
 * so a different retry candidate is not charged the active model's replayed reasoning.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model, ProviderSessionState, UserMessage } from "@oh-my-pi/pi-ai";
import { AgyHost, type AgyTransport, type AgyTransportOptions } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { transcriptDigest } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	DATE_CWD_REMINDER_CUSTOM_TYPE,
	renderDateCwdReminder,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { formatLocalCalendarDate } from "@oh-my-pi/pi-coding-agent/utils/local-date";
import { normalizePromptPath } from "@oh-my-pi/pi-coding-agent/utils/prompt-path";
import { TempDir } from "@oh-my-pi/pi-utils";

const active = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol");
// Same encoding, another model: it gets the turns re-encoded without their reasoning.
const candidate: Model<"openai-codex-responses"> = {
	...getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6-sol"),
	contextWindow: 2_000,
};
const reasoningItem = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e".repeat(16_000) };

function responsesTurn(producer: Model, text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: producer.api,
		provider: producer.provider,
		model: producer.id,
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: producer.provider,
			dt: true,
			items: [reasoningItem, { type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
		},
		usage: {
			input: 0,
			output: 6_000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 6_000,
			reasoningTokens: 5_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

const codexTurn = (text: string, timestamp: number) => responsesTurn(active, text, timestamp);

/** Maintenance over `messages`; `usageTokens` adds provider usage anchored to the active model's last request. */
function maintenance(
	messages: AgentMessage[],
	options: {
		usageTokens?: number;
		providerSessionState?: Map<string, ProviderSessionState>;
		sessionManager?: SessionManager;
	} = {},
): SessionMaintenance {
	const agent = new Agent({ initialState: { model: active, systemPrompt: [], tools: [], messages } });
	const sessionManager = options.sessionManager ?? SessionManager.inMemory();
	const host = {
		agent,
		settings: Settings.isolated({ "compaction.reserveTokens": 200 }),
		model: () => active,
		messages: () => agent.state.messages,
		nonMessageTokenSource: () => ({}),
		providerSessionState: options.providerSessionState,
		sessionId: () => "test-session",
		sessionManager,
		buildDisplaySessionContext: (model: Model = active) => sessionManager.buildSessionContext({ model }),
		getContextUsage: ({ contextWindow }: { contextWindow: number }) =>
			options.usageTokens === undefined
				? undefined
				: { tokens: options.usageTokens, contextWindow, percent: (options.usageTokens / contextWindow) * 100 },
	} as unknown as SessionMaintenanceHost;
	return new SessionMaintenance(host);
}

const user = (content: string, timestamp = 0) => ({ role: "user" as const, content, timestamp });
const smallActive = { ...active, contextWindow: 2_000 };
const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

/** A session holding a remote compaction kept at the entry `beforeKept` returns. */
function remoteCompacted(beforeKept: (sessionManager: SessionManager) => string): SessionManager {
	const sessionManager = SessionManager.inMemory();
	const keptId = beforeKept(sessionManager);
	const compactionItem = { type: "compaction", encrypted_content: "native-state" };
	sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
		preserveData: {
			openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
		},
	});
	return sessionManager;
}

const unreported: AssistantMessage = {
	...codexTurn("Important conclusion.", 1),
	content: [
		{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoningItem) },
		{ type: "text", text: "Important conclusion." },
	],
};
delete unreported.usage.reasoningTokens;

describe("SessionMaintenance.contextFitsModel", () => {
	it("fits a candidate whose request drops the active model's replayed reasoning", () => {
		const turn = codexTurn("Important conclusion.", 1);
		expect(convertCodexResponsesMessages(candidate, { messages: [turn] }).some(i => i.type === "reasoning")).toBe(
			false,
		);
		expect(maintenance([turn]).contextFitsModel(candidate)).toBe(true);
		// Control: the producing model replays the 5,000 reasoning tokens, so the same window cannot hold them.
		expect(maintenance([turn]).contextFitsModel(smallActive)).toBe(false);
	});

	it.each([
		["reported reasoning tokens", codexTurn("Important conclusion.", 1)],
		["no reported reasoning tokens, at its signature price", unreported],
	])("moves provider usage off a replay with %s", (_label, turn) => {
		// The active model's last prompt replayed the turn's ~5,000 reasoning tokens.
		const retained = [user("Question?"), turn, user("And then?", 2)];
		expect(maintenance(retained, { usageTokens: 5_100 }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(retained, { usageTokens: 5_100 }).contextFitsModel(smallActive)).toBe(false);
	});

	it("does not charge a candidate whose cold session rebuilds its own reasoning out of the request", () => {
		const copilot = { ...getBundledModel<"openai-responses">("github-copilot", "gpt-5.2"), contextWindow: 2_000 };
		const turn = responsesTurn(copilot, "Important conclusion.", 1);
		// A connection-bound host starts cold until its first response; a warm one replays the reasoning.
		expect(maintenance([turn], { providerSessionState: new Map() }).contextFitsModel(copilot)).toBe(true);
		expect(maintenance([turn]).contextFitsModel(copilot)).toBe(false);
	});

	it("takes a failed turn off the candidate's floor at the candidate's own count", () => {
		// 1,900 tokens of retained text (bytes/4) overflow the candidate's 1,800-token budget either way.
		const failed = codexTurn("Partial answer.", 1);
		expect(maintenance([user("x".repeat(7_600)), failed]).contextFitsModel(candidate, failed)).toBe(false);
	});

	it("judges a candidate that cannot replay a remote compaction on the history behind it", () => {
		const sessionManager = remoteCompacted(sm => {
			sm.appendMessage(user("x".repeat(16_000)));
			return sm.appendMessage(codexTurn("Compacted answer.", 1));
		});
		sessionManager.appendMessage(user("After compaction.", 2));
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		// The codex candidate replays the payload; Claude reads the ~4,000-token history behind it.
		expect(maintenance(live, { sessionManager }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
	});

	it("drops only the failed turn from a candidate's rebuilt history, not an earlier reply sharing its millisecond", () => {
		const sessionManager = remoteCompacted(sm => {
			sm.appendMessage(user("Question?"));
			// ~4,000 tokens of earlier reply, stamped the same millisecond as the failed turn.
			sm.appendMessage(responsesTurn(active, "x".repeat(16_000), 5));
			return sm.appendMessage(user("And then?", 6));
		});
		const failed: AssistantMessage = { ...responsesTurn(active, "Partial answer.", 5), stopReason: "error" };
		sessionManager.appendMessage(failed);
		// The failed turn is live in the agent; the rebuilt context leaves a trailing error turn out.
		const live = [...sessionManager.buildSessionContext({ model: active }).messages, failed];
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude, failed)).toBe(false);
	});

	it("counts the snapcompact archive behind a remote compaction as the text a reader of text in place of frames gets", () => {
		// DeepSeek V4.1 Flash cannot replay the remote compaction, so it reads the older archive, as text
		// (catalog `snapcompact-text-archive`).
		const deepseek = { ...getBundledModel("opencode-go", "deepseek-v4.1-flash"), contextWindow: 60_000 };
		const sessionManager = SessionManager.inMemory();
		const archivedId = sessionManager.appendMessage(user("Archived turn."));
		// ~33,000 tokens of kept source behind one frame; the reader takes 60% of its threshold of it.
		const text = "archived history line\n".repeat(6_000);
		const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
		sessionManager.appendCompaction("Archived onto frames.", undefined, archivedId, 40_000, {
			method: "snapcompact",
			preserveData: {
				snapcompact: {
					frames: [frame],
					text,
					textHead: text.slice(0, 100),
					textTail: text.slice(-100),
					totalChars: 216,
					truncatedChars: 0,
				},
			},
		});
		// ~25,000 tokens the remote compaction summarized and the archive's readers still read.
		sessionManager.appendMessage(user("y".repeat(100_000), 1));
		const keptId = sessionManager.appendMessage(user("Kept question.", 2));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		expect(maintenance(live, { sessionManager }).contextFitsModel(deepseek)).toBe(false);
		// Control: a reader of the frames fits the same window.
		expect(maintenance(live, { sessionManager }).contextFitsModel({ ...claude, contextWindow: 60_000 })).toBe(true);
	});

	it("skips an antigravity-cli candidate whose replay exceeds the CLI byte limit inside its token window", () => {
		const agy = getBundledModel("antigravity-cli", "gemini-4-carbon");
		const messages = [user("x".repeat(200_000), 0)];
		// ~50k tokens fit agy's 1M-token window, but not its 150,000-byte replay ceiling.
		expect(maintenance(messages).contextFitsModel(agy)).toBe(false);
		// Control: the same history fits a candidate without that byte ceiling at the same token budget.
		expect(maintenance(messages).contextFitsModel({ ...claude, contextWindow: 1_000_000 })).toBe(true);
		// A conversation under the byte ceiling still fits agy.
		expect(maintenance([user("x".repeat(100_000), 0)]).contextFitsModel(agy)).toBe(true);
	});

	it("excludes the failed turn from an antigravity-cli candidate's replay byte check", () => {
		const agy = getBundledModel("antigravity-cli", "gemini-4-carbon");
		const failed = codexTurn("z".repeat(100_000), 1);
		const messages = [user("y".repeat(100_000), 0), failed, user("Continue.", 2)];
		// With the failed turn (~200 KB) agy cannot replay it; dropping it leaves ~100 KB, which fits.
		expect(maintenance(messages).contextFitsModel(agy)).toBe(false);
		expect(maintenance(messages).contextFitsModel(agy, failed)).toBe(true);
	});

	it("judges an antigravity-cli candidate that cannot replay a remote compaction on the history behind it", () => {
		const agy = getBundledModel("antigravity-cli", "gemini-4-carbon");
		const sessionManager = remoteCompacted(sm => {
			sm.appendMessage(user("x".repeat(160_000), 0));
			return sm.appendMessage(codexTurn("Compacted answer.", 1));
		});
		sessionManager.appendMessage(user("After compaction.", 2));
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		// Replaying the remote compaction sends almost nothing, but agy reads the ~160 KB behind it.
		expect(maintenance(live, { sessionManager }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(live, { sessionManager }).contextFitsModel(agy)).toBe(false);
	});

	it("accepts an antigravity-cli candidate when a checkpoint keeps the replay under the byte limit", () => {
		const agy = getBundledModel("antigravity-cli", "gemini-4-carbon");
		const bigOld = user("q".repeat(160_000), 0);
		const answer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Checkpoint answer." }],
			api: agy.api,
			provider: agy.provider,
			model: agy.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: "conv-agy-checkpoint",
			digest: transcriptDigest([bigOld, answer]),
			checkpoint: { steps: 4, generations: 4, executions: 4 },
		};
		const messages = [bigOld, answer, user("Next question.", 2)];
		// Only the turn after the checkpoint replays, so the 160 KB prefix behind it is not sent as text.
		expect(maintenance(messages).contextFitsModel(agy)).toBe(true);
	});
});

describe("SessionMaintenance.contextFitsModel with createAgentSession reminders", () => {
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	function createRetryStream(model: Model, text: string, status: "fail" | "ok") {
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			if (status === "fail") {
				const error: AssistantMessage = {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error",
					errorMessage: "503 Service unavailable",
					errorStatus: 503,
					timestamp: Date.now(),
				};
				stream.push({ type: "error", reason: "error", error });
			} else {
				const done: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				};
				stream.push({ type: "done", reason: "stop", message: done });
			}
			stream.end();
		});
		return stream;
	}

	async function openFallbackSession(options: {
		sessionManager?: SessionManager;
		tempDir: TempDir;
		dispatched: string[];
		captured: Context[];
		fallbackChain: string[];
	}) {
		const authStorage = await AuthStorage.create(options.tempDir.join("auth.db"));
		cleanups.push(async () => authStorage.close());
		authStorage.keys.setRuntime("antigravity-cli", "test-token");
		const modelRegistry = new ModelRegistry(authStorage, options.tempDir.join("models.yml"));
		const modelSpec = (id: string) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 1_024,
		});
		modelRegistry.registerProvider("test-agy-fit", {
			baseUrl: "http://127.0.0.1:1",
			apiKey: "test-key",
			api: "test-agy-fit-api",
			models: [modelSpec("primary"), modelSpec("fallback")],
			streamSimple: (streamModel, context) => {
				options.captured.push(context);
				return createRetryStream(streamModel, "Fallback ok.", streamModel.id === "primary" ? "fail" : "ok");
			},
		});
		const primary = modelRegistry.find("test-agy-fit", "primary")!;
		const sessionManager = options.sessionManager ?? SessionManager.inMemory(options.tempDir.path());
		const { session } = await createAgentSession({
			cwd: options.tempDir.path(),
			agentDir: options.tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.maxRetries": 0,
				"retry.baseDelayMs": 1,
				"retry.fallbackChains": { default: options.fallbackChain },
			}),
			model: primary,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
			assertDispatchModel: streamModel => {
				options.dispatched.push(`${streamModel.provider}/${streamModel.id}`);
				if (streamModel.provider === "antigravity-cli") {
					throw new Error("agy-dispatch-sentinel");
				}
			},
		});
		cleanups.push(() => session.dispose());
		return session;
	}

	const reminderEntryCount = (sessionManager: SessionManager) =>
		sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === DATE_CWD_REMINDER_CUSTOM_TYPE).length;

	it("skips a fresh antigravity-cli fallback when the date/cwd reminder pushes replay over 150,000 bytes", async () => {
		using tempDir = TempDir.createSync("pi-agy-fit-fresh-");
		const dispatched: string[] = [];
		const captured: Context[] = [];
		const session = await openFallbackSession({
			tempDir,
			dispatched,
			captured,
			fallbackChain: ["antigravity-cli/gemini-4-carbon", "test-agy-fit/fallback"],
		});

		await session.sendUserMessage("x".repeat(149_950));

		const sentContent = captured[0]?.messages[0]?.content;
		const sentBytes =
			typeof sentContent === "string"
				? Buffer.byteLength(sentContent, "utf8")
				: Array.isArray(sentContent)
					? sentContent.reduce(
							(total, part) => total + (part.type === "text" ? Buffer.byteLength(part.text, "utf8") + 2 : 0),
							0,
						)
					: 0;
		expect(sentBytes).toBeGreaterThan(150_000);
		expect(dispatched).not.toContain("antigravity-cli/gemini-4-carbon");
		expect(dispatched).toContain("test-agy-fit/fallback");
		expect(reminderEntryCount(session.sessionManager)).toBe(1);
	});

	it("accepts an antigravity-cli fallback for two 100,000-byte turns when the saved checkpoint matches the reminded turn", async () => {
		using tempDir = TempDir.createSync("pi-agy-fit-checkpoint-");
		const agy = getBundledModel("antigravity-cli", "gemini-4-carbon");
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const reminder = renderDateCwdReminder("2026-08-14", normalizePromptPath(tempDir.path()));
		const first: UserMessage = { role: "user", content: "x".repeat(100_000), timestamp: 0, attribution: "user" };
		const prefixedFirst: UserMessage = { ...first, content: `${reminder}\n\n${first.content}` };
		const answer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Checkpoint answer." }],
			api: agy.api,
			provider: agy.provider,
			model: agy.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: "conv-reminded-checkpoint",
			digest: transcriptDigest([prefixedFirst, answer]),
			checkpoint: { steps: 2, generations: 2, executions: 2 },
		};
		sessionManager.appendMessage(first);
		sessionManager.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, {
			conversation: "user:0:user",
			turn: "user:0:user",
			reminder,
			placement: "prefix",
		});
		sessionManager.appendMessage(answer);

		const dispatched: string[] = [];
		const captured: Context[] = [];
		const session = await openFallbackSession({
			sessionManager,
			tempDir,
			dispatched,
			captured,
			fallbackChain: ["antigravity-cli/gemini-4-carbon"],
		});

		await session.sendUserMessage("y".repeat(100_000));

		expect(dispatched).toEqual(["test-agy-fit/primary", "antigravity-cli/gemini-4-carbon"]);
		// Recorded reminder for turn 1 plus today's reminder on turn 2; none added by the fit preview.
		expect(reminderEntryCount(session.sessionManager)).toBe(formatLocalCalendarDate() === "2026-08-14" ? 1 : 2);
	});

	it("accepts an antigravity-cli fallback for two 100,000-byte turns when the live ledger matches the reminded turn", async () => {
		using tempDir = TempDir.createSync("pi-agy-fit-live-");
		const agy = getBundledModel("antigravity-cli", "gemini-4-carbon");
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const reminder = renderDateCwdReminder("2026-08-14", normalizePromptPath(tempDir.path()));
		const first: UserMessage = { role: "user", content: "x".repeat(100_000), timestamp: 0, attribution: "user" };
		const prefixedFirst: UserMessage = { ...first, content: `${reminder}\n\n${first.content}` };
		const host = new AgyHost({
			startTransport: async (options: AgyTransportOptions): Promise<AgyTransport> => {
				const abort = new AbortController();
				const exit = Promise.withResolvers<number>();
				const sessionId = crypto.randomUUID();
				const configOptions = [
					{
						id: "model",
						name: "Model",
						type: "select" as const,
						currentValue: agy.id,
						options: [{ value: agy.id, name: agy.id }],
					},
				];
				return {
					exited: exit.promise,
					close: () => {
						abort.abort();
						exit.resolve(0);
					},
					connection: {
						signal: abort.signal,
						initialize: async () => ({ protocolVersion: 1 }),
						newSession: async () => ({ sessionId, configOptions }),
						loadSession: async () => ({ configOptions }),
						closeSession: async () => ({}),
						setSessionConfigOption: async () => ({ configOptions }),
						prompt: async () => {
							options.onUpdate({
								sessionId,
								update: {
									sessionUpdate: "agent_message_chunk",
									content: { type: "text", text: "Live answer." },
								},
							});
							return { stopReason: "end_turn" };
						},
						cancel: async () => {},
					},
				};
			},
		});
		cleanups.push(() => host.dispose());
		const stream = new AssistantMessageEventStream();
		const writer = new StepWriter(agy, stream);
		await host.step(agy, { messages: [prefixedFirst] }, { geminiDir: tempDir.path(), cwd: tempDir.path() }, writer);
		const answer: AssistantMessage = {
			...writer.output,
			providerPayload: undefined,
		};
		sessionManager.appendMessage(first);
		sessionManager.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, {
			conversation: "user:0:user",
			turn: "user:0:user",
			reminder,
			placement: "prefix",
		});
		sessionManager.appendMessage(answer);

		const dispatched: string[] = [];
		const captured: Context[] = [];
		const session = await openFallbackSession({
			sessionManager,
			tempDir,
			dispatched,
			captured,
			fallbackChain: ["antigravity-cli/gemini-4-carbon"],
		});
		session.providerSessionState.set(`antigravity-acp:${session.sessionId}`, host);

		await session.sendUserMessage("y".repeat(100_000));

		expect(dispatched).toEqual(["test-agy-fit/primary", "antigravity-cli/gemini-4-carbon"]);
		// Recorded reminder for turn 1 plus today's reminder on turn 2; none added by the fit preview.
		expect(reminderEntryCount(session.sessionManager)).toBe(formatLocalCalendarDate() === "2026-08-14" ? 1 : 2);
	});
});
