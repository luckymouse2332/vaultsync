// Standalone cross-platform check; send only the generated test bundle to Docker.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
const code = `
import {Disk,bytes} from "./tests/simulation/client"
import {Engine} from "./packages/sync-core/src"
import {mkdtemp,rm,readdir,writeFile,readFile,rename,unlink} from "node:fs/promises"
import {join} from "node:path"
import {tmpdir} from "node:os"
import {sha} from "./packages/protocol/src"
import assert from "node:assert/strict"
const dir=await mkdtemp(join(tmpdir(),"vs-vol-"))
try{
const p=name=>join(dir,name)
const events=[],data=bytes("content"),hash=await sha(data)
const net={changes:async after=>events.slice(after),get:async()=>data,submit:async()=>{throw Error("unexpected echo")}}
const event=(file,path)=>{const rev=crypto.randomUUID();events.push({file,path,rev,hash,op:crypto.randomUUID(),seq:events.length+1,base:events.findLast(e=>e.file===file)?.rev??null,v:1,device:"peer"})}
class Physical extends Disk{
 async read(path){try{return new Uint8Array(await readFile(p(path)))}catch(err){if(err.code==="ENOENT")return null;throw err}}
 async list(){return readdir(dir)}
 async replace(path,expected,body){const old=await this.read(path);assert.equal(old?await sha(old):null,expected);if(body)await writeFile(p(path),body,{flag:"wx"});else await unlink(p(path))}
 async move(from,to,h){assert.equal(await sha(await this.read(from)),h);assert.equal(await this.read(to),null);await rename(p(from),p(to))}
}
const disk=new Physical()
const sync=async()=>{const engine=new Engine(disk,disk,net);assert.deepEqual(await engine.sync(),[]);assert.deepEqual(engine.problems,{})}
event("F","Note.md");event("G","other.md");await sync()
const sensitive=!(await disk.read("note.md"))
if(process.platform==="linux")assert.equal(sensitive,true)
event("F","note.md");await sync()
event("F","tmp.md");event("G","note.md");event("F","other.md")
await sync();await sync()
assert.deepEqual((await disk.list()).sort(),["note.md","other.md"])
assert.equal((await disk.load()).base.F.path,"other.md")
assert.equal((await disk.load()).base.G.path,"note.md")
for(const path of await disk.list())assert.equal(await sha(await disk.read(path)),hash)
console.log(process.platform,"case-sensitive",sensitive,"case rename and equal-content cycle OK")
}finally{await rm(dir,{recursive:true,force:true})}
`;
const result = await build({
	bundle: true,
	write: false,
	stdin: { contents: code, resolveDir: process.cwd() },
	format: "esm",
	platform: "node",
});
const linux = process.argv.includes("--linux");
const args = ["--input-type=module"];
execFileSync(
	linux ? "docker" : process.execPath,
	linux
		? [
				"run",
				"--rm",
				"--network",
				"none",
				"--read-only",
				"--tmpfs",
				"/tmp",
				"-i",
				"node:24-bookworm-slim",
				"node",
				...args,
			]
		: args,
	{
		input: result.outputFiles[0].contents,
		stdio: ["pipe", "inherit", "inherit"],
	},
);
