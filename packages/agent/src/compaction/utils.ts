/**
 * Shared utilities for compaction and branch summarization.
 */

import type { Message, TextContent, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type Dialect, getDialectDefinition } from "@oh-my-pi/pi-ai/dialect";
import { escapeHarmonyControlTokens } from "@oh-my-pi/pi-ai/utils/harmony-leak";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import { isAlternateFormReadSelector, prompt, splitPathAndSel, stringifyJson } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { AgentMessage } from "../types";
import type { SessionEntry } from "./entries";
import { getMessageFromEntry } from "./messages";
import summarizationSystemPrompt from "./prompts/summarization-system.md" with { type: "text" };

/** @deprecated Import these from `@oh-my-pi/snapcompact`. */
export {
	computeFileLists,
	createFileOps,
	type FileOperations,
	isUrlSchemePath,
	upsertFileOperations,
} from "@oh-my-pi/snapcompact";

/** @deprecated Use `upsertFileOperations("", readFiles, modifiedFiles, readSet)` from `@oh-my-pi/snapcompact`. */
export function formatFileOperations(
	readFiles: string[],
	modifiedFiles: string[],
	readSet?: ReadonlySet<string>,
): string {
	return snapcompact.upsertFileOperations("", readFiles, modifiedFiles, readSet);
}

/** Error text for a summarization call that hit its output limit (`stopReason: "length"`): partial text is never used. */
export function incompleteOutputError(prefix: string): string {
	return `${prefix}: model output ended incomplete (stopReason: length)`;
}

// Read-tool selector grammar is shared with the read tool's own splitter via
// `@oh-my-pi/pi-utils/read-selector`, so a tail (`:-60`), image (`:img`), or
// per-chunk-raw (`:1-3:raw,9:raw`) selector peels here exactly as it did at read
// time. Compaction never probes the filesystem: a real file named `notes.txt:-60`
// stays ambiguous to the splitter, which is why the read tool records its
// resolved target in `ReadToolDetails.readTarget` for these callers.

/**
 * The target a read result says it actually read — recorded by the read tool so
 * pruning keys and file lists can name the resolved file instead of re-parsing
 * the call's `path` argument (a literal `notes.txt:-60` file, a suffix-glob
 * match, an archive member, or a PDF page member all record here). `path` is
 * the resolved file as a display path (member specs included); `sel` is the
 * selector the read applied to it.
 */
export interface ResolvedReadTarget {
	/** Resolved file identity: display path plus member specs (archive member, PDF page). */
	path: string;
	/** Absolute identity of the same file, when recorded: `file://` URL or absolute path, member specs included. */
	location?: string;
	/** Selector the read applied (`50-200`, `raw`, `img`, a video frame), absent for whole reads. */
	sel?: string;
	/** `range` supersede buckets under the base path; `alt` (raw/conflicts/img/other views) beside it. */
	kind?: "range" | "alt";
	/** A `?q=` image question the read answered; part of the result's identity, not the file's. */
	question?: string;
	/** The resolved path is a real filename: never rewrite or strip part of it. */
	verbatim?: boolean;
}

/** Read `toolResult.details` only as much as this package needs (never typed across packages). */
function readResultDetails(result: ToolResultMessage | undefined): Record<string, unknown> | undefined {
	const details = result?.details;
	return typeof details === "object" && details !== null ? (details as Record<string, unknown>) : undefined;
}

/** Whether a recorded read source is remote — a server resource or web page, not a local file. */
export function isRemoteReadResult(result: ToolResultMessage | undefined): boolean {
	const source = readResultDetails(result)?.meta;
	if (typeof source !== "object" || source === null) return false;
	const src = (source as Record<string, unknown>).source;
	if (typeof src !== "object" || src === null) return false;
	const type = (src as Record<string, unknown>).type;
	return type === "internal" || type === "url";
}

/**
 * Recover the file identity of one read call+result pair. Priority: the
 * read-recorded {@link ResolvedReadTarget}, then a recorded `suffixResolution`
 * recombined with the asked-for remainder (old sessions), then the `path`
 * argument split with the shared selector grammar. `location`, when the read
 * recorded it, is the absolute identity two reads must share to supersede.
 */
export function resolveReadTarget(argsPath: string, result: ToolResultMessage | undefined): ResolvedReadTarget {
	const details = readResultDetails(result);
	// Older read results say where the file came from in `meta.source`; it is
	// the only record of which file a selector-shaped argument named.
	const source = readSourcePath(details);
	const recorded = details?.readTarget;
	if (typeof recorded === "object" && recorded !== null) {
		const target = recorded as Record<string, unknown>;
		if (typeof target.path === "string") {
			return {
				path: target.path,
				location: typeof target.location === "string" && target.location.length > 0 ? target.location : undefined,
				sel: typeof target.sel === "string" ? target.sel : undefined,
				kind: target.kind === "range" || target.kind === "alt" ? target.kind : undefined,
				question: typeof target.question === "string" ? target.question : undefined,
			};
		}
	}
	// A recorded unique-suffix redirect: rebuild the resolved path as `to` plus
	// whatever member/selector/query text followed `from` in the asked path. The
	// matched filename is replaced whole; the remainder keeps its own selector,
	// so `a.ts:5-9` and `a.ts:80-90` stay distinct reads of the matched file.
	const resolution = details?.suffixResolution;
	if (typeof resolution === "object" && resolution !== null) {
		const { from, to } = resolution as Record<string, unknown>;
		if (typeof from === "string" && typeof to === "string" && argsPath.startsWith(from)) {
			const rest = argsPath.slice(from.length);
			const restSplit = rest.length === 0 ? { path: "x" } : splitReadSelector(`x${rest}`);
			// Only the matched filename is replaced. Whatever followed it in the
			// asked path (a selector, an archive member, both) stays with the file:
			// `a.ts:5-9` and `a.ts:80-90` are two reads of one matched file, and a
			// member spec keeps its own trailing selector.
			const memberPath = restSplit.path === "x" ? "" : restSplit.path.slice(1);
			const sel = restSplit.sel;
			return {
				path: `${to}${memberPath}`,
				...(sel === undefined ? {} : { sel, kind: selectorKind(sel) }),
				verbatim: true,
			};
		}
	}
	// Old sessions recorded no target: a real file named `notes.txt:-60` shows up in
	// `meta.source` as that exact filename, so an unpeelable argument tail means
	// the whole recorded source — not the selector-split path — is the file.
	const argSplit = splitReadSelector(argsPath);
	if (argSplit.sel !== undefined && source !== undefined) {
		const from = stripLeadingAt(source);
		if (from === argsPath) return { path: from, verbatim: true };
		// The rewrite may have normalized the selector text (`a:1-30,:-30` reads as
		// `a:1-30,-30`), so compare the saved file with the pre-rewrite spelling too.
		const rewritten = splitReadSelector(from);
		if (rewritten.sel !== undefined && (rewritten.sel === argSplit.sel || from.startsWith(`${argSplit.path}:`))) {
			return { path: from, verbatim: true };
		}
	}
	// The asked `?q=` question stayed on the argument path for unrecorded reads;
	// it is part of the answer's identity, not the file's.
	const queryIndex = argSplit.path.indexOf("?");
	if (queryIndex > 0 && argSplit.path.slice(queryIndex).startsWith("?q=")) {
		const question = argSplit.path.slice(queryIndex + 3);
		if (question) {
			return {
				path: argSplit.path.slice(0, queryIndex),
				sel: argSplit.sel,
				kind: selectorKind(argSplit.sel),
				question,
			};
		}
	}
	return { path: argSplit.path, sel: argSplit.sel, kind: selectorKind(argSplit.sel) };
}

/** `range` for line and tail slices; `alt` for raw, conflicts, img, and other views. */
function selectorKind(sel: string | undefined): ResolvedReadTarget["kind"] {
	if (sel === undefined) return undefined;
	return isAlternateFormReadSelector(sel) ? "alt" : "range";
}

/** The `path` a read result recorded as its source, when it is a local file. */
function readSourcePath(details: Record<string, unknown> | undefined): string | undefined {
	const meta = details?.meta;
	if (typeof meta !== "object" || meta === null) return undefined;
	const source = (meta as Record<string, unknown>).source;
	if (typeof source !== "object" || source === null) return undefined;
	const { type, value } = source as Record<string, unknown>;
	return type === "path" && typeof value === "string" ? value : undefined;
}

/** Older results carry `@`-prefixed read targets; the file itself has no `@`. */
function stripLeadingAt(filePath: string): string {
	return filePath.startsWith("@") ? filePath.slice(1) : filePath;
}

/** Strip a read result's `?q=` image question off a recorded target path. */
function stripImageQuestion(path: string): string {
	const queryIndex = path.indexOf("?");
	return queryIndex > 0 && path.slice(queryIndex).startsWith("?q=") ? path.slice(0, queryIndex) : path;
}

/** Recorded per-part display labels of a `;`/`,` list read, aligned entries only. */
export function listReadTargets(result: ToolResultMessage | undefined): string[] | undefined {
	const targets = readResultDetails(result)?.displayReadTargets;
	return Array.isArray(targets) ? targets.filter((entry): entry is string => typeof entry === "string") : undefined;
}

/**
 * Recorded per-part FILES of a `;`/`,` list read, aligned by index: each part's
 * resolved file without its selector, so a list read of `a.ts:-5;b.ts:2`
 * names `a.ts` and `b.ts` rather than its display labels. Local parts only.
 */
export function listReadFiles(result: ToolResultMessage | undefined): string[] | undefined {
	const targets = readResultDetails(result)?.displayReadTargets;
	if (!Array.isArray(targets)) return undefined;
	return targets.flatMap((entry): string[] => {
		if (typeof entry !== "string") return [];
		const file = splitReadSelector(entry).path;
		return [file];
	});
}

/**
 * Recorded per-part read VIEWS of a `;`/`,` list read: each part's absolute
 * file (when recorded) with the selector it applied, so cleanup compares a
 * grouped read against exactly the same files and views.
 */
export function listReadViews(
	result: ToolResultMessage | undefined,
): Array<{ path: string; sel?: string }> | undefined {
	const details = readResultDetails(result);
	const targets = details?.displayReadTargets;
	if (!Array.isArray(targets)) return undefined;
	const locations = details?.displayReadTargetLocations;
	return targets.flatMap((entry, index): Array<{ path: string; sel?: string }> => {
		if (typeof entry !== "string") return [];
		const located = Array.isArray(locations) ? locations[index] : undefined;
		const label = splitReadSelector(entry);
		const path = typeof located === "string" && located.length > 0 ? located : label.path;
		return [label.sel === undefined ? { path } : { path, sel: label.sel }];
	});
}

/**
 * Split a read-tool path into its base path and trailing selector. Re-exports
 * the read tool's own splitter so file lists and supersede keys peel exactly
 * what the tool peeled: line ranges, tails, `raw`, `conflicts`, `img`, and
 * per-chunk-raw lists.
 */
export const splitReadSelector = splitPathAndSel;

/**
 * Strip a trailing read-tool selector (`:50-200`, `:raw`, `:-60`, `:img`,
 * `:1-50:raw`, `:conflicts`, …) so the same file read with different line
 * ranges dedupes to one `<files>` entry and matches its write/edit path when
 * computing Read/Write/RW markers.
 */
export function stripReadSelector(path: string): string {
	return splitReadSelector(path).path;
}

/**
 * Stateful pairing of read calls with their results so each recorded target is
 * attributed to the call that produced it. A tool-call id can repeat across a
 * summarized range (or within forked branches), and a result belongs to the
 * call of its OWN turn: once a later assistant turn starts, calls still waiting
 * from an earlier turn will never receive a result and are recorded from their
 * arguments. Backward iteration (branch summarization walks newest → oldest,
 * then replays the visited messages oldest → newest) is handled by matching a
 * call against the result LATEST-seen for its id — the one nearest the call.
 */
class FileOpsExtractor {
	readonly #fileOps: snapcompact.FileOperations;
	// Per tool-call id: read calls waiting for their result, in visit order.
	readonly #pendingCalls = new Map<string, Array<Record<string, unknown>>>();
	// Per tool-call id: read results waiting for their call, in visit order.
	readonly #pendingResults = new Map<string, ToolResultMessage[]>();

	constructor(fileOps: snapcompact.FileOperations) {
		this.#fileOps = fileOps;
	}

	add(message: AgentMessage): void {
		if (message.role === "assistant") {
			this.#addAssistant(message);
		} else if (message.role === "toolResult") {
			this.#addToolResult(message);
		}
	}

	#addAssistant(message: AgentMessage): void {
		if (!("content" in message) || !Array.isArray(message.content)) return;
		// A new turn starts: unanswered calls from the previous one never get a result.
		this.#flushUnansweredCalls();
		for (const block of message.content) {
			if (typeof block !== "object" || block === null) continue;
			if (!("type" in block) || block.type !== "toolCall") continue;
			if (!("arguments" in block) || !("name" in block) || !("id" in block)) continue;

			const args = block.arguments as Record<string, unknown> | undefined;
			if (!args) continue;
			const path = typeof args.path === "string" ? args.path : undefined;
			if (!path) continue;

			// Internal URIs (conflict://, local://, history://, …) and
			// web URLs are not re-groundable files — keep them out of `<files>`.
			if (snapcompact.isUrlSchemePath(path)) continue;

			// One spelling per file: the read tool resolves `./src/a.ts` to
			// `src/a.ts`, while edit and write keep the argument verbatim. Without
			// this the summary shows separate Read and Write rows instead of RW.
			const key = pathFormKey(path);
			switch (block.name) {
				case "read": {
					// A queued result wins its own call's slot; without one the call
					// waits for the result of this turn.
					const results = this.#pendingResults.get(block.id as string);
					if (results !== undefined && results.length > 0) {
						this.#recordRead(path, results.pop()!);
						if (results.length === 0) this.#pendingResults.delete(block.id as string);
					} else {
						const pending = this.#pendingCalls.get(block.id as string) ?? [];
						pending.push(args);
						this.#pendingCalls.set(block.id as string, pending);
					}
					break;
				}
				case "write":
					this.#fileOps.written.add(key);
					break;
				case "edit":
					this.#fileOps.edited.add(key);
					break;
			}
		}
	}

	#addToolResult(message: ToolResultMessage): void {
		if (message.toolName !== "read") return;
		const calls = this.#pendingCalls.get(message.toolCallId);
		if (calls !== undefined && calls.length > 0) {
			const args = calls.shift()!;
			if (calls.length === 0) this.#pendingCalls.delete(message.toolCallId);
			this.#recordRead(typeof args.path === "string" ? args.path : "", message);
		} else {
			// A result seen before its call (a repeated id, or a reversed walk) waits.
			const pending = this.#pendingResults.get(message.toolCallId) ?? [];
			pending.push(message);
			this.#pendingResults.set(message.toolCallId, pending);
		}
	}

	/** One read call/result pair: the recorded target wins; server resources and web pages never count. */
	#recordRead(argsPath: string, result: ToolResultMessage): void {
		if (isRemoteReadResult(result)) return;
		const parts = listReadFiles(result);
		if (parts !== undefined) {
			// A `;`/`,` list read names each part's resolved file. A part that is a
			// server resource or web page drops out; the local parts stay.
			for (const part of parts) {
				if (!snapcompact.isUrlSchemePath(part)) this.#fileOps.read.add(pathFormKey(part));
			}
			return;
		}
		const target = resolveReadTarget(argsPath, result);
		if (snapcompact.isUrlSchemePath(target.path)) return;
		// The resolved path is the file's identity: a recorded name keeps every
		// character (`notes?q=draft` is a file), and a suffix match keeps the
		// selector it applied, so two ranges of one file stay distinct.
		this.#fileOps.read.add(pathFormKey(target.path));
	}

	/** Calls still waiting when their turn ended keep argument-derived tracking, as before. */
	#flushUnansweredCalls(): void {
		if (this.#pendingCalls.size === 0) return;
		for (const args of [...this.#pendingCalls.values()].flat()) {
			const path = typeof args.path === "string" ? args.path : "";
			if (!path) continue;
			const stripped = stripImageQuestion(stripReadSelector(path));
			if (!snapcompact.isUrlSchemePath(stripped)) this.#fileOps.read.add(pathFormKey(stripped));
		}
		this.#pendingCalls.clear();
	}

	/** End of input: unanswered calls, and results whose calls were never visited. */
	flush(): void {
		this.#flushUnansweredCalls();
		for (const results of this.#pendingResults.values()) {
			for (const result of results) this.#recordRead("", result);
		}
		this.#pendingResults.clear();
	}
}

/** One spelling of a path for comparing the read, write, and edit sets (`./src/a.ts` vs `src/a.ts`). */
export function pathFormKey(filePath: string): string {
	let key = filePath;
	while (key.startsWith("./")) key = key.slice(2);
	return key;
}

/**
 * The messages of `entries[start, end)` that carry one, oldest first — what a
 * forward pairing pass consumes without materializing a second array.
 */
export function* forwardMessages(entries: readonly SessionEntry[], start: number): Generator<AgentMessage> {
	for (let i = Math.max(0, start); i < entries.length; i++) {
		const message = getMessageFromEntry(entries[i]);
		if (message) yield message;
	}
}

/**
 * Extract file operations from tool calls (and the results pairing their read
 * targets) across messages. Message order does not matter: every call is
 * matched with the result nearest to it in the visited sequence.
 */
export function extractFileOpsFromMessages(
	messages: Iterable<AgentMessage>,
	fileOps: snapcompact.FileOperations,
): void {
	const extractor = new FileOpsExtractor(fileOps);
	for (const message of messages) extractor.add(message);
	extractor.flush();
}

/** Extract file operations from tool calls in a single message. */
export function extractFileOpsFromMessage(message: AgentMessage, fileOps: snapcompact.FileOperations): void {
	extractFileOpsFromMessages([message], fileOps);
}

/**
 * Whether a selector shows the file in a form other than its plain lines.
 * Re-exported here because compaction consumers imported it from this package
 * before the grammar moved to `@oh-my-pi/pi-utils/read-selector`.
 */
export { isAlternateFormReadSelector } from "@oh-my-pi/pi-utils";

// ============================================================================
// Message Serialization
// ============================================================================

/** Maximum characters for a tool result in serialized summaries. */
const TOOL_RESULT_MAX_CHARS = 2000;

/**
 * Truncate tool results to the same representation used in summarization prompts.
 */
/** A tool result's text as the summarizer sees it: text blocks joined and truncated; "" when it has none. */
export function toolResultSummaryText(content: readonly (TextContent | { type: string })[]): string {
	const text = joinTextContent(content, "");
	return text ? truncateToolResultForSummary(text) : "";
}

/** Adds the files a previous pi-generated summary recorded (read and modified) to `fileOps`, for cumulative tracking. */
export function addSummaryFileOps(
	fileOps: snapcompact.FileOperations,
	details: { readFiles: readonly string[]; modifiedFiles: readonly string[]; readFilesResolved?: boolean },
): void {
	if (Array.isArray(details.readFiles)) {
		// Entries written before `readFilesResolved` carry call-argument paths
		// (selector-bearing); resolved entries are already in final form.
		const toFile = details.readFilesResolved === true ? (f: string) => f : stripReadSelector;
		for (const f of details.readFiles) fileOps.read.add(toFile(f));
	}
	if (Array.isArray(details.modifiedFiles)) {
		for (const f of details.modifiedFiles) fileOps.edited.add(f);
	}
}

export function truncateToolResultForSummary(text: string): string {
	if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
	const truncatedChars = text.length - TOOL_RESULT_MAX_CHARS;
	return `${text.slice(0, TOOL_RESULT_MAX_CHARS)}\n\n[... ${truncatedChars} more characters truncated]`;
}

const SUMMARY_BOUNDARY_TAG_RE = /<\s*\/?\s*(?:conversation|previous-summary)\s*>/gi;

/** Keep untrusted summary input from closing or impersonating harness-owned boundaries. */
export function escapeSummaryBoundaryTags(text: string): string {
	return text.replace(SUMMARY_BOUNDARY_TAG_RE, tag => `&lt;${tag.slice(1)}`);
}

/**
 * Serialize LLM messages as plain summary input without provider control tokens.
 * `dropThinking` is the summarizer's resolved `classifier-cot-extraction` policy.
 */
export function serializeConversationForSummary(messages: Message[], dialect?: Dialect, dropThinking = false): string {
	const conversation = serializeConversation(messages, dialect, dropThinking);
	const escaped = dialect === "harmony" ? escapeHarmonyControlTokens(conversation) : conversation;
	return escapeSummaryBoundaryTags(escaped);
}

/**
 * Serialize LLM messages to transcript text.
 * Call convertToLlm() first to handle custom message types.
 * `dropThinking` omits assistant reasoning from dialect transcripts: set it from
 * the reader's resolved `classifier-cot-extraction` catalog policy (Claude's
 * classifier refuses inputs that reproduce the model's own reasoning as text,
 * "reasoning_extraction"). Reasoning is ephemeral and low-signal for a summary.
 */
export function serializeConversation(messages: Message[], dialect?: Dialect, dropThinking = false): string {
	// Tool results flagged contextually useless (and their paired calls) are
	// dropped from the serialized text: the source region is discarded after
	// summarization anyway, so excluding them costs nothing and keeps garbage
	// out of the summary input.
	const uselessCallIds = new Set<string>();
	for (const msg of messages) {
		if (msg.role === "toolResult" && msg.useless === true && msg.isError !== true) {
			uselessCallIds.add(msg.toolCallId);
		}
	}
	if (dialect) {
		const processed: Message[] = [];
		for (const msg of messages) {
			if (msg.role === "assistant") {
				const content = msg.content.filter(
					block =>
						(block.type !== "toolCall" || !uselessCallIds.has(block.id)) &&
						(!dropThinking || block.type !== "thinking"),
				);
				if (content.length > 0) processed.push(content.length === msg.content.length ? msg : { ...msg, content });
				continue;
			}
			if (msg.role === "toolResult") {
				if (uselessCallIds.has(msg.toolCallId)) continue;
				const text = toolResultSummaryText(msg.content);
				if (!text) continue;
				processed.push({ ...msg, content: [{ type: "text", text }] });
				continue;
			}
			processed.push(msg);
		}
		return getDialectDefinition(dialect).renderTranscript(processed);
	}

	const parts: string[] = [];
	for (const msg of messages) {
		if (msg.role === "user") {
			const content = typeof msg.content === "string" ? msg.content : joinTextContent(msg.content, "");
			if (content) parts.push(`[User]: ${content}`);
		} else if (msg.role === "assistant") {
			const textParts: string[] = [];
			const thinkingParts: string[] = [];
			const toolCalls: ToolCall[] = [];

			for (const block of msg.content) {
				if (block.type === "text") {
					textParts.push(block.text);
				} else if (block.type === "thinking") {
					thinkingParts.push(block.thinking);
				} else if (block.type === "toolCall") {
					if (uselessCallIds.has(block.id)) continue;
					toolCalls.push(block);
				}
			}

			if (thinkingParts.length > 0) {
				parts.push(`[Think]: ${thinkingParts.join("\n")}`);
			}
			if (textParts.length > 0) {
				parts.push(`[Assistant]: ${textParts.join("\n")}`);
			}
			if (toolCalls.length > 0) {
				parts.push(`[Tool Call]: ${renderToolCalls(toolCalls)}`);
			}
		} else if (msg.role === "toolResult") {
			if (uselessCallIds.has(msg.toolCallId)) continue;
			const text = toolResultSummaryText(msg.content);
			if (text) parts.push(`[Tool Result]: ${text}`);
		}
	}

	return parts.join("\n\n");
}

/**
 * Render an assistant turn's tool calls as a compact `name(args)` list for the
 * legacy serializer.
 */
function renderToolCalls(calls: ToolCall[]): string {
	return calls
		.map(call => {
			const argsStr = Object.entries(call.arguments as Record<string, unknown>)
				.map(([k, v]) => `${k}=${stringifyJson(v) ?? "null"}`)
				.join(", ");
			return `${call.name}(${argsStr})`;
		})
		.join("; ");
}

// ============================================================================
// Summarization System Prompt
// ============================================================================

export const SUMMARIZATION_SYSTEM_PROMPT = prompt.render(summarizationSystemPrompt);
