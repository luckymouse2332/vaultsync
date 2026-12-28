// Run only against a throwaway profile. No user vault paths are accepted.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdir,
	writeFile,
	readFile,
	mkdtemp,
	cp,
	readdir,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
const exe = process.env.OBSIDIAN_EXE;
if (!exe) throw Error("Set OBSIDIAN_EXE to the desktop executable");
const root = await mkdtemp(resolve("dist", "smoke-"));
const data = join(root, "profile"),
	vault = join(root, "vault"),
	config = join(vault, ".obsidian"),
	plugin = join(config, "plugins", "vaultsync");
const json = (p, obj) => writeFile(p, JSON.stringify(obj));
const admin = crypto.randomUUID();
const server = spawn(
	resolve(
		`target/debug/vaultsync${process.platform === "win32" ? ".exe" : ""}`,
	),
	[],
	{
		windowsHide: true,
		env: {
			...process.env,
			VAULTSYNC_ADMIN: admin,
			VAULTSYNC_ADDR: "127.0.0.1:0",
			VAULTSYNC_DB: join(root, "store.sqlite"),
		},
	},
);
let desktop;
async function until(label, fn) {
	// First launch can require a human to review Obsidian's vault trust dialog.
	const attempts = label === "upload from desktop" ? 1200 : 300;
	for (let i = 0; i < attempts; i++) {
		if (desktop.exitCode !== null)
			throw Error(`Desktop exited ${desktop.exitCode}`);
		if (await fn()) {
			console.log(label, "OK");
			return;
		}
		await sleep(300);
	}
	console.log(
		"Last observed status",
		await readFile(join(vault, ".probe"), "utf8").catch(() => "unavailable"),
	);
	throw Error(`${label} timed out`);
}
try {
	const [row] = await once(server.stdout, "data");
	const url = `http://${JSON.parse(String(row).split("\n")[0]).fields.address}`;
	server.stdout.resume();
	async function call(path, token, method = "POST", body) {
		const res = await fetch(url + path, {
			method,
			headers: { Authorization: `Bearer ${token}` },
			body,
		});
		assert.ok(res.ok, String(res.status));
		return res;
	}
	const info = await (await call("/v1/vaults", admin)).json();
	const base = `/v1/${info.vault}`;
	const device = await (await call(`${base}/devices`, info.join)).json();
	const other = await (await call(`${base}/devices`, info.join)).json();
	await mkdir(data, { recursive: true });
	await mkdir(plugin, { recursive: true });
	await cp("dist/vaultsync", plugin, { recursive: true });
	await json(join(plugin, "data.json"), {
		url,
		vault: info.vault,
		token: device.token,
		connected: true,
	});
	const probe = join(config, "plugins", "test-observer");
	await mkdir(probe, { recursive: true });
	await json(join(probe, "manifest.json"), {
		id: "test-observer",
		name: "Test observer",
		version: "1.0.0",
		minAppVersion: "1.7.2",
		description: "Isolated status observer",
		author: "Test",
	});
	await writeFile(
		join(probe, "main.js"),
		`
const {Plugin}=require("obsidian")
module.exports=class extends Plugin{
 onload(){this.registerInterval(window.setInterval(()=>{
 const file=this.app.vault.getFileByPath("editor.md")
 if(file&&!this.opening){
 this.opening=true
 const leaf=this.app.workspace.getLeaf(true)
 leaf.openFile(file).then(()=>{this.leaf=leaf;this.app.vault.adapter.write(".opened",file.path)})
 }
 if(this.leaf&&!this.editing){
 if(this.leaf.view.editor.getValue()==="refreshed")this.app.vault.adapter.write(".refreshed","yes")
 if(this.app.vault.getFileByPath("editor.md") && !this.blurred){
 this.blurred=true
 this.leaf.view.editor.blur()
 }
 this.app.vault.adapter.exists(".edit").then(go=>{
 if(!go||this.editing)return
 this.editing=true
 this.leaf.view.editor.setValue("editor version")
 this.app.vault.adapter.write(".edited",this.leaf.view.file.path)
 })
 }
 const bar=Array.from(document.querySelectorAll(".status-bar-item")).find(x=>x.textContent.startsWith("VaultSync"))
 const s=bar?.textContent||"unknown"
 if(bar && !this.statusObserver){
 this.statusObserver=new MutationObserver(()=>{
 if(bar.textContent.includes("等待复核"))this.app.vault.adapter.write(".unexpected-review","seen")
 })
 this.statusObserver.observe(bar,{childList:true,subtree:true,characterData:true})
 this.register(()=>this.statusObserver.disconnect())
 }
 if(!this.checked && s.includes("已同步") && this.app.vault.getFileByPath("test.md")){
 const docs=new Set([document,activeDocument,this.panelDoc].filter(Boolean))
 const button=Array.from(docs).flatMap(doc=>Array.from(doc.querySelectorAll("button"))).find(b=>b.textContent==="立即同步")
 const panel=button?.closest(".modal")
 if(!button && !this.requested && !this.openedPanel){
 this.panelDoc=activeDocument
 this.openedPanel=true
 bar.click()
 }
 if(button && !this.requested){
 button.click()
 this.requested=button.textContent==="同步中…"
 }else if(panel && this.requested && ["上次同步成功","远端文件","本地待提交","冲突","最近变更","test.md","已接收 1 条变更"].every(t=>panel.textContent.includes(t))){
 this.checked=true
 this.app.vault.adapter.write(".overview","ok")
 }
 }
 this.app.vault.adapter.write(".probe",s.replace(/[a-f0-9-]{18,}/gi,"[redacted]").slice(0,150))
 },500))}
}`,
	);
	await json(join(config, "community-plugins.json"), [
		"vaultsync",
		"test-observer",
	]);
	await json(join(data, "obsidian.json"), {
		vaults: { abcdef0123456789: { path: vault, ts: Date.now(), open: true } },
		updateDisabled: true,
	});
	await writeFile(join(vault, "test.md"), "desktop");
	console.log("isolated profile", root);
	function launch() {
		desktop = spawn(
			exe,
			[`--user-data-dir=${data}`, "--disable-background-networking"],
			{ env: { ...process.env, APPDATA: data, XDG_CONFIG_HOME: data } },
		);
		desktop.stdout.on("data", (s) => console.log(String(s).slice(0, 180)));
		desktop.stderr.on("data", (s) => console.log(String(s).slice(0, 180)));
	}
	launch();
	const changes = async () =>
		await (await call(`${base}/changes?after=0`, other.token, "GET")).json();
	await until("upload from desktop", async () =>
		(await changes()).some((x) => x.path === "test.md"),
	);
	const first = (await changes()).find((x) => x.path === "test.md");
	await until(
		"status overview and manual sync",
		async () =>
			(await readFile(join(vault, ".overview"), "utf8").catch(() => "")) ===
			"ok",
	);
	assert.equal(
		await (
			await call(`${base}/objects/${first.hash}`, other.token, "GET")
		).text(),
		"desktop",
	);
	const push = async (file, path, body, previous) => {
		const hash = body
			? Buffer.from(await crypto.subtle.digest("SHA-256", body)).toString("hex")
			: null;
		if (hash) await call(`${base}/objects/${hash}`, other.token, "PUT", body);
		return (
			await call(
				`${base}/ops`,
				other.token,
				"POST",
				JSON.stringify({
					file,
					path,
					hash,
					v: 1,
					base: previous,
					op: crypto.randomUUID(),
				}),
			)
		).json();
	};
	const edited = await push(
		first.file,
		first.path,
		Buffer.from("remote"),
		first.rev,
	);
	await until(
		"download to desktop",
		async () => (await readFile(join(vault, "test.md"), "utf8")) === "remote",
	);
	const bin = await push(
		crypto.randomUUID(),
		"目录/a.bin",
		Buffer.from([0, 1, 255]),
		null,
	);
	const path = join(vault, "目录", "a.bin");
	const equals = async (b) =>
		(await readFile(path).catch(() => Buffer.alloc(0))).equals(Buffer.from(b));
	await until("binary create", () => equals([0, 1, 255]));
	const next = await push(bin.file, bin.path, Buffer.from([2, 3]), bin.rev);
	await until("binary replace", () => equals([2, 3]));
	await push(bin.file, bin.path, null, next.rev);
	await until(
		"binary delete",
		async () => !(await readdir(join(vault, "目录"))).includes("a.bin"),
	);
	await sleep(1200);
	assert.equal((await changes()).length, 5);
	assert.equal((await readdir(vault)).includes(".unexpected-review"), false);
	console.log("no review status for normal remote writes OK");
	console.log("no echo OK");
	const closed = once(desktop, "exit");
	desktop.kill("SIGKILL");
	await closed;
	await push(first.file, "rename.md", Buffer.from("after restart"), edited.rev);
	await writeFile(join(vault, "offline.md"), "local while off");
	await sleep(1000);
	launch();
	await until("resume & offline upload", async () =>
		(await changes()).some((e) => e.path === "offline.md"),
	);
	await until(
		"remote move after restart",
		async () =>
			!(await readdir(vault)).includes("test.md") &&
			(await readFile(join(vault, "rename.md"), "utf8")) === "after restart",
	);
	await sleep(1200);
	assert.equal((await changes()).length, 7);
	console.log("restarted desktop converged OK");
	const editor = await push(
		crypto.randomUUID(),
		"editor.md",
		Buffer.from("initial"),
		null,
	);
	const read = async (name) =>
		readFile(join(vault, name), "utf8").catch(() => "");
	await until(
		"real Markdown tab open",
		async () => (await read(".opened")) === "editor.md",
	);
	const refresh = await push(
		editor.file,
		editor.path,
		Buffer.from("refreshed"),
		editor.rev,
	);
	await until(
		"idle tab refreshes without closing",
		async () =>
			(await read(".refreshed")) === "yes" &&
			(await read("editor.md")) === "refreshed",
	);
	await push(
		editor.file,
		"remote-name.md",
		Buffer.from("incoming"),
		refresh.rev,
	);
	await until("open tab defers remote move", async () =>
		(await read(".probe")).includes("暂停"),
	);
	assert.equal(await read("editor.md"), "refreshed");
	await writeFile(join(vault, ".edit"), "1");
	await until(
		"active editor preserves original path",
		async () =>
			(await read(".edited")) === "editor.md" &&
			(await read("editor.md")) === "editor version",
	);
	await until("conflict shown", async () =>
		(await read(".probe")).includes("冲突"),
	);
	assert.equal((await changes()).length, 10);
} finally {
	if (desktop && desktop.exitCode === null) desktop.kill();
	server.kill();
}
