import type { DataAdapter } from "obsidian";
import { sha } from "@vaultsync/protocol";
import {
	initial,
	type Pending,
	type Persistence,
	type State,
} from "@vaultsync/sync-core";

type Delta = [string, string | null, unknown?][];
const maps = new Set([
	"base",
	"heads",
	"witness",
	"locations",
	"queue",
	"moves",
	"removed",
	"problems",
	"conflicts",
	"isolated",
]);
const fields = (x: object) => x as Record<string, unknown>;
function diff(old: State, next: State) {
	const changes: Delta = [];
	function record(k: string, id: string | null, a: unknown, b: unknown) {
		if (JSON.stringify(a) === JSON.stringify(b)) return;
		changes.push(b === undefined ? [k, id] : [k, id, b]);
	}
	for (const k of new Set([...Object.keys(old), ...Object.keys(next)])) {
		const a = fields(old)[k],
			b = fields(next)[k];
		if (maps.has(k)) {
			const x = fields(a as object),
				y = fields(b as object);
			for (const id of new Set([...Object.keys(x), ...Object.keys(y)]))
				record(k, id, x[id], y[id]);
		} else record(k, null, a, b);
	}
	return changes;
}
function replay(state: State, delta: Delta) {
	for (const row of delta) {
		const [k, id, value] = row;
		const obj =
			id === null ? fields(state) : fields(fields(state)[k] as object);
		const name = id ?? k;
		if (name === "__proto__") throw Error("Invalid index key");
		if (row.length === 2) delete obj[name];
		else obj[name] = value;
	}
}
const checksum = (s: string) => sha(new TextEncoder().encode(s));
const corrupt = () =>
	Error("同步索引损坏，请暂停并保留目录，在隔离副本从日志恢复，禁止传播删除");
type Pointer = { n: number; start: number; digest: string };
const marker = "journal-2-sealed";
function parse(raw: string) {
	try {
		return JSON.parse(raw);
	} catch (err) {
		if (err instanceof SyntaxError) return undefined;
		throw err;
	}
}
async function pointer(raw: string | null): Promise<Pointer | undefined> {
	if (!raw) return;
	const envelope = parse(raw);
	if (
		typeof envelope?.body !== "string" ||
		(await checksum(envelope.body)) !== envelope.digest
	)
		return;
	const p = parse(envelope.body);
	if (
		!Number.isSafeInteger(p?.n) ||
		!Number.isSafeInteger(p.start) ||
		p.start < 1 ||
		p.n < p.start ||
		!/^[0-9a-f]{64}$/.test(p.digest)
	)
		throw corrupt();
	return p;
}
async function encode(p: Pointer) {
	const body = JSON.stringify(p);
	return JSON.stringify({ body, digest: await checksum(body) });
}
// Acknowledged revisions frequently occur in three maps. Store each
// revision once per checkpoint, including when the cursor lags far behind.
function pack(s: State) {
	const revisions: Record<string, State["heads"][string]> = {};
	function refs(map: State["heads"]) {
		return Object.fromEntries(
			Object.entries(map).map(([key, e]) => {
				revisions[e.rev] = e;
				return [key, e.rev];
			}),
		);
	}
	return {
		...s,
		heads: refs(s.heads),
		base: refs(s.base),
		witness: refs(s.witness),
		revisions,
	};
}
function unpack(p: ReturnType<typeof pack>): State {
	const { revisions, ...rest } = p;
	function expand(map: Record<string, string>) {
		return Object.fromEntries(
			Object.entries(map).map(([key, rev]) => {
				const e = revisions[rev];
				if (!e || e.rev !== rev) throw corrupt();
				return [key, e];
			}),
		);
	}
	return {
		...rest,
		heads: expand(p.heads),
		base: expand(p.base),
		witness: expand(p.witness),
	};
}

export class Index implements Persistence {
	private current?: State;
	private tip?: Pointer;
	private loaded = false;
	constructor(
		private adapter: DataAdapter,
		private prefix: string,
		private device?: string,
		private existing = false,
	) {}
	private async write(p: string, raw: string) {
		await this.adapter.write(this.prefix + p, raw);
		if ((await this.adapter.read(this.prefix + p)) !== raw)
			throw Error("索引写入校验失败");
	}
	private async read(p: string) {
		const full = this.prefix + p;
		return (await this.adapter.exists(full)) ? this.adapter.read(full) : null;
	}
	async stage(h: string, data: Uint8Array) {
		if ((await sha(data)) !== h) throw Error("Invalid staging hash");
		const path = `${this.prefix}blob-${h}`;
		if (await this.adapter.exists(path)) {
			const old = await this.bytes(h);
			const actual = await sha(old);
			if (actual === h) return;
			const evidence = this.prefix + "damaged-" + h + "-" + actual;
			await this.adapter.writeBinary(evidence, new Uint8Array(old).buffer);
			if (
				(await sha(new Uint8Array(await this.adapter.readBinary(evidence)))) !==
				actual
			)
				throw corrupt();
		}
		await this.adapter.writeBinary(path, new Uint8Array(data).buffer);
		if ((await sha(await this.bytes(h))) !== h)
			throw Error("暂存写入失败，请保留原件");
	}
	async bytes(h: string) {
		if (!/^[a-f0-9]{64}$/.test(h)) throw Error("Invalid blob");
		return new Uint8Array(
			await this.adapter.readBinary(`${this.prefix}blob-${h}`),
		);
	}
	// Old clients stored Base64 in multiple locations. Keep both original
	// slots untouched until a new checkpoint and its pointer are verified.
	private async migrate() {
		let found = false;
		let best = 0,
			legacy: State | undefined;
		for (const slot of ["0", "1"]) {
			const raw = await this.read(slot);
			if (raw === null) continue;
			found = true;
			const { generation, body, digest } = parse(raw) ?? {};
			if (
				!Number.isSafeInteger(generation) ||
				generation < 1 ||
				typeof body !== "string" ||
				(await checksum(`${generation}:${body}`)) !== digest
			)
				continue;
			if (generation === best) throw corrupt();
			if (generation > best) {
				legacy = JSON.parse(body);
				best = generation;
			}
		}
		if (!legacy) {
			if (found) throw corrupt();
			return null;
		}
		if (Number(legacy.version) !== 1 || legacy.intent) throw corrupt();
		const s: State = {
			...initial(),
			...legacy,
			version: 2,
			device: this.device,
		};
		const flight = legacy.flight as unknown as Pending | undefined;
		if (flight || s.resolution)
			throw Error("旧版操作设备待核对，须使用原设备恢复");
		for (const e of Object.values(s.heads))
			if (e.seq > s.cursor) s.witness[e.seq] = e;
		for (const p of [
			...Object.values(s.queue),
			...Object.values(s.conflicts).map((c) => c.local),
		]) {
			const old = p as Pending & { bytes?: string };
			if (old.bytes !== undefined && p.op.hash) {
				await this.stage(
					p.op.hash,
					Uint8Array.from(atob(old.bytes), (x) => x.charCodeAt(0)),
				);
				p.blob = p.op.hash;
				delete old.bytes;
			}
			if (!p.op.hash) delete s.queue[p.op.file];
		}
		this.loaded = true;
		await this.save(s);
		return s;
	}
	private async restore() {
		// The seal is a duplicate of the last published pointer. A returned save
		// always has two witnesses. Never downgrade past either valid witness.
		const slots = await Promise.all(
			["tip0", "tip1", "seal"].map((name) => this.read(name)),
		);
		const [a, b, seal] = await Promise.all(slots.map(pointer));
		if ((a && a.n % 2 !== 0) || (b && b.n % 2 !== 1)) throw corrupt();
		const tips = [a, b, seal]
			.filter((x): x is Pointer => !!x)
			.sort((x, y) => y.n - x.n);
		const tip = tips[0];
		if (!tip) {
			const init = await this.read("initialized");
			const partial = init !== null && marker.startsWith(init);
			if (
				slots[0] !== null ||
				slots[2] !== null ||
				(await this.read("log2")) !== null ||
				(!partial &&
					(init !== null ||
						slots[1] !== null ||
						(await this.read("log1")) !== null))
			)
				throw corrupt();
			const migrated = await this.migrate();
			if (!migrated && this.existing) throw corrupt();
			return migrated;
		}
		for (const p of tips)
			if (
				tip.n - p.n > 1 ||
				(p.n === tip.n && (p.digest !== tip.digest || p.start !== tip.start))
			)
				throw corrupt();
		if ((await this.read(`log${tip.n + 2}`)) !== null) throw corrupt();
		// For an unsealed M0.1 index, a damaged latest tip plus a complete
		// successor could represent an authorized action. Preserve it for review.
		if (
			!seal &&
			slots[2] === null &&
			slots[(tip.n + 1) % 2] !== null &&
			!(tip.n % 2 ? a : b) &&
			(await this.read(`log${tip.n + 1}`)) !== null
		)
			throw corrupt();
		let state = initial(),
			prior = "";
		for (let n = tip.start; n <= tip.n; n++) {
			const raw = await this.read(`log${n}`);
			if (!raw) throw corrupt();
			const { body, digest } = JSON.parse(raw);
			if ((await checksum(body)) !== digest) throw corrupt();
			const item = JSON.parse(body);
			if (item.n !== n || item.previous !== prior) throw corrupt();
			if (n === tip.start) state = unpack(item.state);
			else replay(state, item.delta);
			prior = digest;
		}
		if (prior !== tip.digest || state.version !== 2) throw corrupt();
		const raw = await encode(tip);
		if ((tip.n % 2 ? b : a)?.n !== tip.n)
			await this.write(`tip${tip.n % 2}`, raw);
		if (seal?.n !== tip.n) await this.write("seal", raw);
		this.tip = tip;
		return state;
	}
	async load() {
		if (!this.loaded) {
			try {
				this.current = (await this.restore()) ?? undefined;
				this.loaded = true;
			} catch (err) {
				if (err instanceof SyntaxError) throw corrupt();
				throw err;
			}
		}
		return this.current ? structuredClone(this.current) : null;
	}
	async save(s: State) {
		if (!this.loaded && (await this.load())) throw corrupt();
		const n = (this.tip?.n ?? 0) + 1;
		const start = this.tip?.start ?? 1;
		const checkpoint =
			!this.current || n - start >= Math.max(128, Object.keys(s.heads).length);
		const delta = checkpoint ? undefined : diff(this.current ?? initial(), s);
		if (delta?.length === 0) return;
		const body = JSON.stringify({
			n,
			previous: checkpoint ? "" : this.tip?.digest,
			state: checkpoint ? pack(s) : undefined,
			delta,
		});
		const digest = await checksum(body);
		const tip = { n, start: checkpoint ? n : start, digest };
		const published = await encode(tip);
		try {
			if (n === 1) await this.write("initialized", marker);
			await this.write(`log${n}`, JSON.stringify({ body, digest }));
			await this.write(`tip${n % 2}`, published);
			await this.write("seal", published);
		} catch (err) {
			this.loaded = false;
			this.current = undefined;
			this.tip = undefined;
			throw err;
		}
		this.tip = tip;
		if (!this.current || !delta) this.current = structuredClone(s);
		else replay(this.current, JSON.parse(JSON.stringify(delta)));
		this.loaded = true;
		if (checkpoint && n > 1) await this.collect(s, start);
	}
	private async collect(s: State, start: number) {
		// Only indices with this connection prefix belong to this journal.
		const slash = this.prefix.lastIndexOf("/");
		if (slash < 0) return;
		const keep = new Set(
			[
				...Object.values(s.queue),
				...(s.flight ?? []),
				...Object.values(s.conflicts).map((c) => c.local),
				s.resolution?.original.local,
			].map((p) => p?.blob),
		);
		for (const intent of [s.intent, ...Object.values(s.held)])
			for (const step of intent?.steps ?? []) {
				if (step.before) keep.add(step.before);
				if (step.after) keep.add(step.after);
			}
		const pending = parse((await this.read("retired")) ?? "[]");
		if (Array.isArray(pending))
			for (const file of pending) {
				if (
					typeof file !== "string" ||
					!/^(blob-[a-f0-9]{64}|log[0-9]+)$/.test(file) ||
					keep.has(file.slice(5))
				)
					continue;
				if (file.startsWith("log") && Number(file.slice(3)) >= start) continue;
				if (await this.adapter.exists(this.prefix + file))
					await this.adapter.remove(this.prefix + file);
			}
		const list = await this.adapter.list(this.prefix.slice(0, slash));
		const retired = list.files
			.filter((p) => p.startsWith(this.prefix))
			.map((p) => p.slice(this.prefix.length))
			.filter((p) =>
				p.startsWith("blob-")
					? !keep.has(p.slice(5))
					: p.startsWith("log") && Number(p.slice(3)) < (this.tip?.start ?? 0),
			);
		await this.write("retired", JSON.stringify(retired));
	}
}
