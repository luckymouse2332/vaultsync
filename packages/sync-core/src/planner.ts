import {
	pathKey,
	validPath,
	type Revision,
	type Op,
} from "@vaultsync/protocol";
import type { Intent, State, Step } from "./state";
export const hidden = (p: string) =>
	p.split("/").some((x) => x.startsWith("."));
export const uid = () => crypto.randomUUID();
export const makeOp = (
	file: string,
	path: string,
	hash: string | null,
	base: string | null,
): Op => ({ v: 1, op: uid(), file, path, hash, base });
export const same = (
	a: Pick<Op, "path" | "hash">,
	b: Pick<Op, "path" | "hash">,
) => a.path === b.path && a.hash === b.hash;
export function overlaps(a: string, b: string) {
	const x = pathKey(a),
		y = pathKey(b);
	return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}
// A different protocol spelling may itself be a requested rename.
export function localPath(s: State, file: string, path: string) {
	return s.base[file]?.path === path && !s.moves[file]
		? (s.locations[file] ?? path)
		: path;
}
export function owners(s: State) {
	const live = new Map<string, string>();
	for (const [f, b] of Object.entries(s.base))
		if (b.hash) live.set(f, s.locations[f] ?? b.path);
	for (const { op } of Object.values(s.queue)) {
		if (!op.hash) live.delete(op.file);
		else if (!live.has(op.file)) live.set(op.file, op.path);
	}
	for (const [id, path] of Object.entries(s.moves))
		if (live.has(id)) live.set(id, path);
	for (const id of Object.keys(s.removed)) live.delete(id);
	return live;
}
// Return one ready operation or a closed cycle. An external occupant
// is a dependency, never a second local version of the target ID.
export function nextGroup<T extends Op>(
	items: T[],
	live: Map<string, string>,
): T[] {
	const waiting = new Map<string, Set<string>>();
	for (const item of items) {
		const deps = new Set<string>();
		if (item.hash)
			for (const [other, p] of live)
				if (other !== item.file && overlaps(p, item.path)) deps.add(other);
		if (!deps.size) return [item];
		waiting.set(item.file, deps);
	}
	// Iterative Tarjan: edges point to owners that must vacate first.
	// Only sinks of the condensation DAG may run. External owners block a sink.
	const order = new Map<string, number>(),
		low = new Map<string, number>();
	const active = new Set<string>(),
		stack: string[] = [];
	function visit(id: string) {
		order.set(id, order.size);
		low.set(id, order.size - 1);
		active.add(id);
		stack.push(id);
		return { id, edges: waiting.get(id)?.values() };
	}
	for (const root of waiting.keys()) {
		if (order.has(root)) continue;
		const frames = [visit(root)];
		while (frames.length) {
			const frame = frames.at(-1);
			if (!frame) break;
			const { id } = frame;
			const next = frame.edges?.next();
			if (next && !next.done) {
				const d = next.value;
				if (!waiting.has(d)) continue;
				if (!order.has(d)) frames.push(visit(d));
				else if (active.has(d))
					low.set(id, Math.min(Number(low.get(id)), Number(order.get(d))));
				continue;
			}
			frames.pop();
			const parent = frames.at(-1)?.id;
			if (parent)
				low.set(parent, Math.min(Number(low.get(parent)), Number(low.get(id))));
			if (low.get(id) !== order.get(id)) continue;
			const group = new Set<string>();
			while (stack.length) {
				const f = stack.pop();
				if (!f) throw Error("Invalid dependency");
				active.delete(f);
				group.add(f);
				if (f === id) break;
			}
			if (
				[...group].every((f) =>
					[...(waiting.get(f) ?? [])].every((d) => group.has(d)),
				)
			)
				return items.filter((e) => group.has(e.file));
		}
	}
	return [];
}
export function movePlan(s: State, targets: Revision[]): Intent {
	const steps: Step[] = [],
		locations: Record<string, string> = {};
	const moves = targets.filter(
		(e) => s.base[e.file]?.hash && e.hash && s.base[e.file]?.path !== e.path,
	);
	for (const e of targets) {
		const old = s.base[e.file];
		locations[e.file] = old?.hash ? (s.locations[e.file] ?? old.path) : e.path;
	}
	function move(e: Revision, to: string) {
		const from = locations[e.file],
			h = s.base[e.file]?.hash;
		if (!from || !h) throw Error("Missing move origin");
		steps.push({ file: e.file, from, to, before: h, after: h, kind: "move" });
		locations[e.file] = to;
	}
	// A temporary name is reserved by the durable intent before the first move.
	for (const e of moves) {
		const p = locations[e.file];
		if (p && p !== e.path && (targets.length > 1 || overlaps(p, e.path)))
			move(e, `vaultsync-move-${uid()}.tmp`);
	}
	for (const e of moves) if (locations[e.file] !== e.path) move(e, e.path);
	for (const e of targets) {
		const b = s.base[e.file];
		const before = b?.hash ?? null;
		const path = locations[e.file] ?? e.path;
		if (before !== e.hash)
			steps.push({
				file: e.file,
				kind: "replace",
				from: path,
				to: path,
				before,
				after: e.hash,
			});
	}
	return { steps, done: 0, targets, locations };
}
export function conflictName(path: string) {
	const slash = path.lastIndexOf("/"),
		dot = path.lastIndexOf(".");
	const pos = dot > slash ? dot : path.length;
	const dir = path.slice(0, slash + 1),
		base = path.slice(slash + 1, pos),
		ext = path.slice(pos);
	const suffix = ` (conflict ${uid().slice(0, 8)})`;
	for (const parent of [dir, ""])
		for (const extension of [ext, ""]) {
			const chars = Array.from(base);
			while (chars.length) {
				const name = parent + chars.join("") + suffix + extension;
				if (validPath(name)) return name;
				chars.pop();
			}
		}
	throw Error("Cannot allocate conflict path");
}
