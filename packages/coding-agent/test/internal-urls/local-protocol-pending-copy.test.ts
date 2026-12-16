import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { InternalUrlRouter, LocalProtocolHandler, listLocalFiles } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { ArtifactManager, type ArtifactManagerApi } from "@oh-my-pi/pi-coding-agent/session/artifacts";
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
				captureRoot: async () => {
					const captured = path.join(root, "local");
					await gate.promise;
					if (!seeded) {
						seeded = true;
						await copy();
					}
					return captured;
				},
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

	it("captures the folder when the read starts, not when its copy finishes", async () => {
		const gate = Promise.withResolvers<void>();
		let currentRoot = tmp.join("old");
		const options = {
			getArtifactsDir: () => currentRoot,
			getSessionId: () => "switching",
			captureRoot: async () => {
				const captured = path.join(currentRoot, "local");
				await gate.promise;
				await Bun.write(path.join(captured, "0.log"), `${path.basename(path.dirname(captured))} root spill`);
				return captured;
			},
		};

		const resolving = router.resolve("local://0.log", { localProtocolOptions: options });
		// A session switch lands while the read waits for the captured copy.
		currentRoot = tmp.join("new");
		gate.resolve();
		expect((await resolving).content).toBe("old root spill");
	});

	it("calls an SDK capture hook with its options object", async () => {
		const artifacts = tmp.join("sdk");
		await Bun.write(path.join(artifacts, "local", "0.log"), "sdk spill");
		const options = {
			getArtifactsDir() {
				return artifacts;
			},
			getSessionId: () => "sdk",
			captureRoot() {
				return path.join(this.getArtifactsDir()!, "local");
			},
		};
		expect((await router.resolve("local://0.log", { localProtocolOptions: options })).content).toBe("sdk spill");
	});

	it("waits for the copy seeding an adopted parent artifact manager", async () => {
		const localDir = tmp.join("parent-local");
		const gate = Promise.withResolvers<void>();
		const ready = (async () => {
			await gate.promise;
			await Bun.write(path.join(localDir, "0.log"), "adopted parent spill");
		})();
		// An in-memory parent has no session directory; its own root still wins.
		const parent = new ArtifactManager(localDir, null, ready);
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

	it("reads an adopted manager that does not report readiness", async () => {
		const localDir = tmp.join("custom-local");
		await Bun.write(path.join(localDir, "0.log"), "custom spill");
		const custom: ArtifactManagerApi = {
			dir: localDir,
			sessionDir: null,
			allocatePath: async () => {
				throw new Error("unused");
			},
			save: async () => {
				throw new Error("unused");
			},
			exists: async () => false,
			getPath: async () => null,
		};
		const child = SessionManager.create(tmp.path(), tmp.path());
		child.adoptArtifactManager(custom);
		try {
			expect((await listLocalFiles(child.getLocalProtocolOptions())).map(file => file.url)).toEqual([
				"local://0.log",
			]);
		} finally {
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
