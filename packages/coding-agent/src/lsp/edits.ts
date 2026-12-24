import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEexist, isEnoent, logger, pathIsWithinLexical } from "@oh-my-pi/pi-utils";
import { type FileSnapshot, readSnapshot } from "../commit/selective/journal";
import { formatPathRelativeToCwd, resolveSyscallTarget } from "../tools/path-utils";
import type { FileChangeReport } from "../tools/registry";
import { ToolError } from "../tools/tool-errors";
import type {
	CreateFile,
	DeleteFile,
	Position,
	Range,
	RenameFile,
	TextDocumentEdit,
	TextEdit,
	WorkspaceEdit,
} from "./types";
import { uriToFile } from "./uri";
import { readTextFromDisk } from "./utils";

// =============================================================================
// Text Edit Application
// =============================================================================

/**
 * Apply text edits to a string in-memory.
 * Edits are applied in reverse order (bottom-to-top) to preserve line/character indices.
 */
export function applyTextEditsToString(content: string, edits: TextEdit[]): string {
	const lines = content.split("\n");
	const sortedEdits = sortAndValidateTextEdits(edits);

	for (const edit of sortedEdits) {
		const { start, end } = edit.range;

		// Single-line edit: replace substring within same line
		if (start.line === end.line) {
			const line = lines[start.line] || "";
			lines[start.line] = line.slice(0, start.character) + edit.newText + line.slice(end.character);
		} else {
			// Multi-line edit: splice across multiple lines
			const startLine = lines[start.line] || "";
			const endLine = lines[end.line] || "";
			const newContent = startLine.slice(0, start.character) + edit.newText + endLine.slice(end.character);
			lines.splice(start.line, end.line - start.line + 1, ...newContent.split("\n"));
		}
	}

	return lines.join("\n");
}

export function comparePosition(a: Position, b: Position): number {
	return a.line === b.line ? a.character - b.character : a.line - b.line;
}
export function positionsEqual(a: Position, b: Position): boolean {
	return a.line === b.line && a.character === b.character;
}

function rangesEqual(a: Range, b: Range): boolean {
	return positionsEqual(a.start, b.start) && positionsEqual(a.end, b.end);
}

export function isEmptyRange(range: Range): boolean {
	return positionsEqual(range.start, range.end);
}

function formatRange(range: Range): string {
	return `${range.start.line + 1}:${range.start.character + 1}-${range.end.line + 1}:${range.end.character + 1}`;
}

/** True when two ranges overlap (share any position other than a touching boundary). */
export function rangesOverlap(a: Range, b: Range): boolean {
	return comparePosition(a.start, b.end) < 0 && comparePosition(b.start, a.end) < 0;
}

/**
 * Sort edits bottom-to-top for in-place application and reject overlaps.
 * Equal start positions tiebreak by original array index descending so that,
 * applied bottom-up, inserts at the same position land in array order
 * (LSP spec: the order of edits in the array defines the order in the result).
 * Byte-identical non-empty range edits are idempotent, so duplicate server
 * output is collapsed before overlap validation.
 */
function rejectSnippetTextEdits(edits: TextEdit[]): void {
	for (const edit of edits) {
		if ("insertTextFormat" in edit && edit.insertTextFormat === 2) {
			throw new ToolError("snippet-formatted LSP edits are unsupported");
		}
	}
}

export function sortAndValidateTextEdits(edits: TextEdit[]): TextEdit[] {
	rejectSnippetTextEdits(edits);
	const sorted = edits
		.map((edit, index) => ({ edit, index }))
		.sort((a, b) => {
			if (a.edit.range.start.line !== b.edit.range.start.line) {
				return b.edit.range.start.line - a.edit.range.start.line;
			}
			if (a.edit.range.start.character !== b.edit.range.start.character) {
				return b.edit.range.start.character - a.edit.range.start.character;
			}
			return b.index - a.index;
		})
		.map(entry => entry.edit);
	const unique: TextEdit[] = [];
	for (const edit of sorted) {
		const prev = unique[unique.length - 1];
		if (prev && !isEmptyRange(edit.range) && rangesEqual(prev.range, edit.range) && prev.newText === edit.newText) {
			continue;
		}
		unique.push(edit);
	}

	// Detect overlapping ranges: in reverse-sorted order, each edit's start
	// must be >= the next edit's end. If not, the edits would clobber each other
	// once applied bottom-up.
	for (let i = 0; i < unique.length - 1; i++) {
		const later = unique[i].range;
		const earlier = unique[i + 1].range;
		if (comparePosition(earlier.end, later.start) > 0) {
			throw new ToolError(
				`overlapping LSP edits: ${formatRange(earlier)} conflicts with ${formatRange(later)}; LSP produced inconsistent edits`,
			);
		}
	}

	return unique;
}

/**
 * Flatten a WorkspaceEdit's text edits into a Map<uri, TextEdit[]>.
 * Resource operations (create/rename/delete) are ignored — callers handle them separately.
 */
export function flattenWorkspaceTextEdits(edit: WorkspaceEdit): Map<string, TextEdit[]> {
	const out = new Map<string, TextEdit[]>();
	const push = (uri: string, edits: TextEdit[]) => {
		if (edits.length === 0) return;
		const prev = out.get(uri);
		if (prev) prev.push(...edits);
		else out.set(uri, [...edits]);
	};
	if (edit.changes) {
		const changes = edit.changes;
		for (const uri in changes) push(uri, changes[uri]);
	}
	if (edit.documentChanges) {
		for (const change of edit.documentChanges) {
			if ("textDocument" in change && change.textDocument && "edits" in change && change.edits) {
				const tdc = change as TextDocumentEdit;
				const textEdits = tdc.edits.filter((e): e is TextEdit => "range" in e && "newText" in e);
				push(tdc.textDocument.uri, textEdits);
			}
		}
	}
	return out;
}

/**
 * Apply text edits to a file and return the text written.
 * Edits are applied in reverse order (bottom-to-top) to preserve line/character indices.
 */
export async function applyTextEdits(filePath: string, edits: TextEdit[]): Promise<string> {
	const content = await readTextFromDisk(filePath);
	const result = applyTextEditsToString(content, edits);
	await Bun.write(filePath, result);
	return result;
}

/** A reference file and the text edits a rename computed for it. */
export interface RenameReferenceEdit {
	filePath: string;
	edits: TextEdit[];
}

/**
 * Apply a rename's reference edits and then move `source` → `dest` as one unit.
 *
 * The reference edits (import/usage rewrites in other files) must be written
 * before the move so their positions match the pre-move file contents, but a
 * failed move must not leave those files half-rewritten: each edited file is
 * snapshotted first, and if `mkdir`/`rename` throws, every snapshot is restored
 * before the error propagates. A failed move therefore leaves the source,
 * destination, and every reference file exactly as they were.
 *
 * `recordFileChange` receives the edits and the move once both are on disk; a rolled-back rename reports nothing.
 *
 * @throws the original `mkdir`/`rename` error, after rolling back the edits.
 */
export async function applyEditsThenRename(
	references: RenameReferenceEdit[],
	source: string,
	dest: string,
	recordFileChange?: RecordFileChange,
): Promise<void> {
	const backups: Array<{ filePath: string; original: string }> = [];
	const edited: FileChangeReport[] = [];
	for (const { filePath, edits } of references) {
		backups.push({ filePath, original: await readTextFromDisk(filePath) });
		await applyJournaledTextEdits(filePath, edits, recordFileChange && (change => edited.push(change)));
	}
	const moved = recordFileChange ? await snapshotFiles(source) : [];
	try {
		await fs.mkdir(path.dirname(dest), { recursive: true });
		await fs.rename(source, dest);
	} catch (err) {
		await Promise.all(backups.map(({ filePath, original }) => Bun.write(filePath, original)));
		throw err;
	}
	if (recordFileChange) {
		for (const change of edited) recordFileChange(change);
		journalMove(moved, source, dest, [], recordFileChange);
	}
}

// =============================================================================
// Workspace Edit Application
// =============================================================================

interface PendingTextEdit {
	uri: string;
	key: string;
	/** Canonical target plus every supplied/resolved path traversed to reach it. */
	paths: Set<string>;
	edits: TextEdit[];
}

function normalizeTargetPath(filePath: string): string {
	return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

async function canonicalFileKey(uri: string): Promise<string> {
	if (!uri.startsWith("file://")) return uri;
	const filePath = uriToFile(uri);
	const resolved = (await resolveSyscallTarget(filePath, true)) ?? path.resolve(filePath);
	return normalizeTargetPath(resolved);
}

/** Resolve symlinked ancestors without following the final component (matches unlink/rename). */
async function resolveNoFollowPath(uri: string): Promise<string> {
	if (!uri.startsWith("file://")) return uri;
	const filePath = uriToFile(uri);
	const resolved = (await resolveSyscallTarget(filePath, false)) ?? path.resolve(filePath);
	return normalizeTargetPath(resolved);
}

/**
 * Resolve a text edit's live canonical target key and, when resource ops are present,
 * every path traversed to reach it (so moving or deleting a folder containing a link
 * flushes edits addressed through that link first).
 */
async function resolveEditTarget(uri: string, trackPaths: boolean): Promise<{ key: string; paths: Set<string> }> {
	if (!uri.startsWith("file://")) return { key: uri, paths: new Set([uri]) };
	const filePath = path.resolve(uriToFile(uri));
	const followResolved = (await resolveSyscallTarget(filePath, true)) ?? filePath;
	const key = normalizeTargetPath(followResolved);
	if (!trackPaths) return { key, paths: new Set([key]) };
	const paths = new Set<string>([key, normalizeTargetPath(filePath)]);
	let cur = filePath;
	for (;;) {
		const noFollow = await resolveSyscallTarget(cur, false);
		if (noFollow !== null) paths.add(normalizeTargetPath(noFollow));
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return { key, paths };
}

/** One filesystem mutation actually performed by {@link applyWorkspaceEdit}. */
export type ExecutedWorkspaceChange =
	| { kind: "edit"; uri: string }
	| { kind: "create"; uri: string }
	| { kind: "rename"; oldUri: string; newUri: string }
	| { kind: "delete"; uri: string };

/** Observers of the writes {@link applyWorkspaceEdit} performs. */
export interface WorkspaceEditHooks {
	/** Fires after each filesystem mutation, including those of an edit that later throws. */
	onExecuted?: (change: ExecutedWorkspaceChange) => void;
	/**
	 * Journals the contents of each file an operation changed, before and after it (`tool: "lsp"`), so
	 * `commit.draft()` attributes the change to the calling agent. A move is a deletion and a creation.
	 */
	recordFileChange?: RecordFileChange;
}

/** The session's journal hook, `ToolSession.recordFileChange`. */
export type RecordFileChange = (change: FileChangeReport) => void;

/** Apply `edits` to `filePath`, reporting the write through `recordFileChange` when given. */
async function applyJournaledTextEdits(
	filePath: string,
	edits: TextEdit[],
	recordFileChange: RecordFileChange | undefined,
): Promise<void> {
	const before = recordFileChange && (await readSnapshot(filePath));
	const after = await applyTextEdits(filePath, edits);
	if (before) recordFileChange?.({ path: filePath, tool: "lsp", before: before.text, after });
}

interface FileContents extends FileSnapshot {
	path: string;
}

/** Contents of the regular files at or below `root`. Symlinks and what cannot be read go unjournaled. */
async function snapshotFiles(root: string): Promise<FileContents[]> {
	let files: string[];
	try {
		const stat = await fs.lstat(root);
		if (stat.isDirectory()) {
			const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
			files = entries.filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
		} else {
			files = stat.isFile() ? [root] : [];
		}
	} catch {
		return [];
	}
	const contents: FileContents[] = [];
	for (const file of files) {
		const snapshot = await readSnapshot(file);
		if (snapshot) contents.push({ path: file, text: snapshot.text });
	}
	return contents;
}

function journalDelete(files: readonly FileContents[], recordFileChange: RecordFileChange): void {
	for (const file of files) recordFileChange({ path: file.path, tool: "lsp", before: file.text, after: null });
}

/** Report the move of `source`, holding `moved`, to `dest`, where it replaced `overwritten`. */
function journalMove(
	moved: readonly FileContents[],
	source: string,
	dest: string,
	overwritten: readonly FileContents[],
	recordFileChange: RecordFileChange,
): void {
	journalDelete(moved, recordFileChange);
	const replaced = new Map(overwritten.map(file => [file.path, file]));
	for (const file of moved) {
		const target = path.join(dest, path.relative(source, file.path));
		recordFileChange({ path: target, tool: "lsp", before: replaced.get(target)?.text ?? null, after: file.text });
		replaced.delete(target);
	}
	journalDelete([...replaced.values()], recordFileChange);
}

/** What {@link applyWorkspaceEdit} did: human-readable summaries plus the ops that really ran. */
export interface WorkspaceEditResult {
	applied: string[];
	/** Ops that mutated the filesystem — skipped `ignoreIfExists`/`ignoreIfNotExists` ops are excluded. */
	executed: ExecutedWorkspaceChange[];
}

/**
 * Apply a workspace edit (collection of file changes).
 * All text-edit batches are overlap-validated before anything is written so a
 * conflict throws without leaving the workspace half-applied.
 *
 * `hooks.onExecuted` fires after each filesystem mutation. When a later op throws,
 * the callback has already reported the executed prefix — callers that must
 * reconcile external state (e.g. LSP overlays) rely on this because the
 * returned {@link WorkspaceEditResult} is lost on failure. `hooks.recordFileChange`
 * likewise journals each operation as it lands.
 */
export async function applyWorkspaceEdit(
	edit: WorkspaceEdit,
	cwd: string,
	hooks: WorkspaceEditHooks = {},
): Promise<WorkspaceEditResult> {
	const { recordFileChange } = hooks;
	const applied: string[] = [];
	const executed: ExecutedWorkspaceChange[] = [];
	const record = (change: ExecutedWorkspaceChange) => {
		executed.push(change);
		hooks.onExecuted?.(change);
	};

	if (edit.documentChanges) {
		const hasResourceOps = edit.documentChanges.some(change => "kind" in change && Boolean(change.kind));
		// Reject snippets and per-entry overlaps before mutating anything on disk.
		for (const change of edit.documentChanges) {
			if ("textDocument" in change && change.textDocument && "edits" in change && change.edits) {
				const textEdits = (change as TextDocumentEdit).edits.filter(
					(e): e is TextEdit => "range" in e && "newText" in e,
				);
				sortAndValidateTextEdits(textEdits);
			}
		}

		// Execute resource ops in declared order and resolve text edit targets against
		// the live filesystem so earlier creates, deletes, and moves determine which
		// edits share a physical file.
		const pending = new Map<string, PendingTextEdit>();
		const flushKeys = async (keys: Iterable<string>) => {
			const batch: PendingTextEdit[] = [];
			for (const key of keys) {
				const entry = pending.get(key);
				if (!entry) continue;
				pending.delete(key);
				batch.push(entry);
			}
			for (const entry of batch) {
				sortAndValidateTextEdits(entry.edits);
			}
			for (const entry of batch) {
				const filePath = uriToFile(entry.uri);
				await applyJournaledTextEdits(filePath, entry.edits, recordFileChange);
				applied.push(`Applied ${entry.edits.length} edit(s) to ${formatPathRelativeToCwd(filePath, cwd)}`);
				record({ kind: "edit", uri: entry.uri });
			}
		};
		const collectSubtreeKeys = async (uri: string, matches: Set<string>) => {
			const isFile = uri.startsWith("file://");
			const target = await resolveNoFollowPath(uri);
			const prefix = target.endsWith("/") ? target : `${target}/`;
			for (const [key, entry] of pending) {
				if (isFile && entry.uri.startsWith("file://")) {
					for (const candidate of entry.paths) {
						if (pathIsWithinLexical(target, candidate)) {
							matches.add(key);
							break;
						}
					}
				} else if (key === target || key.startsWith(prefix)) {
					matches.add(key);
				}
			}
		};

		for (const change of edit.documentChanges) {
			if ("textDocument" in change && change.textDocument && "edits" in change && change.edits) {
				const tdc = change as TextDocumentEdit;
				const textEdits = tdc.edits.filter((e): e is TextEdit => "range" in e && "newText" in e);
				if (textEdits.length === 0) continue;
				const uri = tdc.textDocument.uri;
				const target = await resolveEditTarget(uri, hasResourceOps);
				const prev = pending.get(target.key);
				if (prev) {
					prev.edits.push(...textEdits);
					for (const candidate of target.paths) prev.paths.add(candidate);
				} else {
					pending.set(target.key, { uri, key: target.key, paths: target.paths, edits: [...textEdits] });
				}
			} else if ("kind" in change && change.kind) {
				if (change.kind === "create") {
					const createOp = change as CreateFile;
					await flushKeys([await canonicalFileKey(createOp.uri)]);
					const filePath = uriToFile(createOp.uri);
					await fs.mkdir(path.dirname(filePath), { recursive: true });
					// Without `overwrite` the create lands only where nothing existed.
					const before = createOp.options?.overwrite
						? recordFileChange && (await readSnapshot(filePath))
						: { text: null };
					try {
						if (createOp.options?.overwrite) {
							await Bun.write(filePath, "");
						} else {
							const handle = await fs.open(filePath, "wx");
							await handle.close();
						}
					} catch (error) {
						if (!(createOp.options?.ignoreIfExists && !createOp.options.overwrite && isEexist(error))) {
							throw error;
						}
						continue;
					}
					if (before) recordFileChange?.({ path: filePath, tool: "lsp", before: before.text, after: "" });
					applied.push(`Created ${formatPathRelativeToCwd(filePath, cwd)}`);
					record({ kind: "create", uri: createOp.uri });
				} else if (change.kind === "rename") {
					const renameOp = change as RenameFile;
					// Per LSP §3.16.2 documentChanges are applied in declared order.
					// Flush both the source subtree (so prior edits land before the move)
					// AND the destination subtree (so prior edits land on whatever exists
					// at newUri before the rename overwrites/replaces it — relevant under
					// `options.overwrite` and `options.ignoreIfExists`).
					const matched = new Set<string>();
					await collectSubtreeKeys(renameOp.oldUri, matched);
					await collectSubtreeKeys(renameOp.newUri, matched);
					await flushKeys(matched);
					const oldPath = uriToFile(renameOp.oldUri);
					const newPath = uriToFile(renameOp.newUri);
					await fs.mkdir(path.dirname(newPath), { recursive: true });
					if (oldPath !== newPath) {
						// Displace an overwritten destination into a kernel-reserved sibling
						// temp dir (same filesystem, so the moves stay atomic) instead of
						// deleting it, so a failed rename (EXDEV, permissions) can restore
						// it and leave the workspace exactly as it was.
						let displaced: { dir: string; file: string } | undefined;
						let overwritten: FileContents[] = [];
						try {
							const targetStat = await fs.lstat(newPath);
							if (!renameOp.options?.overwrite) {
								if (renameOp.options?.ignoreIfExists) continue;
								throw new ToolError(`rename target already exists: ${formatPathRelativeToCwd(newPath, cwd)}`);
							}
							// Only displace the destination when it is a distinct file. On a
							// case-insensitive filesystem a case-only rename resolves both
							// paths to the same inode; moving newPath aside would move the
							// source, so let fs.rename change the case in place instead.
							const sourceStat = await fs.lstat(oldPath);
							if (sourceStat.dev !== targetStat.dev || sourceStat.ino !== targetStat.ino) {
								if (recordFileChange) overwritten = await snapshotFiles(newPath);
								const holdDir = await fs.mkdtemp(path.join(path.dirname(newPath), ".omp-displaced-"));
								const holdFile = path.join(holdDir, path.basename(newPath));
								try {
									await fs.rename(newPath, holdFile);
								} catch (error) {
									await fs.rm(holdDir, { recursive: true, force: true }).catch(() => {});
									throw error;
								}
								displaced = { dir: holdDir, file: holdFile };
							}
						} catch (error) {
							if (!isEnoent(error)) throw error;
						}
						const moved = recordFileChange ? await snapshotFiles(oldPath) : [];
						try {
							await fs.rename(oldPath, newPath);
						} catch (error) {
							if (displaced) {
								try {
									await fs.rename(displaced.file, newPath);
								} catch {
									// Restoration failed: the destination really is gone, so
									// report it to reconciliation as an executed delete.
									if (recordFileChange) journalDelete(overwritten, recordFileChange);
									record({ kind: "delete", uri: renameOp.newUri });
								}
								await fs.rm(displaced.dir, { recursive: true, force: true }).catch(() => {});
							}
							throw error;
						}
						if (recordFileChange) journalMove(moved, oldPath, newPath, overwritten, recordFileChange);
						if (displaced) {
							await fs.rm(displaced.dir, { recursive: true, force: true }).catch((error: unknown) => {
								logger.debug("LSP rename: failed to remove displaced overwrite target", {
									displaced: displaced?.dir,
									error: error instanceof Error ? error.message : String(error),
								});
							});
						}
					}
					applied.push(
						`Renamed ${formatPathRelativeToCwd(oldPath, cwd)} → ${formatPathRelativeToCwd(newPath, cwd)}`,
					);
					record({ kind: "rename", oldUri: renameOp.oldUri, newUri: renameOp.newUri });
				} else if (change.kind === "delete") {
					const deleteOp = change as DeleteFile;
					const matched = new Set<string>();
					await collectSubtreeKeys(deleteOp.uri, matched);
					await flushKeys(matched);
					const filePath = uriToFile(deleteOp.uri);
					const deleted = recordFileChange ? await snapshotFiles(filePath) : [];
					try {
						const stat = await fs.lstat(filePath);
						if (stat.isDirectory() && !stat.isSymbolicLink() && !deleteOp.options?.recursive) {
							await fs.rmdir(filePath);
						} else {
							await fs.rm(filePath, { recursive: deleteOp.options?.recursive ?? false });
						}
					} catch (error) {
						if (!(deleteOp.options?.ignoreIfNotExists && isEnoent(error))) throw error;
						continue;
					}
					if (recordFileChange) journalDelete(deleted, recordFileChange);
					applied.push(`Deleted ${formatPathRelativeToCwd(filePath, cwd)}`);
					record({ kind: "delete", uri: deleteOp.uri });
				}
			}
		}

		// Flush text edits not followed by a resource op.
		await flushKeys(Array.from(pending.keys()));
	} else if (edit.changes) {
		// Legacy changes-map path: coalesce symlink/real spellings of one physical file
		// and validate every file's edits before writing any.
		const changes = edit.changes;
		const grouped = new Map<string, { uri: string; filePath: string; edits: TextEdit[] }>();
		for (const uri in changes) {
			const textEdits = changes[uri];
			if (textEdits.length === 0) continue;
			const key = await canonicalFileKey(uri);
			const existing = grouped.get(key);
			if (existing) existing.edits.push(...textEdits);
			else grouped.set(key, { uri, filePath: uriToFile(uri), edits: [...textEdits] });
		}
		for (const bucket of grouped.values()) {
			sortAndValidateTextEdits(bucket.edits);
		}
		for (const bucket of grouped.values()) {
			await applyJournaledTextEdits(bucket.filePath, bucket.edits, recordFileChange);
			applied.push(`Applied ${bucket.edits.length} edit(s) to ${formatPathRelativeToCwd(bucket.filePath, cwd)}`);
			record({ kind: "edit", uri: bucket.uri });
		}
	}

	return { applied, executed };
}
