import { spawn, type ChildProcess } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	rmdir,
	readFile,
	rename as fsRename,
	rm,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { connect as tcpConnect, type Socket } from "node:net";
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
import { sha, validPath } from "../../packages/protocol/src";
import {
	Engine,
	Http,
	Loop,
	type Files,
	type Persistence,
	type State,
} from "../../packages/sync-core/src";
import { bytes, client, Disk, Link } from "../simulation/client";

const secret = crypto.randomUUID();
let child: ChildProcess;
let dir: string;
let url: string;

async function startServer(dbName = "audit.sqlite") {
	child = spawn(
		`target/debug/vaultsync${process.platform === "win32" ? ".exe" : ""}`,
		[],
		{
			env: {
				...process.env,
				VAULTSYNC_ADMIN: secret,
				VAULTSYNC_DB: join(dir, dbName),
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
	url = `http://${JSON.parse(out.toString().split("\n")[0]).fields.address}`;
	expect((await fetch(`${url}/health`)).ok).toBe(true);
}

async function killServer() {
	if (child?.exitCode === null && child.signalCode === null) {
		const done = once(child, "exit");
		child.kill("SIGKILL");
		await done;
	}
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "vaultsync-audit-"));
	await startServer();
});

afterAll(async () => {
	await killServer();
	await rm(dir, { recursive: true, force: true });
});

async function createVaultPair() {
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

class RealOsDisk implements Files, Persistence {
	private blobs = new Disk();
	stage(h: string, data: Uint8Array) {
		return this.blobs.stage(h, data);
	}
	bytes(h: string) {
		return this.blobs.bytes(h);
	}
	async move(from: string, to: string, h: string) {
		const data = await this.read(from);
		if (!data || (await sha(data)) !== h || (await this.list()).includes(to))
			throw Error("stale move");
		await fsRename(join(this.root, from), join(this.root, to));
	}
	constructor(readonly root: string) {}
	async load(): Promise<State | null> {
		try {
			return JSON.parse(
				await readFile(join(this.root, ".index"), "utf8"),
			) as State;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw e;
		}
	}
	async save(s: State) {
		await writeFile(join(this.root, ".index"), JSON.stringify(s));
	}
	async list(): Promise<string[]> {
		const out: string[] = [];
		const walk = async (rel: string) => {
			const entries = await readdir(join(this.root, rel), {
				withFileTypes: true,
			});
			for (const entry of entries) {
				const next = rel ? `${rel}/${entry.name}` : entry.name;
				if (entry.name === ".index") continue;
				if (entry.isDirectory()) await walk(next);
				else if (entry.isFile()) out.push(next);
			}
		};
		await walk("");
		return out;
	}
	async read(p: string): Promise<Uint8Array | null> {
		try {
			return new Uint8Array(await readFile(join(this.root, p)));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return null;
		}
	}
	async replace(p: string, expected: string | null, body: Uint8Array | null) {
		const current = await this.read(p);
		if ((current ? await sha(current) : null) !== expected)
			throw Error(`stale write at ${p}`);
		const full = join(this.root, p);
		if (body) {
			await mkdir(dirname(full), { recursive: true });
			await writeFile(full, body);
		} else {
			await unlink(full);
		}
	}
}

function createMockObsidianVault(root: string, stripBomInProcess = true) {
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
			const names = await readdir(join(root, p));
			return { files: names.map((n) => `${p}/${n}`), folders: [] };
		},
		async stat(p) {
			const s = await stat(join(root, p));
			return { type: "file", ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size };
		},
		async rmdir(p, recursive) {
			expect(recursive).toBe(false);
			await rmdir(join(root, p));
			folders.delete(p);
		},
		async writeBinary(p, b) {
			await writeFile(join(root, p), new Uint8Array(b));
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
			const text = await readFile(join(root, p), "utf8");
			return stripBomInProcess ? text.replace(/^\uFEFF/, "") : text;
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
		async delete(file) {
			await unlink(join(root, file.path));
			files.delete(file.path);
		},
		getAllLoadedFiles() {
			return [...files.values(), ...folders.values()];
		},
		adapter: adapter as DataAdapter,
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
			const current = await (adapter.read as (p: string) => Promise<string>)(
				file.path,
			);
			const next = fn(current);
			await writeFile(join(root, file.path), next, "utf8");
			file.stat.size = Buffer.byteLength(next);
			return next;
		},
	};
	return { vault: vault as Vault, files, folders };
}

test("C-1 case-only move preserves the physical file and identity", async () => {
	const { a, vault, joinToken } = await createVaultPair();
	const bRoot = await mkdtemp(join(dir, "ntfs-b-"));
	const { token: bToken } = await new Http(url, vault, joinToken).register();
	const bDisk = new RealOsDisk(bRoot);
	const bNet = new Http(url, vault, bToken);
	const bEngine = new Engine(bDisk, bDisk, bNet);

	a.disk.write("Note.md", "important research");
	await a.sync();
	await bEngine.sync();
	expect(await bDisk.list()).toEqual(["Note.md"]);

	a.disk.files.delete("Note.md");
	a.disk.write("note.md", "important research");
	await a.engine.rename("Note.md", "note.md");
	await a.sync();

	await bEngine.sync();

	expect(await bDisk.list()).toEqual(["note.md"]);
	await bEngine.sync();
	await a.sync();

	expect(await a.disk.list()).toEqual(["note.md"]);
	const log = await a.net.changes(0);
	expect(log).toHaveLength(2);
	expect(log[1]).toMatchObject({
		file: log[0]?.file,
		path: "note.md",
		hash: await sha(bytes("important research")),
	});
});
test("C-2 offline peer swaps two identical files", async () => {
	const { a, b } = await createVaultPair();
	a.disk.write("a.md", "");
	a.disk.write("b.md", "");
	await a.sync();
	await b.sync();
	expect((await b.disk.list()).sort()).toEqual(["a.md", "b.md"]);

	a.disk.files.delete("a.md");
	a.disk.write("tmp.md", "");
	await a.engine.rename("a.md", "tmp.md");
	await a.sync();

	a.disk.files.delete("b.md");
	a.disk.write("a.md", "");
	await a.engine.rename("b.md", "a.md");
	await a.sync();

	a.disk.files.delete("tmp.md");
	a.disk.write("b.md", "");
	await a.engine.rename("tmp.md", "b.md");
	await a.sync();
	expect((await a.disk.list()).sort()).toEqual(["a.md", "b.md"]);

	await b.sync();

	expect((await b.disk.list()).sort()).toEqual(["a.md", "b.md"]);
	await b.sync();
	await a.sync();

	expect((await a.disk.list()).sort()).toEqual(["a.md", "b.md"]);
	const log = await a.net.changes(0);
	expect(log).toHaveLength(5);
	expect(log.every((e) => e.hash)).toBe(true);
	for (const e of log.slice(0, 2))
		expect((await b.disk.load())?.base[e.file]?.path).toBe(
			e.path === "a.md" ? "b.md" : "a.md",
		);
});
test("C-3 one edited owner and one dependent move", async () => {
	const { a, b } = await createVaultPair();
	a.disk.write("a.md", "file-1");
	a.disk.write("b.md", "file-2");
	await a.sync();
	await b.sync();

	a.disk.files.delete("b.md");
	await a.engine.deleted("b.md");
	await a.sync();
	a.disk.files.delete("a.md");
	a.disk.write("b.md", "file-1");
	await a.engine.rename("a.md", "b.md");
	await a.sync();

	b.disk.write("b.md", "file-2-edited");

	const cs = await b.sync();
	expect(cs).toHaveLength(1);
	const [c] = cs;
	if (!c) throw Error("missing conflict");
	expect(c.remote.hash).toBeNull();
	b.restart();
	b.disk.write("ok", "ok");
	expect(await b.sync()).toHaveLength(1);
	await a.sync();
	expect(a.disk.files.get("ok")).toEqual(bytes("ok"));
	expect(await b.engine.keepBoth(c)).toHaveLength(0);
	await a.sync();
	expect(await a.disk.snapshot()).toEqual(await b.disk.snapshot());
	expect(a.disk.files.get("b.md")).toEqual(bytes("file-1"));
	expect(a.disk.files.size).toBe(3);
	expect(Object.values(await a.disk.snapshot())).toContain(
		await sha(bytes("file-2-edited")),
	);
});
test("C-4 invalid reserved name cannot enter history", async () => {
	const { a, b } = await createVaultPair();
	const poisonedPath = "CON\uFEFF.txt";
	expect(validPath(poisonedPath)).toBe(false);

	const h = await sha(bytes("poison"));
	await a.net.put(h, bytes("poison"));

	const res = await fetch(`${a.net.root}/ops`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${a.token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			v: 1,
			op: crypto.randomUUID(),
			file: crypto.randomUUID(),
			path: poisonedPath,
			hash: h,
			base: null,
		}),
	});

	expect(res.status).toBe(400);
	expect(await a.net.changes(0)).toEqual([]);
	a.disk.write("ok", "safe");
	await a.sync();
	await b.sync();
	expect(b.disk.files.get("ok")).toEqual(bytes("safe"));
});
test("H-1 health stays available during slow PUTs", async () => {
	const parsed = new URL(url);
	const port = Number(parsed.port);
	const fakeVault = crypto.randomUUID();
	const fakeHash = "0".repeat(64);
	const sockets: Socket[] = [];
	try {
		for (let i = 0; i < 16; i++) {
			const sock = tcpConnect(port, "127.0.0.1");
			await once(sock, "connect");
			sock.write(
				`PUT /v1/${fakeVault}/objects/${fakeHash} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1024\r\n\r\n`,
			);
			sockets.push(sock);
		}
		await new Promise((r) => setTimeout(r, 80));

		expect(
			(await fetch(`${url}/health`, { signal: AbortSignal.timeout(400) })).ok,
		).toBe(true);
	} finally {
		for (const s of sockets) s.destroy();
		await new Promise((r) => setTimeout(r, 50));
	}
	expect((await fetch(`${url}/health`)).ok).toBe(true);
});

test("H-2 crash after cursor save cannot undo newer edits", async () => {
	const { a, vault, joinToken } = await createVaultPair();
	a.disk.write("doc.md", "base");
	await a.sync();

	const { token: bToken } = await new Http(url, vault, joinToken).register();
	let crashAfterCursorFour = false;
	class CrashDisk extends Disk {
		override async save(s: State) {
			await super.save(s);
			if (crashAfterCursorFour && s.cursor === 4 && !s.intent) {
				crashAfterCursorFour = false;
				throw Error("process crash after pull save");
			}
		}
	}
	const bDisk = new CrashDisk();
	let injected = false;
	class InterceptLink extends Link {
		override async submit(op: Parameters<Link["submit"]>[0]) {
			const ack = await super.submit(op);
			if (!injected && op.path.includes("(conflict ")) {
				injected = true;
				const hNew = await sha(bytes("peer-edited-conflict-copy"));
				await a.net.put(hNew, bytes("peer-edited-conflict-copy"));
				await a.net.submit({
					v: 1,
					op: crypto.randomUUID(),
					file: ack.file,
					path: ack.path,
					hash: hNew,
					base: ack.rev,
				});
				crashAfterCursorFour = true;
			}
			return ack;
		}
	}
	const bNet = new InterceptLink(url, vault, bToken);
	let bEngine = new Engine(bDisk, bDisk, bNet);
	await bEngine.sync();

	a.disk.write("doc.md", "remote-main");
	await a.sync();
	bDisk.write("doc.md", "local-edit");
	const [conflict] = await bEngine.sync();
	if (!conflict) throw Error("Expected conflict");

	await expect(bEngine.keepBoth(conflict)).rejects.toThrow(
		"process crash after pull save",
	);

	bEngine = new Engine(bDisk, bDisk, bNet);
	expect(await bEngine.sync()).toHaveLength(0);
	await a.sync();

	expect((await bDisk.load())?.cursor).toBe(4);
	const copyPath = [...bDisk.files.keys()].find((p) =>
		p.includes("(conflict "),
	);
	if (!copyPath) throw Error("Missing conflict copy");
	expect(new TextDecoder().decode(bDisk.files.get(copyPath))).toBe(
		"peer-edited-conflict-copy",
	);
	expect(new TextDecoder().decode(a.disk.files.get(copyPath))).toBe(
		"peer-edited-conflict-copy",
	);
});
test("H-1 bounded headers and authenticated bodies; control requests still progress", async () => {
	const { a } = await createVaultPair();
	const sockets: Socket[] = [];
	async function stall(part: string) {
		const s = tcpConnect(Number(new URL(url).port), "127.0.0.1");
		sockets.push(s);
		await once(s, "connect");
		const response = new Promise<string>((resolve) => {
			let out = "";
			s.on("data", (d) => {
				out += d.toString();
				if (out.includes("\r\n")) resolve(out.split("\r\n")[0] ?? "");
			});
			s.on("close", () => resolve(out));
			s.on("error", () => resolve(out));
		});
		s.write(part);
		return { response };
	}
	try {
		const slowHeader = await stall("GET /health HTTP/1.1\r\n");
		const request = `POST ${new URL(a.net.root).pathname}/ops HTTP/1.1\r\nHost: localhost\r\nContent-Length: 12\r\n`;
		const early = await stall(`${request}\r\n`);
		expect(await early.response).toContain("401");
		const slow = await stall(
			`${request}Authorization: Bearer ${a.token}\r\n\r\n`,
		);
		expect(await a.net.changes(0)).toEqual([]);
		expect(await slow.response).toContain("408");
		expect(await slowHeader.response).toMatch(/^$|408/);
		expect(await a.net.changes(0)).toEqual([]);
	} finally {
		for (const s of sockets) s.destroy();
	}
}, 12000);
test("idle Markdown tab catches up after blur and rejects edits during process", async () => {
	const { a, vault, joinToken } = await createVaultPair();
	const root = await mkdtemp(join(dir, "idle-"));
	const { vault: obs } = createMockObsidianVault(root, false);
	const { token } = await new Http(url, vault, joinToken).register();
	let open = false,
		focused = false,
		buffer = "one";
	const fs = new VaultFiles(
		obs,
		(_, old) => open && (focused || buffer !== old),
	);
	const peer = new Engine(fs, new Disk(), new Http(url, vault, token));
	a.disk.write("tab.md", "one");
	await a.sync();
	await peer.sync();
	open = focused = true;
	a.disk.write("tab.md", "two");
	await a.sync();
	await peer.sync();
	expect(await fs.read("tab.md")).toEqual(bytes("one"));
	focused = false;
	buffer = "unsaved";
	await peer.sync(false);
	expect(await fs.read("tab.md")).toEqual(bytes("one"));
	buffer = "one";
	expect(await peer.sync(false)).toHaveLength(0);
	expect(await fs.read("tab.md")).toEqual(bytes("two"));
	buffer = "two";
	const process = obs.process.bind(obs);
	obs.process = (file, fn, options) =>
		process(
			file,
			(current) => {
				buffer = "typed during download";
				return fn(current);
			},
			options,
		);
	await expect(
		fs.replace("tab.md", await sha(bytes("two")), bytes("three")),
	).rejects.toThrow("编辑冲突");
	expect(await fs.read("tab.md")).toEqual(bytes("two"));
});
test("H-5 active editor, invalid text, hidden children and case aliases protect originals", async () => {
	const root = await mkdtemp(join(dir, "editor-"));
	const { vault, files } = createMockObsidianVault(root, false);
	let open = false;
	const fs = new VaultFiles(vault, () => open);
	await fs.replace("Notes/a.md", null, bytes("one"));
	const live = files.get("Notes/a.md");
	const h = await sha(bytes("one"));
	open = true;
	await expect(fs.replace("Notes/a.md", h, null)).rejects.toThrow("正在编辑");
	await expect(fs.move("Notes/a.md", "next.md", h)).rejects.toThrow("正在编辑");
	expect(live?.path).toBe("Notes/a.md");
	open = false;
	await fs.replace("notes/b.md", null, bytes("two"));
	expect(await fs.read("notes/b.md")).toEqual(bytes("two"));
	const invalid = new Uint8Array([255, 0, 254]);
	await fs.replace("bad.md", null, invalid);
	await expect(
		fs.replace("bad.md", await sha(invalid), bytes("x")),
	).rejects.toThrow();
	expect(await fs.read("bad.md")).toEqual(invalid);
	await vault.createFolder("folder");
	await writeFile(join(root, "folder", ".hidden"), "hidden");
	await expect(fs.replace("folder", null, bytes("file"))).rejects.toThrow(
		"目录仍有内容",
	);
	expect(await readFile(join(root, "folder", ".hidden"), "utf8")).toBe(
		"hidden",
	);
});

test("H-3 rename mid-scan keeps original ID", async () => {
	const { a, vault, joinToken } = await createVaultPair();
	const { token } = await new Http(url, vault, joinToken).register();
	let hooked = false;
	let engine!: Engine;
	let renameDone: Promise<void> | undefined;

	class SlowScanDisk extends Disk {
		override async read(p: string) {
			const res = await super.read(p);
			if (hooked && p === "01-first.md") {
				hooked = false;
				this.files.delete("02-target.md");
				this.write("02-renamed.md", "preserve-identity");
				renameDone = engine.rename("02-target.md", "02-renamed.md");
			}
			return res;
		}
	}
	const disk = new SlowScanDisk();
	const net = new Http(url, vault, token);
	engine = new Engine(disk, disk, net);

	disk.write("01-first.md", "first");
	disk.write("02-target.md", "preserve-identity");
	await engine.sync();
	const initialLog = await a.net.changes(0);
	const initialEntry = initialLog.find((e) => e.path === "02-target.md");
	if (!initialEntry) throw Error("Missing initial entry");
	const originalFileId = initialEntry.file;

	hooked = true;
	await engine.sync();
	await renameDone;
	await engine.sync();

	const finalLog = await a.net.changes(0);
	const deleteEvent = finalLog.find(
		(e) => e.file === originalFileId && e.hash === null,
	);
	const recreatedEvent = finalLog.find((e) => e.path === "02-renamed.md");

	expect(deleteEvent).toBeUndefined();
	expect(recreatedEvent?.file).toBe(originalFileId);
});
test("H-4 local swap commits as a group", async () => {
	const { a } = await createVaultPair();
	a.disk.write("a.md", "alpha");
	a.disk.write("b.md", "beta");
	await a.sync();

	a.disk.write("a.md", "beta");
	a.disk.write("b.md", "alpha");
	await a.engine.rename("a.md", "tmp.md");
	await a.engine.rename("b.md", "a.md");
	await a.engine.rename("tmp.md", "b.md");

	expect(await a.sync()).toHaveLength(0);
	expect(await a.sync()).toHaveLength(0);
	const log = await a.net.changes(0);
	expect(log).toHaveLength(4);
	for (const e of log.slice(0, 2))
		expect([...log].reverse().find((x) => x.file === e.file)?.path).toBe(
			e.path === "a.md" ? "b.md" : "a.md",
		);
});
test("H-4 offline deletion releases occupied path", async () => {
	const { a } = await createVaultPair();
	a.disk.write("a.md", "old-a");
	a.disk.write("b.md", "from-b");
	await a.sync();

	a.net.offline = true;
	a.disk.files.delete("a.md");
	await a.engine.deleted("a.md");
	await expect(a.sync()).rejects.toThrow("offline"); // Queues tombstone for F1 ("a.md")

	a.disk.files.delete("b.md");
	a.disk.write("a.md", "from-b");
	await a.engine.rename("b.md", "a.md");

	a.net.offline = false;

	await a.sync();
	expect(await a.sync()).toHaveLength(0);
	const rows = await a.net.changes(0);
	expect(rows).toHaveLength(4);
	expect(rows[2]).toMatchObject({ file: rows[0]?.file, hash: null });
	expect(rows[3]).toMatchObject({ file: rows[1]?.file, path: "a.md" });
});
test("H-4 dependency order survives a later edit", async () => {
	const { a, b } = await createVaultPair();
	a.disk.write("a.md", "hello");
	a.disk.write("b.md", "world");
	await a.sync();
	await b.sync();

	a.disk.files.delete("b.md");
	a.disk.write("c.md", "world");
	await a.engine.rename("b.md", "c.md");
	await a.sync();

	a.disk.files.delete("a.md");
	a.disk.write("b.md", "hello");
	await a.engine.rename("a.md", "b.md");
	await a.sync();

	a.disk.write("c.md", "world-v2");
	await a.sync();

	expect(await b.sync()).toHaveLength(0);
	expect(await b.sync()).toHaveLength(0);
	await a.sync();
	expect(await b.disk.snapshot()).toEqual(await a.disk.snapshot());
	expect((await b.disk.list()).sort()).toEqual(["b.md", "c.md"]);
});
test("H-5 aliases BOM and recovery preserve live paths", async () => {
	const vRoot = await mkdtemp(join(dir, "obsidian-vault-"));
	const { vault: obsVault, files } = createMockObsidianVault(vRoot, true);
	const vf = new VaultFiles(obsVault);

	await vf.replace("Note.md", null, bytes("text"));

	const alias = await obsVault.adapter.exists("note.md");
	expect(await vf.read("note.md")).toEqual(alias ? bytes("text") : null);
	const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes("hello bom")]);
	await vf.replace("bom.md", null, bomBytes);
	const bomHash = await sha(bomBytes);

	await vf.replace("bom.md", bomHash, bytes("updated"));
	expect(await vf.read("bom.md")).toEqual(bytes("updated"));
	await vf.replace("dir/open.md", null, bytes("active note"));
	const openTFile = files.get("dir/open.md");
	if (!openTFile) throw Error("Missing TFile");
	const openHash = await sha(bytes("active note"));
	await vf.replace("dir/open.md", openHash, null);

	expect(openTFile.path).toBe("dir/open.md");
	await vf.replace("dir", null, bytes("now a file"));
	expect(await vf.read("dir")).toEqual(bytes("now a file"));
});
test("M-1 cursor zero detects different history", async () => {
	const { a } = await createVaultPair();
	a.disk.write("mine.md", "secret");
	await a.sync(); // cursor stays 0, s.heads[F1].seq === 1!
	const stateBefore = await a.disk.load();
	expect(stateBefore?.cursor).toBe(0);

	const { a: freshServerPeer, vault: v2 } = await createVaultPair();
	freshServerPeer.disk.write("other.md", "other");
	await freshServerPeer.sync();
	const swappedNet = new Http(url, v2, freshServerPeer.token);
	const aReconnected = new Engine(a.disk, a.disk, swappedNet);

	await expect(aReconnected.sync()).rejects.toThrow(/history|identity/);
	const serverRows = await swappedNet.changes(0);
	expect(serverRows.map((r) => r.path)).toEqual(["other.md"]);
});
test("H-6 WebSocket retry independent of HTTP", async () => {
	const { a } = await createVaultPair();
	let subscribeCount = 0;
	const wsBrokenNet: typeof a.net = Object.create(a.net);
	wsBrokenNet.subscribe = (_wake, closed) => {
		subscribeCount++;
		setTimeout(closed, 5);
		return () => {};
	};
	const timers: number[] = [];
	const origSetTimeout = globalThis.setTimeout;
	const loop = new Loop(a.engine, wsBrokenNet, () => {});
	const origWake = loop.wake;
	loop.wake = (delay = 180) => {
		timers.push(delay);
		return origWake(delay);
	};
	try {
		loop.wake(0);
		await new Promise((r) => origSetTimeout(r, 80));
		expect(subscribeCount).toBeGreaterThanOrEqual(1);

		expect(timers).not.toContain(2000);
	} finally {
		await loop.stop();
	}
});
test("M-2 reserve UTF8 suffix budget", async () => {
	const { a, b } = await createVaultPair();
	const longCjkName = `${"测".repeat(80)}.md`; // 243 bytes UTF-8, completely valid!
	expect(validPath(longCjkName)).toBe(true);
	a.disk.write(longCjkName, "A");
	b.disk.write(longCjkName, "B");
	await a.sync();
	const [conflict] = await b.sync();
	if (!conflict) throw Error("Expected conflict");

	await b.engine.keepBoth(conflict);
	await a.sync();
	expect(a.disk.files.size).toBe(2);
	expect((await a.disk.list()).every(validPath)).toBe(true);
	expect(await b.disk.snapshot()).toEqual(await a.disk.snapshot());
});
test("H-7 metadata and payload I/O are independent", async () => {
	const { vault, joinToken } = await createVaultPair();
	const { token } = await new Http(url, vault, joinToken).register();
	const net = new Http(url, vault, token);
	const disk = new Disk();
	const storeMap = new Map<string, string>();
	let bytesWritten = 0;
	let bytesRead = 0;
	let writeCount = 0;
	const adapter: Partial<DataAdapter> = {
		...binaryAdapter(),
		async exists(p: string) {
			return storeMap.has(p);
		},
		async read(p: string) {
			const v = storeMap.get(p) ?? "";
			bytesRead += v.length;
			return v;
		},
		async write(p: string, data: string) {
			writeCount++;
			bytesWritten += data.length;
			storeMap.set(p, data);
		},
	};
	const index = new Index(adapter as DataAdapter, "idx-");
	const engine = new Engine(disk, index, net);
	const rawTotal = 10 * 65536;
	for (let i = 0; i < 10; i++) {
		const buf = new Uint8Array(65536);
		buf.fill(i + 1);
		disk.files.set(`att-${i}.bin`, buf);
	}
	await engine.sync();
	expect(writeCount).toBeGreaterThan(0);
	expect(bytesWritten).toBeLessThan(rawTotal);
	expect(bytesRead).toBeLessThan(rawTotal);
	expect([...storeMap.values()].join("")).not.toContain("AQEBAQEBAQEB");
});
test("H-7 torn initial write must offer safe recovery", async () => {
	const brokenMap = new Map<string, string>([["fresh-1", '{"generation":1']]);
	const adapter: Partial<DataAdapter> = {
		async exists(p: string) {
			return brokenMap.has(p);
		},
		async read(p: string) {
			return brokenMap.get(p) ?? "";
		},
	};
	const index = new Index(adapter as DataAdapter, "fresh-");

	await expect(index.load()).rejects.toThrow(/同步索引损坏.*恢复/);
});
test("H-4 one prefix update per identity", async () => {
	const { a } = await createVaultPair();
	a.disk.write("notes", "v1");
	await a.sync(); // In s.base

	a.net.offline = true;
	a.disk.write("notes", "v2");
	await expect(a.sync()).rejects.toThrow("offline"); // Now in BOTH s.base and s.queue!

	await a.engine.rename("notes", "notes/index.md");
	const state = await a.disk.load();
	const fileId = state ? Object.keys(state.base)[0] : undefined;
	if (!state || !fileId) throw Error("Missing state");
	expect(state.moves[fileId]).toBe("notes/index.md");
});
function binaryAdapter() {
	const blobs = new Map<string, ArrayBuffer>();
	return {
		async writeBinary(p: string, b: ArrayBuffer) {
			blobs.set(p, b);
		},
		async readBinary(p: string) {
			const b = blobs.get(p);
			if (!b) throw Error("missing");
			return b;
		},
	};
}
