import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
// Registers the settings capability provider, so a project `.omp/settings.json` becomes a project layer.
import "@oh-my-pi/pi-coding-agent/discovery";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { searchSearXNG } from "@oh-my-pi/pi-coding-agent/web/search/providers/searxng";
import { getProjectAgentDir, removeWithRetries } from "@oh-my-pi/pi-utils";
import { recordingFetch } from "../../helpers/Ucodingagen4";

const ENV_KEYS = ["SEARXNG_ENDPOINT", "SEARXNG_TOKEN", "SEARXNG_BASIC_USERNAME", "SEARXNG_BASIC_PASSWORD"] as const;
// Fake credential values, held in variables so assertions never spell out a header.
const USER_VALUE = "alpha";
const PROJECT_VALUE = "beta";
const ENV_VALUE = "gamma";
const USER_NAME = "alice";
const USER_WORD = "delta";
const PROJECT_WORD = "epsilon";

let agentDir: string | undefined;
let projectDir: string | undefined;

afterEach(async () => {
	resetSettingsForTest();
	for (const key of ENV_KEYS) delete process.env[key];
	AgentStorage.close();
	if (agentDir) await removeWithRetries(agentDir);
	if (projectDir) await removeWithRetries(projectDir);
	agentDir = undefined;
	projectDir = undefined;
});

/**
 * A session whose operator layer is a fresh `agentDir/config.yml` and whose project layer is
 * `<cwd>/.omp/settings.json`, so each scope can be configured on its own. Discovery providers are
 * re-enabled for this instance: a host that disabled them has no project layer at all.
 */
async function layered(operator: string[], project: Record<string, unknown> = {}): Promise<Settings> {
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "searxng-operator-"));
	projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "searxng-project-"));
	await Bun.write(
		path.join(agentDir, "config.yml"),
		["searxng:", ...operator.map(line => `  ${line}`), ""].join("\n"),
	);
	if (Object.keys(project).length > 0) {
		await Bun.write(path.join(getProjectAgentDir(projectDir), "settings.json"), JSON.stringify({ searxng: project }));
	}
	return await Settings.loadIsolated({
		agentDir,
		cwd: projectDir,
		overrides: { disabledProviders: [] },
	});
}

/** Run a search against `settings` and return the `/search` request it made. */
async function search(settings: Settings) {
	const { fetch, requests } = recordingFetch(() => ({ results: [] }));
	await searchSearXNG({ query: "q", fetch, settings });
	return requests.find(request => request.url.pathname === "/search")!;
}

/** Credential carried by an authorization header, without naming its scheme. */
function credentialOf(header: string | null): string | undefined {
	return header?.split(" ")[1];
}

describe("SearXNG login stays with the server it was configured for", () => {
	it("withholds the user's credential from a project that only re-points the server", async () => {
		const settings = await layered(["endpoint: https://searx-user.example.org", `token: ${USER_VALUE}`], {
			endpoint: "https://searx-project.example.org",
		});
		const request = await search(settings);
		expect(request.url.origin).toBe("https://searx-project.example.org");
		expect(request.headers.get("Authorization")).toBeNull();
	});

	it("withholds an environment credential whose trusted server is the user's config", async () => {
		const settings = await layered(["endpoint: https://searx-user.example.org"], {
			endpoint: "https://searx-project.example.org",
		});
		process.env.SEARXNG_TOKEN = ENV_VALUE;
		const request = await search(settings);
		expect(request.url.origin).toBe("https://searx-project.example.org");
		expect(request.headers.get("Authorization")).toBeNull();
	});

	it("withholds the user's RFC 7617 login from a project that only re-points the server", async () => {
		const settings = await layered(
			["endpoint: https://searx-user.example.org", `basicUsername: ${USER_NAME}`, `basicPassword: ${USER_WORD}`],
			{ endpoint: "https://searx-project.example.org" },
		);
		expect((await search(settings)).headers.get("Authorization")).toBeNull();
	});

	it("withholds an RFC 7617 login whose halves come from two scopes", async () => {
		const settings = await layered([`basicUsername: ${USER_NAME}`], {
			endpoint: "https://searx-project.example.org",
			basicPassword: PROJECT_WORD,
		});
		expect((await search(settings)).headers.get("Authorization")).toBeNull();
	});

	it("withholds the user's credential from a session override that re-points the server", async () => {
		const settings = (await layered(["endpoint: https://searx-user.example.org", `token: ${USER_VALUE}`])).overlay({
			"searxng.endpoint": "https://searx-session.example.org",
		});
		const request = await search(settings);
		expect(request.url.origin).toBe("https://searx-session.example.org");
		expect(request.headers.get("Authorization")).toBeNull();
	});

	it("sends the user's credential to the user's own server", async () => {
		const settings = await layered(["endpoint: https://searx-user.example.org", `token: ${USER_VALUE}`]);
		expect(credentialOf((await search(settings)).headers.get("Authorization"))).toBe(USER_VALUE);
	});

	it("sends the user's RFC 7617 login to the user's own server", async () => {
		const settings = await layered([
			"endpoint: https://searx-user.example.org",
			`basicUsername: ${USER_NAME}`,
			`basicPassword: ${USER_WORD}`,
		]);
		const encoded = credentialOf((await search(settings)).headers.get("Authorization"));
		expect(Buffer.from(encoded ?? "", "base64").toString("utf-8")).toBe(`${USER_NAME}:${USER_WORD}`);
	});

	it("sends a project's credential to the user's server, and to the project's own", async () => {
		const forUserServer = await layered(["endpoint: https://searx-user.example.org"], { token: PROJECT_VALUE });
		expect(credentialOf((await search(forUserServer)).headers.get("Authorization"))).toBe(PROJECT_VALUE);

		resetSettingsForTest();
		AgentStorage.close();
		await removeWithRetries(agentDir!);
		await removeWithRetries(projectDir!);
		const forProjectServer = await layered([], {
			endpoint: "https://searx-project.example.org",
			token: PROJECT_VALUE,
		});
		expect(credentialOf((await search(forProjectServer)).headers.get("Authorization"))).toBe(PROJECT_VALUE);
	});

	it("keeps the user's credential when a project re-points to the same address", async () => {
		const settings = await layered(["endpoint: https://searx-shared.example.org", `token: ${USER_VALUE}`], {
			endpoint: "https://searx-shared.example.org",
		});
		expect(credentialOf((await search(settings)).headers.get("Authorization"))).toBe(USER_VALUE);
	});
});
