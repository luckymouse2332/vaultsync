import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync, backup } from "node:sqlite";
import { beforeAll, afterAll, expect, test, vi } from "vitest";
import { client, bytes, seeded } from "../simulation/client";
import { Engine, Http, Loop } from "../../packages/sync-core/src";
import {
	revision,
	sha,
	validPath,
	type Revision,
} from "../../packages/protocol/src";
import vectors from "../fixtures/v1.json";

const secret = crypto.randomUUID();
let child: ChildProcess, dir: string, url: string;
const groups: string[] = [];
async function start(dbName = "test.sqlite") {
	child = spawn(
		`target/debug/vaultsync${process.platform === "win32" ? ".exe" : ""}`,
		[],
		{
			env: {
				...process.env,
				VAULTSYNC_ADMIN: secret,
				VAULTSYNC_DB: join(dir, dbName),
				VAULTSYNC_ADDR: url ? new URL(url).host : "127.0.0.1:0",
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
	let remainder = "";
	child.stdout.on("data", (chunk: Buffer) => {
		const lines = (remainder + chunk.toString()).split("\n");
		remainder = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.includes("committed group")) continue;
			const { fields } = JSON.parse(line);
			if (fields.message === "committed group") groups.push(fields.group);
		}
	});
	url = `http://${JSON.parse(out.toString().split("\n")[0]).fields.address}`;
	expect((await fetch(`${url}/health`)).ok).toBe(true);
}
async function kill() {
	if (child?.exitCode === null && child.signalCode === null) {
		const done = once(child, "exit");
		child.kill("SIGKILL");
		await done;
	}
}
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "vaultsync-"));
	await start();
});
afterAll(async () => {
	await kill();
	await rm(dir, { recursive: true, force: true });
});
async function create() {
	const res = await fetch(`${url}/v1/vaults`, {
		method: "POST",
		headers: { Authorization: `Bearer ${secret}` },
	});
	expect(res.status).toBe(200);
	const { vault, join } = await res.json();
	return {
		a: await client(url, vault, join),
		b: await client(url, vault, join),
		vault,
	};
}
async function converged({ a, b }: Awaited<ReturnType<typeof create>>) {
	for (const c of [a, b, a, b]) expect(await c.sync()).toHaveLength(0);
	const heads = new Map<string, Revision>();
	let n = 0;
	for (;;) {
		const rows = await a.net.changes(n);
		for (const e of rows) {
			heads.set(e.file, e);
			n = e.seq;
		}
		if (rows.length < 100) break;
	}
	const remote: Record<string, string> = {};
	for (const e of heads.values())
		if (e.hash) {
			remote[e.path] = e.hash;
			expect(await sha(await b.net.get(e.hash))).toBe(e.hash);
		}
	for (const c of [a, b]) {
		expect(await c.disk.snapshot()).toEqual(remote);
		expect((await c.disk.load())?.cursor).toBe(n);
	}
}
test("connection cut after upstream commit, rename before retry", async () => {
	const pair = await create(),
		{ a, b, vault } = pair;
	const proxy = createServer(async (req, res) => {
		const buffers = [];
		for await (const chunk of req) buffers.push(chunk);
		const r = await fetch(url + req.url, {
			method: req.method,
			headers: { Authorization: `Bearer ${a.token}` },
			body: req.method === "GET" ? undefined : Buffer.concat(buffers),
		});
		const response = await r.arrayBuffer();
		if (req.url?.endsWith("/ops") && r.ok) {
			res.destroy();
			return;
		}
		res.writeHead(r.status);
		res.end(Buffer.from(response));
	});
	proxy.listen(0, "127.0.0.1");
	await once(proxy, "listening");
	try {
		const addr = proxy.address();
		if (!addr || typeof addr === "string") throw Error("listener failed");
		const broken = new Http(`http://127.0.0.1:${addr.port}`, vault, a.token);
		const engine = new Engine(a.disk, a.disk, broken);
		a.disk.write("before", "pending");
		await expect(engine.sync()).rejects.toThrow();
		const [original] = await b.net.changes(0);
		expect(original?.path).toBe("before");
		a.disk.files.delete("before");
		a.disk.write("after", "pending");
		await engine.rename("before", "after");
		a.restart();
		await converged(pair);
		const rows = await a.net.changes(0);
		expect(rows).toHaveLength(2);
		expect(rows[1]?.file).toBe(original?.file);
	} finally {
		proxy.close();
		proxy.closeAllConnections();
	}
});
test("remote rename onto a new local path pauses without creating copies", async () => {
	const pair = await create(),
		{ a, b } = pair;
	a.disk.write("old", "original");
	await converged(pair);
	b.disk.write("new", "independent");
	a.disk.files.delete("old");
	a.disk.write("new", "remote");
	await a.engine.rename("old", "new");
	await a.sync();
	expect(await b.sync()).toHaveLength(1);
	b.restart();
	const [c] = await b.sync();
	if (!c) throw Error("Missing conflict");
	expect(await b.disk.list()).toEqual(["old", "new"]);
	expect(await b.net.changes(0)).toHaveLength(2);
	await b.engine.keepBoth(c);
	await converged(pair);
	expect(b.disk.files.has("old")).toBe(false);
	expect(Object.values(await b.disk.snapshot()).sort()).toEqual(
		[await sha(bytes("independent")), await sha(bytes("remote"))].sort(),
	);
});
test("shared protocol vectors", async () => {
	expect(revision({ ...vectors.event, group: vectors.group }).group).toEqual(
		vectors.group,
	);
	for (const path of vectors.valid) expect(validPath(path)).toBe(true);
	for (const path of vectors.invalid) expect(validPath(path)).toBe(false);
	expect(await sha(bytes(""))).toBe(vectors.empty);
	expect(revision(vectors.event)).toEqual(vectors.event);
	expect(() => revision({ ...vectors.event, v: 2 })).toThrow();
});
test("C-4 generated Unicode path contract against Rust HTTP", async () => {
	const { a } = await create();
	const h = await sha(bytes("x"));
	await a.net.put(h, bytes("x"));
	const random = seeded(9631);
	const corpus = new Set([...vectors.valid, ...vectors.invalid]);
	for (const n of [254, 255, 256, 257])
		corpus.add([...Array(3).fill("d".repeat(255)), "a".repeat(n)].join("/"));
	for (const c of [
		"\uFEFF",
		"\u200D",
		"\u2003",
		"\u0085",
		"\u0000",
		"Σ",
		"İ",
		"\ud800",
		"\udfff",
		"👩‍💻",
		"\u0301",
		...Array.from({ length: 160 }, () =>
			String.fromCodePoint(Math.floor(random() * 0x110000)),
		),
	])
		corpus.add(`CoN${c}.txt`);
	for (const path of corpus) {
		const response = await fetch(`${a.net.root}/ops`, {
			method: "POST",
			headers: { Authorization: `Bearer ${a.token}` },
			body: JSON.stringify({
				op: crypto.randomUUID(),
				file: crypto.randomUUID(),
				path,
				base: null,
				hash: h,
				v: 1,
			}),
		});
		expect(response.status, JSON.stringify(path)).toBe(
			validPath(path) ? 200 : 400,
		);
	}
}, 30000);
test("H-4 atomic swap, stale member rollback, replay and old reader gate", async () => {
	const { a, b } = await create();
	a.disk.write("a", "1");
	a.disk.write("b", "2");
	await a.sync();
	const ops = (await a.net.changes(0)).map((e) => ({
		op: crypto.randomUUID(),
		file: e.file,
		path: e.path === "a" ? "b" : "a",
		base: e.rev,
		hash: e.hash,
		v: 1 as const,
	}));
	await expect(
		a.net.moves(ops.map((o, i) => (i ? { ...o, path: "b" } : o))),
	).rejects.toMatchObject({ code: "Conflict" });
	expect(await a.net.changes(0)).toHaveLength(2);
	const ack = await a.net.moves(ops);
	expect(await a.net.moves(ops)).toEqual(ack);
	await expect(b.net.moves(ops)).rejects.toMatchObject({ code: "Reuse" });
	await expect(a.net.moves([...ops].reverse())).rejects.toMatchObject({
		code: "Reuse",
	});
	expect(
		(
			await fetch(`${a.net.root}/changes?after=0`, {
				headers: { Authorization: `Bearer ${a.token}` },
			})
		).status,
	).toBe(426);
	expect(await a.net.changes(2)).toEqual(ack);
	await vi.waitFor(() =>
		expect(groups.filter((group) => group === ops[0]?.op)).toHaveLength(1),
	);
});
test("binary, empty, Unicode, edit, rename identity, delete, no echo or clock ordering", async () => {
	const pair = await create(),
		{ a, b } = pair;
	const file = "目录/多层/📁/笔记.md";
	a.disk.write(file, "hello");
	a.disk.write("空", "");
	a.disk.files.set("a.bin", new Uint8Array([0, 128, 255]));
	await a.sync();
	await b.sync();
	expect(await b.disk.snapshot()).toEqual(await a.disk.snapshot());
	const now = vi.spyOn(Date, "now").mockReturnValue(1);
	try {
		b.disk.write(file, "changed");
		await b.sync();
	} finally {
		now.mockRestore();
	}
	await a.sync();
	expect(a.disk.files.get(file)).toEqual(bytes("changed"));
	a.disk.files.delete(file);
	a.disk.write("改名.md", "changed");
	await a.engine.rename(file, "改名.md");
	await a.sync();
	await b.sync();
	expect(b.disk.files.has(file)).toBe(false);
	expect(b.disk.files.has("改名.md")).toBe(true);
	b.disk.files.delete("空");
	await b.engine.deleted("空");
	await b.sync();
	await converged(pair);
	const rows = await a.net.changes(0);
	expect(rows).toHaveLength(6);
	expect(rows.find((r) => r.path === file)?.file).toBe(
		rows.find((r) => r.path === "改名.md")?.file,
	);
});
test("verified create, edit, move and deletion consume their own events", async () => {
	const { a, b } = await create();
	const replace = b.disk.replace.bind(b.disk);
	b.disk.replace = async (path, before, body) => {
		await replace(path, before, body);
		if (!body) await b.engine.observedRemoval(path);
		else {
			expect(b.engine.changed(path)).toBe(false);
			expect(b.engine.changed(path)).toBe(false);
		}
	};
	const move = b.disk.move.bind(b.disk);
	b.disk.move = async (from, to, hash) => {
		await move(from, to, hash);
		await b.engine.rename(from, to);
		await b.engine.observedRemoval(from);
	};
	async function transfer() {
		await a.sync();
		expect(b.engine.status(await b.engine.sync(false))).toBe("已同步");
		expect(await b.disk.snapshot()).toEqual(await a.disk.snapshot());
	}
	a.disk.write("a.md", "first");
	await transfer();
	a.disk.write("a.md", "second");
	await transfer();
	a.disk.files.delete("a.md");
	a.disk.write("b.md", "second");
	await a.engine.rename("a.md", "b.md");
	await transfer();
	a.disk.files.delete("b.md");
	await a.engine.deleted("b.md");
	await transfer();
	expect(await b.net.changes(0)).toHaveLength(4);
});
test("a write notification during verification survives and syncs without polling", async () => {
	const { a, b } = await create();
	a.disk.write("note.md", "remote");
	await a.sync();
	const replace = b.disk.replace.bind(b.disk);
	const read = b.disk.read.bind(b.disk);
	let installed = false;
	let reads = 0;
	b.disk.replace = async (path, before, body) => {
		await replace(path, before, body);
		b.engine.changed(path);
		installed = true;
	};
	b.disk.read = async (path) => {
		const snapshot = await read(path);
		if (installed && ++reads === 1) {
			b.engine.changed(path);
		}
		return snapshot;
	};
	const updates: string[] = [];
	b.net.subscribe = () => () => {};
	const loop = new Loop(b.engine, b.net, (status) => updates.push(status));
	try {
		loop.wake(0);
		await vi.waitFor(() => expect(updates[0]).toBe("已同步"), {
			timeout: 3000,
		});
		expect(reads).toBeGreaterThanOrEqual(3);
		expect(await b.net.changes(0)).toHaveLength(1);
	} finally {
		await loop.stop();
	}
});
test("editing after the final snapshot is not discarded with the write echo", async () => {
	const { a, b } = await create();
	a.disk.write("note.md", "remote");
	await a.sync();
	const read = b.disk.read.bind(b.disk);
	let reads = 0;
	b.disk.read = async (path) => {
		const snapshot = await read(path);
		if (snapshot && ++reads === 2) {
			b.disk.write(path, "user edit");
			b.engine.changed(path);
		}
		return snapshot;
	};
	expect(b.engine.status(await b.sync())).toBe("等待复核");
	await b.engine.sync(false);
	await a.sync();
	expect(a.disk.files.get("note.md")).toEqual(bytes("user edit"));
});
test("overview distinguishes unknown, empty, deleted and conflicting files", async () => {
	const { a, b } = await create();
	expect(a.engine.overview()).toBeUndefined();
	await a.sync();
	expect(a.engine.overview()).toMatchObject({ files: 0, cursor: 0 });
	a.disk.write("note.md", "one");
	a.disk.write("other.md", "two");
	await a.sync();
	await b.sync();
	a.disk.files.delete("other.md");
	await a.engine.deleted("other.md");
	await a.sync();
	await b.sync();
	expect(b.engine.overview()).toMatchObject({
		files: 1,
		cursor: 3,
		queued: 0,
		conflicts: 0,
		latest: { path: "other.md", deleted: true },
	});
	a.disk.write("note.md", "remote");
	b.disk.write("note.md", "local");
	await a.sync();
	await b.sync();
	expect(b.engine.overview()).toMatchObject({
		files: 1,
		cursor: 4,
		queued: 1,
		conflicts: 1,
		latest: { path: "note.md", deleted: false },
	});
});
test("ack lost, SIGKILL server, restart both clients, repeated event and interrupted local apply", async () => {
	const pair = await create(),
		{ a, b } = pair;
	a.disk.write("x", "v");
	a.net.loseAck = true;
	await expect(a.sync()).rejects.toThrow("ack lost");
	expect((await a.disk.load())?.flight).toBeTruthy();
	await kill();
	await start();
	a.restart();
	await a.sync();
	b.net.duplicate = true;
	b.disk.crash = true;
	await expect(b.sync()).rejects.toThrow("crash after write");
	b.restart();
	await converged(pair);
	expect(await a.net.changes(0)).toHaveLength(1);
});
test.each(["initial", "edit", "remote-delete", "local-delete"])(
	"pause only conflicted file and keep both: %s",
	async (kind) => {
		const pair = await create(),
			{ a, b } = pair;
		if (kind !== "initial") {
			a.disk.write("n.md", "base");
			await a.sync();
			await b.sync();
		}
		if (kind === "remote-delete") {
			a.disk.files.delete("n.md");
			await a.engine.deleted("n.md");
		} else a.disk.write("n.md", "A");
		if (kind === "local-delete") {
			b.disk.files.delete("n.md");
			await b.engine.deleted("n.md");
		} else b.disk.write("n.md", "B");
		a.disk.write("ok", "synced");
		await a.sync();
		const blocked = await b.sync();
		expect(blocked).toHaveLength(1);
		expect(b.disk.files.get("ok")).toEqual(bytes("synced"));
		expect(b.disk.files.size).toBe(kind === "local-delete" ? 1 : 2);
		b.restart();
		expect(await b.sync()).toHaveLength(1);
		const conflict = blocked[0];
		if (!conflict) throw Error("Missing conflict");
		b.net.loseAck = true;
		await expect(b.engine.keepBoth(conflict)).rejects.toThrow("ack lost");
		b.restart();
		await converged(pair);
		const hashes = Object.values(await a.disk.snapshot());
		for (const value of kind === "remote-delete"
			? ["B"]
			: kind === "local-delete"
				? ["A"]
				: ["A", "B"])
			expect(hashes).toContain(await sha(bytes(value)));
		expect(hashes).toHaveLength(kind.includes("delete") ? 2 : 3);
	},
);
test("stale conflict choice cannot overwrite another edit", async () => {
	const { a, b } = await create();
	a.disk.write("x", "a");
	b.disk.write("x", "b");
	await a.sync();
	const [c] = await b.sync();
	b.disk.write("x", "new");
	if (!c) throw Error("Missing conflict");
	await expect(b.engine.keepBoth(c)).rejects.toThrow("changed");
	expect(b.disk.files.get("x")).toEqual(bytes("new"));
});
test("authentication, invalid ops, path containment, hash mismatch, op reuse", async () => {
	const { a, vault } = await create(),
		other = await create();
	await expect(
		new Http(url, other.vault, a.token).changes(0),
	).rejects.toMatchObject({ status: 401 });
	await expect(new Http(url, vault, "bad").register()).rejects.toMatchObject({
		status: 401,
	});
	expect((await fetch(`${url}/v1/vaults`, { method: "POST" })).status).toBe(
		401,
	);
	const hash = await sha(bytes("ok"));
	await a.net.put(hash, bytes("ok"));
	await expect(other.a.net.get(hash)).rejects.toMatchObject({ status: 404 });
	const headers = { Authorization: `Bearer ${a.token}` };
	expect(
		(
			await fetch(`${a.net.root}/objects/${hash}`, {
				method: "PUT",
				headers,
				body: "wrong",
			})
		).status,
	).toBe(400);
	const op = {
		file: crypto.randomUUID(),
		op: crypto.randomUUID(),
		v: 1 as const,
		base: null,
		path: "a",
		hash,
	};
	for (const path of vectors.invalid)
		await expect(a.net.submit({ ...op, path })).rejects.toMatchObject({
			status: 400,
		});
	const e = await a.net.submit(op);
	expect(await a.net.submit(op)).toEqual(e);
	await expect(a.net.submit({ ...op, path: "b" })).rejects.toMatchObject({
		code: "Reuse",
	});
	for (const body of [
		"{",
		JSON.stringify({
			...op,
			op: crypto.randomUUID(),
			base: e.rev,
			hash: undefined,
		}),
	])
		expect(
			(await fetch(`${a.net.root}/ops`, { method: "POST", headers, body }))
				.status,
		).toBe(400);
	expect(await a.net.changes(0)).toHaveLength(1);
});
test("WebSocket wakeup and automatic retry from offline", async () => {
	const pair = await create(),
		{ a, b } = pair;
	b.net.offline = true;
	const updates: string[] = [];
	const loop = new Loop(
		b.engine,
		b.net,
		(x) => updates.push(x),
		() => 0,
	);
	loop.wake(0);
	try {
		await vi.waitFor(() => expect(updates[0]).toContain("offline"));
		b.net.offline = false;
		await vi.waitFor(() => expect(updates).toContain("已同步"), {
			timeout: 4000,
		});
		a.disk.write("live", "ok");
		await a.sync();
		await vi.waitFor(() => expect(b.disk.files.has("live")).toBe(true), {
			timeout: 4000,
		});
	} finally {
		await loop.stop();
	}
}, 10000);
test("seed 731: outages, durable outbox and replay converge", async () => {
	const pair = await create(),
		{ a, b } = pair,
		random = seeded(731);
	for (let i = 0; i < 20; i++) {
		const c = random() < 0.5 ? a : b;
		c.disk.write(`seed/${i}`, String(random()));
		c.net.offline = random() < 0.35;
		c.net.loseAck = random() < 0.3;
		try {
			await c.sync();
		} catch (e) {
			expect(String(e)).toMatch(/offline|ack lost/);
			c.restart();
		}
	}
	for (const c of [a, b]) {
		c.net.loseAck = false;
		c.net.offline = false;
	}
	await converged(pair);
	expect(a.disk.files.size).toBe(20);
}, 20000);
test("multi-page catchup, tombstone restore and cursor fork detection", async () => {
	const pair = await create(),
		{ a, b } = pair;
	const hash = await sha(bytes("x"));
	await a.net.put(hash, bytes("x"));
	const file = crypto.randomUUID();
	let last: Revision | undefined;
	for (let i = 0; i < 105; i++) {
		last = await a.net.submit({
			v: 1,
			file,
			op: crypto.randomUUID(),
			base: last?.rev ?? null,
			path: `n${i}`,
			hash,
		});
	}
	if (!last) throw Error("missing final revision");
	await b.sync();
	expect(await b.disk.list()).toEqual(["n104"]);
	const deleted = await a.net.submit({
		v: 1,
		file,
		op: crypto.randomUUID(),
		base: last.rev,
		path: last.path,
		hash: null,
	});
	await b.sync();
	expect(await b.disk.list()).toEqual([]);
	await a.net.submit({
		v: 1,
		file,
		op: crypto.randomUUID(),
		base: deleted.rev,
		path: last.path,
		hash,
	});
	await converged(pair);
	expect(b.disk.files.get(last.path)).toEqual(bytes("x"));
	const state = await b.disk.load();
	if (!state) throw Error("no index");
	state.anchor = crypto.randomUUID();
	await b.disk.save(state);
	await expect(b.sync()).rejects.toThrow("history changed");
}, 20000);
test("a lost first ACK cannot be replayed by another registered device", async () => {
	const { a, b } = await create();
	a.disk.write("first", "body");
	a.net.loseAck = true;
	await expect(a.sync()).rejects.toThrow("ack lost");
	await expect(new Engine(a.disk, a.disk, b.net).sync()).rejects.toThrow(
		"identity",
	);
	expect((await a.disk.load())?.flight).toBeTruthy();
	a.restart();
	await a.sync();
	expect(await b.net.changes(0)).toHaveLength(1);
});
test("two simultaneous writers and unrelated progress", async () => {
	const pair = await create(),
		{ a, b } = pair;
	a.disk.write("item", "base");
	await converged(pair);
	a.disk.write("item", "A");
	b.disk.write("item", "B");
	await Promise.all([a.sync(), b.sync()]);
	const conflicts = await Promise.all([a.sync(), b.sync()]);
	expect(conflicts.flat()).toHaveLength(1);
	const loser = conflicts[0].length ? a : b;
	const [conflict] = conflicts.flat();
	if (!conflict) throw Error("expected conflict");
	loser.disk.write("other", "kept");
	await loser.sync();
	expect((await a.net.changes(0)).some((e) => e.path === "other")).toBe(true);
	await loser.engine.keepBoth(conflict);
	await converged(pair);
	expect(Object.values(await a.disk.snapshot())).toEqual(
		expect.arrayContaining([await sha(bytes("A")), await sha(bytes("B"))]),
	);
});
test("M-1 restore previous SQLite history under same vault and device", async () => {
	const { a, b } = await create();
	const live = new DatabaseSync(join(dir, "test.sqlite"), { readOnly: true });
	try {
		await backup(live, join(dir, "before.sqlite"));
	} finally {
		live.close();
	}
	a.disk.write("a", "A");
	await a.sync();
	expect((await a.disk.load())?.cursor).toBe(0);
	await kill();
	try {
		await start("before.sqlite");
		b.disk.write("b", "B");
		await b.sync();
		a.restart();
		await expect(a.sync()).rejects.toThrow("history changed");
		expect((await a.disk.load())?.cursor).toBe(0);
		expect(a.disk.files.get("a")).toEqual(bytes("A"));
		expect((await a.net.changes(0)).map((e) => e.path)).toEqual(["b"]);
	} finally {
		await kill();
		await start();
	}
}, 20000);
test("L-1 WS suppresses self and replay, one notification for a fresh op", async () => {
	const { a, b } = await create();
	let ca = 0,
		cb = 0;
	const closeA = a.net.subscribe(
			() => ca++,
			() => {},
		),
		closeB = b.net.subscribe(
			() => cb++,
			() => {},
		);
	try {
		await vi.waitFor(() => expect([ca, cb]).toEqual([1, 1]));
		const h = await sha(bytes("x"));
		await a.net.put(h, bytes("x"));
		const op = {
			op: crypto.randomUUID(),
			file: crypto.randomUUID(),
			path: "a",
			v: 1 as const,
			hash: h,
			base: null,
		};
		const event = await a.net.submit(op);
		await vi.waitFor(() => expect(cb).toBe(2));
		expect(await a.net.submit(op)).toEqual(event);
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect([ca, cb]).toEqual([1, 2]);
	} finally {
		closeA();
		closeB();
	}
});
test("L-2 cross-vault log reads progress while uploading a maximum-size object", async () => {
	const { a } = await create(),
		{ b } = await create();
	const blob = new Uint8Array(16 * 1024 * 1024);
	const hash = await sha(blob);
	const start = performance.now();
	const data = a.net.put(hash, blob).then(() => a.net.get(hash));
	for (let i = 0; i < 24; i++) expect(await b.net.changes(0)).toEqual([]);
	const elapsed = performance.now() - start;
	expect(elapsed).toBeLessThan(5000);
	expect(await sha(await data)).toBe(hash);
	console.log("24 cross-vault reads, ms", Math.round(elapsed));
}, 20000);
test("oversized payload, stale revisions, cursor bounds, path aliases and malformed version", async () => {
	const { a } = await create();
	const hash = await sha(bytes("a"));
	await a.net.put(hash, bytes("a"));
	const op = {
		v: 1 as const,
		file: crypto.randomUUID(),
		op: crypto.randomUUID(),
		path: "目录/A.md",
		hash,
		base: null,
	};
	await a.net.submit(op);
	for (const path of ["目录/a.md", "目录", "目录/A.md/child"]) {
		await expect(
			a.net.submit({
				...op,
				file: crypto.randomUUID(),
				op: crypto.randomUUID(),
				path,
			}),
		).rejects.toMatchObject({ code: "Conflict" });
	}
	await expect(
		a.net.submit({ ...op, op: crypto.randomUUID() }),
	).rejects.toMatchObject({ code: "Conflict" });
	await expect(a.net.changes(100)).rejects.toMatchObject({ code: "Cursor" });
	const headers = { Authorization: `Bearer ${a.token}` };
	for (const [body, status] of [
		[JSON.stringify({ ...op, v: 2 }), 426],
		[" ".repeat(8193), 413],
	] as const) {
		expect(
			(await fetch(`${a.net.root}/ops`, { method: "POST", headers, body }))
				.status,
		).toBe(status);
	}
});
