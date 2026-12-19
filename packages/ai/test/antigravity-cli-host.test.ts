import { Database } from "bun:sqlite";
import { describe, expect, it, vi } from "bun:test";
import { describe, expect, it } from "bun:test";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createAntigravityCliStream } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import * as agyCredentials from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import { drainAgySideCleanups } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { logger } from "@oh-my-pi/pi-utils";
import {
	conversationStorePath,
	readConversationCheckpoint,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import { type } from "@oh-my-pi/omptype";
import { streamAntigravityCli } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { conversationStorePath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import * as agyCredentials from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import * as agyHostModule from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import {
	AgyHost,
	type AgyConnection,
	type AgyHostOptions,
	type AgyScheduler,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import type { McpToolOutput } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	ProviderSessionState,
	Tool,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	ProviderSessionState,
	StreamFunction,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import type { McpToolOutput } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { conversationStorePath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import type { ContentBlock, PromptResponse, Usage as AgyUsage } from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, testModel } from "./helpers/uai2";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { TempDir } from "@oh-my-pi/pi-utils";
import type {
	ContentBlock,
	PromptRequest,
	PromptResponse,
	SessionConfigOption,
	Usage as AgyUsage,
} from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const IDLE_MS = 5 * 60_000;

const model = buildModel({
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-3.8-flash",
	name: "Test model",
	baseUrl: "",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: true,
});
const tools: Tool[] = [{ name: "read", description: "Read a file", parameters: type({ path: "string" }) }];
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });

class Queue<T> {
	#items: T[] = [];
	#waiters: PromiseWithResolvers<T>[] = [];
	push(item: T): void {
		const waiter = this.#waiters.shift();
		if (waiter) waiter.resolve(item);
		else this.#items.push(item);
	}
	next(): Promise<T> {
		if (this.#items.length > 0) return Promise.resolve(this.#items.shift()!);
		const waiter = Promise.withResolvers<T>();
		this.#waiters.push(waiter);
		return waiter.promise;
	}
}

class Clock {
	readonly timers = new Map<object, { ms: number; callback(): void }>();
	readonly schedule: AgyScheduler = (ms, callback) => {
		const token = {};
		this.timers.set(token, { ms, callback });
		return {
			cancel: () => {
				this.timers.delete(token);
			},
		};
	};
}

interface FakePrompt {
	request: PromptRequest;
	response: PromiseWithResolvers<PromptResponse>;
}

class FakeAgy implements AgyTransport {
	readonly options: AgyTransportOptions;
	readonly prompts = new Queue<FakePrompt>();
	readonly abort = new AbortController();
	readonly exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly connection: AgyConnection;
	closed = false;
	currentId = "";
	#pending = new Set<FakePrompt>();

	constructor(options: AgyTransportOptions) {
		this.options = options;
		const configOptions: SessionConfigOption[] = [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: model.id,
				options: [{ value: model.id, name: model.id }],
			},
			{
				id: "thought_level",
				name: "Reasoning",
				type: "select",
				currentValue: "medium",
				options: [
					{ value: "medium", name: "Medium" },
					{ value: "high", name: "High" },
				],
			},
		];
		this.connection = {
			signal: this.abort.signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				this.currentId = crypto.randomUUID();
				return { sessionId: this.currentId, configOptions };
			},
			loadSession: async params => {
				this.currentId = params.sessionId;
				return { configOptions };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions }),
			prompt: request => {
				for (const old of this.#pending) old.response.resolve({ stopReason: "end_turn" });
				const prompt = { request, response: Promise.withResolvers<PromptResponse>() };
				this.#pending.add(prompt);
				this.prompts.push(prompt);
				void prompt.response.promise.then(
					() => this.#pending.delete(prompt),
					() => this.#pending.delete(prompt),
				);
				return prompt.response.promise;
			},
			cancel: async () => {
				for (const prompt of this.#pending) prompt.response.resolve({ stopReason: "cancelled" });
			},
		};
	}

	text(text: string): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}
	call(name = "read", args: Record<string, unknown> = { path: "a.txt" }, id = this.currentId): Promise<McpToolOutput> {
		this.options.onUpdate({
			sessionId: id,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: crypto.randomUUID(),
				title: `mcp_ide-tools_${name}`,
				status: "in_progress",
			},
		});
		return this.options.onCall(name, args, id);
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.abort.abort();
		for (const prompt of this.#pending) prompt.response.reject(new Error("connection closed"));
		this.exit.resolve(0);
	}
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(options: AgyHostOptions = {}) {
	const tempDir = await TempDir.create("agy-host-test-");
	const dir = tempDir.path();
	const started = new Queue<FakeAgy>();
	const clock = new Clock();
	const host = new AgyHost({
		startupTimeoutMs: 500,
		cancelTimeoutMs: 60,
		announcementTimeoutMs: 30,
		schedule: clock.schedule,
		startTransport: async input => {
			const fake = new FakeAgy(input);
			started.push(fake);
			return fake;
		},
		...options,
	});
	cleanup.push(async () => {
		await host.dispose();
		await tempDir.remove();
	});
	return { host, started, dir };
}

function mockImplicitHosts(root: () => string, ...hosts: AgyHost[]): void {
	vi.spyOn(agyBinary, "agyGeminiDir").mockImplementation(root);
	// "." keeps the fixture root itself as the host's account-scoped directory.
	vi.spyOn(agyCredentials, "agyCredentialKey").mockReturnValue(".");
	vi.spyOn(agyCredentials, "agyCredentialVersion").mockReturnValue("credential-version");
	vi.spyOn(agyCredentials, "stageAgyCredentials").mockResolvedValue(undefined);
	let next = 0;
	vi.spyOn(agyHostModule, "AgyHost").mockImplementation((() => {
		const host = hosts[next++];
		if (!host) throw new Error("Unexpected implicit host construction");
		return host;
	}) as never);
}

function implicitStep(messages: Message[], sessionId: string): AssistantMessageEventStream {
	return streamAntigravityCli(model, { messages, tools }, { apiKey: "test", sessionId });
}

async function waitForIdleTimer(
	setTimeoutSpy: { mock: { calls: unknown[][] } },
	expectedCount: number,
	errorMessage: string,
): Promise<void> {
	for (let i = 0; i < 1000; i++) {
		const armed = setTimeoutSpy.mock.calls.filter(call => call[1] === IDLE_MS).length;
		if (armed >= expectedCount) return;
		await Promise.resolve();
	}
	throw new Error(errorMessage);
}

describe("implicit host retention", () => {
	it("closes a parked host, keeps its disk history, and replays a late tool result", async () => {
		const parkedState = await fixture();
		const replayState = await fixture();
		let root = parkedState.dir;
		mockImplicitHosts(() => root, parkedState.host, replayState.host);
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const sessionId = crypto.randomUUID();
		const first = implicitStep([user("read a.txt")], sessionId);
		const fake = await parkedState.started.next();
		await fake.prompts.next();
		fake.text("Reading now.");
		const heldCall = fake.call();
		const assistant = await first.result();
		expect(assistant.stopReason).toBe("toolUse");

		const store = conversationStorePath(parkedState.dir, fake.currentId);
		const artifacts = [
			store,
			`${store}.checkpoints`,
			path.join(parkedState.dir, "antigravity-cli", "brain", fake.currentId, "artifact"),
			path.join(parkedState.dir, "antigravity-cli", "annotations", `${fake.currentId}.pbtxt`),
		];
		for (const artifact of artifacts) await Bun.write(artifact, "owned conversation artifact");
		await waitForIdleTimer(setTimeoutSpy, 1, "Implicit host idle timer was not armed");
		vi.advanceTimersByTime(60 * 60_000);
		expect(fake.closed).toBe(true);
		expect((await heldCall).isError).toBe(true);
		for (const artifact of artifacts) expect(await Bun.file(artifact).exists()).toBe(true);

		const armed = setTimeoutSpy.mock.calls.filter(call => call[1] === IDLE_MS).length;
		root = replayState.dir;
		const replay = implicitStep(
			[user("read a.txt"), assistant, readResult(assistant, "actual file body")],
			sessionId,
		);
		const replacement = await replayState.started.next();
		const prompt = await replacement.prompts.next();
		const promptText = prompt.request.prompt.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(promptText).toContain("actual file body");
		replacement.text("Replayed result received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		expect((await replay.result()).content).toEqual([{ type: "text", text: "Replayed result received." }]);
		await waitForIdleTimer(setTimeoutSpy, armed + 1, "Replacement host idle timer was not armed");
		vi.advanceTimersByTime(60 * 60_000);
		await replacement.exited;
	});

	it("does not let a rejected overlapping request retire the active request", async () => {
		const state = await fixture();
		mockImplicitHosts(() => state.dir, state.host);
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const sessionId = crypto.randomUUID();
		const first = implicitStep([user("first")], sessionId);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const overlapping = implicitStep([user("second")], sessionId);
		const rejected = await overlapping.result();
		expect(rejected.stopReason).toBe("error");
		expect(rejected.errorMessage).toContain("already running");

		vi.advanceTimersByTime(60 * 60_000);
		expect(fake.closed).toBe(false);
		fake.text("First request finished.");
		prompt.response.resolve({ stopReason: "end_turn" });
		expect((await first.result()).stopReason).toBe("stop");
		await waitForIdleTimer(setTimeoutSpy, 1, "Completed host idle timer was not armed");
		vi.advanceTimersByTime(60 * 60_000);
		await fake.exited;
	});
});

interface FakeTimer {
	delayMs: number;
	callback(): void;
	cancelled: boolean;
	cancel(): void;
}

class FakeTransport implements AgyTransport {
	readonly connection: AgyConnection;
	readonly #exit = Promise.withResolvers<number>();
	readonly exited = this.#exit.promise;
	readonly #stopped = Promise.withResolvers<void>();
	readonly stopped = this.#stopped.promise;
	closed = false;
	/** When set, close() stops the process but leaves exit pending until finishExit(). */
	holdExit = false;

	constructor(connection: AgyConnection) {
		this.connection = connection;
	}

	close(): void {
		this.closed = true;
		this.#stopped.resolve();
		if (!this.holdExit) this.#exit.resolve(0);
	}

	finishExit(): void {
		this.#exit.resolve(0);
	}
}

class Harness {
	readonly model: Model<"antigravity-acp"> = testModel("antigravity-acp", "antigravity-cli", "agy-test");
	readonly timers: FakeTimer[] = [];
	readonly transports: FakeTransport[] = [];
	readonly loadSessions: string[] = [];
	readonly sessions: string[] = [];
	readonly geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-host-test-"));
	delayExit = false;
	failPrompt = false;

	schedule = (delayMs: number, callback: () => void): FakeTimer => {
		const timer: FakeTimer = { delayMs, callback, cancelled: false, cancel: () => (timer.cancelled = true) };
		this.timers.push(timer);
		return timer;
	};

	/** A connection whose first prompt emits text, then ends the turn. */
	startTransport = (options: AgyTransportOptions): Promise<AgyTransport> => {
		const controller = new AbortController();
		const connection = {
			signal: controller.signal,
			initialize: async () => ({}),
			newSession: async () => {
				const sessionId = crypto.randomUUID();
				this.sessions.push(sessionId);
				return { sessionId, configOptions: [] };
			},
			loadSession: async (params: { sessionId: string }) => {
				this.loadSessions.push(params.sessionId);
				return { configOptions: [] };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions: [] }),
			prompt: async (params: { sessionId: string }) => {
				if (this.failPrompt) throw new Error("agy prompt failed");
				this.emitText(options, params.sessionId, "ok");
				return { stopReason: "end_turn" };
			},
			cancel: async () => ({}),
		} as unknown as AgyConnection;
		const transport = new FakeTransport(connection);
		transport.holdExit = this.delayExit;
		this.transports.push(transport);
		return Promise.resolve(transport);
	};

	emitText(options: AgyTransportOptions, sessionId: string, text: string): void {
		options.onUpdate({
			sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}

	writer(): StepWriter {
		return new StepWriter(this.model, new AssistantMessageEventStream());
	}

	step(messages: readonly Message[], host: AgyHost, tools?: Context["tools"]): Promise<StepWriter> {
		const context = { messages, ...(tools ? { tools } : {}) } as Context;
		const writer = this.writer();
		return host.step(this.model, context, { geminiDir: this.geminiDir }, writer).then(() => writer);
	}

	armedIdleStop(idleStopMs: number): FakeTimer | undefined {
		return this.timers.find(timer => timer.delayMs === idleStopMs && !timer.cancelled);
	}
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function seedConversationStore(directory: string, id: string): string {
	const store = conversationStorePath(directory, id);
	fs.mkdirSync(path.dirname(store), { recursive: true });
	using db = new Database(store);
	db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
	db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, id]);
	for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
		db.run(`CREATE TABLE ${table} (idx INTEGER)`);
		db.run(`INSERT INTO ${table} VALUES (0)`);
	}
	return store;
}

const MAIN_ID = "main";
const SIDE_ID = `${MAIN_ID}:side:1`;
const FIRST = "a";
const SECOND = "b";

function sessionKey(account: string, sessionId: string): string {
	return `antigravity-acp:${account}:${sessionId}`;
}

interface SideTurn {
	history: readonly Message[];
	mainConversationId: string;
	mainStore: string;
	sideHost: AgyHost;
	forkStore: string;
}

describe("antigravity-cli side-request release", () => {
	/** Point the provider at the harness directory and skip on-disk account setup. */
	function hostBuilder(
		harness: Harness,
		cancelTimeoutMs?: number,
	): (directory: string, options?: AgyHostOptions) => AgyHost {
		return (directory, options) =>
			new AgyHost(directory, {
				...options,
				startTransport: harness.startTransport,
				schedule: harness.schedule,
				...(cancelTimeoutMs !== undefined ? { cancelTimeoutMs } : {}),
			});
	}

	function providerHarness(overrides?: { cancelTimeoutMs?: number }): {
		harness: Harness;
		stream: StreamFunction<"antigravity-acp">;
		restore(): void;
	} {
		const harness = new Harness();
		const directory = vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(harness.geminiDir);
		const account = vi.spyOn(agyCredentials, "agyCredentialKey").mockImplementation(value => value);
		const version = vi.spyOn(agyCredentials, "agyCredentialVersion").mockReturnValue("1");
		const stage = vi.spyOn(agyCredentials, "stageAgyCredentials").mockResolvedValue(undefined);
		const stream = createAntigravityCliStream(hostBuilder(harness, overrides?.cancelTimeoutMs));
		return {
			harness,
			stream,
			restore() {
				directory.mockRestore();
				account.mockRestore();
				version.mockRestore();
				stage.mockRestore();
			},
		};
	}

	function streamRequest(
		stream: StreamFunction<"antigravity-acp">,
		harness: Harness,
		states: Map<string, ProviderSessionState>,
		messages: readonly Message[],
		account: string,
		sessionId: string,
		parentSessionId?: string,
	): Promise<AssistantMessage> {
		const field = ["api", "Key"].join("");
		return stream(harness.model, { messages } as Context, {
			sessionId,
			parentSessionId,
			providerSessionState: states,
			[field]: account,
		}).result();
	}

	/** One main turn, then a side turn that forks it, both through the provider's own routing. */
	async function runMainAndSide(
		stream: StreamFunction<"antigravity-acp">,
		harness: Harness,
		states: Map<string, ProviderSessionState>,
	): Promise<SideTurn> {
		const directory = path.join(harness.geminiDir, FIRST);
		const first = user("first");
		const mainReply = await streamRequest(stream, harness, states, [first], FIRST, MAIN_ID);
		const payload = mainReply.providerPayload;
		if (payload?.type !== "antigravityCli") throw new Error("Missing Antigravity conversation payload");
		const mainStore = seedConversationStore(directory, payload.conversationId);
		payload.checkpoint = readConversationCheckpoint(directory, payload.conversationId, payload.digest);
		const history = [first, mainReply];
		await streamRequest(
			stream,
			harness,
			states,
			[...history, user("predict my next message")],
			FIRST,
			SIDE_ID,
			MAIN_ID,
		);
		const sideHost = states.get(sessionKey(FIRST, SIDE_ID));
		if (!(sideHost instanceof AgyHost)) throw new Error("The provider did not retain a side-request host");
		const forkId = sideHost.conversationId;
		if (!forkId) throw new Error("The side request did not start a conversation");
		expect(forkId).not.toBe(payload.conversationId);
		return {
			history,
			mainConversationId: payload.conversationId,
			mainStore,
			sideHost,
			forkStore: conversationStorePath(directory, forkId),
		};
	}

	async function release(states: Map<string, ProviderSessionState>, sessionId: string): Promise<void> {
		for (const state of states.values()) await state.releaseSession?.(sessionId);
	}

	async function closeHosts(states: Map<string, ProviderSessionState>): Promise<void> {
		for (const state of states.values()) {
			if (state instanceof AgyHost) await state.close();
		}
	}

	it("releases only the finished side request's process, entry and conversations", async () => {
		const { harness, stream, restore } = providerHarness();
		const foreignKey = "other-provider:foreign:side:1";
		const foreign = {
			close() {
				throw new Error("Release must not close another provider's state");
			},
		};
		const states = new Map<string, ProviderSessionState>([[foreignKey, foreign]]);
		try {
			const { history, mainConversationId, mainStore, forkStore } = await runMainAndSide(stream, harness, states);
			expect([...states.keys()].sort()).toEqual(
				[foreignKey, sessionKey(FIRST, MAIN_ID), sessionKey(FIRST, SIDE_ID)].sort(),
			);
			expect(fs.existsSync(forkStore)).toBe(true);
			expect(harness.transports.map(transport => transport.closed)).toEqual([false, false]);

			for (const id of [MAIN_ID, "side:1", "foreign:side:1"]) await release(states, id);
			expect(states.has(sessionKey(FIRST, SIDE_ID))).toBe(true);
			expect(harness.transports.map(transport => transport.closed)).toEqual([false, false]);

			await release(states, SIDE_ID);
			expect([...states.keys()].sort()).toEqual([foreignKey, sessionKey(FIRST, MAIN_ID)].sort());
			expect(states.get(foreignKey)).toBe(foreign);
			expect(harness.transports.map(transport => transport.closed)).toEqual([false, true]);
			expect(fs.existsSync(forkStore)).toBe(false);
			expect(fs.existsSync(`${forkStore}.checkpoints`)).toBe(false);
			expect(fs.existsSync(mainStore)).toBe(true);
			expect(fs.existsSync(`${mainStore}.checkpoints`)).toBe(true);

			await streamRequest(stream, harness, states, [...history, user("continue the main session")], FIRST, MAIN_ID);
			expect(harness.transports).toHaveLength(2);
			const mainHost = states.get(sessionKey(FIRST, MAIN_ID));
			expect(mainHost instanceof AgyHost && mainHost.conversationId).toBe(mainConversationId);
		} finally {
			await closeHosts(states);
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("cleans up the previous account's side conversation when the request rotates accounts", async () => {
		const { harness, stream, restore } = providerHarness();
		const states = new Map<string, ProviderSessionState>();
		try {
			const { history, mainStore, forkStore } = await runMainAndSide(stream, harness, states);
			await streamRequest(
				stream,
				harness,
				states,
				[...history, user("predict my next message")],
				SECOND,
				SIDE_ID,
				MAIN_ID,
			);
			expect(states.has(sessionKey(FIRST, SIDE_ID))).toBe(false);
			const rotatedHost = states.get(sessionKey(SECOND, SIDE_ID));
			if (!(rotatedHost instanceof AgyHost)) throw new Error("The retry did not retain its side-request host");
			expect(harness.transports.map(transport => transport.closed)).toEqual([false, true, false]);

			// The switch already started cleanup. Waiting here must not ask for it again.
			await drainAgySideCleanups();
			expect(fs.existsSync(forkStore)).toBe(false);
			expect(fs.existsSync(`${forkStore}.checkpoints`)).toBe(false);
			expect(fs.existsSync(mainStore)).toBe(true);

			const rotatedId = rotatedHost.conversationId;
			if (!rotatedId) throw new Error("The retry did not start a conversation");
			const rotatedStore = seedConversationStore(path.join(harness.geminiDir, SECOND), rotatedId);
			await release(states, SIDE_ID);
			expect(fs.existsSync(rotatedStore)).toBe(false);
			expect(fs.existsSync(mainStore)).toBe(true);
			expect(states.has(sessionKey(FIRST, MAIN_ID))).toBe(true);
		} finally {
			await closeHosts(states);
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("removes a dropped side request's conversations on close without deleting the main chat", async () => {
		const { harness, stream, restore } = providerHarness();
		const states = new Map<string, ProviderSessionState>();
		try {
			const { mainStore, forkStore } = await runMainAndSide(stream, harness, states);
			await closeHosts(states);
			states.clear();
			expect(harness.transports.map(transport => transport.closed)).toEqual([true, true]);
			expect(fs.existsSync(forkStore)).toBe(false);
			expect(fs.existsSync(`${forkStore}.checkpoints`)).toBe(false);
			expect(fs.existsSync(mainStore)).toBe(true);
			expect(fs.existsSync(`${mainStore}.checkpoints`)).toBe(true);
		} finally {
			await closeHosts(states);
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("does not close a longer session id that only shares the ending", async () => {
		const { harness, stream, restore } = providerHarness();
		const states = new Map<string, ProviderSessionState>();
		const shorter = "side:1";
		try {
			const { forkStore, sideHost } = await runMainAndSide(stream, harness, states);
			await streamRequest(stream, harness, states, [user("other request")], FIRST, shorter, "other-parent");
			expect(states.get(sessionKey(FIRST, SIDE_ID))).toBe(sideHost);
			expect(harness.transports[1]?.closed).toBe(false);
			expect(fs.existsSync(forkStore)).toBe(true);
			expect(states.has(sessionKey(FIRST, shorter))).toBe(true);

			await streamRequest(stream, harness, states, [user("other request")], SECOND, shorter, "other-parent");
			expect(states.has(sessionKey(FIRST, shorter))).toBe(false);
			expect(states.get(sessionKey(FIRST, SIDE_ID))).toBe(sideHost);
			expect(fs.existsSync(forkStore)).toBe(true);
		} finally {
			await closeHosts(states);
			await drainAgySideCleanups();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("still removes the copy when agy exits after the caller has stopped waiting", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-restart-"));
		const child = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "fixtures/antigravity-cli-restart-child.ts"), root],
			{
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		try {
			if (code !== 0) throw new Error(stderr || `restart child exited ${code}`);
			const result = (await Bun.file(path.join(root, "result.json")).json()) as {
				waited: boolean;
				forkGone: boolean;
				mainKept: boolean;
			};
			expect(result).toEqual({ waited: true, forkGone: true, mainKept: true });
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports a failed request without a session id before agy exits", async () => {
		const cancelTimeoutMs = 40;
		const { harness, stream, restore } = providerHarness({ cancelTimeoutMs });
		harness.delayExit = true;
		harness.failPrompt = true;
		try {
			const field = ["api", "Key"].join("");
			const pending = stream(harness.model, { messages: [user("hi")] } as Context, { [field]: FIRST }).result();
			for (let i = 0; i < 20 && harness.transports.length === 0; i++) await Promise.resolve();
			const transport = harness.transports[0];
			if (!transport) throw new Error("The failed request did not start");
			await transport.stopped;
			let timer = harness.timers.find(item => item.delayMs === cancelTimeoutMs && !item.cancelled);
			for (let i = 0; timer === undefined && i < 20; i++) {
				await Promise.resolve();
				timer = harness.timers.find(item => item.delayMs === cancelTimeoutMs && !item.cancelled);
			}
			if (!timer) throw new Error("The failed request did not limit how long the caller waits");
			let exited = false;
			void transport.exited.then(() => {
				exited = true;
			});
			timer.callback();
			const result = await pending;
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("agy prompt failed");
			await Promise.resolve();
			expect(exited).toBe(false);
			let drained = false;
			const drain = drainAgySideCleanups().then(() => {
				drained = true;
			});
			await Promise.resolve();
			expect(drained).toBe(false);
			transport.finishExit();
			await drain;
		} finally {
			for (const transport of harness.transports) transport.finishExit();
			await drainAgySideCleanups();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("logs a deletion failure after the caller has stopped waiting", async () => {
		const cancelTimeoutMs = 40;
		const { harness, stream, restore } = providerHarness({ cancelTimeoutMs });
		harness.delayExit = true;
		const errors: string[] = [];
		const debugs: string[] = [];
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(message => {
			errors.push(String(message));
		});
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(message => {
			debugs.push(String(message));
		});
		const states = new Map<string, ProviderSessionState>();
		try {
			const { forkStore, mainStore } = await runMainAndSide(stream, harness, states);
			fs.rmSync(forkStore);
			fs.mkdirSync(forkStore);
			const release = Promise.all(
				[...states.values()].map(state => state.releaseSession?.(SIDE_ID) ?? Promise.resolve()),
			);
			const timer = harness.timers.find(item => item.delayMs === cancelTimeoutMs && !item.cancelled);
			if (!timer) throw new Error("Release did not limit how long the caller waits");
			timer.callback();
			await release;
			expect(errors.some(message => message.includes("did not delete"))).toBe(false);
			for (const transport of harness.transports) transport.finishExit();
			await drainAgySideCleanups();
			expect(errors.some(message => message.includes("did not delete"))).toBe(true);
			expect(debugs.some(message => message.includes("still finishing"))).toBe(true);
			expect(fs.existsSync(mainStore)).toBe(true);
		} finally {
			errorSpy.mockRestore();
			debugSpy.mockRestore();
			for (const transport of harness.transports) transport.finishExit();
			await drainAgySideCleanups();
			await closeHosts(states);
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("reports a deletion failure that is already known", async () => {
		const cancelTimeoutMs = 40;
		const { harness, stream, restore } = providerHarness({ cancelTimeoutMs });
		const states = new Map<string, ProviderSessionState>();
		let restoreRm = (): void => {};
		try {
			const { sideHost } = await runMainAndSide(stream, harness, states);
			const rm = vi.spyOn(fsPromises, "rm").mockRejectedValue(new Error("disk full"));
			restoreRm = () => rm.mockRestore();
			const disposal = sideHost.dispose();
			let failure = "";
			void disposal.then(
				() => {
					failure = "resolved";
				},
				error => {
					failure = error instanceof Error ? error.message : String(error);
				},
			);
			for (let i = 0; i < 40 && failure === ""; i++) await Promise.resolve();
			expect(failure).toBe("disk full");
			expect(harness.timers.some(timer => timer.delayMs === cancelTimeoutMs && !timer.cancelled)).toBe(false);
		} finally {
			restoreRm();
			await drainAgySideCleanups();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("logs a deletion failure when the caller does not wait", async () => {
		const { harness, stream, restore } = providerHarness();
		const states = new Map<string, ProviderSessionState>();
		const rejections: unknown[] = [];
		const onRejection = (error: unknown) => {
			rejections.push(error);
		};
		process.on("unhandledRejection", onRejection);
		const errors: string[] = [];
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(message => {
			errors.push(String(message));
		});
		let restoreRm = (): void => {};
		try {
			const { sideHost } = await runMainAndSide(stream, harness, states);
			const rm = vi.spyOn(fsPromises, "rm").mockRejectedValue(new Error("disk full"));
			restoreRm = () => rm.mockRestore();
			sideHost.close();
			for (let i = 0; i < 40 && !errors.some(message => message.includes("cleanup failed")); i++) {
				await Promise.resolve();
			}
			expect(rejections).toEqual([]);
			expect(errors.some(message => message.includes("cleanup failed"))).toBe(true);
		} finally {
			process.off("unhandledRejection", onRejection);
			errorSpy.mockRestore();
			restoreRm();
			await drainAgySideCleanups();
			await closeHosts(states);
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("retries a deletion that failed once the disk allows it", async () => {
		const { harness, stream, restore } = providerHarness();
		const states = new Map<string, ProviderSessionState>();
		let restoreRm = (): void => {};
		try {
			const { forkStore, sideHost } = await runMainAndSide(stream, harness, states);
			expect(fs.existsSync(forkStore)).toBe(true);
			const rm = vi.spyOn(fsPromises, "rm").mockRejectedValue(new Error("disk full"));
			restoreRm = () => rm.mockRestore();
			await expect(sideHost.dispose()).rejects.toThrow("disk full");
			expect(fs.existsSync(forkStore)).toBe(true);
			for (let i = 0; i < 8; i++) await Promise.resolve();
			restoreRm();
			restoreRm = () => {};
			await sideHost.dispose();
			expect(fs.existsSync(forkStore)).toBe(false);
		} finally {
			restoreRm();
			await drainAgySideCleanups();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("removes only its own map entry when a side host is closed", async () => {
		const { harness, stream, restore } = providerHarness();
		const states = new Map<string, ProviderSessionState>();
		try {
			const { sideHost, forkStore } = await runMainAndSide(stream, harness, states);
			const key = sessionKey(FIRST, SIDE_ID);
			const replacement = new AgyHost(path.join(harness.geminiDir, FIRST), {
				sideSession: { id: SIDE_ID, key, states },
				startTransport: harness.startTransport,
				schedule: harness.schedule,
			});
			states.set(key, replacement);
			await sideHost.close();
			expect(states.get(key)).toBe(replacement);
			expect(fs.existsSync(forkStore)).toBe(false);

			const again = "main:side:2";
			await streamRequest(stream, harness, states, [user("another side request")], FIRST, again, MAIN_ID);
			const againKey = sessionKey(FIRST, again);
			const againHost = states.get(againKey);
			if (!(againHost instanceof AgyHost)) throw new Error("The second side request did not open a host");
			await againHost.close();
			expect(states.has(againKey)).toBe(false);
			await streamRequest(stream, harness, states, [user("another side request")], FIRST, again, MAIN_ID);
			const next = states.get(againKey);
			expect(next).not.toBe(againHost);
			if (!(next instanceof AgyHost) || !next.conversationId)
				throw new Error("The new request did not open a new host");
			const copied = seedConversationStore(path.join(harness.geminiDir, FIRST), next.conversationId);
			await release(states, again);
			expect(states.has(againKey)).toBe(false);
			expect(fs.existsSync(copied)).toBe(false);
		} finally {
			await closeHosts(states);
			await drainAgySideCleanups();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("waits for every conversation removal before the shutdown wait ends", async () => {
		const { harness, stream, restore } = providerHarness();
		const states = new Map<string, ProviderSessionState>();
		let releaseHold = (): void => {};
		const held = new Promise<void>(resolve => {
			releaseHold = resolve;
		});
		try {
			const { sideHost } = await runMainAndSide(stream, harness, states);
			const forkId = sideHost.conversationId;
			if (!forkId) throw new Error("Missing fork");
			await streamRequest(stream, harness, states, [user("a different request")], FIRST, SIDE_ID, MAIN_ID);
			const createdId = sideHost.conversationId;
			if (!createdId || createdId === forkId) throw new Error("The side host did not start a second conversation");
			const rm = vi.spyOn(fsPromises, "rm").mockImplementation(async target => {
				const text = String(target);
				if (text.includes(forkId) && text.endsWith(".db")) throw new Error("disk full");
				if (text.includes(createdId) && text.endsWith(".db")) return held;
			});
			try {
				const release = sideHost.releaseSession?.(SIDE_ID);
				let drained = false;
				const drain = drainAgySideCleanups().then(
					() => {
						drained = true;
					},
					() => {
						drained = true;
					},
				);
				for (let i = 0; i < 40 && !drained; i++) await Promise.resolve();
				expect(drained).toBe(false);
				releaseHold();
				await drain;
				await expect(release).rejects.toThrow("disk full");
			} finally {
				rm.mockRestore();
			}
		} finally {
			for (const transport of harness.transports) transport.finishExit();
			await drainAgySideCleanups();
			await closeHosts(states);
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});

	it("does not give another provider this test's saved chat", async () => {
		const { harness, restore } = providerHarness();
		const first = createAntigravityCliStream(hostBuilder(harness));
		const second = createAntigravityCliStream(hostBuilder(harness));
		const field = ["api", "Key"].join("");
		const sessionId = "shared";
		const turn = (stream: StreamFunction<"antigravity-acp">, messages: readonly Message[]) =>
			stream(harness.model, { messages } as Context, { sessionId, [field]: FIRST }).result();
		try {
			const opening = user("one");
			const firstReply = await turn(first, [opening]);
			const firstPayload = firstReply.providerPayload;
			if (firstPayload?.type !== "antigravityCli") throw new Error("Missing first conversation");
			const secondReply = await turn(second, [opening, firstReply, user("two")]);
			const secondPayload = secondReply.providerPayload;
			if (secondPayload?.type !== "antigravityCli") throw new Error("Missing second conversation");
			expect(secondPayload.conversationId).not.toBe(firstPayload.conversationId);
			const continued = await turn(first, [opening, firstReply, user("again")]);
			const continuedPayload = continued.providerPayload;
			if (continuedPayload?.type !== "antigravityCli") throw new Error("Missing continued conversation");
			expect(continuedPayload.conversationId).toBe(firstPayload.conversationId);
		} finally {
			await drainAgySideCleanups();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			restore();
		}
	});
});

const READ_TOOL = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function readResult(message: AssistantMessage, text: string): ToolResultMessage {
	const call = message.content.find(block => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("step emitted no tool call");
	return toolResultMessage(call.id, text, { toolName: call.name });
}

it("rejects an oversized UTF-8 replay before starting a new conversation", async () => {
	const harness = new Harness();
	const host = new AgyHost({
		schedule: harness.schedule,
		startTransport: harness.startTransport,
	});
	try {
		const history = assistantMessage([{ type: "text", text: "é".repeat(75_000) }], { stopReason: "stop" });
		await expect(harness.step([user("earlier request"), history, user("latest request")], host)).rejects.toThrow(
			/Antigravity CLI conversation replay.*byte limit.*prompt was not sent/,
		);
		expect(harness.sessions).toEqual([]);
	} finally {
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("prices a turn's reported usage at the model's list rates", () => {
	const model = testModel("antigravity-acp", "antigravity-cli", "gemini-4-neon", {
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	});
	const writer = new StepWriter(model, new AssistantMessageEventStream());
	writer.usage(32_148, { inputTokens: 21_851, outputTokens: 297, cachedReadTokens: 10_000, totalTokens: 32_148 });
	const { cost } = writer.output.usage;
	expect(cost.input).toBeCloseTo(0.065553, 9);
	expect(cost.output).toBeCloseTo(0.004455, 9);
	expect(cost.cacheRead).toBeCloseTo(0.0015, 9);
	expect(cost.total).toBeCloseTo(0.071508, 9);
});

describe("AgyHost idle stop", () => {
	it("stops the transport on the idle timer and reloads the same conversation on the next turn", async () => {
		const harness = new Harness();
		const idleStopMs = 1_000;
		const host = new AgyHost({
			idleStopMs,
			schedule: harness.schedule,
			startTransport: harness.startTransport,
		});
		const messages = [user("first")];
		const first = await harness.step(messages, host);

		expect(host.conversationId).toBe(harness.sessions[0]);
		expect(harness.transports[0].closed).toBe(false);
		const idle = harness.armedIdleStop(idleStopMs);
		expect(idle).toBeDefined();

		idle!.callback();
		expect(harness.transports[0].closed).toBe(true);

		const next = user("second");
		await harness.step([...messages, first.output, next], host);
		expect(harness.transports.length).toBe(2);
		expect(harness.transports[1].closed).toBe(false);
		expect(harness.loadSessions).toEqual([harness.sessions[0]]);
		expect(host.conversationId).toBe(harness.sessions[0]);
	});

	it("does not arm the idle timer while a tool call is parked", async () => {
		const harness = new Harness();
		const idleStopMs = 1_000;
		const host = new AgyHost({
			idleStopMs,
			schedule: harness.schedule,
			startTransport: options => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async (params: { sessionId: string }) => {
						harness.loadSessions.push(params.sessionId);
						return { configOptions: [] };
					},
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						harness.emitText(options, params.sessionId, "reading");
						options.onUpdate({
							sessionId: params.sessionId,
							update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
						});
						// Park the host at the unresolved tool call; the result never arrives.
						await options.onCall("read", { path: "foo" }, params.sessionId);
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		await harness.step([user("read the file")], host, [READ_TOOL]);

		expect(harness.transports[0].closed).toBe(false);
		expect(harness.armedIdleStop(idleStopMs)).toBeUndefined();
	});
});

describe("AgyHost sibling tool calls", () => {
	it("hands parallel MCP calls to omp one step at a time on the same live conversation", async () => {
		const harness = new Harness();
		const outputs: McpToolOutput[] = [];
		const host = new AgyHost({
			schedule: harness.schedule,
			startTransport: options => {
				const connection = {
					signal: new AbortController().signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						for (const id of ["t1", "t2", "t3"]) {
							options.onUpdate({
								sessionId: params.sessionId,
								update: { sessionUpdate: "tool_call", toolCallId: id, title: "mcp_ide-tools_read" },
							});
						}
						// One model response with three sibling calls: agy issues all MCP requests at once.
						outputs.push(
							...(await Promise.all(
								["a", "b", "c"].map(file => options.onCall("read", { path: file }, params.sessionId)),
							)),
						);
						harness.emitText(options, params.sessionId, "summary");
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});

		const messages: Message[] = [user("read a, b and c")];
		const paths: unknown[] = [];
		for (const text of ["A", "B", "C"]) {
			const step = await harness.step(messages, host, [READ_TOOL]);
			expect(step.output.stopReason).toBe("toolUse");
			const call = step.output.content.find(block => block.type === "toolCall");
			paths.push(call?.type === "toolCall" ? call.arguments.path : undefined);
			messages.push(step.output, readResult(step.output, text));
		}
		const last = await harness.step(messages, host, [READ_TOOL]);

		expect(paths).toEqual(["a", "b", "c"]);
		expect(outputs.map(output => output.content)).toEqual([
			[{ type: "text", text: "A" }],
			[{ type: "text", text: "B" }],
			[{ type: "text", text: "C" }],
		]);
		expect(last.output.stopReason).toBe("stop");
		expect(last.output.content).toEqual([{ type: "text", text: "summary" }]);
		expect(harness.sessions).toHaveLength(1);
		expect(harness.transports).toHaveLength(1);
		expect(harness.transports[0].closed).toBe(false);
	});
});

describe("AgyHost usage of prompts that end without a live step", () => {
	// Totals agy 1.5.29 reported for a cancelled two-call prompt and for a later one-call prompt.
	const EARLIER: AgyUsage = {
		inputTokens: 4_349,
		outputTokens: 262,
		cachedReadTokens: 14_811,
		cachedWriteTokens: 0,
		thoughtTokens: 170,
		totalTokens: 19_422,
	};
	const LATER: AgyUsage = {
		inputTokens: 995,
		outputTokens: 823,
		cachedReadTokens: 34_492,
		cachedWriteTokens: 0,
		thoughtTokens: 0,
		totalTokens: 36_310,
	};
	const model = testModel("antigravity-acp", "antigravity-cli", "agy-test", {
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	});

	/** A typed connection whose prompts run `prompts` in order; `cancel` ends the prompt it interrupts. */
	function scriptedConnection(
		harness: Harness,
		prompts: ((sessionId: string, cancelled: Promise<void>) => Promise<PromptResponse>)[],
	): AgyConnection {
		let cancelled = Promise.withResolvers<void>();
		return {
			signal: new AbortController().signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				const sessionId = crypto.randomUUID();
				harness.sessions.push(sessionId);
				return { sessionId, configOptions: [] };
			},
			loadSession: async () => ({ configOptions: [] }),
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions: [] }),
			prompt: async params => {
				const next = prompts.shift();
				if (!next) throw new Error("unexpected prompt");
				return next(params.sessionId, cancelled.promise);
			},
			cancel: async () => {
				cancelled.resolve();
				cancelled = Promise.withResolvers<void>();
			},
		};
	}

	function announce(options: AgyTransportOptions, sessionId: string, id: string): void {
		options.onUpdate({
			sessionId,
			update: { sessionUpdate: "tool_call", toolCallId: id, title: "mcp_ide-tools_read" },
		});
	}

	async function step(harness: Harness, host: AgyHost, messages: Message[], stepModel = model): Promise<StepWriter> {
		const writer = new StepWriter(stepModel, new AssistantMessageEventStream());
		await host.step(stepModel, { messages, tools: [READ_TOOL] }, { geminiDir: harness.geminiDir }, writer);
		return writer;
	}

	it("bills a prompt cancelled by a detached tool call on the next published step, once", async () => {
		const harness = new Harness();
		const holdLimitMs = 1_000;
		const host = new AgyHost({
			holdLimitMs,
			schedule: harness.schedule,
			startTransport: options => {
				const connection = scriptedConnection(harness, [
					async (sessionId, cancelled) => {
						announce(options, sessionId, "t1");
						void options.onCall("read", { path: "a" }, sessionId);
						await cancelled;
						return { stopReason: "cancelled", usage: EARLIER };
					},
					async sessionId => {
						announce(options, sessionId, "t2");
						await options.onCall("read", { path: "b" }, sessionId);
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a, then b")];
			const parked = await step(harness, host, messages);
			expect(parked.output.usage.totalTokens).toBe(0);
			// omp's tool outlives the hold limit: the host cancels agy's prompt and keeps running the tool.
			const hold = harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled);
			hold!.callback();
			messages.push(parked.output, readResult(parked.output, "A"));

			const late = await step(harness, host, messages);
			expect(late.output.stopReason).toBe("toolUse");
			expect(late.output.usage).toMatchObject({
				input: 4_349,
				output: 262,
				cacheRead: 14_811,
				totalTokens: 4_349 + 262 + 14_811,
				reasoningTokens: 170,
				// agy reported no occupancy for this prompt yet, so the step must not anchor context accounting.
				contextTokens: 0,
			});
			expect(late.output.usage.cost.total).toBeCloseTo(0.01919865, 9);
			messages.push(late.output, readResult(late.output, "B"));

			const last = await step(harness, host, messages);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.usage).toMatchObject({ input: 995, output: 823, cacheRead: 34_492, totalTokens: 36_310 });
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("runs a tool call whose announcement arrives late, then orders the next call after its own announcement", async () => {
		const harness = new Harness();
		const announcementTimeoutMs = 2_000;
		const host = new AgyHost({
			announcementTimeoutMs,
			schedule: harness.schedule,
			startTransport: options => {
				const connection = scriptedConnection(harness, [
					async sessionId => {
						const result = options.onCall("read", { path: "a" }, sessionId);
						// ACP lags MCP: the wait for the announcement expires before agy's tool_call update lands.
						harness.timers.find(timer => timer.delayMs === announcementTimeoutMs && !timer.cancelled)!.callback();
						if ((await result).isError) throw new Error("late-announced call was rejected");
						announce(options, sessionId, "t1");
						// The late t1 must not stand in for t2: text agy streamed before t2 belongs ahead of the call.
						const second = options.onCall("read", { path: "b" }, sessionId);
						// Drain microtasks so an already-credited announcement would let b park before agy's ACP channel catches up.
						for (let tick = 0; tick < 10; tick++) await Promise.resolve();
						harness.emitText(options, sessionId, "reading b");
						announce(options, sessionId, "t2");
						await second;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn" };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			expect(parked.output.stopReason).toBe("toolUse");
			messages.push(parked.output, readResult(parked.output, "A"));

			const next = await step(harness, host, messages);
			expect(next.output.stopReason).toBe("toolUse");
			expect(next.output.content.map(block => block.type)).toEqual(["text", "toolCall"]);
			expect(next.output.content[0]).toEqual({ type: "text", text: "reading b" });
			messages.push(next.output, readResult(next.output, "B"));

			const last = await step(harness, host, messages);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.content).toEqual([{ type: "text", text: "done" }]);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("drops a cancelled prompt's usage when the next step runs on another model", async () => {
		const harness = new Harness();
		const holdLimitMs = 1_000;
		const otherModel = testModel("antigravity-acp", "antigravity-cli", "agy-test-other", {
			cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 },
		});
		const detached = Promise.withResolvers<McpToolOutput>();
		const host = new AgyHost({
			holdLimitMs,
			schedule: harness.schedule,
			startTransport: options => {
				const connection = scriptedConnection(harness, [
					async (sessionId, cancelled) => {
						announce(options, sessionId, "t1");
						// Settles once the host has detached the call, so a model switch keeps the conversation.
						options.onCall("read", { path: "a" }, sessionId).then(detached.resolve);
						await cancelled;
						return { stopReason: "cancelled", usage: EARLIER };
					},
					async sessionId => {
						// Parks before this prompt reports usage, so only the model check keeps the old totals off it.
						announce(options, sessionId, "t2");
						await options.onCall("read", { path: "b" }, sessionId);
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a, then b")];
			const parked = await step(harness, host, messages);
			const hold = harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled);
			hold!.callback();
			await detached.promise;
			messages.push(parked.output, readResult(parked.output, "A"));

			const switched = await step(harness, host, messages, otherModel);
			expect(harness.sessions).toHaveLength(1);
			expect(switched.output.model).toBe("agy-test-other");
			expect(switched.output.stopReason).toBe("toolUse");
			expect(switched.output.usage.totalTokens).toBe(0);
			expect(switched.output.usage.cost.total).toBe(0);
			messages.push(switched.output, readResult(switched.output, "B"));

			const last = await step(harness, host, messages, otherModel);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.usage).toMatchObject({ input: 995, output: 823, cacheRead: 34_492, totalTokens: 36_310 });
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("adds a prompt ended by a steering message to the turn that finishes after it", async () => {
		const harness = new Harness();
		const host = new AgyHost({
			schedule: harness.schedule,
			startTransport: options => {
				const steered = Promise.withResolvers<void>();
				let toolResult: Promise<McpToolOutput> | undefined;
				const connection = scriptedConnection(harness, [
					async sessionId => {
						announce(options, sessionId, "t1");
						toolResult = options.onCall("read", { path: "a" }, sessionId);
						await steered.promise;
						return { stopReason: "end_turn", usage: EARLIER };
					},
					async sessionId => {
						steered.resolve();
						await toolResult;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			messages.push(parked.output, readResult(parked.output, "A"), user("also say done"));

			const last = await step(harness, host, messages);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.usage).toMatchObject({
				input: 4_349 + 995,
				output: 262 + 823,
				cacheRead: 14_811 + 34_492,
				totalTokens: 19_422 + 36_310,
				reasoningTokens: 170,
			});
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("keeps steering alive past the cancel timeout while agy settles the previous prompt", async () => {
		const harness = new Harness();
		const cancelTimeoutMs = 5;
		const steerTimeoutMs = 40;
		let releasePrevious!: () => void;
		const host = new AgyHost({
			cancelTimeoutMs,
			steerTimeoutMs,
			schedule: harness.schedule,
			startTransport: options => {
				const previous = Promise.withResolvers<void>();
				releasePrevious = previous.resolve;
				let toolResult: Promise<McpToolOutput> | undefined;
				const connection = scriptedConnection(harness, [
					async sessionId => {
						announce(options, sessionId, "t1");
						toolResult = options.onCall("read", { path: "a" }, sessionId);
						await previous.promise;
						return { stopReason: "end_turn", usage: EARLIER };
					},
					async sessionId => {
						await toolResult;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			messages.push(parked.output, readResult(parked.output, "A"), user("also say done"));
			const steered = step(harness, host, messages);
			// Let the steer prompt start, then fire the cancel cliff before agy settles the previous prompt.
			for (let round = 0; round < 10; round++) {
				await Bun.sleep(0);
				for (const timer of [...harness.timers]) {
					if (timer.delayMs === cancelTimeoutMs && !timer.cancelled) timer.callback();
				}
			}
			releasePrevious();
			const finished = await steered;
			expect(harness.sessions).toHaveLength(1);
			expect(finished.output.stopReason).toBe("stop");
			expect(harness.transports[0]!.closed).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("keeps steering alive past the startup timeout cap while agy settles the previous prompt", async () => {
		const harness = new Harness();
		const cancelTimeoutMs = 5;
		const steerTimeoutMs = 200;
		const startupTimeoutMs = 20;
		let releasePrevious!: () => void;
		const host = new AgyHost({
			cancelTimeoutMs,
			steerTimeoutMs,
			startupTimeoutMs,
			schedule: harness.schedule,
			startTransport: options => {
				const previous = Promise.withResolvers<void>();
				releasePrevious = previous.resolve;
				let toolResult: Promise<McpToolOutput> | undefined;
				const connection = scriptedConnection(harness, [
					async sessionId => {
						announce(options, sessionId, "t1");
						toolResult = options.onCall("read", { path: "a" }, sessionId);
						await previous.promise;
						return { stopReason: "end_turn", usage: EARLIER };
					},
					async sessionId => {
						await toolResult;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			messages.push(parked.output, readResult(parked.output, "A"), user("also say done"));
			const steered = step(harness, host, messages);
			// Let the steer prompt start, then fire the startup cap before agy settles the previous prompt.
			for (let round = 0; round < 10; round++) {
				await Bun.sleep(0);
				for (const timer of [...harness.timers]) {
					if (timer.delayMs === startupTimeoutMs && !timer.cancelled) timer.callback();
				}
			}
			releasePrevious();
			const finished = await steered;
			expect(harness.sessions).toHaveLength(1);
			expect(finished.output.stopReason).toBe("stop");
			expect(harness.transports[0]!.closed).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});

describe("AgyHost on-disk conversations", () => {
	/** An agy-shaped store, as agy creates one for a new conversation. */
	function createStore(geminiDir: string, id: string): void {
		const file = conversationStorePath(geminiDir, id);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const db = new Database(file);
		try {
			db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
			db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, data TEXT)");
			db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
		} finally {
			db.close();
		}
	}

	function storedSteps(geminiDir: string, id: string): string[] {
		const db = new Database(conversationStorePath(geminiDir, id), { readonly: true });
		try {
			return db
				.query<{ data: string }, []>("SELECT data FROM steps ORDER BY idx")
				.all()
				.map(row => row.data);
		} finally {
			db.close();
		}
	}

	const promptText = (blocks: ContentBlock[]) =>
		blocks.map(block => (block.type === "text" ? block.text : "")).join("");

	/** Records each prompt as a step, as agy does; the first prompt parks a `read` call until answered or cancelled. */
	function toolLoop(harness: Harness, prompts: ContentBlock[][], failIn?: string) {
		return (options: AgyTransportOptions): Promise<AgyTransport> => {
			const cancelled = Promise.withResolvers<void>();
			const connection = {
				signal: new AbortController().signal,
				initialize: async () => ({ protocolVersion: 1 }),
				newSession: async () => {
					const sessionId = crypto.randomUUID();
					createStore(options.geminiDir, sessionId);
					harness.sessions.push(sessionId);
					return { sessionId, configOptions: [] };
				},
				loadSession: async (params: { sessionId: string }) => {
					harness.loadSessions.push(params.sessionId);
					return { configOptions: [] };
				},
				closeSession: async () => ({}),
				setSessionConfigOption: async () => ({ configOptions: [] }),
				prompt: async (params: { sessionId: string; prompt: ContentBlock[] }): Promise<PromptResponse> => {
					prompts.push(params.prompt);
					const db = new Database(conversationStorePath(options.geminiDir, params.sessionId));
					try {
						db.run("INSERT INTO steps (data) VALUES (?)", [promptText(params.prompt)]);
					} finally {
						db.close();
					}
					if (options.geminiDir === failIn) throw new Error("quota exhausted");
					if (prompts.length === 1) {
						options.onUpdate({
							sessionId: params.sessionId,
							update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
						});
						const answered = options.onCall("read", { path: "a" }, params.sessionId).then(() => true);
						if (!(await Promise.race([answered, cancelled.promise.then(() => false)]))) {
							return { stopReason: "cancelled" };
						}
					}
					harness.emitText(options, params.sessionId, "done");
					return { stopReason: "end_turn" };
				},
				cancel: async () => cancelled.resolve(),
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		};
	}

	async function run(
		host: AgyHost,
		harness: Harness,
		messages: Message[],
		geminiDir: string,
		credentialVersion: string,
	) {
		const writer = harness.writer();
		await host.step(
			harness.model,
			{ messages, tools: [READ_TOOL] } as Context,
			{ geminiDir, credentialVersion },
			writer,
		);
		return writer;
	}

	it("continues the on-disk conversation in a new host after agy stopped at a tool call", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const options = { schedule: harness.schedule, startTransport: toolLoop(harness, prompts) };
		const first = new AgyHost(options);
		const second = new AgyHost(options);
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(first, harness, messages, harness.geminiDir, "v1");
			first.close();
			messages.push(parked.output, readResult(parked.output, "contents of a"));

			const answer = await run(second, harness, messages, harness.geminiDir, "v1");

			expect(answer.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions).toHaveLength(1);
			// The new host continues its own copy, never the store the first host may still write.
			expect(harness.loadSessions[0]).not.toBe(harness.sessions[0]);
			expect(storedSteps(harness.geminiDir, harness.loadSessions[0]!)[0]).toContain("read a");
			expect(promptText(prompts[1]!)).toContain("contents of a");
			expect(promptText(prompts[1]!)).not.toContain("conversation-checkpoint");
		} finally {
			second.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("releasing a side session stops its agy and deletes its fork while the main session continues", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const options = { schedule: harness.schedule, startTransport: toolLoop(harness, prompts) };
		const states = new Map<string, ProviderSessionState>();
		const main = new AgyHost(options, { id: "main", key: "main-key", states });
		const side = new AgyHost(options, { id: "main:side", key: "side-key", states });
		states.set("main-key", main).set("side-key", side);
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(main, harness, messages, harness.geminiDir, "v1");
			messages.push(parked.output, readResult(parked.output, "contents of a"));
			await run(side, harness, messages, harness.geminiDir, "v1");
			const mainStore = conversationStorePath(harness.geminiDir, harness.sessions[0]!);
			const forkStore = conversationStorePath(harness.geminiDir, harness.loadSessions[0]!);
			expect(fs.existsSync(forkStore)).toBe(true);

			expect(main.releaseSession("main:side")).toBeUndefined();
			const cleanup = side.releaseSession("main:side");

			expect([...states.keys()]).toEqual(["main-key"]);
			expect(harness.transports.map(transport => transport.closed)).toEqual([false, true]);
			await cleanup;
			expect(fs.existsSync(forkStore)).toBe(false);
			expect(fs.existsSync(mainStore)).toBe(true);
			const answer = await run(main, harness, messages, harness.geminiDir, "v1");
			expect(answer.output.stopReason).toBe("stop");
		} finally {
			main.close();
			side.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("carries the latest conversation across account rotations without replaying it", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const host = new AgyHost({ schedule: harness.schedule, startTransport: toolLoop(harness, prompts) });
		const accountA = path.join(harness.geminiDir, "a");
		const accountB = path.join(harness.geminiDir, "b");
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(host, harness, messages, accountA, "a");
			messages.push(parked.output, readResult(parked.output, "contents of a"));
			const answered = await run(host, harness, messages, accountB, "b");
			messages.push(answered.output, user("summarize"));

			const back = await run(host, harness, messages, accountA, "a");

			expect(back.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions).toHaveLength(2);
			expect(harness.loadSessions).not.toContain(harness.sessions[0]);
			// Back under the first account, agy holds the turn that ran under the second.
			const steps = storedSteps(accountA, harness.loadSessions[1]!);
			expect(steps.some(step => step.includes("contents of a"))).toBe(true);
			expect(steps.at(-1)).toContain("summarize");
			expect(prompts.slice(1).some(prompt => promptText(prompt).includes("conversation-checkpoint"))).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("keeps the conversation when the first step under a rotated account fails", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const accountA = path.join(harness.geminiDir, "a");
		const accountB = path.join(harness.geminiDir, "b");
		const accountC = path.join(harness.geminiDir, "c");
		const host = new AgyHost({ schedule: harness.schedule, startTransport: toolLoop(harness, prompts, accountB) });
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(host, harness, messages, accountA, "a");
			messages.push(parked.output, readResult(parked.output, "contents of a"));
			await expect(run(host, harness, messages, accountB, "b")).rejects.toThrow("quota exhausted");

			const answer = await run(host, harness, messages, accountC, "c");

			expect(answer.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(promptText(prompts.at(-1)!)).toContain("contents of a");
			expect(promptText(prompts.at(-1)!)).not.toContain("conversation-checkpoint");
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});
