/** Deterministic hashing, canonical JSON, width conversion and label helpers. */

import { createHash } from "node:crypto";

export function sha256Hex(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) =>
		typeof item === "object" && item !== null && !Array.isArray(item)
			? Object.fromEntries(
					Object.entries(item).sort(([left], [right]) => (left < right ? -1 : Number(left > right))),
				)
			: item,
	);
}

/** Targeted width conversion: U+FF01..U+FF5E to ASCII and U+3000 to space. Never NFKC. */
export function toAsciiWidth(value: string): string {
	let result = "";
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code >= 0xff01 && code <= 0xff5e) result += String.fromCharCode(code - 0xfee0);
		else if (code === 0x3000) result += " ";
		else result += value[index];
	}
	return result;
}

export function normalizeWidthTrim(value: string): string {
	return toAsciiWidth(value).trim();
}

/** Choice labels use targeted width conversion, trim and ASCII uppercase only. */
export function normalizeChoiceLabel(value: string): string {
	const converted = normalizeWidthTrim(value);
	let result = "";
	for (let index = 0; index < converted.length; index++) {
		const code = converted.charCodeAt(index);
		result += code >= 0x61 && code <= 0x7a ? String.fromCharCode(code - 0x20) : converted[index];
	}
	return result;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeUrlForLog(url: string): string {
	try {
		const parsed = new URL(url);
		parsed.username = "";
		parsed.password = "";
		parsed.search = "";
		parsed.hash = "";
		return parsed.href;
	} catch {
		return "<invalid-url>";
	}
}

export function safeFileToken(value: string): string {
	const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
	return cleaned.length > 0 ? cleaned : "unnamed";
}

export function average(sum: number, count: number): number | null {
	return count === 0 ? null : sum / count;
}
