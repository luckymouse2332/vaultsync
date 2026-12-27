export const MAX = 16 * 1024 * 1024;
export interface Op {
	v: 1;
	op: string;
	file: string;
	path: string;
	hash: string | null;
	base: string | null;
}
export interface Revision extends Op {
	group?: { id: string; index: number; size: number };
	seq: number;
	rev: string;
	device: string;
}
export function validPath(path: string) {
	const size = (p: string) => new TextEncoder().encode(p).length;
	return (
		!/[\uD800-\uDFFF]/u.test(path) &&
		path.normalize("NFC") === path &&
		size(path) <= 1024 &&
		path.split("/").every((p) => {
			const stem = p.split(".")[0]?.trimEnd() ?? "";
			return (
				!!p &&
				size(p) <= 255 &&
				!p.startsWith(".") &&
				!/[ .]$/u.test(p) &&
				!/[\\:*?"<>|\p{Cc}]/u.test(p) &&
				!/^(CON|AUX|PRN|NUL|CONIN\$|CONOUT\$|(?:LPT|COM)[0-9¹²³])$/i.test(stem)
			);
		})
	);
}
export function isId(s: unknown): s is string {
	return (
		typeof s === "string" &&
		/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s)
	);
}
export const pathKey = (path: string) => path.normalize("NFC").toLowerCase();
export function revision(data: unknown) {
	return parseRevision(data, false);
}
export function historyRevision(data: unknown) {
	return parseRevision(data, true);
}
function parseRevision(data: unknown, legacy: boolean): Revision {
	const e = data as Revision;
	if (
		e?.v !== 1 ||
		!isId(e.op) ||
		!isId(e.file) ||
		!isId(e.rev) ||
		!isId(e.device) ||
		!(e.base === null || isId(e.base)) ||
		!(
			e.hash === null ||
			(typeof e.hash === "string" && /^[0-9a-f]{64}$/.test(e.hash))
		) ||
		!Number.isSafeInteger(e.seq) ||
		e.seq < 1 ||
		typeof e.path !== "string" ||
		(!validPath(e.path) &&
			!(
				legacy &&
				e.path.includes("\uFEFF") &&
				validPath(e.path.replaceAll("\uFEFF", "x"))
			)) ||
		(e.group !== undefined &&
			(!isId(e.group?.id) ||
				!Number.isInteger(e.group.size) ||
				e.group.size < 2 ||
				e.group.size > 64 ||
				!Number.isInteger(e.group.index) ||
				e.group.index < 0 ||
				e.group.index >= e.group.size))
	)
		throw Error("Invalid revision");
	return e;
}
export async function sha(bytes: Uint8Array) {
	const d = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
	return Array.from(new Uint8Array(d), (x) =>
		x.toString(16).padStart(2, "0"),
	).join("");
}
