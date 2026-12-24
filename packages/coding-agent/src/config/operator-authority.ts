/**
 * Operator-only settings for permission checks a repository must never satisfy.
 *
 * `auth.broker.extensions`, `auth.gateway.extensions` and `plugins.doctor.loadExtensions` are read
 * through `operatorValue`, which drops every project settings file. A project `.env` still reached
 * the operator layers: it names overlay files through `PI_CONFIG_FILES`, and the agent directory
 * whose `config.yml` is the global layer through `PI_CODING_AGENT_DIR`. The checks below resolve
 * both from the operator's own environment, and reload the settings from it whenever the instance
 * under check read either from the project.
 */
import * as path from "node:path";
import { operatorEnvValue, resolveAgentDirFromEnv } from "@oh-my-pi/pi-utils";
import { configOverlayPaths } from "./config-overlays";
import { Settings } from "./settings";

/** Names a project `.env` must not decide for an authority check: they pick the config files and the agent directory. */
const AUTHORITY_ENV_NAMES = [
	"PI_CONFIG_FILES",
	"PI_CODING_AGENT_DIR",
	"PI_CONFIG_DIR",
	"OMP_PROFILE",
	"PI_PROFILE",
] as const;

/** The process environment without the project `.env`'s choices of {@link AUTHORITY_ENV_NAMES}. */
function operatorEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const name of AUTHORITY_ENV_NAMES) {
		const value = operatorEnvValue(name);
		if (value === undefined) delete env[name];
		else env[name] = value;
	}
	return env;
}

/**
 * `settings` itself while every layer it read came from the operator's own environment and files;
 * otherwise the settings the operator's environment resolves to, keeping the overlays and agent
 * directory the caller passed explicitly. Runtime overrides of an instance that read a project
 * choice are not carried over: these checks run in commands that take none.
 */
export async function operatorAuthoritySettings(settings: Settings): Promise<Settings> {
	const env = operatorEnv();
	const cwd = settings.getCwd();
	const agentDir = resolveAgentDirFromEnv(env);
	const files = settings.getConfigFiles();
	const overlays = configOverlayPaths(cwd, [], env);
	const projectOverlays = configOverlayPaths(cwd).filter(file => !overlays.includes(file) && files.includes(file));
	// The environment chose the instance's agent dir, and it is not the operator's.
	const envAgentDir = resolveAgentDirFromEnv(process.env);
	const projectAgentDir =
		path.resolve(settings.getAgentDir()) === path.resolve(envAgentDir) &&
		path.resolve(envAgentDir) !== path.resolve(agentDir);
	if (projectOverlays.length === 0 && !projectAgentDir) return settings;
	const passedFiles = files.filter(file => !projectOverlays.includes(file) && !overlays.includes(file));
	return Settings.loadReadOnly({ cwd, agentDir, configFiles: passedFiles, overlayEnv: env });
}
