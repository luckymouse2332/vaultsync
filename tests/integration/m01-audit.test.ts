import { spawn, type ChildProcess } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename as fsRename,
	rm,
	rmdir,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type {
	DataAdapter,
	TFile as TFileType,
	TFolder as TFolderType,
	Vault,
} from "obsidian";

const { MockTFile, MockTFolder } = vi.hoisted(() => ({
	MockTFile: class TFile {
		path = "";
		name = "";
		basename = "";
		extension = "";
		stat = { ctime: 0, mtime: 0, size: 0 };
	},
	MockTFolder: class TFolder {
		path = "";
		name = "";
		children: unknown[] = [];
	},
}));
vi.mock("obsidian", () => ({ TFile: MockTFile, TFolder: MockTFolder }));

import { Index, VaultFiles } from "../../apps/obsidian-plugin/src/storage";
import { historyRevision, sha } from "../../packages/protocol/src";
import { Engine, Http, initial } from "../../packages/sync-core/src";
import { bytes, client, Disk, Link } from "../simulation/client";

const secret = crypto.randomUUID();
let child: ChildProcess;
let dir: string;
let url: string;

async function startServer() {
	child = spawn(
		`target/debug/vaultsync${process.platform === "win32" ? ".exe" : ""}`,
		[],
		{
			env: {
				...process.env,
				VAULTSYNC_ADMIN: secret,
				VAULTSYNC_DB: join(dir, "m01-audit.sqlite"),
				VAULTSYNC_ADDR: "127.0.0.1:0",
			},
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	if (!child.stdout) throw Error("Missing stdout");
	const [out] = await Promise.race([
		once(child.stdout, "data"),
		once(child, "exit").then(() => {
			throw Error("server exited");
		}),
	]);
	child.stdout.resume();
	const firstLine = out.toString().split("\n")[0] ?? "{}";
	url = `http://${JSON.parse(firstLine).fields.address}`;
	expect((await fetch(`${url}/health`)).ok).toBe(true);
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "vaultsync-m01-audit-"));
	await startServer();
});

afterAll(async () => {
	if (child?.exitCode === null && child.signalCode === null) {
		const done = once(child, "exit");
		child.kill("SIGKILL");
		await done;
	}
	await rm(dir, { recursive: true, force: true });
});

async function createPair() {
	const res = await fetch(`${url}/v1/vaults`, {
		method: "POST",
		headers: { Authorization: `Bearer ${secret}` },
	});
	expect(res.status).toBe(200);
	const { vault, join: joinToken } = (await res.json()) as {
		vault: string;
		join: string;
	};
	return {
		a: await client(url, vault, joinToken),
		b: await client(url, vault, joinToken),
		vault,
		joinToken,
	};
}

function createRealBackedObsidianVault(root: string) {
	const files = new Map<string, TFileType>();
	const folders = new Map<string, TFolderType>();
	const makeTFile = (p: string, size: number): TFileType => {
		const f = new MockTFile() as unknown as TFileType;
		const base = p.split("/").pop() ?? p;
		const dot = base.lastIndexOf(".");
		f.path = p;
		f.name = base;
		f.basename = dot > 0 ? base.slice(0, dot) : base;
		f.extension = dot > 0 ? base.slice(dot + 1) : "";
		f.stat = { ctime: 0, mtime: 0, size };
		return f;
	};
	const makeTFolder = (p: string): TFolderType => {
		const f = new MockTFolder() as unknown as TFolderType;
		f.path = p;
		f.name = p.split("/").pop() ?? p;
		f.children = [];
		return f;
	};
	const adapter: Partial<DataAdapter> = {
		async list(p) {
			const entries = await readdir(join(root, p), { withFileTypes: true });
			return {
				files: entries
					.filter((e) => e.isFile())
					.map((e) => (p ? `${p}/${e.name}` : e.name)),
				folders: entries
					.filter((e) => e.isDirectory())
					.map((e) => (p ? `${p}/${e.name}` : e.name)),
			};
		},
		async stat(p) {
			const s = await stat(join(root, p));
			return {
				type: s.isDirectory() ? "folder" : "file",
				ctime: s.ctimeMs,
				mtime: s.mtimeMs,
				size: s.size,
			};
		},
		async rmdir(p, recursive) {
			expect(recursive).toBe(false);
			await rmdir(join(root, p));
			folders.delete(p);
		},
		async remove(p) {
			await unlink(join(root, p));
		},
		async writeBinary(p, b) {
			const full = join(root, p);
			await mkdir(dirname(full), { recursive: true });
			await writeFile(full, new Uint8Array(b));
		},
		async exists(p: string, sensitive?: boolean) {
			const full = join(root, p);
			try {
				await stat(full);
			} catch {
				return false;
			}
			if (!sensitive) return true;
			const parent = dirname(full);
			const base = p.split("/").pop() ?? p;
			return (await readdir(parent)).includes(base);
		},
		async mkdir(p: string) {
			await mkdir(join(root, p), { recursive: true });
		},
		async write(p: string, data: string) {
			const full = join(root, p);
			await mkdir(dirname(full), { recursive: true });
			await writeFile(full, data, "utf8");
		},
		async read(p: string) {
			return readFile(join(root, p), "utf8");
		},
		async readBinary(p: string) {
			const buf = await readFile(join(root, p));
			return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
		},
		async rename(from: string, to: string) {
			const dst = join(root, to);
			await mkdir(dirname(dst), { recursive: true });
			await fsRename(join(root, from), dst);
		},
	};
	const vault: Partial<Vault> = {
		adapter: adapter as DataAdapter,
		getAllLoadedFiles() {
			return [...files.values(), ...folders.values()];
		},
		getFiles() {
			return [...files.values()].filter(
				(f) => !f.path.split("/").some((s) => s.startsWith(".")),
			);
		},
		getAbstractFileByPath(p: string) {
			return files.get(p) ?? folders.get(p) ?? null;
		},
		async readBinary(file: TFileType) {
			return (adapter.readBinary as (p: string) => Promise<ArrayBuffer>)(
				file.path,
			);
		},
		async createFolder(p: string) {
			await mkdir(join(root, p));
			const folder = makeTFolder(p);
			folders.set(p, folder);
			return folder;
		},
		async createBinary(p: string, data: ArrayBuffer) {
			const full = join(root, p);
			await writeFile(full, new Uint8Array(data));
			const tf = makeTFile(p, data.byteLength);
			files.set(p, tf);
			return tf;
		},
		async modifyBinary(file: TFileType, data: ArrayBuffer) {
			await writeFile(join(root, file.path), new Uint8Array(data));
			file.stat.size = data.byteLength;
		},
		async delete(file) {
			await unlink(join(root, file.path));
			files.delete(file.path);
		},
		async rename(file, newPath: string) {
			await (adapter.rename as (a: string, b: string) => Promise<void>)(
				file.path,
				newPath,
			);
			files.delete(file.path);
			file.path = newPath;
			if (!newPath.split("/").some((s) => s.startsWith(".")))
				files.set(newPath, file as TFileType);
		},
		async process(file: TFileType, fn: (data: string) => string) {
			const current = (
				await (adapter.read as (p: string) => Promise<string>)(file.path)
			).replace(/^\uFEFF/, "");
			const next = fn(current);
			await writeFile(join(root, file.path), next, "utf8");
			file.stat.size = Buffer.byteLength(next);
			return next;
		},
	};
	return { vault: vault as Vault, adapter: adapter as DataAdapter, files };
}

test("[M0.1 H-1] only the SCC moves together before dependent creation", async () => {
	const { a } = await createPair();
	// Initial synced files: "dir" (file) and "other" (file).
	a.disk.write("dir", "one");
	a.disk.write("other", "two");
	await a.sync();

	// Refactor before sync: "dir" -> "other", "other" -> "dir/old.md", PLUS create new file "dir/00-new.md".
	// Insert "dir/00-new.md" first in disk map so scan() queues it before "dir/old.md" and "other".
	a.disk.files.clear();
	a.disk.write("dir/00-new.md", "brand-new");
	a.disk.write("dir/old.md", "two");
	a.disk.write("other", "one");
	await a.engine.rename("dir", "tmp-swap");
	await a.engine.rename("other", "dir/old.md");
	await a.engine.rename("tmp-swap", "other");

	await a.sync();
	a.restart();
	await a.sync();
	expect(a.engine.problems).toEqual({});
	const log = await a.net.changes(0);
	expect(log).toHaveLength(5);
	expect(log.slice(2, 4).map((e) => e.group?.size)).toEqual([2, 2]);
	expect(log[4]).toMatchObject({ path: "dir/00-new.md", base: null });
	expect(log[4]?.group).toBeUndefined();
	for (const original of log.slice(0, 2))
		expect(log.slice(2).find((e) => e.file === original.file)?.hash).toBe(
			original.hash,
		);
});

test("[M0.1 H-2] offline edit after interrupted GET remains resolvable", async () => {
	const { a, vault, joinToken } = await createPair();
	a.disk.write("doc.md", "v1");
	await a.sync();

	const { token: bToken } = await new Http(url, vault, joinToken).register();
	const bDisk = new Disk();
	let dropNextDownload = false;
	class DropGetLink extends Link {
		override async get(hash: string) {
			if (dropNextDownload) {
				dropNextDownload = false;
				throw Error("network lost during attachment download");
			}
			return super.get(hash);
		}
	}
	const bNet = new DropGetLink(url, vault, bToken);
	let bEngine = new Engine(bDisk, bDisk, bNet);
	await bEngine.sync();

	// Remote updates doc.md -> v2-remote; B starts downloading, persists plan.started=true, then loses network!
	a.disk.write("doc.md", "v2-remote");
	await a.sync();
	dropNextDownload = true;
	await expect(bEngine.sync()).rejects.toThrow("network lost");

	// While offline, user edits doc.md locally -> v2-local!
	bDisk.write("doc.md", "v2-local");

	bEngine = new Engine(bDisk, bDisk, bNet);
	const [conflict] = await bEngine.sync();
	if (!conflict) throw Error("missing offline conflict");
	expect(bDisk.files.size).toBe(1);
	expect((await bDisk.load())?.held).toEqual({});
	expect(await bEngine.keepBoth(conflict)).toEqual([]);
	await a.sync();
	expect(await bDisk.snapshot()).toEqual(await a.disk.snapshot());
	expect(
		[...bDisk.files.values()].map((v) => new TextDecoder().decode(v)).sort(),
	).toEqual(["v2-local", "v2-remote"]);
});

test("[M0.1 H-3] physical parent spelling survives conflict resolution", async () => {
	const { a, vault, joinToken } = await createPair();
	const bRoot = await mkdtemp(join(dir, "vf-case-"));
	const { vault: obsVault, adapter } = createRealBackedObsidianVault(bRoot);
	const { token: bToken } = await new Http(url, vault, joinToken).register();
	let open = "";
	const vf = new VaultFiles(obsVault, (p) => p === open);
	const idx = new Index(adapter, ".obsidian/plugins/vaultsync/idx-", undefined);
	const bNet = new Http(url, vault, bToken);
	const bEngine = new Engine(vf, idx, bNet);

	// B already has uppercase folder "Notes/local.md"; A creates lowercase "notes/a.md".
	await vf.replace("Notes/local.md", null, bytes("keep-folder"));
	a.disk.write("notes/a.md", "base");
	await a.sync();
	await bEngine.sync();

	// B stored physical path s.locations[F1] === "Notes/a.md" while s.base[F1].path === "notes/a.md".
	const loaded = await idx.load();
	const trackedId =
		Object.keys(loaded?.base ?? {}).find(
			(k) => loaded?.base[k]?.path === "notes/a.md",
		) ?? "";
	const physical = (await adapter.exists("notes/local.md"))
		? "Notes/a.md"
		: "notes/a.md";
	expect(loaded?.locations[trackedId] ?? loaded?.base[trackedId]?.path).toBe(
		physical,
	);

	// Concurrent edits on both A ("notes/a.md") and B ("Notes/a.md"):
	a.disk.write("notes/a.md", "remote-edit");
	await a.sync();
	const tfile = obsVault.getAbstractFileByPath(physical) as TFileType;
	await obsVault.process(tfile, () => "local-edit");

	const [conflict] = await bEngine.sync();
	if (!conflict) throw Error("Expected conflict");
	open = physical;
	await expect(bEngine.keepBoth(conflict)).rejects.toThrow("关闭");
	expect((await vf.list()).some((p) => p.includes("(conflict"))).toBe(false);
	open = "";

	expect(await bEngine.keepBoth(conflict)).toEqual([]);
	await bEngine.sync();
	expect(bEngine.problems).toEqual({});
	expect(await vf.read(physical)).toEqual(bytes("remote-edit"));
	const copy = (await vf.list()).find((p) => p.includes("(conflict"));
	expect(copy && (await vf.read(copy))).toEqual(bytes("local-edit"));
	expect((await idx.load())?.base[trackedId]?.path).toBe("notes/a.md");
});

test("[M0.1 H-4] uncommitted tail and one torn legacy slot recover", async () => {
	// Part A: Intact checkpoint at n=1 (tip1 + log1), clean process exit right after writing log2 (before tip0):
	{
		const map = new Map<string, string>();
		const io: Partial<DataAdapter> = {
			async exists(p) {
				return map.has(p);
			},
			async read(p) {
				return map.get(p) ?? "";
			},
			async write(p, d) {
				map.set(p, d);
			},
		};
		const j1 = new Index(io as DataAdapter, "p/i-");
		const s1 = initial();
		s1.cursor = 1;
		await j1.save(s1); // Writes initialized, log1, tip1

		let stopBeforeTip0 = false;
		io.write = async (p, d) => {
			if (stopBeforeTip0 && p.endsWith("tip0"))
				throw Error("SIGKILL before tip0 write");
			map.set(p, d);
		};
		stopBeforeTip0 = true;
		const s2 = structuredClone(s1);
		s2.cursor = 2;
		await expect(j1.save(s2)).rejects.toThrow("SIGKILL before tip0 write");

		const jCold = new Index(io as DataAdapter, "p/i-");
		expect((await jCold.load())?.cursor).toBe(1);
		stopBeforeTip0 = false;
		await jCold.save(s2);
		expect((await new Index(io as DataAdapter, "p/i-").load())?.cursor).toBe(2);
	}

	{
		const map = new Map<string, string>();
		const legacyBody = JSON.stringify({ ...initial(), version: 1, cursor: 5 });
		const legacyDigest = await sha(bytes(`2:${legacyBody}`));
		map.set(
			"m-0",
			JSON.stringify({ generation: 2, body: legacyBody, digest: legacyDigest }),
		);
		map.set("m-1", '{"generation":3,"body":"torn');
		const io: Partial<DataAdapter> = {
			async exists(p) {
				return map.has(p);
			},
			async read(p) {
				return map.get(p) ?? "";
			},
			async write(p, d) {
				map.set(p, d);
			},
		};
		expect((await new Index(io as DataAdapter, "m-").load())?.cursor).toBe(5);
		expect(map.get("m-1")).toContain("torn");
	}
});

test("[M0.1 M-1] case collision does not resurrect old path", async () => {
	const { a, b } = await createPair();
	a.disk.write("old.md", "original");
	await a.sync();
	await b.sync();

	// B creates untracked "new.md" (lowercase); A renames "old.md" -> "New.md" (uppercase N).
	b.disk.write("new.md", "independent");
	a.disk.files.delete("old.md");
	a.disk.write("New.md", "remote-renamed");
	await a.engine.rename("old.md", "New.md");
	await a.sync();

	const [conflict] = await b.sync();
	if (!conflict) throw Error("Expected conflict");

	expect(await b.engine.keepBoth(conflict)).toEqual([]);
	b.restart();
	await b.sync();
	await a.sync();
	expect(await a.disk.snapshot()).toEqual(await b.disk.snapshot());
	expect(a.disk.files.has("old.md")).toBe(false);
	expect(a.disk.files.size).toBe(2);
	expect(a.disk.files.get("New.md")).toEqual(bytes("remote-renamed"));
	expect([...a.disk.files.values()]).toContainEqual(bytes("independent"));
	expect(await a.net.changes(0)).toHaveLength(3);
});

test("[M0.1 M-2] dirty file survives read failure until published", async () => {
	const { a } = await createPair();
	a.disk.write("note.md", "v1");
	await a.engine.sync(true); // Initial full scan (sets this.full = false)

	// User edits note.md and triggers dirty mark, but first incremental read encounters a transient lock/error:
	a.disk.write("note.md", "v2-unsynced");
	a.engine.changed("note.md");
	let failOnce = true;
	const origRead = a.disk.read.bind(a.disk);
	a.disk.read = async (p) => {
		if (failOnce && p === "note.md") {
			failOnce = false;
			throw Error("EBUSY transient lock");
		}
		return origRead(p);
	};

	await a.engine.sync(false);
	expect(a.engine.problems["/note.md"]).toContain("EBUSY");
	expect(a.engine.status([])).toContain("暂停");

	expect(await a.engine.sync(false)).toHaveLength(0);
	expect(a.engine.problems).toEqual({});
	const log = await a.net.changes(0);
	expect(log).toHaveLength(2);
	expect(log[1]?.hash).toBe(await sha(bytes("v2-unsynced")));
	expect(a.engine.status([])).toBe("已同步");
});

test("[M0.1 M-3] empty trees, backup repair and historical isolation recover", async () => {
	const root = await mkdtemp(join(dir, "vf-m3-"));
	const { vault: obsVault, adapter } = createRealBackedObsidianVault(root);
	const vf = new VaultFiles(obsVault);

	// 1. Deleting "Project/Sub/note.md" leaves empty "Project/Sub" inside "Project",

	await vf.replace("Project/Sub/note.md", null, bytes("leaf"));
	await vf.replace("Project/Sub/note.md", await sha(bytes("leaf")), null);
	await vf.replace("Project", null, bytes("now-a-file"));
	expect(await vf.read("Project")).toEqual(bytes("now-a-file"));

	await vf.replace("doc.bin", null, bytes("v1"));
	const h1 = await sha(bytes("v1"));
	const meta = JSON.stringify({ path: "doc.bin", hash: h1 });
	const backupDest = `.vaultsync-recovery/${await sha(bytes(meta))}.bin`;
	await adapter.mkdir(".vaultsync-recovery");
	await adapter.write(`${backupDest}.json`, meta);
	await adapter.writeBinary(backupDest, new Uint8Array([9, 9]).buffer);
	await vf.replace("doc.bin", h1, bytes("v2"));
	expect(await vf.read("doc.bin")).toEqual(bytes("v2"));
	expect(await sha(new Uint8Array(await adapter.readBinary(backupDest)))).toBe(
		h1,
	);

	const badId = crypto.randomUUID();
	const oldRev = historyRevision({
		v: 1,
		op: crypto.randomUUID(),
		file: badId,
		path: "CON\uFEFF.txt",
		hash: h1,
		base: null,
		seq: 1,
		rev: crypto.randomUUID(),
		device: crypto.randomUUID(),
	});
	const tombRev = historyRevision({
		...oldRev,
		op: crypto.randomUUID(),
		hash: null,
		base: oldRev.rev,
		seq: 2,
		rev: crypto.randomUUID(),
	});
	const disk = new Disk();
	const engine = new Engine(disk, disk, {
		changes: async (after) => [oldRev, tombRev].filter((e) => e.seq > after),
		moves: async () => [],
		submit: async () => tombRev,
		put: async () => {},
		get: async () => bytes("v1"),
		subscribe: () => () => {},
	});
	await engine.sync();
	expect(engine.problems["/CON\uFEFF.txt"]).toBeUndefined();
});

test("M0.1 M3 refuse hidden leaves and concurrent insertions, preserve torn manifests", async () => {
	const root = await mkdtemp(join(dir, "vf-tree-"));
	const { vault, adapter } = createRealBackedObsidianVault(root);
	const vf = new VaultFiles(vault);
	await vf.replace("Project/Sub/leaf", null, bytes("original"));
	const hash = await sha(bytes("original"));
	await vf.replace("Project/Sub/leaf", hash, null);
	await adapter.write("Project/Sub/.hidden", "keep");
	await expect(vf.replace("Project", null, bytes("new"))).rejects.toThrow(
		"目录仍有内容",
	);
	expect(await adapter.read("Project/Sub/.hidden")).toBe("keep");
	await adapter.remove("Project/Sub/.hidden");
	const remove = adapter.rmdir;
	adapter.rmdir = async (p, r) => {
		await adapter.write("Project/Sub/race", "do not remove");
		await remove(p, r);
	};
	await expect(vf.replace("Project", null, bytes("new"))).rejects.toThrow();
	expect(await adapter.read("Project/Sub/race")).toBe("do not remove");
	const meta = JSON.stringify({ path: "doc.bin", hash });
	const manifest = `.vaultsync-recovery/${await sha(bytes(meta))}.bin.json`;
	await adapter.write(manifest, "{");
	await vf.replace("doc.bin", null, bytes("original"));
	await vf.replace("doc.bin", hash, bytes("updated"));
	expect(await adapter.read(manifest)).toBe(meta);
	expect(
		await adapter.read(`${manifest}.damaged-${await sha(bytes("{"))}`),
	).toBe("{");
});
