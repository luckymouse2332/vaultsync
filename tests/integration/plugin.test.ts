import { expect, test, vi } from "vitest";
import type { App, PluginManifest } from "obsidian";
import VaultSync from "../../apps/obsidian-plugin/src";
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
