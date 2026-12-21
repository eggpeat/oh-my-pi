import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { PythonKernel } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type PyRunner, pythonPath, type RunnerFrame, spawnRunner, stdoutOf } from "../../helpers/codingagen-18";

// The Windows native-import regression below needs a real native extension to trigger the
// loader-lock deadlock (#7985, numpy#24290); probe once so it skips on machines without numpy.
const numpyAvailable = (() => {
	try {
		return (
			Bun.spawnSync([pythonPath, "-c", "import numpy"], { stdio: ["ignore", "ignore", "ignore"] }).exitCode === 0
		);
	} catch {
		return false;
	}
})();
const posix = process.platform !== "win32";

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await Bun.file(filePath).exists())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${filePath}`);
		await Bun.sleep(10);
	}
}

function blockerCode(startedFile: string, releaseFile: string): string {
	return [
		"import pathlib, time",
		`pathlib.Path(${JSON.stringify(startedFile)}).write_text('1')`,
		`release = pathlib.Path(${JSON.stringify(releaseFile)})`,
		"deadline = time.monotonic() + 10",
		"while not release.exists() and time.monotonic() < deadline:",
		"    time.sleep(0.01)",
	].join("\n");
}

/** Done frames of `ids`, in the order the runner settles them. */
async function doneOrder(runner: PyRunner, ids: string[]): Promise<RunnerFrame[]> {
	const dones = new Map<string, RunnerFrame>();
	while (dones.size < ids.length) {
		const frame = await runner.nextFrame();
		if (frame.type === "done" && frame.id && ids.includes(frame.id) && !dones.has(frame.id))
			dones.set(frame.id, frame);
	}
	return [...dones.values()];
}

// Auto-backgrounded cells, user Python shortcuts, and kernel-defined tool calls from subagents can all
// be in flight on one kernel at once. On POSIX the runner keeps dispatching siblings while a cell is
// parked on a top-level await; Windows (_serve_windows) settles them serially so no thread sits in a
// blocking stdin read while a cell runs (the numpy#24290 deadlock).
describe("Python runner request dispatch", () => {
	it("interleaves a fast request past a slow one on POSIX, and settles them serially on Windows", async () => {
		await using runner = spawnRunner();
		runner.send({ id: "slow", code: "import asyncio\nawait asyncio.sleep(0.5)\nprint('slow-done')" });
		runner.send({ id: "fast", code: "print('fast-done')" });
		const dones = await doneOrder(runner, ["slow", "fast"]);
		expect(dones.map(frame => frame.id)).toEqual(posix ? ["fast", "slow"] : ["slow", "fast"]);
		expect(dones.every(frame => frame.status === "ok")).toBe(true);
	}, 15_000);

	it("drops a stray await on a sync prelude helper only while its name binds the helper", async () => {
		await using runner = spawnRunner();
		const status = async (id: string, code: string) => (await runner.cell(id, code)).at(-1)?.status;
		expect(
			await status("setup", "def sh(command):\n    return command.upper()\n__omp_register_sync_helpers(sh)"),
		).toBe("ok");
		// JS-style `await sh(...)` used to raise "'str' object can't be awaited".
		expect(await status("awaited", 'assert await sh("ok") == "OK"')).toBe("ok");
		// Rebinding in the same cell keeps the `await`: the run-time binding is async, and stays so in later cells.
		expect(
			await status("same-cell", 'async def sh(command):\n    return command\nassert await sh("ok") == "ok"'),
		).toBe("ok");
		expect(await status("later-cell", 'assert await sh("ok") == "ok"')).toBe("ok");
	});

	it.skipIf(posix || !numpyAvailable)(
		"completes a native-extension import instead of deadlocking",
		async () => {
			// Regression for #7985: a pure-`print` cell settles under the broken reader too, so this imports a
			// native extension. A hung subprocess cannot be driven by fake timers; the real deadline turns the
			// deadlock into a failure.
			await using runner = spawnRunner();
			runner.send({ id: "np", code: "import numpy as np\nprint(np.__version__)" });
			const [done] = await Promise.race([
				doneOrder(runner, ["np"]),
				Bun.sleep(25_000).then(() => {
					throw new Error("native import hung: runner blocked on a concurrent stdin read");
				}),
			]);
			expect(done.type).toBe("done");
		},
		30_000,
	);

	it.skipIf(!posix)("interrupts a cell whose interrupt request arrives before its task starts", async () => {
		await using runner = spawnRunner();
		const setupCode = [
			"import threading",
			"from types import SimpleNamespace",
			"seed = 41",
			"gate = threading.Event()",
			"__omp_tools__ = {'release': SimpleNamespace(fn=lambda: gate.set())}",
		].join("\n");
		expect((await runner.cell("setup", setupCode)).at(-1)?.status).toBe("ok");

		runner.send({ id: "hold", code: "print('holding', flush=True)\ngate.wait()" });
		while (true) {
			const frame = await runner.nextFrame();
			if (frame.type === "stdout" && frame.id === "hold" && frame.data?.includes("holding")) break;
		}
		// A late interrupt for an already-settled cell must be ignored, not stick in `_STATE.interrupt_ids`.
		runner.send({ id: "setup", type: "interrupt" });
		// While `hold` occupies the main thread, `aborted` and `setup-err` stay queued without a running task
		// when the reader thread processes their interrupts and then `release`.
		runner.send({ id: "aborted", code: "seed = 0" });
		runner.send({ id: "aborted", type: "interrupt" });
		// A NUL byte makes `os.chdir` raise ValueError: a setup error (a missing cwd only warns).
		runner.send({ id: "setup-err", code: "seed = 0", cwd: "/tmp/omp\u0000setup-err" });
		runner.send({ id: "setup-err", type: "interrupt" });

		// Queued cells must settle before `hold` is released, without emitting `started`,
		// running setup (including `setup-err`'s invalid cwd), or advancing `executionCount`.
		const queuedIds = ["aborted", "setup-err"];
		const queuedStarted: string[] = [];
		const queuedErrors = new Map<string, RunnerFrame[]>();
		const queuedDones = new Map<string, RunnerFrame>();
		const deadline = Promise.withResolvers<never>();
		const deadlineTimer = setTimeout(
			() => deadline.reject(new Error("queued interrupted cells did not settle while hold blocked the main thread")),
			2_000,
		);
		try {
			await Promise.race([
				(async () => {
					while (queuedDones.size < queuedIds.length) {
						const frame = await runner.nextFrame();
						if (!frame.id || !queuedIds.includes(frame.id)) continue;
						if (frame.type === "started") queuedStarted.push(frame.id);
						if (frame.type === "error") {
							const list = queuedErrors.get(frame.id) ?? [];
							list.push(frame);
							queuedErrors.set(frame.id, list);
						}
						if (frame.type === "done") queuedDones.set(frame.id, frame);
					}
				})(),
				deadline.promise,
			]);
		} finally {
			clearTimeout(deadlineTimer);
		}
		expect(queuedStarted).toEqual([]);
		for (const id of queuedIds) {
			expect(queuedErrors.get(id)).toEqual([
				expect.objectContaining({
					type: "error",
					id,
					ename: "KeyboardInterrupt",
					evalue: "Execution interrupted",
				}),
			]);
			expect(queuedDones.get(id)).toMatchObject({ status: "error", cancelled: true, executionCount: 2 });
		}

		runner.send({ id: "release", type: "tool", op: "call", name: "release", args: {} });
		const [firstDone, secondDone] = await doneOrder(runner, ["hold", "release"]);
		const afterRelease = new Map([
			[firstDone.id, firstDone],
			[secondDone.id, secondDone],
		]);
		expect(afterRelease.get("hold")).toMatchObject({ status: "ok", cancelled: false, executionCount: 2 });
		expect(afterRelease.get("release")).toMatchObject({ status: "ok" });

		// Neither id may linger in `_STATE.interrupt_ids`: reusing them runs normally.
		expect((await runner.cell("setup", "seed += 1")).at(-1)).toMatchObject({
			status: "ok",
			cancelled: false,
			executionCount: 3,
		});
		expect((await runner.cell("setup-err", "seed += 2")).at(-1)).toMatchObject({
			status: "ok",
			cancelled: false,
			executionCount: 4,
		});
		expect((await runner.cell("verify", "assert seed == 44")).at(-1)).toMatchObject({
			status: "ok",
			executionCount: 5,
		});
	});

	it.skipIf(!posix)(
		"settles a cancelled queued PythonKernel cell while another cell blocks the main thread without killing the kernel",
		async () => {
			using tempDir = TempDir.createSync("py-kernel-queued-cancel-");
			const startedFile = path.join(tempDir.path(), "started");
			const releaseFile = path.join(tempDir.path(), "release");
			const kernel = await PythonKernel.start({
				cwd: tempDir.path(),
				...(Bun.env.PYTHON ? { interpreter: Bun.env.PYTHON } : {}),
			});
			try {
				expect((await kernel.execute("kept = 41")).status).toBe("ok");
				const blocker = kernel.execute(blockerCode(startedFile, releaseFile));
				await waitForFile(startedFile);

				const interruptSpy = vi.spyOn(kernel, "interrupt");
				const controller = new AbortController();
				const queued = kernel.execute("kept = 0", { signal: controller.signal });
				controller.abort();

				const queuedResult = await queued;
				expect(queuedResult).toMatchObject({ status: "error", cancelled: true, kernelKilled: false });
				expect(interruptSpy).not.toHaveBeenCalled();
				expect(kernel.isAlive()).toBe(true);

				await Bun.write(releaseFile, "go");
				expect(await blocker).toMatchObject({ status: "ok", cancelled: false });
				expect(await kernel.execute("assert kept == 41")).toMatchObject({ status: "ok", cancelled: false });
			} finally {
				await kernel.shutdown();
			}
		},
		15_000,
	);

	it("serializes PythonKernel cells on Windows and cancels queued cells without interrupting the active cell", async () => {
		using tempDir = TempDir.createSync("py-kernel-win-queue-");
		const startedFile = path.join(tempDir.path(), "started");
		const releaseFile = path.join(tempDir.path(), "release");
		const kernel = await PythonKernel.start({
			cwd: tempDir.path(),
			...(Bun.env.PYTHON ? { interpreter: Bun.env.PYTHON } : {}),
		});
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platform) throw new Error("process.platform descriptor is unavailable");
		try {
			expect((await kernel.execute("kept = 41")).status).toBe("ok");
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });

			const interruptSpy = vi.spyOn(kernel, "interrupt");
			const blocker = kernel.execute(blockerCode(startedFile, releaseFile));
			await waitForFile(startedFile);

			const controller = new AbortController();
			const abortedQueued = kernel.execute("kept = 0", { signal: controller.signal });
			controller.abort();
			const timedOutQueued = kernel.execute("kept = 0", { timeoutMs: 50 });
			const trailing = kernel.execute("kept += 1");

			expect(await abortedQueued).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: false,
				kernelKilled: false,
			});
			expect(await timedOutQueued).toMatchObject({
				status: "ok",
				cancelled: true,
				timedOut: true,
				kernelKilled: false,
			});
			expect(interruptSpy).not.toHaveBeenCalled();
			expect(kernel.isAlive()).toBe(true);

			await Bun.write(releaseFile, "go");
			expect(await blocker).toMatchObject({ status: "ok", cancelled: false });
			expect(await trailing).toMatchObject({ status: "ok", cancelled: false });
			expect(await kernel.execute("assert kept == 42")).toMatchObject({ status: "ok", cancelled: false });
		} finally {
			Object.defineProperty(process, "platform", platform);
			await kernel.shutdown();
		}
	}, 15_000);

	it("runs a cell whose session cwd no longer exists, with a warning", async () => {
		await using runner = spawnRunner();
		const frames = await runner.cell("gone", "print('ran')", { cwd: "/nonexistent/omp-missing-cwd" });
		expect(frames.find(frame => frame.type === "stderr")?.data).toContain(
			"session cwd /nonexistent/omp-missing-cwd is unavailable",
		);
		expect(stdoutOf(frames)).toContain("ran");
		expect(frames.at(-1)).toMatchObject({ type: "done", status: "ok" });
	});

	it("preserves source code in linecache for inspect.getsource across consecutive cells", async () => {
		await using runner = spawnRunner();
		const def = await runner.cell("def-cell", "def sample_worker(val):\n    # Return scaled\n    return val * 42\n");
		expect(def.at(-1)?.status).toBe("ok");
		const frames = await runner.cell(
			"inspect-cell",
			"import inspect\nsource = inspect.getsource(sample_worker)\nprint('INSPECT_OUTPUT:', repr(source))",
		);
		expect(frames.at(-1)?.status).toBe("ok");
		const stdout = stdoutOf(frames);
		for (const part of ["INSPECT_OUTPUT:", "def sample_worker(val):", "return val * 42"])
			expect(stdout).toContain(part);
	});
});
