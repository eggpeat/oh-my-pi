import { afterEach, expect, test } from "bun:test";
import { AsyncJobManager } from "../../src/async";
import { runEvalCancel, runEvalStatus, runEvalWait } from "../../src/eval/handle-bridge";
import type { ToolSession } from "../../src/tools";

const managers: AsyncJobManager[] = [];
afterEach(async () => {
	await Promise.all(managers.splice(0).map(manager => manager.dispose()));
});

function sessionFor(manager: AsyncJobManager, ownerId = "Main"): ToolSession {
	return { asyncJobManager: manager, getAgentId: () => ownerId } as Partial<ToolSession> as ToolSession;
}

test("evicted agent handle still reports status and cancel", async () => {
	const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 10 });
	managers.push(manager);
	manager.register("task", "agent-1", async () => "done", { id: "agent-1", ownerId: "Main", agentId: "agent-1" });
	await manager.getJob("agent-1")?.promise;
	const session = sessionFor(manager);
	await runEvalWait({ items: [{ kind: "agent", id: "agent-1" }] }, { session });
	await Bun.sleep(30);
	expect(manager.getJob("agent-1")).toBeUndefined();
	expect(manager.getEvictedJob("agent-1", { ownerId: "Main" })?.reason).toBe("expired");

	expect(runEvalStatus({ item: { kind: "agent", id: "agent-1" } }, { session })).toEqual({
		kind: "agent",
		id: "agent-1",
		status: "completed",
	});
	expect(runEvalCancel({ item: { kind: "agent", id: "agent-1" } }, { session })).toEqual({ cancelled: false });
	await expect(runEvalWait({ items: [{ kind: "agent", id: "agent-1" }] }, { session })).rejects.toThrow(
		"unknown agent handle agent-1",
	);
});

test("evicted handle rejects foreign owner, cleared jobs, non-task jobs, and unknown ids", async () => {
	const manager = new AsyncJobManager({ retentionMs: 60_000, consumedResultEvictionMs: 10 });
	managers.push(manager);
	manager.register("task", "foreign-1", async () => "done", {
		id: "foreign-1",
		ownerId: "Other",
		agentId: "foreign-1",
	});
	manager.register("task", "cleared-1", async () => "done", {
		id: "cleared-1",
		ownerId: "Main",
		agentId: "cleared-1",
	});
	manager.register("bash", "bash-1", async () => "done", { id: "bash-1", ownerId: "Main" });
	await manager.waitForAll();
	manager.consumeJobResults(["foreign-1", "bash-1"]);
	manager.evictCompletedJobs({ ownerId: "Main" });
	await Bun.sleep(30);
	const session = sessionFor(manager);
	expect(manager.getEvictedJob("cleared-1", { ownerId: "Main" })?.reason).toBe("cleared");
	for (const id of ["foreign-1", "cleared-1", "bash-1", "never-existed"]) {
		expect(() => runEvalStatus({ item: { kind: "agent", id } }, { session })).toThrow(`unknown agent handle ${id}`);
		expect(() => runEvalCancel({ item: { kind: "agent", id } }, { session })).toThrow(`unknown agent handle ${id}`);
	}
});
