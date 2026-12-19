/** Lossless display handling for a single declared answer. No arithmetic, unit or spelling conversions. */
import { normalizeChoiceLabel, normalizeWidthTrim } from "./normalization.ts";
import type { BlindQuestion } from "./types.ts";

const PAIRS = [
	["**", "**"],
	["__", "__"],
	["`", "`"],
	["$$", "$$"],
	["$", "$"],
	["\\[", "\\]"],
	["\\(", "\\)"],
	["<b>", "</b>"],
	["<strong>", "</strong>"],
	["<em>", "</em>"],
	["<code>", "</code>"],
] as const;

function balancedBraces(text: string): boolean {
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\\") {
			i++;
			continue;
		}
		if (text[i] === "{") depth++;
		if (text[i] === "}" && --depth < 0) return false;
	}
	return depth === 0;
}

/** Strip a wrapper only if its first matching close consumes the whole value. */
export function displayValue(raw: string): string | null {
	let value = raw.trim();
	for (let depth = 0; depth < 12; depth++) {
		const pair = PAIRS.find(([open]) => value.startsWith(open));
		if (pair) {
			const [open, close] = pair;
			if (value.indexOf(close, open.length) !== value.length - close.length || !value.endsWith(close)) return null;
			value = value.slice(open.length, -close.length).trim();
			continue;
		}
		const boxed = /^\\(?:boxed|fbox|textbf)\s*\{([\s\S]*)\}$/u.exec(value);
		if (boxed) {
			if (!balancedBraces(boxed[1])) return null;
			value = boxed[1].trim();
			continue;
		}
		if (/^\\displaystyle\b/u.test(value)) {
			value = value.slice("\\displaystyle".length).trim();
			continue;
		}
		if (!value || !balancedBraces(value) || /(?:\\(?:boxed|fbox|textbf)\b|\\[[\]()]|\$|`|\*\*|__)/u.test(value))
			return null;
		return value;
	}
	return null;
}

/** Only split explicit lists when the blind stem itself supplies multiple blank positions. */
export function blankCount(question: BlindQuestion): number {
	return [...question.question.matchAll(/(?:\\?_{2,}|＿{2,}|\(\s*\)|（\s*）)/gu)].length;
}

/** Commas in ordered pairs, intervals and TeX groups belong to the value. */
function splitBlanks(text: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\\") {
			i++;
			continue;
		}
		if ("([{（【".includes(text[i])) depth++;
		if (")]}）】".includes(text[i])) depth--;
		if (depth === 0 && "、；;，,".includes(text[i])) {
			parts.push(text.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(text.slice(start));
	return parts;
}

export function literalFillValues(question: BlindQuestion, payload: string): string[] | null {
	const count = blankCount(question);
	const parts = count > 1 ? splitBlanks(payload) : [payload];
	if (parts.length !== Math.max(1, count)) return null;
	const values: string[] = [];
	for (const [index, part] of parts.entries()) {
		const numbered = /^第\s*([一二三四五六七八九十\d]+)\s*(?:个)?空\s*(?:为|是|[：:])\s*(.+)$/u.exec(part.trim());
		if (numbered && numbered[1] !== String(index + 1) && numbered[1] !== "一二三四五六七八九十"[index]) return null;
		const value = displayValue(numbered ? numbered[2] : part);
		if (!value || value.length > 200 || /[。！？!?；;，、：:\r\n]|^[\s#_*.-]+$|[+\-*/^=\\]$/u.test(value))
			return null;
		if (
			/(?:答案|推导|计算|表示|分别|依次|过程|得到|题意|因为|所以|因此|解释|解析|说明|理由|假设|如果|错误|有误|结果|详见|不正确|应该|单位是|应为|如下|填入|可得|可以|是指|\\(?:d?frac|tfrac|sqrt)\s*$)/u.test(
				value,
			)
		)
			return null;
		if (/[=＝]/u.test(value) || /^[[{]/u.test(value) || /(?:\d\s*[和与及]\s*[-+]?\d|(?:和|与|及|以及)$)/u.test(value))
			return null;
		// An unwrapped sentence or another expression following a value is not a single literal.
		if (
			/[\u4e00-\u9fff]/u.test(value) &&
			!/^(?:[\u4e00-\u9fff]{1,16}|[-+−\d.]+\s*[\u4e00-\u9fff]{1,5})$/u.test(value)
		)
			return null;
		if (/\\(?:d?frac|tfrac)\s*\{[^{}]*\}(?!\s*\{)/u.test(value)) return null;
		values.push(value);
	}
	return values;
}

/**
 * Preserve multi-blank order when each value is separately displayed. Ordinary parentheses are
 * meaningful unless the blind question itself uses parenthesized placeholders for this reply.
 */
export function displayedBlankList(question: BlindQuestion, payload: string): readonly string[] | null {
	const count = blankCount(question);
	if (count < 2 || count > 16) return null;
	const parts = payload.split(/\s*(?:以及|和|与|、|；|;)\s*/u);
	if (parts.length !== count || parts.some((value) => !value)) return null;
	const placeholders = question.question.match(
		/[（(]\s*(?:数值|数字|答案|填空值|值)(?:[一二三四五六七八九十\d]+)?\s*[）)]/gu,
	);
	if (placeholders?.length === count) {
		const values = parts.map((part) => {
			const partText = displayValue(part);
			const match = partText && /^(?:（([^（）]+)）|\(([^()]+)\))$/u.exec(partText);
			if (!match) return null;
			const raw = (match[1] ?? match[2]).trim();
			return /^[+\-−]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(normalizeWidthTrim(raw)) ? raw : null;
		});
		if (values.every((v): v is string => v !== null)) return values;
	}
	if (!parts.every((part) => /^(?:\*\*|__|\$|\\\[|\\\(|\\boxed\{)/u.test(part) && displayValue(part) !== null))
		return null;
	return literalFillValues(question, parts.join("、"));
}

/** Consume the entire declared key list. Neither an unknown key nor a dangling connector may be dropped. */
export function literalChoiceKeys(question: BlindQuestion, raw: string): string[] | null {
	const text = normalizeWidthTrim(raw)
		.replace(/^(?:选择|选(?!项))\s*/u, "")
		.replace(/^["“]([A-Z,、\s]+)["”]$/u, "$1")
		.replace(/\(\s*共[一二两三四五六七八九十\d]+项\s*\)$/u, "")
		.trim();
	const decorated = displayValue(text) ?? text;
	const list = decorated
		.replace(/^\\(?:text|mathrm|mathbf)\{([A-Z](?:[、, ]*[A-Z])*)\}$/iu, "$1")
		.replace(/^(?:选项|options?\b)\s*/iu, "")
		.replace(/\s*(?:项|选项)$/u, "");
	const parts = list
		.replace(/(?:选项|options?\b)\s*(?=[A-Z](?:$|[、,和与及\s]))/giu, "")
		.split(/(?:\s*(?:、|,|以及|和|与|及|&|\band\b)\s*|\s+(?=[A-Za-z](?:\s|$)))/iu);
	const keys = new Set<string>();
	for (const part of parts) {
		const label = displayValue(
			part
				.trim()
				.replace(/^(?:选项|options?\b)\s*/iu, "")
				.replace(/(?:项|选项)$/u, ""),
		);
		if (!label || !/^(?:[A-Za-z]|[A-Z]{2,})$/u.test(label)) return null;
		for (const key of normalizeChoiceLabel(label)) {
			if (!Object.hasOwn(question.choices, key)) return null;
			keys.add(key);
		}
	}
	if (question.question_type === "single_choice" && keys.size !== 1) return null;
	return keys.size ? [...keys].sort() : null;
}
