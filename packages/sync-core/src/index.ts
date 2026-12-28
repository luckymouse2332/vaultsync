import {
	MAX,
	sha,
	validPath,
	pathKey,
	type Revision,
} from "@vaultsync/protocol";
import { RemoteError, type Transport } from "./http";
import {
	acknowledge,
	initial,
	receive,
	staged,
	type State,
	type Conflict,
	type Pending,
	type Persistence,
	type Intent,
	type Resolution,
} from "./state";
import {
	movePlan,
	localPath,
	makeOp,
	owners,
	overlaps,
	same,
	nextGroup,
	conflictName,
	uid,
	hidden,
} from "./planner";
export * from "./http";
export * from "./state";
export interface Files {
	list(): Promise<string[]>;
	read(path: string): Promise<Uint8Array | null>;
	replace(
		path: string,
		expected: string | null,
		body: Uint8Array | null,
	): Promise<void>;
	move(from: string, to: string, expected: string): Promise<void>;
	editable?(path: string, original?: Uint8Array): boolean;
	// An adapter may classify a rejected file operation as locally recoverable.
	// Unknown failures stop the cycle with the durable intent still active.
	localFailure?(error: unknown): boolean;
	actual?(path: string): Promise<string> | string | undefined;
}
const signature = (c: Conflict) =>
	JSON.stringify([
		c.local.op.file,
		c.local.op.path,
		c.local.op.hash,
		c.remote.rev,
	]);
class FileIssue extends Error {}
export class Engine {
	private s!: State;
	private serial: Promise<unknown> = Promise.resolve();
	private stopped = false;
	private epoch = 0;
	private dirty = new Set<string>();
	private full = true;
	needsScan = false;
	private expected = new Set<string>();
	private blocked = new Set<string>();
	problems: Record<string, string> = {};
	recovery: string[] = [];
	private missing = new Map<string, string>();
	constructor(
		private fs: Files,
		private store: Persistence,
		private net: Transport,
	) {}
	private check() {
		if (this.stopped) throw Error("Stopped");
	}
	private async save() {
		this.check();
		await this.store.save(this.s);
	}
	private run<T>(fn: () => Promise<T>) {
		const task = this.serial.then(async () => {
			this.check();
			this.s = (await this.store.load()) ?? initial();
			if (this.s.version !== 2) throw Error("Unknown index version");
			const vault = this.net.root?.split("/").pop();
			if (this.s.identity && vault && this.s.identity !== vault)
				throw Error("Server identity changed");
			if (vault) this.s.identity = vault;
			const binding = await this.net.binding;
			if (this.s.binding && binding !== this.s.binding)
				throw Error("Device identity changed");
			if (binding) this.s.binding = binding;
			if (this.net.device && this.s.device && this.s.device !== this.net.device)
				throw Error("Device identity changed");
			if (this.net.device) this.s.device = this.net.device;
			try {
				const result = await fn();
				this.completed = this.s;
				return result;
			} finally {
				this.problems = { ...this.s.problems };
				this.recovery = Object.values(this.s.held).map((plan) => {
					const hints = {
						download: "恢复连接或修复远端对象",
						editor: "保存并关闭相关标签页",
						storage: "检查可用空间、权限、编码和恢复副本",
						evidence:
							"先备份现场，核对下列原件、中转路径和目标。保留额外编辑后恢复缺失原件或移开占用者",
					};
					return [
						hints[plan.wait ?? "evidence"],
						...plan.steps.map(
							(step, i) =>
								`${i < plan.done ? "已核验" : i === plan.done ? "待复核" : "待执行"} · ${step.from} → ${step.to} · ${step.before ?? "空"} → ${step.after ?? "空"}`,
						),
					].join("\n");
				});
			}
		});
		this.serial = task.catch(() => {
			this.full = true;
		});
		return task;
	}
	stop() {
		this.stopped = true;
		this.net.cancel?.();
		return this.serial;
	}
	private problem(path: string, reason: unknown, file?: string) {
		this.s.problems[`/${path}`] = String(reason);
		if (file) this.blocked.add(file);
	}
	private async hash(path: string) {
		const data = await this.fs.read(path);
		return data ? sha(data) : null;
	}
	private async verifyWrite(path: string, expected: string | null) {
		// Claim only events preceding this read. A new notification during
		// read/hash adds the path back and must survive a successful check.
		const claimed = this.expected.has(path) && this.dirty.delete(path);
		try {
			if ((await this.hash(path)) !== expected)
				throw new FileIssue("写后验证失败");
		} catch (err) {
			if (claimed) this.dirty.add(path);
			throw err;
		}
	}
	changed(path: string) {
		if (hidden(path)) return false;
		this.dirty.add(path);
		if (this.expected.has(path)) return false;
		this.epoch++;
		return true;
	}
	rename(from: string, to: string) {
		if (this.expected.has(from) && this.expected.has(to)) {
			this.dirty.add(to);
			return Promise.resolve();
		}
		this.epoch++;
		this.full = true;
		return this.run(async () => {
			if (hidden(from) || hidden(to) || !validPath(to)) return;
			for (const [f, p] of owners(this.s))
				if (p === from || p.startsWith(`${from}/`)) {
					delete this.s.suspect[f];
					this.s.moves[f] = to + p.slice(from.length);
				}
			await this.save();
		});
	}
	// Vault delete events can also originate in a watcher or an external move.
	// Retain the original ownership until the user confirms what happened.
	observedRemoval(path: string) {
		if (!this.changed(path)) return Promise.resolve();
		return this.run(async () => {
			for (const [f, p] of owners(this.s))
				if (p === path || p.startsWith(`${path}/`)) this.s.suspect[f] = p;
			await this.save();
		});
	}
	// Called for a verified user deletion, never for a failed read or scan omission.
	deleted(path: string) {
		if (hidden(path) || this.expected.has(path)) return Promise.resolve();
		this.epoch++;
		this.full = true;
		return this.run(async () => {
			for (const [f, p] of owners(this.s))
				if (p === path || p.startsWith(`${path}/`)) {
					const b = this.s.base[f];
					if (b?.hash) this.s.removed[f] = b.rev;
					else if (!this.s.flight?.some((x) => x.op.file === f))
						delete this.s.queue[f];
					delete this.s.moves[f];
				}
			await this.save();
		});
	}
	confirmMissing(path: string, remove: boolean) {
		const id = this.missing.get(path);
		return this.run(async () => {
			const s = this.s;
			if (
				!id ||
				owners(s).get(id) !== path ||
				s.resolution?.file === id ||
				s.flight ||
				s.intent ||
				Object.values(s.held).some((x) => x.targets.some((e) => e.file === id))
			)
				throw Error("文件状态已变化，请重新核对");
			const present = await this.fs.read(path);
			if (present && s.suspect[id] !== path)
				throw Error("文件已重新出现，请核对");
			delete s.suspect[id];
			const b = s.base[id],
				pending = s.queue[id];
			if (remove) {
				delete s.conflicts[id];
				if (b?.hash) s.removed[id] = b.rev;
				else delete s.queue[id];
				delete s.moves[id];
			} else if (!present) {
				const data = pending?.blob
					? await staged(this.store, pending.blob)
					: b?.hash
						? await this.net.get(b.hash)
						: null;
				if (!data) throw Error("找不到可恢复内容");
				this.check();
				await this.fs.replace(path, null, data);
				if ((await this.hash(path)) !== (await sha(data)))
					throw Error("恢复校验失败");
			}
			this.full = true;
			await this.save();
		});
	}
	private async scan(all: boolean) {
		const s = this.s,
			live = owners(s);
		const held = Object.values(s.held);
		const reserved = new Set(
			held.flatMap((x) =>
				x.steps.flatMap((t) => [pathKey(t.from), pathKey(t.to)]),
			),
		);
		for (const { local, remote } of Object.values(s.conflicts)) {
			const old = s.base[remote.file];
			if (
				old?.hash &&
				local.op.hash &&
				!s.moves[remote.file] &&
				old.path !== local.op.path
			) {
				const origin = localPath(s, remote.file, old.path);
				if (pathKey(origin) !== pathKey(local.op.path))
					reserved.add(pathKey(origin));
				live.set(remote.file, local.op.path);
			}
		}
		for (const plan of held)
			for (const e of plan.targets) this.blocked.add(e.file);
		const paths = new Set((await this.fs.list()).filter((p) => !hidden(p)));
		const byPath = new Map<string, string>();
		const aliases = new Map<string, string>();
		for (const path of paths) {
			const key = pathKey(path),
				other = aliases.get(key);
			if (other && other !== path) {
				this.problem(path, "路径别名冲突");
				this.problem(other, "路径别名冲突");
			}
			aliases.set(key, path);
		}
		for (const [file, path] of live) {
			const other = byPath.get(path);
			if (other) {
				this.problem(path, "路径有多个所有者", other);
				this.blocked.add(file);
			}
			byPath.set(path, file);
		}
		for (const [f, rev] of Object.entries(s.removed)) {
			const b = s.base[f];
			if (!b?.hash || b.rev !== rev) {
				this.problem(b?.path ?? f, "删除依据已变化", f);
				continue;
			}
			const prior = s.queue[f];
			if (prior?.op.hash !== null)
				s.queue[f] = { op: makeOp(f, b.path, null, b.rev) };
		}
		let unknown = false;
		this.missing.clear();
		for (const [id, path] of Object.entries(s.suspect)) {
			if (!paths.has(path) || live.get(id) !== path) continue;
			this.missing.set(path, id);
			this.problem(path, "路径重新出现，请确认是否为新文件", id);
		}
		for (const [p, f] of byPath)
			if (!paths.has(p)) {
				if (this.blocked.has(f)) continue;
				this.missing.set(p, f);
				unknown = true;
				this.problem(p, "文件缺失，等待确认删除或恢复", f);
			}
		const dirty = this.dirty;
		this.dirty = new Set();
		for (const path of paths) {
			const file = byPath.get(path) ?? uid();
			if (
				reserved.has(pathKey(path)) ||
				this.blocked.has(file) ||
				s.problems[`/${path}`]
			) {
				if (all || dirty.has(path)) this.dirty.add(path);
				this.blocked.add(file);
				continue;
			}
			if (!validPath(path)) {
				this.problem(path, "不支持的路径", file);
				continue;
			}
			if (!byPath.has(path) && unknown) {
				this.problem(path, "有未核对的移动，暂缓新增");
				continue;
			}
			const b = s.base[file],
				prior = s.queue[file];
			if (
				!all &&
				!dirty.has(path) &&
				b &&
				!s.moves[file] &&
				!prior &&
				!s.conflicts[file]
			)
				continue;
			try {
				const data = await this.fs.read(path);
				if (!data) throw Error("文件未就绪");
				if (data.length > MAX) throw Error("文件超过 16 MiB");
				const hash = await sha(data);
				const canonical =
					b && s.locations[file] === path && !s.moves[file] ? b.path : path;
				const op = makeOp(file, canonical, hash, b?.rev ?? null);
				if (!s.conflicts[file] && b && same(op, b)) {
					delete s.queue[file];
					delete s.moves[file];
					continue;
				}
				if (prior && same(prior.op, op) && prior.op.base === op.base) {
					if (prior.blob) {
						try {
							await staged(this.store, prior.blob);
						} catch (err) {
							if (prior.blob !== hash) throw err;
							await this.store.stage(hash, data);
						}
					}
					continue;
				}
				await this.store.stage(hash, data);
				s.queue[file] = { op, blob: hash };
			} catch (err) {
				this.dirty.add(path);
				this.problem(path, err, file);
			}
		}
	}
	private pull() {
		return receive(this.s, this.net, () => this.save());
	}
	retryMoves() {
		return this.run(async () => {
			delete this.s.rejected;
			await this.save();
		});
	}
	private groupKey(batch: Pending[]) {
		return JSON.stringify(
			batch.map(({ op }) => [op.op, this.s.heads[op.file]?.rev]),
		);
	}
	private async send(batch: Pending[], generation?: number) {
		const s = this.s,
			ops = batch.map((p) => p.op);
		for (const p of batch)
			if (p.blob) await this.net.put(p.blob, await staged(this.store, p.blob));
		this.check();
		if (generation !== undefined && this.epoch !== generation) return false;
		s.flight = batch;
		await this.save();
		if (generation !== undefined && this.epoch !== generation) {
			delete s.flight;
			await this.save();
			return false;
		}
		let rows: Revision[];
		try {
			const first = ops[0];
			if (!first) throw Error("empty flight");
			rows =
				ops.length === 1
					? [await this.net.submit(first)]
					: await this.net.moves(ops);
		} catch (err) {
			if (!(err instanceof RemoteError)) throw err;
			if (
				err.code !== "Conflict" &&
				!(ops.length > 1 && [400, 404, 413, 426].includes(err.status))
			)
				throw err;
			if (ops.length > 1 && ops[0]) {
				s.rejected ??= {};
				s.rejected[ops[0].file] = this.groupKey(batch);
			}
			delete s.flight;
			await this.save();
			return false;
		}
		acknowledge(s, ops, rows);
		for (const e of rows) {
			const f = e.file;
			if ((s.base[f]?.seq ?? 0) < e.seq) s.base[f] = e;
			if (s.queue[f]?.op.op === e.op) delete s.queue[f];
			if (s.moves[f] === e.path) delete s.moves[f];
			if (!e.hash) {
				delete s.removed[f];
				delete s.suspect[f];
			}
			const local = s.locations[f];
			if (!e.hash || !local || pathKey(local) !== pathKey(e.path))
				delete s.locations[f];
		}
		delete s.flight;
		await this.save();
		return true;
	}
	private async reconcile() {
		const s = this.s;
		const active = Object.values(s.heads).filter((e) => e.hash);
		for (const [file, p] of Object.entries(s.queue)) {
			if (s.base[file] || this.blocked.has(file) || !p.op.hash) continue;
			const remote = active.find((e) => pathKey(e.path) === pathKey(p.op.path));
			if (
				!remote ||
				remote.file === file ||
				s.queue[remote.file] ||
				s.base[remote.file]?.rev === remote.rev
			)
				continue;
			if (s.base[remote.file] && this.blocked.has(remote.file)) continue;
			delete s.queue[file];
			delete s.moves[file];
			// A distinct untracked occupant stays local until the conflict is confirmed.
			s.queue[remote.file] = {
				...p,
				op: makeOp(
					remote.file,
					p.op.path,
					p.op.hash,
					s.base[remote.file]?.rev ?? null,
				),
			};
		}
		const pending = new Map<string, Revision>();
		for (const e of Object.values(s.heads)) {
			const f = e.file,
				b = s.base[f],
				p = s.queue[f];
			if (this.blocked.has(f) || b?.rev === e.rev) continue;
			if (!b && !e.hash && !p) {
				s.base[f] = e;
				continue;
			}
			if (!validPath(e.path)) {
				this.problem(e.path, "旧日志路径隔离", f);
				continue;
			}
			if (p) {
				if (
					!s.conflicts[f] &&
					same(p.op, e) &&
					(!b || b.path === e.path || s.moves[f] === e.path)
				) {
					s.base[f] = e;
					delete s.queue[f];
					delete s.removed[f];
					delete s.moves[f];
				} else s.conflicts[f] = { local: p, remote: e };
				continue;
			}
			pending.set(f, e);
		}
		await this.save();
		while (pending.size) {
			const live = owners(s);
			for (const c of Object.values(s.conflicts))
				if (c.local.op.hash) live.set(c.remote.file, c.local.op.path);
			const group = nextGroup([...pending.values()], live);
			if (!group.length) {
				for (const e of pending.values())
					this.problem(e.path, "等待路径占用者", e.file);
				break;
			}
			for (const e of group) pending.delete(e.file);
			const intent = movePlan(s, group);
			await this.execute(intent);
		}
	}
	private async publish(generation: number) {
		const s = this.s;
		for (const id of Object.keys(s.rejected ?? {}))
			if (!s.queue[id]) delete s.rejected?.[id];
		const pending = new Map(
			Object.entries(s.queue).filter(
				([f]) => !s.conflicts[f] && !this.blocked.has(f),
			),
		);
		while (pending.size) {
			const active = new Map(
				Object.values(s.heads)
					.filter((e) => e.hash)
					.map((e) => [e.file, e.path]),
			);
			const group = nextGroup(
				[...pending.values()].map((p) => p.op),
				active,
			);
			if (!group.length) {
				for (const { op } of pending.values())
					this.problem(op.path, "远端路径被占用", op.file);
				break;
			}
			const batch = group
				.map((e) => {
					pending.delete(e.file);
					return s.queue[e.file];
				})
				.filter((p): p is Pending => !!p);
			const key = group[0]?.file;
			if (
				group.length > 64 ||
				new TextEncoder().encode(JSON.stringify(group)).length > 128 * 1024
			) {
				for (const e of group)
					this.problem(
						e.path,
						"移动组超过 64 项或 128 KiB，请将环中一个文件改到空闲路径再同步",
						e.file,
					);
				continue;
			}
			if (
				group.length > 1 &&
				(group.some((e) => !e.hash || !e.base || !active.has(e.file)) ||
					(key && s.rejected?.[key] === this.groupKey(batch)))
			) {
				for (const e of group)
					this.problem(
						e.path,
						"移动组被拒绝，请检查占用或升级服务后重试移动组",
						e.file,
					);
				continue;
			}
			if (!(await this.send(batch, generation))) {
				if (generation !== this.epoch) return;
				await this.pull();
				await this.reconcile();
				for (const e of group)
					if (s.queue[e.file] && !s.conflicts[e.file])
						this.problem(
							e.path,
							group.length > 1
								? "移动组被拒绝，请检查占用或升级服务后重试移动组"
								: "远端路径被占用",
							e.file,
						);
				for (const [id, p] of pending)
					if (s.queue[id] !== p || s.conflicts[id]) pending.delete(id);
			}
			if (generation !== this.epoch) return;
		}
	}

	// All previous steps are durable. The active step may also have run, even at done=0.
	// Re-evaluate its physical evidence before fetching or replacing a stale target.
	private async revalidate(plan: Intent) {
		const s = this.s;
		const step = plan.steps[plan.done] ?? plan.steps.at(-1);
		if (!step || plan.resolution) return false;
		const target = plan.targets.find((e) => e.file === step.file);
		const head = s.heads[step.file];
		if (!target || !head || head.seq < target.seq)
			throw Error("Missing recovery head");
		if (step.kind === "move" && plan.done === 0) {
			// No prefix to undo. Both ends of the first move must still prove it
			// has not run; never infer this merely from a zero progress count.
			const original = await this.hash(step.from);
			if (
				original &&
				!(await this.hash(step.to)) &&
				(original !== step.before ||
					plan.targets.some((e) => s.heads[e.file]?.rev !== e.rev))
			) {
				if (plan.started && original !== step.before) return false;
				this.full = true;
				return true;
			}
		}
		if (step.kind !== "replace" || step.from !== step.to) return false;
		const source = await this.hash(step.from);
		if (
			source === step.after &&
			(plan.started || plan.done === plan.steps.length)
		)
			return false;
		const base = s.base[step.file];
		const single =
			plan.steps.length === 1 &&
			plan.targets.length === 1 &&
			!s.moves[step.file] &&
			!s.removed[step.file] &&
			!s.suspect[step.file] &&
			(!base?.hash ||
				(base.hash === step.before &&
					localPath(s, step.file, base.path) === step.from));
		if (single && !source && step.before && !plan.started && !plan.done) {
			this.full = true;
			return true;
		}
		const moved =
			plan.targets.length === 1 &&
			plan.done > 0 &&
			plan.steps[plan.done] === step &&
			plan.steps
				.slice(0, plan.done)
				.every((t) => t.kind === "move" && t.file === step.file) &&
			plan.steps[plan.done - 1]?.to === step.from &&
			!s.moves[step.file] &&
			!s.removed[step.file] &&
			!s.suspect[step.file];
		if (
			(single || moved) &&
			source !== step.before &&
			source &&
			validPath(head.path)
		) {
			if (moved) {
				for (const prior of plan.steps.slice(0, plan.done))
					if (
						pathKey(prior.from) !== pathKey(step.from) &&
						(await this.hash(prior.from)) !== null
					)
						return false;
			}
			// Even if an earlier write completed, preserve the currently visible third
			// version and reconcile explicitly. Never retry the write over an edit.
			const data = await this.fs.read(step.from);
			if (!data || (await sha(data)) !== source)
				throw new FileIssue("原件仍在变化");
			await this.store.stage(source, data);
			const physical = (await this.fs.actual?.(step.from)) ?? step.from;
			if (moved) s.moves[step.file] = physical;
			const local = {
				op: makeOp(
					step.file,
					base?.hash && !moved ? base.path : physical,
					source,
					base?.rev ?? null,
				),
				blob: source,
			};
			s.queue[step.file] = local;
			s.conflicts[step.file] = { local, remote: head };
			return true;
		}
		if (
			head.rev === target.rev ||
			source !== step.before ||
			plan.done >= plan.steps.length
		)
			return false;
		if (single && !plan.done) {
			// Only an unchanged preimage at the original location can be replanned.
			this.dirty.add(step.from);
			return true;
		}
		if (
			plan.done &&
			head.path === target.path &&
			head.hash &&
			step.after &&
			step.before &&
			plan.steps.slice(plan.done + 1).every((t) => t.file !== step.file)
		) {
			// Validate the whole installed prefix before retargeting a remaining write.
			const installed = new Map<string, string | null>();
			for (const t of plan.steps.slice(0, plan.done)) {
				if (t.kind === "move") installed.set(t.from, null);
				installed.set(t.to, t.after);
			}
			for (const [p, h] of installed)
				if ((await this.hash(p)) !== h) return false;
			step.after = head.hash;
			plan.targets[plan.targets.indexOf(target)] = head;
			delete plan.started;
		}
		return false;
	}
	private async execute(plan: Intent) {
		const s = this.s;
		const key = plan.targets[0]?.file;
		if (!key) throw Error("Empty plan");
		const resume = s.intent === plan || s.held[key] === plan;
		const editable = async (path: string) => {
			if (this.fs.editable?.(path) !== false) return true;
			const step = plan.steps[0];
			if (
				plan.resolution ||
				plan.steps.length !== 1 ||
				step?.kind !== "replace" ||
				!step.before ||
				!step.after ||
				step.from !== path ||
				step.to !== path
			)
				return false;
			const original = await this.fs.read(path);
			if (!original || (await sha(original)) !== step.before) return false;
			const ready = this.fs.editable(path, original);
			if (!ready && path.toLowerCase().endsWith(".md"))
				throw new FileIssue("等待编辑器空闲");
			return ready;
		};
		const fail = (err: unknown) => {
			for (const e of plan.targets) this.problem(e.path, err, e.file);
		};
		const hold = async (reason: NonNullable<Intent["wait"]>, err: unknown) => {
			fail(err);
			plan.wait = reason;
			s.held[key] = plan;
			delete s.intent;
			await this.save();
			return false;
		};
		if (resume) {
			let released = false;
			try {
				released = await this.revalidate(plan);
			} catch (err) {
				if (!(err instanceof FileIssue) && !this.fs.localFailure?.(err))
					throw err;
				return hold("evidence", err);
			}
			if (released) {
				delete s.held[key];
				delete s.intent;
				await this.save();
				return false;
			}
		}
		if (!resume) {
			// Preflight before claiming any path. Retain every original, including
			// same-hash sources, and make the complete move graph durable.
			try {
				for (const e of plan.targets) {
					const old = s.base[e.file];
					if (old?.hash) {
						const p = s.locations[e.file] ?? old.path;
						if (!(await editable(p))) throw new FileIssue("笔记正在编辑");
						if (!plan.resolution && (await this.hash(p)) !== old.hash)
							throw new FileIssue("原件已更改");
					}
					if (e.hash && !(await editable(e.path)))
						throw new FileIssue("目标正在编辑");
				}
				for (const [index, step] of plan.steps.entries()) {
					if (step.kind === "move" || step.before === null) continue;
					const h = step.before;
					let source = step.from;
					// A resolution can clean up an independent old path before moving the occupant.
					for (let i = index - 1; i >= 0; i--) {
						const prev = plan.steps[i];
						if (
							prev?.file === step.file &&
							prev.kind === "move" &&
							prev.to === source
						)
							source = prev.from;
					}
					const data = await this.fs.read(source);
					if (!data || (await sha(data)) !== h)
						throw new FileIssue("原件已更改");
					await this.store.stage(h, data);
				}
			} catch (err) {
				fail(err);
				return false;
			}
		}
		delete s.held[key];
		delete plan.wait;
		s.intent = plan;
		await this.save();
		for (; plan.done < plan.steps.length; ) {
			const step = plan.steps[plan.done];
			if (!step) throw Error("Invalid step");
			const { from, to, before, after, kind } = step;
			const recovery = plan.started;
			let data: Uint8Array | null = null;
			let applied = false;
			try {
				applied =
					!!recovery &&
					(await this.hash(to)) === after &&
					(kind === "replace" || (await this.hash(from)) === null);
			} catch (err) {
				if (!this.fs.localFailure?.(err)) throw err;
				return hold("storage", err);
			}
			if (!applied && kind === "replace" && after) {
				try {
					data = await this.net.get(after);
					if ((await sha(data)) !== after) throw Error("Invalid download");
				} catch (err) {
					if (
						!resume &&
						!(err instanceof RemoteError && err.code === "Missing") &&
						!(err instanceof Error && err.message === "Invalid download")
					)
						throw err;
					return hold("download", err);
				}
			}
			let saving = false;
			this.check();
			try {
				if (!(await editable(from)) || (to !== from && !(await editable(to))))
					return hold("editor", "正在编辑，稍后重试");
				const source = await this.hash(from);
				const dest = kind === "move" ? await this.hash(to) : source;
				const already =
					applied && dest === after && (kind === "replace" || source === null);
				if (!already) {
					if (
						applied ||
						source !== before ||
						(kind === "move" && dest !== null)
					)
						throw new FileIssue("文件或路径占用已更改");
					saving = true;
					plan.started = true;
					await this.save();
					saving = false;
					this.expected.add(from);
					this.expected.add(to);
					this.check();
					if (kind === "move" && before) await this.fs.move(from, to, before);
					else await this.fs.replace(to, before, data);
				}
				await this.verifyWrite(to, after);
				if (kind === "move") await this.verifyWrite(from, null);
			} catch (err) {
				if (
					saving ||
					(!(err instanceof FileIssue) && !this.fs.localFailure?.(err))
				)
					throw err;
				return hold(err instanceof FileIssue ? "evidence" : "storage", err);
			} finally {
				this.expected.delete(from);
				this.expected.delete(to);
			}
			plan.done++;
			delete plan.started;
			await this.save();
		}
		for (const e of plan.targets) {
			const f = e.file;
			const final = plan.steps.filter((step) => step.file === f).at(-1);
			if (final && (await this.hash(final.to)) !== final.after) {
				return hold("evidence", "提交基线前文件已变化，请核对恢复记录");
			}
		}
		for (const e of plan.targets) {
			const f = e.file;
			const actual = e.hash ? await this.fs.actual?.(e.path) : undefined;
			if ((s.base[f]?.seq ?? 0) < e.seq) s.base[f] = e;
			delete s.queue[f];
			delete s.moves[f];
			delete s.conflicts[f];
			delete s.removed[f];
			delete s.locations[f];
			if (actual && actual !== e.path) s.locations[f] = actual;
		}
		if (plan.resolution) delete s.resolution;
		delete s.intent;
		await this.save();
		return true;
	}
	private async cycle(force = true) {
		const s = this.s;
		this.blocked.clear();
		s.problems = {};
		if (s.intent || s.resolution || s.flight || Object.keys(s.held).length) {
			await this.pull();
			const waiting = Object.values(s.held);
			if (s.intent) await this.execute(s.intent);
			for (const held of waiting) await this.execute(held);
			if (s.resolution && !this.blocked.has(s.resolution.file))
				await this.finish(s.resolution);
			if (s.flight) await this.send(s.flight);
		}
		const generation = this.epoch;
		await this.scan(force || this.full);
		if (generation !== this.epoch) {
			this.needsScan = true;
			this.full = true;
			return Object.values(s.conflicts);
		}
		this.full = false;
		await this.save();
		await this.pull();
		if (generation === this.epoch) await this.reconcile();
		if (generation === this.epoch) await this.publish(generation);
		this.needsScan = generation !== this.epoch;
		await this.save();
		return Object.values(s.conflicts);
	}
	sync(force = true) {
		return this.run(() => this.cycle(force));
	}
	get hasPendingEvents() {
		return this.needsScan || this.dirty.size > 0;
	}
	// Read only the last completed cycle, never a partially applied intent.
	private completed?: State;
	overview() {
		const state = this.completed;
		if (!state) return;
		let files = 0;
		let latest: Revision | undefined;
		for (const head of Object.values(state.heads)) {
			if (head.hash) files++;
			if (!latest || head.seq > latest.seq) latest = head;
		}
		return {
			files,
			queued: Object.keys(state.queue).length,
			conflicts: Object.keys(state.conflicts).length,
			cursor: state.cursor,
			latest: latest && {
				path: latest.path,
				deleted: latest.hash === null,
				local: state.device ? latest.device === state.device : undefined,
			},
		};
	}
	status(conflicts: Conflict[]) {
		const issues = Object.keys(this.problems).length;
		if (conflicts.length) return `冲突 ${conflicts.length}`;
		if (issues) return `暂停 ${issues}`;
		if (
			this.hasPendingEvents ||
			this.s.intent ||
			this.s.resolution ||
			this.s.flight ||
			Object.keys(this.s.queue).length ||
			Object.keys(this.s.held).length
		)
			return "等待复核";
		return "已同步";
	}
	keepBoth(c: Conflict) {
		return this.run(async () => {
			const file = c.remote.file;
			await this.cycle();
			const s = this.s,
				current = s.conflicts[file];
			if (
				this.needsScan ||
				!current ||
				signature(c) !== signature(current) ||
				this.blocked.has(file)
			)
				throw Error("Conflict has changed");
			const { local, remote } = current;
			if (
				this.fs.editable?.(localPath(s, file, local.op.path)) === false ||
				this.fs.editable?.(remote.path) === false
			)
				throw Error("请先保存并关闭正在编辑的文件");
			let name = "";
			for (let i = 0; i < 32; i++) {
				const p = conflictName(local.op.path);
				if (
					!Object.values(s.heads).some((e) => e.hash && overlaps(p, e.path)) &&
					!(await this.fs.read(p))
				) {
					name = p;
					break;
				}
			}
			if (!name) throw Error("Cannot allocate conflict path");
			const copy = local.op.hash
				? makeOp(uid(), name, local.op.hash, null)
				: makeOp(file, name, remote.hash, remote.rev);
			const plan: Resolution = { file, original: current, copy };
			s.resolution = plan;
			await this.save();
			await this.finish(plan);
			return this.cycle();
		});
	}
	private async finish(plan: Resolution) {
		const {
				copy,
				file,
				original: { local, remote },
			} = plan,
			s = this.s;
		if (!copy.hash) {
			s.base[file] = remote;
			delete s.resolution;
			delete s.queue[file];
			delete s.conflicts[file];
			delete s.removed[file];
			await this.save();
			return;
		}
		if (!plan.ack) {
			if (local.blob)
				await this.net.put(copy.hash, await staged(this.store, local.blob));
			try {
				const ack = await this.net.submit(copy);
				acknowledge(s, [copy], [ack]);
				plan.ack = ack;
				await this.save();
			} catch (err) {
				if (err instanceof RemoteError && err.code === "Conflict") {
					delete s.resolution;
					await this.save();
				}
				throw err;
			}
		}
		await this.pull();
		const target = s.heads[copy.file];
		if (!target) throw Error("Missing copy head");
		if (!local.op.hash) {
			// The remote edit has moved to its confirmed copy name.
			delete s.removed[file];
			delete s.queue[file];
			delete s.conflicts[file];
			delete s.moves[file];
			delete s.base[file];
			delete s.resolution;
			await this.save();
			return;
		}
		const path = localPath(s, file, local.op.path);
		const destination = localPath(s, file, remote.path);
		if (
			s.heads[file]?.rev !== remote.rev ||
			(await this.hash(path)) !== local.op.hash
		) {
			delete s.resolution;
			await this.save();
			throw Error("Conflict has changed");
		}
		// The copy is durable on the server. A separate ordinary receive/apply
		// materializes its newest revision, even after an older ACK is replayed.
		const old = s.base[file],
			origin = old && localPath(s, file, old.path);
		const steps: Intent["steps"] = [];
		if (
			old?.hash &&
			origin &&
			origin !== path &&
			!s.moves[file] &&
			pathKey(remote.path) === pathKey(path)
		) {
			steps.push({
				file,
				kind: "replace",
				from: origin,
				to: origin,
				before: old.hash,
				after: null,
			});
		}
		if (remote.hash && destination !== path) {
			if (overlaps(path, destination)) {
				const tmp = `vaultsync-move-${uid()}.tmp`;
				steps.push(
					{
						file,
						kind: "move",
						from: path,
						to: tmp,
						before: local.op.hash,
						after: local.op.hash,
					},
					{
						file,
						kind: "move",
						from: tmp,
						to: destination,
						before: local.op.hash,
						after: local.op.hash,
					},
				);
				steps.push({
					file,
					kind: "replace",
					from: destination,
					to: destination,
					before: local.op.hash,
					after: remote.hash,
				});
			} else {
				steps.push(
					{
						file,
						kind: "replace",
						from: destination,
						to: destination,
						before: null,
						after: remote.hash,
					},
					{
						file,
						kind: "replace",
						from: path,
						to: path,
						before: local.op.hash,
						after: null,
					},
				);
			}
		} else
			steps.push({
				file,
				kind: "replace",
				from: path,
				to: path,
				before: local.op.hash,
				after: remote.hash,
			});
		await this.execute({
			targets: [remote],
			steps,
			done: 0,
			locations: {},
			resolution: true,
		});
	}
}
export type Status = (message: string, conflicts?: Conflict[]) => void;
export class Loop {
	private timer?: ReturnType<typeof setTimeout>;
	private close?: () => void;
	private running = false;
	private pending = false;
	private stopped = false;
	private failures = 0;
	private wsFailures = 0;
	private reconnect?: ReturnType<typeof setTimeout>;
	private stable?: ReturnType<typeof setTimeout>;
	private lastFull = 0;
	private subscribe() {
		if (this.stopped || this.close || this.reconnect) return;
		let closed = false;
		const retry = () => {
			if (closed || this.stopped) return;
			closed = true;
			this.close = undefined;
			clearTimeout(this.stable);
			const wait =
				Math.min(60000, 1000 * 2 ** Math.min(6, this.wsFailures++)) *
				(0.5 + this.random() / 2);
			this.reconnect = setTimeout(() => {
				this.reconnect = undefined;
				this.subscribe();
			}, wait);
		};
		try {
			const dispose = this.net.subscribe(() => {
				if (!closed) this.wake();
			}, retry);
			if (closed) dispose();
			else {
				this.close = dispose;
				this.stable = setTimeout(() => {
					this.wsFailures = 0;
				}, 60000);
			}
		} catch {
			retry();
		}
	}
	constructor(
		private engine: Engine,
		private net: Transport,
		private status: Status,
		private random = Math.random,
	) {}
	wake = (delay = 180) => {
		if (this.stopped) return;
		if (this.running) {
			this.pending = true;
			return;
		}
		clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.tick(), delay);
	};
	private async tick() {
		this.running = true;
		this.pending = false;
		let delay = 30000;
		try {
			this.subscribe();
			const full =
				!this.lastFull || Date.now() - this.lastFull >= 15 * 60 * 1000;
			let conflicts = await this.engine.sync(full);
			if (full) this.lastFull = Date.now();
			// A late event may have arrived while the write was being checked.
			// Give it one incremental pass before publishing an intermediate status.
			if (
				!this.stopped &&
				this.engine.hasPendingEvents &&
				this.engine.status(conflicts) === "等待复核"
			) {
				conflicts = await this.engine.sync(false);
			}
			this.failures = 0;
			if (!this.stopped) this.status(this.engine.status(conflicts), conflicts);
		} catch (err) {
			delay =
				Math.min(60000, 1000 * 2 ** Math.min(this.failures++, 6)) *
				(0.5 + this.random() / 2);
			if (!this.stopped)
				this.status(`重试中 · ${err instanceof Error ? err.message : "离线"}`);
		} finally {
			this.running = false;
			this.wake(this.pending && this.failures === 0 ? 180 : delay);
		}
	}
	stop() {
		this.stopped = true;
		clearTimeout(this.timer);
		clearTimeout(this.reconnect);
		clearTimeout(this.stable);
		this.close?.();
		return this.engine.stop();
	}
}
