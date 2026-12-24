/**
 * One side-request copy, then a real RPC exit, in its own process.
 * The parent closes stdin (disconnect) or breaks stdout (output failure) while deletion is still waiting.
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
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import type { AssistantMessage, Context, Message, ProviderSessionState, UserMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { postmortem } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const root = process.argv[2];
if (!root) {
	process.stderr.write("missing directory\n");
	process.exit(2);
}

const account = "a";
const mainId = "main";
const sideId = `${mainId}:side:1`;
const transports: Array<{ finishExit(): void }> = [];

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function seedStore(directory: string, id: string): string {
	const store = conversationStorePath(directory, id);
	if (fs.existsSync(store)) return store;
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

function watchRelease(file: string): void {
	const finish = () => {
		if (!fs.existsSync(file)) return;
		for (const transport of transports) transport.finishExit();
	};
	fs.watch(root, finish);
	finish();
}

async function main(): Promise<void> {
	const geminiDir = path.join(root, "gemini");
	fs.mkdirSync(geminiDir, { recursive: true });
	watchRelease(path.join(root, "release"));
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(geminiDir);
	vi.spyOn(agyCredentials, "agyCredentialKey").mockImplementation(value => value);
	vi.spyOn(agyCredentials, "agyCredentialVersion").mockReturnValue("1");
	vi.spyOn(agyCredentials, "stageAgyCredentials").mockResolvedValue(undefined);

	const model = buildModel({
		id: "agy-test",
		name: "agy-test",
		api: "antigravity-acp",
		provider: "antigravity-cli",
		baseUrl: "",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8_192,
		contextWindow: 200_000,
		reasoning: false,
	});
	const stream = createAntigravityCliStream((options, session) => {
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
			let finish = (): void => {};
			const exit = new Promise<number>(resolve => {
				finish = () => resolve(0);
			});
			const transport = {
				connection,
				exited: exit,
				closed: false,
				close() {
					this.closed = true;
					fs.writeFileSync(path.join(root, "pending"), "1");
				},
				finishExit: finish,
			};
			transports.push(transport);
			return Promise.resolve(transport);
		};
		return new AgyHost(
			{
				...options,
				startTransport,
				schedule: (delayMs, callback) => ({ delayMs, callback, cancelled: false, cancel() {} }),
			},
			session,
		);
	});

	const cwd = root;
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
	const settings = await Settings.init({ inMemory: true, cwd });
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
		authStorage,
		modelRegistry,
		settings,
		model: getBundledModel("anthropic", "claude-sonnet-4-5"),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
	});

	const field = ["api", "Key"].join("");
	const states: Map<string, ProviderSessionState> = session.providerSessionState;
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
	const sideHost = states.get(`antigravity-acp:${sideId}`);
	if (!(sideHost instanceof AgyHost) || !sideHost.conversationId) throw new Error("Missing side host");
	const forkStore = seedStore(directory, sideHost.conversationId);
	fs.writeFileSync(path.join(root, "paths.json"), JSON.stringify({ forkStore, mainStore }));
	// Match cli.ts so a broken stdout pipe enters postmortem before RpcOutputWriter fails.
	postmortem.installProcessHandlers();
	postmortem.registerStdioDisconnectHandling();
	fs.writeFileSync(path.join(root, "ready"), "1");
	await runRpcMode(session);
}

main().catch(error => {
	process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
	process.exit(1);
});
