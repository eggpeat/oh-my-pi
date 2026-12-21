/**
 * Host-side handler for the eval `agent()` helper.
 */
import { type } from "@oh-my-pi/omptype";
import type { Settings } from "../config/settings";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { createEvalCustomTools, describeEvalTools } from "../task/eval-tools";
import {
	buildStructuredSubagentRecoveryHint,
	invalidModelSelectorReason,
	normalizeModelSelector,
	reserveStructuredSubagentId,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentIsolationControls,
	type StructuredSubagentResult,
} from "../task/structured-subagent";
import type { AgentProgress, SingleResult, StructuredSubagentSchemaMode } from "../task/task-details";
import type { NestedRepoPatch } from "../task/task-details";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import { assertEvalSpawnBudget } from "./budget-bridge";
import type { JsStatusEvent } from "./js/shared/types";

/** Synthetic bridge name reserved for the `agent()` helper across both runtimes. */
export const EVAL_AGENT_BRIDGE_NAME = "__agent__";

const agentArgsSchema = type({
	prompt: "string>0",
	"agent?": "string>0",
	"model?": "string",
	"label?": "string",
	"schema?": "unknown",
	"schemaMode?": "'permissive' | 'strict'",
	"isolated?": "boolean",
	"apply?": "boolean",
	"merge?": "boolean",
	"tools?": "string[]",
	"+": "delete",
});

interface EvalAgentArgs {
	prompt: string;
	agent?: string;
	model?: string;
	label?: string;
	schema?: unknown;
	schemaMode?: StructuredSubagentSchemaMode;
	isolated?: boolean;
	apply?: boolean;
	merge?: boolean;
	tools?: string[];
}

export interface EvalAgentBridgeOptions {
	session: ToolSession;
	signal?: AbortSignal;
	emitStatus?: (event: JsStatusEvent) => void;
}

/** Handle returned immediately after an eval subagent job is registered. */
export interface EvalAgentHandleResult {
	id: string;
	agent: string;
}

export type EvalAgentHandleStatus = "running" | "completed" | "failed" | "cancelled";

/** Process-local state retained for one eval `agent()` handle across job-row eviction. */
export interface EvalAgentHandleEntry {
	ownerId: string;
	promise: Promise<void>;
	settled: boolean;
	status: EvalAgentHandleStatus;
	result?: Pick<EvalAgentResult, "text" | "data">;
	error?: string;
	evictionTimer?: NodeJS.Timeout;
}

const AGENT_HANDLE_RETENTION_MS = 30 * 60 * 1000;
const agentHandles = new Map<string, EvalAgentHandleEntry>();

/** Resolve a retained eval `agent()` handle by id. */
export function getEvalAgentHandle(id: string): EvalAgentHandleEntry | undefined {
	return agentHandles.get(id);
}

/** Forget every retained eval `agent()` handle owned by an agent session. */
export function releaseEvalAgentHandles(ownerId: string): void {
	for (const [id, entry] of agentHandles) {
		if (entry.ownerId !== ownerId) continue;
		clearTimeout(entry.evictionTimer);
		agentHandles.delete(id);
	}
}

export interface EvalAgentResult {
	text: string;
	/** Parsed structured data returned by the child executor. */
	data?: unknown;
	details: {
		agent: string;
		id: string;
		model?: string | string[];
		structured: boolean;
		schemaSource?: "caller" | "agent" | "session";
		schemaMode?: StructuredSubagentSchemaMode;
		schemaStatus?: "valid" | "invalid";
		isolated?: boolean;
		patchPath?: string;
		/** False when `patchPath` is an empty root diff and the work lives in `nestedPatchPaths`. */
		hasRootChanges?: boolean;
		branchName?: string;
		nestedPatches?: NestedRepoPatch[];
		/** On-disk copies of `nestedPatches`, written before the isolation workspace was removed. */
		nestedPatchPaths?: string[];
		changesApplied?: boolean | null;
		isolationSummary?: string;
	};
}

function parseAgentArgs(args: unknown, settings: Settings): EvalAgentArgs {
	const result = agentArgsSchema(args);
	if (result instanceof type.errors) {
		throw new ToolError(`agent() received invalid arguments: ${result.summary}`);
	}
	const model = normalizeModelSelector(result.model);
	const selectorProblem = invalidModelSelectorReason(model, "agent()", { settings, invocationKind: "eval" });
	if (selectorProblem) throw new ToolError(selectorProblem);
	return { ...result, model };
}

function trimToUndefined(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function buildSubagentFailureMessage(agentName: string, result: SingleResult): string {
	const abortReason = trimToUndefined(result.abortReason);
	if (result.aborted && abortReason) return abortReason;
	return (
		trimToUndefined(result.error) ??
		trimToUndefined(result.stderr) ??
		abortReason ??
		`agent() subagent '${agentName}' failed.`
	);
}

async function buildEvalAgentResult(execution: StructuredSubagentResult): Promise<EvalAgentResult> {
	const { result, policy, mergeSummary, changesApplied, artifactsDir } = execution;
	if (result.exitCode !== 0 || result.error || result.aborted) {
		const failureMessage = buildSubagentFailureMessage(policy.agentName, result)
			.replace(/<\/?system-notification>/g, "")
			.trim();
		const recoveryHint = policy.isIsolated ? await buildStructuredSubagentRecoveryHint(result, artifactsDir) : "";
		throw new ToolError(`${failureMessage}${recoveryHint}`);
	}
	if (policy.isIsolated && changesApplied === false) {
		const summary = mergeSummary.replace(/<\/?system-notification>/g, "").trim();
		const recoveryHint = await buildStructuredSubagentRecoveryHint(result, artifactsDir);
		throw new ToolError(
			`agent() isolated apply failed for ${result.id}${summary ? `: ${summary}` : ""}${recoveryHint}`,
		);
	}

	const structuredOutput = result.structuredOutput;
	const structured = structuredOutput?.source !== undefined && structuredOutput.source !== "none";
	if (structured && mergeSummary.includes("<system-notification>")) {
		const recoveryHint = await buildStructuredSubagentRecoveryHint(result, artifactsDir);
		throw new ToolError(
			`agent() isolated nested patch apply failed for ${result.id}: ${mergeSummary.replace(/<\/?system-notification>/g, "").trim()}${recoveryHint}`,
		);
	}

	const hasData = structured && structuredOutput !== undefined && Object.hasOwn(structuredOutput, "data");
	const data = structuredOutput?.data;
	const text = structured ? result.output : result.output + mergeSummary;
	const schemaSource = structuredOutput?.source === "none" ? undefined : structuredOutput?.source;
	const schemaMode = structured ? structuredOutput?.mode : undefined;
	const schemaStatus = structuredOutput?.status === "unavailable" ? undefined : structuredOutput?.status;
	const model = result.resolvedModel ?? policy.modelOverride;
	const nestedPatches = result.nestedPatches?.length ? result.nestedPatches : undefined;
	const isolationSummary = mergeSummary ? mergeSummary.trim() : undefined;
	return {
		text,
		...(hasData ? { data } : {}),
		details: {
			agent: result.agent,
			id: result.id,
			...(model !== undefined ? { model } : {}),
			structured,
			...(schemaSource !== undefined ? { schemaSource } : {}),
			...(schemaMode !== undefined ? { schemaMode } : {}),
			...(schemaStatus !== undefined ? { schemaStatus } : {}),
			...(policy.isIsolated ? { isolated: true, changesApplied } : {}),
			...(result.patchPath !== undefined ? { patchPath: result.patchPath } : {}),
			...(result.hasRootChanges !== undefined ? { hasRootChanges: result.hasRootChanges } : {}),
			...(result.branchName !== undefined ? { branchName: result.branchName } : {}),
			...(nestedPatches !== undefined ? { nestedPatches } : {}),
			...(result.nestedPatchPaths?.length ? { nestedPatchPaths: result.nestedPatchPaths } : {}),
			...(isolationSummary !== undefined ? { isolationSummary } : {}),
		},
	};
}

/** Register a background subagent and return its handle immediately. */
export async function runEvalAgent(args: unknown, options: EvalAgentBridgeOptions): Promise<EvalAgentHandleResult> {
	const parsed = parseAgentArgs(args, options.session.settings);
	assertEvalSpawnBudget(options.session);
	if (parsed.tools?.length && options.session.getPlanModeState?.()?.enabled === true) {
		throw new ToolError("Eval-defined tools are unavailable in plan mode.");
	}

	const isolation: StructuredSubagentIsolationControls | undefined =
		Object.hasOwn(parsed, "isolated") || Object.hasOwn(parsed, "apply") || Object.hasOwn(parsed, "merge")
			? {
					...(parsed.isolated !== undefined ? { requested: parsed.isolated } : {}),
					...(parsed.merge === false ? { merge: "patch" } : {}),
					...(parsed.apply !== undefined ? { apply: parsed.apply } : {}),
				}
			: undefined;
	const customTools = parsed.tools?.length
		? createEvalCustomTools(options.session, await describeEvalTools(options.session, parsed.tools, options.signal))
		: undefined;

	try {
		const policy = await resolveEffectiveSubagentPolicy({
			session: options.session,
			invocationKind: "eval",
			assignment: parsed.prompt,
			...(parsed.agent !== undefined ? { agent: parsed.agent } : {}),
			...(parsed.model !== undefined ? { perCallModel: parsed.model } : {}),
			...(Object.hasOwn(parsed, "schema") ? { outputSchema: parsed.schema } : {}),
			...(parsed.schemaMode !== undefined ? { schemaMode: parsed.schemaMode } : {}),
			...(isolation ? { isolation } : {}),
			...(customTools ? { customTools } : {}),
		});
		const manager = options.session.asyncJobManager;
		if (!manager) {
			throw new ToolError("agent() needs the session's async job manager; unavailable here");
		}
		const id = await reserveStructuredSubagentId(options.session, { label: parsed.label });
		const ownerId = options.session.getAgentId?.() ?? MAIN_AGENT_ID;
		const entry: EvalAgentHandleEntry = {
			ownerId,
			promise: Promise.resolve(),
			settled: false,
			status: "running",
		};
		let capturedResult: Pick<EvalAgentResult, "text" | "data"> | undefined;
		let capturedError: string | undefined;
		let jobSignal: AbortSignal | undefined;
		manager.register(
			"task",
			id,
			async ({ signal, reportProgress, markRunning }) => {
				jobSignal = signal;
				markRunning();
				let latestProgress: AgentProgress | undefined;
				try {
					const execution = await runStructuredSubagent({
						session: options.session,
						invocationKind: "eval",
						assignment: parsed.prompt,
						...(parsed.agent !== undefined ? { agent: parsed.agent } : {}),
						...(parsed.model !== undefined ? { perCallModel: parsed.model } : {}),
						...(Object.hasOwn(parsed, "schema") ? { outputSchema: parsed.schema } : {}),
						...(parsed.schemaMode !== undefined ? { schemaMode: parsed.schemaMode } : {}),
						identity: { id, label: parsed.label },
						...(isolation ? { isolation } : {}),
						...(customTools ? { customTools } : {}),
						retainArtifacts: true,
						keepAlive: true,
						signal,
						onProgress: progress => {
							latestProgress = progress;
							void reportProgress(`Running agent ${progress.id}...`, { progress: [progress] });
						},
					});
					const result = await buildEvalAgentResult(execution);
					capturedResult = Object.hasOwn(result, "data")
						? { text: result.text, data: result.data }
						: { text: result.text };
					await reportProgress(result.text, {
						progress: latestProgress ? [latestProgress] : [],
						evalResult: result,
					});
					return result.text;
				} catch (error) {
					capturedResult = undefined;
					const normalized = error instanceof StructuredSubagentError ? new ToolError(error.message) : error;
					capturedError = normalized instanceof Error ? normalized.message : String(normalized);
					throw normalized;
				}
			},
			{ id, agentId: id, ownerId },
		);
		const registeredJob = manager.getJob(id);
		const finalizeEntry = (): void => {
			const settledJob = manager.getJob(id);
			if (settledJob && settledJob.status !== "running") {
				entry.status = settledJob.status;
				if (settledJob.status === "completed") {
					entry.result = capturedResult ?? { text: settledJob.resultText ?? "" };
				} else if (settledJob.status === "cancelled") {
					entry.error = settledJob.errorText || settledJob.resultText || capturedError || "Agent cancelled";
				} else {
					entry.error = settledJob.errorText || capturedError || "Agent failed";
				}
			} else if (capturedResult && !jobSignal?.aborted) {
				entry.status = "completed";
				entry.result = capturedResult;
			} else if (jobSignal?.aborted) {
				entry.status = "cancelled";
				entry.error = capturedError || "Agent cancelled";
			} else {
				entry.status = "failed";
				entry.error = capturedError || "Agent failed";
			}
			entry.settled = true;
			if (agentHandles.get(id) !== entry) return;
			const timer = setTimeout(() => {
				if (agentHandles.get(id) === entry) agentHandles.delete(id);
			}, AGENT_HANDLE_RETENTION_MS);
			timer.unref?.();
			entry.evictionTimer = timer;
		};
		const previous = agentHandles.get(id);
		if (previous) clearTimeout(previous.evictionTimer);
		agentHandles.set(id, entry);
		entry.promise = registeredJob
			? registeredJob.promise.then(finalizeEntry, finalizeEntry)
			: Promise.resolve().then(finalizeEntry);
		return { id, agent: policy.agentName };
	} catch (error) {
		if (error instanceof StructuredSubagentError) throw new ToolError(error.message);
		throw error;
	}
}
