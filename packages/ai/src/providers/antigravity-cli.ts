/**
 * Antigravity CLI provider: one stateful ACP conversation spans multiple omp
 * stream calls. An MCP request parks at each tool boundary until the next
 * stream call supplies its result. Authentication is staged into an isolated
 * agy credential directory; inference always runs through the official CLI.
 */
import * as path from "node:path";
import type { StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import { logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type { Context, Model, ProviderSessionState, StreamFunction, StreamOptions } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { agyGeminiDir } from "./antigravity-cli/binary";
import { sweepConversations } from "./antigravity-cli/conversation-store";
import { agyCredentialKey, agyCredentialVersion, stageAgyCredentials } from "./antigravity-cli/credentials";
import { AgyHost, type AgyHostOptions } from "./antigravity-cli/host";
import { StepWriter } from "./antigravity-cli/step-writer";

/** Per-request settings supported by the ACP transport. */
export interface AntigravityCliOptions extends StreamOptions {
	/** Selected model's native `thought_level`. */
	reasoning?: StandardEffort;
}

type AgyHostFactory = (directory: string, options?: AgyHostOptions) => AgyHost;

interface RetainedHost {
	host: AgyHost;
	idle?: NodeJS.Timeout;
	/** When the host first started waiting with an unresolved turn; bounded by MAX_PENDING_MS. */
	idleSince?: number;
}

const IDLE_MS = 5 * 60_000;
// Abandoned tool boundaries otherwise reschedule retirement forever.
const MAX_PENDING_MS = 30 * 60_000;

const SESSION_KEY_PREFIX = "antigravity-acp:";

function sessionKey(account: string, sessionId: string): string {
	return `${SESSION_KEY_PREFIX}${account}:${sessionId}`;
}

/**
 * Account ids are colon-free digests, so the session id is everything after the
 * first colon. A suffix check would treat `side:1` as the same session as `main:side:1`.
 */
function sessionIdOf(key: string): string | undefined {
	if (!key.startsWith(SESSION_KEY_PREFIX)) return undefined;
	const rest = key.slice(SESSION_KEY_PREFIX.length);
	const split = rest.indexOf(":");
	if (split <= 0) return undefined;
	return rest.slice(split + 1);
}

function isSessionKey(key: string, sessionId: string): boolean {
	return sessionIdOf(key) === sessionId;
/** One host per session: an account rotation moves its conversation along instead of reseeding it. */
function sessionKey(sessionId: string): string {
	return `antigravity-acp:${sessionId}`;
}

/** Fingerprints of messages already held by this session's active Antigravity conversation. */
export function antigravityCliReplayedDigests(
	model: Model | undefined,
	sessions: ReadonlyMap<string, ProviderSessionState>,
	sessionId: string,
): ReadonlySet<string> | undefined {
	if (model?.api !== "antigravity-acp") return undefined;
	const state = sessions.get(sessionKey(sessionId));
	return state instanceof AgyHost ? state.replayedDigests() : undefined;
}

/**
 * A stream with its own parked turns and host builder. Production uses the real
 * host; a test passes its own builder so another session in this process is untouched.
 */
export function createAntigravityCliStream(
	openHost: AgyHostFactory = (directory, options) => new AgyHost(directory, options),
): StreamFunction<"antigravity-acp"> {
	const implicitSessions = new Map<string, RetainedHost>();

	function retireWhenIdle(key: string, entry: RetainedHost): void {
		const idleSince = (entry.idleSince ??= Date.now());
		entry.idle = setTimeout(() => {
			if (implicitSessions.get(key) !== entry) return;
			if (entry.host.hasPendingTurn && Date.now() - idleSince < MAX_PENDING_MS) {
				retireWhenIdle(key, entry);
				return;
			}
			entry.host.close();
			implicitSessions.delete(key);
		}, IDLE_MS);
		entry.idle.unref();
	}

	async function runStep(
		model: Model<"antigravity-acp">,
		context: Context,
		options: AntigravityCliOptions,
		writer: StepWriter,
	): Promise<void> {
		options.signal?.throwIfAborted();
		if (!options.apiKey) throw new Error("Antigravity CLI requires sign-in. Run /login antigravity-cli.");
		const account = agyCredentialKey(options.apiKey);
		const directory = path.join(agyGeminiDir(), account);
		await stageAgyCredentials(options.apiKey, directory);
		const stepOptions = {
			cwd: options.cwd,
			reasoning: options.reasoning,
			signal: options.signal,
			credentialVersion: agyCredentialVersion(options.apiKey),
		};
		const { parentSessionId, providerSessionState: sessions, sessionId } = options;
		const key = sessionKey(account, sessionId ?? "default");
		if (sessions) {
			const existing = sessions.get(key);
			let host = existing instanceof AgyHost ? existing : undefined;
			if (!host) {
				// A distinct parent marks a side request without relying on the routing id's format.
				const sideSession =
					sessionId !== undefined && parentSessionId !== undefined && sessionId !== parentSessionId
						? { id: sessionId, key, states: sessions }
						: undefined;
				host = openHost(directory, { sideSession });
				sessions.set(key, host);
async function runStep(
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
	writer: StepWriter,
): Promise<void> {
	options.signal?.throwIfAborted();
	if (!options.apiKey) throw new Error("Antigravity CLI requires sign-in. Run /login antigravity-cli.");
	const root = agyGeminiDir();
	sweepConversations(root).catch(error =>
		logger.debug("Antigravity CLI conversation sweep failed", { error: String(error) }),
	);
	const directory = path.join(root, agyCredentialKey(options.apiKey));
	await stageAgyCredentials(options.apiKey, directory);
	const stepOptions = {
		geminiDir: directory,
		cwd: options.cwd,
		reasoning: options.reasoning,
		signal: options.signal,
		credentialVersion: agyCredentialVersion(options.apiKey),
	};
	const sessions = options.providerSessionState;
	const sessionId = options.sessionId ?? "default";
	const key = sessionKey(sessionId);
	if (sessions) {
		const existing = sessions.get(key);
		const host = existing instanceof AgyHost ? existing : new AgyHost({}, { id: sessionId, key, states: sessions });
		if (host !== existing) sessions.set(key, host);
		await host.step(model, context, stepOptions, writer);
		return;
	}

	// SDK callers may omit a session-state map. A stable session id owns the
	// host; otherwise the native conversation recorded on the last assistant
	// step identifies the parked turn. This never requires a caller-visible key.
	const latest = context.messages.findLast(message => message.role === "assistant");
	const payload = latest?.role === "assistant" ? latest.providerPayload : undefined;
	let implicitKey = options.sessionId ? key : undefined;
	if (!implicitKey && payload?.type === "antigravityCli") {
		for (const [candidate, entry] of implicitSessions) {
			if (entry.host.conversationId === payload.conversationId) {
				implicitKey = candidate;
				break;
			}
			// Account rotation or a helper stream must not leave the previous account's
			// ACP process resident for this session; close() kills the process but keeps
			// the main session's on-disk history forkable for a later restore, while a
			// side request's host also drops the forks it created on the old account.
			for (const [candidate, state] of sessions) {
				if (candidate !== key && isSessionKey(candidate, sessionId ?? "default") && state instanceof AgyHost) {
					sessions.delete(candidate);
					state.close();
				}
			}
			await host.step(model, context, stepOptions, writer);
			return;
		}

		// SDK callers may omit a session-state map. A stable session id owns the
		// host; otherwise the native conversation recorded on the last assistant
		// step identifies the parked turn. This never requires a caller-visible key.
		const latest = context.messages.findLast(message => message.role === "assistant");
		const payload = latest?.role === "assistant" ? latest.providerPayload : undefined;
		let implicitKey = options.sessionId ? key : undefined;
		if (!implicitKey && payload?.type === "antigravityCli") {
			for (const [candidate, entry] of implicitSessions) {
				if (entry.account === account && entry.host.conversationId === payload.conversationId) {
					implicitKey = candidate;
					break;
				}
			}
		}
		implicitKey ??= `${account}:request:${crypto.randomUUID()}`;
		const retained = implicitSessions.get(implicitKey);
		clearTimeout(retained?.idle);
		delete retained?.idleSince;
		const host = retained?.host ?? openHost(directory);
		const entry = retained ?? { host, account };
		// Register before publishing any terminal event: callers can immediately
		// start the next stream when toolUse resolves, before our finally runs.
		implicitSessions.set(implicitKey, entry);
		try {
			await host.step(model, context, stepOptions, writer);
		} finally {
			if (host.hasPendingTurn || options.sessionId) {
				retireWhenIdle(implicitKey, entry);
			} else {
				implicitSessions.delete(implicitKey);
				await host.dispose();
			}
	}
	implicitKey ??= `request:${crypto.randomUUID()}`;
	const retained = implicitSessions.get(implicitKey);
	const host = retained?.host ?? new AgyHost();
	const entry = retained ?? { host };
	// The host rejects an overlapping step; it must not touch the running request's idle deadline.
	if (host.hasActiveStep) {
		await host.step(model, context, stepOptions, writer);
		return;
	}
	clearTimeout(retained?.idle);
	delete retained?.idleSince;
	// Register before publishing any terminal event: callers can immediately
	// start the next stream when toolUse resolves, before our finally runs.
	implicitSessions.set(implicitKey, entry);
	try {
		await host.step(model, context, stepOptions, writer);
	} finally {
		if (host.hasPendingTurn || options.sessionId) {
			retireWhenIdle(implicitKey, entry);
		} else {
			implicitSessions.delete(implicitKey);
			await host.dispose();
		}
	}

	return (model, context, options) => {
		const stream = new AssistantMessageEventStream();
		const writer = new StepWriter(model, stream);
		void runStep(model, context, options, writer).catch(async error => {
			writer.fail(
				await AIError.finalize(error, {
					api: model.api,
					provider: model.provider,
					model: model.id,
					signal: options.signal,
				}),
			);
		});
		return stream;
	};
/**
 * Close and forget an implicit host once its idle deadline passes. A parked
 * tool renews that deadline until MAX_PENDING_MS, then the host is closed
 * even if the tool is still unanswered. Closing settles the held call and
 * stops the process without deleting on-disk history. A stale timer does not
 * retire a replacement session.
 */
function retireWhenIdle(key: string, entry: RetainedHost): void {
	const idleSince = (entry.idleSince ??= Date.now());
	entry.idle = setTimeout(() => {
		if (implicitSessions.get(key) !== entry) return;
		if (entry.host.hasPendingTurn && Date.now() - idleSince < MAX_PENDING_MS) {
			retireWhenIdle(key, entry);
			return;
		}
		entry.host.close();
		implicitSessions.delete(key);
	}, IDLE_MS);
	entry.idle.unref();
}

/** Streams one assistant step while retaining agy's unfinished turn across tool results. */
export const streamAntigravityCli = createAntigravityCliStream();
