// Exercise the shipping image and its named volume under an ephemeral project.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
const admin = crypto.randomUUID();
const project = `vaultsync-test-${crypto.randomUUID()}`;
function compose(...args) {
	return execFileSync("docker", ["compose", "-p", project, ...args], {
		env: { ...process.env, VAULTSYNC_ADMIN: admin, VAULTSYNC_PORT: "0" },
		encoding: "utf8",
	}).trim();
}
async function ready() {
	const addr = compose("port", "server", "8787");
	assert.match(addr, /^127\.0\.0\.1:\d+$/);
	for (let n = 0; n < 40; n++) {
		const url = `http://${addr}`;
		const res = await fetch(`${url}/health`).catch(() => null);
		if (res?.ok) return url;
		await sleep(250);
	}
	throw Error("Health timeout");
}
try {
	compose("up", "--build", "-d");
	let root = await ready();
	const post = async (path, key) => {
		const r = await fetch(root + path, {
			method: "POST",
			headers: { Authorization: `Bearer ${key}` },
		});
		assert.equal(r.status, 200);
		return r.json();
	};
	const { vault, join } = await post("/v1/vaults", admin);
	const { token } = await post(`/v1/${vault}/devices`, join);
	const path = `/v1/${vault}/changes?after=0`;
	const base = `${root}/v1/${vault}`;
	const headers = { Authorization: `Bearer ${token}` };
	const body = Buffer.from("restart verification");
	const hash = Buffer.from(
		await crypto.subtle.digest("SHA-256", body),
	).toString("hex");
	assert.equal(
		(await fetch(`${base}/objects/${hash}`, { method: "PUT", headers, body }))
			.status,
		204,
	);
	const op = {
		v: 1,
		op: crypto.randomUUID(),
		file: crypto.randomUUID(),
		path: "restart.md",
		hash,
		base: null,
	};
	const saved = await fetch(`${base}/ops`, {
		method: "POST",
		headers,
		body: JSON.stringify(op),
	});
	assert.equal(saved.status, 200);
	const event = await saved.json();
	const id = compose("ps", "-q", "server");
	const start = performance.now();
	compose("stop", "-t", "10", "server");
	const elapsed = performance.now() - start;
	const exit = execFileSync(
		"docker",
		["inspect", "--format", "{{.State.ExitCode}}", id],
		{ encoding: "utf8" },
	).trim();
	assert.equal(exit, "0");
	assert.ok(elapsed < 10000);
	console.log("SIGTERM exit 0 in", Math.round(elapsed), "ms");
	compose("start", "server");
	root = await ready();
	const res = await fetch(root + path, {
		headers: { Authorization: `Bearer ${token}` },
	});
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), [event]);
	assert.equal(
		await (
			await fetch(`${root}/v1/${vault}/objects/${hash}`, { headers })
		).text(),
		body.toString(),
	);
	console.log("Compose restart, health and credential persistence OK");
} finally {
	compose("down", "--volumes");
}
