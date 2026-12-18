import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import {
	isBareSpecifier,
	type PackageModuleKind,
	resolveInstalledPackageModule,
} from "@oh-my-pi/pi-utils/package-resolution";

let installed = false;

/** Directory of a real-filesystem importer, or `undefined` for bundled/embedded modules. */
function importerDirectory(importer: string): string | undefined {
	let filename = importer;
	if (filename.startsWith("file:")) {
		try {
			filename = fileURLToPath(filename);
		} catch {
			return undefined;
		}
	}
	const query = filename.indexOf("?");
	if (query !== -1) filename = filename.slice(0, query);
	if (!path.isAbsolute(filename) || filename.includes("$bunfs")) return undefined;
	return path.dirname(filename);
}

/**
 * In a compiled binary Bun's resolver only finds `<pkg>/index.js` for bare
 * specifiers imported from the real filesystem and ignores `exports`/`main`
 * (Bun #1763). Register a process-wide `onResolve` hook so bare imports made
 * by real-filesystem modules — including the transitive imports inside an
 * external package — resolve through their `package.json` metadata too.
 *
 * Bun only consults runtime plugin hooks for specifiers containing "." or ":",
 * so dotless names are resolved from the manifest inside `LocalModuleLoader`
 * before they reach Bun.
 */
export function installCompiledPackageResolver(): void {
	if (installed || !isCompiledBinary()) return;
	installed = true;
	Bun.plugin({
		name: "omp:eval-js-package-entry",
		setup(build) {
			build.onResolve({ filter: /.*/ }, args => {
				if (!args.importer || !isBareSpecifier(args.path)) return undefined;
				const baseDir = importerDirectory(args.importer);
				if (!baseDir) return undefined;
				const kind: PackageModuleKind =
					args.kind === "require-call" || args.kind === "require-resolve" ? "require" : "import";
				const resolved = resolveInstalledPackageModule(args.path, baseDir, kind);
				return resolved ? { path: resolved, namespace: "file" } : undefined;
			});
		},
	});
}
