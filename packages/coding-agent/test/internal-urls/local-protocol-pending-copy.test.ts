import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { InternalUrlRouter, LocalProtocolHandler, listLocalFiles } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("local:// reads during a pending artifact copy", () => {
	let tmp: TempDir;
	let router: InternalUrlRouter;

	beforeEach(() => {
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();
		tmp = TempDir.createSync("local-protocol-copy-");
		router = InternalUrlRouter.instance();
	});

	afterEach(async () => {
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();
		await tmp.remove();
	});

	/** Options whose captured copy writes `0.log` only once the copy is released. */
	function pendingCopy(root: string, copy: () => Promise<void>) {
		const gate = Promise.withResolvers<void>();
		let seeded = false;
		return {
			options: {
				getArtifactsDir: () => root,
				getSessionId: () => "pending-copy",
				captureRoot: () => ({
					root: path.join(root, "local"),
					ready: gate.promise.then(async () => {
						if (seeded) return;
						seeded = true;
						await copy();
					}),
				}),
			},
			release: () => gate.resolve(),
		};
	}

	const writeSpill = async (root: string) => {
		await Bun.write(path.join(root, "local", "0.log"), "copied spill");
	};

	it("resolve waits for a pending artifact copy", async () => {
		const copy = pendingCopy(tmp.path(), () => writeSpill(tmp.path()));
		const resolving = router.resolve("local://0.log", { localProtocolOptions: copy.options });
		copy.release();
		expect((await resolving).content).toBe("copied spill");
	});

	it("locate waits for a pending artifact copy", async () => {
		const copy = pendingCopy(tmp.path(), () => writeSpill(tmp.path()));
		const locating = router.locate("local://0.log", { localProtocolOptions: copy.options });
		copy.release();
		expect(await locating).toBe(await fsp.realpath(tmp.join("local", "0.log")));
	});

	it("listLocalFiles waits for a pending artifact copy", async () => {
		const copy = pendingCopy(tmp.path(), () => writeSpill(tmp.path()));
		const listing = listLocalFiles(copy.options);
		copy.release();
		expect((await listing).map(file => file.url)).toEqual(["local://0.log"]);
	});

	it("completion waits for a pending artifact copy", async () => {
		const copy = pendingCopy(tmp.path(), () => writeSpill(tmp.path()));
		const completing = router.complete("local", "", { localProtocolOptions: copy.options });
		copy.release();
		expect((await completing)?.map(entry => entry.value)).toEqual(["0.log"]);
	});

	it("keeps the folder captured with its copy when the session switches while waiting", async () => {
		const oldRoot = tmp.join("old");
		const gate = Promise.withResolvers<void>();
		let currentRoot = oldRoot;
		const options = {
			getArtifactsDir: () => currentRoot,
			getSessionId: () => "switching",
			captureRoot: () => ({
				root: path.join(oldRoot, "local"),
				ready: gate.promise.then(async () => {
					await Bun.write(path.join(oldRoot, "local", "0.log"), "old root spill");
				}),
			}),
		};

		const listing = listLocalFiles(options);
		// A session switch lands while the read waits for the captured copy.
		currentRoot = tmp.join("new");
		gate.resolve();
		expect((await listing).map(file => file.url)).toEqual(["local://0.log"]);
	});

	it("waits for the copy seeding an adopted parent artifact manager", async () => {
		const sessionDir = tmp.join("parent-session");
		const localDir = path.join(sessionDir, "local");
		const gate = Promise.withResolvers<void>();
		const ready = (async () => {
			await gate.promise;
			await Bun.write(path.join(localDir, "0.log"), "adopted parent spill");
		})();
		const parent = new ArtifactManager(localDir, sessionDir, ready);
		const child = SessionManager.create(tmp.path(), tmp.path());
		child.adoptArtifactManager(parent);
		try {
			const listing = listLocalFiles(child.getLocalProtocolOptions());
			gate.resolve();
			expect((await listing).map(file => file.url)).toEqual(["local://0.log"]);
		} finally {
			gate.resolve();
			await child.close();
		}
	});

	it("waits for the artifact copy a branch starts before locating a kept spill", async () => {
		const root = tmp.path();
		const manager = SessionManager.create(root, root);
		const leafId = manager.appendMessage({ role: "user", content: "branch here", timestamp: 1 });
		const id = await manager.saveArtifact("kept spill");
		expect(id).toBeString();

		const gate = Promise.withResolvers<void>();
		const originalCp = fs.promises.cp;
		const cp = spyOn(fs.promises, "cp").mockImplementation(((...args: Parameters<typeof originalCp>) =>
			gate.promise.then(() => originalCp(...args))) as typeof originalCp);
		try {
			expect(manager.createBranchedSession(leafId, { copyArtifacts: true })).toBeString();
			const destination = path.join(manager.getArtifactsDir()!, "local", `${id}.log`);
			const locating = router.locate(`local://${id}.log`, {
				localProtocolOptions: manager.getLocalProtocolOptions(),
			});
			gate.resolve();
			expect(await locating).toBe(await fsp.realpath(destination));
		} finally {
			gate.resolve();
			cp.mockRestore();
			await manager.close();
		}
	});
});
