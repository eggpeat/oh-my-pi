import type { LinterClient, ServerConfig } from "../../lsp/types";
import { LspLinterClient } from "./lsp-linter-client";

/**
 * Linter client implementations: a common format/lint API over LSP, CLI tools, or other mechanisms.
 */
export { BiomeClient } from "./biome-client";
export { LspLinterClient } from "./lsp-linter-client";
export { SwiftLintClient } from "./swiftlint-client";

// Cache of linter clients by server name, binary, session cwd and working folder: two projects
// of one session must not share the first project's CLI process.
const clientCache = new Map<string, LinterClient>();

/** Get or create a linter client; uses the server's custom factory if provided, otherwise LSP. */
export function getLinterClient(serverName: string, config: ServerConfig, cwd: string): LinterClient {
	// A CLI linter runs in the project its config discovered; the LSP-backed client keeps the
	// session cwd so its client is reaped and reloaded with the session's other servers.
	const runDir = config.rootDir ?? cwd;
	const binary = config.resolvedCommand ?? config.command;
	const key = `${serverName}:${binary}:${cwd}:${runDir}`;
	let client = clientCache.get(key);
	if (!client) {
		client = config.createClient ? config.createClient(config, runDir) : LspLinterClient.create(config, cwd);
		clientCache.set(key, client);
	}
	return client;
}
