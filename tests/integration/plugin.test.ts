import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Index } from "../../apps/obsidian-plugin/src/journal";
import { initial, Http } from "../../packages/sync-core/src";
import { sha } from "../../packages/protocol/src";
import type { App, PluginManifest, DataAdapter } from "obsidian";
import VaultSync from "../../apps/obsidian-plugin/src";
beforeEach(() => {
	vi.stubGlobal("document", new EventTarget());
	vi.stubGlobal("window", new EventTarget());
});
afterEach(() => {
	vi.unstubAllGlobals();
});
const mock = vi.hoisted(() => ({
	request: vi.fn(),
	notices: vi.fn(),
	command: vi.fn(),
	secrets: new Map<string, string>(),
}));
vi.mock("obsidian", () => ({
	Plugin: class {
		constructor(public app: App) {}
		addCommand = mock.command;
		addSettingTab() {}
		addStatusBarItem() {
			throw Error("No mobile bar");
		}
		registerEvent() {}
		registerDomEvent(target: EventTarget, name: string, fn: EventListener) {
			target.addEventListener(name, fn);
		}
		loadData() {
			return null;
		}
		saveData = vi.fn();
	},
	Notice: class {
		constructor(text: string) {
			mock.notices(text);
		}
	},
	Platform: { isMobile: true },
	requestUrl: mock.request,
	PluginSettingTab: class {},
	Setting: class {},
	FileView: class {},
	Modal: class {},
}));
function instance() {
	const app = {
		vault: { on: vi.fn() },
		workspace: { onLayoutReady: (fn: () => void) => fn() },
		secretStorage: {
			getSecret: (k: string) => mock.secrets.get(k),
			setSecret: (k: string, v: string) => mock.secrets.set(k, v),
		},
	};
	return new VaultSync(app as unknown as App, {} as PluginManifest);
}
test("M-5 no status bar, credentials retained until a cold read, visible conflicts", async () => {
	const p = instance();
	const token = crypto.randomUUID();
	p.loadData = async () => ({ token, connected: false });
	await p.onload();
	await vi.waitFor(() => expect(p.saveData).toHaveBeenCalled());
	expect(mock.command).toHaveBeenCalledWith(
		expect.objectContaining({ id: "sync-status" }),
	);
	const saved = vi.mocked(p.saveData).mock.calls[0]?.[0];
	expect(!!saved.secret && saved.token === token).toBe(true);
	const cold = instance();
	cold.loadData = async () => saved;
	await cold.onload();
	await vi.waitFor(() => expect(cold.saveData).toHaveBeenCalled());
	expect(vi.mocked(cold.saveData).mock.calls[0]?.[0].token === "").toBe(true);
	const update = Reflect.get(cold, "update");
	update("暂停 1", []);
	update("暂停 1", []);
	expect(
		mock.notices.mock.calls.filter((c) => String(c[0]).includes("暂停")),
	).toHaveLength(1);
});
test("editor wait stays quiet and retries on blur", async () => {
	const p = instance();
	await p.onload();
	const wake = vi.fn();
	Reflect.set(p, "loop", { wake });
	Reflect.set(p, "engine", {
		problems: { "/tab.md": "Error: 等待编辑器空闲" },
	});
	const notices = mock.notices.mock.calls.length;
	Reflect.get(p, "update")("暂停 1", []);
	expect(mock.notices.mock.calls).toHaveLength(notices);
	window.dispatchEvent(new Event("blur"));
	document.dispatchEvent(new Event("focusout"));
	expect(wake).toHaveBeenCalledTimes(2);
});
test("L-3 M-5 reject insecure or missing credentials; late registration cannot start a loop", async () => {
	const p = instance();
	await p.onload();
	const v = crypto.randomUUID();
	await expect(p.connect("https://example.invalid", v, "")).rejects.toThrow(
		"请输入注册令牌",
	);
	await expect(p.connect("http://example.invalid", v, "test")).rejects.toThrow(
		"HTTPS",
	);
	expect(mock.request).not.toHaveBeenCalled();
	let done: () => void = () => {};
	mock.request.mockImplementation(
		() =>
			new Promise((resolve) => {
				done = () =>
					resolve({
						status: 200,
						arrayBuffer: new TextEncoder().encode(
							JSON.stringify({
								device: crypto.randomUUID(),
								token: crypto.randomUUID(),
							}),
						).buffer,
					});
			}),
	);
	const first = p.connect("http://127.0.0.1", v, "test");
	const cancelled = expect(first).rejects.toThrow("停止");
	await p.connect("http://127.0.0.1", v, "test");
	expect(mock.request).toHaveBeenCalledTimes(1);
	await p.disconnect();
	done();
	await cancelled;
	expect(p.settings.connected).toBe(false);
	expect(Reflect.get(p, "loop")).toBeUndefined();
	p.onunload();
});

test("M0.1 M4 lost credential accepts only original device binding before any request", async () => {
	const plugin = instance(),
		values = new Map<string, string>();
	const adapter: Partial<DataAdapter> = {
		async exists(p) {
			return values.has(p);
		},
		async read(p) {
			return values.get(p) ?? "";
		},
		async write(p, data) {
			values.set(p, data);
		},
	};
	const url = "http://127.0.0.1",
		vault = crypto.randomUUID(),
		device = crypto.randomUUID(),
		token = crypto.randomUUID();
	const net = new Http(url, vault, token);
	const key = await sha(new TextEncoder().encode(net.root));
	const state = {
		...initial(),
		device,
		identity: vault,
		binding: await net.binding,
	};
	const j = new Index(
		adapter as DataAdapter,
		`plugin/index-${key}-`,
		device,
		true,
	);
	await new Index(adapter as DataAdapter, `plugin/index-${key}-`, device).save(
		state,
	);
	Object.assign(plugin.app.vault, { adapter });
	Reflect.set(plugin, "manifest", { dir: "plugin" });
	plugin.loadData = async () => ({
		url,
		vault,
		device,
		connected: false,
		initialized: true,
		secret: crypto.randomUUID(),
		token: "",
	});
	await plugin.onload();
	mock.request.mockClear();
	await expect(plugin.connect(url, vault, crypto.randomUUID())).rejects.toThrow(
		"绑定不匹配",
	);
	expect(plugin.settings.connected).toBe(false);
	await plugin.connect(url, vault, token);
	plugin.onunload();
	expect(mock.request).not.toHaveBeenCalled();
	expect(plugin.settings.device).toBe(device);
	expect(plugin.settings.token === token).toBe(true);
	expect((await j.load())?.device).toBe(device);
});
