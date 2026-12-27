import { afterAll, afterEach, beforeAll, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage, RESCUE_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core";
import { type CompactionPreparation, generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { replayPrompt } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { defuseToolMarkup } from "@oh-my-pi/pi-ai/utils/tool-markup-defuse";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isEvalStateContext } from "@oh-my-pi/pi-coding-agent/eval/state";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	createSessionDateCwdReminderJournal,
	DateCwdReminderInjector,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { RETAINED_PROMPT_BUDGET_KEY } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { formatLocalCalendarDate } from "@oh-my-pi/pi-coding-agent/utils/local-date";
import { normalizePromptPath } from "@oh-my-pi/pi-coding-agent/utils/prompt-path";
import * as snapcompact from "@oh-my-pi/snapcompact";

/**
 * Antigravity CLI refuses a fresh replay above 150,000 bytes even when the history is far below
 * its 1M-token window. Compaction must shrink the kept recent tail so the compacted replay fits
 * and recovery retries instead of leaving an oversized replay or pausing.
 */

let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let session: AgentSession | undefined;

beforeAll(async () => {
	authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	authStorage.keys.setRuntime("google", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	vi.restoreAllMocks();
});

afterAll(() => {
	authStorage?.close();
});

const zeroUsage = {
	input: 1000,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

it("shrinks the kept tail so compacted Antigravity replay fits and retries", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const liveRequest = "summarize the last result";
	// Six completed turns with ~252 KB (~63K tokens) of tool output followed by a short live request.
	// A token-only cut at 60,000 tokens retains five turns (~210 KB), still above the 150,000-byte limit.
	const messages = buildOverflowHistory(model.id, now, liveRequest);
	for (const message of messages) sessionManager.appendMessage(message as never);

	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["soft"],
			// A kept tail this wide fits the 1M-token window but not the replay byte limit.
			"compaction.keepRecentTokens": 60_000,
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	session = active;
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();

	const compactionEnds: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") {
			compactionEnds.push(event);
			compactionDone.resolve();
		}
	});

	const failure = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "antigravity-acp",
		provider: "anthropic",
		model: model.id,
		stopReason: "error",
		errorMessage:
			"Antigravity CLI conversation replay is 252000 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
		errorId: AIError.create(AIError.Flag.ContextOverflow),
		usage: zeroUsage,
		timestamp: now + 101,
	} as AssistantMessage;
	active.agent.emitExternalEvent({ type: "message_end", message: failure });
	active.agent.emitExternalEvent({ type: "agent_end", messages: [failure] });
	await compactionDone.promise;
	await active.waitForIdle();

	expect(compactionEnds).toHaveLength(1);
	expect(compactionEnds[0]?.willRetry).toBe(true);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expect(active.agent.state.messages.some(message => message.role === "compactionSummary")).toBe(true);
	expect(active.agent.state.messages.at(-1)).toMatchObject({ role: "user", content: liveRequest });
	expectOutgoingReplayFits(active, model);
});

function buildOverflowHistory(
	modelId: string,
	now: number,
	liveRequest: string,
	extraUserPrompts: string[] = [],
): AgentMessage[] {
	const messages: AgentMessage[] = [];
	for (const [i, text] of extraUserPrompts.entries()) {
		messages.push(
			{ role: "user", content: text, timestamp: now - 1000 + i * 2 },
			{
				role: "assistant",
				content: [{ type: "text", text: `noted ${i}` }],
				api: "antigravity-acp",
				provider: "anthropic",
				model: modelId,
				stopReason: "stop",
				usage: zeroUsage,
				timestamp: now - 1000 + i * 2 + 1,
			},
		);
	}
	for (let i = 0; i < 6; i++) {
		const base = now + i * 10;
		messages.push(
			{ role: "user", content: `run check ${i}`, timestamp: base },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: `call-${i}`, name: "bash", arguments: { command: `check ${i}` } }],
				api: "antigravity-acp",
				provider: "anthropic",
				model: modelId,
				stopReason: "toolUse",
				usage: zeroUsage,
				timestamp: base + 1,
			},
			{
				role: "toolResult",
				toolCallId: `call-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: "x".repeat(42_000) }],
				isError: false,
				timestamp: base + 2,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: `done ${i}` }],
				api: "antigravity-acp",
				provider: "anthropic",
				model: modelId,
				stopReason: "stop",
				usage: zeroUsage,
				timestamp: base + 3,
			},
		);
	}
	messages.push({ role: "user", content: liveRequest, timestamp: now + 100 });
	return messages;
}

it("trims snapcompact retained prompts so the rebuilt Antigravity replay fits and retries", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const liveRequest = "summarize the last result";
	// Four 30 KB user prompts (~120 KB) plus the 42 KB kept tail would exceed 150,000 bytes if kept whole.
	const messages = buildOverflowHistory(
		model.id,
		now,
		liveRequest,
		Array.from({ length: 4 }, (_, i) => `prompt ${i} ${"p".repeat(30_000)}`),
	);
	for (const message of messages) sessionManager.appendMessage(message as never);

	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["snapcompact", "soft"],
			"compaction.keepRecentTokens": 60_000,
		}),
		modelRegistry,
	});
	session = active;
	vi.spyOn(snapcompact, "compact").mockImplementation(async preparation => ({
		summary: "snapcompact archive",
		shortSummary: "archive",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: 100_000,
		details: { readFiles: [], modifiedFiles: [] },
		preserveData: {
			[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 100, truncatedChars: 0, text: "snapcompact archive" },
		},
	}));
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();

	const compactionEnds: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") {
			compactionEnds.push(event);
			if (event.willRetry || event.action === "context-full") compactionDone.resolve();
		}
	});

	const failure = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "antigravity-acp",
		provider: "anthropic",
		model: model.id,
		stopReason: "error",
		errorMessage:
			"Antigravity CLI conversation replay is 372000 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
		errorId: AIError.create(AIError.Flag.ContextOverflow),
		usage: zeroUsage,
		timestamp: now + 101,
	} as AssistantMessage;
	active.agent.emitExternalEvent({ type: "message_end", message: failure });
	active.agent.emitExternalEvent({ type: "agent_end", messages: [failure] });
	await compactionDone.promise;
	await active.waitForIdle();

	expect(compactionEnds).toHaveLength(1);
	expect(compactionEnds[0]?.action).toBe("snapcompact");
	expect(compactionEnds[0]?.willRetry).toBe(true);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	const summary = active.agent.state.messages.find(message => message.role === "compactionSummary");
	expect(summary?.retainedPrompts?.length).toBeGreaterThan(0);
	expect(active.agent.state.messages.at(-1)).toMatchObject({ role: "user", content: liveRequest });
	expectOutgoingReplayFits(active, model);
});

it("counts the resumed eval state note when trimming snapcompact retained prompts for Antigravity", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const liveRequest = "summarize the last result";
	const evalMessages: AgentMessage[] = [
		{ role: "user", content: "run eval", timestamp: now - 2000 },
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "eval-0", name: "eval", arguments: { code: "1" } }],
			api: "antigravity-acp",
			provider: "anthropic",
			model: model.id,
			stopReason: "toolUse",
			usage: zeroUsage,
			timestamp: now - 1999,
		},
		{
			role: "toolResult",
			toolCallId: "eval-0",
			toolName: "eval",
			content: [{ type: "text", text: "1" }],
			isError: false,
			timestamp: now - 1998,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "eval done" }],
			api: "antigravity-acp",
			provider: "anthropic",
			model: model.id,
			stopReason: "stop",
			usage: zeroUsage,
			timestamp: now - 1997,
		},
	];
	const messages = [
		...evalMessages,
		...buildOverflowHistory(
			model.id,
			now,
			liveRequest,
			Array.from({ length: 4 }, (_, i) => `prompt ${i} ${"p".repeat(30_000)}`),
		),
	];
	for (const message of messages) sessionManager.appendMessage(message as never);

	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["snapcompact", "soft"],
			"compaction.keepRecentTokens": 60_000,
		}),
		modelRegistry,
		evalToolSession: {
			cwd: sessionManager.getCwd(),
			hasUI: false,
			getSessionFile: () => null,
			getEvalSessionId: () => "antigravity-eval-trim-test",
		} as never,
	});
	session = active;
	vi.spyOn(snapcompact, "compact").mockImplementation(async preparation => ({
		summary: "snapcompact archive",
		shortSummary: "archive",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: 100_000,
		details: { readFiles: [], modifiedFiles: [] },
		preserveData: {
			[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 100, truncatedChars: 0, text: "snapcompact archive" },
		},
	}));
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();

	const compactionEnds: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") {
			compactionEnds.push(event);
			if (event.willRetry || event.action === "context-full") compactionDone.resolve();
		}
	});

	const failure = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "antigravity-acp",
		provider: "anthropic",
		model: model.id,
		stopReason: "error",
		errorMessage:
			"Antigravity CLI conversation replay is 372000 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
		errorId: AIError.create(AIError.Flag.ContextOverflow),
		usage: zeroUsage,
		timestamp: now + 101,
	} as AssistantMessage;
	active.agent.emitExternalEvent({ type: "message_end", message: failure });
	active.agent.emitExternalEvent({ type: "agent_end", messages: [failure] });
	await compactionDone.promise;
	await active.waitForIdle();

	expect(compactionEnds).toHaveLength(1);
	expect(compactionEnds[0]?.action).toBe("snapcompact");
	expect(compactionEnds[0]?.willRetry).toBe(true);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expect(isEvalStateContext(active.agent.state.messages.at(-1))).toBe(true);
	const summary = active.agent.state.messages.find(message => message.role === "compactionSummary");
	expect(summary?.retainedPrompts?.length).toBeGreaterThan(0);
	const lastUserMessage = active.agent.state.messages.findLast(message => message.role === "user");
	expect(lastUserMessage).toMatchObject({ role: "user", content: liveRequest });
	expectOutgoingReplayFits(active, model);
});

it("falls back from snapcompact to soft when zero retained prompts cannot fit the Antigravity replay limit", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const liveRequest = "summarize the last result";
	const messages = buildOverflowHistory(model.id, now, liveRequest);
	for (const message of messages) sessionManager.appendMessage(message as never);

	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	let hookCalls = 0;
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			// Let the first attempt run real snapcompact; supply the fallback soft summary.
			if (hookCalls++ === 0) return undefined;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["snapcompact", "soft"],
			"compaction.keepRecentTokens": 60_000,
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	session = active;
	vi.spyOn(snapcompact, "compact").mockImplementation(async preparation => ({
		summary: "a".repeat(160_000),
		shortSummary: "oversized",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: 100_000,
		details: { readFiles: [], modifiedFiles: [] },
		preserveData: {
			[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 160_000, truncatedChars: 0, text: "a".repeat(160_000) },
		},
	}));
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();

	const compactionEnds: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") {
			compactionEnds.push(event);
			if (event.willRetry) compactionDone.resolve();
		}
	});

	const failure = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "antigravity-acp",
		provider: "anthropic",
		model: model.id,
		stopReason: "error",
		errorMessage:
			"Antigravity CLI conversation replay is 252000 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
		errorId: AIError.create(AIError.Flag.ContextOverflow),
		usage: zeroUsage,
		timestamp: now + 101,
	} as AssistantMessage;
	active.agent.emitExternalEvent({ type: "message_end", message: failure });
	active.agent.emitExternalEvent({ type: "agent_end", messages: [failure] });
	await compactionDone.promise;
	await active.waitForIdle();

	expect(compactionEnds.map(end => end.action)).toEqual(["snapcompact", "context-full"]);
	expect(compactionEnds[0]?.errorMessage).toContain("replay byte limit");
	expect(compactionEnds[1]?.willRetry).toBe(true);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expect(active.agent.state.messages.at(-1)).toMatchObject({ role: "user", content: liveRequest });
	expectOutgoingReplayFits(active, model);
});

it("falls back past snapcompact when the resumed eval state note pushes zero-prompt replay over the limit", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const liveRequest = "summarize the last result";
	const evalMessages: AgentMessage[] = [
		{ role: "user", content: "run eval", timestamp: now - 2000 },
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "eval-0", name: "eval", arguments: { code: "1" } }],
			api: "antigravity-acp",
			provider: "anthropic",
			model: model.id,
			stopReason: "toolUse",
			usage: zeroUsage,
			timestamp: now - 1999,
		},
		{
			role: "toolResult",
			toolCallId: "eval-0",
			toolName: "eval",
			content: [{ type: "text", text: "1" }],
			isError: false,
			timestamp: now - 1998,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "eval done" }],
			api: "antigravity-acp",
			provider: "anthropic",
			model: model.id,
			stopReason: "stop",
			usage: zeroUsage,
			timestamp: now - 1997,
		},
	];
	const messages = [...evalMessages, ...buildOverflowHistory(model.id, now, liveRequest)];
	for (const message of messages) sessionManager.appendMessage(message as never);

	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	let hookCalls = 0;
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			if (hookCalls++ === 0) return undefined;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["snapcompact", "soft"],
			"compaction.keepRecentTokens": 60_000,
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
		evalToolSession: {
			cwd: sessionManager.getCwd(),
			hasUI: false,
			getSessionFile: () => null,
			getEvalSessionId: () => "antigravity-eval-reject-test",
		} as never,
	});
	session = active;
	// Fits without the ~510-byte resumed eval state note, exceeds 150,000 bytes once the note is appended.
	const borderlineSummary = "a".repeat(106_400);
	vi.spyOn(snapcompact, "compact").mockImplementation(async preparation => ({
		summary: borderlineSummary,
		shortSummary: "borderline",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: 100_000,
		details: { readFiles: [], modifiedFiles: [] },
		preserveData: {
			[snapcompact.PRESERVE_KEY]: {
				frames: [],
				totalChars: borderlineSummary.length,
				truncatedChars: 0,
				text: borderlineSummary,
			},
		},
	}));
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();

	const compactionEnds: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") {
			compactionEnds.push(event);
			if (event.willRetry) compactionDone.resolve();
		}
	});

	const failure = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "antigravity-acp",
		provider: "anthropic",
		model: model.id,
		stopReason: "error",
		errorMessage:
			"Antigravity CLI conversation replay is 252000 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
		errorId: AIError.create(AIError.Flag.ContextOverflow),
		usage: zeroUsage,
		timestamp: now + 101,
	} as AssistantMessage;
	active.agent.emitExternalEvent({ type: "message_end", message: failure });
	active.agent.emitExternalEvent({ type: "agent_end", messages: [failure] });
	await compactionDone.promise;
	await active.waitForIdle();

	expect(compactionEnds.map(end => end.action)).toEqual(["snapcompact", "context-full"]);
	expect(compactionEnds[0]?.errorMessage).toContain("replay byte limit");
	expect(compactionEnds[1]?.willRetry).toBe(true);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expect(isEvalStateContext(active.agent.state.messages.at(-1))).toBe(true);
	const lastUserMessage = active.agent.state.messages.findLast(message => message.role === "user");
	expect(lastUserMessage).toMatchObject({ role: "user", content: liveRequest });
	expectOutgoingReplayFits(active, model);
});

/** The next request's messages with the reminders the retry will send, before the sender escapes them. */
function outgoingReplayRawMessages(active: AgentSession, model: Model): Message[] {
	const llm = convertToLlm(active.agent.state.messages, model);
	const journal = createSessionDateCwdReminderJournal(active.sessionManager);
	return new DateCwdReminderInjector({
		load: () => journal.load(),
		record: () => {},
	}).transform(
		{ systemPrompt: active.agent.state.systemPrompt, messages: llm },
		formatLocalCalendarDate(),
		normalizePromptPath(active.sessionManager.getCwd()),
	).messages;
}

/** The next request's messages as the sender escapes them. */
function outgoingReplayMessages(active: AgentSession, model: Model): Message[] {
	return defuseToolMarkup(model, {
		systemPrompt: active.agent.state.systemPrompt,
		messages: outgoingReplayRawMessages(active, model),
	}).messages;
}

function expectOutgoingReplayFits(active: AgentSession, model: Model): void {
	// replayPrompt is the provider's own check, on the request as the sender escapes it: it throws
	// the overflow error above the limit.
	expect(() => replayPrompt(outgoingReplayMessages(active, model))).not.toThrow();
}

/** Whether the provider would reject the next replay. */
function outgoingReplayRejected(active: AgentSession, model: Model): boolean {
	try {
		replayPrompt(outgoingReplayMessages(active, model));
		return false;
	} catch {
		return true;
	}
}

/** Whether the provider accepts the next replay as raw text, before the sender escapes it. */
function outgoingReplayAcceptedRaw(active: AgentSession, model: Model): boolean {
	try {
		replayPrompt(outgoingReplayRawMessages(active, model));
		return true;
	} catch {
		return false;
	}
}

it("keeps a recent @file screenshot when compacting for Antigravity", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const liveRequest = "describe the screenshot";
	const screenshotData = "A".repeat(160_000);
	const messages: AgentMessage[] = [
		...buildOverflowHistory(model.id, now, liveRequest).slice(0, -1),
		{
			role: "fileMention",
			files: [
				{
					path: "screenshot.png",
					content: "",
					image: { type: "image", data: screenshotData, mimeType: "image/png" },
				},
			],
			timestamp: now + 90,
		},
		{ role: "user", content: liveRequest, timestamp: now + 100 },
	];
	for (const message of messages) sessionManager.appendMessage(message as never);

	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 60_000,
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	session = active;
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();

	const compactionEnds: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") {
			compactionEnds.push(event);
			compactionDone.resolve();
		}
	});

	const failure = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "antigravity-acp",
		provider: "anthropic",
		model: model.id,
		stopReason: "error",
		errorMessage:
			"Antigravity CLI conversation replay is 252000 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
		errorId: AIError.create(AIError.Flag.ContextOverflow),
		usage: zeroUsage,
		timestamp: now + 1001,
	} as AssistantMessage;
	active.agent.emitExternalEvent({ type: "message_end", message: failure });
	active.agent.emitExternalEvent({ type: "agent_end", messages: [failure] });
	await compactionDone.promise;
	await active.waitForIdle();

	expect(compactionEnds).toHaveLength(1);
	expect(compactionEnds[0]?.willRetry).toBe(true);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expect(active.agent.state.messages.some(message => message.role === "fileMention")).toBe(true);
	expect(active.agent.state.messages.at(-1)).toMatchObject({ role: "user", content: liveRequest });
	expectOutgoingReplayFits(active, model);
});

it("moves past a partial shake to soft when overflow replay still exceeds the Antigravity byte limit", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const messages = buildOverflowHistory(model.id, now, "summarize the last result");
	for (const message of messages) sessionManager.appendMessage(message as never);
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["shake", "soft"],
			"compaction.keepRecentTokens": 60_000,
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	session = active;
	vi.spyOn(active, "shake").mockImplementation(async () => {
		const firstToolIdx = active.agent.state.messages.findIndex(message => message.role === "toolResult");
		const next = active.agent.state.messages.map((message, index) =>
			index === firstToolIdx && message.role === "toolResult"
				? { ...message, content: [{ type: "text" as const, text: "[elided]" }] }
				: message,
		);
		active.agent.replaceMessages(next);
		return { mode: "elide" as const, toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 10_500 };
	});
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();
	const compactionStarts: string[] = [];
	const compactionEnds: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_start") compactionStarts.push(event.action);
		if (event.type === "auto_compaction_end") {
			compactionEnds.push(event);
			if (event.willRetry || event.errorMessage) compactionDone.resolve();
		}
	});
	emitAntigravityOverflow(active, model, now + 101);
	await compactionDone.promise;
	await active.waitForIdle();
	expect(compactionStarts).toEqual(["shake", "context-full"]);
	expect(compactionEnds[0]?.action).toBe("shake");
	expect(compactionEnds[0]?.willRetry).toBe(false);
	expect(compactionEnds[0]?.errorMessage).toContain("still above the threshold");
	expect(compactionEnds.at(-1)?.willRetry).toBe(true);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expectOutgoingReplayFits(active, model);
});

it("rescues a compacted Antigravity replay above the byte limit with large-output rescue before retrying", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const messages: AgentMessage[] = [
		{ role: "user", content: "earlier work", timestamp: now - 200 },
		{
			role: "assistant",
			content: [{ type: "text", text: "earlier done" }],
			api: model.api,
			provider: "anthropic",
			model: model.id,
			stopReason: "stop",
			usage: zeroUsage,
			timestamp: now - 199,
		},
		{ role: "user", content: "run four checks", timestamp: now - 100 },
		{
			role: "assistant",
			content: [0, 1, 2, 3].map(i => ({
				type: "toolCall" as const,
				id: `call-${i}`,
				name: "bash",
				arguments: { command: `run ${i}` },
			})),
			api: model.api,
			provider: "anthropic",
			model: model.id,
			stopReason: "toolUse",
			usage: zeroUsage,
			timestamp: now - 50,
		},
		...[0, 1, 2, 3].map((i): AgentMessage => ({
			role: "toolResult",
			toolCallId: `call-${i}`,
			toolName: "bash",
			content: [{ type: "text", text: "x".repeat(40_000) }],
			isError: false,
			timestamp: now - 49 + i,
		})),
	];
	for (const message of messages) sessionManager.appendMessage(message as never);
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 20_000,
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	session = active;
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end" && (event.willRetry || event.errorMessage)) compactionDone.resolve();
	});
	emitAntigravityOverflow(active, model, now + 101);
	await compactionDone.promise;
	await active.waitForIdle();
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expectOutgoingReplayFits(active, model);
});

it("pauses instead of retrying when an Antigravity compacted replay stays above the byte limit", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const messages: AgentMessage[] = buildOverflowHistory(model.id, now - 1_000, "old request").slice(0, -1);
	messages.push({ role: "user", content: "latest prompt", timestamp: now + 100 });
	for (const message of messages) sessionManager.appendMessage(message as never);
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary: "s".repeat(152_000), firstKeptEntryId, tokensBefore, details: {} } };
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 2_000,
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	session = active;
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") compactionDone.resolve();
	});
	emitAntigravityOverflow(active, model, now + 101);
	await compactionDone.promise;
	await active.waitForIdle();
	expect(continueSpy).not.toHaveBeenCalled();
	expect(sessionManager.getLatestCompaction()?.warning).toContain("Compaction freed too little context");
});

it("splits a long unfinished Antigravity turn without overlapping or rejecting summary requests", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const messages: AgentMessage[] = [
		{ role: "user", content: "earlier question", timestamp: now - 100 },
		{
			role: "assistant",
			content: [{ type: "text", text: "earlier answer" }],
			api: model.api,
			provider: "anthropic",
			model: model.id,
			stopReason: "stop",
			usage: zeroUsage,
			timestamp: now - 99,
		},
		{ role: "user", content: "run one hundred checks", timestamp: now },
	];
	for (let i = 0; i < 100; i++) {
		messages.push(
			{
				role: "assistant",
				content: [{ type: "toolCall", id: `call-${i}`, name: "bash", arguments: { command: `check ${i}` } }],
				api: model.api,
				provider: "anthropic",
				model: model.id,
				stopReason: "toolUse",
				usage: zeroUsage,
				timestamp: now + i * 2 + 1,
			},
			{
				role: "toolResult",
				toolCallId: `call-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `result ${i} ` + "x".repeat(4_150) + ` RESULT_${i}_END` }],
				isError: false,
				timestamp: now + i * 2 + 2,
			},
		);
	}
	for (const message of messages) sessionManager.appendMessage(message as never);

	const summaryRequestBytes: number[] = [];
	const rejectedRequestBytes: number[] = [];
	let inFlight = 0;
	let maxInFlight = 0;
	const sideStreamFn = (requestModel: Model, context: Context) => {
		inFlight++;
		maxInFlight = Math.max(maxInFlight, inFlight);
		queueMicrotask(() => {
			inFlight--;
		});
		const bytes = messageTextBytes(context.messages);
		try {
			replayPrompt(defuseToolMarkup(requestModel, context).messages);
		} catch (error) {
			rejectedRequestBytes.push(bytes);
			return summaryErrorStream(requestModel, error);
		}
		summaryRequestBytes.push(bytes);
		return summaryTextStream(requestModel, "Summary of earlier context.");
	};
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 20_000,
		}),
		modelRegistry,
		sideStreamFn,
	});
	session = active;
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();
	const compactionEnds: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") {
			compactionEnds.push(event);
			if (event.willRetry || event.errorMessage) compactionDone.resolve();
		}
	});
	emitAntigravityOverflow(active, model, now + 301);
	await compactionDone.promise;
	await active.waitForIdle();
	expect(compactionEnds.at(-1)?.errorMessage).toBeUndefined();
	expect(rejectedRequestBytes).toEqual([]);
	expect(maxInFlight).toBe(1);
	expect(summaryRequestBytes.length).toBeGreaterThanOrEqual(3);
	for (const bytes of summaryRequestBytes) expect(bytes).toBeLessThanOrEqual(150_000);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expectOutgoingReplayFits(active, model);
});

it("condenses an oversized snapcompact archive before soft compaction adds new history", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const archivedText = "a".repeat(216_160) + " ARCHIVE_END";
	sessionManager.appendMessage({ role: "user", content: "old request", timestamp: now - 500 } as never);
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "old answer" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: zeroUsage,
		timestamp: now - 499,
	} as never);
	const firstKeptEntryId = sessionManager.appendMessage({
		role: "user",
		content: "NEW_HISTORY before the archive boundary",
		timestamp: now - 400,
	} as never);
	const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
	sessionManager.appendCompaction("archived", "archived", firstKeptEntryId, 100_000, {
		method: "snapcompact",
		preserveData: {
			[snapcompact.PRESERVE_KEY]: {
				frames: Array.from({ length: 6 }, () => frame),
				totalChars: archivedText.length,
				truncatedChars: 0,
				text: archivedText,
			},
		},
	});
	for (const message of buildOverflowHistory(model.id, now, "latest request").slice(-3)) {
		sessionManager.appendMessage(message as never);
	}
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const prompts: string[] = [];
	const rejectedRequestBytes: number[] = [];
	const sideStreamFn = (requestModel: Model, context: Context) => {
		const content = context.messages[0]?.content;
		const promptText = typeof content === "string" ? content : content?.[0]?.type === "text" ? content[0].text : "";
		prompts.push(promptText);
		try {
			replayPrompt(defuseToolMarkup(requestModel, context).messages);
		} catch (error) {
			rejectedRequestBytes.push(messageTextBytes(context.messages));
			return summaryErrorStream(requestModel, error);
		}
		return summaryTextStream(requestModel, "Condensed archive and history.");
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 2_000,
		}),
		modelRegistry,
		sideStreamFn,
	});
	session = active;
	active.agent.replaceMessages(active.buildDisplaySessionContext().messages);
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end" && (event.willRetry || event.errorMessage)) compactionDone.resolve();
	});
	emitAntigravityOverflow(active, model, now + 101);
	await compactionDone.promise;
	await active.waitForIdle();
	expect(rejectedRequestBytes).toEqual([]);
	expect(prompts.length).toBeGreaterThanOrEqual(3);
	expect(prompts.some(promptText => promptText.includes("ARCHIVE_END"))).toBe(true);
	expect(prompts.some(promptText => promptText.includes("NEW_HISTORY"))).toBe(true);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expectOutgoingReplayFits(active, model);
});

it("summarizes restored archive history when the first turn after snapcompact has no completed history", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	// 138,967 characters: small enough for one archive-only request, large enough that keeping it
	// beside the first turn's protected 48 KB and 52 KB results leaves no room for a retry.
	const archivedText = "a".repeat(138_950) + " ARCHIVE_HISTORY_END";
	sessionManager.appendMessage({ role: "user", content: "old request", timestamp: now - 500 } as never);
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "old answer" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: zeroUsage,
		timestamp: now - 499,
	} as never);
	const firstKeptEntryId = sessionManager.appendMessage({
		role: "user",
		content: "start the first long turn after the archive",
		timestamp: now - 100,
	} as never);
	const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
	sessionManager.appendCompaction("archived", "archived", firstKeptEntryId, 100_000, {
		method: "snapcompact",
		preserveData: {
			[snapcompact.PRESERVE_KEY]: {
				frames: Array.from({ length: 6 }, () => frame),
				totalChars: archivedText.length,
				truncatedChars: 0,
				text: archivedText,
			},
		},
	});
	sessionManager.appendMessage({
		role: "assistant",
		content: [0, 1].map(i => ({
			type: "toolCall" as const,
			id: `large-call-${i}`,
			name: "bash",
			arguments: { command: `check ${i}` },
		})),
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "toolUse",
		usage: zeroUsage,
		timestamp: now - 90,
	} as never);
	for (const [i, bytes] of [48_000, 52_000].entries()) {
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: `large-call-${i}`,
			toolName: "bash",
			content: [{ type: "text", text: "x".repeat(bytes) }],
			isError: false,
			timestamp: now - 89 + i,
		} as never);
	}

	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const prompts: string[] = [];
	const rejectedRequestBytes: number[] = [];
	const sideStreamFn = (requestModel: Model, context: Context) => {
		const content = context.messages[0]?.content;
		const promptText = typeof content === "string" ? content : content?.[0]?.type === "text" ? content[0].text : "";
		prompts.push(promptText);
		try {
			replayPrompt(defuseToolMarkup(requestModel, context).messages);
		} catch (error) {
			rejectedRequestBytes.push(messageTextBytes(context.messages));
			return summaryErrorStream(requestModel, error);
		}
		return summaryTextStream(requestModel, "Condensed archive and turn context.");
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 2_000,
		}),
		modelRegistry,
		sideStreamFn,
	});
	session = active;
	active.agent.replaceMessages(active.buildDisplaySessionContext().messages);
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();
	const compactionDone = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end" && (event.willRetry || event.errorMessage)) compactionDone.resolve();
	});
	emitAntigravityOverflow(active, model, now + 101);
	await compactionDone.promise;
	await active.waitForIdle();

	expect(rejectedRequestBytes).toEqual([]);
	expect(prompts.some(promptText => promptText.includes("ARCHIVE_HISTORY_END"))).toBe(true);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expectOutgoingReplayFits(active, model);
});

it("carries the full 170,000-byte Antigravity user request into later summary requests", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const ending = "Do not change files.";
	const prefix = "request-170000:";
	const longRequest = prefix + "z".repeat(170_000 - prefix.length - ending.length) + ending;
	const prompts: string[] = [];
	await generateSummary(
		[
			{ role: "user", content: longRequest, timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "read-request", name: "read", arguments: { path: "notes.txt" } }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: "toolUse",
				usage: zeroUsage,
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "read-request",
				toolName: "read",
				content: [{ type: "text", text: "notes" }],
				isError: false,
				timestamp: 3,
			},
		],
		model,
		16_384,
		"test-token",
		undefined,
		undefined,
		undefined,
		{
			completeImpl: async (requestModel, context) => {
				// The provider's real guard rejects any summary request over the replay byte limit.
				replayPrompt(defuseToolMarkup(requestModel, context).messages);
				const content = context.messages[0]?.content;
				prompts.push(typeof content === "string" ? content : content?.[0]?.type === "text" ? content[0].text : "");
				return {
					role: "assistant",
					content: [{ type: "text", text: "summary" }],
					api: requestModel.api,
					provider: requestModel.provider,
					model: requestModel.id,
					stopReason: "stop",
					usage: zeroUsage,
					timestamp: Date.now(),
				};
			},
		},
	);

	const conversation = prompts
		.map(promptText => {
			const start = promptText.indexOf("<conversation>\n") + "<conversation>\n".length;
			const end = promptText.indexOf("\n</conversation>", start);
			return promptText.slice(start, end);
		})
		.join("");
	expect(prompts.length).toBeGreaterThan(1);
	expect(conversation).toContain(longRequest);
});

it("keeps escaped Antigravity summary requests under the replay byte limit", async () => {
	const bundled = getBundledModel("google", "gemini-3-pro-preview");
	if (!bundled) throw new Error("Expected built-in google model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	// Fenced reasoning openers the sender escapes on the wire: the host counts the escaped request,
	// so a summary window that fits as raw text can still be over the limit once it is sent.
	const opener = "```thinking\n";
	let request = "";
	while (Buffer.byteLength(request, "utf8") < 320_000) request += `${opener}${"x".repeat(200)}`;
	const oversizeRequests: number[] = [];
	let requests = 0;
	const summary = await generateSummary(
		[{ role: "user", content: request, timestamp: 1 }],
		model,
		16_384,
		"test-token",
		undefined,
		undefined,
		undefined,
		{
			completeImpl: async (requestModel, context) => {
				requests++;
				// The provider's own guard, on the request as the sender escapes it.
				try {
					replayPrompt(defuseToolMarkup(requestModel, context).messages);
				} catch {
					oversizeRequests.push(requests);
				}
				return {
					role: "assistant",
					content: [{ type: "text", text: "summary" }],
					api: requestModel.api,
					provider: requestModel.provider,
					model: requestModel.id,
					stopReason: "stop",
					usage: zeroUsage,
					timestamp: Date.now(),
				};
			},
		},
	);
	expect(oversizeRequests).toEqual([]);
	expect(requests).toBeGreaterThan(1);
	expect(summary).toBe("summary");
});

it("rescues the latest output when a partial shake leaves the Antigravity replay over the byte limit", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const messages: AgentMessage[] = [
		{ role: "user", content: "run the old check", timestamp: now - 50 },
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "old-0", name: "bash", arguments: { command: "old" } }],
			api: model.api,
			provider: "anthropic",
			model: model.id,
			stopReason: "toolUse",
			usage: zeroUsage,
			timestamp: now - 49,
		},
		{
			role: "toolResult",
			toolCallId: "old-0",
			toolName: "bash",
			content: [{ type: "text", text: `old:${"x".repeat(42_000)}` }],
			isError: false,
			timestamp: now - 48,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: "old done" }],
			api: model.api,
			provider: "anthropic",
			model: model.id,
			stopReason: "stop",
			usage: zeroUsage,
			timestamp: now - 47,
		},
		{ role: "user", content: "run four recent checks", timestamp: now },
		{
			role: "assistant",
			content: [0, 1, 2, 3].map(i => ({
				type: "toolCall" as const,
				id: `call-${i}`,
				name: "bash",
				arguments: { command: `check ${i}` },
			})),
			api: model.api,
			provider: "anthropic",
			model: model.id,
			stopReason: "toolUse",
			usage: zeroUsage,
			timestamp: now + 1,
		},
		...[0, 1, 2, 3].map((i): AgentMessage => ({
			role: "toolResult",
			toolCallId: `call-${i}`,
			toolName: "bash",
			content: [{ type: "text", text: "x".repeat(40_000) }],
			isError: false,
			timestamp: now + 2 + i,
		})),
	];
	for (const message of messages) sessionManager.appendMessage(message as never);
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["shake", "soft"],
			"compaction.keepRecentTokens": 20_000,
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	session = active;
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();
	// Ordinary shake protects the recent results and frees only the older one; the dead-end rescue
	// reaches inside that window.
	vi.spyOn(active, "shake").mockImplementation(async (_mode, options) => {
		const rescue = options?.config === RESCUE_SHAKE_CONFIG;
		const next = active.agent.state.messages.map(message => {
			if (message.role !== "toolResult") return message;
			const first = message.content[0];
			const text = first?.type === "text" ? first.text : "";
			if (!rescue && !text.startsWith("old:")) return message;
			return { ...message, content: [{ type: "text" as const, text: "[elided]" }] };
		});
		active.agent.replaceMessages(next);
		return { mode: "elide" as const, toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 5_228 };
	});
	const compactionStarts: string[] = [];
	const settled = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_start") compactionStarts.push(event.action);
		if (event.type === "auto_compaction_end") settled.resolve();
	});
	emitAntigravityOverflow(active, model, now + 101);
	await settled.promise;
	await active.waitForIdle();
	expect(compactionStarts).toEqual(["shake", "context-full"]);
	expect(continueSpy).toHaveBeenCalledTimes(1);
	expectOutgoingReplayFits(active, model);
});

it("refits a standing snapcompact archive before giving up on an Antigravity replay", async () => {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in anthropic model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const messages: AgentMessage[] = [];
	for (let k = 0; k < 4; k++) {
		messages.push(
			{ role: "user", content: `prompt ${k} ${"p".repeat(30_000)}`, timestamp: now - 1000 + k * 2 },
			{
				role: "assistant",
				content: [{ type: "text", text: `noted ${k}` }],
				api: model.api,
				provider: "anthropic",
				model: model.id,
				stopReason: "stop",
				usage: zeroUsage,
				timestamp: now - 1000 + k * 2 + 1,
			},
		);
	}
	// A kept tail whose heavy results neither shake nor the dead-end rescue may elide.
	for (let i = 0; i < 3; i++) {
		const base = now + i * 10;
		messages.push(
			{ role: "user", content: `run check ${i}`, timestamp: base },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: `call-${i}`, name: "skill", arguments: { command: `check ${i}` } }],
				api: model.api,
				provider: "anthropic",
				model: model.id,
				stopReason: "toolUse",
				usage: zeroUsage,
				timestamp: base + 1,
			},
			{
				role: "toolResult",
				toolCallId: `call-${i}`,
				toolName: "skill",
				content: [{ type: "text", text: "x".repeat(12_000) }],
				isError: false,
				timestamp: base + 2,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: `done ${i}` }],
				api: model.api,
				provider: "anthropic",
				model: model.id,
				stopReason: "stop",
				usage: zeroUsage,
				timestamp: base + 3,
			},
		);
	}
	messages.push({ role: "user", content: "summarize the last result", timestamp: now + 100 });
	for (const message of messages) sessionManager.appendMessage(message as never);
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["snapcompact", "soft"],
			"compaction.keepRecentTokens": 60_000,
		}),
		modelRegistry,
	});
	session = active;
	vi.spyOn(snapcompact, "compact").mockImplementation(async preparation => ({
		summary: "snapcompact archive",
		shortSummary: "archive",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: 100_000,
		details: { readFiles: [], modifiedFiles: [] },
		preserveData: {
			[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 100, truncatedChars: 0, text: "snapcompact archive" },
		},
	}));
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();
	const savedAllowance = () => sessionManager.getLatestCompaction()?.preserveData?.[RETAINED_PROMPT_BUDGET_KEY];
	let settled = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") settled.resolve();
	});
	emitAntigravityOverflow(active, model, now + 101);
	await settled.promise;
	await active.waitForIdle();
	// The archive kept the older prompts on an allowance fitted to this first retry.
	const fittedAllowance = savedAllowance();
	expect(typeof fittedAllowance).toBe("number");
	expectOutgoingReplayFits(active, model);

	// The answered turn: a short reply, then a new question big enough that the fresh replay crosses
	// the limit.
	const kept = active.agent.state.messages;
	const answer: AgentMessage = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: model.api,
		provider: "anthropic",
		model: model.id,
		stopReason: "stop",
		usage: zeroUsage,
		timestamp: now + 200,
	};
	let question: AgentMessage | undefined;
	for (let size = 1_000; size <= 200_000; size += 1_000) {
		question = { role: "user", content: `What is left? ${"q".repeat(size)}`, timestamp: now + 201 };
		active.agent.replaceMessages([...kept, answer, question]);
		if (outgoingReplayRejected(active, model)) break;
	}
	expect(outgoingReplayRejected(active, model)).toBe(true);
	sessionManager.appendMessage(answer as never);
	sessionManager.appendMessage(question as never);
	settled = Promise.withResolvers<void>();
	emitAntigravityOverflow(active, model, now + 301);
	await settled.promise;
	await active.waitForIdle();
	expect(savedAllowance()).toBeLessThan(fittedAllowance as number);
	expect(continueSpy).toHaveBeenCalledTimes(2);
	expectOutgoingReplayFits(active, model);
});

it("pauses instead of retrying when only escaping puts the Antigravity replay over the byte limit", async () => {
	const bundled = getBundledModel("google", "gemini-3-pro-preview");
	if (!bundled) throw new Error("Expected built-in google model to exist");
	const model = { ...bundled, api: "antigravity-acp" as const, contextWindow: 1_000_000 };
	const sessionManager = SessionManager.inMemory();
	const now = Date.now();
	const messages: AgentMessage[] = [];
	for (let i = 0; i < 6; i++) {
		messages.push(
			{ role: "user", content: `question ${i} ${"u".repeat(6_000)}`, timestamp: now - 1000 + i * 2 },
			{
				role: "assistant",
				content: [{ type: "text", text: `answer ${i} ${"a".repeat(6_000)}` }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: "stop",
				usage: zeroUsage,
				timestamp: now - 1000 + i * 2 + 1,
			},
		);
	}
	messages.push({ role: "user", content: "latest question", timestamp: now });
	for (const message of messages) sessionManager.appendMessage(message as never);
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } });
	// A rebuilt conversation whose raw text fits the host's limit while what the sender escapes from it
	// does not: every fenced reasoning opener the summary carries costs bytes on the wire.
	const opener = "```thinking\n";
	const summary = `${opener.repeat(10_000)}${"s".repeat(5_000)}`;
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			const { firstKeptEntryId, tokensBefore } = event.preparation;
			return { compaction: { summary, firstKeptEntryId, tokensBefore, details: {} } };
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const active = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 1_000,
		}),
		modelRegistry,
		extensionRunner: extensionRunner as never,
	});
	session = active;
	vi.spyOn(active.agent, "prompt").mockResolvedValue(undefined as never);
	const continueSpy = vi.spyOn(active.agent, "continue").mockResolvedValue();
	const settled = Promise.withResolvers<void>();
	active.subscribe((event: AgentSessionEvent) => {
		if (event.type === "auto_compaction_end") settled.resolve();
	});
	emitAntigravityOverflow(active, model, now + 101);
	await settled.promise;
	await active.waitForIdle();
	// The host takes the raw text and refuses what the sender escapes from it.
	expect(outgoingReplayAcceptedRaw(active, model)).toBe(true);
	expect(outgoingReplayRejected(active, model)).toBe(true);
	expect(sessionManager.getLatestCompaction()?.warning).toContain("Compaction freed too little context");
	expect(continueSpy).not.toHaveBeenCalled();
});

/** Text bytes Antigravity CLI counts for a lone summary prompt (one user text block plus its 2-byte margin). */
function messageTextBytes(messages: readonly Message[]): number {
	let bytes = 0;
	for (const message of messages) {
		if (typeof message.content === "string") {
			bytes += Buffer.byteLength(message.content, "utf8") + 2;
			continue;
		}
		for (const part of message.content) {
			if (part.type === "text") bytes += Buffer.byteLength(part.text, "utf8") + 2;
		}
	}
	return bytes;
}

function emitAntigravityOverflow(active: AgentSession, model: Model, timestamp: number): void {
	const failure = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "error",
		errorMessage:
			"Antigravity CLI conversation replay is 252000 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
		errorId: AIError.create(AIError.Flag.ContextOverflow),
		usage: zeroUsage,
		timestamp,
	} as AssistantMessage;
	active.agent.emitExternalEvent({ type: "message_end", message: failure });
	active.agent.emitExternalEvent({ type: "agent_end", messages: [failure] });
}

function summaryTextStream(model: Model, text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: zeroUsage,
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
}

function summaryErrorStream(model: Model, error: unknown): AssistantMessageEventStream {
	const err = error as Error & { errorId?: number };
	const failure: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "error",
		errorMessage: err.message,
		errorId: err.errorId ?? AIError.create(AIError.Flag.ContextOverflow),
		usage: zeroUsage,
		timestamp: Date.now(),
	};
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "error", reason: "error", error: failure });
	});
	return stream;
}
