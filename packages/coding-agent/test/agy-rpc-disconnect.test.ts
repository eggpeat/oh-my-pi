import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function waitFor(file: string, child: { exited: Promise<number> }): Promise<"file" | "exit"> {
	if (fs.existsSync(file)) return Promise.resolve("file");
	const { promise, resolve } = Promise.withResolvers<"file" | "exit">();
	let settled = false;
	const finish = (kind: "file" | "exit") => {
		if (settled) return;
		settled = true;
		watcher.close();
		resolve(kind);
	};
	const watcher = fs.watch(path.dirname(file), () => {
		if (fs.existsSync(file)) finish("file");
	});
	void child.exited.then(() => finish("exit"));
	if (fs.existsSync(file)) finish("file");
	return promise;
}

async function runExit(mode: "disconnect" | "output"): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rpc-"));
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/agy-rpc-disconnect.ts"), root], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		const ready = await waitFor(path.join(root, "ready"), child);
		if (ready === "exit") {
			const stderr = await new Response(child.stderr).text();
			throw new Error(stderr || "RPC child exited before it was ready");
		}
		if (mode === "disconnect") {
			child.stdin.end();
		} else {
			await child.stdout.cancel();
			child.stdin.write(`${JSON.stringify({ id: "1", type: "get_state" })}\n`);
		}
		const pending = await waitFor(path.join(root, "pending"), child);
		const paths = (await Bun.file(path.join(root, "paths.json")).json()) as { forkStore: string; mainStore: string };
		if (pending === "exit") throw new Error("RPC exited while the copy was still being removed");
		expect(fs.existsSync(paths.forkStore)).toBe(true);
		fs.writeFileSync(path.join(root, "release"), "1");
		const code = await child.exited;
		const stderr = await new Response(child.stderr).text();
		if (code !== (mode === "disconnect" ? 0 : 1)) throw new Error(stderr || `RPC child exited ${code}`);
		expect(fs.existsSync(paths.forkStore)).toBe(false);
		expect(fs.existsSync(paths.mainStore)).toBe(true);
	} finally {
		child.kill();
		fs.rmSync(root, { recursive: true, force: true });
	}
}

describe("RPC exit while a side copy is still being removed", () => {
	it("waits when the client disconnects", async () => {
		await runExit("disconnect");
	});

	it("waits when the output pipe breaks", async () => {
		await runExit("output");
	});
});
