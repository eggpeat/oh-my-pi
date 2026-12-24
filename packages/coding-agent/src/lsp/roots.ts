import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizePathForComparison, pathIsWithinLexical, relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import { getProjectDiscoveryCeilings, isUserConfigRoot } from "../discovery/helpers";

/** Whether `dir` is a Git repository or worktree boundary (`.git` directory or gitfile). */
export function hasGitMarker(dir: string): boolean {
	try {
		fs.lstatSync(path.join(dir, ".git"));
		return true;
	} catch {
		return false;
	}
}

/**
 * Whether a discovered project root may be served. Home, user config roots, and ancestors of
 * home are ceilings, and upward walks stop at shared temporary roots (`/tmp`, `/var/tmp`,
 * `os.tmpdir()`).
 */
export function isServiceableRoot(dir: string): boolean {
	const resolved = path.resolve(dir);
	if (isUserConfigRoot(resolved)) return false;
	const normalized = normalizePathForComparison(resolved);
	const home = normalizePathForComparison(os.homedir());
	if (relativePathWithinNormalizedRoot(normalized, home) !== null) return false;
	if (getProjectDiscoveryCeilings().has(normalized)) return false;
	return true;
}

/**
 * Whether `dir` is safe to supply local binaries or a Python virtual environment. Excludes
 * discovery ceilings and, on POSIX, world-writable shared directories or directories owned
 * by any UID other than the current process (including when running as root).
 */
export function isTrustedProjectRoot(dir: string): boolean {
	const resolved = path.resolve(dir);
	if (!isServiceableRoot(resolved)) return false;
	if (process.platform !== "win32") {
		try {
			const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
			const lstat = fs.lstatSync(resolved);
			if (lstat.isSymbolicLink() && uid !== undefined && lstat.uid !== uid) {
				return false;
			}
			const stat = lstat.isSymbolicLink() ? fs.statSync(resolved) : lstat;
			if (!stat.isDirectory()) return false;
			if ((stat.mode & 0o002) !== 0) return false;
			if (uid !== undefined && stat.uid !== uid) {
				return false;
			}
		} catch {
			return false;
		}
	}
	return true;
}

/**
 * Whether `candidateRoot` is `cwd` or an ancestor of `cwd` within the session's Git boundary,
 * with no untrusted shared directory along the walk.
 */
export function isTrustedSessionRoot(candidateRoot: string, cwd: string): boolean {
	const target = path.resolve(candidateRoot);
	let current = path.resolve(cwd);
	if (!pathIsWithinLexical(target, current)) return false;
	while (true) {
		if (!isServiceableRoot(current)) return false;
		if (fs.existsSync(current) && !isTrustedProjectRoot(current)) return false;
		if (current === target) return isTrustedProjectRoot(target);
		if (hasGitMarker(current)) return false;
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}
