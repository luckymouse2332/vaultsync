import { test, expect } from "vitest";
import { nextGroup } from "../../packages/sync-core/src/planner";
import { seeded } from "./client";

// Exhaustive subset oracle on generated ASCII paths. No SCC, key or prefix
// functions from the implementation are used to decide if a batch can run.
function collides(a: string, b: string) {
	const x = a.toUpperCase().split("/"),
		y = b.toUpperCase().split("/");
	return x
		.slice(0, Math.min(x.length, y.length))
		.every((part, i) => part === y[i]);
}
test("M0.1 H1 planner returns an inclusion-minimal executable subset", () => {
	for (let seed = 1; seed <= 1000; seed++) {
		const random = seeded(Math.imul(seed, 7919)),
			n = 2 + (seed % 6);
		const live = new Map(
			Array.from({ length: n }, (_, i) => [String(i), `d${i}/a`]),
		);
		const targets = Array.from(
			{ length: n },
			(_, i) => `D${i}${random() < 0.5 ? "/a" : ""}`,
		);
		for (let i = n - 1; i > 0; i--) {
			const j = Math.floor(random() * (i + 1));
			[targets[i], targets[j]] = [String(targets[j]), String(targets[i])];
		}
		const items = targets
			.map((path, i) => ({
				v: 1 as const,
				file: String(i),
				path,
				base: "v",
				op: String(i),
				hash: random() < 0.15 ? null : "h",
			}))
			.filter(() => random() > 0.12);
		const valid = (mask: number) => {
			const remaining = [...live].filter(
				([owner]) => !items.some((x, i) => mask & (1 << i) && x.file === owner),
			);
			return items.every(
				(x, i) =>
					!(mask & (1 << i)) ||
					x.hash === null ||
					remaining.every(([, p]) => !collides(x.path, p)),
			);
		};
		const result = nextGroup(items, live);
		const selected = items.reduce(
			(mask, x, i) => (result.includes(x) ? mask | (1 << i) : mask),
			0,
		);
		const choices = Array.from(
			{ length: (1 << items.length) - 1 },
			(_, i) => i + 1,
		).filter(valid);
		expect(
			selected === 0
				? choices.length === 0
				: choices.includes(selected) &&
						!choices.some((x) => x !== selected && (x & selected) === x),
			`seed ${seed}`,
		).toBe(true);
	}
});
