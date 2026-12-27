import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, rm, readFile } from "node:fs/promises";
import { test, expect } from "vitest";

test("I9 cold process exit at journal, payload, checkpoint and pointer boundaries", async () => {
	const root = await mkdtemp(join(tmpdir(), "vs-restart-"));
	const runner = join(root, "probe.mjs");
	try {
		await build({
			bundle: true,
			platform: "node",
			format: "esm",
			outfile: runner,
			stdin: {
				resolveDir: process.cwd(),
				loader: "ts",
				contents: `
 import {Index} from "./apps/obsidian-plugin/src/journal"
 import {initial} from "./packages/sync-core/src"
 import {sha} from "./packages/protocol/src"
 import {writeFile,readFile,access} from "node:fs/promises"
 const cut=Number(process.argv[2])
 let events=0
 const stop=()=>{if(++events===cut)process.exit(83)}
 async function write(p,data){
 stop()
 if(++events===cut){await writeFile(p,data.slice(0,Math.floor(data.length/2)));process.exit(83)}
 await writeFile(p,data);stop()
 }
 const io={write,writeBinary:(p,data)=>write(p,new Uint8Array(data)),async exists(p){try{await access(p);return true}catch{return false}},
 read:p=>readFile(p,"utf8"),async readBinary(p){return (await readFile(p)).buffer.slice(0)}}
 io.readBinary=async p=>new Uint8Array(await readFile(p)).buffer
 const j=new Index(io,"j-")
 const data=new TextEncoder().encode("original payload"),hash=await sha(data)
 if(cut===-1){
 const state=await j.load()??initial();await j.stage(hash,data);state.problems["/probe"]="progress";await j.save(state);
 if((await new Index(io,"j-").load()).problems["/probe"]!=="progress")throw Error("no progress")
 }else if(cut===0){
 try{
 const s=await j.load()
 if(!s)console.log("fresh")
 else{
 if(s.queue.f.blob!==hash||await sha(await j.bytes(hash))!==hash)throw Error("lost bytes")
 console.log(s.flight?"flight":"queued")
 }
 }catch(e){if(!String(e).includes("恢复"))throw e;console.log("blocked")}
 }else{
 await writeFile("original",data)
 await j.stage(hash,data)
 const s=initial()
 s.queue.f={op:{file:"f",hash,op:"o",path:"original",v:1,base:null},blob:hash}
 await j.save(s)
 s.flight=[s.queue.f]
 await j.save(s)
 }
 `,
			},
		});
		for (let cut = 1; cut <= 24; cut++) {
			const cwd = join(root, String(cut));
			await mkdir(cwd);
			const run = (n: number) =>
				spawnSync(process.execPath, [runner, String(n)], {
					cwd,
					encoding: "utf8",
					windowsHide: true,
				});
			const crash = run(cut);
			expect(crash.status, crash.stderr).toBe(83);
			const first = run(0),
				second = run(0);
			expect(first.status, first.stderr).toBe(0);
			expect(second.status, second.stderr).toBe(0);
			expect(first.stdout).toBe(second.stdout);
			const expected = cut < 12 ? "fresh" : cut < 21 ? "queued" : "flight";
			expect(first.stdout.trim(), String(cut)).toBe(expected);
			const progress = run(-1);
			expect(progress.status, progress.stderr).toBe(0);
			expect(await readFile(join(cwd, "original"), "utf8")).toBe(
				"original payload",
			);
		}
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}, 60000);
