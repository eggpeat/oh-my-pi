import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AgySessionHosts } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import type {
	AgyConnection,
	AgyTimer,
	AgyTransport,
	AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type { Context, Message, Model, UserMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { testModel } from "./helpers/uai2";

const IDLE_MS = 4_321;
const geminiDirs: string[] = [];

afterEach(() => {
	for (const dir of geminiDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface FakeTimer extends AgyTimer {
	delayMs: number;
	callback(): void;
	cancelled: boolean;
}

class FakeTransport implements AgyTransport {
	readonly connection: AgyConnection;
	readonly exited: Promise<number>;
	readonly #exit = Promise.withResolvers<number>();
	closed = false;

	constructor(connection: AgyConnection) {
		this.connection = connection;
		this.exited = this.#exit.promise;
	}

	close(): void {
		this.closed = true;
		this.#exit.resolve(0);
	}
}

/** Fake agy: each prompt answers "ok", or parks at a `read` tool call when `parkAtTool` is set. */
class Harness {
	readonly model: Model<"antigravity-acp"> = testModel("antigravity-acp", "antigravity-cli", "agy-test");
	readonly timers: FakeTimer[] = [];
	readonly transports: FakeTransport[] = [];
	readonly sessions: string[] = [];
	readonly loadedSessions: string[] = [];
	readonly geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-session-hosts-test-"));
	parkAtTool = false;

	constructor() {
		geminiDirs.push(this.geminiDir);
	}

	readonly hosts = new AgySessionHosts(this.geminiDir, {
		idleMs: IDLE_MS,
		schedule: (delayMs, callback) => this.#schedule(delayMs, callback),
		host: {
			schedule: (delayMs, callback) => this.#schedule(delayMs, callback),
			startTransport: options => Promise.resolve(this.#start(options)),
		},
	});

	#schedule(delayMs: number, callback: () => void): FakeTimer {
		const timer: FakeTimer = {
			delayMs,
			callback,
			cancelled: false,
			cancel: () => {
				timer.cancelled = true;
			},
		};
		this.timers.push(timer);
		return timer;
	}

	#start(options: AgyTransportOptions): FakeTransport {
		const connection = {
			signal: new AbortController().signal,
			initialize: async () => ({}),
			newSession: async () => {
				const sessionId = crypto.randomUUID();
				this.sessions.push(sessionId);
				return { sessionId, configOptions: [] };
			},
			loadSession: async (params: { sessionId: string }) => {
				this.loadedSessions.push(params.sessionId);
				return { configOptions: [] };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions: [] }),
			prompt: async (params: { sessionId: string }) => {
				options.onUpdate({
					sessionId: params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
				});
				if (this.parkAtTool) {
					options.onUpdate({
						sessionId: params.sessionId,
						update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
					});
					await options.onCall("read", { path: "a.txt" }, params.sessionId);
				}
				return { stopReason: "end_turn" };
			},
			cancel: async () => ({}),
		} as unknown as AgyConnection;
		const transport = new FakeTransport(connection);
		this.transports.push(transport);
		return transport;
	}

	async step(sessionId: string, messages: readonly Message[]): Promise<StepWriter> {
		const context: Context = {
			messages: [...messages],
			tools: [
				{
					name: "read",
					description: "Read a file",
					parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				} as unknown as NonNullable<Context["tools"]>[number],
			],
		};
		const writer = new StepWriter(this.model, new AssistantMessageEventStream());
		await this.hosts.step(sessionId, this.model, context, {}, writer);
		return writer;
	}

	/** The pending idle timer, if one is armed. */
	idleTimer(): FakeTimer | undefined {
		return this.timers.findLast(timer => timer.delayMs === IDLE_MS && !timer.cancelled);
	}
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

describe("AgySessionHosts", () => {
	it("stops a released side session's agy and keeps the main session's running", async () => {
		const harness = new Harness();
		const first = user("first");
		const main = await harness.step("main", [first]);
		await harness.step("main:side:1", [first, main.output, user("predict my next message")]);
		expect(harness.transports.map(transport => transport.closed)).toEqual([false, false]);

		harness.hosts.releaseSession("main:side:1");
		harness.hosts.releaseSession("not-a-session");

		expect(harness.transports.map(transport => transport.closed)).toEqual([false, true]);
		harness.hosts.close();
		expect(harness.transports[0].closed).toBe(true);
	});

	it("stops an idle session's agy and reloads its conversation on the next request", async () => {
		const harness = new Harness();
		const first = user("first");
		const main = await harness.step("main", [first]);

		harness.idleTimer()?.callback();
		expect(harness.transports[0].closed).toBe(true);

		await harness.step("main", [first, main.output, user("second")]);
		expect(harness.transports).toHaveLength(2);
		expect(harness.transports[1].closed).toBe(false);
		expect(harness.loadedSessions).toEqual([harness.sessions[0]]);
		harness.hosts.close();
	});

	it("keeps agy running while a tool call is parked", async () => {
		const harness = new Harness();
		harness.parkAtTool = true;
		const parked = await harness.step("main", [user("read a.txt")]);
		expect(parked.output.stopReason).toBe("toolUse");

		const timer = harness.idleTimer();
		timer?.callback();
		expect(harness.transports[0].closed).toBe(false);
		expect(harness.idleTimer()).not.toBe(timer);
		expect(harness.idleTimer()).toBeDefined();
		harness.hosts.close();
	});
});
