import { type Op, type Revision, sha, validPath } from "@vaultsync/protocol";
import type { Transport } from "./http";
export type Pending = { op: Op; blob?: string };
export type Conflict = { local: Pending; remote: Revision };
export type Step = {
	file: string;
	from: string;
	to: string;
	before: string | null;
	after: string | null;
	kind: "move" | "replace";
};
export type Intent = {
	steps: Step[];
	done: number;
	targets: Revision[];
	locations: Record<string, string>;
	resolution?: boolean;
	started?: boolean;
	wait?: "download" | "editor" | "evidence" | "storage";
};
export type Resolution = {
	file: string;
	original: Conflict;
	copy: Op;
	ack?: Revision;
};
export interface State {
	version: 2;
	cursor: number;
	anchor?: string;
	identity?: string;
	binding?: string;
	device?: string;
	heads: Record<string, Revision>;
	base: Record<string, Revision>;
	queue: Record<string, Pending>;
	conflicts: Record<string, Conflict>;
	moves: Record<string, string>;
	suspect: Record<string, string>;
	held: Record<string, Intent>;
	flight?: Pending[];
	rejected?: Record<string, string>;
	resolution?: Resolution;
	intent?: Intent;
	witness: Record<number, Revision>;
	removed: Record<string, string>;
	problems: Record<string, string>;
	locations: Record<string, string>;
	isolated: Record<string, Revision>;
}
export interface Persistence {
	load(): Promise<State | null>;
	save(state: State): Promise<void>;
	stage(hash: string, data: Uint8Array): Promise<void>;
	bytes(hash: string): Promise<Uint8Array>;
}
export function initial(): State {
	return {
		version: 2,
		suspect: {},
		held: {},
		cursor: 0,
		heads: {},
		base: {},
		queue: {},
		moves: {},
		conflicts: {},
		removed: {},
		witness: {},
		problems: {},
		locations: {},
		isolated: {},
	};
}
export async function staged(store: Persistence, h: string) {
	const data = await store.bytes(h);
	if ((await sha(data)) !== h) throw Error("暂存内容校验失败，请恢复原件");
	return data;
}
function sameEvent(a: Revision, b: Revision) {
	return (
		a.rev === b.rev &&
		a.seq === b.seq &&
		a.op === b.op &&
		a.file === b.file &&
		a.path === b.path &&
		a.base === b.base &&
		a.hash === b.hash &&
		a.device === b.device &&
		a.group?.id === b.group?.id &&
		a.group?.size === b.group?.size &&
		a.group?.index === b.group?.index
	);
}
function changed(): never {
	throw Error("Server history changed");
}
function observe(s: State, e: Revision) {
	const known = s.heads[e.file],
		seen = s.witness[e.seq];
	if (seen && !sameEvent(seen, e)) changed();
	if (known?.seq === e.seq && !sameEvent(known, e)) changed();
	if (!known || known.seq < e.seq) s.heads[e.file] = e;
	if (!validPath(e.path)) s.isolated[e.rev] = e;
}
export function acknowledge(s: State, ops: Op[], events: Revision[]) {
	if (events.length !== ops.length) changed();
	for (const [i, op] of ops.entries()) {
		const e = events[i];
		if (
			!e ||
			e.op !== op.op ||
			e.file !== op.file ||
			e.path !== op.path ||
			e.hash !== op.hash ||
			e.base !== op.base ||
			e.v !== op.v ||
			(s.device && e.device !== s.device)
		)
			throw Error("Mismatched acknowledgement or device");
		if (
			ops.length > 1
				? e.group?.id !== ops[0]?.op ||
					e.group?.index !== i ||
					e.group?.size !== ops.length ||
					e.seq !== Number(events[0]?.seq) + i
				: !!e.group
		)
			changed();
		if (e.seq <= s.cursor && (s.heads[e.file]?.seq ?? 0) < e.seq) changed();
		s.device = e.device;
		observe(s, e);
		if (e.seq > s.cursor) s.witness[e.seq] = e;
	}
}
// Consume only complete groups. A page ending mid-group is fetched again
// from the last complete prefix, with room for all 64 members plus anchor.
export async function receive(
	s: State,
	net: Transport,
	save: () => Promise<void>,
) {
	for (;;) {
		const rows = await net.changes(Math.max(0, s.cursor - 1));
		const previous = s.cursor;
		if (
			previous > 0 &&
			(rows[0]?.rev !== s.anchor || rows[0]?.seq !== previous)
		)
			changed();
		let last: Revision | undefined;
		const pending: Revision[] = [];
		for (const e of rows) {
			if (last && e.seq === last.seq) {
				if (!sameEvent(last, e)) changed();
				continue;
			}
			last = e;
			if (e.seq === previous && e.rev === s.anchor) continue;
			if (e.seq !== s.cursor + pending.length + 1) throw Error("Gap in log");
			const first = pending[0];
			if (e.group) {
				if (
					e.group.index !== pending.length ||
					e.group.id !== (first?.op ?? e.op) ||
					(first &&
						(first.group?.size !== e.group.size ||
							first.device !== e.device)) ||
					pending.some((x) => x.file === e.file)
				)
					changed();
				pending.push(e);
				if (pending.length < e.group.size) continue;
			} else {
				if (first) changed();
				pending.push(e);
			}
			for (const event of pending) {
				observe(s, event);
				delete s.witness[event.seq];
				s.cursor = event.seq;
				s.anchor = event.rev;
			}
			pending.length = 0;
		}
		if (rows.length < 100 && (pending.length || Object.keys(s.witness).length))
			throw Error("Server history truncated");
		if (s.cursor !== previous) await save();
		if (rows.length < 100) return;
		if (previous === s.cursor) throw Error("Log made no progress");
	}
}
