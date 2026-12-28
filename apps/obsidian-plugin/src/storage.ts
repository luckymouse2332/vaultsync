import { TFile, TFolder, type Vault } from "obsidian";
import { MAX, sha, validPath, pathKey } from "@vaultsync/protocol";
import type { Files } from "@vaultsync/sync-core";
export { Index } from "./journal";

export class VaultFiles implements Files {
	localFailure(error: unknown) {
		return error instanceof Error;
	}
	private moves = new WeakMap<TFile, Map<string, string>>();
	internalMove(file: unknown, from: string) {
		if (!(file instanceof TFile)) return false;
		const chain = this.moves.get(file);
		const to = chain?.get(from);
		if (!to || !chain) return false;
		chain.delete(from);
		return file.path === to || chain.get(to) === file.path;
	}
	private backupBytes?: number;
	constructor(
		private vault: Vault,
		private isOpen: (path: string, original?: string) => boolean = () => false,
	) {}
	editable(path: string, original?: Uint8Array) {
		if (!this.isOpen(path)) return true;
		if (!original || !path.toLowerCase().endsWith(".md")) return false;
		const text = new TextDecoder("utf-8", { fatal: true }).decode(original);
		return !this.isOpen(path, text);
	}
	async list() {
		return this.vault.getFiles().map((f) => f.path);
	}
	private async entry(path: string) {
		if (!validPath(path)) throw Error("不支持的路径");
		const exact = this.vault.getAbstractFileByPath(path);
		if (exact) return exact;
		const a = this.vault.adapter;
		if (!(await a.exists(path))) return null;
		const candidates = (
			this.vault.getAllLoadedFiles?.() ?? this.vault.getFiles()
		).filter((f) => pathKey(f.path) === pathKey(path));
		if (candidates.length === 1) {
			const parts = path.split("/");
			for (let i = 1; i <= parts.length; i++) {
				const prefix = parts.slice(0, i).join("/");
				if (!(await a.exists(prefix, true))) return candidates[0] ?? null;
			}
		}
		throw Error(`文件未就绪或路径别名不明确 ${path}`);
	}
	async actual(path: string) {
		return (await this.entry(path))?.path ?? path;
	}
	private async empty(folder: TFolder, remove = false) {
		const disk = await this.vault.adapter.list(folder.path);
		if (
			disk.files.length ||
			folder.children.some(
				(x) => !(x instanceof TFolder) || !disk.folders.includes(x.path),
			)
		)
			throw Error(`目录仍有内容 ${folder.path}`);
		for (const path of disk.folders) {
			if (
				!validPath(path) ||
				path.slice(0, path.lastIndexOf("/")) !== folder.path
			)
				throw Error(`目录仍有内容 ${folder.path}`);
			const child = this.vault.getAbstractFileByPath(path);
			if (!(child instanceof TFolder) || child.path !== path)
				throw Error(`目录仍有内容 ${folder.path}`);
			await this.empty(child, remove);
		}
		if (remove) {
			const current = await this.vault.adapter.list(folder.path);
			if (current.files.length || current.folders.length)
				throw Error(`目录仍有内容 ${folder.path}`);
			await this.vault.adapter.rmdir(folder.path, false);
		}
	}
	async read(path: string) {
		const f = await this.entry(path);
		if (!f) return null;
		if (f instanceof TFolder) {
			await this.empty(f);
			return null;
		}
		if (!(f instanceof TFile) || f.stat.size > MAX)
			throw Error(`文件不支持或超过 16 MiB ${path}`);
		return new Uint8Array(await this.vault.readBinary(f));
	}
	private async target(path: string) {
		const parts = path.split("/"),
			leaf = parts.pop();
		let dir = "";
		for (const part of parts) {
			const p = dir ? `${dir}/${part}` : part;
			const folder =
				(await this.entry(p)) ?? (await this.vault.createFolder(p));
			if (!(folder instanceof TFolder)) throw Error(`父路径被占用 ${p}`);
			dir = folder.path;
		}
		const p = dir ? `${dir}/${leaf}` : path;
		const existing = await this.entry(p);
		if (existing instanceof TFolder) {
			await this.empty(existing);
			await this.empty(existing, true);
		}
		if (await this.vault.adapter.exists(p)) throw Error(`目标已存在 ${p}`);
		return p;
	}
	private async verify(
		file: TFile,
		path: string,
		hash: string,
		original?: Uint8Array,
	) {
		if (
			file.path !== path ||
			!this.editable(path, original) ||
			(await sha(new Uint8Array(await this.vault.readBinary(file)))) !== hash ||
			file.path !== path ||
			!this.editable(path, original)
		)
			throw Error(`原件已变更或正在编辑 ${path}`);
	}
	async move(from: string, to: string, expected: string) {
		const f = await this.entry(from);
		if (!(f instanceof TFile)) throw Error("源文件不存在");
		from = this.physical(f, from);
		const dest = await this.target(to);
		await this.verify(f, from, expected);
		if (
			(await this.vault.adapter.exists(dest)) ||
			this.isOpen(from) ||
			this.isOpen(dest)
		)
			throw Error("移动目标已占用或笔记正在编辑");
		const pending = this.moves.get(f) ?? new Map<string, string>();
		if (pending.size >= 8) pending.clear();
		pending.set(from, dest);
		this.moves.set(f, pending);
		try {
			await this.vault.rename(f, dest);
		} catch (err) {
			pending.delete(from);
			throw err;
		}
		await this.verify(f, dest, expected);
	}
	private async backup(path: string, data: Uint8Array, h: string) {
		const a = this.vault.adapter,
			root = ".vaultsync-recovery";
		if (!(await a.exists(root))) await a.mkdir(root);
		if (this.backupBytes === undefined) {
			this.backupBytes = 0;
			for (const p of (await a.list(root)).files) {
				if (!p.endsWith(".json"))
					this.backupBytes += (await a.stat(p))?.size ?? 0;
			}
		}
		if (this.backupBytes + data.length >= 1024 * 1024 * 1024)
			console.warn("VaultSync 恢复副本已达 1 GiB，请核对可用空间和备份");
		const meta = JSON.stringify({ path, hash: h });
		const dest = `${root}/${await sha(new TextEncoder().encode(meta))}.bin`;
		if ((await sha(data)) !== h) throw Error("原件摘要不符");
		const preserve = async (path: string) => {
			const old = await a.readBinary(path);
			const digest = await sha(new Uint8Array(old));
			const copy = `${path}.damaged-${digest}`;
			await a.writeBinary(copy, old);
			if ((await sha(new Uint8Array(await a.readBinary(copy)))) !== digest)
				throw Error("无法保留损坏备份");
		};
		const manifest = `${dest}.json`;
		const exists = await a.exists(manifest);
		if (!exists || (await a.read(manifest)) !== meta) {
			if (exists) await preserve(manifest);
			await a.write(manifest, meta);
			if ((await a.read(manifest)) !== meta) throw Error("恢复清单校验失败");
		}
		if (await a.exists(dest)) {
			if ((await sha(new Uint8Array(await a.readBinary(dest)))) === h) return;
			await preserve(dest);
		}
		await a.writeBinary(dest, new Uint8Array(data).buffer);
		if ((await sha(new Uint8Array(await a.readBinary(dest)))) !== h)
			throw Error("恢复副本校验失败");
		this.backupBytes += data.length;
	}
	private physical(file: TFile, path: string) {
		// entry has checked every ancestor. Never mask a leaf rename.
		if (
			file.path.split("/").at(-1) !== path.split("/").at(-1) ||
			pathKey(file.path) !== pathKey(path)
		)
			throw Error(`文件名拼写已变化 ${path}`);
		return file.path;
	}
	async replace(
		path: string,
		expected: string | null,
		body: Uint8Array | null,
	) {
		const file = await this.entry(path),
			before = await this.read(path);
		const original =
			body &&
			before &&
			file instanceof TFile &&
			file.extension.toLowerCase() === "md"
				? before
				: undefined;
		if (
			(before ? await sha(before) : null) !== expected ||
			!this.editable(path, original)
		)
			throw Error(`文件已经更改或正在编辑 ${path}`);
		if (file instanceof TFile && before && expected) {
			path = this.physical(file, path);
			if (!this.editable(path, original)) throw Error("笔记正在编辑");
			await this.backup(path, before, expected);
			await this.verify(file, path, expected, original);
			if (!body) {
				await this.vault.delete(file);
				return;
			}
			if (file.extension.toLowerCase() === "md") {
				const decoder = new TextDecoder("utf-8", {
					fatal: true,
					ignoreBOM: true,
				});
				const old = decoder.decode(before),
					next = decoder.decode(body);
				await this.vault.process(file, (current) => {
					if (
						(current !== old && current !== old.replace(/^\uFEFF/, "")) ||
						file.path !== path ||
						!this.editable(path, original)
					)
						throw Error("编辑冲突");
					return next;
				});
			} else await this.vault.modifyBinary(file, new Uint8Array(body).buffer);
		} else if (body) {
			const dest = await this.target(path);
			if (this.isOpen(dest)) throw Error("目标正在编辑");
			await this.vault.createBinary(dest, new Uint8Array(body).buffer);
		}
		if (body) {
			const actual = await this.read(path);
			if (!actual || (await sha(actual)) !== (await sha(body)))
				throw Error("写入内容不匹配，已保留恢复材料");
		}
	}
}
