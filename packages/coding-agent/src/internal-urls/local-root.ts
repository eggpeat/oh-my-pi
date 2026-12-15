/**
 * Where a session's `local://` root lives. Dependency-free (it reads its folder name from the import-free
 * `session/artifacts-dir-entries`) so the session manager can place spills (`local://<N>.log`) there without
 * importing the protocol handler.
 */
import * as os from "node:os";
import * as path from "node:path";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";

/** A `local://` root and the background copy that seeds it, captured together. */
export interface LocalRootSnapshot {
	/** Absolute `local://` root. */
	root: string;
	/**
	 * Settles once the copy that seeds {@link root} has landed. Reads wait on it
	 * so a `local://` reference kept across a branch or session move resolves to
	 * the copied file instead of a missing one.
	 */
	ready?: PromiseLike<void>;
}

export interface LocalProtocolOptions {
	getArtifactsDir?: () => string | null;
	getSessionId?: () => string | null;
	/**
	 * Capture {@link resolveLocalRoot}'s answer together with the copy that
	 * seeds it in one step. Capturing both at once keeps a session switch from
	 * pairing one session's folder with another session's copy. Async when the
	 * session is homed on another thread.
	 */
	captureRoot?: () => LocalRootSnapshot | Promise<LocalRootSnapshot>;
}

/**
 * Capture the current root and its seeding copy in one step. Options without a
 * {@link LocalProtocolOptions.captureRoot} hook have no copy to wait for.
 */
export async function captureLocalRoot(
	options: LocalProtocolOptions,
	platform: NodeJS.Platform = process.platform,
): Promise<LocalRootSnapshot> {
	const capture = options.captureRoot;
	if (capture) return await capture();
	return { root: resolveLocalRoot(options, platform) };
}

const WINDOWS_LOCAL_ROOT_MAX_CHARS = 180;

function safeSessionId(options: LocalProtocolOptions): string {
	const raw = options.getSessionId?.() ?? "session";
	const safe = raw.replace(/[^a-zA-Z0-9_.-]/g, "_");
	return safe && safe !== "." && safe !== ".." ? safe : "session";
}

/** Resolve the session-scoped local:// root, shortening long Windows artifact paths before writes hit MAX_PATH. */
export function resolveLocalRoot(options: LocalProtocolOptions, platform: NodeJS.Platform = process.platform): string {
	const artifactsDir = options.getArtifactsDir?.();
	if (artifactsDir) {
		const candidate = path.resolve(artifactsDir, LOCAL_ROOT_DIR);
		if (platform !== "win32" || candidate.length < WINDOWS_LOCAL_ROOT_MAX_CHARS) return candidate;
	}

	// Key long Windows paths by session ID so spills remain accessible after a session moves.
	return path.join(os.tmpdir(), "omp-local", safeSessionId(options));
}
