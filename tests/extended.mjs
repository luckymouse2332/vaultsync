import { spawnSync } from "node:child_process";
// Keep the complete suite in the milestone run, including the cold-process probe.
const result = spawnSync(
	process.execPath,
	["node_modules/vitest/vitest.mjs", "run", "--reporter=dot"],
	{
		stdio: "inherit",
		env: { ...process.env, VAULTSYNC_SEEDS: "1000" },
		windowsHide: true,
	},
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
