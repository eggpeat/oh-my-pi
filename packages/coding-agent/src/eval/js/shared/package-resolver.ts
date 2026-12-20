import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseBabel, type ParserPlugin } from "@babel/parser";
import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import {
	isBareSpecifier,
	isLocalPathSpecifier,
	type PackageModuleKind,
	resolveInstalledPackageModule,
} from "@oh-my-pi/pi-utils/package-resolution";

let installed = false;
let pinRelativeSpecifiers = false;
let resolvingPackageFile = false;

const rewrittenFiles = new Map<string, string>();
const SOURCE_EXTENSIONS = /\.(?:mjs|cjs|jsx|mts|cts|tsx|js|ts)$/;
const NODE_MODULES_SEGMENT = `${path.sep}node_modules${path.sep}`;

interface AstNode {
	type: string;
	start?: number | null;
	end?: number | null;
	name?: string;
	kind?: string;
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
	if (!path.isAbsolute(filename) || filename.includes("$bunfs")) return undefined;
	return filename;
}

function isInstalledPackageFile(filename: string): boolean {
	return filename.includes(NODE_MODULES_SEGMENT);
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
	return JSON.stringify(resolved.replaceAll("\\", "/"));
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

function replacementFor(specifier: string, importerPath: string, kind: PackageModuleKind): string | null {
	if (pinRelativeSpecifiers && isLocalPathSpecifier(specifier) && !path.isAbsolute(specifier)) {
		const resolved = resolveRelativeSpecifier(specifier, importerPath);
		return resolved ? specifierText(resolved) : null;
	}
	if (!isBareSpecifier(specifier)) return null;
	const resolved = resolveInstalledPackageModule(specifier, path.dirname(importerPath), kind);
	return resolved ? specifierText(resolved) : null;
}

function recordSpecifier(
	literal: AstNode | null,
	importerPath: string,
	kind: PackageModuleKind,
	edits: SpecifierEdit[],
): void {
	const range = stringLiteralRange(literal);
	if (!range) return;
	const text = replacementFor(range.specifier, importerPath, kind);
	if (!text) return;
	edits.push({ start: range.start, end: range.end, text });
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

function collectEdits(program: AstNode, importerPath: string): SpecifierEdit[] {
	const edits: SpecifierEdit[] = [];
	const root: Scope = { parent: null, shadowsRequire: false, requireNames: new Set() };
	for (const statement of nodeList(program, "body")) {
		if (statement.type !== "ImportDeclaration") continue;
		for (const specifier of nodeList(statement, "specifiers")) {
			if (patternBindsRequire(nodeField(specifier, "local"))) root.shadowsRequire = true;
		}
	}
	walk(program, root, importerPath, edits);
	return edits;
}

function walk(node: unknown, scope: Scope, importerPath: string, edits: SpecifierEdit[]): void {
	if (!isNode(node)) return;
	if (isFunction(node)) {
		walkFunction(node, scope, importerPath, edits);
		return;
	}
	if (node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock") {
		walkBlock(node, scope, importerPath, edits);
		return;
	}
	if (node.type === "CatchClause") {
		const inner: Scope = {
			parent: scope,
			shadowsRequire: patternBindsRequire(nodeField(node, "param")),
			requireNames: new Set(),
		};
		walk(nodeField(node, "body"), inner, importerPath, edits);
		return;
	}
	recordNode(node, scope, importerPath, edits);
	for (const child of nodeChildren(node)) walk(child, scope, importerPath, edits);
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

function walkFunction(node: AstNode, scope: Scope, importerPath: string, edits: SpecifierEdit[]): void {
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
	walk(body, inner, importerPath, edits);
}

function walkBlock(node: AstNode, scope: Scope, importerPath: string, edits: SpecifierEdit[]): void {
	const inner: Scope =
		node.type === "Program" ? scope : { parent: scope, shadowsRequire: false, requireNames: new Set() };
	collectBlockRequireBindings(node, inner);
	for (const statement of nodeList(node, "body")) walk(statement, inner, importerPath, edits);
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

function recordNode(node: AstNode, scope: Scope, importerPath: string, edits: SpecifierEdit[]): void {
	if (
		node.type === "ImportDeclaration" ||
		node.type === "ExportNamedDeclaration" ||
		node.type === "ExportAllDeclaration" ||
		node.type === "ImportExpression"
	) {
		recordSpecifier(nodeField(node, "source"), importerPath, "import", edits);
		return;
	}
	if (node.type !== "CallExpression") return;
	const callee = nodeField(node, "callee");
	const args = nodeList(node, "arguments");
	if (isRequireCallee(callee, scope)) {
		recordSpecifier(args[0] ?? null, importerPath, "require", edits);
		return;
	}
	if (callee?.type === "CallExpression" && isCreateRequireCallee(nodeField(callee, "callee"))) {
		recordSpecifier(args[0] ?? null, importerPath, "require", edits);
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

function rewriteSource(source: string, importerPath: string, pinRelatives: boolean): string {
	// `export { x } from "pkg"` contains neither `import` nor `require`.
	if (!source.includes("import") && !source.includes("require") && !source.includes(" from ")) return source;
	const previous = pinRelativeSpecifiers;
	pinRelativeSpecifiers = pinRelatives;
	try {
		const program = parsePackageSource(source, importerPath);
		if (!program) return source;
		return applyEdits(source, collectEdits(program, importerPath));
	} finally {
		pinRelativeSpecifiers = previous;
	}
}

function packageIsModule(filename: string, source: string): boolean {
	const extension = path.extname(filename).toLowerCase();
	if (extension === ".mjs" || extension === ".mts") return true;
	if (extension === ".cjs" || extension === ".cts") return false;
	const program = parsePackageSource(source, filename);
	if (program?.sourceType === "module") return true;
	if (program?.sourceType === "script") return false;
	return nearestPackageType(filename) === "module";
}

function nearestPackageType(filename: string): string | undefined {
	let dir = path.dirname(filename);
	for (;;) {
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const type = (parsed as { type?: unknown }).type;
				if (typeof type === "string") return type;
			}
		} catch {
			// Keep walking when this directory has no manifest.
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function tempExtension(filename: string, module: boolean): string {
	const extension = path.extname(filename).toLowerCase();
	if (extension === ".ts" || extension === ".tsx" || extension === ".mts" || extension === ".cts") return extension;
	return module ? ".mjs" : ".cjs";
}

/**
 * Rewrite bare `import` and `require` calls in an installed package file to the
 * absolute files its dependencies' `package.json` declare, and return that
 * rewritten file. Unchanged files are returned as-is.
 *
 * Bun's compiled resolver ignores those manifests, and its plugin hook does not
 * run for package names without a dot or colon, so the names have to be gone
 * before Bun executes the file. The copy lives outside the package so a moved
 * CommonJS file is still loaded as CommonJS, and relative specifiers are pinned
 * to absolute paths for the same reason.
 */
export function rewriteInstalledPackageFile(filename: string): string {
	const filePath = filesystemPath(filename);
	if (!filePath || !isInstalledPackageFile(filePath) || !SOURCE_EXTENSIONS.test(filePath)) return filename;
	const cached = rewrittenFiles.get(filePath);
	if (cached) return cached;
	let source: string;
	try {
		source = fs.readFileSync(filePath, "utf8");
	} catch {
		return filename;
	}
	const module = packageIsModule(filePath, source);
	const contents = rewriteSource(source, filePath, true);
	if (contents === source) {
		rewrittenFiles.set(filePath, filePath);
		return filePath;
	}
	const dir = path.join(os.tmpdir(), "omp-eval-pkg");
	fs.mkdirSync(dir, { recursive: true });
	const dest = path.join(dir, `${Bun.hash(filePath).toString(16)}${tempExtension(filePath, module)}`);
	fs.writeFileSync(dest, contents);
	rewrittenFiles.set(filePath, dest);
	return dest;
}

/**
 * In a compiled binary Bun's resolver only finds `<pkg>/index.js` for bare
 * specifiers imported from the real filesystem and ignores `exports`/`main`
 * (Bun #1763). Rewrite package files before they run, and resolve dotted names
 * the plugin hook does see.
 */
export function installCompiledPackageResolver(): void {
	if (installed || !isCompiledBinary()) return;
	installed = true;
	Bun.plugin({
		name: "omp:eval-js-package-entry",
		setup(build) {
			build.onResolve({ filter: /.*/ }, args => {
				if (resolvingPackageFile) return undefined;
				const filename = filesystemPath(args.path);
				if (filename && isInstalledPackageFile(filename) && SOURCE_EXTENSIONS.test(filename)) {
					const rewritten = rewriteInstalledPackageFile(filename);
					if (rewritten !== filename) return { path: rewritten };
				}
				if (!args.importer || !isBareSpecifier(args.path)) return undefined;
				const baseDir = filesystemPath(args.importer);
				if (!baseDir) return undefined;
				const kind: PackageModuleKind =
					args.kind === "require-call" || args.kind === "require-resolve" ? "require" : "import";
				const resolved = resolveInstalledPackageModule(args.path, path.dirname(baseDir), kind);
				return resolved ? { path: rewriteInstalledPackageFile(resolved), namespace: "file" } : undefined;
			});
		},
	});
}
