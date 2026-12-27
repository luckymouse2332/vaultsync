import { test, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import {
	Engine,
	Http,
	Loop,
	RemoteError,
	type Transport,
	initial,
	receive,
	acknowledge,
} from "../../packages/sync-core/src";
import {
	sha,
	MAX,
	type Op,
	type Revision,
	historyRevision,
} from "../../packages/protocol/src";
import { Disk, bytes, seeded } from "../simulation/client";
import { Index } from "../../apps/obsidian-plugin/src/journal";
import { nextGroup, makeOp } from "../../packages/sync-core/src/planner";
import type { DataAdapter } from "obsidian";

const id = () => crypto.randomUUID();
class Ledger {
	log: Revision[] = [];
	blobs = new Map<string, Uint8Array>();
	heads = new Map<string, Revision>();
	link() {
		const device = id();
		const submit = (ops: Op[]) => {
			const prior = ops.map((op) => this.log.find((e) => e.op === op.op));
			if (prior.some(Boolean))
				return prior.map((e, i) => {
					if (
						!e ||
						e.device !== device ||
						e.file !== ops[i]?.file ||
						e.base !== ops[i]?.base ||
						e.path !== ops[i]?.path ||
						e.hash !== ops[i]?.hash
					)
						throw Error("reuse");
					return e;
				});
			const final = new Map(this.heads);
			const rows = ops.map((op, i) => {
				if ((this.heads.get(op.file)?.rev ?? null) !== op.base)
					throw new RemoteError(409, "Conflict");
				if (op.hash && !this.blobs.has(op.hash)) throw Error("missing bytes");
				const e = {
					...op,
					device,
					seq: this.log.length + i + 1,
					rev: id(),
					group:
						ops.length > 1
							? { id: ops[0]?.op ?? "", index: i, size: ops.length }
							: undefined,
				};
				final.set(e.file, e);
				return e;
			});
			const names = new Set<string>();
			for (const e of final.values())
				if (e.hash) {
					const p = e.path.toLowerCase();
					for (const n of names)
						if (n === p || p.startsWith(`${n}/`) || n.startsWith(`${p}/`))
							throw new RemoteError(409, "Conflict");
					names.add(p);
				}
			this.log.push(...rows);
			this.heads = final;
			return rows;
		};
		const link: Transport = {
			device,
			changes: async (after) => this.log.slice(after, after + 100),
			submit: async (op) => {
				const first = submit([op])[0];
				if (!first) throw Error("missing");
				return first;
			},
			moves: async (ops) => submit(ops),
			put: async (h, b) => {
				if ((await sha(b)) !== h) throw Error("bad hash");
				this.blobs.set(h, b.slice());
			},
			get: async (h) => {
				const data = this.blobs.get(h);
				if (!data) throw Error("missing");
				return data.slice();
			},
			subscribe: () => () => {},
		};
		return link;
	}
}
class Volume extends Disk {
	reads = 0;
	constructor(private insensitive: boolean) {
		super();
	}
	key(p: string) {
		const name = p.normalize("NFC");
		return this.insensitive ? name.toUpperCase() : name;
	}
	actual(p: string) {
		return [...this.files.keys()].find((x) => this.key(x) === this.key(p));
	}
	override async read(p: string) {
		this.reads++;
		return this.files.get(this.actual(p) ?? p) ?? null;
	}
	private free(p: string) {
		const name = this.key(p);
		for (const k of this.files.keys()) {
			const x = this.key(k);
			if (name === x || name.startsWith(`${x}/`) || x.startsWith(`${name}/`))
				throw Error("occupied");
		}
	}
	override async replace(p: string, h: string | null, b: Uint8Array | null) {
		if (!h) this.free(p);
		await super.replace(p, h, b);
	}
	override async move(from: string, to: string, h: string) {
		this.free(to);
		await super.move(from, to, h);
	}
}
function peer(l: Ledger, disk = new Volume(true)) {
	const net = l.link();
	return {
		net,
		disk,
		engine: new Engine(disk, disk, net),
		restart() {
			this.engine = new Engine(disk, disk, net);
		},
	};
}
function* permutations(items: string[]): Generator<string[]> {
	if (!items.length) {
		yield [];
		return;
	}
	for (const x of items)
		for (const rest of permutations(items.filter((v) => v !== x)))
			yield [x, ...rest];
}
test("M0.1 H1 independent SCCs, prefix chain and external blockers", () => {
	const live = new Map(
		["dir", "b", "c", "d", "tail", "end"].map((x) => [x, x]),
	);
	const remaining = [
		["new", "dir/new"],
		["end", "tail"],
		["tail", "dir/tail"],
		["b", "dir/b"],
		["dir", "b"],
		["c", "d"],
		["d", "c"],
	].map(([f, p]) =>
		makeOp(String(f), String(p), "h", f === "new" ? null : "r"),
	);
	const batches: string[][] = [];
	while (remaining.length) {
		const group = nextGroup(remaining, live);
		expect(group.length).toBeGreaterThan(0);
		batches.push(group.map((e) => e.file));
		for (const e of group) {
			remaining.splice(remaining.indexOf(e), 1);
			live.set(e.file, e.path);
		}
	}
	expect(batches).toEqual([
		["b", "dir"],
		["new"],
		["tail"],
		["end"],
		["c", "d"],
	]);
	expect(nextGroup([makeOp("x", "dir", "h", null)], live)).toEqual([]);
});
test("M0.1 H1 group limit, persistent rejection, user retry and unrelated progress", async () => {
	for (const size of [64, 65]) {
		const l = new Ledger(),
			a = peer(l);
		for (let i = 0; i < size; i++) a.disk.write(`p${i}`, "same");
		await a.engine.sync();
		await a.engine.rename("p0", "tmp");
		for (let i = 1; i < size; i++) await a.engine.rename(`p${i}`, `p${i - 1}`);
		await a.engine.rename("tmp", `p${size - 1}`);
		const moves = a.net.moves;
		let calls = 0;
		a.net.moves = async () => {
			calls++;
			throw new RemoteError(409, "Conflict");
		};
		await a.engine.sync();
		a.restart();
		a.disk.write("free", "other");
		await a.engine.sync();
		expect(calls).toBe(size === 64 ? 1 : 0);
		expect(l.log.at(-1)?.path).toBe("free");
		expect(Object.keys(a.engine.problems)).toHaveLength(size);
		a.net.moves = moves;
		if (size === 64) await a.engine.retryMoves();
		else {
			a.disk.files.delete("p0");
			a.disk.write("vacant", "same");
			await a.engine.rename("p0", "vacant");
		}
		await a.engine.sync();
		expect(a.engine.problems).toEqual({});
		expect(l.log).toHaveLength(size * 2 + 1);
	}
}, 20000);
test("I1–10 seeded multi-client edits, offline catchup, rename, deletion and restart", async () => {
	const count = Number(process.env.VAULTSYNC_SEEDS ?? 100);
	if (!Number.isSafeInteger(count) || count < 100)
		throw Error("at least 100 seeds");
	for (let seed = 1; seed <= count; seed++) {
		const rnd = seeded(seed),
			l = new Ledger();
		const clients = Array.from({ length: 2 + (seed % 2) }, (_, i) =>
			peer(l, new Volume(i % 2 === 0)),
		);
		const files = clients.map((_, i) => ({
			path: `owned-${i}`,
			content: "",
			file: "",
			present: false,
		}));
		const allocated = new Set<string>();
		const trace: string[] = [];
		try {
			for (let i = 0; i < 100; i++) {
				const k = Math.floor(rnd() * clients.length),
					c = clients[k],
					f = files[k];
				if (!c || !f) throw Error("peer");
				const action = Math.floor(rnd() * 7);
				trace.push(`${k}.${action}`);
				if (action === 0) {
					c.restart();
					continue;
				}
				if (action === 1 && f.file) {
					const dest = `owned-${k}-${i}`;
					c.disk.files.delete(f.path);
					c.disk.write(dest, f.content);
					await c.engine.rename(f.path, dest);
					f.path = dest;
				} else if (action === 2 && f.file) {
					c.disk.files.delete(f.path);
					await c.engine.deleted(f.path);
					f.file = "";
					f.present = false;
				} else if (action <= 4) {
					f.present = true;
					f.content = rnd() < 0.3 ? "" : `edit${i}`;
					c.disk.write(f.path, f.content);
				}
				const submit = c.net.submit;
				if (action === 5)
					c.net.submit = async (op) => {
						await submit(op);
						throw Error("lost ACK");
					};
				try {
					expect(await c.engine.sync()).toHaveLength(0);
				} catch (err) {
					if (String(err) !== "Error: lost ACK") throw err;
					c.restart();
					await c.engine.sync();
				} finally {
					c.net.submit = submit;
				}
				// Derive existence and payload from the issued commands only. Bind a
				// newly allocated identity once and forbid reuse after deletion.
				if (
					[...l.heads.values()].filter((e) => e.hash).length !==
					files.filter((f) => f.present).length
				)
					throw Error("unexpected live count");
				for (const x of files) {
					const e = [...l.heads.values()].find(
						(e) => e.hash && e.path === x.path,
					);
					if (Boolean(e) !== x.present) throw Error("wrong existence");
					if (x.file && e?.file !== x.file) throw Error("identity lost");
					if (e) {
						if (!x.file && allocated.has(e.file))
							throw Error("reused deleted identity");
						allocated.add(e.file);
						if (e.hash !== createHash("sha256").update(x.content).digest("hex"))
							throw Error("wrong digest");
						if (
							new TextDecoder().decode(l.blobs.get(e.hash ?? "")) !== x.content
						)
							throw Error("payload lost");
						x.file = e.file;
					}
				}
			}
			for (const c of clients) {
				await c.engine.sync();
				const s = await c.disk.load();
				expect(s?.cursor).toBe(l.log.length);
				expect(c.disk.files.size).toBe(files.filter((f) => f.file).length);
				for (const f of files)
					if (f.file) {
						expect(s?.base[f.file]?.path).toBe(f.path);
						expect(c.disk.files.get(f.path)).toEqual(bytes(f.content));
					}
			}
		} catch (err) {
			throw Error(`seed ${seed} prefix ${trace.join(",")}`, { cause: err });
		}
	}
}, 600000);
for (const insensitive of [false, true])
	test(`I1–4 all permutations 2..5 equal/distinct, insensitive=${insensitive}`, async () => {
		for (let n = 2; n <= 5; n++) {
			const paths = Array.from({ length: n }, (_, i) => `p${i}`);
			for (const perm of permutations(paths))
				for (const equal of [true, false]) {
					const l = new Ledger(),
						a = peer(l),
						b = peer(l, new Volume(insensitive));
					for (const p of paths) a.disk.write(p, equal ? "" : p);
					await a.engine.sync();
					await b.engine.sync();
					const original = l.log.slice();
					for (const p of paths) await a.engine.rename(p, `tmp${p}`);
					for (const [i, p] of paths.entries()) {
						const dest = String(perm[i]);
						await a.engine.rename(`tmp${p}`, dest);
						a.disk.write(dest, equal ? "" : p);
					}
					await a.engine.sync();
					b.restart();
					await b.engine.sync();
					const base = (await b.disk.load())?.base;
					for (const [i, e] of original.entries())
						if (base?.[e.file]?.path !== perm[i])
							throw Error(`identity failure ${perm}`);
					expect(await b.disk.snapshot()).toEqual(await a.disk.snapshot());
					b.disk.write(String(perm[0]), "unique");
					await b.engine.sync();
					expect(l.log.at(-1)?.file).toBe(original[0]?.file);
					expect(l.log.some((e) => !e.hash)).toBe(false);
				}
		}
	}, 120000);

test("I5/I10 missing is unconfirmed; isolate invalid, oversize, read failures and aliases", async () => {
	const l = new Ledger(),
		a = peer(l);
	a.disk.write("tracked", "must survive");
	a.disk.write("ok", "0");
	await a.engine.sync();
	a.disk.files.delete("tracked");
	a.restart();
	await a.engine.sync();
	await a.engine.sync();
	expect(l.log).toHaveLength(2);
	await a.engine.confirmMissing("tracked", false);
	expect(a.disk.files.get("tracked")).toEqual(bytes("must survive"));
	a.disk.files.set("big", new Uint8Array(MAX + 1));
	a.disk.write("bad?", "bad");
	a.disk.write("broken", "x");
	a.disk.write("ok", "1");
	a.disk.write("é", "one");
	a.disk.write("e\u0301", "two");
	const read = a.disk.read.bind(a.disk);
	a.disk.read = async (p) => {
		if (p === "broken") throw Error("permission");
		return read(p);
	};
	await a.engine.sync();
	expect(l.log).toHaveLength(3);
	expect(l.log.at(-1)?.path).toBe("ok");
	expect(Object.keys(a.engine.problems).length).toBeGreaterThanOrEqual(5);
});
test("I5 watcher deletion and same-path recreation require identity confirmation", async () => {
	const l = new Ledger(),
		a = peer(l);
	a.disk.write("p", "old");
	await a.engine.sync();
	a.disk.files.delete("p");
	await a.engine.observedRemoval("p");
	a.disk.write("p", "replacement");
	a.restart();
	await a.engine.sync();
	expect(l.log).toHaveLength(1);
	expect(a.engine.problems["/p"]).toContain("重新出现");
	await a.engine.confirmMissing("p", true);
	await a.engine.sync();
	expect(l.log).toHaveLength(3);
	expect(l.log[1]).toMatchObject({ file: l.log[0]?.file, hash: null });
	expect(l.log[2]?.file).not.toBe(l.log[0]?.file);
	expect(l.log[2]?.hash).toBe(await sha(bytes("replacement")));
});
test("M-1 H-2 I6/I7 page boundary, old ACK, truncation and restored divergent prefix", async () => {
	const l = new Ledger(),
		a = peer(l);
	for (let i = 0; i < 99; i++) a.disk.write(`n${i}`, "x");
	await a.engine.sync();
	const s = await a.disk.load();
	if (!s) throw Error("state");
	const first = l.log[0],
		second = l.log[1];
	if (!first || !second) throw Error("log");
	const ops = [first, second].map((e, i) => ({
		v: 1 as const,
		file: e.file,
		op: id(),
		path: i ? "n0" : "n1",
		hash: e.hash,
		base: e.rev,
	}));
	const group = await a.net.moves(ops);
	const copy = initial(),
		commits: number[] = [];
	await receive(copy, a.net, async () => {
		commits.push(copy.cursor);
	});
	expect(commits).toEqual([99, 101]);
	acknowledge(copy, [first], [first]);
	expect(copy.heads[first.file]).toEqual(group[0]);
	const fork = new Ledger();
	fork.log = [{ ...second, seq: 1 }];
	await expect(receive(s, fork.link(), async () => {})).rejects.toThrow(
		"history changed",
	);
	expect(s.cursor).toBe(0);
	await expect(
		receive(structuredClone(s), new Ledger().link(), async () => {}),
	).rejects.toThrow("truncated");
	const gaps = new Ledger();
	gaps.log = [first, { ...second, seq: 3 }];
	await expect(
		receive(initial(), gaps.link(), async () => {
			throw Error("advanced");
		}),
	).rejects.toThrow("Gap");
});
test("C-4 known legacy FEFF history stays isolated while later files apply", async () => {
	const l = new Ledger(),
		a = peer(l);
	a.disk.write("good", "x");
	await a.engine.sync();
	const good = l.log[0];
	if (!good) throw Error("missing");
	const old = historyRevision({
		...good,
		file: id(),
		rev: id(),
		op: id(),
		path: "CON\ufeff.txt",
	});
	l.log = [
		old,
		{ ...old, rev: id(), op: id(), seq: 2, base: old.rev, hash: null },
		{ ...good, seq: 3 },
	];
	const b = peer(l);
	await b.engine.sync();
	expect(await b.disk.list()).toEqual(["good"]);
	expect((await b.disk.load())?.cursor).toBe(3);
	expect(Object.keys((await b.disk.load())?.isolated ?? {})).toHaveLength(2);
});
test("I9 deterministic interruption before/after every save, stage and move", async () => {
	for (const phase of ["before", "after"])
		for (const scenario of ["move", "send", "resolve"]) {
			let boundaries = 0;
			for (let cut = 0; cut <= boundaries; cut++) {
				const l = new Ledger(),
					a = peer(l),
					b = peer(l);
				a.disk.write("a", "A");
				a.disk.write("b", "B");
				await a.engine.sync();
				await b.engine.sync();
				if (scenario === "move") {
					a.disk.write("a", "B");
					a.disk.write("b", "A2");
					await a.engine.rename("a", "tmp");
					await a.engine.rename("b", "a");
					await a.engine.rename("tmp", "b");
					await a.engine.sync();
				} else if (scenario === "resolve") {
					a.disk.write("a", "up");
					b.disk.write("a", "down");
					await a.engine.sync();
				} else b.disk.write("z", "sent");
				const [c] = scenario === "resolve" ? await b.engine.sync() : [];
				let n = 0,
					triggered = false;
				const hit = () => {
					if (++n === cut) {
						triggered = true;
						throw Error("simulated exit");
					}
				};
				const instrument =
					<A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
					async (...args: A) => {
						if (phase === "before") hit();
						await fn(...args);
						if (phase === "after") hit();
					};
				const d = b.disk;
				const originals = {
					save: d.save.bind(d),
					move: d.move.bind(d),
					replace: d.replace.bind(d),
					stage: d.stage.bind(d),
				};
				d.save = instrument(originals.save);
				d.move = instrument(originals.move);
				d.replace = instrument(originals.replace);
				d.stage = instrument(originals.stage);
				try {
					if (c) await b.engine.keepBoth(c);
					else await b.engine.sync();
				} catch (e) {
					expect(String(e)).toContain("simulated exit");
				}
				if (!cut) boundaries = n;
				else expect(triggered).toBe(true);
				Object.assign(d, originals);
				for (let i = 0; i < 2; i++) {
					b.restart();
					const [conflict] = await b.engine.sync();
					if (conflict) await b.engine.keepBoth(conflict);
					await a.engine.sync();
				}
				expect(await a.disk.snapshot(), scenario + phase + cut).toEqual(
					await d.snapshot(),
				);
				expect(
					[...d.files.keys()].some((x) => x.includes("vaultsync-move")),
				).toBe(false);
				expect(l.log).toHaveLength(scenario === "send" ? 3 : 4);
				expect(new Set(l.log.map((e) => e.op)).size).toBe(l.log.length);
				const values = [...d.files.values()]
					.map((x) => new TextDecoder().decode(x))
					.sort();
				expect(values).toEqual(
					(scenario === "move"
						? ["B", "A2"]
						: scenario === "resolve"
							? ["B", "up", "down"]
							: ["A", "B", "sent"]
					).sort(),
				);
			}
		}
}, 60000);
test("H-6 cancellation, timeouts and late results", async () => {
	let finish: () => void = () => {};
	const request = () =>
		new Promise<{ status: number; data: Uint8Array }>((resolve) => {
			finish = () => resolve({ status: 200, data: bytes("[]") });
		});
	const net = new Http(
		"https://example.invalid",
		id(),
		"test",
		request,
		undefined,
		15,
	);
	await expect(net.changes(0)).rejects.toThrow("超时");
	finish();
	const pending = net.changes(0);
	await Promise.resolve();
	net.cancel();
	await expect(pending).rejects.toThrow("停止");
	finish();
	await expect(net.changes(0)).rejects.toThrow("Stopped");
});
test("H-6 L-1 repeated WS disconnects never drive full scans", async () => {
	const l = new Ledger(),
		a = peer(l);
	a.disk.write("local", "x");
	await a.engine.sync();
	a.disk.reads = 0;
	let tries = 0;
	a.net.subscribe = (_, close) => {
		tries++;
		setTimeout(close, 10);
		return () => {};
	};
	vi.useFakeTimers();
	const loop = new Loop(
		a.engine,
		a.net,
		() => {},
		() => 1,
	);
	try {
		loop.wake(0);
		await vi.advanceTimersByTimeAsync(3599000);
		expect(tries).toBeGreaterThan(10);
		expect(tries).toBeLessThan(75);
		expect(a.disk.reads).toBeLessThanOrEqual(4);
	} finally {
		vi.useRealTimers();
		await loop.stop();
	}
});
function adapter() {
	const text = new Map<string, string>(),
		binary = new Map<string, ArrayBuffer>();
	const stats = { reads: 0, writes: 0, binary: 0 };
	const io: Partial<DataAdapter> = {
		async exists(p) {
			return text.has(p) || binary.has(p);
		},
		async read(p) {
			const raw = text.get(p) ?? "";
			stats.reads += Buffer.byteLength(raw);
			return raw;
		},
		async write(p, data) {
			stats.writes += Buffer.byteLength(data);
			text.set(p, data);
		},
		async readBinary(p) {
			const b = binary.get(p);
			if (!b) throw Error("missing");
			return b;
		},
		async writeBinary(p, b) {
			stats.binary += b.byteLength;
			binary.set(p, b);
		},
		async list() {
			return { files: [...text.keys(), ...binary.keys()], folders: [] };
		},
		async remove(p) {
			text.delete(p);
			binary.delete(p);
		},
	};
	return { io: io as DataAdapter, text, binary, stats };
}
test("H-7 M-4 bounded metadata, recoverable checkpoints, retained in-flight blobs", async () => {
	let prev = 0;
	for (const n of [10, 20, 40, 80]) {
		const l = new Ledger(),
			a = peer(l),
			{ io, stats } = adapter();
		for (let i = 0; i < n; i++)
			a.disk.files.set(`f${i}`, new Uint8Array(65536).fill(i));
		const index = new Index(io, "x/i-");
		await new Engine(a.disk, index, a.net).sync();
		expect(stats.binary).toBe(n * 65536);
		expect(stats.reads).toBeLessThan(n * 65536);
		expect(stats.writes).toBeLessThan(n * 65536);
		if (prev) expect(stats.writes / prev).toBeLessThan(2.5);
		prev = stats.writes;
		expect(await new Index(io, "x/i-").load()).toEqual(await index.load());
		console.log("metadata sample", n, stats);
	}
	const { io, binary } = adapter(),
		j = new Index(io, "y/idx-"),
		s = initial();
	const h = await sha(bytes("copy"));
	await j.stage(h, bytes("copy"));
	s.flight = [
		{
			blob: h,
			op: { op: id(), v: 1, file: id(), hash: h, path: "f", base: null },
		},
	];
	for (let n = 1; n <= 260; n++) {
		s.problems["/p"] = String(n);
		await j.save(s);
	}
	expect(binary.size).toBe(1);
	delete s.flight;
	for (let n = 261; n <= 530; n++) {
		s.problems["/p"] = String(n);
		await j.save(s);
	}
	expect(binary.size).toBe(0);
	expect(await new Index(io, "y/idx-").load()).toEqual(s);
}, 30000);
test("H-7 migration, torn journal and missing index block publication", async () => {
	const { io, text } = adapter();
	const hash = await sha(bytes("legacy")),
		file = id();
	const body = JSON.stringify({
		...initial(),
		version: 1,
		queue: {
			[file]: {
				op: { file, op: id(), path: "p", hash, v: 1, base: null },
				bytes: btoa("legacy"),
			},
		},
	});
	text.set(
		"i-1",
		JSON.stringify({
			generation: 1,
			body,
			digest: await sha(bytes(`1:${body}`)),
		}),
	);
	const j = new Index(io, "i-");
	expect((await j.load())?.queue[file]?.blob).toBe(hash);
	expect(await j.bytes(hash)).toEqual(bytes("legacy"));
	text.set("i-log1", "{");
	await expect(new Index(io, "i-").load()).rejects.toThrow("恢复");
	await expect(
		new Index(io, "missing-", undefined, true).load(),
	).rejects.toThrow("恢复");
});

test("tombstone restoration uses new path after old path was reused", async () => {
	const ledger = new Ledger(),
		a = peer(ledger),
		b = peer(ledger);
	a.disk.write("old", "first");
	await a.engine.sync();
	await b.engine.sync();
	a.disk.files.delete("old");
	await a.engine.deleted("old");
	await a.engine.sync();
	await b.engine.sync();
	a.disk.write("old", "second");
	await a.engine.sync();
	await b.engine.sync();
	const first = ledger.log[0],
		deleted = ledger.log[1];
	if (!first || !deleted) throw Error("missing log");
	await a.net.submit({
		v: 1,
		op: id(),
		file: first.file,
		hash: first.hash,
		path: "new",
		base: deleted.rev,
	});
	await b.engine.sync();
	expect(b.disk.files.get("new")).toEqual(bytes("first"));
	expect(b.disk.files.get("old")).toEqual(bytes("second"));
});
test("I1 I6 I9 three peers, racing edits, renames, deletes and lost resolution ACK", async () => {
	for (let seed = 1; seed <= 100; seed++) {
		const rnd = seeded(0x9e3779b9 ^ Math.imul(seed, 0x85ebca6b)),
			l = new Ledger();
		const a = peer(l),
			b = peer(l),
			c = peer(l);
		a.disk.write("p", "original");
		for (const x of [a, b, c]) await x.engine.sync();
		const original = l.log[0]?.file;
		const values = [`one-${seed}`, `two-${seed}`];
		const action = rnd();
		a.disk.write("p", String(values[0]));
		if (action < 0.3) {
			b.disk.files.delete("p");
			await b.engine.deleted("p");
			values.pop();
		} else if (action < 0.7) {
			b.disk.files.delete("p");
			b.disk.write("q", String(values[1]));
			await b.engine.rename("p", "q");
		} else b.disk.write("p", String(values[1]));
		const pair = rnd() < 0.5 ? [a, b] : [b, a];
		for (const x of pair) await x.engine.sync();
		const loser = pair[1];
		if (!loser) throw Error("missing client");
		loser.restart();
		const [f] = await loser.engine.sync();
		if (!f || f.remote.file !== original)
			throw Error(`expected conflict seed ${seed}`);
		expect(l.log).toHaveLength(2);
		const submit = loser.net.submit;
		loser.net.submit = async (op) => {
			await submit(op);
			throw Error("unknown outcome");
		};
		await expect(loser.engine.keepBoth(f)).rejects.toThrow("unknown outcome");
		loser.net.submit = submit;
		loser.restart();
		await loser.engine.sync();
		for (const x of [a, b, c]) {
			expect(await x.engine.sync()).toHaveLength(0);
			const observed = [...x.disk.files.values()].map((data) =>
				new TextDecoder().decode(data),
			);
			expect(observed.sort(), `seed ${seed}`).toEqual(values.sort());
			expect((await x.disk.load())?.cursor).toBe(3);
		}
		expect(l.log).toHaveLength(3);
	}
}, 30000);

test("M0.1 H4 lost single pointer never rewinds an authorized operation; broken committed chain stops", async () => {
	for (const name of ["tip0", "tip1", "seal"]) {
		const { io, text } = adapter(),
			j = new Index(io, "z-"),
			state = initial();
		await j.save(state);
		state.flight = [{ op: makeOp(id(), "x", null, id()) }];
		await j.save(state);
		text.set(`z-${name}`, "{");
		expect(await new Index(io, "z-").load()).toEqual(state);
		text.set("z-log2", "{");
		const snapshot = [...text];
		await expect(new Index(io, "z-").load()).rejects.toThrow("恢复");
		expect([...text]).toEqual(snapshot);
	}
});
test("M0.1 H4 migration, checkpoint rollover and retirement tolerate torn writes and lost write replies", async () => {
	for (const migration of [true, false]) {
		for (const mode of ["before", "torn", "after"]) {
			for (const name of migration
				? ["initialized", "log1", "tip1", "seal"]
				: ["log129", "tip1", "seal", "retired"]) {
				const { io, text } = adapter(),
					j = new Index(io, "x/j-"),
					state = initial();
				if (migration) {
					const body = JSON.stringify({ ...state, version: 1 });
					text.set(
						"x/j-0",
						JSON.stringify({
							generation: 2,
							body,
							digest: await sha(bytes(`2:${body}`)),
						}),
					);
				} else {
					for (let i = 1; i <= 128; i++) {
						state.cursor = i;
						await j.save(state);
					}
					state.cursor++;
				}
				const write = io.write;
				io.write = async (p, d) => {
					if (p !== `x/j-${name}`) return write(p, d);
					if (mode !== "before")
						await write(p, mode === "torn" ? d.slice(0, d.length / 2) : d);
					throw Error("interrupt");
				};
				await expect(migration ? j.load() : j.save(state)).rejects.toThrow(
					"interrupt",
				);
				io.write = write;
				const cold = new Index(io, "x/j-");
				const restored = await cold.load();
				expect(restored?.cursor).toBe(
					migration
						? 0
						: name === "seal" ||
								name === "retired" ||
								(name === "tip1" && mode === "after")
							? 129
							: 128,
				);
				if (migration) expect(text.has("x/j-0")).toBe(true);
				await cold.save(state);
				expect((await new Index(io, "x/j-").load())?.cursor).toBe(state.cursor);
			}
		}
	}
}, 30000);

test("M0.1 H2 held exit within one retry, stale target after move, third version or already written", async () => {
	for (const scenario of [
		"blocked",
		"moved",
		"offline-edit",
		"racing",
		"written",
		"moved-edit",
		"editor",
	]) {
		const l = new Ledger(),
			a = peer(l),
			b = peer(l);
		a.disk.write("doc", "one");
		await a.engine.sync();
		await b.engine.sync();
		const path = scenario.startsWith("moved") ? "dest" : "doc";
		if (path === "dest") {
			a.disk.files.delete("doc");
			await a.engine.rename("doc", path);
		}
		a.disk.write(path, "broken");
		await a.engine.sync();
		const original = b.disk.replace.bind(b.disk);
		const get = b.net.get;
		Object.assign(b.disk, { localFailure: () => true });
		b.disk.replace = async (p, h, data) => {
			if (scenario === "racing") b.disk.write(p, "third");
			if (scenario === "written") await original(p, h, data);
			throw Error("adapter interrupted");
		};
		if (scenario === "editor") {
			let open = false;
			Object.assign(b.disk, { editable: () => !open });
			b.net.get = async (h) => {
				open = true;
				return get(h);
			};
		}
		await b.engine.sync();
		expect(b.engine.recovery).toHaveLength(1);
		b.disk.replace = original;
		Object.assign(b.disk, { editable: () => true });
		const rejected = await sha(bytes("broken"));
		b.net.get = async (h) => {
			if (h === rejected && scenario !== "editor")
				throw Error("obsolete fetch");
			return get(h);
		};
		if (scenario.endsWith("-edit")) b.disk.write(path, "third");
		if (scenario !== "editor") {
			a.disk.write(path, "latest");
			await a.engine.sync();
		}
		b.disk.write("free", "ok");
		b.restart();
		const [c] = await b.engine.sync(false);
		expect(b.engine.recovery, scenario).toEqual([]);
		expect(l.log.at(-1)?.path).toBe("free");
		if (scenario === "racing" || scenario.endsWith("-edit")) {
			if (!c) throw Error(`lost conflict ${scenario}`);
			expect(c.remote.hash).toBe(await sha(bytes("latest")));
			expect(b.disk.files.get(path)).toEqual(bytes("third"));
			await b.engine.keepBoth(c);
			expect([...b.disk.files.values()]).toContainEqual(bytes("third"));
		} else expect(c).toBeUndefined();
		expect(b.disk.files.get(path)).toEqual(
			bytes(scenario === "editor" ? "broken" : "latest"),
		);
	}
});
test("M0.1 H2 ambiguous move preserves both paths and resumes after verified repair", async () => {
	const l = new Ledger(),
		a = peer(l),
		b = peer(l);
	a.disk.write("a", "A");
	await a.engine.sync();
	await b.engine.sync();
	a.disk.files.delete("a");
	a.disk.write("b", "A");
	await a.engine.rename("a", "b");
	await a.engine.sync();
	const move = b.disk.move.bind(b.disk);
	Object.assign(b.disk, { localFailure: () => true });
	b.disk.move = async () => {
		b.disk.write("b", "A");
		throw Error("occupied");
	};
	await b.engine.sync();
	b.disk.move = move;
	b.restart();
	b.disk.write("independent", "B");
	await b.engine.sync();
	expect(l.log.at(-1)?.path).toBe("independent");
	expect(b.engine.recovery[0]).toContain("a → b");
	expect(b.disk.files.has("a")).toBe(true);
	b.disk.files.delete("b");
	await b.engine.sync(false);
	expect(b.engine.recovery).toEqual([]);
	expect(b.disk.files.has("a")).toBe(false);
	expect(b.disk.files.get("b")).toEqual(bytes("A"));
});

test("M0.1 L2 watcher delete/create cannot mint a new identity over an unexplained move", async () => {
	const l = new Ledger(),
		a = peer(l);
	a.disk.write("old", "body");
	await a.engine.sync();
	a.disk.files.delete("old");
	await a.engine.observedRemoval("old");
	a.disk.write("new", "body");
	a.engine.changed("new");
	await a.engine.sync(false);
	a.restart();
	await a.engine.sync();
	expect(a.engine.problems["/new"]).toContain("未核对");
	expect(l.log).toHaveLength(1);
	await a.engine.rename("old", "new");
	await a.engine.sync();
	expect(l.log).toHaveLength(2);
	expect(l.log.at(-1)).toMatchObject({ file: l.log[0]?.file, path: "new" });
});

test("M0.1 H3/M1 physical alias of a reserved old path cannot be re-uploaded during conflict review", async () => {
	const l = new Ledger(),
		a = peer(l),
		b = peer(l);
	a.disk.write("notes/old.md", "one");
	await a.engine.sync();
	await b.engine.sync();
	const old = l.log[0],
		s = await b.disk.load();
	if (!old || !s) throw Error("missing original");
	s.locations[old.file] = "Notes/old.md";
	await b.disk.save(s);
	b.disk.files.delete("notes/old.md");
	b.disk.write("Notes/old.md", "one");
	b.disk.write("Notes/new.md", "local");
	a.disk.files.delete("notes/old.md");
	a.disk.write("notes/New.md", "remote");
	await a.engine.rename("notes/old.md", "notes/New.md");
	await a.engine.sync();
	const [conflict] = await b.engine.sync();
	if (!conflict) throw Error("no conflict");
	b.restart();
	await b.engine.sync();
	expect(l.log).toHaveLength(2);
	await b.engine.keepBoth(conflict);
	await a.engine.sync();
	expect(l.log).toHaveLength(3);
	expect(b.disk.files.size).toBe(2);
	expect(b.disk.files.get("notes/New.md")).toEqual(bytes("remote"));
});
