import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as agentBridge from "@oh-my-pi/pi-coding-agent/eval/agent-bridge";
import { runEvalBudget } from "@oh-my-pi/pi-coding-agent/eval/budget-bridge";
import { runEvalCancel, runEvalStatus, runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as taskDiscovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as taskExecutor from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { cfgTaskIsolationEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const managers = new Set<AsyncJobManager>();

function createResult(output: number, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id: "0-Task",
		agent: "task",
		agentSource: "bundled",
		task: "do work",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
		usage: {
			input: 9_000,
			output,
			cacheRead: 8_000,
			cacheWrite: 7_000,
			totalTokens: 24_000 + output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		...overrides,
	};
}

function createBudgetSession(sessionManager: SessionManager): ToolSession {
	const asyncJobManager = new AsyncJobManager({});
	managers.add(asyncJobManager);
	return {
		cwd: "/tmp",
		settings: Settings.isolated(),
		asyncJobManager,
		getSessionSpawns: () => "*",
		getSessionFile: () => null,
		getTurnBudget: () => sessionManager.getTurnBudget(),
		recordEvalSubagentUsage: (output: number) => sessionManager.recordEvalSubagentOutput(output),
	} as unknown as ToolSession;
}

afterEach(async () => {
	vi.restoreAllMocks();
	agentBridge.releaseEvalAgentHandles?.("Main");
	agentBridge.releaseEvalAgentHandles?.("Other");
	await Promise.all([...managers].map(manager => manager.dispose()));
	managers.clear();
});

function mockTaskAgent() {
	return vi.spyOn(taskDiscovery, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "Task agent", systemPrompt: "Handle task", source: "bundled" }],
		projectAgentsDir: null,
	});
}

describe("runEvalAgent turn budget", () => {
	it.each([
		{
			name: "a successful run",
			isolated: false,
			mock: () => vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(createResult(1_234)),
			error: undefined,
			spent: 1_234,
		},
		{
			name: "a failed run, exactly once",
			isolated: false,
			mock: () =>
				vi
					.spyOn(taskExecutor, "runSubprocess")
					.mockResolvedValue(createResult(2_345, { exitCode: 1, error: "agent failed", stderr: "agent failed" })),
			error: "agent failed",
			spent: 2_345,
		},
		{
			name: "an isolated run before a later cleanup failure",
			isolated: true,
			mock: () => {
				vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: "/tmp" });
				return vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockImplementation(async options => {
					options.onSubprocessResult?.(createResult(4_567));
					throw new Error("cleanup failed");
				});
			},
			error: "cleanup failed",
			spent: 4_567,
		},
	])("charges output tokens only for $name", async ({ isolated, mock, error, spent }) => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.beginTurnBudget(100_000, true);
		const session = createBudgetSession(sessionManager);
		if (isolated) cfgTaskIsolationEnabled.set(session.settings, true);
		mockTaskAgent();
		mock();

		const handle = await agentBridge.runEvalAgent({ prompt: "do work", agent: "task", isolated }, { session });
		const [snapshot] = (await runEvalWait({ items: [{ kind: "agent", id: handle.id }] }, { session })).items;
		if (error) expect(snapshot).toMatchObject({ status: "failed", error: expect.stringContaining(error) });
		else expect(snapshot?.status).toBe("completed");
		expect(sessionManager.getTurnBudget()).toEqual({ total: 100_000, spent, hard: true });
	});

	it("blocks agent() once the Goal Mode budget budget() reports as hard is exhausted", async () => {
		const discover = vi.spyOn(taskDiscovery, "discoverAgents");
		const session = {
			...createBudgetSession(SessionManager.inMemory()),
			getGoalModeState: () => ({ enabled: true, goal: { tokenBudget: 20, tokensUsed: 20 } }),
		} as unknown as ToolSession;

		expect(await runEvalBudget({}, { session })).toEqual({ total: 20, spent: 20, hard: true });
		await expect(agentBridge.runEvalAgent({ prompt: "do work", agent: "task" }, { session })).rejects.toThrow(
			"Goal Mode token budget exhausted (20/20 tokens)",
		);
		expect(discover).not.toHaveBeenCalled();
	});

	it("does not route ordinary task subagents through the eval budget accumulator", async () => {
		const recordEvalSubagentUsage = vi.fn();
		const session = {
			cwd: "/tmp",
			settings: Settings.isolated(),
			getSessionSpawns: () => "*",
			getSessionFile: () => null,
			recordEvalSubagentUsage,
		} as unknown as ToolSession;
		mockTaskAgent();
		vi.spyOn(taskExecutor, "runSubprocess").mockResolvedValue(createResult(3_456));

		await runStructuredSubagent({ session, invocationKind: "task", assignment: "do work", agent: "task" });

		expect(recordEvalSubagentUsage).not.toHaveBeenCalled();
	});
});

describe("runEvalAgent handle retention", () => {
	function createHandleSession(manager: AsyncJobManager, ownerId = "Main"): ToolSession {
		return {
			cwd: "/tmp",
			settings: Settings.isolated(),
			asyncJobManager: manager,
			getAgentId: () => ownerId,
			getSessionSpawns: () => "*",
			getSessionFile: () => null,
		} as unknown as ToolSession;
	}

	it("retains completed, structured, failed, and cancelled agent results after job-row eviction", async () => {
		const manager = new AsyncJobManager({ retentionMs: 0 });
		managers.add(manager);
		const session = createHandleSession(manager);
		const otherSession = createHandleSession(manager, "Other");
		mockTaskAgent();
		const slowGate = Promise.withResolvers<void>();
		const cancelStarted = Promise.withResolvers<void>();
		vi.spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => {
			if (options.assignment === "slow") {
				await slowGate.promise;
				return createResult(1, { output: "slow-done" });
			}
			if (options.assignment === "structured") {
				return createResult(1, {
					output: "not JSON",
					structuredOutput: { source: "caller", mode: "permissive", status: "valid", data: { ok: true } },
				});
			}
			if (options.assignment === "failed") {
				return createResult(1, { exitCode: 1, output: "", error: "boom", stderr: "boom" });
			}
			if (options.assignment === "cancelled") {
				cancelStarted.resolve();
				const aborted = Promise.withResolvers<never>();
				options.signal?.addEventListener("abort", () => aborted.reject(new Error("cancelled by user")), {
					once: true,
				});
				return await aborted.promise;
			}
			if (options.assignment === "other") {
				return createResult(1, { output: "other-done" });
			}
			return createResult(1, { output: "fast-done" });
		});

		const fast = await agentBridge.runEvalAgent({ prompt: "fast", agent: "task" }, { session });
		const structured = await agentBridge.runEvalAgent(
			{ prompt: "structured", agent: "task", schema: { type: "object" } },
			{ session },
		);
		const failed = await agentBridge.runEvalAgent({ prompt: "failed", agent: "task" }, { session });
		const cancelled = await agentBridge.runEvalAgent({ prompt: "cancelled", agent: "task" }, { session });
		const slow = await agentBridge.runEvalAgent({ prompt: "slow", agent: "task" }, { session });
		const other = await agentBridge.runEvalAgent({ prompt: "other", agent: "task" }, { session: otherSession });

		const fastJob = manager.getJob(fast.id);
		const structuredJob = manager.getJob(structured.id);
		const failedJob = manager.getJob(failed.id);
		const otherJob = manager.getJob(other.id);
		await cancelStarted.promise;
		const cancelledJob = manager.getJob(cancelled.id);
		expect(manager.cancel(cancelled.id, { ownerId: "Main" })).toBe(true);
		await Promise.all([
			fastJob?.promise,
			structuredJob?.promise,
			failedJob?.promise,
			cancelledJob?.promise,
			otherJob?.promise,
		]);

		// Every finished job row has already been evicted while `slow` is still running.
		expect(manager.getJob(fast.id)).toBeUndefined();
		expect(manager.getJob(structured.id)).toBeUndefined();
		expect(manager.getJob(failed.id)).toBeUndefined();
		expect(manager.getJob(cancelled.id)).toBeUndefined();
		expect(manager.getJob(other.id)).toBeUndefined();
		expect(manager.getJob(slow.id)?.status).toBe("running");

		expect(runEvalStatus({ item: { kind: "agent", id: fast.id } }, { session })).toEqual({
			kind: "agent",
			id: fast.id,
			status: "completed",
			text: "fast-done",
		});
		expect(runEvalStatus({ item: { kind: "agent", id: structured.id } }, { session })).toEqual({
			kind: "agent",
			id: structured.id,
			status: "completed",
			text: "not JSON",
			data: { ok: true },
		});
		expect(runEvalStatus({ item: { kind: "agent", id: failed.id } }, { session })).toEqual({
			kind: "agent",
			id: failed.id,
			status: "failed",
			error: "boom",
		});
		expect(runEvalStatus({ item: { kind: "agent", id: cancelled.id } }, { session })).toMatchObject({
			kind: "agent",
			id: cancelled.id,
			status: "cancelled",
		});
		expect(runEvalCancel({ item: { kind: "agent", id: fast.id } }, { session })).toEqual({ cancelled: false });

		const waiting = runEvalWait(
			{
				items: [
					{ kind: "agent", id: fast.id },
					{ kind: "agent", id: structured.id },
					{ kind: "agent", id: failed.id },
					{ kind: "agent", id: cancelled.id },
					{ kind: "agent", id: slow.id },
				],
				raiseErrors: false,
			},
			{ session },
		);
		slowGate.resolve();
		const waited = await waiting;
		expect(waited.items).toEqual([
			{ kind: "agent", id: fast.id, status: "completed", text: "fast-done" },
			{ kind: "agent", id: structured.id, status: "completed", text: "not JSON", data: { ok: true } },
			{ kind: "agent", id: failed.id, status: "failed", error: "boom" },
			expect.objectContaining({ kind: "agent", id: cancelled.id, status: "cancelled" }),
			{ kind: "agent", id: slow.id, status: "completed", text: "slow-done" },
		]);

		// Foreign-owned retained handles still fail when raiseErrors is true (default),
		// and occupy their slot when raiseErrors is false without aborting siblings.
		await expect(runEvalWait({ items: [{ kind: "agent", id: other.id }] }, { session })).rejects.toThrow(
			`unknown agent handle ${other.id}`,
		);
		const mixed = await runEvalWait(
			{
				items: [
					{ kind: "agent", id: other.id },
					{ kind: "agent", id: fast.id },
				],
				raiseErrors: false,
			},
			{ session },
		);
		expect(mixed.items).toEqual([
			{
				kind: "agent",
				id: other.id,
				status: "failed",
				error: expect.stringContaining(`unknown agent handle ${other.id}`),
			},
			{ kind: "agent", id: fast.id, status: "completed", text: "fast-done" },
		]);

		// Releasing an owner clears only that owner's retained entries.
		agentBridge.releaseEvalAgentHandles("Main");
		await expect(runEvalWait({ items: [{ kind: "agent", id: fast.id }] }, { session })).rejects.toThrow(
			`unknown agent handle ${fast.id}`,
		);
		expect(await runEvalWait({ items: [{ kind: "agent", id: other.id }] }, { session: otherSession })).toEqual({
			items: [{ kind: "agent", id: other.id, status: "completed", text: "other-done" }],
		});
	});
});
