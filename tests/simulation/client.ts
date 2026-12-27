import {
	Engine,
	Http,
	type Files,
	type Persistence,
	type State,
} from "../../packages/sync-core/src";
import { sha, type Op } from "../../packages/protocol/src";
export const bytes = (s: string) => new TextEncoder().encode(s);
export class Disk implements Files, Persistence {
	files = new Map<string, Uint8Array>();
	index: string | null = null;
	crash = false;
	blobs = new Map<string, Uint8Array>();
	async stage(h: string, data: Uint8Array) {
		this.blobs.set(h, data.slice());
	}
	async bytes(h: string) {
		const b = this.blobs.get(h);
		if (!b) throw Error("missing stage");
		return b;
	}
	async move(from: string, to: string, h: string) {
		const data = this.files.get(from);
		if (!data || (await sha(data)) !== h || this.files.has(to))
			throw Error("stale move");
		this.files.delete(from);
		this.files.set(to, data);
	}
	async load(): Promise<State | null> {
		return this.index ? JSON.parse(this.index) : null;
	}
	async save(s: State) {
		this.index = JSON.stringify(s);
	}
	async list() {
		return [...this.files.keys()];
	}
	async read(p: string) {
		return this.files.get(p) ?? null;
	}
	write(p: string, x: string) {
		this.files.set(p, bytes(x));
	}
	async replace(p: string, h: string | null, x: Uint8Array | null) {
		const b = this.files.get(p);
		if ((b ? await sha(b) : null) !== h) throw Error("stale write");
		if (x) this.files.set(p, x);
		else this.files.delete(p);
		if (this.crash) {
			this.crash = false;
			throw Error("crash after write");
		}
	}
	async snapshot() {
		const r: Record<string, string> = {};
		for (const [k, v] of this.files) r[k] = await sha(v);
		return r;
	}
}
export class Link extends Http {
	offline = false;
	loseAck = false;
	duplicate = false;
	override async changes(n: number) {
		if (this.offline) throw Error("offline");
		const changes = await super.changes(n);
		return this.duplicate && changes[0] ? [changes[0], ...changes] : changes;
	}
	override async submit(op: Op) {
		if (this.offline) throw Error("offline");
		const e = await super.submit(op);
		if (this.loseAck) {
			this.loseAck = false;
			throw Error("ack lost");
		}
		return e;
	}
}
export async function client(url: string, vault: string, join: string) {
	const { token } = await new Http(url, vault, join).register();
	const disk = new Disk(),
		net = new Link(url, vault, token);
	return {
		disk,
		net,
		token,
		engine: new Engine(disk, disk, net),
		restart() {
			this.engine = new Engine(disk, disk, net);
		},
		sync() {
			return this.engine.sync();
		},
	};
}
export function seeded(seed: number) {
	return () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 2 ** 32;
	};
}
