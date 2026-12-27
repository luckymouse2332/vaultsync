import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
const dir = "dist/vaultsync";
await mkdir(dir, { recursive: true });
await build({
	entryPoints: ["apps/obsidian-plugin/src/index.ts"],
	outfile: `${dir}/main.js`,
	platform: "browser",
	format: "cjs",
	bundle: true,
	target: "es2022",
	external: ["obsidian"],
	legalComments: "inline",
});
await copyFile("apps/obsidian-plugin/manifest.json", `${dir}/manifest.json`);
