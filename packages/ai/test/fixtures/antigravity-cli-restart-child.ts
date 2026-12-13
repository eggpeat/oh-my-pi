/**
 * Restart wait for one side request, in its own process.
 * The parent must not call shutdown itself: that runs every callback in the test process.
 */
import { Database } from "bun:sqlite";
import { vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createAntigravityCliStream } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import * as agyCredentials from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import {
	conversationStorePath,
	readConversationCheckpoint,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import {
	AgyHost,
	type AgyConnection,
	type AgyHostOptions,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { postmortem } from "@oh-my-pi/pi-utils";
import type { AssistantMessage, Context, Message, ProviderSessionState, UserMessage } from "@oh-my-pi/pi-ai/types";
import { testModel } from "../helpers/uai2";

const root = process.argv[2];
if (!root) {
	process.stderr.write("missing directory\n");
	process.exit(2);
}

const cancelTimeoutMs = 40;
const account = "a";
const mainId = "main";
const sideId = `${mainId}:side:1`;

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function seedStore(directory: string, id: string): string {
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

class HeldTransport implements AgyTransport {
	readonly connection: AgyConnection;
	readonly #exit = Promise.withResolvers<number>();
	readonly exited = this.#exit.promise;
	closed = false;

	constructor(connection: AgyConnection) {
		this.connection = connection;
	}

	close(): void {
		this.closed = true;
	}

	finishExit(): void {
		this.#exit.resolve(0);
	}
}

async function main(): Promise<void> {
	const geminiDir = path.join(root, "gemini");
	fs.mkdirSync(geminiDir, { recursive: true });
	const transports: HeldTransport[] = [];
	const timers: Array<{ delayMs: number; callback: () => void; cancelled: boolean }> = [];
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(geminiDir);
	vi.spyOn(agyCredentials, "agyCredentialKey").mockImplementation(value => value);
	vi.spyOn(agyCredentials, "agyCredentialVersion").mockReturnValue("1");
	vi.spyOn(agyCredentials, "stageAgyCredentials").mockResolvedValue(undefined);

	const stream = createAntigravityCliStream((directory, options) => {
		const startTransport = (transportOptions: AgyTransportOptions): Promise<AgyTransport> => {
			const connection = {
				signal: new AbortController().signal,
				initialize: async () => ({}),
				newSession: async () => ({ sessionId: crypto.randomUUID(), configOptions: [] }),
				loadSession: async () => ({ configOptions: [] }),
				closeSession: async () => ({}),
				setSessionConfigOption: async () => ({ configOptions: [] }),
				prompt: async (params: { sessionId: string }) => {
					transportOptions.onUpdate({
						sessionId: params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
					});
					return { stopReason: "end_turn" };
				},
				cancel: async () => ({}),
			} as unknown as AgyConnection;
			const transport = new HeldTransport(connection);
			transports.push(transport);
			return Promise.resolve(transport);
		};
		return new AgyHost(directory, {
			...options,
			startTransport,
			cancelTimeoutMs,
			schedule: (delayMs, callback) => {
				const timer = { delayMs, callback, cancelled: false, cancel: () => (timer.cancelled = true) };
				timers.push(timer);
				return timer;
			},
		} satisfies AgyHostOptions);
	});

	const model = testModel("antigravity-acp", "antigravity-cli", "agy-test");
	const field = ["api", "Key"].join("");
	const states = new Map<string, ProviderSessionState>();
	const request = (
		messages: readonly Message[],
		sessionId: string,
		parentSessionId?: string,
	): Promise<AssistantMessage> =>
		stream(model, { messages } as Context, {
			sessionId,
			parentSessionId,
			providerSessionState: states,
			[field]: account,
		}).result();

	const first = user("first");
	const mainReply = await request([first], mainId);
	const payload = mainReply.providerPayload;
	if (payload?.type !== "antigravityCli") throw new Error("Missing conversation");
	const directory = path.join(geminiDir, account);
	const mainStore = seedStore(directory, payload.conversationId);
	payload.checkpoint = readConversationCheckpoint(directory, payload.conversationId, payload.digest);
	await request([first, mainReply, user("predict my next message")], sideId, mainId);
	const sideHost = states.get(`antigravity-acp:${account}:${sideId}`);
	if (!(sideHost instanceof AgyHost) || !sideHost.conversationId) throw new Error("Missing side host");
	const forkStore = conversationStorePath(directory, sideHost.conversationId);

	const release = sideHost.releaseSession?.(sideId);
	const timer = timers.find(item => item.delayMs === cancelTimeoutMs && !item.cancelled);
	if (!timer) throw new Error("Release did not limit how long the caller waits");
	timer.callback();
	await release;
	if (!fs.existsSync(forkStore)) throw new Error("Copy was removed before shutdown");

	let restarted = false;
	const restart = postmortem.cleanup().then(() => {
		restarted = true;
	});
	for (let i = 0; i < 8; i++) await Promise.resolve();
	if (restarted) throw new Error("Restart finished before the copy was removed");
	if (!fs.existsSync(forkStore)) throw new Error("Copy disappeared before the helper process exited");

	for (const transport of transports) transport.finishExit();
	await restart;
	if (fs.existsSync(forkStore) || fs.existsSync(`${forkStore}.checkpoints`)) {
		throw new Error("Copy remained after restart's wait");
	}
	if (!fs.existsSync(mainStore)) throw new Error("Main chat was removed");

	fs.writeFileSync(path.join(root, "result.json"), JSON.stringify({ waited: true, forkGone: true, mainKept: true }));
	await postmortem.quit(0);
}

main().catch(error => {
	process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
	process.exit(1);
});
