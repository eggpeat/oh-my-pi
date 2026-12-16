/**
 * Where a session's `local://` root lives. Dependency-free (it reads its folder name from the import-free
 * `session/artifacts-dir-entries`) so the session manager can place spills (`local://<N>.log`) there without
 * importing the protocol handler.
 */
import * as os from "node:os";
import * as path from "node:path";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";

export interface LocalProtocolOptions {
	getArtifactsDir?: () => string | null;
	getSessionId?: () => string | null;
	/**
	 * The `local://` root once the background copy that seeds it has landed.
	 * Capturing both at once keeps a session switch from pairing one session's
	 * folder with another session's copy. Called on the options object, so a
	 * hook may consult `this.getArtifactsDir()`. Async when the session is homed
	 * on another thread.
	 */
	captureRoot?: () => string | Promise<string>;
}

/**
 * The root a read should inspect, after the copy that seeds it has landed.
 * Options without a {@link LocalProtocolOptions.captureRoot} hook have no copy
 * to wait for, so their getters are enough.
 */
export async function captureLocalRoot(
	options: LocalProtocolOptions,
	platform: NodeJS.Platform = process.platform,
): Promise<string> {
	const capture = options.captureRoot;
	if (capture) return await capture.call(options);
	return resolveLocalRoot(options, platform);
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
