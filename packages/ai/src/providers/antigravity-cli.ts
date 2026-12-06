/**
 * Antigravity CLI provider: one stateful ACP conversation spans multiple omp
 * stream calls. An MCP request parks at each tool boundary until the next
 * stream call supplies its result. Authentication is staged into an isolated
 * agy credential directory; inference always runs through the official CLI.
 */
import * as path from "node:path";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type { Context, Model, ProviderSessionState, StreamFunction, StreamOptions } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { agyGeminiDir } from "./antigravity-cli/binary";
import { agyCredentialKey, agyCredentialVersion, stageAgyCredentials } from "./antigravity-cli/credentials";
import {
	AgyHost,
	type AgyHostOptions,
	type AgyScheduler,
	type AgyStepOptions,
	type AgyTimer,
} from "./antigravity-cli/host";
import { StepWriter } from "./antigravity-cli/step-writer";

/** Per-request settings supported by the ACP transport. */
export interface AntigravityCliOptions extends StreamOptions {
	/** Selected model's native `thought_level`. */
	reasoning?: Effort;
}

interface RetainedHost {
	host: AgyHost;
	account: string;
	idle?: NodeJS.Timeout;
}

const implicitSessions = new Map<string, RetainedHost>();
const IDLE_MS = 5 * 60_000;

/** Injectable parts of {@link AgySessionHosts}; production uses the defaults. */
export interface AgySessionHostsOptions {
	host?: AgyHostOptions;
	idleMs?: number;
	schedule?: AgyScheduler;
}

interface SessionHost {
	host: AgyHost;
	idle?: AgyTimer;
}

/**
 * The hosts one omp session runs on one Antigravity account, one per request session id.
 * Side requests (composer predictions, recaps) each send a fresh session id and release it
 * once answered, which ends that host's agy process and deletes the conversations it created.
 * A host idle for {@link IDLE_MS} stops its agy process; its next request starts agy again
 * and reloads the conversation from disk.
 */
export class AgySessionHosts implements ProviderSessionState {
	readonly #directory: string;
	readonly #hostOptions: AgyHostOptions | undefined;
	readonly #idleMs: number;
	readonly #schedule: AgyScheduler;
	readonly #hosts = new Map<string, SessionHost>();

	constructor(directory: string, options: AgySessionHostsOptions = {}) {
		this.#directory = directory;
		this.#hostOptions = options.host;
		this.#idleMs = options.idleMs ?? IDLE_MS;
		this.#schedule = options.schedule ?? scheduleUnref;
	}

	async step(
		sessionId: string,
		model: Model,
		context: Context,
		options: AgyStepOptions,
		writer: StepWriter,
	): Promise<void> {
		let entry = this.#hosts.get(sessionId);
		if (!entry) {
			entry = { host: new AgyHost(this.#directory, this.#hostOptions) };
			this.#hosts.set(sessionId, entry);
		}
		entry.idle?.cancel();
		try {
			await entry.host.step(model, context, options, writer);
		} finally {
			if (this.#hosts.get(sessionId) === entry) this.#suspendWhenIdle(entry);
		}
	}

	releaseSession(sessionId: string): void {
		const entry = this.#hosts.get(sessionId);
		if (!entry) return;
		this.#hosts.delete(sessionId);
		entry.idle?.cancel();
		void entry.host.dispose().catch(error => {
			logger.debug("Antigravity CLI side session did not dispose cleanly", { error: String(error) });
		});
	}

	close(): void {
		for (const entry of this.#hosts.values()) {
			entry.idle?.cancel();
			entry.host.close();
		}
		this.#hosts.clear();
	}

	#suspendWhenIdle(entry: SessionHost): void {
		entry.idle?.cancel();
		entry.idle = this.#schedule(this.#idleMs, () => {
			if (entry.host.hasPendingTurn) this.#suspendWhenIdle(entry);
			else entry.host.suspend();
		});
	}
}

/** An idle timer must not keep the process alive. */
function scheduleUnref(delayMs: number, callback: () => void): AgyTimer {
	const timer = setTimeout(callback, delayMs);
	timer.unref();
	return { cancel: () => clearTimeout(timer) };
}

/** Streams one assistant step while retaining agy's unfinished turn across tool results. */
export const streamAntigravityCli: StreamFunction<"antigravity-acp"> = (
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
): AssistantMessageEventStream => {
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
	const sessions = options.providerSessionState;
	const sessionId = options.sessionId ?? "default";
	if (sessions) {
		const hostsKey = `antigravity-acp:${account}`;
		const existing = sessions.get(hostsKey);
		const hosts = existing instanceof AgySessionHosts ? existing : new AgySessionHosts(directory);
		if (hosts !== existing) sessions.set(hostsKey, hosts);
		await hosts.step(sessionId, model, context, stepOptions, writer);
		return;
	}
	const key = `antigravity-acp:${account}:${sessionId}`;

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
	const host = retained?.host ?? new AgyHost(directory);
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
}

function retireWhenIdle(key: string, entry: RetainedHost): void {
	entry.idle = setTimeout(() => {
		if (implicitSessions.get(key) !== entry) return;
		if (entry.host.hasPendingTurn) {
			retireWhenIdle(key, entry);
			return;
		}
		entry.host.close();
		implicitSessions.delete(key);
	}, IDLE_MS);
	entry.idle.unref();
}
