import * as fs from "node:fs";
import { isBuiltin } from "node:module";
import * as path from "node:path";
import { isRecord } from "./type-guards";

/**
 * Bare-specifier resolution against real `node_modules` trees.
 *
 * Bun's compiled-binary resolver only finds `<pkg>/index.js` for bare
 * specifiers loaded from the real filesystem and ignores `exports`/`main`
 * (Bun #1763). Callers that load packages from outside the compiled bundle
 * resolve the manifest themselves with these helpers.
 */

/** Conditions honored when resolving an `exports` map for an `import`. */
const IMPORT_CONDITIONS: Record<string, true> = { bun: true, node: true, import: true, default: true };

/** Conditions honored when resolving an `exports` map for a `require`. */
const REQUIRE_CONDITIONS: Record<string, true> = { bun: true, node: true, require: true, default: true };

/** Extension probes appended to a `main`/`exports` target that lacks one. */
const MODULE_EXTENSIONS: readonly string[] = [".js", ".cjs", ".mjs", ".json", ".node"];

export type PackageModuleKind = "import" | "require";

/**
 * Walk a conditional `exports` target (string, array of fallbacks, or a
 * condition object) and return the first relative path that matches one of
 * `conditions` in declaration order. Returns `null` when nothing applies.
 */
export function selectConditionalTarget(
	target: unknown,
	conditions: Readonly<Record<string, true>> = REQUIRE_CONDITIONS,
): string | null {
	if (typeof target === "string") return target;
	if (Array.isArray(target)) {
		for (const entry of target) {
			const resolved = selectConditionalTarget(entry, conditions);
			if (resolved) return resolved;
		}
		return null;
	}
	if (isRecord(target)) {
		for (const condition in target) {
			if (!conditions[condition]) continue;
			const resolved = selectConditionalTarget(target[condition], conditions);
			if (resolved) return resolved;
		}
	}
	return null;
}

/** Resolve a relative target inside a package to a concrete file path, probing extensions and `index`. */
function resolveFileTarget(pkgDir: string, relative: string): string | null {
	const base = path.join(pkgDir, relative);
	const candidates = [base, ...MODULE_EXTENSIONS.map(ext => base + ext)];
	for (const candidate of candidates) {
		try {
			const stat = fs.statSync(candidate);
			if (stat.isFile()) return candidate;
			if (stat.isDirectory()) {
				const indexed = resolveFileTarget(candidate, "index");
				if (indexed) return indexed;
			}
		} catch {
			// missing candidate — keep probing
		}
	}
	return null;
}

/** A star pattern matched, but its target is not a file. Do not fall through to another file. */
const EXPORT_PATTERN_MISS: unique symbol = Symbol("export-pattern-miss");

/**
 * Most specific `*` pattern in an `exports` map: a longer prefix wins, then
 * the longer pattern. The captured text replaces `*` in the target.
 */
function matchExportsPattern(
	key: string,
	entries: Record<string, unknown>,
): { target: unknown; wildcard: string } | null {
	let bestKey: string | undefined;
	let bestPrefixLength = -1;
	for (const pattern in entries) {
		const star = pattern.indexOf("*");
		if (star === -1) continue;
		const prefix = pattern.slice(0, star);
		const suffix = pattern.slice(star + 1);
		if (key.length < prefix.length + suffix.length || !key.startsWith(prefix) || !key.endsWith(suffix)) {
			continue;
		}
		if (
			bestKey === undefined ||
			star > bestPrefixLength ||
			(star === bestPrefixLength && pattern.length > bestKey.length)
		) {
			bestKey = pattern;
			bestPrefixLength = star;
		}
	}
	if (bestKey === undefined) return null;
	return {
		target: entries[bestKey],
		wildcard: key.slice(bestPrefixLength, key.length - (bestKey.length - bestPrefixLength - 1)),
	};
}

function applyExportWildcard(target: string, wildcard: string): string | null {
	const substituted = target.includes("*") ? target.replaceAll("*", wildcard) : target;
	return substituted.startsWith("./") ? substituted : null;
}

function resolveExportsEntry(
	pkgDir: string,
	exports: Record<string, unknown>,
	subpath: string | undefined,
	conditions: Readonly<Record<string, true>>,
): string | null | typeof EXPORT_PATTERN_MISS {
	let subpathMap = false;
	for (const key in exports) {
		subpathMap = key === "." || key.startsWith("./");
		break;
	}
	if (subpathMap) {
		const key = subpath ? `./${subpath}` : ".";
		if (key in exports) {
			const target = selectConditionalTarget(exports[key], conditions);
			return target ? resolveFileTarget(pkgDir, target) : null;
		}
		if (!subpath) return null;
		const match = matchExportsPattern(key, exports);
		if (!match) return null;
		const selected = selectConditionalTarget(match.target, conditions);
		if (!selected) return EXPORT_PATTERN_MISS;
		const relative = applyExportWildcard(selected, match.wildcard);
		if (!relative) return EXPORT_PATTERN_MISS;
		return resolveFileTarget(pkgDir, relative) ?? EXPORT_PATTERN_MISS;
	}
	// A bare condition map only describes the package root, so a subpath
	// request falls through to plain path joining at the call site.
	if (subpath) return null;
	const target = selectConditionalTarget(exports, conditions);
	return target ? resolveFileTarget(pkgDir, target) : null;
}

/**
 * Split a bare specifier into its package name and optional subpath, handling
 * scoped packages (`@scope/name/sub` → `@scope/name` + `sub`).
 */
export function splitBareSpecifier(specifier: string): { packageName: string; subpath: string | undefined } {
	const segments = specifier.split("/");
	const take = specifier.startsWith("@") ? 2 : 1;
	const packageName = segments.slice(0, take).join("/");
	const subpath = segments.length > take ? segments.slice(take).join("/") : undefined;
	return { packageName, subpath };
}

function readManifest(pkgDir: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Resolve a bare specifier's entry inside an installed package directory,
 * honoring `exports` (conditions for `kind`), then `module` (imports), `main`,
 * then `index.js`. Returns an absolute file path, or `null` when the
 * package/entry is absent.
 */
export function resolvePackageModule(packageDir: string, specifier: string, kind: PackageModuleKind): string | null {
	const { subpath } = splitBareSpecifier(specifier);
	const manifest = readManifest(packageDir);
	if (!manifest) return subpath ? resolveFileTarget(packageDir, subpath) : null;

	const conditions = kind === "import" ? IMPORT_CONDITIONS : REQUIRE_CONDITIONS;
	const { exports } = manifest;
	if (typeof exports === "string" || isRecord(exports)) {
		const map = typeof exports === "string" ? { ".": exports } : exports;
		const resolved = resolveExportsEntry(packageDir, map, subpath, conditions);
		if (resolved === EXPORT_PATTERN_MISS) return null;
		if (resolved) return resolved;
	}
	if (subpath) return resolveFileTarget(packageDir, subpath);
	if (kind === "import" && typeof manifest.module === "string") {
		const resolved = resolveFileTarget(packageDir, manifest.module);
		if (resolved) return resolved;
	}
	if (typeof manifest.main === "string") {
		const resolved = resolveFileTarget(packageDir, manifest.main);
		if (resolved) return resolved;
	}
	return resolveFileTarget(packageDir, "index.js");
}

/** The nearest `node_modules/<package>` directory with a manifest above `baseDir`, if any. */
export function findInstalledPackageDir(specifier: string, baseDir: string): string | undefined {
	const { packageName } = splitBareSpecifier(specifier);
	let ancestor = path.resolve(baseDir);
	for (;;) {
		const candidate = path.join(ancestor, "node_modules", ...packageName.split("/"));
		if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
		const parent = path.dirname(ancestor);
		if (parent === ancestor) return undefined;
		ancestor = parent;
	}
}

/**
 * Resolve a bare specifier installed above `baseDir` through its manifest.
 * Returns an absolute file path, or `undefined` when no installed package
 * (or no entry for `kind`) exists there.
 */
export function resolveInstalledPackageModule(
	specifier: string,
	baseDir: string,
	kind: PackageModuleKind,
): string | undefined {
	const packageDir = findInstalledPackageDir(specifier, baseDir);
	if (!packageDir) return undefined;
	return resolvePackageModule(packageDir, specifier, kind) ?? undefined;
}

export function isBareSpecifier(source: string): boolean {
	return !isLocalPathSpecifier(source) && !/^[a-z][a-z0-9+.-]*:/i.test(source) && !isBuiltin(source);
}

export function isLocalPathSpecifier(source: string): boolean {
	return (
		source.startsWith("./") ||
		source.startsWith("../") ||
		source.startsWith(".\\") ||
		source.startsWith("..\\") ||
		source === "." ||
		source === ".." ||
		source.startsWith("/") ||
		source.startsWith("\\") ||
		source.startsWith("~/") ||
		source.startsWith("~\\") ||
		/^[a-zA-Z]:[\\/]/.test(source)
	);
}
