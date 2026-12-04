import { afterAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { readToolSupersedeKey } from "@oh-my-pi/pi-agent-core/compaction";
import { extractFileOpsFromMessages } from "@oh-my-pi/pi-agent-core/compaction/utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as ar from "@oh-my-pi/pi-utils/ar";
import { toolSession } from "./helpers/ucodingagen7";

// Real `ReadTool` results deciding which file and which view a read records.

const tmp = TempDir.createSync("@read-target-identity-");
const root = tmp.path();
afterAll(() => tmp.remove());

async function read(cwd: string, readPath: string): Promise<ReadToolDetails> {
	const tool = new ReadTool(toolSession(cwd));
	const result = await tool.execute("read", { path: readPath });
	return result.details ?? {};
}

function toolResult(details: ReadToolDetails) {
	return {
		role: "toolResult" as const,
		toolCallId: "",
		toolName: "read",
		content: [{ type: "text" as const, text: "x" }],
		details,
		isError: false,
		timestamp: 0,
	};
}

describe("recorded read targets", () => {
	it("records raw notebook JSON as an alternate view, not notebook lines", async () => {
		const notebook = JSON.stringify({ cells: [{ cell_type: "code", source: ["1 + 1"] }], metadata: {}, nbformat: 4 });
		await Bun.write(path.join(root, "book.ipynb"), notebook);
		const raw = await read(root, "book.ipynb:1-3:raw");
		expect(raw.readTarget?.sel).toBe("1-3:raw");
		expect(raw.readTarget?.kind).toBe("alt");
		// A plain notebook read renders cells: a different view, so the raw JSON survives it.
		const rendered = await read(root, "book.ipynb");
		expect(rendered.readTarget?.kind).toBeUndefined();
		expect(readToolSupersedeKey("read", { path: "book.ipynb:1-3:raw" }, toolResult(raw))).not.toBe(
			readToolSupersedeKey("read", { path: "book.ipynb" }, toolResult(rendered)),
		);
	});

	it("compares the absolute location, so equal names in different folders stay apart", async () => {
		const firstDir = path.join(root, "a");
		const secondDir = path.join(root, "b");
		await Bun.write(path.join(firstDir, "config"), "first\n");
		await Bun.write(path.join(secondDir, "config"), "second\n");
		const first = await read(firstDir, "config");
		const second = await read(secondDir, "config");
		expect(first.readTarget?.path).toBe("config");
		expect(second.readTarget?.path).toBe("config");
		expect(first.readTarget?.location).toBe(path.join(firstDir, "config"));
		expect(second.readTarget?.location).toBe(path.join(secondDir, "config"));
		expect(readToolSupersedeKey("read", { path: "config" }, toolResult(first))).not.toBe(
			readToolSupersedeKey("read", { path: "config" }, toolResult(second)),
		);
	});

	it("records each archive member as its own identity", async () => {
		const archivePath = path.join(root, "members.tar");
		await ar.writeArchive(archivePath, "tar", [
			["a.txt", "alpha"],
			["b.txt", "bravo"],
		]);
		const a = await read(root, `${archivePath}:a.txt`);
		const b = await read(root, `${archivePath}:b.txt`);
		expect(a.readTarget?.location).toBe(`${archivePath}:a.txt`);
		expect(b.readTarget?.location).toBe(`${archivePath}:b.txt`);
	});

	it("records a JSON query as a view so a full read cannot erase the answer", async () => {
		await Bun.write(path.join(root, "data.json"), JSON.stringify({ items: [1, 2, 3] }));
		const query = await read(root, "data.json?q=length");
		const full = await read(root, "data.json");
		expect(query.readTarget?.kind).toBe("alt");
		expect(query.readTarget?.path).toBe("data.json");
		expect(query.readTarget?.location).toBe(path.join(root, "data.json"));
		expect(query.readTarget?.view).toBe("?q=length");
		expect(readToolSupersedeKey("read", { path: "data.json?q=length" }, toolResult(query))).not.toBe(
			readToolSupersedeKey("read", { path: "data.json" }, toolResult(full)),
		);
		// The query still belongs to data.json, so an edit is RW, not a blind write.
		const fileOps = snapcompact.createFileOps();
		extractFileOpsFromMessages([toolResult(query)], fileOps);
		fileOps.edited.add("data.json");
		expect(snapcompact.computeFileLists(fileOps)).toMatchObject({ readFiles: [], modifiedFiles: ["data.json"] });
	});

	it("files a grouped read by each part's file, not its display label", async () => {
		await Bun.write(path.join(root, "a.ts"), Array.from({ length: 20 }, (_, i) => `const a${i} = ${i};`).join("\n"));
		await Bun.write(path.join(root, "b.ts"), Array.from({ length: 20 }, (_, i) => `const b${i} = ${i};`).join("\n"));
		const grouped = await read(root, "a.ts:-5;b.ts:2");
		expect(grouped.readTargets?.map(part => part?.path)).toEqual(["a.ts", "b.ts"]);
		expect(grouped.readTargets?.map(part => part?.sel)).toEqual(["-5", "2"]);
		const fileOps = snapcompact.createFileOps();
		extractFileOpsFromMessages([toolResult(grouped)], fileOps);
		expect([...fileOps.read].sort()).toEqual(["a.ts", "b.ts"]);
	});

	it("keeps a literal selector-shaped filename and a failed part in a group", async () => {
		await Bun.write(path.join(root, "notes:-5"), "literal filename\n");
		await Bun.write(path.join(root, "a.ts"), "alpha\n");
		const literal = await read(root, "notes:-5;a.ts");
		expect(literal.readTargets?.[0]?.path).toBe("notes:-5");
		expect(literal.readTargets?.[0]?.sel).toBeUndefined();

		const missing = await read(root, "a.ts;missing.txt");
		expect(missing.readTargets?.[0]?.path).toBe("a.ts");
		expect(missing.readTargets?.[1]).toBeNull();
		expect(readToolSupersedeKey("read", { path: "a.ts;missing.txt" }, toolResult(missing))).toBeUndefined();
	});
});
