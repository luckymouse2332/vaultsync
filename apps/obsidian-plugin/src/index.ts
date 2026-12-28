import {
	Modal,
	Platform,
	FileView,
	MarkdownView,
	Plugin,
	PluginSettingTab,
	Setting,
	Notice,
	requestUrl,
} from "obsidian";
import {
	Engine,
	Loop,
	Http,
	type Conflict,
	type RequestFn,
} from "@vaultsync/sync-core";
import { Index, VaultFiles } from "./storage";
import { sha, pathKey } from "@vaultsync/protocol";

interface Settings {
	url: string;
	vault: string;
	token: string;
	secret?: string;
	device?: string;
	initialized?: boolean;
	connected: boolean;
}
const request: RequestFn = async (url, method, headers, body) => {
	const r = await requestUrl({
		url,
		method,
		headers,
		body: body ? new Uint8Array(body).buffer : undefined,
		throw: false,
	});
	return { status: r.status, data: new Uint8Array(r.arrayBuffer) };
};
function checkUrl(url: string) {
	const u = new URL(url);
	if (
		u.protocol === "http:" &&
		!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
	)
		throw Error("非本机同步需要 HTTPS");
}
export default class VaultSync extends Plugin {
	settings: Settings = { url: "", vault: "", token: "", connected: false };
	status = "未连接";
	conflicts: Conflict[] = [];
	private bar?: HTMLElement;
	private loop?: Loop;
	private engine?: Engine;
	private files?: VaultFiles;
	private stopping?: Promise<unknown>;
	private tab!: SettingsTab;
	private ready = false;
	private disposed = false;
	private busy = false;
	private generation = 0;
	private registration?: Http;
	private lastWarning = "";
	private lastSynced?: Date;
	private panel?: Modal;
	private verifiedSecret?: string;
	private async persist() {
		const config = { ...this.settings };
		if (config.token && this.app.secretStorage) {
			const key = config.secret ?? `vaultsync-${crypto.randomUUID()}`;
			if (this.app.secretStorage.getSecret(key) !== config.token)
				this.app.secretStorage.setSecret(key, config.token);
			if (this.app.secretStorage.getSecret(key) !== config.token)
				throw Error("凭据保存失败");
			config.secret = key;
			this.settings.secret = key;
			if (this.verifiedSecret === key) config.token = "";
			else
				new Notice("等待下次启动核实凭据存储，期间请保护插件配置中的设备令牌");
		} else if (config.token)
			new Notice("当前版本会明文保存设备令牌，请保护插件目录");
		await this.saveData(config);
	}
	async onload() {
		this.settings = { ...this.settings, ...(await this.loadData()) };
		this.addCommand({
			id: "sync-status",
			name: "查看同步状态与冲突",
			callback: () => this.review(),
		});
		this.tab = new SettingsTab(this);
		this.addSettingTab(this.tab);
		if (!Platform.isMobile) {
			this.bar = this.addStatusBarItem();
			this.registerDomEvent(this.bar, "click", () => this.review());
		}
		this.update("未连接");
		this.app.workspace.onLayoutReady(() => {
			if (this.disposed) return;
			this.ready = true;
			const retry = () => {
				if (this.status.startsWith("暂停")) this.loop?.wake();
			};
			this.registerDomEvent(document, "focusout", retry);
			this.registerDomEvent(window, "blur", retry);
			const v = this.app.vault;
			for (const event of ["create", "modify", "delete"] as const) {
				const wake = (f: { path: string }) => {
					if (this.engine?.changed(f.path)) this.loop?.wake();
				};
				if (event === "create") this.registerEvent(v.on("create", wake));
				else if (event === "modify") this.registerEvent(v.on("modify", wake));
				else
					this.registerEvent(
						v.on("delete", (f) => {
							this.engine
								?.observedRemoval(f.path)
								.then(() => this.loop?.wake())
								.catch((err) => this.update(String(err)));
						}),
					);
			}
			this.registerEvent(
				v.on("rename", (f, old) => {
					if (!this.engine || this.files?.internalMove(f, old)) return;
					this.engine
						.rename(old, f.path)
						.then(() => this.loop?.wake())
						.catch((e) => this.update(String(e)));
				}),
			);
			this.resume().catch((e) => this.update(String(e)));
		});
	}
	private async resume() {
		const { secret, token } = this.settings;
		if (secret) {
			const saved = this.app.secretStorage?.getSecret(secret);
			if (saved) {
				if (token && token !== saved) throw Error("设备凭据不一致，请核对设置");
				this.settings.token = saved;
				this.verifiedSecret = secret;
			}
		}
		if (token) await this.persist();
		if (this.settings.connected) await this.start();
	}
	private update = (text: string, conflicts?: Conflict[]) => {
		if (this.disposed) return;
		const issues = Object.values(this.engine?.problems ?? {});
		const waiting =
			issues.length > 0 &&
			issues.every((reason) => reason === "Error: 等待编辑器空闲");
		const warning =
			conflicts?.length ||
			(text.startsWith("暂停") && !waiting) ||
			text.includes("重试") ||
			text.includes("Error")
				? text
				: "";
		if (warning && warning !== this.lastWarning)
			new Notice(`VaultSync · ${warning}，请查看同步状态与冲突`);
		this.lastWarning = warning;
		this.status = text;
		if (conflicts) this.conflicts = conflicts;
		this.bar?.setText(`VaultSync · ${text}`);
		this.tab.status?.setButtonText(text);
		if (this.panel && this.engine) this.renderReview(this.panel, this.engine);
	};
	private async start() {
		if (this.disposed || !this.ready) return;
		const { url, vault, token } = this.settings;
		const g = ++this.generation;
		await this.loop?.stop();
		checkUrl(url);
		if (!token)
			throw Error("设备凭据不可用，请断开后用原设备令牌恢复，不要重新注册");
		const net = new Http(url, vault, token, request, this.settings.device);
		const key = await sha(new TextEncoder().encode(net.root));
		const dir = this.manifest.dir;
		if (!dir) throw Error("插件目录不可用");
		if (this.disposed || g !== this.generation || !this.settings.connected)
			return;
		this.files = new VaultFiles(this.app.vault, (p, original) => {
			let open = false;
			this.app.workspace.iterateAllLeaves((leaf) => {
				if (
					leaf.view instanceof FileView &&
					leaf.view.file &&
					pathKey(leaf.view.file.path) === pathKey(p) &&
					(original === undefined ||
						!(leaf.view instanceof MarkdownView) ||
						(leaf.view.containerEl.ownerDocument.hasFocus() &&
							leaf.view.editor.hasFocus()) ||
						leaf.view.getViewData() !== original ||
						leaf.view.editor.getValue() !== original)
				)
					open = true;
			});
			return open;
		});
		this.engine = new Engine(
			this.files,
			new Index(
				this.app.vault.adapter,
				`${dir}/index-${key}-`,
				this.settings.device,
				this.settings.initialized,
			),
			net,
		);
		this.loop = new Loop(this.engine, net, (message, conflicts) => {
			if (g !== this.generation || this.disposed) return;
			if (message === "已同步") this.lastSynced = new Date();
			this.update(message, conflicts);
			if (conflicts && !this.settings.initialized) {
				this.settings.initialized = true;
				this.persist().catch((err) => this.update(String(err)));
			}
		});
		this.update("连接中");
		this.loop.wake(0);
	}
	async connect(url: string, vault: string, join: string) {
		if (!this.ready) throw Error("请等待仓库加载完成");
		await this.stopping;
		if (this.busy || this.disposed || this.settings.connected) return;
		checkUrl(url);
		const known = this.settings;
		const reuse = known.url === url && known.vault === vault;
		if (join && reuse && known.token && (known.initialized || known.device))
			throw Error("重连请留空认证信息，使用原设备身份");
		const recovering =
			!known.token && !!(known.secret || known.device || known.initialized);
		if (recovering && (!reuse || !join))
			throw Error("请保持原地址和 Vault 标识，输入备份中的原设备令牌");
		if (!join && (!reuse || !known.token)) throw Error("请输入注册令牌");
		this.busy = true;
		const g = ++this.generation;
		try {
			let next = known;
			if (recovering) {
				const net = new Http(url, vault, join, request, known.device);
				const key = await sha(new TextEncoder().encode(net.root));
				const dir = this.manifest.dir;
				if (!dir) throw Error("插件目录不可用");
				const state = await new Index(
					this.app.vault.adapter,
					`${dir}/index-${key}-`,
					known.device,
					true,
				).load();
				if (
					!state ||
					state.identity !== vault ||
					state.binding !== (await net.binding) ||
					(known.device && state.device !== known.device)
				)
					throw Error("原设备绑定不匹配，请保留索引，按故障恢复文档离线核对");
				this.verifiedSecret = undefined;
				next = { ...known, token: join, secret: undefined };
			} else if (join) {
				this.registration = new Http(url, vault, join, request);
				const device = await this.registration.register();
				next = {
					url,
					vault,
					...device,
					connected: true,
					initialized: reuse && known.initialized,
				};
			}
			if (this.disposed || g !== this.generation) return;
			this.settings = { ...next, connected: true };
			await this.persist();
			if (g === this.generation) await this.start();
		} finally {
			this.busy = false;
			this.registration = undefined;
		}
	}
	async disconnect() {
		this.panel?.close();
		this.lastSynced = undefined;
		this.generation++;
		this.registration?.cancel();
		this.settings.connected = false;
		const stopped = this.loop?.stop();
		this.loop = undefined;
		this.engine = undefined;
		this.stopping = Promise.all([this.persist(), stopped]);
		try {
			await this.stopping;
		} finally {
			this.stopping = undefined;
		}
		this.update("已断开", []);
	}
	onunload() {
		this.panel?.close();
		this.disposed = true;
		this.registration?.cancel();
		this.generation++;
		void this.loop?.stop();
	}
	review() {
		const engine = this.engine;
		if (!engine) {
			new Notice(this.status);
			return;
		}
		this.panel?.close();
		const modal = new Modal(this.app);
		this.panel = modal;
		modal.onClose = () => {
			if (this.panel === modal) this.panel = undefined;
		};
		this.renderReview(modal, engine);
		modal.open();
	}
	private renderReview(modal: Modal, engine: Engine) {
		const el = modal.contentEl;
		el.empty();
		modal.setTitle(`VaultSync · ${this.status}`);
		const info = engine.overview();
		const time = this.lastSynced?.toLocaleString("zh-CN", { hour12: false });
		new Setting(el)
			.setName(this.app.vault.getName())
			.setDesc(time ? `上次同步成功于 ${time}` : "本次启动后尚未完成同步")
			.addButton((btn) =>
				btn
					.setButtonText("立即同步")
					.setCta()
					.onClick(() => {
						btn.setDisabled(true).setButtonText("同步中…");
						this.loop?.wake(0);
					}),
			);
		const grid = el.createDiv();
		grid.setCssStyles({
			display: "grid",
			gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
			gap: "var(--size-4-2)",
			marginBottom: "var(--size-4-4)",
		});
		for (const [label, count] of [
			["远端文件", info?.files],
			["本地待提交", info?.queued],
			["冲突", info?.conflicts],
		] as const) {
			const cell = grid.createDiv();
			cell.setCssStyles({
				backgroundColor: "var(--background-secondary)",
				borderRadius: "var(--radius-m)",
				padding: "var(--size-4-3)",
				textAlign: "center",
			});
			cell.createDiv({ text: count?.toLocaleString() ?? "—" }).setCssStyles({
				fontSize: "var(--font-ui-larger)",
				fontWeight: "600",
				color:
					label === "冲突" && count
						? "var(--text-warning)"
						: "var(--text-normal)",
			});
			cell
				.createDiv({ text: label })
				.setCssStyles({
					color: "var(--text-muted)",
					fontSize: "var(--font-ui-small)",
				});
		}
		const latest = info?.latest;
		if (latest) {
			const source =
				latest.local === undefined
					? ""
					: latest.local
						? "本设备 · "
						: "其他设备 · ";
			new Setting(el)
				.setName("最近变更")
				.setDesc(
					`${source}${latest.deleted ? "删除" : "更新"} · ${latest.path}`,
				);
		} else if (info && this.status === "已同步") {
			el.createEl("p", {
				text: "还没有同步记录。新建笔记后，VaultSync 会自动同步。",
			});
		}
		el.createDiv({
			text: `VaultSync v${this.manifest.version}${info ? `  ·  已接收 ${info.cursor} 条变更` : ""}`,
		}).setCssStyles({
			fontSize: "var(--font-ui-smaller)",
			color: "var(--text-muted)",
			marginBottom: "var(--size-4-2)",
		});
		for (const details of engine.recovery) {
			const row = new Setting(modal.contentEl).setName("恢复未完成的文件操作");
			row.descEl.createEl("pre", { text: details });
			row.addButton((btn) =>
				btn.setButtonText("重新核对并继续").onClick(() => {
					modal.close();
					this.loop?.wake(0);
				}),
			);
		}
		if (
			Object.values(engine.problems).some((reason) =>
				reason.includes("重试移动组"),
			)
		)
			new Setting(modal.contentEl).addButton((btn) =>
				btn.setButtonText("重试移动组").onClick(async () => {
					try {
						await engine.retryMoves();
						modal.close();
						this.loop?.wake(0);
					} catch (err) {
						new Notice(String(err));
					}
				}),
			);
		for (const [key, reason] of Object.entries(engine.problems)) {
			const path = key.slice(1);
			const row = new Setting(modal.contentEl).setName(path).setDesc(reason);
			const reused = reason.startsWith("路径重新出现");
			if (reason.startsWith("文件缺失") || reused)
				for (const action of reused
					? ["作为新文件", "沿用原身份"]
					: ["确认删除", "恢复文件"]) {
					row.addButton((btn) =>
						btn.setButtonText(action).onClick(async () => {
							btn.setDisabled(true);
							try {
								await engine.confirmMissing(
									path,
									action === "确认删除" || action === "作为新文件",
								);
								modal.close();
								this.loop?.wake(0);
							} catch (err) {
								new Notice(String(err));
								btn.setDisabled(false);
							}
						}),
					);
				}
		}
		for (const c of this.conflicts) {
			new Setting(modal.contentEl)
				.setName(
					c.local.op.path === c.remote.path
						? c.local.op.path
						: `${c.local.op.path} → ${c.remote.path}`,
				)
				.setDesc(
					c.local.op.hash && c.remote.hash
						? "保留远端原件，将本地版本另存并同步。"
						: "保留删除结果，将修改另存并同步。",
				)
				.addButton((btn) =>
					btn.setButtonText("保留双方").onClick(async () => {
						modal.close();
						try {
							const list = await engine.keepBoth(c);
							if (this.engine !== engine) return;
							this.update(engine.status(list), list);
							if (list.length) this.review();
						} catch (e) {
							new Notice(String(e));
							this.loop?.wake();
						}
					}),
				);
		}
	}
}
class SettingsTab extends PluginSettingTab {
	status?: import("obsidian").ButtonComponent;
	constructor(private owner: VaultSync) {
		super(owner.app, owner);
	}
	display() {
		const p = this.owner,
			{ connected } = p.settings;
		let { url, vault } = p.settings;
		let join = "";
		const el = this.containerEl;
		el.empty();
		new Setting(el).setName("服务器地址").addText((t) =>
			t
				.setValue(url)
				.setDisabled(connected)
				.onChange((v) => {
					url = v.trim();
				}),
		);
		new Setting(el).setName("Vault 标识").addText((t) =>
			t
				.setValue(vault)
				.setDisabled(connected)
				.onChange((v) => {
					vault = v.trim();
				}),
		);
		new Setting(el).setName("认证信息").addText((t) => {
			t.inputEl.type = "password";
			t.setPlaceholder(
				p.settings.token
					? "已保存设备令牌"
					: p.settings.secret || p.settings.device || p.settings.initialized
						? "原设备令牌（从备份恢复）"
						: "注册令牌",
			)
				.setDisabled(connected)
				.onChange((v) => {
					join = v.trim();
				});
		});
		new Setting(el).addButton((btn) =>
			btn
				.setButtonText(connected ? "断开" : "连接")
				.setCta()
				.onClick(async () => {
					const act = async () => {
						btn.setDisabled(true);
						try {
							if (connected) await p.disconnect();
							else await p.connect(url, vault, join);
							this.display();
						} catch (e) {
							new Notice(String(e));
							btn.setDisabled(false);
						}
					};
					if (!connected && p.app.vault.getFiles().length) {
						btn.setDisabled(true);
						let confirmed = false;
						const modal = new Modal(p.app);
						modal.onClose = () => {
							if (!confirmed) btn.setDisabled(false);
						};
						modal.setTitle("连接非空仓库");
						modal.contentEl.createEl("p", {
							text: "请核对服务器和 Vault 标识，并先备份。将双向同步可见文件，首次发现同名不同内容时暂停该文件。服务器可以读取内容。",
						});
						new Setting(modal.contentEl)
							.addButton((b) =>
								b.setButtonText("取消").onClick(() => modal.close()),
							)
							.addButton((b) =>
								b.setButtonText("确认连接").onClick(() => {
									modal.close();
									confirmed = true;
									void act();
								}),
							);
						modal.open();
					} else await act();
				}),
		);
		new Setting(el).setName("同步状态").addButton((b) => {
			this.status = b;
			b.setButtonText(p.status).onClick(() => p.review());
		});
	}
}
