import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	getMemoryRoot,
	refreshMemoryToolDeveloperInstructionsCacheAfterStartup,
	saveLearnedLesson,
} from "@oh-my-pi/pi-coding-agent/memories";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

async function withProjects(
	name: string,
	run: (fx: {
		dir: TempDir;
		agentDir: string;
		projectA: string;
		projectB: string;
		settings: Settings;
	}) => Promise<void>,
): Promise<void> {
	const dir = TempDir.createSync(`memory-cache-key-${name}-`);
	try {
		await run({
			dir,
			agentDir: path.resolve(dir.join("agent")),
			projectA: path.resolve(dir.join("project-a")),
			projectB: path.resolve(dir.join("project-b")),
			settings: Settings.isolated({ "memory.backend": "local" }),
		});
	} finally {
		dir.removeSync();
	}
}

function writeSummary(agentDir: string, cwd: string, text: string): Promise<number> {
	return Bun.write(path.join(getMemoryRoot(agentDir, cwd), "memory_summary.md"), `${text}\n`);
}

describe("in-memory memory instruction cache", () => {
	// Failure mode: `/move` on an unsaved session keeps the session file unset, so the next prompt
	// still injects the previous project's summary and lessons.
	it("reads the destination project's memory after an unsaved session moves", async () => {
		await withProjects("move-unsaved", async ({ dir, agentDir, projectA, projectB, settings }) => {
			await saveLearnedLesson(agentDir, projectA, { content: "Lesson of project A" });
			await writeSummary(agentDir, projectA, "Summary of project A");
			await saveLearnedLesson(agentDir, projectB, { content: "Lesson of project B" });
			await writeSummary(agentDir, projectB, "Summary of project B");

			const manager = SessionManager.inMemory(projectA);
			const session = { sessionManager: manager };
			const sessionFile = manager.getSessionFile();
			const sessionId = manager.getSessionId();
			expect(sessionFile).toBeUndefined();

			const first = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			await saveLearnedLesson(agentDir, projectA, { content: "Lesson added after the first prompt" });
			const held = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			expect(held).toBe(first);
			expect(held).toContain("Lesson of project A");
			expect(held).toContain("Summary of project A");
			expect(held).not.toContain("Lesson added after the first prompt");

			await manager.moveTo(projectB, path.resolve(dir.join("sessions")));
			expect(manager.getSessionFile()).toBe(sessionFile);
			expect(manager.getSessionId()).toBe(sessionId);
			expect(manager.getCwd()).toBe(projectB);

			const moved = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			expect(moved).toContain("Lesson of project B");
			expect(moved).toContain("Summary of project B");
			expect(moved).not.toContain("Lesson of project A");
			expect(moved).not.toContain("Summary of project A");
		});
	});

	// Failure mode: a saved session moved inside the same session directory keeps its file path, so the
	// next prompt still injects the previous project's summary and lessons.
	it("reads the destination project's memory after a saved session moves without changing its file", async () => {
		await withProjects("move-saved", async ({ dir, agentDir, projectA, projectB, settings }) => {
			await saveLearnedLesson(agentDir, projectA, { content: "Lesson of project A" });
			await writeSummary(agentDir, projectA, "Summary of project A");
			await saveLearnedLesson(agentDir, projectB, { content: "Lesson of project B" });
			await writeSummary(agentDir, projectB, "Summary of project B");

			const manager = SessionManager.create(projectA, path.resolve(dir.join("sessions")));
			const session = { sessionManager: manager };
			const sessionFile = manager.getSessionFile();
			const sessionId = manager.getSessionId();
			if (!sessionFile) throw new Error("saved session has no file");

			const first = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			expect(first).toContain("Lesson of project A");
			expect(manager.getSessionFile()).toBe(sessionFile);
			expect(manager.getSessionId()).toBe(sessionId);

			await manager.moveTo(projectB, manager.getSessionDir());
			expect(manager.getSessionFile()).toBe(sessionFile);
			expect(manager.getSessionId()).toBe(sessionId);
			expect(manager.getCwd()).toBe(projectB);

			const moved = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			expect(moved).toContain("Lesson of project B");
			expect(moved).toContain("Summary of project B");
			expect(moved).not.toContain("Lesson of project A");
			expect(moved).not.toContain("Summary of project A");
		});
	});

	// Failure mode: `/new` on an unsaved session mints a new id but the session file stays unset, so the
	// next prompt hides lessons learned after the previous block was cached.
	it("picks up lessons learned before /new when the session file stays unset", async () => {
		await withProjects("new-unsaved", async ({ agentDir, projectA, settings }) => {
			const manager = SessionManager.inMemory(projectA);
			const session = { sessionManager: manager };
			expect(manager.getSessionFile()).toBeUndefined();

			const first = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			await saveLearnedLesson(agentDir, projectA, { content: "Lesson learned before the new session" });
			const held = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			expect(held).toBe(first);
			expect(held ?? "").not.toContain("Lesson learned before the new session");

			const sessionId = manager.getSessionId();
			await manager.newSession();
			expect(manager.getSessionFile()).toBeUndefined();
			expect(manager.getSessionId()).not.toBe(sessionId);
			expect(manager.getCwd()).toBe(projectA);

			const next = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			expect(next ?? "").toContain("Lesson learned before the new session");
		});
	});

	// Failure mode: startup refresh after a move that kept the session file copies the previous
	// project's lessons into the destination project's summary.
	it("does not copy the previous project's lessons when startup refresh follows a move", async () => {
		await withProjects("refresh-move", async ({ dir, agentDir, projectA, projectB, settings }) => {
			await saveLearnedLesson(agentDir, projectA, { content: "Lesson of project A" });
			const manager = SessionManager.create(projectA, path.resolve(dir.join("sessions")));
			const session = { sessionManager: manager };
			const sessionFile = manager.getSessionFile();
			const sessionId = manager.getSessionId();
			if (!sessionFile) throw new Error("saved session has no file");

			const first = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			expect(first).toContain("Lesson of project A");

			await manager.moveTo(projectB, manager.getSessionDir());
			expect(manager.getSessionFile()).toBe(sessionFile);
			expect(manager.getSessionId()).toBe(sessionId);
			await writeSummary(agentDir, projectB, "Summary of project B");

			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(session, agentDir, manager.getCwd(), settings);
			const refreshed = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			expect(refreshed).toContain("Summary of project B");
			expect(refreshed).not.toContain("Lesson of project A");
		});
	});

	// Failure mode: startup refresh after `/new` on an unsaved session copies the previous session's
	// frozen lessons forward, hiding the lessons the shared baseline already has.
	it("does not copy the previous session's lessons when startup refresh follows /new", async () => {
		await withProjects("refresh-new", async ({ agentDir, projectA, settings }) => {
			await saveLearnedLesson(agentDir, projectA, { content: "Lesson frozen in the first session" });
			const manager = SessionManager.inMemory(projectA);
			const session = { sessionManager: manager };
			const first = await buildMemoryToolDeveloperInstructions(agentDir, manager.getCwd(), settings, session);
			expect(first).toContain("Lesson frozen in the first session");

			await Bun.write(
				path.join(getMemoryRoot(agentDir, projectA), "learned.md"),
				"- Lesson visible to the next session\n",
			);
			const baseline = await buildMemoryToolDeveloperInstructions(agentDir, projectA, settings);
			expect(baseline).toContain("Lesson visible to the next session");
			expect(baseline).not.toContain("Lesson frozen in the first session");
			await writeSummary(agentDir, projectA, "Summary adopted after startup");

			const sessionId = manager.getSessionId();
			expect(manager.getSessionFile()).toBeUndefined();
			await manager.newSession();
			expect(manager.getSessionFile()).toBeUndefined();
			expect(manager.getSessionId()).not.toBe(sessionId);

			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(session, agentDir, projectA, settings);
			const refreshed = await buildMemoryToolDeveloperInstructions(agentDir, projectA, settings, session);
			expect(refreshed).toContain("Summary adopted after startup");
			expect(refreshed).toContain("Lesson visible to the next session");
			expect(refreshed).not.toContain("Lesson frozen in the first session");
		});
	});
});
