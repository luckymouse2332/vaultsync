import {
	isId,
	historyRevision,
	revision,
	sha,
	MAX,
	type Op,
	type Revision,
} from "@vaultsync/protocol";
export interface Transport {
	readonly root?: string;
	readonly device?: string;
	readonly binding?: Promise<string>;
	cancel?(): void;
	changes(after: number): Promise<Revision[]>;
	moves(ops: Op[]): Promise<Revision[]>;
	submit(op: Op): Promise<Revision>;
	put(hash: string, data: Uint8Array): Promise<void>;
	get(hash: string): Promise<Uint8Array>;
	subscribe(wake: () => void, closed: () => void): () => void;
}
export class RemoteError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
	) {
		super(`HTTP ${status} ${code}`);
	}
}
export type RequestFn = (
	url: string,
	method: string,
	headers: Record<string, string>,
	body?: Uint8Array,
	signal?: AbortSignal,
) => Promise<{ status: number; data: Uint8Array }>;
const web: RequestFn = async (url, method, headers, body, signal) => {
	const response = await fetch(url, {
		method,
		headers,
		body: body ? new Uint8Array(body) : undefined,
		signal,
		redirect: "error",
	});
	return {
		status: response.status,
		data: new Uint8Array(await response.arrayBuffer()),
	};
};
const decode = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));
// A non-cancellable adapter still owns a slot until the underlying operation settles.
let outstanding = 0;
export class Http implements Transport {
	private lifetime = new AbortController();
	cancel() {
		this.lifetime.abort();
	}
	readonly root: string;
	readonly binding: Promise<string>;
	constructor(
		url: string,
		vault: string,
		private token: string,
		private request: RequestFn = web,
		readonly device?: string,
		private timeout?: number,
	) {
		const u = new URL(url);
		if (
			!["http:", "https:"].includes(u.protocol) ||
			u.username ||
			u.password ||
			u.search ||
			u.hash ||
			!isId(vault) ||
			!token
		)
			throw Error("Invalid connection");
		this.binding = sha(
			new TextEncoder().encode(`VaultSync device binding\n${vault}\n${token}`),
		);
		this.root = `${u.href.replace(/\/+$/, "")}/v1/${vault}`;
	}
	private async call(path: string, method = "GET", body?: Uint8Array) {
		const headers: Record<string, string> = {
			"X-VaultSync": "2",
			Authorization: `Bearer ${this.token}`,
		};
		if (body)
			headers["Content-Type"] =
				method === "PUT" ? "application/octet-stream" : "application/json";
		if (this.lifetime.signal.aborted) throw Error("Stopped");
		if (outstanding >= 16) throw Error("等待未结束的请求");
		const control = new AbortController();
		const abort = () => control.abort();
		const cancelled = new Promise<never>((_, reject) =>
			control.signal.addEventListener(
				"abort",
				() => reject(Error("请求超时或已停止")),
				{ once: true },
			),
		);
		this.lifetime.signal.addEventListener("abort", abort, { once: true });
		const timer = setTimeout(
			abort,
			this.timeout ?? (path.startsWith("/objects/") ? 90000 : 30000),
		);
		outstanding++;
		try {
			const pending = Promise.resolve()
				.then(() => {
					if (control.signal.aborted) throw Error("Stopped");
					return this.request(
						path === "/moves"
							? this.root.replace(/\/v1\/([^/]+)$/, "/v2/$1/moves")
							: this.root + path,
						method,
						headers,
						body,
						control.signal,
					);
				})
				.finally(() => {
					outstanding--;
				});
			const { status, data } = await Promise.race([pending, cancelled]);
			if (control.signal.aborted) throw Error("Stopped");
			if (status < 200 || status >= 300) {
				let code = "RequestFailed";
				try {
					code = decode(data).error;
				} catch {}
				throw new RemoteError(status, code);
			}
			return data;
		} finally {
			clearTimeout(timer);
			this.lifetime.signal.removeEventListener("abort", abort);
		}
	}
	async register(): Promise<{ device: string; token: string }> {
		const r = decode(await this.call("/devices", "POST"));
		if (!isId(r.device) || !isId(r.token)) throw Error("Invalid credentials");
		return r;
	}
	async changes(after: number) {
		const rows: unknown = decode(await this.call(`/changes?after=${after}`));
		if (!Array.isArray(rows)) throw Error("Invalid changes");
		return rows.map(historyRevision);
	}
	async moves(ops: Op[]) {
		const rows = decode(
			await this.call(
				"/moves",
				"POST",
				new TextEncoder().encode(JSON.stringify(ops)),
			),
		);
		if (!Array.isArray(rows) || rows.length !== ops.length)
			throw Error("Invalid move response");
		return rows.map(revision);
	}
	async submit(op: Op) {
		const e = revision(
			decode(
				await this.call(
					"/ops",
					"POST",
					new TextEncoder().encode(JSON.stringify(op)),
				),
			),
		);
		if (Object.keys(op).some((k) => op[k as keyof Op] !== e[k as keyof Op]))
			throw Error("Mismatched acknowledgement");
		return e;
	}
	async put(hash: string, data: Uint8Array) {
		if (data.length > MAX || (await sha(data)) !== hash)
			throw Error("Invalid upload");
		await this.call(`/objects/${hash}`, "PUT", data);
	}
	async get(hash: string) {
		const data = await this.call(`/objects/${hash}`);
		if (data.length > MAX || (await sha(data)) !== hash)
			throw Error("Invalid download");
		return data;
	}
	subscribe(wake: () => void, closed: () => void) {
		const socket = new WebSocket(`${this.root.replace(/^http/, "ws")}/events`);
		socket.onopen = () => socket.send(this.token);
		socket.onmessage = (e) => {
			if (e.data === "sync") wake();
		};
		socket.onclose = closed;
		return () => {
			socket.onclose = null;
			socket.onopen = null;
			socket.onmessage = null;
			socket.close();
		};
	}
}
