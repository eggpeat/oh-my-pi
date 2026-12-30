import * as fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as vm from "node:vm";
import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import { stripWindowsExtendedLengthPathPrefix } from "@oh-my-pi/pi-utils/path";
import {
	findInstalledPackageDir,
	isBareSpecifier,
	isLocalPathSpecifier,
	type PackageModuleKind,
	resolveInstalledPackageModule,
} from "@oh-my-pi/pi-utils/package-resolution";
import { collectModuleSourceSpecifiers, stripTypeScriptSyntax } from "./rewrite-imports";

interface LocalModuleEntry {
	version: number;
	identifier: string;
	module: vm.SourceTextModule;
	/** Memoized link+evaluate of this module as a graph root; set lazily by `#loadLocalModule`. */
	loaded?: Promise<void>;
}

export type LocalImportResolution = { mode: "local"; value: unknown } | { mode: "external"; target: string };

const LOCAL_MODULE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".ts", ".tsx", ".mts"]);

export class LocalModuleLoader {
	#context: vm.Context;
	#sessionTag: string;
	#moduleMtimes = new Map<string, number>();
	#moduleDeps = new Map<string, Set<string>>();
	#moduleParents = new Map<string, Set<string>>();
	#moduleVersions = new Map<string, number>();
	#moduleEntries = new Map<string, LocalModuleEntry>();
	#moduleBuilds = new Map<string, Promise<LocalModuleEntry>>();
	#externalModules = new Map<string, Promise<vm.Module>>();
	#requireCache = new Map<string, NodeJS.Require>();
	#modulePaths = new WeakMap<vm.Module, string>();
	#packageRoot: string | undefined;
	#linkChain: Promise<void> = Promise.resolve();

	constructor(sessionId: string) {
		installCompiledPackageResolver();
		this.#context = vm.createContext(globalThis);
		this.#sessionTag = Bun.hash(sessionId).toString(16);
	}

	setPackageRoot(packageRoot: string | undefined): void {
		const normalized = packageRoot ? path.resolve(packageRoot) : undefined;
		if (normalized === this.#packageRoot) return;
		this.#packageRoot = normalized;
		this.#requireCache.clear();
	}

	async resolveForRun(baseDir: string, source: string): Promise<LocalImportResolution> {
		this.#refreshTrackedLocalModules();
		return await this.#resolveFromBase(baseDir, source);
	}

	async resolveForModule(moduleUrl: string, source: string, cwd: string): Promise<LocalImportResolution> {
		this.#refreshTrackedLocalModules();
		const modulePath = this.filenameForUrl(moduleUrl);
		const baseDir = modulePath ? path.dirname(modulePath) : cwd;
		return await this.#resolveFromBase(baseDir, source);
	}

	requireForFile(moduleUrlOrPath: string | undefined, cwd: string): NodeJS.Require {
		const basePath = this.filenameForUrl(moduleUrlOrPath) ?? path.join(cwd, "[eval]");
		let cached = this.#requireCache.get(basePath);
		if (!cached) {
			cached = buildRequire(basePath, this.#packageRoot);
			this.#requireCache.set(basePath, cached);
		}
		return cached;
	}

	filenameForUrl(moduleUrlOrPath: string | undefined): string | null {
		if (!moduleUrlOrPath) return null;
		if (moduleUrlOrPath.startsWith("file://")) return fileURLToPath(moduleUrlOrPath);
		return path.isAbsolute(moduleUrlOrPath) ? moduleUrlOrPath : null;
	}

	dirnameForUrl(moduleUrlOrPath: string | undefined, cwd: string): string {
		const filename = this.filenameForUrl(moduleUrlOrPath);
		return filename ? path.dirname(filename) : cwd;
	}

	async #resolveFromBase(baseDir: string, source: string): Promise<LocalImportResolution> {
		const resolved = resolveImportSpecifier(baseDir, source, this.#packageRoot);
		if (isLocalPathSpecifier(source) && isManagedLocalModulePath(resolved)) {
			const module = await this.#loadLocalModule(resolved);
			return { mode: "local", value: module.namespace };
		}
		return { mode: "external", target: normalizeImportTarget(resolved) };
	}

	async #ensureLocalModule(modulePath: string): Promise<LocalModuleEntry> {
		const existing = this.#moduleEntries.get(modulePath);
		if (existing) return existing;
		const building = this.#moduleBuilds.get(modulePath);
		if (building) return await building;
		const buildPromise = this.#buildLocalModule(modulePath).finally(() => {
			if (this.#moduleBuilds.get(modulePath) === buildPromise) this.#moduleBuilds.delete(modulePath);
		});
		this.#moduleBuilds.set(modulePath, buildPromise);
		return await buildPromise;
	}

	// Construct (parse + register) a local module WITHOUT linking or evaluating it.
	// Linking and evaluation are driven once from the graph root in `#linkAndEvaluate`;
	// doing them per-module inside the recursive linker re-enters Bun's node:vm linker
	// mid-instantiation, which segfaults JSC (getImportedModule on a null record) whenever
	// the local graph contains an import cycle.
	async #buildLocalModule(modulePath: string): Promise<LocalModuleEntry> {
		const rawSource = fs.readFileSync(modulePath, "utf8");
		const stripped = stripTypeScriptSyntax(rawSource, {
			force: isTypeScriptModulePath(modulePath),
			loader: stripLoaderForPath(modulePath),
		});
		const moduleDir = path.dirname(modulePath);
		const localDeps = new Set<string>();
		for (const specifier of await collectModuleSourceSpecifiers(stripped)) {
			const resolved = resolveImportSpecifier(moduleDir, specifier, this.#packageRoot);
			if (isLocalPathSpecifier(specifier) && isManagedLocalModulePath(resolved)) {
				localDeps.add(resolved);
			}
		}
		this.#setModuleDependencies(modulePath, localDeps);
		this.#moduleMtimes.set(modulePath, fs.statSync(modulePath).mtimeMs);
		const version = this.#moduleVersions.get(modulePath) ?? 1;
		this.#moduleVersions.set(modulePath, version);
		const fileUrl = pathToFileURL(modulePath).href;
		const identifier = `${fileUrl}?omp-session=${this.#sessionTag}&v=${version}`;
		const wrappedSource = buildModuleSource(stripped, modulePath);
		const module = new vm.SourceTextModule(wrappedSource, {
			context: this.#context,
			identifier,
			initializeImportMeta: meta => {
				(meta as { url?: string; path?: string; dir?: string }).url = fileUrl;
				(meta as { url?: string; path?: string; dir?: string }).path = modulePath;
				(meta as { url?: string; path?: string; dir?: string }).dir = moduleDir;
			},
			importModuleDynamically: async specifier => {
				return await this.#resolveDynamicImport(modulePath, String(specifier));
			},
		});
		this.#modulePaths.set(module, modulePath);
		const entry: LocalModuleEntry = { version, identifier, module };
		this.#moduleEntries.set(modulePath, entry);
		return entry;
	}

	// Construct (if needed) then link+evaluate a local module as a graph root, returning
	// the evaluated module. Link and evaluate run exactly once over the whole reachable
	// graph; the static linker only constructs dependencies, letting node:vm instantiate
	// cyclic graphs in a single pass.
	async #loadLocalModule(modulePath: string): Promise<vm.SourceTextModule> {
		const entry = await this.#ensureLocalModule(modulePath);
		entry.loaded ??= this.#linkAndEvaluate(entry, modulePath);
		await entry.loaded;
		return entry.module;
	}

	async #linkAndEvaluate(entry: LocalModuleEntry, modulePath: string): Promise<void> {
		const { module } = entry;
		try {
			// Serialize the link phase across every graph root. Bun's node:vm linker
			// segfaults (getImportedModule on a null record) when two link passes
			// instantiate overlapping module instances concurrently — e.g.
			// Promise.all([import("./a"), import("./b")]) over a graph that shares
			// dependencies. Holding the lock for the whole module.link() (including its
			// async resolver callbacks) guarantees the linker is never re-entered
			// mid-instantiation. The lock is released before evaluate(), so a dynamic
			// import during evaluation can re-acquire it without deadlock.
			await this.#serializeLink(async () => {
				if (module.status === "unlinked") await module.link(this.#linkResolve);
			});
			if (module.status === "linked") await module.evaluate();
		} catch (error) {
			this.#invalidateFailedLoad(modulePath);
			throw error;
		}
		if (module.status === "errored") {
			this.#invalidateFailedLoad(modulePath);
			throw module.error;
		}
	}

	// Promise-chain mutex serializing node:vm link passes (see #linkAndEvaluate).
	// #linkChain is kept non-rejecting so a failed link never wedges the queue.
	#serializeLink<T>(run: () => Promise<T>): Promise<T> {
		const result = this.#linkChain.then(run);
		this.#linkChain = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	// Shared static-link resolver for `module.link()`. node:vm passes the referencing
	// module and reuses this one resolver for the entire graph, so the referrer path is
	// recovered from `#modulePaths`. Local dependencies are constructed but NOT linked or
	// evaluated here (the root drives that); externals are loaded eagerly — they carry no
	// imports and cannot participate in a cycle.
	#linkResolve = async (specifier: string, referencingModule: vm.Module): Promise<vm.Module> => {
		const referrerPath = this.#modulePaths.get(referencingModule);
		if (referrerPath === undefined) {
			throw new Error(`local module loader: unknown referrer while linking "${specifier}"`);
		}
		const resolved = resolveImportSpecifier(path.dirname(referrerPath), specifier, this.#packageRoot);
		if (isLocalPathSpecifier(specifier) && isManagedLocalModulePath(resolved)) {
			return (await this.#ensureLocalModule(resolved)).module;
		}
		return await this.#ensureExternalModule(normalizeImportTarget(resolved));
	};

	// Resolver for runtime `import()` inside evaluated module code: the result must be a
	// fully linked+evaluated module, so local targets are loaded as graph roots.
	async #resolveDynamicImport(referrerPath: string, specifier: string): Promise<vm.Module> {
		const resolved = resolveImportSpecifier(path.dirname(referrerPath), specifier, this.#packageRoot);
		if (isLocalPathSpecifier(specifier) && isManagedLocalModulePath(resolved)) {
			return await this.#loadLocalModule(resolved);
		}
		return await this.#ensureExternalModule(normalizeImportTarget(resolved));
	}

	// A failed link/evaluate can leave a partial graph cached. Drop every reachable module
	// that is not fully evaluated so the next attempt reconstructs it; fully evaluated
	// modules keep valid namespaces and stay cached.
	#invalidateFailedLoad(rootPath: string): void {
		const stack = [rootPath];
		const seen = new Set<string>();
		while (stack.length > 0) {
			const current = stack.pop();
			if (current === undefined || seen.has(current)) continue;
			seen.add(current);
			const entry = this.#moduleEntries.get(current);
			if (entry && entry.module.status === "evaluated") continue;
			this.#moduleEntries.delete(current);
			this.#moduleBuilds.delete(current);
			const deps = this.#moduleDeps.get(current);
			if (deps) for (const dep of deps) stack.push(dep);
		}
	}

	async #ensureExternalModule(target: string): Promise<vm.Module> {
		const existing = this.#externalModules.get(target);
		if (existing) return await existing;
		const loadPromise = (async () => {
			const namespace = await import(target);
			const exportNames = Object.keys(namespace);
			const module = new vm.SyntheticModule(
				exportNames,
				function () {
					for (const name of exportNames) {
						this.setExport(name, namespace[name as keyof typeof namespace]);
					}
				},
				{ context: this.#context, identifier: target },
			);
			await module.link(() => {
				throw new Error("Synthetic external modules have no dependencies");
			});
			await module.evaluate();
			return module;
		})();
		this.#externalModules.set(target, loadPromise);
		try {
			return await loadPromise;
		} catch (error) {
			if (this.#externalModules.get(target) === loadPromise) this.#externalModules.delete(target);
			throw error;
		}
	}

	#refreshTrackedLocalModules(): void {
		const changed: string[] = [];
		for (const [modulePath, previousMtime] of this.#moduleMtimes.entries()) {
			let nextMtime: number | undefined;
			try {
				nextMtime = fs.statSync(modulePath).mtimeMs;
			} catch {
				nextMtime = undefined;
			}
			if (nextMtime === previousMtime) continue;
			if (nextMtime === undefined) this.#moduleMtimes.delete(modulePath);
			else this.#moduleMtimes.set(modulePath, nextMtime);
			changed.push(modulePath);
		}
		for (const modulePath of changed) {
			this.#invalidateModuleAndParents(modulePath, new Set());
		}
	}

	#invalidateModuleAndParents(modulePath: string, seen: Set<string>): void {
		if (seen.has(modulePath)) return;
		seen.add(modulePath);
		this.#moduleEntries.delete(modulePath);
		this.#moduleBuilds.delete(modulePath);
		this.#moduleVersions.set(modulePath, (this.#moduleVersions.get(modulePath) ?? 1) + 1);
		const parents = [...(this.#moduleParents.get(modulePath) ?? [])];
		for (const parent of parents) this.#invalidateModuleAndParents(parent, seen);
	}

	#setModuleDependencies(modulePath: string, deps: Set<string>): void {
		const previousDeps = this.#moduleDeps.get(modulePath);
		if (previousDeps) {
			for (const dep of previousDeps) {
				const parents = this.#moduleParents.get(dep);
				if (!parents) continue;
				parents.delete(modulePath);
				if (parents.size === 0) this.#moduleParents.delete(dep);
			}
		}
		this.#moduleDeps.set(modulePath, new Set(deps));
		for (const dep of deps) {
			const parents = this.#moduleParents.get(dep) ?? new Set<string>();
			parents.add(modulePath);
			this.#moduleParents.set(dep, parents);
		}
	}
}

interface RequireResolution {
	resolved: string;
	/** Load by the resolved filename instead of the original specifier (manifest fallback). */
	direct: boolean;
}

/**
 * True while this module answers a `require.resolve` call that chose its own
 * search folders. Bun reports such a call to the resolve hook without those
 * folders, so the hook cannot honor them; it must let Bun answer for exactly
 * the folders the caller picked instead of resolving from the calling file.
 */
let honoringExplicitPaths = false;

/**
 * Resolve a bare specifier for `require`, consulting the installed package's
 * manifest when the Bun resolver cannot (or, in a compiled binary, might find
 * its root `index.js` instead of the declared entry).
 */
function resolveBareForRequire(
	req: NodeJS.Require,
	id: string,
	baseDir: string,
	options?: { paths?: string[] },
): RequireResolution {
	if (isCompiledBinary()) {
		const explicitPaths = Boolean(options?.paths?.length);
		// Explicit `paths` choose the folders to search, so each one is tried before Bun.
		for (const dir of options?.paths?.length ? options.paths : [baseDir]) {
			const manifestResolved = resolveInstalledPackageModule(id, dir, "require");
			if (manifestResolved) return { resolved: manifestResolved, direct: true };
		}
		if (explicitPaths) {
			// The chosen folders hold no such package: let Bun answer for exactly them.
			honoringExplicitPaths = true;
			try {
				return { resolved: req.resolve(id, options), direct: false };
			} finally {
				honoringExplicitPaths = false;
			}
		}
	}
	return { resolved: req.resolve(id, options), direct: false };
}

function buildRequire(fromPath: string, packageRoot: string | undefined): NodeJS.Require {
	const basePath = path.extname(fromPath) ? fromPath : path.join(fromPath, "[eval]");
	const primary = createRequire(pathToFileURL(basePath).href);
	const fallback = packageRoot ? createRequire(pathToFileURL(path.join(packageRoot, "package.json")).href) : undefined;
	const primaryDir = path.dirname(basePath);
	const resolveBare = (
		id: string,
		options?: { paths?: string[] },
	): { req: NodeJS.Require; resolution: RequireResolution } => {
		const explicitPaths = Boolean(options?.paths?.length);
		try {
			return { req: primary, resolution: resolveBareForRequire(primary, id, primaryDir, options) };
		} catch (primaryError) {
			// Explicit `paths` choose where to look; never substitute the managed folder.
			if (explicitPaths || !fallback || !packageRoot) throw primaryError;
			try {
				return {
					req: fallback,
					resolution: resolveBareForRequire(fallback, id, packageRoot, options),
				};
			} catch (fallbackError) {
				throw packageFallbackError(primaryError, fallbackError, packageRoot);
			}
		}
	};
	const requireWithFallback = ((id: string) => {
		if (!isBareSpecifier(id)) return primary(id);
		const { req, resolution } = resolveBare(id);
		return resolution.direct ? req(resolution.resolved) : req(id);
	}) as NodeJS.Require;
	const resolve = ((id: string, options?: { paths?: string[] }) => {
		if (!isBareSpecifier(id)) return primary.resolve(id, options);
		return resolveBare(id, options).resolution.resolved;
	}) as NodeJS.Require["resolve"] & { paths(request: string): string[] | null };
	resolve.paths = request => primary.resolve.paths(request);
	Object.defineProperties(requireWithFallback, {
		resolve: { value: resolve },
		cache: { value: primary.cache },
		extensions: { value: primary.extensions },
		main: { value: primary.main },
	});
	return requireWithFallback;
}

function buildModuleSource(source: string, modulePath: string): string {
	const moduleDir = path.dirname(modulePath);
	return [
		`const require = globalThis.__omp_get_require__(${JSON.stringify(pathToFileURL(modulePath).href)});`,
		`const __filename = ${JSON.stringify(modulePath)};`,
		`const __dirname = ${JSON.stringify(moduleDir)};`,
		source,
	].join("\n");
}

function resolveImportSpecifier(baseDir: string, source: string, packageRoot: string | undefined): string {
	if (/^[a-z][a-z0-9+.-]*:/i.test(source) || isBuiltin(source)) return source;
	if (!isBareSpecifier(source)) return Bun.resolveSync(source, baseDir);
	let projectError: unknown;
	try {
		return resolveBareSpecifierWithinProject(source, baseDir);
	} catch (error) {
		projectError = error;
	}
	if (packageRoot) {
		try {
			return resolveBareSpecifierWithinProject(source, packageRoot);
		} catch (fallbackError) {
			throw packageFallbackError(projectError, fallbackError, packageRoot);
		}
	}
	throw projectError;
}

let compiledPackageResolverInstalled = false;

/**
 * Directory a bare specifier is resolved from, or `undefined` for bundled and
 * virtual importers. Bun reports the caller's directory in `resolveDir`: the
 * folder itself when the caller is a folder (such as `Bun.resolveSync` given a
 * directory) and the file's own folder when it is a file. Taking the parent of
 * `importer` instead climbed past a package's own `node_modules` and picked the
 * project's copy of a dependency over the nested one.
 */
function resolutionBaseDir(resolveDir: string): string | undefined {
	const query = resolveDir.indexOf("?");
	const clean = stripWindowsExtendedLengthPathPrefix(query === -1 ? resolveDir : resolveDir.slice(0, query));
	if (!path.isAbsolute(clean) || clean.includes("$bunfs")) return undefined;
	return clean;
}

/**
 * In a compiled binary Bun's resolver only finds `<pkg>/index.js` for bare
 * specifiers imported from the real filesystem and ignores `exports`/`main`
 * (Bun #1763). Register one runtime hook per realm so transitive `import` and
 * `require` calls from real filesystem importers inside external packages also
 * resolve from the requesting file's installed manifests.
 */
function installCompiledPackageResolver(): void {
	if (compiledPackageResolverInstalled || !isCompiledBinary()) return;
	compiledPackageResolverInstalled = true;
	Bun.plugin({
		name: "omp:eval-js-package-entry",
		setup(build) {
			build.onResolve({ filter: /^[^./\\]/ }, args => {
				if (!isBareSpecifier(args.path)) return undefined;
				// `require.resolve` searches the folders its caller passes in `paths`, which Bun
				// never reports here, so resolving from the calling file could return a package
				// the caller excluded. The loader marks the calls it answers itself; every other
				// `require.resolve` (package code locating its own dependency) resolves here.
				if (args.kind === "require-resolve" && honoringExplicitPaths) return undefined;
				const baseDir = resolutionBaseDir(args.resolveDir);
				if (!baseDir) return undefined;
				const kind: PackageModuleKind =
					args.kind === "require-call" || args.kind === "require-resolve" ? "require" : "import";
				const resolved = resolveInstalledPackageModule(args.path, baseDir, kind);
				return resolved ? { path: resolved } : undefined;
			});
		},
	});
}

function resolveBareSpecifierWithinProject(source: string, baseDir: string): string {
	// A compiled binary's resolver only finds `<pkg>/index.js` for bare specifiers on the real
	// filesystem (Bun #1763): consult the installed manifest before Bun's resolver.
	const compiled = isCompiledBinary();
	let resolved: string | undefined = compiled ? resolveInstalledPackageModule(source, baseDir, "import") : undefined;
	if (resolved === undefined) {
		try {
			resolved = Bun.resolveSync(source, baseDir);
		} catch (error) {
			// Source runs retry the manifest after Bun's cached node_modules listing misses;
			// compiled runs already consulted the manifest and gain nothing from a reset.
			const missingPackage = String(error).includes("Cannot find package");
			if (!compiled && missingPackage) resolved = resolveInstalledPackageModule(source, baseDir, "import");
			if (resolved === undefined) {
				const installed = !compiled && missingPackage ? findInstalledPackageDir(source, baseDir) : undefined;
				if (!installed) throw error;
				// Bun caches node_modules listings per process: a package installed after this worker
				// first looked there stays invisible to it until the worker restarts.
				throw new Error(
					`${error instanceof Error ? error.message : String(error)}\n${installed} exists on disk but was installed after this JS worker first resolved packages there; rerun the cell with reset: true to load it.`,
					{ cause: error },
				);
			}
		}
	}
	if (!path.isAbsolute(resolved)) {
		throw new Error(
			`Refusing non-file resolution ${JSON.stringify(resolved)} for bare package ${JSON.stringify(source)} from ${baseDir}`,
		);
	}
	const segments = source.split("/");
	const packageName = source.startsWith("@") ? segments.slice(0, 2) : segments.slice(0, 1);
	const target = path.resolve(resolved);
	let ancestor = path.resolve(baseDir);
	for (;;) {
		if (fs.existsSync(path.join(ancestor, "node_modules", ...packageName))) return resolved;
		const parent = path.dirname(ancestor);
		if (parent !== ancestor && fs.existsSync(path.join(ancestor, "package.json")) && pathIsWithin(ancestor, target)) {
			return resolved;
		}
		if (parent === ancestor) break;
		ancestor = parent;
	}
	throw new Error(
		`Refusing package ${JSON.stringify(source)} resolved outside the importing project's ancestry: ${resolved}`,
	);
}

function pathIsWithin(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function packageFallbackError(projectError: unknown, fallbackError: unknown, packageRoot: string): Error {
	const projectMessage = projectError instanceof Error ? projectError.message : String(projectError);
	const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
	return new Error(
		`${projectMessage}\nJS package environment fallback ${packageRoot} also failed: ${fallbackMessage}\n` +
			"Install the missing dependency with %bun add (select %environment project only to modify the project).",
		{ cause: projectError },
	);
}

function isTypeScriptModulePath(modulePath: string): boolean {
	const ext = path.extname(modulePath);
	return ext === ".ts" || ext === ".tsx" || ext === ".mts";
}

function stripLoaderForPath(modulePath: string): "ts" | "tsx" {
	return path.extname(modulePath) === ".tsx" ? "tsx" : "ts";
}

function isManagedLocalModulePath(target: string): boolean {
	return (
		path.isAbsolute(target) &&
		LOCAL_MODULE_EXTENSIONS.has(path.extname(target)) &&
		!target.replaceAll("\\", "/").includes("/node_modules/")
	);
}

function normalizeImportTarget(target: string): string {
	if (path.isAbsolute(target)) return pathToFileURL(stripWindowsExtendedLengthPathPrefix(target)).href;
	return target;
}
