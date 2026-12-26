import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseBabel, type ParserPlugin } from "@babel/parser";
import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import { stripWindowsExtendedLengthPathPrefix } from "@oh-my-pi/pi-utils/path";
import {
	isBareSpecifier,
	isLocalPathSpecifier,
	type PackageModuleKind,
	resolveInstalledPackageModule,
} from "@oh-my-pi/pi-utils/package-resolution";

let installed = false;
let resolvingPackageFile = false;

/** `compiled` reads installed manifests first; `source` leaves every lookup to Bun. */
export type PackageResolutionMode = "compiled" | "source";

type PreparedKind = "plain" | "esm" | "cjs";

interface CompiledCommonJsDefinition {
	filename: string;
	dirname: string;
	source: string;
}

const COMPILED_REQUIRE_GLOBAL = "__omp_require_compiled_pkg__";
const preparedFiles = new Map<string, PreparedKind>();
const visitingFiles = new Set<string>();
const esmSources = new Map<string, string>();
const cjsDefinitions = new Map<string, CompiledCommonJsDefinition>();
const hookedPaths = new Set<string>();
const transpilers = new Map<Bun.Loader, Bun.Transpiler>();

const SOURCE_EXTENSIONS = /\.(?:mjs|cjs|jsx|mts|cts|tsx|js|ts)$/;

interface AstNode {
	type: string;
	start?: number | null;
	end?: number | null;
	name?: string;
	kind?: string;
	importKind?: string;
	exportKind?: string;
	computed?: boolean;
	sourceType?: string;
	[key: string]: unknown;
}

interface Scope {
	parent: Scope | null;
	/** A local `require` that is not a `createRequire` binding. Its calls stay as written. */
	shadowsRequire: boolean;
	/** Names bound to `createRequire(...)`, whose calls still load packages. */
	requireNames: Set<string>;
}

interface SpecifierEdit {
	start: number;
	end: number;
	text: string;
}

interface AnalysisResult {
	edits: SpecifierEdit[];
	needsCjsWrapper: boolean;
	deps: string[];
}

function filesystemPath(specifier: string): string | undefined {
	let filename = specifier;
	if (filename.startsWith("file:")) {
		try {
			filename = fileURLToPath(filename);
		} catch {
			return undefined;
		}
	}
	const query = filename.indexOf("?");
	if (query !== -1) filename = filename.slice(0, query);
	const clean = stripWindowsExtendedLengthPathPrefix(filename);
	if (!path.isAbsolute(clean) || clean.includes("$bunfs") || clean.includes("~BUN")) return undefined;
	return clean;
}

function realpathOrSelf(filePath: string): string {
	try {
		return stripWindowsExtendedLengthPathPrefix(fs.realpathSync(filePath));
	} catch {
		return stripWindowsExtendedLengthPathPrefix(filePath);
	}
}

/** Map key tolerant of Windows separator and casing differences in Bun hook paths. */
function pathKey(filePath: string): string {
	const stripped = stripWindowsExtendedLengthPathPrefix(filePath);
	return process.platform === "win32" ? stripped.replaceAll("\\", "/").toLowerCase() : stripped;
}

function isInstalledPackageFile(filename: string): boolean {
	return /[/\\]node_modules[/\\]/.test(filename);
}

function isKnownPackageFile(filename: string): boolean {
	return (
		isInstalledPackageFile(filename) ||
		preparedFiles.has(pathKey(filename)) ||
		preparedFiles.has(pathKey(realpathOrSelf(filename)))
	);
}

function isNode(value: unknown): value is AstNode {
	return !!value && typeof value === "object" && typeof (value as AstNode).type === "string";
}

function nodeField(node: AstNode, key: string): AstNode | null {
	const value = node[key];
	return isNode(value) ? value : null;
}

function nodeList(node: AstNode, key: string): AstNode[] {
	const value = node[key];
	if (!Array.isArray(value)) return [];
	return value.filter(isNode);
}

function patternBindsRequire(pattern: unknown): boolean {
	if (!isNode(pattern)) return false;
	switch (pattern.type) {
		case "Identifier":
			return pattern.name === "require";
		case "ObjectPattern":
			return nodeList(pattern, "properties").some(property =>
				property.type === "RestElement"
					? patternBindsRequire(property.argument)
					: property.type === "ObjectProperty" && patternBindsRequire(property.value),
			);
		case "ArrayPattern":
			return nodeList(pattern, "elements").some(element => patternBindsRequire(element));
		case "AssignmentPattern":
			return patternBindsRequire(pattern.left);
		case "RestElement":
			return patternBindsRequire(pattern.argument);
		default:
			return false;
	}
}

function isRequireName(name: string, scope: Scope): boolean {
	for (let current: Scope | null = scope; current; current = current.parent) {
		if (name === "require" && current.shadowsRequire) return false;
		if (current.requireNames.has(name)) return true;
	}
	return name === "require";
}

function parserPlugins(filename: string): ParserPlugin[] {
	const plugins: ParserPlugin[] = ["decorators-legacy"];
	const extension = path.extname(filename).toLowerCase();
	if (extension === ".ts" || extension === ".mts" || extension === ".cts" || extension === ".tsx") {
		plugins.push("typescript");
	}
	if (extension === ".jsx" || extension === ".tsx") plugins.push("jsx");
	return plugins;
}

function bunLoaderForPath(filename: string): "js" | "jsx" | "ts" | "tsx" {
	const extension = path.extname(filename).toLowerCase();
	if (extension === ".tsx") return "tsx";
	if (extension === ".ts" || extension === ".mts" || extension === ".cts") return "ts";
	if (extension === ".jsx") return "jsx";
	return "js";
}

function parsePackageSource(source: string, filename: string): AstNode | null {
	try {
		return parseBabel(source, {
			sourceType: "unambiguous",
			allowAwaitOutsideFunction: true,
			allowReturnOutsideFunction: true,
			allowImportExportEverywhere: true,
			allowNewTargetOutsideFunction: true,
			allowSuperOutsideMethod: true,
			allowUndeclaredExports: true,
			errorRecovery: true,
			plugins: parserPlugins(filename),
		}).program as unknown as AstNode;
	} catch {
		return null;
	}
}

function stringLiteralRange(node: AstNode | null): { specifier: string; start: number; end: number } | null {
	if (
		node?.type !== "StringLiteral" ||
		typeof node.value !== "string" ||
		typeof node.start !== "number" ||
		typeof node.end !== "number"
	) {
		return null;
	}
	return { specifier: node.value, start: node.start, end: node.end };
}

function specifierText(resolved: string): string {
	return JSON.stringify(stripWindowsExtendedLengthPathPrefix(resolved).replaceAll("\\", "/"));
}

function resolveRelativeSpecifier(specifier: string, importerPath: string): string | null {
	resolvingPackageFile = true;
	try {
		const resolved = Bun.resolveSync(specifier, path.dirname(importerPath));
		return path.isAbsolute(resolved) ? resolved : null;
	} catch {
		return null;
	} finally {
		resolvingPackageFile = false;
	}
}

function isRequireCallee(node: AstNode | null, scope: Scope): boolean {
	return node?.type === "Identifier" && typeof node.name === "string" && isRequireName(node.name, scope);
}

function isCreateRequireCallee(node: AstNode | null): boolean {
	if (node?.type === "Identifier") return node.name === "createRequire";
	if (node?.type !== "MemberExpression" || node.computed === true) return false;
	const property = nodeField(node, "property");
	return property?.type === "Identifier" && property.name === "createRequire";
}

function isCreateRequireInit(init: AstNode | null): boolean {
	return init?.type === "CallExpression" && isCreateRequireCallee(nodeField(init, "callee"));
}

function isRequireResolveCallee(node: AstNode | null, scope: Scope): boolean {
	if (node?.type !== "MemberExpression" || node.computed === true) return false;
	const property = nodeField(node, "property");
	return (
		property?.type === "Identifier" &&
		property.name === "resolve" &&
		isRequireCallee(nodeField(node, "object"), scope)
	);
}

function bindingName(pattern: unknown): string | null {
	return isNode(pattern) && pattern.type === "Identifier" && typeof pattern.name === "string" ? pattern.name : null;
}

function collectVariableRequireBindings(declaration: AstNode, scope: Scope): void {
	for (const declarator of nodeList(declaration, "declarations")) {
		const name = bindingName(declarator.id);
		if (!name) {
			if (patternBindsRequire(declarator.id)) scope.shadowsRequire = true;
			continue;
		}
		if (isCreateRequireInit(nodeField(declarator, "init"))) scope.requireNames.add(name);
		else if (name === "require") scope.shadowsRequire = true;
	}
}

function collectBlockRequireBindings(block: AstNode, scope: Scope): void {
	for (const statement of nodeList(block, "body")) {
		if (statement.type === "VariableDeclaration" && statement.kind !== "var") {
			collectVariableRequireBindings(statement, scope);
		}
		if (
			(statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") &&
			patternBindsRequire(nodeField(statement, "id"))
		) {
			scope.shadowsRequire = true;
		}
		if (statement.type === "ForOfStatement" || statement.type === "ForInStatement") {
			const left = nodeField(statement, "left");
			if (left?.type === "VariableDeclaration" && left.kind !== "var") collectVariableRequireBindings(left, scope);
		}
	}
}

interface AnalyzeContext {
	source: string;
	importerPath: string;
	isModule: boolean;
	edits: SpecifierEdit[];
	needsCjsWrapper: boolean;
	deps: string[];
}

function recordImportSpecifier(literal: AstNode | null, ctx: AnalyzeContext): void {
	const range = stringLiteralRange(literal);
	if (!range) return;
	if (isBareSpecifier(range.specifier)) {
		const resolved = resolveInstalledPackageModule(range.specifier, path.dirname(ctx.importerPath), "import");
		if (!resolved) return;
		ctx.edits.push({ start: range.start, end: range.end, text: specifierText(resolved) });
		ctx.deps.push(resolved);
		return;
	}
	if (isLocalPathSpecifier(range.specifier)) {
		const resolved = resolveRelativeSpecifier(range.specifier, ctx.importerPath);
		if (resolved) ctx.deps.push(resolved);
	}
}

function recordRequireCall(call: AstNode, callee: AstNode, args: AstNode[], ctx: AnalyzeContext): void {
	const range = stringLiteralRange(args[0] ?? null);
	if (!range) return;
	if (args.length !== 1) return;
	if (typeof call.start !== "number" || typeof call.end !== "number") return;
	if (typeof callee.start !== "number" || typeof callee.end !== "number") return;

	if (isBareSpecifier(range.specifier)) {
		const resolved = resolveInstalledPackageModule(range.specifier, path.dirname(ctx.importerPath), "require");
		if (!resolved) return;
		ctx.deps.push(resolved);
		if (ctx.isModule) {
			const calleeText = ctx.source.slice(callee.start, callee.end);
			ctx.edits.push({
				start: call.start,
				end: call.end,
				text: `globalThis.${COMPILED_REQUIRE_GLOBAL}(${calleeText}, ${specifierText(resolved)})`,
			});
		} else {
			ctx.edits.push({ start: range.start, end: range.end, text: specifierText(resolved) });
			ctx.needsCjsWrapper = true;
		}
		return;
	}
	if (isLocalPathSpecifier(range.specifier)) {
		const resolved = resolveRelativeSpecifier(range.specifier, ctx.importerPath);
		if (!resolved) return;
		const depKind = preparePackageFile(resolved);
		if (depKind !== "cjs") return;
		if (ctx.isModule) {
			const calleeText = ctx.source.slice(callee.start, callee.end);
			const argText = ctx.source.slice(range.start, range.end);
			ctx.edits.push({
				start: call.start,
				end: call.end,
				text: `globalThis.${COMPILED_REQUIRE_GLOBAL}(${calleeText}, ${argText})`,
			});
		} else {
			ctx.needsCjsWrapper = true;
		}
	}
}

function recordRequireResolveCall(args: AstNode[], ctx: AnalyzeContext): void {
	if (args.length !== 1) return;
	const range = stringLiteralRange(args[0] ?? null);
	if (!range || !isBareSpecifier(range.specifier)) return;
	const resolved = resolveInstalledPackageModule(range.specifier, path.dirname(ctx.importerPath), "require");
	if (!resolved) return;
	ctx.edits.push({ start: range.start, end: range.end, text: specifierText(resolved) });
}

function analyzeProgram(program: AstNode, source: string, importerPath: string, isModule: boolean): AnalysisResult {
	const ctx: AnalyzeContext = { source, importerPath, isModule, edits: [], needsCjsWrapper: false, deps: [] };
	const root: Scope = { parent: null, shadowsRequire: false, requireNames: new Set() };
	for (const statement of nodeList(program, "body")) {
		if (statement.type !== "ImportDeclaration") continue;
		for (const specifier of nodeList(statement, "specifiers")) {
			if (patternBindsRequire(nodeField(specifier, "local"))) root.shadowsRequire = true;
		}
	}
	walk(program, root, ctx);
	return { edits: ctx.edits, needsCjsWrapper: ctx.needsCjsWrapper, deps: ctx.deps };
}

function walk(node: unknown, scope: Scope, ctx: AnalyzeContext): void {
	if (!isNode(node)) return;
	if (isFunction(node)) {
		walkFunction(node, scope, ctx);
		return;
	}
	if (node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock") {
		walkBlock(node, scope, ctx);
		return;
	}
	if (node.type === "CatchClause") {
		const inner: Scope = {
			parent: scope,
			shadowsRequire: patternBindsRequire(nodeField(node, "param")),
			requireNames: new Set(),
		};
		walk(nodeField(node, "body"), inner, ctx);
		return;
	}
	recordNode(node, scope, ctx);
	for (const child of nodeChildren(node)) walk(child, scope, ctx);
}

function isFunction(node: AstNode): boolean {
	return (
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression" ||
		node.type === "ObjectMethod" ||
		node.type === "ClassMethod" ||
		node.type === "ClassPrivateMethod"
	);
}

function walkFunction(node: AstNode, scope: Scope, ctx: AnalyzeContext): void {
	const inner: Scope = { parent: scope, shadowsRequire: false, requireNames: new Set() };
	if (node.type === "FunctionDeclaration" && patternBindsRequire(nodeField(node, "id"))) {
		scope.shadowsRequire = true;
		inner.shadowsRequire = true;
	} else if (patternBindsRequire(nodeField(node, "id"))) {
		inner.shadowsRequire = true;
	}
	for (const param of nodeList(node, "params")) {
		if (patternBindsRequire(param)) inner.shadowsRequire = true;
	}
	const body = nodeField(node, "body");
	if (body?.type === "BlockStatement") markHoistedRequire(body, inner);
	walk(body, inner, ctx);
}

function walkBlock(node: AstNode, scope: Scope, ctx: AnalyzeContext): void {
	const inner: Scope =
		node.type === "Program" ? scope : { parent: scope, shadowsRequire: false, requireNames: new Set() };
	collectBlockRequireBindings(node, inner);
	for (const statement of nodeList(node, "body")) walk(statement, inner, ctx);
}

function markHoistedRequire(node: AstNode, functionScope: Scope): void {
	if (
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression" ||
		node.type === "ClassExpression" ||
		node.type === "ClassDeclaration"
	) {
		return;
	}
	if (node.type === "FunctionDeclaration") {
		if (patternBindsRequire(nodeField(node, "id"))) functionScope.shadowsRequire = true;
		return;
	}
	if (node.type === "VariableDeclaration" && node.kind === "var") {
		if (nodeList(node, "declarations").some(declaration => patternBindsRequire(declaration.id))) {
			functionScope.shadowsRequire = true;
		}
		return;
	}
	for (const child of nodeChildren(node)) {
		if (isNode(child)) markHoistedRequire(child, functionScope);
	}
}

function recordNode(node: AstNode, scope: Scope, ctx: AnalyzeContext): void {
	if (node.type === "ImportDeclaration") {
		if (node.importKind !== "type") recordImportSpecifier(nodeField(node, "source"), ctx);
		return;
	}
	if (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
		if (node.exportKind !== "type") recordImportSpecifier(nodeField(node, "source"), ctx);
		return;
	}
	if (node.type === "ImportExpression") {
		recordImportSpecifier(nodeField(node, "source"), ctx);
		return;
	}
	if (node.type !== "CallExpression") return;
	const callee = nodeField(node, "callee");
	if (!callee) return;
	const args = nodeList(node, "arguments");
	if (isRequireCallee(callee, scope)) {
		recordRequireCall(node, callee, args, ctx);
		return;
	}
	if (callee.type === "CallExpression" && isCreateRequireCallee(nodeField(callee, "callee"))) {
		recordRequireCall(node, callee, args, ctx);
		return;
	}
	if (isRequireResolveCallee(callee, scope)) {
		recordRequireResolveCall(args, ctx);
	}
}

function nodeChildren(node: AstNode): unknown[] {
	const children: unknown[] = [];
	for (const key in node) {
		if (
			key === "loc" ||
			key === "extra" ||
			key === "range" ||
			key === "leadingComments" ||
			key === "trailingComments" ||
			key === "innerComments" ||
			key === "errors" ||
			key === "tokens" ||
			key === "comments"
		) {
			continue;
		}
		const value = node[key];
		if (Array.isArray(value)) children.push(...value);
		else if (value && typeof value === "object") children.push(value);
	}
	return children;
}

function applyEdits(source: string, edits: readonly SpecifierEdit[]): string {
	let rewritten = source;
	for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
		rewritten = `${rewritten.slice(0, edit.start)}${edit.text}${rewritten.slice(edit.end)}`;
	}
	return rewritten;
}

function containsImportMeta(node: unknown): boolean {
	if (!isNode(node)) return false;
	if (node.type === "MetaProperty") {
		const meta = nodeField(node, "meta");
		const property = nodeField(node, "property");
		if (meta?.name === "import" && property?.name === "meta") return true;
	}
	for (const child of nodeChildren(node)) {
		if (containsImportMeta(child)) return true;
	}
	return false;
}

function hasRuntimeModuleSyntax(program: AstNode): boolean {
	for (const statement of nodeList(program, "body")) {
		if (statement.type === "ImportDeclaration" && statement.importKind !== "type") return true;
		if (
			(statement.type === "ExportNamedDeclaration" ||
				statement.type === "ExportAllDeclaration" ||
				statement.type === "ExportDefaultDeclaration") &&
			statement.exportKind !== "type"
		) {
			return true;
		}
	}
	return containsImportMeta(program);
}

function packageIsModule(filename: string, program: AstNode): boolean {
	const extension = path.extname(filename).toLowerCase();
	if (extension === ".mjs" || extension === ".mts") return true;
	if (extension === ".cjs" || extension === ".cts") return false;
	if (hasRuntimeModuleSyntax(program)) return true;
	return nearestPackageType(filename) === "module";
}

function nearestPackageType(filename: string): string | undefined {
	let dir = path.dirname(filename);
	for (;;) {
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const type = (parsed as { type?: unknown }).type;
				// The nearest manifest defines package scope even when it omits `type`.
				return typeof type === "string" ? type : undefined;
			}
		} catch {
			// Keep walking when this directory has no manifest.
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function compileCommonJsSource(source: string, filename: string): string {
	const withoutShebang = source.replace(/^#![^\r\n]*/, "");
	const loader = bunLoaderForPath(filename);
	if (loader === "js") return withoutShebang;
	let transpiler = transpilers.get(loader);
	if (!transpiler) {
		transpiler = new Bun.Transpiler({ loader });
		transpilers.set(loader, transpiler);
	}
	return transpiler.transformSync(withoutShebang);
}

function toModuleNamespace(moduleExports: unknown): Record<string, unknown> {
	const namespace: Record<string, unknown> = Object.create(null);
	const isObjectLike =
		(typeof moduleExports === "object" && moduleExports !== null) || typeof moduleExports === "function";
	// Babel/TypeScript CommonJS output sets __esModule and keeps its default export
	// on `default`; re-export that value rather than wrapping module.exports again.
	const unwrappedDefault =
		isObjectLike && Reflect.get(moduleExports, "__esModule") === true && "default" in moduleExports;
	namespace.default = unwrappedDefault ? Reflect.get(moduleExports, "default") : moduleExports;
	if (isObjectLike) {
		for (const key of Object.keys(moduleExports)) {
			if (key !== "default") namespace[key] = Reflect.get(moduleExports, key);
		}
	}
	return namespace;
}

function registerLoadHook(
	kind: "esm" | "cjs",
	paths: readonly string[],
	onLoad: (args: Bun.OnLoadArgs) => Bun.OnLoadResult,
): void {
	const newPaths = paths.filter(candidate => !hookedPaths.has(pathKey(candidate)));
	if (newPaths.length === 0) return;
	for (const candidate of newPaths) hookedPaths.add(pathKey(candidate));
	const alternation = newPaths.map(pathFilterPattern).join("|");
	const filter = new RegExp(`^(?:${alternation})$`, process.platform === "win32" ? "i" : "");
	Bun.plugin({
		name: `omp:eval-js-pkg-${kind}:${Bun.hash(newPaths.join("\0")).toString(36)}`,
		setup(build) {
			build.onLoad({ filter, namespace: "file" }, onLoad);
		},
	});
}

/** Exact-path regex source accepting either Windows slash direction for a file path. */
function pathFilterPattern(filePath: string): string {
	const windows = process.platform === "win32";
	let pattern = "";
	for (const char of stripWindowsExtendedLengthPathPrefix(filePath)) {
		pattern += char === "/" || (windows && char === "\\") ? "[/\\\\]" : RegExp.escape(char);
	}
	return pattern;
}

function evaluateCompiledCommonJs(modulePath: string): unknown {
	const realPath = realpathOrSelf(modulePath);
	const definition = cjsDefinitions.get(pathKey(modulePath)) ?? cjsDefinitions.get(pathKey(realPath));
	if (!definition) {
		throw new Error(`Missing compiled CommonJS package definition: ${modulePath}`);
	}
	const nativeRequire = createRequire(definition.filename);
	const cacheKey = definition.filename;
	const existing = nativeRequire.cache[cacheKey];
	if (existing) return existing.exports;

	const moduleRecord = {
		id: definition.filename,
		filename: definition.filename,
		path: definition.dirname,
		exports: {},
		require: nativeRequire,
		loaded: false,
		children: [],
		paths: [],
	} as unknown as NodeJS.Module;
	// Register before executing so circular requires observe partial exports and
	// `delete require.cache[file]` invalidates this entry normally.
	nativeRequire.cache[cacheKey] = moduleRecord;

	const resolveWithManifest = Object.assign(
		(id: string, options?: { paths?: string[] }) => {
			if (isBareSpecifier(id) && !options?.paths) {
				const resolved = resolveInstalledPackageModule(id, definition.dirname, "require");
				if (resolved) return resolved;
			}
			return nativeRequire.resolve(id, options);
		},
		{ paths: (request: string) => nativeRequire.resolve.paths(request) },
	);
	const graphRequire = Object.assign(
		(id: string) => {
			if (isBareSpecifier(id)) {
				const resolved = resolveInstalledPackageModule(id, definition.dirname, "require");
				if (resolved) return requireCompiledPackageTarget(nativeRequire, resolved);
			}
			return requireCompiledPackageTarget(nativeRequire, resolveWithManifest(id));
		},
		{
			resolve: resolveWithManifest,
			cache: nativeRequire.cache,
			extensions: nativeRequire.extensions,
			main: nativeRequire.main,
		},
	) as NodeJS.Require;
	moduleRecord.require = graphRequire;

	const execute = new Function("exports", "require", "module", "__filename", "__dirname", definition.source);
	try {
		execute.call(
			moduleRecord.exports,
			moduleRecord.exports,
			graphRequire,
			moduleRecord,
			definition.filename,
			definition.dirname,
		);
		moduleRecord.loaded = true;
		return moduleRecord.exports;
	} catch (error) {
		delete nativeRequire.cache[cacheKey];
		throw error;
	}
}

function requireFromPackage(req: NodeJS.Require, id: string): unknown {
	if (typeof id !== "string" || isBareSpecifier(id)) return req(id);
	return requireCompiledPackageTarget(req, req.resolve(id));
}

function ensureCompiledRequireRegistered(): void {
	if (!Reflect.get(globalThis, COMPILED_REQUIRE_GLOBAL)) {
		Reflect.set(globalThis, COMPILED_REQUIRE_GLOBAL, requireFromPackage);
	}
}

ensureCompiledRequireRegistered();

function recordPrepared(filePath: string, realPath: string, kind: PreparedKind): PreparedKind {
	preparedFiles.set(pathKey(filePath), kind);
	preparedFiles.set(pathKey(realPath), kind);
	return kind;
}

function preparePackageFile(filename: string): PreparedKind {
	const filePath = filesystemPath(filename);
	if (!filePath || !SOURCE_EXTENSIONS.test(filePath)) return "plain";
	const realPath = realpathOrSelf(filePath);
	const cached = preparedFiles.get(pathKey(filePath)) ?? preparedFiles.get(pathKey(realPath));
	if (cached) return cached;
	if (visitingFiles.has(realPath)) return "plain";

	let source: string;
	try {
		source = fs.readFileSync(realPath, "utf8");
	} catch {
		return "plain";
	}
	// `export { x } from "pkg"` contains neither `import` nor `require`.
	if (!source.includes("import") && !source.includes("require") && !source.includes(" from ")) {
		return recordPrepared(filePath, realPath, "plain");
	}

	visitingFiles.add(realPath);
	try {
		const program = parsePackageSource(source, realPath);
		if (!program) return recordPrepared(filePath, realPath, "plain");
		const isModule = packageIsModule(realPath, program);
		const analysis = analyzeProgram(program, source, realPath, isModule);
		for (const dep of analysis.deps) preparePackageFile(dep);

		if (analysis.edits.length === 0 && !analysis.needsCjsWrapper) {
			return recordPrepared(filePath, realPath, "plain");
		}
		const rewritten = analysis.edits.length > 0 ? applyEdits(source, analysis.edits) : source;
		const paths = filePath === realPath ? [realPath] : [filePath, realPath];

		if (isModule) {
			const loader = bunLoaderForPath(realPath);
			for (const entry of paths) esmSources.set(pathKey(entry), rewritten);
			registerLoadHook("esm", paths, args => {
				const contents = esmSources.get(pathKey(args.path)) ?? rewritten;
				return { contents, loader };
			});
			return recordPrepared(filePath, realPath, "esm");
		}

		const definition: CompiledCommonJsDefinition = {
			filename: realPath,
			dirname: path.dirname(realPath),
			source: compileCommonJsSource(rewritten, realPath),
		};
		for (const entry of paths) cjsDefinitions.set(pathKey(entry), definition);
		registerLoadHook("cjs", paths, args => {
			return { exports: toModuleNamespace(evaluateCompiledCommonJs(args.path)), loader: "object" };
		});
		return recordPrepared(filePath, realPath, "cjs");
	} finally {
		visitingFiles.delete(realPath);
	}
}

/**
 * Prepare an installed package file (and any reachable file that imports bare
 * packages or requires a rewritten CommonJS file) to run in place under its
 * original path. Files that only load neighbouring files are left untouched.
 */
export function prepareCompiledPackageEntry(filename: string): void {
	if (packageResolutionMode() !== "compiled") return;
	const filePath = filesystemPath(filename);
	if (!filePath || !isInstalledPackageFile(filePath) || !SOURCE_EXTENSIONS.test(filePath)) return;
	ensureCompiledRequireRegistered();
	preparePackageFile(filePath);
}

/**
 * Load a resolved `require()` target, evaluating rewritten CommonJS package
 * files directly so callers receive `module.exports` instead of Bun's module
 * namespace wrapper.
 */
export function requireCompiledPackageTarget(req: NodeJS.Require, resolved: string): unknown {
	const filePath = filesystemPath(resolved);
	if (!filePath || !SOURCE_EXTENSIONS.test(filePath)) return req(resolved);
	const realPath = realpathOrSelf(filePath);
	const kind = isKnownPackageFile(filePath)
		? preparePackageFile(filePath)
		: (preparedFiles.get(pathKey(realPath)) ?? "plain");
	if (kind === "cjs") return evaluateCompiledCommonJs(realPath);
	return req(resolved);
}

/** How this process resolves bare packages. */
export function packageResolutionMode(): PackageResolutionMode {
	return isCompiledBinary() ? "compiled" : "source";
}

/**
 * In a compiled binary Bun's resolver only finds `<pkg>/index.js` for bare
 * specifiers imported from the real filesystem and ignores `exports`/`main`
 * (Bun #1763). Prepare package files to run rewritten code in place under their
 * original paths, and resolve dotted names the plugin hook does see.
 */
export function installCompiledPackageResolver(): void {
	if (installed || !isCompiledBinary()) return;
	installed = true;
	ensureCompiledRequireRegistered();
	Bun.plugin({
		name: "omp:eval-js-package-entry",
		setup(build) {
			build.onResolve({ filter: /.*/ }, args => {
				if (resolvingPackageFile) return undefined;
				const filename = filesystemPath(args.path);
				if (filename && isKnownPackageFile(filename) && SOURCE_EXTENSIONS.test(filename)) {
					preparePackageFile(filename);
					return undefined;
				}
				if (args.importer && isLocalPathSpecifier(args.path)) {
					const importer = filesystemPath(args.importer);
					if (importer && isKnownPackageFile(importer)) {
						const resolved = resolveRelativeSpecifier(args.path, importer);
						if (resolved && SOURCE_EXTENSIONS.test(resolved)) preparePackageFile(resolved);
					}
					return undefined;
				}
				if (!args.importer || !isBareSpecifier(args.path)) return undefined;
				const baseDir = filesystemPath(args.importer);
				if (!baseDir) return undefined;
				const kind: PackageModuleKind =
					args.kind === "require-call" || args.kind === "require-resolve" ? "require" : "import";
				const resolved = resolveInstalledPackageModule(args.path, path.dirname(baseDir), kind);
				if (!resolved) return undefined;
				preparePackageFile(resolved);
				return { path: resolved, namespace: "file" };
			});
		},
	});
}
