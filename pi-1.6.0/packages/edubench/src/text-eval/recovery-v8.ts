/**
 * text-recover-v8 / v9 / v10 deterministic D-stage collector, Phase B evidence builder and V verification.
 * v8 preserves every v7-valid result verbatim and applies v8 rules only to non-valid v7 outcomes.
 * v9 keeps v7/v8 read-only compatible and revalidates fill_blank legacy-valid values before locking.
 * v10 keeps v7/v8/v9 read-only compatible: it extends terminal conclusion markers (结论/故填/正确答案为),
 * recovers derived single-blank answers and question-matched equation right-hand sides, restores
 * consistent multi-choice declarations, and exposes complete conclusion candidates for shadow Phase B.
 */

import { isPlainObject, normalizeChoiceLabel, normalizeWidthTrim, toAsciiWidth } from "./normalization.ts";
import { SUBMIT_ANSWER_TOOL_NAME } from "./prompts.ts";
import { analyzeCompletion, type RecoveryOutcome } from "./recovery.ts";
import type { BlindQuestion, ParsedCompletion } from "./types.ts";

export const RECOVERY_VERSION_V8 = "text-recover-v8" as const;
export const RECOVERY_VERSION_V9 = "text-recover-v9" as const;
export const RECOVERY_VERSION_V10 = "text-recover-v10" as const;
export const RECOVERY_VERSION_V11 = "text-recover-v11" as const;

export type V8Evidence = {
	readonly channel: "content" | "tool" | "reasoning_content" | "reasoning_conclusion" | "phase_b";
	readonly source: string;
	readonly span: { readonly start: number; readonly end: number } | null;
	readonly line: number | null;
	readonly rules: readonly string[];
	readonly excerpt: string | null;
};

export type PhaseBCandidate = {
	readonly kind: "choice" | "fill";
	readonly channel: "content" | "reasoning_content";
	readonly span: { readonly start: number; readonly end: number };
	readonly line: number | null;
	readonly fragment: string;
	readonly candidateKeys: readonly string[] | null;
	readonly candidateValues: readonly string[] | null;
	/** Set on v10 open candidates whose answers are verified directly against the anchored span. */
	readonly rule?: string;
};

export type RecoveryOutcomeV8 =
	| {
			readonly status: "valid";
			readonly prediction: readonly string[];
			readonly source: string;
			readonly rawPrediction: unknown;
			readonly recoveredFromReasoning: boolean;
			readonly channel: "content" | "tool" | "reasoning_content" | "reasoning_conclusion";
			readonly rules: readonly string[];
			readonly evidence: readonly V8Evidence[];
			readonly legacyPreserved: boolean;
	  }
	| {
			readonly status: "needs_reformat";
			readonly detail: string;
			readonly candidate: PhaseBCandidate;
			readonly evidence: readonly V8Evidence[];
	  }
	| {
			readonly status: "parse_error";
			readonly detail: string;
			readonly evidence: readonly V8Evidence[];
			readonly truncated?: boolean;
			/** v10: complete visible conclusion evidence available for shadow Phase B transcription. */
			readonly candidate?: PhaseBCandidate;
	  }
	| {
			readonly status: "invalid_format" | "missing_prediction" | "conflict" | "truncated" | "protocol_loss";
			readonly detail: string;
			readonly evidence: readonly V8Evidence[];
			readonly truncated?: boolean;
	  };

type CandidateResultV8 =
	| {
			readonly kind: "valid";
			readonly prediction: readonly string[];
			readonly raw: unknown;
			readonly rule: string;
			readonly clean: boolean;
	  }
	| { readonly kind: "invalid_format"; readonly detail: string; readonly raw?: unknown }
	| { readonly kind: "missing_prediction"; readonly detail: string }
	| { readonly kind: "parse_error"; readonly detail: string; readonly truncated?: boolean }
	| { readonly kind: "not_answer" };

type LineInfo = {
	readonly index: number;
	readonly line: string;
	readonly start: number;
	readonly end: number;
};

type Declaration = {
	readonly channel: "content" | "tool";
	readonly source: string;
	readonly span: { readonly start: number; readonly end: number } | null;
	readonly line: number | null;
	readonly rules: readonly string[];
	readonly raw: string | null;
	readonly result: CandidateResultV8;
	readonly strength: "strong" | "weak" | "malformed";
};

function splitLinesWithOffsets(text: string): readonly LineInfo[] {
	const lines: LineInfo[] = [];
	let start = 0;
	let index = 0;
	while (index <= text.length) {
		if (index === text.length || text[index] === "\n") {
			const end = index === text.length ? index : index;
			const rawLine = text.slice(start, end).replace(/\r$/u, "");
			lines.push({ index: lines.length, line: rawLine, start, end });
			if (index === text.length) break;
			start = index + 1;
		}
		index++;
	}
	return lines;
}

function lineSpan(li: LineInfo): { readonly start: number; readonly end: number } {
	return { start: li.start, end: li.end };
}

function excerptOf(text: string, span: { readonly start: number; readonly end: number } | null): string | null {
	if (span === null) return null;
	return text.slice(span.start, span.end).slice(0, 280);
}

function stripPairedWrappers(value: string): { readonly text: string; readonly wrappers: readonly string[] } {
	let text = value.trim();
	const wrappers: string[] = [];
	let changed = true;
	while (changed) {
		changed = false;
		if (text.length >= 4 && text.startsWith("**") && text.endsWith("**")) {
			text = text.slice(2, -2).trim();
			wrappers.push("bold_whole");
			changed = true;
			continue;
		}
		if (text.length >= 4 && text.startsWith("__") && text.endsWith("__")) {
			text = text.slice(2, -2).trim();
			wrappers.push("bold_whole");
			changed = true;
			continue;
		}
		if (text.length >= 2 && text.startsWith("`") && text.endsWith("`") && !text.startsWith("```")) {
			text = text.slice(1, -1).trim();
			wrappers.push("inline_code");
			changed = true;
			continue;
		}
		if (text.startsWith("```") && text.endsWith("```") && text.length > 6) {
			let inner = text.slice(3, -3).trim();
			inner = inner.replace(/^[A-Za-z0-9_-]+\s*\n/u, "");
			text = inner.trim();
			wrappers.push("code_fence");
			changed = true;
		}
	}
	return { text, wrappers };
}

function stripTrailingSentencePunctuation(value: string): string {
	let text = value.trim();
	let previous = "";
	while (text !== previous) {
		previous = text;
		text = text.replace(/[。．.!！?？;；]+$/u, "").trim();
		const bold = /^(\*\*[\s\S]*\*\*)[。．.!！?？;；]+$/u.exec(text);
		if (bold) text = bold[1].trim();
	}
	return text;
}

function unwrapWholeDecorations(value: string): { readonly text: string; readonly wrappers: readonly string[] } {
	let result = stripTrailingSentencePunctuation(value);
	const wrappers: string[] = [];
	let previous = "";
	while (result !== previous) {
		previous = result;
		const stripped = stripPairedWrappers(result);
		if (stripped.text !== result) {
			result = stripTrailingSentencePunctuation(stripped.text);
			wrappers.push(...stripped.wrappers);
		}
	}
	return { text: result, wrappers };
}

const SUBSCRIPT_MAP: Readonly<Record<string, string>> = {
	"₀": "_0",
	"₁": "_1",
	"₂": "_2",
	"₃": "_3",
	"₄": "_4",
	"₅": "_5",
	"₆": "_6",
	"₇": "_7",
	"₈": "_8",
	"₉": "_9",
	"₊": "_+",
	"₋": "_-",
	"₌": "_=",
	"₍": "_(",
	"₎": "_)",
};

const SUPERSCRIPT_MAP: Readonly<Record<string, string>> = {
	"⁰": "^0",
	"¹": "^1",
	"²": "^2",
	"³": "^3",
	"⁴": "^4",
	"⁵": "^5",
	"⁶": "^6",
	"⁷": "^7",
	"⁸": "^8",
	"⁹": "^9",
	"⁺": "^+",
	"⁻": "^-",
	"⁼": "^=",
	"⁽": "^(",
	"⁾": "^)",
};

/**
 * Display-only lossless notation normalization for option full-text matching. It maps a frozen,
 * explicit whitelist of markdown/TeX/Unicode display spellings to one canonical spelling while
 * keeping every significant symbol and digit. It is never applied to stored predictions or fill values.
 */
export function normalizeChoiceDisplayText(value: string): string {
	let text = toAsciiWidth(value).trim();
	text = stripTrailingSentencePunctuation(text);
	text = stripPairedWrappers(text).text;
	text = stripTrailingSentencePunctuation(text);
	text = text.replace(/\$([^$]*)\$/gu, "$1");
	// Unwrap only transparent text/font commands; leave unknown TeX commands untouched.
	let previous = "";
	while (text !== previous) {
		previous = text;
		text = text.replace(/\\(?:mathrm|mathbf|mathit|text|operatorname)\{([^{}]*)\}/gu, "$1");
	}
	text = text.replace(/\^\{([^{}]*)\}/gu, "^$1");
	text = text.replace(/_\{([^{}]*)\}/gu, "_$1");
	let mapped = "";
	for (const ch of text) {
		mapped += SUBSCRIPT_MAP[ch] ?? SUPERSCRIPT_MAP[ch] ?? ch;
	}
	text = mapped.replace(/\s+/gu, " ").trim();
	// A single trailing math period/space is layout only; keep internal punctuation intact.
	text = stripTrailingSentencePunctuation(text);
	return text;
}

function choiceInfo(question: BlindQuestion): {
	readonly keys: readonly string[];
	readonly normalizedToKey: ReadonlyMap<string, string>;
	readonly textToKeys: ReadonlyMap<string, readonly string[]>;
} {
	const normalizedToKey = new Map<string, string>();
	const textToKeys = new Map<string, string[]>();
	for (const [key, text] of Object.entries(question.choices)) {
		normalizedToKey.set(normalizeChoiceLabel(key), key);
		const normalizedText = normalizeChoiceDisplayText(text);
		const existing = textToKeys.get(normalizedText) ?? [];
		existing.push(key);
		textToKeys.set(normalizedText, existing);
	}
	return { keys: Object.keys(question.choices), normalizedToKey, textToKeys };
}

type JsonNode =
	| { readonly kind: "string"; readonly value: string }
	| { readonly kind: "number"; readonly lexeme: string }
	| { readonly kind: "boolean"; readonly value: boolean }
	| { readonly kind: "null" }
	| { readonly kind: "array"; readonly items: readonly JsonNode[] }
	| { readonly kind: "object"; readonly entries: readonly (readonly [string, JsonNode])[] };

function parseLenientJson(
	text: string,
):
	| { readonly ok: true; readonly node: JsonNode; readonly end: number }
	| { readonly ok: false; readonly detail: string } {
	let index = 0;
	const length = text.length;
	const ws = (): void => {
		while (index < length && /[ \t\r\n]/u.test(text[index])) index++;
	};
	const parseString = (): string | null => {
		if (text[index] !== '"') return null;
		index++;
		let out = "";
		while (index < length) {
			const ch = text[index];
			if (ch === '"') {
				index++;
				return out;
			}
			if (ch === "\\") {
				const next = text[index + 1];
				if (next === undefined) return null;
				if (next === "u") {
					const hex = text.slice(index + 2, index + 6);
					if (!/^[0-9a-fA-F]{4}$/u.test(hex)) return null;
					out += String.fromCharCode(Number.parseInt(hex, 16));
					index += 6;
					continue;
				}
				const escapes: Record<string, string> = {
					'"': '"',
					"\\": "\\",
					"/": "/",
					b: "\b",
					f: "\f",
					n: "\n",
					r: "\r",
					t: "\t",
				};
				if (next in escapes) {
					out += escapes[next];
					index += 2;
					continue;
				}
				// TeX control words inside model JSON strings: preserve the backslash and word verbatim.
				if (/[A-Za-z]/u.test(next)) {
					out += `\\${next}`;
					index += 2;
					continue;
				}
				return null;
			}
			out += ch;
			index++;
		}
		return null;
	};
	const parseValue = (depth: number): JsonNode | null => {
		if (depth > 24) return null;
		ws();
		if (index >= length) return null;
		const ch = text[index];
		if (ch === '"') {
			const value = parseString();
			return value === null ? null : { kind: "string", value };
		}
		if (ch === "[") {
			index++;
			ws();
			const items: JsonNode[] = [];
			if (text[index] === "]") {
				index++;
				return { kind: "array", items };
			}
			while (index < length) {
				const item = parseValue(depth + 1);
				if (!item) return null;
				items.push(item);
				ws();
				if (text[index] === ",") {
					index++;
					ws();
					continue;
				}
				if (text[index] === "]") {
					index++;
					return { kind: "array", items };
				}
				return null;
			}
			return null;
		}
		if (ch === "{") {
			index++;
			ws();
			const entries: [string, JsonNode][] = [];
			if (text[index] === "}") {
				index++;
				return { kind: "object", entries };
			}
			while (index < length) {
				ws();
				const key = parseString();
				if (key === null) return null;
				ws();
				if (text[index] !== ":") return null;
				index++;
				const value = parseValue(depth + 1);
				if (!value) return null;
				entries.push([key, value]);
				ws();
				if (text[index] === ",") {
					index++;
					continue;
				}
				if (text[index] === "}") {
					index++;
					return { kind: "object", entries };
				}
				return null;
			}
			return null;
		}
		if (text.startsWith("true", index)) {
			index += 4;
			return { kind: "boolean", value: true };
		}
		if (text.startsWith("false", index)) {
			index += 5;
			return { kind: "boolean", value: false };
		}
		if (text.startsWith("null", index)) {
			index += 4;
			return { kind: "null" };
		}
		const numberMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(text.slice(index));
		if (numberMatch) {
			index += numberMatch[0].length;
			return { kind: "number", lexeme: numberMatch[0] };
		}
		return null;
	};
	const node = parseValue(0);
	if (!node) return { ok: false, detail: "malformed JSON prediction payload" };
	ws();
	return { ok: true, node, end: index };
}

function nodeToScalarString(
	node: JsonNode,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly detail: string } {
	if (node.kind === "string") return { ok: true, value: node.value };
	if (node.kind === "number") return { ok: true, value: node.lexeme };
	return { ok: false, detail: "prediction entries must be strings or numeric lexemes" };
}

function extractNodeArrays(
	node: JsonNode,
):
	| { readonly ok: true; readonly arrays: readonly (readonly string[])[] }
	| { readonly ok: false; readonly detail: string } {
	if (node.kind === "array") {
		const values: string[] = [];
		for (const item of node.items) {
			const scalar = nodeToScalarString(item);
			if (!scalar.ok) return scalar;
			values.push(scalar.value);
		}
		return { ok: true, arrays: [values] };
	}
	if (node.kind === "object") {
		const wanted = node.entries.filter(([key]) => key === "prediction" || key === "answers");
		if (wanted.length !== 1)
			return { ok: false, detail: "JSON object must contain exactly one prediction/answers array" };
		const value = wanted[0][1];
		if (value.kind !== "array") return { ok: false, detail: "prediction/answers must be an array" };
		const values: string[] = [];
		for (const item of value.items) {
			const scalar = nodeToScalarString(item);
			if (!scalar.ok) return scalar;
			values.push(scalar.value);
		}
		return { ok: true, arrays: [values] };
	}
	return { ok: false, detail: "JSON prediction must be an array or wrapper object" };
}

function isAbstentionText(value: string): boolean {
	const normalized = normalizeWidthTrim(value);
	return /^(?:(?:我\s*)?(?:无法确定(?:答案)?|不能确定(?:答案)?|不知道(?:答案)?|不确定(?:答案)?|无法给出(?:答案)?|不能给出(?:答案)?|无法作答|无法判断|不会做|不能作答)|i\s*(?:don['’]?t|do not)\s*know(?:\s+the\s+answer)?|i\s*(?:can["’']?t|cannot)\s*(?:determine|answer)(?:\s+it)?|unable\s+to\s+(?:determine|answer)|UNDETERMINED)[。.!！?？\s]*$/iu.test(
		normalized,
	);
}

function splitKeysFromTokens(
	question: BlindQuestion,
	payload: string,
	allowConnectors: boolean,
): readonly string[] | null {
	const info = choiceInfo(question);
	let cleaned = unwrapWholeDecorations(payload).text;
	cleaned = cleaned.replace(/^(?:选项|option|choice)\s*/iu, "").trim();
	if (cleaned.length === 0) return null;
	const compact = cleaned.replace(/[\s、,，;；/|&]+/gu, "");
	const compactLabel = normalizeChoiceLabel(compact);
	if (/^[A-Z]+$/u.test(compactLabel) && compactLabel.length >= 1) {
		const keys: string[] = [];
		let all = true;
		for (const ch of compactLabel) {
			const key = info.normalizedToKey.get(ch);
			if (!key) {
				all = false;
				break;
			}
			keys.push(key);
		}
		if (all) return [...new Set(keys)];
	}
	const directText = info.textToKeys.get(normalizeChoiceDisplayText(cleaned));
	if (directText && directText.length === 1) return [...directText];
	if (!allowConnectors) return null;
	const tokens = cleaned
		.split(/\s*(?:、|,|，|;|；|\/|\||&|\s+(?:和|与|及|以及|and)\s+|\s*(?:和|与|及|以及)\s*)\s*/iu)
		.map((token) => token.trim())
		.filter((token) => token.length > 0);
	if (tokens.length <= 1) return null;
	const keys: string[] = [];
	for (const token of tokens) {
		const resolved = splitKeysFromTokens(question, token, false);
		if (!resolved || resolved.length !== 1) return null;
		keys.push(resolved[0]);
	}
	return [...new Set(keys)];
}

function parseDisplayOptionPrefix(
	question: BlindQuestion,
	payload: string,
): { readonly key: string; readonly clean: boolean } | { readonly invalid: string } | null {
	const info = choiceInfo(question);
	const normalizedPayload = normalizeChoiceDisplayText(payload);
	if (normalizedPayload.length === 0) return null;
	const exact = info.textToKeys.get(normalizedPayload);
	if (exact && exact.length === 1) return { key: exact[0], clean: true };
	if (exact && exact.length > 1) return { invalid: "option text maps to multiple keys" };
	// Only accept a strict full-option-text prefix when what follows is clearly an explanation tail.
	for (const [key, text] of Object.entries(question.choices)) {
		const normalizedText = normalizeChoiceDisplayText(text);
		if (normalizedText.length < 2 || !normalizedPayload.startsWith(normalizedText)) continue;
		const rest = normalizedPayload.slice(normalizedText.length);
		if (rest.length > 0 && /^[\s:：,，。.;；、)）]/u.test(rest)) return { key, clean: false };
	}
	return null;
}

function parseChoicePayload(question: BlindQuestion, rawPayload: string): CandidateResultV8 {
	const unwrapped = unwrapWholeDecorations(rawPayload);
	const payload = unwrapped.text;
	if (payload.length === 0) return { kind: "missing_prediction", detail: "empty declaration payload" };
	if (isAbstentionText(payload)) return { kind: "missing_prediction", detail: "explicit abstention" };
	const info = choiceInfo(question);
	const prefixed = /^(?:选项|Option|choice|answer)?\s*([A-Za-z])\s*[)）]?\s*$/iu.exec(toAsciiWidth(payload));
	if (prefixed) {
		const key = info.normalizedToKey.get(normalizeChoiceLabel(prefixed[1]));
		if (key) return { kind: "valid", prediction: [key], raw: rawPayload, rule: "direct_label", clean: true };
	}
	if (payload.startsWith("[") || payload.startsWith("{")) {
		const parsed = parseLenientJson(payload);
		if (!parsed.ok) {
			const truncated = /\[|\{/u.test(payload) && !/\]|\}/u.test(payload);
			return {
				kind: parsed.detail.includes("malformed")
					? truncated
						? "parse_error"
						: "invalid_format"
					: "invalid_format",
				detail: parsed.detail,
				truncated,
			} as CandidateResultV8;
		}
		const remainder = payload.slice(parsed.end).trim();
		if (remainder.length > 0 && !/^[。.!！\s]*$/u.test(remainder)) {
			return { kind: "invalid_format", detail: "trailing text after JSON prediction", raw: rawPayload };
		}
		const arrays = extractNodeArrays(parsed.node);
		if (!arrays.ok) return { kind: "invalid_format", detail: arrays.detail, raw: rawPayload };
		let combined: string[] = [];
		for (const values of arrays.arrays) {
			if (values.length === 0) return { kind: "missing_prediction", detail: "empty prediction array" };
			for (const value of values) {
				if (isAbstentionText(value)) return { kind: "missing_prediction", detail: "explicit abstention" };
				const entry = parseChoicePayload(question, value);
				if (entry.kind !== "valid") return entry;
				combined.push(...entry.prediction);
			}
		}
		if (combined.length === 0) return { kind: "missing_prediction", detail: "empty prediction array" };
		combined = [...new Set(combined)];
		if (question.question_type === "single_choice" && combined.length !== 1) {
			return { kind: "invalid_format", detail: "single_choice requires exactly one option key", raw: rawPayload };
		}
		return {
			kind: "valid",
			prediction: question.question_type === "multiple_choice" ? combined.sort() : combined,
			raw: rawPayload,
			rule: "json_prediction",
			clean: true,
		};
	}
	// Direct key label and compact multi-key syntax.
	const directLabel = info.normalizedToKey.get(normalizeChoiceLabel(payload));
	if (directLabel)
		return { kind: "valid", prediction: [directLabel], raw: rawPayload, rule: "direct_label", clean: true };
	// Explicit labelled option full-text "C. MgCl2" / "D、..." / "C: ...".
	const labelled = /^([A-Za-z0-9０-９Ａ-Ｚａ-ｚ]{1,8})\s*[.、．:：)）]\s*(.+)$/su.exec(toAsciiWidth(payload).trim());
	if (labelled) {
		const key = info.normalizedToKey.get(normalizeChoiceLabel(labelled[1]));
		if (key) {
			const actual = normalizeChoiceDisplayText(labelled[2]);
			const expected = normalizeChoiceDisplayText(question.choices[key]);
			if (actual === expected) {
				return {
					kind: "valid",
					prediction: [key],
					raw: rawPayload,
					rule: "labelled_option_text_match",
					clean: true,
				};
			}
			if (expected.length >= 2 && actual.startsWith(expected)) {
				const rest = actual.slice(expected.length);
				if (rest.length > 0 && /^[\s:：,，。.;；、)）]/u.test(rest)) {
					return {
						kind: "valid",
						prediction: [key],
						raw: rawPayload,
						rule: "labelled_option_text_explanation_mention",
						clean: false,
					};
				}
			}
			return { kind: "invalid_format", detail: `option text does not match label ${key}`, raw: rawPayload };
		}
	}
	const prefix = parseDisplayOptionPrefix(question, payload);
	if (prefix && "key" in prefix) {
		return {
			kind: "valid",
			prediction: [prefix.key],
			raw: rawPayload,
			rule: prefix.clean ? "option_text_match" : "option_text_explanation_mention",
			clean: prefix.clean,
		};
	}
	if (prefix && "invalid" in prefix) return { kind: "invalid_format", detail: prefix.invalid, raw: rawPayload };
	const keys = splitKeysFromTokens(question, payload, true);
	if (keys && keys.length > 0) {
		if (question.question_type === "single_choice" && keys.length !== 1) {
			return { kind: "invalid_format", detail: "single_choice requires exactly one option key", raw: rawPayload };
		}
		return {
			kind: "valid",
			prediction: question.question_type === "multiple_choice" ? [...new Set(keys)].sort() : keys,
			raw: rawPayload,
			rule: "choice_key_tokens",
			clean: true,
		};
	}
	// Prose answer phrase embedded directly in a marker payload, e.g. "答案：应选 B".
	const prose = /^(?:应选|选择|选|本题选(?:择)?|正确选项(?:是|为)?|答案为|答案是)\s*[:：]?\s*(.+)$/u.exec(payload);
	if (prose) {
		const inner = parseChoicePayload(question, prose[1] ?? "");
		if (inner.kind === "valid" || inner.kind === "invalid_format" || inner.kind === "missing_prediction")
			return inner;
	}
	return { kind: "not_answer" };
}

function classifyChoiceArrayV8(question: BlindQuestion, values: readonly unknown[]): CandidateResultV8 {
	if (values.length === 0) return { kind: "invalid_format", detail: "empty prediction array", raw: values };
	const keys: string[] = [];
	let blankCount = 0;
	for (const value of values) {
		if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) {
			return {
				kind: "invalid_format",
				detail: "prediction entries must be strings or numeric lexemes",
				raw: values,
			};
		}
		const entry = typeof value === "number" ? String(value) : value;
		if (normalizeWidthTrim(entry).length === 0) {
			blankCount++;
			continue;
		}
		if (isAbstentionText(entry)) return { kind: "missing_prediction", detail: "explicit abstention" };
		const parsed = parseChoicePayload(question, entry);
		if (parsed.kind === "valid") {
			if (!parsed.clean) {
				// Tool/array entries require exact values, not option explanations.
				return { kind: "invalid_format", detail: "prediction entry contains explanatory text", raw: values };
			}
			keys.push(...parsed.prediction);
		} else if (
			parsed.kind === "invalid_format" ||
			parsed.kind === "missing_prediction" ||
			parsed.kind === "parse_error"
		) {
			return parsed;
		} else {
			return { kind: "invalid_format", detail: "unknown option key", raw: values };
		}
	}
	if (blankCount === values.length) return { kind: "missing_prediction", detail: "all prediction entries are blank" };
	if (blankCount > 0) return { kind: "invalid_format", detail: "blank entry mixed with answer values", raw: values };
	const unique = [...new Set(keys)];
	if (question.question_type === "single_choice") {
		if (unique.length !== 1)
			return { kind: "invalid_format", detail: "single_choice requires exactly one option key", raw: values };
		return { kind: "valid", prediction: [unique[0]], raw: values, rule: "tool_or_array_key", clean: true };
	}
	if (unique.length === 0) return { kind: "invalid_format", detail: "empty prediction", raw: values };
	return { kind: "valid", prediction: unique.sort(), raw: values, rule: "tool_or_array_key", clean: true };
}

function classifyFillValuesV8(values: readonly unknown[]): CandidateResultV8 {
	if (values.length === 0) return { kind: "invalid_format", detail: "empty fill prediction array", raw: values };
	const normalized: string[] = [];
	let blankCount = 0;
	for (const value of values) {
		if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) {
			return {
				kind: "invalid_format",
				detail: "prediction entries must be strings or numeric lexemes",
				raw: values,
			};
		}
		const text = typeof value === "number" ? String(value) : value;
		if (isAbstentionText(text)) return { kind: "missing_prediction", detail: "explicit abstention" };
		if (normalizeWidthTrim(text).length === 0) blankCount++;
		normalized.push(text);
	}
	if (blankCount === normalized.length)
		return { kind: "missing_prediction", detail: "all prediction entries are blank" };
	if (blankCount > 0) return { kind: "invalid_format", detail: "blank entry mixed with answer values", raw: values };
	return { kind: "valid", prediction: normalized, raw: values, rule: "fill_values", clean: true };
}

function parseFillPayload(rawPayload: string): CandidateResultV8 {
	const unwrapped = unwrapWholeDecorations(rawPayload);
	const payload = unwrapped.text;
	if (payload.length === 0) return { kind: "missing_prediction", detail: "empty declaration payload" };
	if (isAbstentionText(payload)) return { kind: "missing_prediction", detail: "explicit abstention" };
	if (payload.startsWith("[")) {
		const parsed = parseLenientJson(payload);
		if (!parsed.ok) {
			const closed = payload.includes("]");
			return {
				kind: closed ? "invalid_format" : "parse_error",
				detail: parsed.detail,
				...(closed ? {} : { truncated: true }),
			} as CandidateResultV8;
		}
		const remainder = payload.slice(parsed.end).trim();
		if (remainder.length > 0 && !/^[。.!！\s]*$/u.test(remainder)) {
			return { kind: "invalid_format", detail: "trailing text after JSON fill prediction", raw: rawPayload };
		}
		if (parsed.node.kind !== "array")
			return { kind: "invalid_format", detail: "fill prediction must be a JSON array", raw: rawPayload };
		const values: unknown[] = [];
		for (const item of parsed.node.items) {
			const scalar = nodeToScalarString(item);
			if (!scalar.ok) return { kind: "invalid_format", detail: scalar.detail, raw: rawPayload };
			values.push(scalar.value);
		}
		return classifyFillValuesV8(values);
	}
	if (payload.startsWith("{")) {
		const parsed = parseLenientJson(payload);
		if (parsed.ok) {
			const arrays = extractNodeArrays(parsed.node);
			if (!arrays.ok) return { kind: "invalid_format", detail: arrays.detail, raw: rawPayload };
			return classifyFillValuesV8(arrays.arrays[0] ?? []);
		}
		return { kind: "parse_error", detail: parsed.detail, truncated: true };
	}
	// D never splits a bare scalar on commas/connectors into multiple blanks. Bare scalar
	// answers are accepted only as one clean short value, never a sentence/derivation fragment.
	if (/^[\s`$*#_.-]+$/u.test(payload)) return { kind: "not_answer" };
	const looksProse =
		/(?:因此|所以|综上|最终|答案|结论|分别|依次|第一个空|第二个空|因为|推导|解析|说明|理由|分别是|分别为|解为|的解|符合条件|正确选项|故选|应选)/u.test(
			payload,
		) || /[。.!！?？;；]/u.test(payload);
	if (
		!looksProse &&
		payload.length <= 80 &&
		!/[\r\n，,、;；]/u.test(payload) &&
		!/\s(?:和|与|及|以及)\s/u.test(payload)
	) {
		const cleaned = payload.replace(/^["'“”]+|["'“”]+$/gu, "").trim();
		if (cleaned.length > 0 && !/^[\s`$*#_.-]+$/u.test(cleaned)) {
			return classifyFillValuesV8([cleaned]);
		}
	}
	return { kind: "not_answer" };
}

function parseToolDeclarations(question: BlindQuestion, toolCalls: readonly unknown[]): Declaration[] {
	const declarations: Declaration[] = [];
	for (const rawCall of toolCalls) {
		if (!isPlainObject(rawCall)) continue;
		const fn = isPlainObject(rawCall.function) ? rawCall.function : undefined;
		const name = fn?.name ?? rawCall.name;
		if (name !== SUBMIT_ANSWER_TOOL_NAME) continue;
		const argsRaw = fn?.arguments ?? rawCall.arguments;
		let args: unknown = argsRaw;
		if (typeof argsRaw === "string") {
			const parsed = parseLenientJson(argsRaw);
			if (!parsed.ok || parsed.node.kind !== "object") {
				declarations.push({
					channel: "tool",
					source: "v8_tool_call",
					span: null,
					line: null,
					rules: ["v8_tool_call", "v8_tool_parse_error"],
					raw: typeof argsRaw === "string" ? argsRaw.slice(0, 280) : null,
					result: { kind: "parse_error", detail: "submit_answer arguments are not a valid JSON object" },
					strength: "malformed",
				});
				continue;
			}
			args = parsed.node;
		}
		const node = args as JsonNode;
		if (!isPlainObject(args) && node.kind !== "object") {
			declarations.push({
				channel: "tool",
				source: "v8_tool_call",
				span: null,
				line: null,
				rules: ["v8_tool_call", "v8_tool_shape"],
				raw: null,
				result: { kind: "invalid_format", detail: "submit_answer arguments must be an object" },
				strength: "malformed",
			});
			continue;
		}
		let valueNode: JsonNode | null = null;
		let usedSelected = false;
		if (node.kind === "object") {
			const entries = node.entries;
			const predictionEntries = entries.filter(([key]) => key === "prediction");
			const selectedEntries = entries.filter(([key]) => key === "selected_choices");
			if (predictionEntries.length > 1 || selectedEntries.length > 1) {
				declarations.push({
					channel: "tool",
					source: "v8_tool_call",
					span: null,
					line: null,
					rules: ["v8_tool_call", "v8_tool_duplicate_key"],
					raw: null,
					result: { kind: "invalid_format", detail: "duplicate submit_answer fields" },
					strength: "malformed",
				});
				continue;
			}
			if (predictionEntries.length === 1 && selectedEntries.length === 1) {
				declarations.push({
					channel: "tool",
					source: "v8_tool_call",
					span: null,
					line: null,
					rules: ["v8_tool_call", "v8_tool_conflict_fields"],
					raw: null,
					result: { kind: "invalid_format", detail: "submit_answer mixes prediction and selected_choices" },
					strength: "malformed",
				});
				continue;
			}
			if (predictionEntries.length === 1) valueNode = predictionEntries[0][1];
			else if (selectedEntries.length === 1) {
				valueNode = selectedEntries[0][1];
				usedSelected = true;
			}
		}
		if (valueNode === null) {
			declarations.push({
				channel: "tool",
				source: "v8_tool_call",
				span: null,
				line: null,
				rules: ["v8_tool_call", "v8_tool_shape"],
				raw: null,
				result: { kind: "invalid_format", detail: "submit_answer missing prediction array" },
				strength: "malformed",
			});
			continue;
		}
		if (valueNode.kind !== "array") {
			declarations.push({
				channel: "tool",
				source: "v8_tool_call",
				span: null,
				line: null,
				rules: ["v8_tool_call", "v8_tool_shape"],
				raw: null,
				result: { kind: "invalid_format", detail: "submit_answer prediction must be an array" },
				strength: "malformed",
			});
			continue;
		}
		const rawValues: unknown[] = [];
		let conversionError: CandidateResultV8 | null = null;
		for (const item of valueNode.items) {
			if (item.kind === "string") rawValues.push(item.value);
			else if (item.kind === "number") rawValues.push(item.lexeme);
			else {
				conversionError = {
					kind: "invalid_format",
					detail: "submit_answer entries must be strings or numeric lexemes",
				};
				break;
			}
		}
		const result =
			conversionError ??
			(question.question_type === "fill_blank"
				? classifyFillValuesV8(rawValues)
				: classifyChoiceArrayV8(question, rawValues));
		declarations.push({
			channel: "tool",
			source: "v8_tool_call",
			span: null,
			line: null,
			rules: ["v8_tool_call", ...(usedSelected ? ["v8_tool_selected_choices"] : [])],
			raw: JSON.stringify(rawValues),
			result,
			strength: "strong",
		});
	}
	return declarations;
}

function stripMarkdownHeadingPrefix(line: string): {
	readonly text: string;
	readonly heading: boolean;
	readonly singleHash: boolean;
} {
	const trimmed = line.trim();
	const match = /^(#{1,6})[ \t]+(.*)$/u.exec(trimmed);
	if (!match) return { text: trimmed, heading: false, singleHash: false };
	if (match[1].length === 1) return { text: trimmed, heading: true, singleHash: true };
	return { text: match[2].trim(), heading: true, singleHash: false };
}

type MarkerParse = {
	readonly kind: "marker" | "sentence" | "header" | "cross_cue";
	readonly payload: string;
	readonly wrapper: string | null;
	readonly rule: string;
};

const MARKER_LABEL =
	"(?:(?:本题|本题目)\\s*)?(?:FINAL_ANSWER|Final[ \\t]+Answer|Correct[ \\t]+Answer|Final[ \\t]+Decision|最终答案|最终结论|正确答案|正确选项|题目答案|参考答案|答案选择|解题结论|答案|Answer)";
const CONJUNCTION_PREFIX = "(?:(?:因此|所以|故|综上(?:所述)?|最后(?!一行|输出)|最终(?!答案|结论|选))[，,、：:\\s]*)*";

function parseMarkerLine(rawLine: string): MarkerParse | null {
	const head = stripMarkdownHeadingPrefix(rawLine);
	if (head.singleHash && /[:：]/u.test(head.text)) return null;
	let text = head.text.trim();
	if (text.length === 0) return null;
	const decorations: string[] = [];
	if (head.heading) decorations.push("markdown_heading");
	const outer = stripPairedWrappers(text);
	if (outer.wrappers.length > 0 && outer.text.length > 0) {
		decorations.push(...outer.wrappers);
		text = outer.text;
	}
	const conjunction = new RegExp(`^${CONJUNCTION_PREFIX}`, "u").exec(text)?.[0] ?? "";
	let working = text.slice(conjunction.length);
	if (conjunction.length > 0) decorations.push("leading_conjunction");
	const leadIn =
		/^(?:(?:本题|本题目)\s*)?(?:最后一行(?:输出)?(?:为|是)?|最终输出(?:为|是)?|输出(?:为|是)?)\s*[:：]?\s*/u.exec(
			working,
		);
	if (leadIn && leadIn[0].trim().length > 0 && working.slice(leadIn[0].length).trim().length > 0) {
		working = working.slice(leadIn[0].length).trim();
		decorations.push("lead_in");
	}
	const markerNoColon = new RegExp(
		`^(?:\\*\\*)?${MARKER_LABEL}(?:\\*\\*)?\\s*(?:(?:[:：])|(?:为|是)\\s*[:：]?)\\s*(?:\\*\\*)?\\s*(.*)$`,
		"iu",
	);
	const m = markerNoColon.exec(working);
	if (m) {
		const payload = m[1] ?? "";
		const labelOnly = new RegExp(`^(?:\\*\\*)?${MARKER_LABEL}(?:\\*\\*)?[ \\t]*[:：]?[ \\t]*$`, "iu").test(working);
		const wrapper = decorations.length > 0 ? decorations.join("+") : null;
		return {
			kind: payload.trim().length === 0 ? "header" : "marker",
			payload: payload.trim(),
			wrapper,
			rule: labelOnly ? "v8_empty_marker_header" : "v8_visible_marker",
		};
	}
	const headerOnly = new RegExp(`^(?:\\*\\*)?${MARKER_LABEL}(?:\\*\\*)?[ \\t]*[:：]?[ \\t]*$`, "iu").exec(working);
	if (headerOnly) {
		return {
			kind: "header",
			payload: "",
			wrapper: decorations.length > 0 ? decorations.join("+") : null,
			rule: "v8_marker_header",
		};
	}
	const crossCue = new RegExp(`^(?:\\*\\*)?${MARKER_LABEL}(?:\\*\\*)?(?:\\s*(?:是|为|选))?\\s*[:：]\\s*$`, "iu").exec(
		working,
	);
	if (crossCue) {
		return {
			kind: "cross_cue",
			payload: "",
			wrapper: decorations.length > 0 ? decorations.join("+") : null,
			rule: "v8_cross_line_cue",
		};
	}
	const sentencePatterns: readonly [RegExp, string][] = [
		[/^本题选(?:择)?\s*(?:[:：]\s*)?(.*)$/u, "v8_choice_sentence_ben_ti"],
		[/^(?:最终选择|最终选|因此选|所以选|故选|应选|答案选)\s*(?:[:：]\s*)?(.*)$/u, "v8_choice_sentence"],
		[/^正确(?:选项|答案)\s*(?:是|为|选|选择)\s*[:：]?\s*(.*)$/u, "v8_correct_sentence"],
		[/^(?:符合条件|正确)的?选项\s*(?:是|为|应为)\s*[:：]?\s*(.*)$/u, "v8_qualified_option_sentence"],
		[/^最终答案(?:应该|应当)?(?:是|为|选|选择)\s*[:：]?\s*(.*)$/u, "v8_final_sentence"],
	];
	for (const [pattern, rule] of sentencePatterns) {
		const match = pattern.exec(working);
		if (match) {
			return {
				kind: "sentence",
				payload: (match[1] ?? "").trim(),
				wrapper: decorations.length > 0 ? decorations.join("+") : null,
				rule,
			};
		}
	}
	return null;
}

function isExampleIntroLine(line: string): boolean {
	const t = line.trim();
	if (t.length === 0) return false;
	if (/(?:以下|如下|下面|这只是|这仅仅是|仅为|只是|仅供)[^。.!！?？\n]{0,24}(?:示例|样例|例子|示范)/u.test(t))
		return true;
	if (/(?:示例|样例|例子|示范|举例|例如|比如|for\s+example|e\.g\.?|example)[^。.!！?？\n]{0,16}[：:]\s*$/iu.test(t))
		return true;
	if (/^(?:例如|比如|示例|样例|举例|for\s+example|e\.g\.|example)\s*[:：]/iu.test(t)) return true;
	return false;
}

function isRetractionLine(line: string): boolean {
	const t = line.trim();
	if (t.length === 0) return false;
	return /(?:撤回|撤销|作废|忽略|丢弃|取消)[^。.!！?？\n]{0,16}(?:答案|回答|以下|上述|上面|提交)|(?:以下|上述|上面)[^。.!！?？\n]{0,8}(?:撤回|撤销|作废|忽略|取消)/u.test(
		t,
	);
}

function isNegativeOrHypotheticalLine(line: string): boolean {
	const t = line.trim();
	if (/^(?:如果|假如|假设|倘若|若选|要是)/u.test(t)) return true;
	if (/(?:不是我的答案|并非最终|不是最终答案|不能选|不要选|不应选|排除选项|排除\s*[A-Z]\b)/u.test(t)) return true;
	const hasTentative =
		/(?:最可能|可能|也许|大概|或许|暂猜|暂时猜|猜测|倾向|我猜|猜是|maybe|probably|possibly|guess)/iu.test(t);
	const hasExplicitFinalCue =
		/^(?:FINAL_ANSWER|最终答案|正确答案|最终结论|答案)[:：]|(?:因此|所以|故|综上(?:所述)?)[，,：:\s]*(?:答案|结论|选择)|(?:final\s+answer|therefore)/iu.test(
			t,
		);
	return hasTentative && !hasExplicitFinalCue;
}

type ProseFinalClaim = {
	readonly line: LineInfo;
	readonly raw: string;
	readonly keys: readonly string[];
	readonly rule: string;
};

function extractProseFinalCue(line: string): { readonly payload: string; readonly rule: string } | null {
	const t = line.trim();
	if (t.length === 0 || /^#(?!#)\s/u.test(t)) return null;
	if (isExampleIntroLine(t) || isRetractionLine(t) || isNegativeOrHypotheticalLine(t)) return null;
	if (/(?:如果|若|假设|假如|可能|也许|或许|猜测|暂猜|maybe|probably|possibly|guess)/iu.test(t)) return null;
	const english =
		/(?:Final[ \t]+(?:Answer|Decision|Choice)|(?:^|[.!?;]\s*)Answer|(?:^|[.!?;]\s*)Conclusion)[ \t]*[:：]\s*(.+)$/iu.exec(
			t,
		);
	if (english) {
		const payload = (english[1] ?? "")
			.replace(/^(?:I\s+(?:will|'ll)\s+)?(?:list|choose|select|go\s+with|pick)\s+/iu, "")
			.trim();
		if (payload.length > 0) return { payload, rule: "v8_prose_final_english" };
	}
	const chinese =
		/(?:最终|最后|正确)?(?:答案|结论|解题结论)\s*(?:[:：]|(?:应该|应当)?(?:是|为|选|选择))\s*[:：]?\s*(.+)$/u.exec(t);
	if (chinese) {
		const payload = (chinese[1] ?? "").trim();
		if (payload.length > 0) return { payload, rule: "v8_prose_final_cn" };
	}
	const optionSentence = /(?:符合条件|正确)的?选项\s*(?:是|为|应为)\s*[:：]?\s*(.+)$/u.exec(t);
	if (optionSentence) {
		const payload = (optionSentence[1] ?? "").trim();
		if (payload.length > 0) return { payload, rule: "v8_prose_final_cn_option" };
	}
	const chooseSentence =
		/^(?:因此|所以|故|综上(?:所述)?|综合(?:上述|分析)?)[，,：:\s]*(?:我|我们)?\s*(?:选择|选|应选)\s*[:：]?\s*(.+)$/u.exec(
			t,
		);
	if (chooseSentence) {
		const payload = (chooseSentence[1] ?? "").trim();
		if (payload.length > 0) return { payload, rule: "v8_prose_final_choose" };
	}
	return null;
}

function extractLeadingChoiceKeys(question: BlindQuestion, payload: string): readonly string[] | null {
	const info = choiceInfo(question);
	const text = normalizeWidthTrim(payload).trim();
	let cursor = 0;
	const skipFormatting = (): void => {
		while (cursor < text.length && /[\s*_`"'“”’]/u.test(text[cursor])) cursor++;
	};
	const readLabel = (): string | null => {
		skipFormatting();
		const optionPrefix = /^(?:选项|option)\s*/iu.exec(text.slice(cursor));
		if (optionPrefix) cursor += optionPrefix[0].length;
		skipFormatting();
		const ch = text[cursor];
		if (ch === undefined || !/[A-Za-z]/u.test(ch)) return null;
		const key = info.normalizedToKey.get(normalizeChoiceLabel(ch));
		if (!key) return null;
		cursor++;
		return key;
	};
	const first = readLabel();
	if (first === null) return null;
	const keys: string[] = [first];
	while (true) {
		const saved = cursor;
		skipFormatting();
		const separator = /^(?:、|,|，|\/|\||&|\s*(?:和|与|及|以及)\s*|\s+(?:and|or)\s+|\s*(?:或)\s*)/iu.exec(
			text.slice(cursor),
		);
		if (!separator || separator[0].length === 0) {
			cursor = saved;
			break;
		}
		cursor += separator[0].length;
		const next = readLabel();
		if (next === null) {
			cursor = saved;
			break;
		}
		keys.push(next);
	}
	const rest = text.slice(cursor);
	if (/^[A-Za-z0-9]/u.test(rest)) return null;
	return [...new Set(keys)];
}

function collectProseFinalClaims(question: BlindQuestion, content: string): readonly ProseFinalClaim[] {
	if (question.question_type === "fill_blank" || content.trim().length === 0) return [];
	const claims: ProseFinalClaim[] = [];
	for (const li of splitLinesWithOffsets(content)) {
		const cue = extractProseFinalCue(li.line);
		if (!cue) continue;
		const keys = extractLeadingChoiceKeys(question, cue.payload);
		if (!keys || keys.length === 0) continue;
		claims.push({ line: li, raw: li.line, keys, rule: cue.rule });
	}
	return claims;
}

type GlobalSignal = {
	readonly kind: "retraction" | "abstention" | "conflict";
	readonly detail: string;
	readonly evidence: readonly V8Evidence[];
};

function scanGlobalConflictSignals(
	question: BlindQuestion,
	content: string,
	strongValid: readonly Declaration[],
): GlobalSignal | null {
	const lines = splitLinesWithOffsets(content);
	const retractionEvidence: V8Evidence[] = [];
	const abstentionEvidence: V8Evidence[] = [];
	for (const li of lines) {
		const trimmed = li.line.trim();
		if (trimmed.length === 0) continue;
		if (isRetractionLine(trimmed)) {
			retractionEvidence.push({
				channel: "content",
				source: "v8_global_retraction_scan",
				span: lineSpan(li),
				line: li.index + 1,
				rules: ["v8_global_retraction_scan"],
				excerpt: excerptOf(content, lineSpan(li)),
			});
		}
		if (isAbstentionText(trimmed)) {
			abstentionEvidence.push({
				channel: "content",
				source: "v8_global_abstention_scan",
				span: lineSpan(li),
				line: li.index + 1,
				rules: ["v8_global_abstention_scan"],
				excerpt: excerptOf(content, lineSpan(li)),
			});
		}
	}
	if (retractionEvidence.length > 0) {
		return { kind: "retraction", detail: "explicit retraction detected in content", evidence: retractionEvidence };
	}
	if (abstentionEvidence.length > 0) {
		return { kind: "abstention", detail: "explicit abstention detected in content", evidence: abstentionEvidence };
	}
	if (question.question_type === "fill_blank") return null;
	const claims = collectProseFinalClaims(question, content);
	if (claims.length === 0) return null;
	const claimEvidence = claims.map((claim) => ({
		channel: "content" as const,
		source: claim.rule,
		span: lineSpan(claim.line),
		line: claim.line.index + 1,
		rules: [claim.rule],
		excerpt: excerptOf(content, lineSpan(claim.line)),
	}));
	const invalidSingle = claims.find((claim) => question.question_type === "single_choice" && claim.keys.length !== 1);
	if (invalidSingle) {
		return {
			kind: "conflict",
			detail: "single_choice final claim contains multiple or no option keys",
			evidence: claimEvidence,
		};
	}
	const predictions = new Set<string>();
	for (const declaration of strongValid) {
		if (declaration.result.kind !== "valid") continue;
		const normalized =
			question.question_type === "multiple_choice"
				? [...new Set(declaration.result.prediction)].sort()
				: declaration.result.prediction;
		predictions.add(JSON.stringify(normalized));
	}
	for (const claim of claims) {
		const normalized = question.question_type === "multiple_choice" ? [...new Set(claim.keys)].sort() : claim.keys;
		predictions.add(JSON.stringify(normalized));
	}
	if (predictions.size > 1) {
		return {
			kind: "conflict",
			detail: "final-answer prose claims disagree with declared answer",
			evidence: [
				...strongValid.map((declaration) => ({
					channel: declaration.channel,
					source: declaration.source,
					span: declaration.span,
					line: declaration.line,
					rules: declaration.rules,
					excerpt: declaration.channel === "content" ? excerptOf(content, declaration.span) : declaration.raw,
				})),
				...claimEvidence,
			],
		};
	}
	return null;
}

function classifyVisiblePayload(question: BlindQuestion, rawPayload: string): CandidateResultV8 {
	return question.question_type === "fill_blank"
		? parseFillPayload(rawPayload)
		: parseChoicePayload(question, rawPayload);
}

function addContentDeclaration(
	declarations: Declaration[],
	question: BlindQuestion,
	li: LineInfo,
	payload: string,
	rule: string,
	wrapper: string | null,
	strengthOverride?: Declaration["strength"],
): CandidateResultV8 {
	const result = classifyVisiblePayload(question, payload);
	const strength: Declaration["strength"] =
		strengthOverride ??
		(result.kind === "valid"
			? result.clean
				? "strong"
				: "weak"
			: result.kind === "not_answer"
				? "weak"
				: "malformed");
	const rules = [
		rule,
		...(wrapper ? [`v8_wrapper_${wrapper}`] : []),
		...(result.kind === "valid" ? [`v8_rule_${result.rule}`] : []),
	];
	declarations.push({
		channel: "content",
		source: rule,
		span: lineSpan(li),
		line: li.index + 1,
		rules,
		raw: payload,
		result,
		strength,
	});
	return result;
}

function parseStandaloneContent(
	question: BlindQuestion,
	content: string,
): {
	readonly declarations: Declaration[];
	readonly consumedByHeader: ReadonlySet<number>;
} {
	const lines = splitLinesWithOffsets(content);
	const declarations: Declaration[] = [];
	const nonEmpty = lines.filter((li) => li.line.trim().length > 0);
	const lastNonEmptyIndex = nonEmpty.length > 0 ? nonEmpty[nonEmpty.length - 1].index : -1;
	let inFence = false;
	let fenceStart = -1;
	const fenceClosed = new Set<number>();
	for (const li of lines) {
		if (/^\s*```/u.test(li.line)) {
			if (!inFence) {
				inFence = true;
				fenceStart = li.index;
			} else {
				fenceClosed.add(fenceStart);
				fenceClosed.add(li.index);
				inFence = false;
			}
		}
	}
	const unclosedFenceStart = inFence ? fenceStart : -1;
	const consumed = new Set<number>();
	const plainLines = lines.map((li) => li.line);
	const previousMeaningfulLine = (index: number): string | null => {
		for (let cursor = index - 1; cursor >= 0; cursor--) {
			const t = plainLines[cursor].trim();
			if (t.length === 0) continue;
			if (/^```/u.test(t)) continue;
			return t;
		}
		return null;
	};
	for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
		if (consumed.has(lineIndex)) continue;
		const li = lines[lineIndex];
		const rawLine = li.line;
		const trimmed = rawLine.trim();
		if (trimmed.length === 0) continue;
		// Skip unclosed code fences entirely: the response ended mid-fence, not a complete submission.
		if (unclosedFenceStart >= 0 && lineIndex >= unclosedFenceStart) continue;
		if (/^\s*```/u.test(rawLine)) {
			// Inline single-line fenced content: ```json\n[...]\n``` collapsed to ```...
			const fused = /^\s*```(?:json|JSON)?\s*([\s\S]*?)\s*```\s*$/u.exec(rawLine);
			if (!fused) continue;
			const inner = fused[1].trim();
			if (inner.length === 0) continue;
			const prev = previousMeaningfulLine(lineIndex);
			if ((prev && isExampleIntroLine(prev)) || (prev && isRetractionLine(prev))) continue;
			if (inner.startsWith("[") || inner.startsWith("{")) {
				addContentDeclaration(declarations, question, li, inner, "v8_fenced_json_prediction", "code_fence");
			}
			continue;
		}
		const prev = previousMeaningfulLine(lineIndex);
		if (prev && (isExampleIntroLine(prev) || isRetractionLine(prev))) {
			// The immediately preceding non-fence line explicitly marks this block as example/retracted.
			continue;
		}
		if (isNegativeOrHypotheticalLine(rawLine)) continue;
		// Single-hash lines are code comments in model output, not visible marker declarations.
		if (/^#(?!#)\s/u.test(trimmed)) continue;
		const marker = parseMarkerLine(rawLine);
		if (marker) {
			if (marker.payload.length > 0) {
				const result = addContentDeclaration(
					declarations,
					question,
					li,
					marker.payload,
					marker.rule,
					marker.wrapper,
				);
				if (result.kind === "valid" && result.clean) consumed.add(lineIndex);
				continue;
			}
			// Empty marker/header/cross-line cue: combine with the next non-empty line if it is not itself a marker.
			let nextIndex = lineIndex + 1;
			while (nextIndex < lines.length && lines[nextIndex].line.trim().length === 0) nextIndex++;
			if (nextIndex >= lines.length) continue;
			const nextLi = lines[nextIndex];
			if (/^\s*```/u.test(nextLi.line)) continue;
			const nextMarker = parseMarkerLine(nextLi.line);
			if (nextMarker && nextMarker.payload.length > 0) {
				// The next line is itself an explicit marker; parse it normally in the next iteration.
				continue;
			}
			const nextTrimmed = nextLi.line.trim();
			if (nextTrimmed.length === 0) continue;
			if (nextMarker && nextMarker.kind === "header") continue;
			// Only consume the next line if it is a clean answer value/key/label/JSON; otherwise leave it for normal scanning.
			const candidateResult = classifyVisiblePayload(question, nextTrimmed);
			if (candidateResult.kind === "valid" && candidateResult.clean) {
				addContentDeclaration(declarations, question, nextLi, nextTrimmed, "v8_cross_line_payload", marker.wrapper);
				consumed.add(nextIndex);
				continue;
			}
			// A header/cue with no parseable line may still be truncated malformed marker.
			if (candidateResult.kind === "invalid_format" || candidateResult.kind === "parse_error") {
				addContentDeclaration(
					declarations,
					question,
					nextLi,
					nextTrimmed,
					"v8_cross_line_invalid_payload",
					marker.wrapper,
				);
				consumed.add(nextIndex);
			}
			continue;
		}
		// Standalone JSON array/object on a terminal/short line (or inside a closed fence).
		if ((trimmed.startsWith("[") || trimmed.startsWith("{")) && /[\]}]$/u.test(trimmed)) {
			const isInsideFence = fenceClosed.has(lineIndex);
			if (isInsideFence || lineIndex === lastNonEmptyIndex || /^[\s[{]/.test(rawLine)) {
				const parsed =
					question.question_type === "fill_blank"
						? parseFillPayload(trimmed)
						: parseChoicePayload(question, trimmed);
				if (
					parsed.kind === "valid" ||
					parsed.kind === "invalid_format" ||
					parsed.kind === "parse_error" ||
					parsed.kind === "missing_prediction"
				) {
					addContentDeclaration(declarations, question, li, trimmed, "v8_standalone_json_prediction", null);
					continue;
				}
			}
		}
		// Terminal bare key / bold key / labelled option full-text line. Fill blanks are never
		// auto-locked from a short last line; they need an explicit marker, JSON array or tool call.
		if (lineIndex === lastNonEmptyIndex && question.question_type !== "fill_blank") {
			const candidate = parseChoicePayload(question, trimmed);
			if (candidate.kind === "valid" && candidate.clean) {
				addContentDeclaration(declarations, question, li, trimmed, "v8_standalone_last_line", null);
				continue;
			}
			if (candidate.kind === "invalid_format") {
				const looksLikeOptionLine = /^[A-Za-z][.、．:：]/u.test(unwrapWholeDecorations(trimmed).text);
				if (looksLikeOptionLine) {
					addContentDeclaration(declarations, question, li, trimmed, "v8_standalone_option_mismatch", null);
				}
			}
		}
	}
	return { declarations, consumedByHeader: consumed };
}

function extractReasoningConclusion(
	question: BlindQuestion,
	reasoning: string,
): {
	readonly outcome: RecoveryOutcomeV8 | null;
	readonly candidate: PhaseBCandidate | null;
} {
	if (reasoning.trim().length === 0) return { outcome: null, candidate: null };
	const lines = splitLinesWithOffsets(reasoning);
	const nonEmpty = lines.filter((li) => li.line.trim().length > 0);
	const terminalWindow = Math.min(nonEmpty.length, 80);
	const terminalStartOffset = nonEmpty.length > terminalWindow ? nonEmpty[nonEmpty.length - terminalWindow].start : 0;
	const terminalLines = lines.filter((li) => li.end > terminalStartOffset && li.line.trim().length > 0);
	const declarations: Declaration[] = [];
	const conclusions: {
		readonly key: string;
		readonly span: { start: number; end: number };
		readonly line: number;
		readonly rule: string;
	}[] = [];
	const addReasoningConclusion = (li: LineInfo, payload: string, rule: string): void => {
		const result = classifyVisiblePayload(question, payload);
		if (result.kind === "valid" && result.clean) {
			const key = JSON.stringify(result.prediction);
			conclusions.push({ key, span: lineSpan(li), line: li.index + 1, rule });
			declarations.push({
				channel: "content",
				source: rule,
				span: lineSpan(li),
				line: li.index + 1,
				rules: [rule, ...(result.kind === "valid" ? [`v8_rule_${result.rule}`] : [])],
				raw: payload,
				result: { ...result, source: "reasoning_conclusion" } as CandidateResultV8,
				strength: "strong",
			});
		}
	};
	const skipLine = (line: string): boolean => {
		const t = line.trim();
		if (t.length === 0) return true;
		if (
			/[`"“”]|FINAL_ANSWER|submit_answer|instruction|prompt|协议|格式|要求|示例|例如|样例|for example|tool|schema|JSON|最后一行|两种提交/i.test(
				t,
			)
		)
			return true;
		if (isExampleIntroLine(t) || isRetractionLine(t) || isNegativeOrHypotheticalLine(t)) return true;
		return false;
	};
	for (const li of terminalLines) {
		const t = li.line.trim();
		if (skipLine(t) || /^#(?!#)\s/u.test(t)) continue;
		// Do not treat option-analysis bullets or numbered reasoning plans as final conclusions.
		if (/^[-*•]\s/u.test(t)) continue;
		const stripped = t.replace(/^\d+[.)、]\s*/u, "");
		const marker = parseMarkerLine(stripped);
		if (marker && (marker.kind === "marker" || marker.kind === "sentence") && marker.payload.length > 0) {
			addReasoningConclusion(li, marker.payload, "v8_reasoning_marker");
			continue;
		}
		const english: readonly [RegExp, string][] = [
			[
				/^(?:Therefore|Thus|Hence|So|In conclusion)[,:\s]+(?:the\s+)?(?:correct\s+)?(?:final\s+)?(?:answer|choice|option)\s+(?:is|=)\s*(?:option\s+)?([A-Z])\b/iu,
				"v8_reasoning_english_conclusion",
			],
			[
				/^(?:Therefore|Thus|Hence|So|In conclusion)[,:\s]+(?:option\s+)?([A-Z])\s+is\s+the\s+(?:correct|final|best)\s+(?:answer|choice|option)\b/iu,
				"v8_reasoning_english_conclusion",
			],
			[
				/^(?:Final\s+answer|Final\s+choice|Final\s+decision|Answer|Correct\s+answer)\s*[:：]\s*(.+)$/iu,
				"v8_reasoning_english_marker",
			],
		];
		for (const [pattern, rule] of english) {
			const match = pattern.exec(stripped);
			if (match) {
				const payload = match[1] ?? "";
				addReasoningConclusion(li, payload, rule);
				break;
			}
		}
	}
	if (declarations.length === 0) return { outcome: null, candidate: null };
	const unique = [...new Set(conclusions.map((c) => c.key))];
	if (unique.length > 1) {
		// A real conflict inside the terminal reasoning zone is never resolved by choosing a side.
		return {
			outcome: {
				status: "conflict",
				detail: "conflicting final conclusions in reasoning terminal zone",
				evidence: declarations.map((d) => ({
					channel: "reasoning_content",
					source: d.source,
					span: d.span,
					line: d.line,
					rules: d.rules,
					excerpt: excerptOf(reasoning, d.span),
				})),
			},
			candidate: null,
		};
	}
	// Ensure no later retraction/abandonment overturns the conclusion.
	const lastConclusion = conclusions[conclusions.length - 1];
	const afterText = reasoning.slice(lastConclusion.span.end);
	if (/(?:撤回|撤销|改选|改答|不再选|不是最终|无法确定|不确定答案|retract|withdraw|disregard)/iu.test(afterText)) {
		return { outcome: null, candidate: null };
	}
	const result = declarations[declarations.length - 1].result;
	if (result.kind !== "valid") return { outcome: null, candidate: null };
	return {
		outcome: {
			status: "valid",
			prediction: result.prediction,
			source: "v8_reasoning_conclusion",
			rawPrediction: result.raw,
			recoveredFromReasoning: true,
			channel: "reasoning_conclusion",
			rules: ["v8_reasoning_terminal_zone", ...declarations[declarations.length - 1].rules],
			evidence: [
				{
					channel: "reasoning_conclusion",
					source: lastConclusion.rule,
					span: lastConclusion.span,
					line: lastConclusion.line,
					rules: ["v8_reasoning_terminal_zone", lastConclusion.rule],
					excerpt: excerptOf(reasoning, lastConclusion.span),
				},
			],
			legacyPreserved: false,
		},
		candidate: null,
	};
}

function isDecorativeFillFragment(value: string): boolean {
	const t = normalizeWidthTrim(value);
	if (t.length === 0) return true;
	// Pure markdown bold markers, math delimiters, punctuation or decoration are not fill answers.
	return /^[\s*_#`~>|\\/.,;:!?$、，。；：！？—–\-=+()[\]{}<>《》〈〉「」『』“”"'‘’]+$/u.test(t);
}

function findFillCandidate(reasoning: string | null, content: string): PhaseBCandidate | null {
	const source = content.trim().length > 0 ? content : (reasoning ?? "");
	const channel: PhaseBCandidate["channel"] = content.trim().length > 0 ? "content" : "reasoning_content";
	if (source.trim().length === 0) return null;
	const lines = splitLinesWithOffsets(source);
	const nonEmpty = lines.filter((li) => li.line.trim().length > 0);
	const tail = nonEmpty.slice(-12);
	for (let i = tail.length - 1; i >= 0; i--) {
		const li = tail[i];
		const t = li.line.trim();
		if (isExampleIntroLine(t) || isRetractionLine(t) || isNegativeOrHypotheticalLine(t)) continue;
		if (/^#(?!#)\s/u.test(t) || /[`]/u.test(t)) continue;
		const cue =
			/(?:最终|最后|正确)?(?:答案|结论)(?:应该|应当)?(?:是|为|选)?\s*[:：]\s*([^。.!！?？\n]+)(?:[。.!！?？]\s*)?$/u.exec(
				t,
			) ??
			/(?:最终|最后|正确)?(?:答案|结论)(?:应该|应当)?(?:是|为)\s*([^。.!！?？\n]+)(?:[。.!！?？]\s*)?$/u.exec(t) ??
			/(?:两个空|各空|答案)?\s*(?:分别是|分别为|依次为|依次是|分别为：)\s*([^。.!！?？\n]+)(?:[。.!！?？]\s*)?$/u.exec(
				t,
			);
		if (!cue) continue;
		let payload = (cue[1] ?? "").trim();
		if (isDecorativeFillFragment(payload)) continue;
		payload = payload.replace(
			/^(?:依次|分别|依次为|分别为|第一(?:个)?空|第二(?:个)?空|第一个是|第二个是|[一二三四五六七八九十]+空)\s*[:：]?\s*/u,
			"",
		);
		payload = stripTrailingSentencePunctuation(payload);
		if (payload.length === 0 || payload.length > 160 || isDecorativeFillFragment(payload)) continue;
		// Do not split on punctuation commas/semicolons or enumeration marks: a single blank value
		// may itself contain them. Only explicit multi-blank connectors can separate candidate values.
		const roughParts = payload
			.split(/\s*(?:和|与|及|以及)\s*/u)
			.map((part) => part.trim())
			.filter((part) => part.length > 0);
		if (roughParts.length === 0) continue;
		const candidate = addCandidateValues(source, channel, li, roughParts, "fill_conclusion_prose_candidate");
		if (candidate) return candidate;
	}
	return null;
}

function findChoiceCandidate(
	question: BlindQuestion,
	reasoning: string | null,
	content: string,
): PhaseBCandidate | null {
	const source = content.trim().length > 0 ? content : (reasoning ?? "");
	const channel: PhaseBCandidate["channel"] = content.trim().length > 0 ? "content" : "reasoning_content";
	if (source.trim().length === 0) return null;
	const lines = splitLinesWithOffsets(source);
	const nonEmpty = lines.filter((li) => li.line.trim().length > 0);
	const tail = nonEmpty.slice(-12);
	for (let i = tail.length - 1; i >= 0; i--) {
		const li = tail[i];
		const t = li.line.trim();
		if (isExampleIntroLine(t) || isRetractionLine(t) || isNegativeOrHypotheticalLine(t)) continue;
		if (/^#(?!#)\s/u.test(t) || /[`]/u.test(t)) continue;
		// Only prose conclusion sentences; clean markers were already locked by D.
		const match =
			/^(?:综合(?:上述|分析)?[，,]?\s*)?(?:最终|最后)?(?:应选|选择|选)\s*(?:选项\s*)?([A-Za-z](?:\s*(?:、|,|，|和|与|及|以及)\s*(?:选项\s*)?[A-Za-z])+)[^。.!！?？\n]*(?:[。.!！?？]\s*)?$/u.exec(
				t,
			);
		if (!match) continue;
		const keys = splitKeysFromTokens(question, match[1] ?? "", true);
		if (!keys || keys.length === 0) continue;
		if (question.question_type === "single_choice" && keys.length !== 1) continue;
		const normalized = question.question_type === "multiple_choice" ? [...new Set(keys)].sort() : [...new Set(keys)];
		const fragment = source.slice(li.start, li.end);
		return {
			kind: "choice",
			channel,
			span: { start: li.start, end: li.end },
			line: li.index + 1,
			fragment,
			candidateKeys: normalized,
			candidateValues: null,
		};
	}
	return null;
}

function addCandidateValues(
	source: string,
	channel: PhaseBCandidate["channel"],
	li: LineInfo,
	parts: readonly string[],
	_rule: string,
): PhaseBCandidate | null {
	const values = parts.map((part) => part.trim()).filter((part) => part.length > 0);
	if (values.length === 0) return null;
	if (values.some((value) => isDecorativeFillFragment(value))) return null;
	// Reject values that are themselves explanatory clauses rather than explicit answer values.
	if (
		values.some(
			(value) => value.length > 120 || /[。.!！?？]/u.test(value) || /(?:因为|理由|所以|根据|说明)/u.test(value),
		)
	)
		return null;
	if (values.some((value) => /^\d+(?:\.\d+)?$/u.test(value) && !source.includes(value))) return null;
	return {
		kind: "fill",
		channel,
		span: { start: li.start, end: li.end },
		line: li.index + 1,
		fragment: source.slice(li.start, li.end),
		candidateKeys: null,
		candidateValues: values,
	};
}

function legacyEvidence(outcome: RecoveryOutcome): V8Evidence[] {
	const evidence =
		"declarationEvidence" in outcome && Array.isArray(outcome.declarationEvidence) ? outcome.declarationEvidence : [];
	return evidence.map((item) => ({
		channel:
			item.channel === "tool"
				? "tool"
				: outcome.status === "valid" && outcome.recoveredFromReasoning
					? "reasoning_conclusion"
					: "content",
		source: item.source,
		span: item.span,
		line: item.line,
		rules: [`legacy_v7_${item.source}`, ...item.rules],
		excerpt: null,
	}));
}

const POST_DECLARATION_EXPLICIT_DOUBT =
	/(?:can't be (?:100% )?sure|cannot be (?:100% )?sure|not sure|unsure|不确定|无法确定|不能确定|无法判断|难以确定)/iu;
const POST_DECLARATION_DOUBT_LINE =
	/^(?:(?:[-*+>]+|\d+[.)]|#{1,6})\s*)*(?:wait\b|maybe\b|perhaps\b|correction\b|actually\b|however\b|hmm\b|re-?evaluat|re-?check|reconsider|let(?:'s| us)\s+(?:guess|think|check|re-?evaluat)|if i can't|i(?:'m| am) not sure|等等|修正|重新(?:审题|评估|检查|考虑|思考|判断)|不对|可能|也许|猜测|质疑|假设|如果|但是|然而|反过来|值得怀疑|要不再)/iu;
const POST_DECLARATION_DOUBT_WORD =
	/(?:can't be (?:100% )?sure|cannot be (?:100% )?sure|not sure|unsure|不确定|无法确定|不能确定|无法判断|wait\b|maybe\b|perhaps\b|correction\b|actually\b|however\b|guess|猜测|质疑|反复|re-?evaluat|re-?check|重新|修正|不对|但是|然而|假设|如果)/giu;

type PostDeclarationOverturn = {
	readonly detail: string;
	readonly span: { readonly start: number; readonly end: number };
	readonly line: number | null;
	readonly excerpt: string;
};

/**
 * Rejects a valid declaration when the remaining response text repeatedly questions or overturns
 * it (e.g. truncated thought loops that keep saying Wait/Maybe/Correction after an intermediate
 * marker). Runs before legacy-valid fast return and before any strong/weak lock.
 */
function detectPostDeclarationOverturn(text: string, declarationEnd: number): PostDeclarationOverturn | null {
	if (text.length === 0 || declarationEnd <= 0 || declarationEnd >= text.length) return null;
	const tail = text.slice(declarationEnd);
	const lines = tail
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length === 0) return null;
	const explicitDoubt = POST_DECLARATION_EXPLICIT_DOUBT.test(tail);
	const doubtLines = lines.filter((line) => POST_DECLARATION_DOUBT_LINE.test(line));
	const wordHits = (tail.match(POST_DECLARATION_DOUBT_WORD) ?? []).length;
	if (!explicitDoubt && doubtLines.length < 3 && !(doubtLines.length >= 2 && wordHits >= 3)) return null;
	const span = { start: declarationEnd, end: text.length };
	const firstLine = splitLinesWithOffsets(text).find((li) => li.end > declarationEnd && li.line.trim().length > 0);
	return {
		detail: "post-declaration text overturns or repeatedly questions the declared answer",
		span,
		line: firstLine ? firstLine.index + 1 : null,
		excerpt: excerptOf(text, { start: span.start, end: Math.min(span.end, span.start + 280) }) ?? "",
	};
}

function overturnEvidence(overturn: PostDeclarationOverturn, channel: "content" | "reasoning_conclusion"): V8Evidence {
	return {
		channel,
		source: "v8_post_declaration_overturn",
		span: overturn.span,
		line: overturn.line,
		rules: ["v8_post_declaration_overturn"],
		excerpt: overturn.excerpt,
	};
}

function incompleteCompletionOutcome(
	completion: ParsedCompletion,
	gate?: { readonly partial?: boolean },
): RecoveryOutcomeV8 | null {
	if (gate?.partial === true) {
		return {
			status: "truncated",
			detail: "partial stream response cannot lock an answer",
			evidence: [],
			truncated: true,
		};
	}
	if (completion.finishReason === "length") {
		return {
			status: "truncated",
			detail: "output hit the length limit; incomplete response cannot lock an answer",
			evidence: [],
			truncated: true,
		};
	}
	if (completion.finishReason !== "stop" && completion.finishReason !== "tool_calls") {
		return {
			status: "truncated",
			detail: `incomplete finish_reason=${completion.finishReason || "missing"} cannot lock an answer`,
			evidence: [],
			truncated: true,
		};
	}
	if (completion.finishReason === "tool_calls" && completion.toolCalls.length === 0) {
		return {
			status: "protocol_loss",
			detail: "finish_reason tool_calls without tool calls",
			evidence: [],
		};
	}
	return null;
}

function legacyDeclarationOverturn(
	legacy: RecoveryOutcome,
	content: string,
	reasoning: string,
): RecoveryOutcomeV8 | null {
	if (legacy.status !== "valid") return null;
	const evidence =
		"declarationEvidence" in legacy && Array.isArray(legacy.declarationEvidence) ? legacy.declarationEvidence : [];
	const spanEnds = evidence
		.filter((item) => item.channel !== "tool" && item.span !== null && item.span !== undefined)
		.map((item) => item.span?.end ?? 0);
	if (spanEnds.length === 0) return null;
	const declarationEnd = Math.max(...spanEnds);
	const text = legacy.recoveredFromReasoning ? reasoning : content;
	const overturn = detectPostDeclarationOverturn(text, declarationEnd);
	if (!overturn) return null;
	const channel = legacy.recoveredFromReasoning ? "reasoning_conclusion" : "content";
	return {
		status: "parse_error",
		detail: overturn.detail,
		evidence: [...legacyEvidence(legacy), overturnEvidence(overturn, channel)],
	};
}

/**
 * Runs the deterministic D-stage collector with text-recover-v8. If v7 already yields a valid result,
 * that result is preserved verbatim (zero regression for historical valid rows).
 */
export function analyzeCompletionV8(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: { readonly partial?: boolean },
): RecoveryOutcomeV8 {
	const incomplete = incompleteCompletionOutcome(completion, gate);
	if (incomplete) return incomplete;
	const content = completion.content ?? "";
	const reasoning = completion.reasoningContent ?? "";
	const legacy = analyzeCompletion(question, completion);
	if (legacy.status === "valid") {
		if (completion.finishReason === "stop") {
			const legacyOverturn = legacyDeclarationOverturn(legacy, content, reasoning);
			if (legacyOverturn) return legacyOverturn;
		}
		return {
			status: "valid",
			prediction: legacy.prediction,
			source: legacy.source,
			rawPrediction: legacy.rawPrediction,
			recoveredFromReasoning: legacy.recoveredFromReasoning,
			channel: legacy.recoveredFromReasoning ? "reasoning_conclusion" : "content",
			rules: ["v8_preserve_v7_valid"],
			evidence: legacyEvidence(legacy),
			legacyPreserved: true,
		};
	}
	const declarations: Declaration[] = [];
	const toolDeclarations = parseToolDeclarations(question, completion.toolCalls);
	declarations.push(...toolDeclarations);
	const parsedContent = parseStandaloneContent(question, content);
	declarations.push(...parsedContent.declarations);
	const toEvidence = (d: Declaration): V8Evidence => ({
		channel: d.channel,
		source: d.source,
		span: d.span,
		line: d.line,
		rules: d.rules,
		excerpt: d.channel === "content" ? excerptOf(content, d.span) : d.raw,
	});
	const declarationOverturn = (
		items: readonly Declaration[],
		outcome: RecoveryOutcomeV8,
	): RecoveryOutcomeV8 | null => {
		if (outcome.status !== "valid") return null;
		const spanEnds = items
			.filter((item) => item.channel === "content" && item.span !== null)
			.map((item) => item.span?.end ?? 0);
		if (spanEnds.length === 0) return null;
		const overturn = detectPostDeclarationOverturn(content, Math.max(...spanEnds));
		if (!overturn) return null;
		return {
			status: "parse_error",
			detail: overturn.detail,
			evidence: [...items.map(toEvidence), overturnEvidence(overturn, "content")],
		};
	};
	const strong = declarations.filter((d) => d.strength === "strong" && d.result.kind === "valid");
	const globalSignal = scanGlobalConflictSignals(question, content, strong);
	if (globalSignal) {
		if (globalSignal.kind === "abstention") {
			return {
				status: "missing_prediction",
				detail: globalSignal.detail,
				evidence: globalSignal.evidence,
			};
		}
		if (globalSignal.kind === "retraction") {
			return { status: "parse_error", detail: globalSignal.detail, evidence: globalSignal.evidence };
		}
		return { status: "conflict", detail: globalSignal.detail, evidence: globalSignal.evidence };
	}
	const ifValid = (items: readonly Declaration[]): RecoveryOutcomeV8 | null => {
		if (items.length === 0) return null;
		const predictions = new Map<string, readonly string[]>();
		for (const item of items) {
			if (item.result.kind !== "valid") continue;
			predictions.set(JSON.stringify(item.result.prediction), item.result.prediction);
		}
		if (predictions.size > 1) {
			return {
				status: "conflict",
				detail: "valid declarations disagree",
				evidence: items.map(toEvidence),
			};
		}
		const chosen = [...predictions.values()][0];
		if (!chosen) return null;
		const channels = new Set(items.map((item) => item.channel));
		const hasTool = channels.has("tool");
		const hasContent = channels.has("content");
		const primary = items[items.length - 1];
		const raw = primary.result.kind === "valid" ? primary.result.raw : chosen;
		return {
			status: "valid",
			prediction: chosen,
			source:
				items
					.map((item) => item.source)
					.filter((v, i, a) => a.indexOf(v) === i)
					.join("+") || "v8_content",
			rawPrediction: raw,
			recoveredFromReasoning: false,
			channel: hasTool && !hasContent ? "tool" : "content",
			rules: [...new Set(items.flatMap((item) => item.rules))],
			evidence: items.map(toEvidence),
			legacyPreserved: false,
		};
	};
	const strongOutcome = ifValid(strong);
	if (strongOutcome) {
		const overturned = completion.finishReason === "stop" ? declarationOverturn(strong, strongOutcome) : null;
		return overturned ?? strongOutcome;
	}
	const weakValid = declarations.filter((d) => d.strength === "weak" && d.result.kind === "valid");
	if (weakValid.length > 0) {
		const weakOutcome = ifValid(weakValid);
		if (weakOutcome) {
			const overturned = completion.finishReason === "stop" ? declarationOverturn(weakValid, weakOutcome) : null;
			return overturned ?? weakOutcome;
		}
	}
	const malformed = declarations.filter((d) => d.strength === "malformed" && d.result.kind !== "not_answer");
	// Visible abstention wins if there is no valid declaration and it is explicit as a whole line/value.
	const visibleAbstention =
		content
			.split(/\r?\n/u)
			.map((line) => normalizeWidthTrim(line))
			.filter((line) => line.length > 0)
			.some((line) => isAbstentionText(line)) ||
		declarations.some((d) => d.result.kind === "missing_prediction" && /abstention/u.test(d.result.detail));
	if (visibleAbstention) {
		return {
			status: "missing_prediction",
			detail: "explicit abstention",
			evidence: declarations.map(toEvidence),
		};
	}
	if (malformed.length > 0) {
		const parseErr = malformed.find((d) => d.result.kind === "parse_error");
		if (parseErr && parseErr.result.kind === "parse_error") {
			return {
				status: parseErr.result.truncated ? "truncated" : "parse_error",
				detail: parseErr.result.detail,
				evidence: malformed.map(toEvidence),
				...(parseErr.result.truncated ? { truncated: true } : {}),
			};
		}
		const missing = malformed.find((d) => d.result.kind === "missing_prediction");
		if (missing && missing.result.kind === "missing_prediction") {
			return {
				status: "missing_prediction",
				detail: missing.result.detail,
				evidence: malformed.map(toEvidence),
			};
		}
		const invalid = malformed.find((d) => d.result.kind === "invalid_format");
		if (invalid && invalid.result.kind === "invalid_format") {
			return {
				status: "invalid_format",
				detail: invalid.result.detail,
				evidence: malformed.map(toEvidence),
			};
		}
	}
	// Thinking High with empty visible content: recover only a clear unique conclusion in the terminal reasoning zone.
	if (content.trim().length === 0) {
		const reasoning = extractReasoningConclusion(question, completion.reasoningContent ?? "");
		if (reasoning.outcome) return reasoning.outcome;
		if (reasoning.candidate) {
			return {
				status: "needs_reformat",
				detail: "clear conclusion candidate in reasoning requires constrained transcription",
				candidate: reasoning.candidate,
				evidence: [],
			};
		}
		return {
			status: "missing_prediction",
			detail: "empty response content with no conclusive reasoning terminal statement",
			evidence: [],
		};
	}
	// Candidate conclusion evidence for Phase B (not a locked answer; no real conflict).
	const fillCandidate =
		question.question_type === "fill_blank" ? findFillCandidate(completion.reasoningContent ?? null, content) : null;
	if (fillCandidate) {
		return {
			status: "needs_reformat",
			detail: "clear fill conclusion fragment requires constrained transcription",
			candidate: fillCandidate,
			evidence: declarations.map(toEvidence),
		};
	}
	const choiceCandidate =
		question.question_type === "fill_blank"
			? null
			: findChoiceCandidate(question, completion.reasoningContent ?? null, content);
	if (choiceCandidate) {
		return {
			status: "needs_reformat",
			detail: "clear choice conclusion candidate requires constrained transcription",
			candidate: choiceCandidate,
			evidence: declarations.map(toEvidence),
		};
	}
	if (legacy.status === "truncated") {
		return { status: "truncated", detail: legacy.detail, evidence: [], truncated: true };
	}
	if (legacy.status === "protocol_loss") {
		return { status: "protocol_loss", detail: legacy.detail, evidence: [] };
	}
	if (legacy.status === "missing_prediction") {
		return { status: "missing_prediction", detail: legacy.detail, evidence: [] };
	}
	if (legacy.status === "conflict") {
		// v7 conflicts that were caused only by malformed/ignored prose do not survive here; remaining
		// v7 conflicts are real contradictions among parsed declarations.
		return { status: "conflict", detail: legacy.detail, evidence: legacyEvidence(legacy) };
	}
	if (legacy.status === "invalid_format") {
		return { status: "invalid_format", detail: legacy.detail, evidence: legacyEvidence(legacy) };
	}
	return {
		status: "parse_error",
		detail: "no unambiguous final answer declaration",
		evidence: [],
	};
}

const V9_FILL_PROSE_CUE =
	/(?:按照要求|根据题意|由题意|题目要求|直接给出|最后一行|提交方式|计算结果|运算结果|计算得到|依次为|依次是|分别为|分别是|大约为|约为|最终选择|最终答案|最终结论|正确答案|正确选项|答案(?:是|为|应为|选)|应填|填入|填写|因此|所以|综上|因为|理由|解析|说明|过程|步骤|通常用|最标准|标准表示|表达法是)/u;
const V9_FILL_PROCESS_CUE = /(?:依次|分别|计算结果|运算结果|步骤|过程|中间结果|先.*再|然后)/u;
const V9_FILL_BLANK_PATTERN = /(?:\\?_{2,}|＿{2,}|\(\s*\)|（\s*）)/gu;

type V9FillNormalization =
	| { readonly ok: true; readonly value: string; readonly wrappers: readonly string[]; readonly rule: string }
	| { readonly ok: false; readonly detail: string; readonly wrappers: readonly string[] };

type LegacyFillRevalidationV9 =
	| { readonly kind: "valid"; readonly outcome: RecoveryOutcomeV8 }
	| { readonly kind: "rejected"; readonly detail: string; readonly evidence: readonly V8Evidence[] };

function stripFillOuterWrappersV9(raw: string): { readonly text: string; readonly wrappers: readonly string[] } {
	let text = raw.trim();
	const wrappers: string[] = [];
	let previous = "";
	while (text !== previous) {
		previous = text;
		const paired = stripPairedWrappers(text);
		if (paired.text !== text) {
			text = paired.text.trim();
			wrappers.push(...paired.wrappers);
			continue;
		}
		const mathPairs: readonly (readonly [string, string, string])[] = [
			["$$", "$$", "tex_display_math"],
			["$", "$", "tex_inline_math"],
			["\\(", "\\)", "tex_inline_math"],
			["\\[", "\\]", "tex_display_math"],
		];
		let unwrapped = false;
		for (const [open, close, tag] of mathPairs) {
			if (text.length <= open.length + close.length) continue;
			if (!text.startsWith(open) || !text.endsWith(close)) continue;
			const inner = text.slice(open.length, text.length - close.length).trim();
			if (inner.length === 0) continue;
			text = inner;
			wrappers.push(tag);
			unwrapped = true;
			break;
		}
		if (!unwrapped) break;
	}
	return { text, wrappers: [...new Set(wrappers)] };
}

function fillBlankTemplateV9(question: BlindQuestion): { readonly suffix: string; readonly blankCount: number } | null {
	const matches = [...question.question.matchAll(new RegExp(V9_FILL_BLANK_PATTERN.source, "gu"))];
	if (matches.length !== 1) return null;
	const match = matches[0];
	if (match.index === undefined) return null;
	const after = question.question.slice(match.index + match[0].length);
	const cut = after.search(/[．。.;；!?！？\n]/u);
	const suffix = (cut >= 0 ? after.slice(0, cut) : after).trim();
	if (suffix.length === 0 || suffix.length > 12) return null;
	if (/[，,：:、]/u.test(suffix)) return null;
	return { suffix, blankCount: matches.length };
}

function isCleanFillValueV9(value: string): boolean {
	const text = value.trim();
	if (text.length === 0 || text.length > 160) return false;
	if (/[\r\n]/u.test(text)) return false;
	if (/[。！？!?；;]/u.test(text)) return false;
	if (/[?？]/u.test(text)) return false;
	if (/^[\s`$*#_.-]+$/u.test(text)) return false;
	if (V9_FILL_PROSE_CUE.test(text)) return false;
	if (/^\*\*|\*\*$/u.test(text)) return false;
	return true;
}

function normalizeFillValueTextV9(
	raw: string,
): { readonly ok: true; readonly value: string; readonly wrappers: readonly string[] } | { readonly ok: false } {
	const stripped = stripFillOuterWrappersV9(raw);
	const text = stripped.text.trim();
	if (!isCleanFillValueV9(text)) return { ok: false };
	return { ok: true, value: text, wrappers: stripped.wrappers };
}

function extractFillSentenceTemplateV9(
	raw: string,
	suffix: string,
): { readonly value: string; readonly wrappers: readonly string[] } | null {
	if (suffix.length === 0) return null;
	const withoutPunctuation = raw.trim().replace(/[。．.!！?？\s]+$/u, "");
	if (!withoutPunctuation.endsWith(suffix)) return null;
	const before = withoutPunctuation.slice(0, withoutPunctuation.length - suffix.length).trim();
	if (before.length === 0 || V9_FILL_PROCESS_CUE.test(before)) return null;
	const trailingPatterns: readonly RegExp[] = [
		/\*\*([^*\n]+)\*\*\s*$/u,
		/__([^_\n]+)__\s*$/u,
		/`([^`\n]+)`\s*$/u,
		/\$\$([^$\n]+)\$\$\s*$/u,
		/\$([^$\n]+)\$\s*$/u,
		/\\\(([^)\n]+)\\\)\s*$/u,
		/\\\[([^\]\n]+)\\\]\s*$/u,
		/([-+−]?(?:\d+(?:\.\d+)?(?:\s*\/\s*\d+)?|[A-Za-z][A-Za-z0-9]*(?:\([^()\n]*\))?|√\d+|[A-Za-z]\([^()\n]*\)))\s*$/u,
	];
	for (const pattern of trailingPatterns) {
		const match = pattern.exec(before);
		if (!match) continue;
		const prefix = before.slice(0, match.index);
		if (/\d/u.test(prefix)) continue;
		const normalized = normalizeFillValueTextV9(match[1] ?? "");
		if (!normalized.ok) continue;
		return { value: normalized.value, wrappers: normalized.wrappers };
	}
	return null;
}

function normalizeFillValueV9(question: BlindQuestion, rawValue: string): V9FillNormalization {
	const stripped = stripFillOuterWrappersV9(rawValue);
	const wrappers = [...stripped.wrappers];
	const direct = stripped.text.trim();
	const template = fillBlankTemplateV9(question);
	if (direct.length > 0 && isCleanFillValueV9(direct)) {
		if (template && direct.endsWith(template.suffix)) {
			const withoutSuffix = direct.slice(0, direct.length - template.suffix.length).trim();
			const suffixStripped = stripFillOuterWrappersV9(withoutSuffix);
			if (suffixStripped.text.length > 0 && isCleanFillValueV9(suffixStripped.text)) {
				return {
					ok: true,
					value: suffixStripped.text,
					wrappers: [...new Set([...wrappers, ...suffixStripped.wrappers])],
					rule: "v9_fill_blank_suffix_unit",
				};
			}
		}
		return {
			ok: true,
			value: direct,
			wrappers,
			rule: wrappers.length > 0 ? "v9_fill_display_wrapper" : "v9_fill_clean_value",
		};
	}
	if (template) {
		const sentence = extractFillSentenceTemplateV9(rawValue, template.suffix);
		if (sentence) {
			return {
				ok: true,
				value: sentence.value,
				wrappers: [...new Set([...wrappers, ...sentence.wrappers])],
				rule: "v9_fill_blank_suffix_sentence",
			};
		}
	}
	return {
		ok: false,
		detail: "fill value is a full sentence, process list, or explanation, not an unambiguous single answer",
		wrappers,
	};
}

function revalidateLegacyFillV9(
	question: BlindQuestion,
	legacy: Extract<RecoveryOutcome, { status: "valid" }>,
): LegacyFillRevalidationV9 {
	const predictions: string[] = [];
	const rules = new Set<string>(["v9_fill_revalidated_legacy"]);
	for (const raw of legacy.prediction) {
		const normalized = normalizeFillValueV9(question, String(raw));
		if (!normalized.ok) {
			const evidence = legacyEvidence(legacy).map((item) => ({
				...item,
				rules: [...new Set([...item.rules, "v9_fill_rejected_whole_sentence"])],
			}));
			return { kind: "rejected", detail: normalized.detail, evidence };
		}
		predictions.push(normalized.value);
		rules.add(normalized.rule);
		for (const wrapper of normalized.wrappers) rules.add(`v9_wrapper_${wrapper}`);
	}
	const baseEvidence = legacyEvidence(legacy);
	const evidence = baseEvidence.map((item) => ({
		...item,
		rules: [...new Set([...item.rules, ...rules])],
	}));
	const allTool = evidence.length > 0 && evidence.every((item) => item.channel === "tool");
	return {
		kind: "valid",
		outcome: {
			status: "valid",
			prediction: predictions,
			source: legacy.source,
			rawPrediction: legacy.rawPrediction,
			recoveredFromReasoning: legacy.recoveredFromReasoning,
			channel: legacy.recoveredFromReasoning ? "reasoning_conclusion" : allTool ? "tool" : "content",
			rules: [...rules],
			evidence,
			legacyPreserved: false,
		},
	};
}

function parseConclusionHeaderV9(
	rawLine: string,
): { readonly payload: string; readonly rules: readonly string[] } | null {
	const trimmed = rawLine.trim();
	if (trimmed.length === 0) return null;
	if (isExampleIntroLine(trimmed) || isRetractionLine(trimmed) || isNegativeOrHypotheticalLine(trimmed)) return null;
	const heading = stripMarkdownHeadingPrefix(trimmed);
	let text = heading.text.trim();
	const rules: string[] = [];
	if (heading.heading) rules.push("markdown_heading");
	let previous = "";
	while (text !== previous) {
		previous = text;
		const paired = stripPairedWrappers(text);
		if (paired.text !== text) {
			text = paired.text.trim();
			rules.push(...paired.wrappers);
			continue;
		}
		const wrappedLabel = /^(\*\*|__)([^*_]+)\1(\s*[:：].*)$/u.exec(text);
		if (wrappedLabel) {
			text = `${wrappedLabel[2] ?? ""}${wrappedLabel[3] ?? ""}`.trim();
			rules.push("bold");
		}
	}
	const match =
		/^(?:最终选择|最终答案|最终结论|最终结果|正确答案|正确选项|答案|结论)(?:\s*[:：]\s*(.*)|\s*(?:为|是)\s*(.*)|\s*)$/u.exec(
			text,
		);
	if (!match) return null;
	const payload = (match[1] ?? match[2] ?? "").trim();
	return { payload, rules: [...new Set(rules)] };
}

function terminalFillOutcomeV9(
	question: BlindQuestion,
	content: string,
	headerLi: LineInfo,
	header: { readonly payload: string; readonly rules: readonly string[] },
	valueLi: LineInfo,
	rawValue: string,
): RecoveryOutcomeV8 | null {
	const normalized = normalizeFillValueV9(question, rawValue);
	if (!normalized.ok) return null;
	if (normalized.rule === "v9_fill_blank_suffix_sentence") return null;
	const headerRules = ["v9_terminal_conclusion_header", ...header.rules.map((rule) => `v9_wrapper_${rule}`)];
	const valueRules = [
		"v9_terminal_independent_value",
		normalized.rule,
		...normalized.wrappers.map((wrapper) => `v9_wrapper_${wrapper}`),
		...headerRules,
	];
	const headerSpan = { start: headerLi.start, end: headerLi.end };
	const valueSpan = { start: valueLi.start, end: valueLi.end };
	const evidence: V8Evidence[] = [
		{
			channel: "content",
			source: "v9_terminal_conclusion_header",
			span: headerSpan,
			line: headerLi.index + 1,
			rules: [...new Set(headerRules)],
			excerpt: excerptOf(content, headerSpan),
		},
		{
			channel: "content",
			source: "v9_terminal_independent_value",
			span: valueSpan,
			line: valueLi.index + 1,
			rules: [...new Set(valueRules)],
			excerpt: excerptOf(content, valueSpan),
		},
	];
	return {
		status: "valid",
		prediction: [normalized.value],
		source: "v9_terminal_conclusion_value",
		rawPrediction: rawValue,
		recoveredFromReasoning: false,
		channel: "content",
		rules: [...new Set(valueRules)],
		evidence,
		legacyPreserved: false,
	};
}

function extractTerminalConclusionFillV9(question: BlindQuestion, content: string): RecoveryOutcomeV8 | null {
	if (content.trim().length === 0) return null;
	const blanks = [...question.question.matchAll(new RegExp(V9_FILL_BLANK_PATTERN.source, "gu"))].length;
	if (blanks > 1) return null;
	const lines = splitLinesWithOffsets(content);
	const nonEmpty = lines.filter((li) => li.line.trim().length > 0);
	if (nonEmpty.length < 2) return null;
	const startIndex = Math.max(0, nonEmpty.length - 24);
	const lastLine = nonEmpty[nonEmpty.length - 1];
	for (let headerIndex = nonEmpty.length - 1; headerIndex >= startIndex; headerIndex--) {
		const headerLi = nonEmpty[headerIndex];
		const header = parseConclusionHeaderV9(headerLi.line);
		if (!header) continue;
		const previous = headerIndex > 0 ? nonEmpty[headerIndex - 1].line.trim() : "";
		if (isExampleIntroLine(previous) || isRetractionLine(previous)) continue;
		if (header.payload.length > 0) {
			if (headerIndex !== nonEmpty.length - 1) continue;
			return terminalFillOutcomeV9(question, content, headerLi, header, headerLi, header.payload);
		}
		if (headerIndex >= nonEmpty.length - 1) continue;
		let safe = true;
		for (let index = headerIndex + 1; index < nonEmpty.length - 1; index++) {
			const text = nonEmpty[index].line.trim();
			if (isExampleIntroLine(text) || isRetractionLine(text) || isNegativeOrHypotheticalLine(text)) {
				safe = false;
				break;
			}
			if (parseConclusionHeaderV9(text)) {
				safe = false;
				break;
			}
			const marker = parseMarkerLine(text);
			if (marker && (marker.payload.length > 0 || marker.kind === "header")) {
				safe = false;
				break;
			}
			if (extractProseFinalCue(text)) {
				safe = false;
				break;
			}
		}
		if (!safe) continue;
		const rawValue = lastLine.line.trim();
		if (/[。！？!?；;]/u.test(rawValue)) continue;
		if (parseConclusionHeaderV9(rawValue)) continue;
		const lastMarker = parseMarkerLine(rawValue);
		if (lastMarker && lastMarker.payload.length > 0) continue;
		return terminalFillOutcomeV9(question, content, headerLi, header, lastLine, rawValue);
	}
	return null;
}

function findFillCandidateV9(
	question: BlindQuestion,
	reasoning: string | null,
	content: string,
): PhaseBCandidate | null {
	if (question.question_type !== "fill_blank") return null;
	const base = findFillCandidate(reasoning, content);
	if (base) {
		const values = base.candidateValues ?? [];
		const suspicious =
			values.length === 0 ||
			values.some((value) => /^\s*[:：]|^\s*[、，,]|[。！？!?；;]/u.test(value)) ||
			values.some((value) => /^[\s`$*#_.-]+$/u.test(value));
		if (!suspicious) return base;
	}
	const source = content.trim().length > 0 ? content : (reasoning ?? "");
	const channel: PhaseBCandidate["channel"] = content.trim().length > 0 ? "content" : "reasoning_content";
	if (source.trim().length === 0) return null;
	const lines = splitLinesWithOffsets(source);
	const nonEmpty = lines.filter((li) => li.line.trim().length > 0);
	if (nonEmpty.length < 2) return null;
	const lastLi = nonEmpty[nonEmpty.length - 1];
	const lastRaw = lastLi.line.trim();
	if (/[。！？!?；;]/u.test(lastRaw)) return null;
	const normalizedLast = normalizeFillValueV9(question, lastRaw);
	if (!normalizedLast.ok || normalizedLast.rule === "v9_fill_blank_suffix_sentence") return null;
	const startIndex = Math.max(0, nonEmpty.length - 12);
	for (let headerIndex = nonEmpty.length - 2; headerIndex >= startIndex; headerIndex--) {
		const headerLi = nonEmpty[headerIndex];
		const header = parseConclusionHeaderV9(headerLi.line);
		if (!header) continue;
		if (header.payload.length > 0) {
			const normalizedInline = normalizeFillValueV9(question, header.payload);
			if (!normalizedInline.ok || normalizedInline.rule === "v9_fill_blank_suffix_sentence") continue;
			return {
				kind: "fill",
				channel,
				span: { start: headerLi.start, end: headerLi.end },
				line: headerLi.index + 1,
				fragment: source.slice(headerLi.start, headerLi.end),
				candidateKeys: null,
				candidateValues: [normalizedInline.value],
			};
		}
		let safe = true;
		for (let index = headerIndex + 1; index < nonEmpty.length - 1; index++) {
			const text = nonEmpty[index].line.trim();
			if (isExampleIntroLine(text) || isRetractionLine(text) || isNegativeOrHypotheticalLine(text)) {
				safe = false;
				break;
			}
			if (parseConclusionHeaderV9(text)) {
				safe = false;
				break;
			}
		}
		if (!safe) continue;
		return {
			kind: "fill",
			channel,
			span: { start: headerLi.start, end: lastLi.end },
			line: headerLi.index + 1,
			fragment: source.slice(headerLi.start, lastLi.end),
			candidateKeys: null,
			candidateValues: [normalizedLast.value],
		};
	}
	return null;
}

function isAbstentionPayloadV9(payload: string): boolean {
	if (isAbstentionText(payload)) return true;
	const atoms = payload.split(/[，,。.!！?？;；\s]+/u).filter((atom) => atom.length > 0);
	return atoms.length > 0 && atoms.every((atom) => isAbstentionText(atom));
}

type ConclusionHeader = { readonly payload: string; readonly rules: readonly string[] };

function blockingFillOutcomeCommon(
	question: BlindQuestion,
	content: string,
	legacy: RecoveryOutcome,
	parseHeader: (rawLine: string) => ConclusionHeader | null,
	normalize: (question: BlindQuestion, rawValue: string) => V9FillNormalization,
): RecoveryOutcomeV8 | null {
	const globalSignal = scanGlobalConflictSignals(question, content, []);
	if (globalSignal) {
		if (globalSignal.kind === "abstention") {
			return { status: "missing_prediction", detail: globalSignal.detail, evidence: globalSignal.evidence };
		}
		if (globalSignal.kind === "retraction") {
			return { status: "parse_error", detail: globalSignal.detail, evidence: globalSignal.evidence };
		}
	}
	const abstentionEvidence: V8Evidence[] = [];
	const explicitConclusions: { readonly value: string; readonly evidence: V8Evidence }[] = [];
	for (const li of splitLinesWithOffsets(content)) {
		const trimmed = li.line.trim();
		if (trimmed.length === 0) continue;
		const header = parseHeader(trimmed);
		if (!header || header.payload.length === 0) continue;
		const span = { start: li.start, end: li.end };
		const evidence: V8Evidence = {
			channel: "content",
			source: "v9_terminal_conclusion_header",
			span,
			line: li.index + 1,
			rules: [...new Set(["v9_terminal_conclusion_header", ...header.rules.map((rule) => `v9_wrapper_${rule}`)])],
			excerpt: excerptOf(content, span),
		};
		if (isAbstentionPayloadV9(header.payload)) {
			abstentionEvidence.push(evidence);
			continue;
		}
		const normalized = normalize(question, header.payload);
		if (normalized.ok && normalized.rule !== "v9_fill_blank_suffix_sentence") {
			explicitConclusions.push({ value: JSON.stringify([normalized.value]), evidence });
		}
	}
	if (abstentionEvidence.length > 0) {
		return { status: "missing_prediction", detail: "explicit abstention", evidence: abstentionEvidence };
	}
	if (legacy.status === "missing_prediction" && /abstention/u.test(legacy.detail)) {
		return { status: "missing_prediction", detail: "explicit abstention", evidence: legacyEvidence(legacy) };
	}
	if (new Set(explicitConclusions.map((item) => item.value)).size > 1) {
		return {
			status: "conflict",
			detail: "conflicting explicit final conclusions in content",
			evidence: explicitConclusions.map((item) => item.evidence),
		};
	}
	return null;
}

/**
 * Blocks terminal-zone fill recovery when the response explicitly retracts, abstains, or states
 * conflicting final conclusions. Returning here guarantees no valid lock and no Phase B dispatch.
 */
function blockingFillOutcomeV9(
	question: BlindQuestion,
	content: string,
	legacy: RecoveryOutcome,
): RecoveryOutcomeV8 | null {
	return blockingFillOutcomeCommon(question, content, legacy, parseConclusionHeaderV9, normalizeFillValueV9);
}

/**
 * Runs the deterministic D-stage collector with text-recover-v9. v7/v8 remain available above for
 * read-only replay; v9 revalidates every fill_blank legacy-valid value before locking it.
 */
export function analyzeCompletionV9(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: { readonly partial?: boolean },
): RecoveryOutcomeV8 {
	const incomplete = incompleteCompletionOutcome(completion, gate);
	if (incomplete) return incomplete;
	if (question.question_type !== "fill_blank") {
		return analyzeCompletionV8(question, completion, gate);
	}
	const content = completion.content ?? "";
	const reasoning = completion.reasoningContent ?? "";
	const legacy = analyzeCompletion(question, completion);
	if (legacy.status === "valid") {
		if (completion.finishReason === "stop") {
			const overturned = legacyDeclarationOverturn(legacy, content, reasoning);
			if (overturned) return overturned;
		}
		const revalidated = revalidateLegacyFillV9(question, legacy);
		if (revalidated.kind === "valid") return revalidated.outcome;
		const blocking = blockingFillOutcomeV9(question, content, legacy);
		if (blocking) return blocking;
		const terminal = extractTerminalConclusionFillV9(question, content);
		if (terminal) return terminal;
		const candidate = findFillCandidateV9(question, reasoning, content);
		if (candidate) {
			return {
				status: "needs_reformat",
				detail: "clear fill conclusion fragment requires constrained transcription",
				candidate,
				evidence: revalidated.evidence,
			};
		}
		return {
			status: "parse_error",
			detail: revalidated.detail,
			evidence: revalidated.evidence,
		};
	}
	const blocking = blockingFillOutcomeV9(question, content, legacy);
	if (blocking) return blocking;
	const v8 = analyzeCompletionV8(question, completion, gate);
	if (
		v8.status === "conflict" ||
		v8.status === "truncated" ||
		v8.status === "protocol_loss" ||
		v8.status === "invalid_format"
	) {
		return v8;
	}
	const terminal = extractTerminalConclusionFillV9(question, content);
	if (terminal) return terminal;
	if (v8.status === "valid") {
		const predictions: string[] = [];
		const rules = new Set<string>(["v9_fill_revalidated_v8"]);
		let validValues = true;
		for (const raw of v8.prediction) {
			const normalized = normalizeFillValueV9(question, String(raw));
			if (!normalized.ok) {
				validValues = false;
				break;
			}
			predictions.push(normalized.value);
			rules.add(normalized.rule);
			for (const wrapper of normalized.wrappers) rules.add(`v9_wrapper_${wrapper}`);
		}
		if (!validValues) {
			const candidate = findFillCandidateV9(question, reasoning, content);
			if (candidate) {
				return {
					status: "needs_reformat",
					detail: "clear fill conclusion fragment requires constrained transcription",
					candidate,
					evidence: v8.evidence,
				};
			}
			return {
				status: "parse_error",
				detail: "fill v8 value is a full sentence, process list, or explanation, not an unambiguous single answer",
				evidence: v8.evidence,
			};
		}
		const evidence = v8.evidence.map((item) => ({
			...item,
			rules: [...new Set([...item.rules, ...rules])],
		}));
		return {
			...v8,
			prediction: predictions,
			rules: [...new Set([...v8.rules, ...rules])],
			evidence,
			legacyPreserved: false,
		};
	}
	if (v8.status === "needs_reformat") return v8;
	if (v8.status === "parse_error" || v8.status === "missing_prediction") {
		const candidate = findFillCandidateV9(question, reasoning, content);
		if (candidate) {
			return {
				status: "needs_reformat",
				detail: "clear fill conclusion fragment requires constrained transcription",
				candidate,
				evidence: v8.evidence,
			};
		}
	}
	return v8;
}

const V10_CONCLUSION_HEADER =
	/^(?:最终选择|最终答案|最终结论|最终结果|正确答案|正确选项|答案|结论|故填)(?:\s*[:：]\s*(.*)|\s*(?:为|是)\s*[:：]?\s*(.*)|\s*)$/u;
const V10_PROCESS_EVIDENCE_CUE = /(?:依次|分别|第一个|第二个|第三个|步骤|过程|中间结果|先.*再|然后|计算结果依次)/u;
const V10_UNCERTAIN_OR_NEGATED =
	/(?:[?？]|不确定|无法确定|不能确定|难以确定|待定|尚未|可能|也许|或许|猜测|如果|假如|假设|除非|是否|还是|不对|错误|不选|排除|UNDETERMINED|maybe|perhaps|possibly|unsure|uncertain|guess|if\b|unless)/iu;

function parseConclusionHeaderV10(rawLine: string): ConclusionHeader | null {
	const trimmed = rawLine.trim();
	if (trimmed.length === 0) return null;
	if (isExampleIntroLine(trimmed) || isRetractionLine(trimmed) || isNegativeOrHypotheticalLine(trimmed)) return null;
	const heading = stripMarkdownHeadingPrefix(trimmed);
	let text = heading.text.trim();
	const rules: string[] = [];
	if (heading.heading) rules.push("markdown_heading");
	let previous = "";
	while (text !== previous) {
		previous = text;
		const paired = stripPairedWrappers(text);
		if (paired.text !== text) {
			text = paired.text.trim();
			rules.push(...paired.wrappers);
			continue;
		}
		const wrappedLabel = /^(\*\*|__)([^*_]+)\1(\s*[:：].*)$/u.exec(text);
		if (wrappedLabel) {
			text = `${wrappedLabel[2] ?? ""}${wrappedLabel[3] ?? ""}`.trim();
			rules.push("bold");
		}
	}
	const match = V10_CONCLUSION_HEADER.exec(text);
	if (!match) return null;
	const payload = (match[1] ?? match[2] ?? "").trim();
	return { payload, rules: [...new Set(rules)] };
}

const V10_CHOICE_QUALIFIER =
	/\s*(?:均|都|全)?\s*(?:(?:为|是)\s*(?:正确|符合题意|符合条件)?|正确|符合题意|符合条件)\s*(?:的)?\s*(?:选项|答案)?\s*$/u;

function pureChoiceKeyListV10(rawPayload: string): string | null {
	const unwrapped = unwrapWholeDecorations(rawPayload);
	const text = stripTrailingSentencePunctuation(unwrapped.text).trim();
	if (text.length === 0) return null;
	const cleaned = text.replace(V10_CHOICE_QUALIFIER, "").trim();
	const candidates = cleaned.length > 0 && cleaned !== text ? [text, cleaned] : [text];
	for (const candidate of candidates) {
		const pure =
			/^(?:(?:选项|option|choice|answer)\s*)?([A-Za-z](?:\s*(?:、|,|，|\/|\||&|和|与|及|以及|\s+and\s+)\s*[A-Za-z])*)\s*$/iu.exec(
				toAsciiWidth(candidate),
			);
		if (pure) return pure[1] ?? "";
	}
	return null;
}

function parseChoiceConclusionPayloadV10(question: BlindQuestion, rawPayload: string): readonly string[] | null {
	const unwrapped = unwrapWholeDecorations(rawPayload);
	const text = stripTrailingSentencePunctuation(unwrapped.text).trim();
	if (text.length === 0) return null;
	const cleaned = text.replace(V10_CHOICE_QUALIFIER, "").trim();
	const candidates = cleaned.length > 0 && cleaned !== text ? [text, cleaned] : [text];
	for (const candidate of candidates) {
		const direct = parseChoicePayload(question, candidate);
		if (direct.kind === "valid" && direct.clean) return direct.prediction;
		const pure = pureChoiceKeyListV10(candidate);
		if (pure !== null) {
			const keys = splitKeysFromTokens(question, pure, true);
			if (keys && keys.length > 0) {
				if (question.question_type === "single_choice") return keys.length === 1 ? keys : null;
				return [...new Set(keys)].sort();
			}
		}
	}
	return null;
}

type ChoiceClaimV10 = {
	readonly line: LineInfo;
	readonly keys: readonly string[];
	readonly rule: string;
};

function extractChoiceClaimsV10(question: BlindQuestion, content: string): readonly ChoiceClaimV10[] {
	const lines = splitLinesWithOffsets(content);
	const nonEmpty = lines.filter((li) => li.line.trim().length > 0);
	const nextNonEmpty = (li: LineInfo): LineInfo | null => {
		const index = nonEmpty.findIndex((item) => item.index === li.index);
		return index >= 0 && index + 1 < nonEmpty.length ? nonEmpty[index + 1] : null;
	};
	const claims: ChoiceClaimV10[] = [];
	const seen = new Set<string>();
	const add = (line: LineInfo, keys: readonly string[], rule: string): void => {
		const serialized = JSON.stringify(keys);
		const key = `${line.index}:${serialized}`;
		if (seen.has(key)) return;
		seen.add(key);
		claims.push({ line, keys, rule });
	};
	for (const li of lines) {
		const trimmed = li.line.trim();
		if (trimmed.length === 0) continue;
		if (isExampleIntroLine(trimmed) || isRetractionLine(trimmed) || isNegativeOrHypotheticalLine(trimmed)) continue;
		const header = parseConclusionHeaderV10(trimmed);
		if (header) {
			if (header.payload.length > 0) {
				const keys = parseChoiceConclusionPayloadV10(question, header.payload);
				if (keys) add(li, keys, "v10_choice_conclusion_header");
				continue;
			}
			const next = nextNonEmpty(li);
			if (next && !parseConclusionHeaderV10(next.line.trim())) {
				const keys = parseChoiceConclusionPayloadV10(question, next.line.trim());
				if (keys) add(next, keys, "v10_choice_cross_line");
			}
			continue;
		}
		const cue = extractProseFinalCue(trimmed);
		if (cue) {
			const keys = parseChoiceConclusionPayloadV10(question, cue.payload);
			if (keys) {
				add(li, keys, "v10_choice_prose_cue");
				continue;
			}
		}
		const marker = parseMarkerLine(trimmed);
		if (marker && (marker.kind === "marker" || marker.kind === "sentence") && marker.payload.length > 0) {
			const keys = parseChoiceConclusionPayloadV10(question, marker.payload);
			if (keys) add(li, keys, "v10_choice_marker");
		}
	}
	return claims;
}

function choiceTailQuestionsV10(tail: string): boolean {
	const lines = tail
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length === 0) return false;
	return lines.some((line) => isRetractionLine(line) || V10_UNCERTAIN_OR_NEGATED.test(line));
}

function hasProcessListCueV10(line: string): boolean {
	return V10_PROCESS_EVIDENCE_CUE.test(line);
}

function findEquationV10(text: string): { readonly lhs: string; readonly rhs: string } | "multiple" | null {
	const indexes = [...text.matchAll(/[=＝]/gu)].map((match) => match.index ?? -1);
	if (indexes.length === 0) return null;
	if (indexes.length > 1) return "multiple";
	const index = indexes[0];
	return { lhs: text.slice(0, index), rhs: text.slice(index + 1) };
}

function normalizeExpressionCompareV10(value: string): string {
	const stripped = stripFillOuterWrappersV9(value).text.trim();
	let mapped = "";
	for (const ch of toAsciiWidth(stripped)) mapped += SUPERSCRIPT_MAP[ch] ?? ch;
	return mapped.replace(/\s+/gu, "");
}

function questionBlankLhsV10(question: BlindQuestion): string | null {
	const matches = [...question.question.matchAll(new RegExp(V9_FILL_BLANK_PATTERN.source, "gu"))];
	if (matches.length !== 1) return null;
	const match = matches[0];
	if (match.index === undefined) return null;
	const prefix = question.question.slice(0, match.index).trimEnd();
	if (!/[=＝]$/u.test(prefix)) return null;
	let lhs = prefix.slice(0, -1).trim();
	const separators = ["：", ":", "，", ",", "；", ";", "。", "\n"];
	let separator = -1;
	for (const mark of separators) separator = Math.max(separator, lhs.lastIndexOf(mark));
	if (separator >= 0) lhs = lhs.slice(separator + 1).trim();
	if (lhs.length === 0) return null;
	return normalizeExpressionCompareV10(lhs);
}

type FillNormalizer = (question: BlindQuestion, rawValue: string) => V9FillNormalization;
type FillCleanCheck = (value: string) => boolean;

function extractQuestionMatchedEquationRhsCore(
	question: BlindQuestion,
	rawValue: string,
	isClean: FillCleanCheck,
): string | null {
	const unwrapped = stripTrailingSentencePunctuation(rawValue.trim());
	const stripped = stripFillOuterWrappersV9(unwrapped);
	const direct = stripped.text.trim();
	if (direct.length === 0) return null;
	const equation = findEquationV10(direct);
	if (!equation || equation === "multiple") return null;
	const lhs = questionBlankLhsV10(question);
	if (lhs === null) return null;
	if (normalizeExpressionCompareV10(equation.lhs) !== lhs) return null;
	let rhs = stripTrailingSentencePunctuation(equation.rhs.trim());
	rhs = stripFillOuterWrappersV9(rhs).text.trim();
	const template = fillBlankTemplateV9(question);
	if (template && rhs.length > template.suffix.length && rhs.endsWith(template.suffix)) {
		const withoutSuffix = rhs.slice(0, rhs.length - template.suffix.length).trim();
		const suffixStripped = stripFillOuterWrappersV9(withoutSuffix).text.trim();
		if (suffixStripped.length > 0 && isClean(suffixStripped)) rhs = suffixStripped;
	}
	if (rhs.length === 0 || !isClean(rhs)) return null;
	return rhs;
}

function extractQuestionMatchedEquationRhsV10(question: BlindQuestion, rawValue: string): string | null {
	return extractQuestionMatchedEquationRhsCore(question, rawValue, isCleanFillValueV9);
}

function extractQuestionMatchedEquationRhsV11(question: BlindQuestion, rawValue: string): string | null {
	const display = stripDisplayLayerFillV11(rawValue);
	return extractQuestionMatchedEquationRhsCore(question, display.text, isCleanFillValueV11);
}

const V11_HTML_FORMAT_TAG = /<\/?(?:b|strong|em|i|u|code|mark|small)\s*>/giu;
const V11_SENTENCE_TRAILING_VALUE =
	/^([\s\S]{2,100}?)(为|是|等于|＝|=)\s*((?:\*\*|__)[^*\n]+(?:\*\*|__)|`[^`\n]+`|\$\$[^$\n]+\$\$|\$[^$\n]+\$|\\\([^)\n]+\\\)|\\\[[^\]\n]+\\\]|[^\s。．.!！?？，,;；:：]+)\s*[。．.!！?？]$/u;

type V11SentenceValue = {
	readonly prefixBase: string;
	readonly copula: string;
	readonly valueRaw: string;
};

function hasAlternativeFillAnnotationV11(value: string): boolean {
	return /或/u.test(value) || /[（(]\s*(?:or|and\/or)\b/iu.test(value);
}

function isCleanFillValueV11(value: string): boolean {
	const text = value.trim();
	if (!isCleanFillValueV9(text)) return false;
	// Fullwidth sentence period and alternative annotations are display/prose, never a single value.
	if (/[．]/u.test(text)) return false;
	if (hasAlternativeFillAnnotationV11(text)) return false;
	return true;
}

function stripDisplayLayerFillV11(raw: string): { readonly text: string; readonly wrappers: readonly string[] } {
	let text = raw.trim();
	const wrappers: string[] = [];
	let changed = true;
	while (changed) {
		changed = false;
		const quote = /^>[ \t]*([\s\S]+)$/u.exec(text);
		if (quote) {
			const remainder = (quote[1] ?? "").trim();
			// Strip a Markdown blockquote marker only when a comparison/value remains; a bare "> 3"
			// answer keeps its relational sign.
			if (remainder.length > 0 && /[<>=≤≥≠]/u.test(remainder)) {
				text = remainder;
				wrappers.push("md_blockquote");
				changed = true;
			}
		}
	}
	const withoutHtml = text.replace(V11_HTML_FORMAT_TAG, "").trim();
	if (withoutHtml !== text) {
		text = withoutHtml;
		wrappers.push("html_format_tag");
	}
	return { text, wrappers: [...new Set(wrappers)] };
}

function parseSentenceTrailingValueV11(text: string): V11SentenceValue | null {
	const match = V11_SENTENCE_TRAILING_VALUE.exec(text.trim());
	if (!match) return null;
	return {
		prefixBase: (match[1] ?? "").trim(),
		copula: (match[2] ?? "").trim(),
		valueRaw: (match[3] ?? "").trim(),
	};
}

function normalizeSentenceClauseV11(text: string): string {
	return text
		.replace(/\*\*|__|`|\$|\\\(|\\\)|\\\[|\\\]/gu, "")
		.replace(/[，,。．；;：:、\s]+/gu, "")
		.replace(/是|等于|＝|=/gu, "为");
}

function sentenceValueAllowedV11(question: BlindQuestion, fullText: string, sentence: V11SentenceValue): boolean {
	if (!/[\u4e00-\u9fff]/u.test(sentence.prefixBase)) return false;
	if (/[\p{N}<>=≤≥≠]/u.test(sentence.prefixBase)) return false;
	if (/[\r\n]/u.test(fullText)) return false;
	if (
		isExampleIntroLine(fullText) ||
		isRetractionLine(fullText) ||
		isNegativeOrHypotheticalLine(fullText) ||
		V10_UNCERTAIN_OR_NEGATED.test(fullText) ||
		hasProcessListCueV10(fullText)
	) {
		return false;
	}
	const matches = [...question.question.matchAll(new RegExp(V9_FILL_BLANK_PATTERN.source, "gu"))];
	if (matches.length !== 1 || matches[0].index === undefined) return false;
	const questionPrefix = normalizeSentenceClauseV11(question.question.slice(0, matches[0].index));
	if (questionPrefix.length === 0) return false;
	const prefix = normalizeSentenceClauseV11(`${sentence.prefixBase}${sentence.copula}`);
	const strippedLead = prefix.replace(/^(?:因此|所以|故|综上(?:所述)?|那么|则|即|由此(?:可得|可知)?|可得|于是)+/u, "");
	return [prefix, strippedLead].some((candidate) => candidate.length > 0 && questionPrefix.endsWith(candidate));
}

function normalizeFillValueV10(question: BlindQuestion, rawValue: string): V9FillNormalization {
	const stripped = stripFillOuterWrappersV9(rawValue);
	const wrappers = [...stripped.wrappers];
	const direct = stripped.text.trim();
	const equation = findEquationV10(direct);
	if (equation === "multiple") {
		return {
			ok: false,
			detail: "fill equation has multiple equals signs and cannot be locked as a single value",
			wrappers,
		};
	}
	if (equation) {
		const rhs = extractQuestionMatchedEquationRhsV10(question, direct);
		if (rhs !== null) {
			return { ok: true, value: rhs, wrappers, rule: "v10_question_matched_rhs" };
		}
		return {
			ok: false,
			detail:
				"fill equation left-hand side does not match the question blank or its right-hand side is not a clean value",
			wrappers,
		};
	}
	const template = fillBlankTemplateV9(question);
	if (direct.length > 0 && isCleanFillValueV9(direct)) {
		if (template && direct.endsWith(template.suffix)) {
			const withoutSuffix = direct.slice(0, direct.length - template.suffix.length).trim();
			const suffixStripped = stripFillOuterWrappersV9(withoutSuffix);
			if (suffixStripped.text.length > 0 && isCleanFillValueV9(suffixStripped.text)) {
				return {
					ok: true,
					value: suffixStripped.text,
					wrappers: [...new Set([...wrappers, ...suffixStripped.wrappers])],
					rule: "v9_fill_blank_suffix_unit",
				};
			}
		}
		return {
			ok: true,
			value: direct,
			wrappers,
			rule: wrappers.length > 0 ? "v9_fill_display_wrapper" : "v9_fill_clean_value",
		};
	}
	if (template) {
		const sentence = extractFillSentenceTemplateV9(rawValue, template.suffix);
		if (sentence) {
			return {
				ok: true,
				value: sentence.value,
				wrappers: [...new Set([...wrappers, ...sentence.wrappers])],
				rule: "v9_fill_blank_suffix_sentence",
			};
		}
	}
	return {
		ok: false,
		detail: "fill value is a full sentence, process list, or explanation, not an unambiguous single answer",
		wrappers,
	};
}

function normalizeFillValueV11(question: BlindQuestion, rawValue: string): V9FillNormalization {
	const display = stripDisplayLayerFillV11(rawValue);
	const wrappers: string[] = [...display.wrappers];
	let working = display.text;
	let sentenceExtracted = false;
	const sentence = parseSentenceTrailingValueV11(working);
	if (sentence) {
		if (!sentenceValueAllowedV11(question, working, sentence)) {
			return {
				ok: false,
				detail: "fill value is a whole-sentence explanation, not an unambiguous single answer",
				wrappers: [...new Set(wrappers)],
			};
		}
		const extracted = stripFillOuterWrappersV9(sentence.valueRaw);
		const extractedText = extracted.text.trim();
		if (extractedText.length === 0 || !isCleanFillValueV11(extractedText)) {
			return {
				ok: false,
				detail: "fill value is a whole-sentence explanation, not an unambiguous single answer",
				wrappers: [...new Set(wrappers)],
			};
		}
		working = sentence.valueRaw;
		wrappers.push(...extracted.wrappers);
		sentenceExtracted = true;
	}
	const stripped = stripFillOuterWrappersV9(working);
	wrappers.push(...stripped.wrappers);
	const direct = stripped.text.trim();
	const equation = findEquationV10(direct);
	if (equation === "multiple") {
		return {
			ok: false,
			detail: "fill equation has multiple equals signs and cannot be locked as a single value",
			wrappers: [...new Set(wrappers)],
		};
	}
	if (equation) {
		const rhs = extractQuestionMatchedEquationRhsV11(question, direct);
		if (rhs !== null) {
			return { ok: true, value: rhs, wrappers: [...new Set(wrappers)], rule: "v10_question_matched_rhs" };
		}
		return {
			ok: false,
			detail:
				"fill equation left-hand side does not match the question blank or its right-hand side is not a clean value",
			wrappers: [...new Set(wrappers)],
		};
	}
	const template = fillBlankTemplateV9(question);
	if (direct.length > 0 && isCleanFillValueV11(direct)) {
		if (!sentenceExtracted && template && direct.endsWith(template.suffix)) {
			const withoutSuffix = direct.slice(0, direct.length - template.suffix.length).trim();
			const suffixStripped = stripFillOuterWrappersV9(withoutSuffix);
			if (suffixStripped.text.length > 0 && isCleanFillValueV11(suffixStripped.text)) {
				return {
					ok: true,
					value: suffixStripped.text,
					wrappers: [...new Set([...wrappers, ...suffixStripped.wrappers])],
					rule: "v9_fill_blank_suffix_unit",
				};
			}
		}
		return {
			ok: true,
			value: direct,
			wrappers: [...new Set(wrappers)],
			rule: sentenceExtracted
				? "v11_sentence_terminal_value"
				: wrappers.length > 0
					? "v9_fill_display_wrapper"
					: "v9_fill_clean_value",
		};
	}
	if (hasAlternativeFillAnnotationV11(direct)) {
		return {
			ok: false,
			detail: "fill value contains an alternative annotation and is not an unambiguous single answer",
			wrappers: [...new Set(wrappers)],
		};
	}
	if (template) {
		const sentence = extractFillSentenceTemplateV9(working, template.suffix);
		if (sentence) {
			return {
				ok: true,
				value: sentence.value,
				wrappers: [...new Set([...wrappers, ...sentence.wrappers])],
				rule: "v9_fill_blank_suffix_sentence",
			};
		}
	}
	return {
		ok: false,
		detail: "fill value is a full sentence, process list, or explanation, not an unambiguous single answer",
		wrappers: [...new Set(wrappers)],
	};
}

function blockingFillOutcomeV10(
	question: BlindQuestion,
	content: string,
	legacy: RecoveryOutcome,
): RecoveryOutcomeV8 | null {
	return blockingFillOutcomeCommon(question, content, legacy, parseConclusionHeaderV10, normalizeFillValueV10);
}

function blockingFillOutcomeV11(
	question: BlindQuestion,
	content: string,
	legacy: RecoveryOutcome,
): RecoveryOutcomeV8 | null {
	return blockingFillOutcomeCommon(question, content, legacy, parseConclusionHeaderV10, normalizeFillValueV11);
}

function revalidateLegacyFillV10(
	question: BlindQuestion,
	legacy: Extract<RecoveryOutcome, { status: "valid" }>,
	version: "v10" | "v11" = "v10",
	normalize: FillNormalizer = normalizeFillValueV10,
): LegacyFillRevalidationV9 {
	const predictions: string[] = [];
	const rules = new Set<string>([
		"v9_fill_revalidated_legacy",
		version === "v11" ? "v11_fill_revalidated_legacy" : "v10_fill_revalidated_legacy",
	]);
	for (const raw of legacy.prediction) {
		const normalized = normalize(question, String(raw));
		if (!normalized.ok) {
			const evidence = legacyEvidence(legacy).map((item) => ({
				...item,
				rules: [...new Set([...item.rules, "v9_fill_rejected_whole_sentence"])],
			}));
			return { kind: "rejected", detail: normalized.detail, evidence };
		}
		predictions.push(normalized.value);
		rules.add(normalized.rule);
		for (const wrapper of normalized.wrappers) rules.add(`v9_wrapper_${wrapper}`);
	}
	const evidence = legacyEvidence(legacy).map((item) => ({
		...item,
		rules: [...new Set([...item.rules, ...rules])],
	}));
	const allTool = evidence.length > 0 && evidence.every((item) => item.channel === "tool");
	return {
		kind: "valid",
		outcome: {
			status: "valid",
			prediction: predictions,
			source: legacy.source,
			rawPrediction: legacy.rawPrediction,
			recoveredFromReasoning: legacy.recoveredFromReasoning,
			channel: legacy.recoveredFromReasoning ? "reasoning_conclusion" : allTool ? "tool" : "content",
			rules: [...rules],
			evidence,
			legacyPreserved: false,
		},
	};
}

function revalidateLegacyFillV11(
	question: BlindQuestion,
	legacy: Extract<RecoveryOutcome, { status: "valid" }>,
): LegacyFillRevalidationV9 {
	return revalidateLegacyFillV10(question, legacy, "v11", normalizeFillValueV11);
}

function terminalFillOutcomeV10(
	question: BlindQuestion,
	content: string,
	headerLi: LineInfo,
	header: ConclusionHeader,
	valueLi: LineInfo,
	rawValue: string,
	normalize: FillNormalizer = normalizeFillValueV10,
): RecoveryOutcomeV8 | null {
	const normalized = normalize(question, rawValue);
	if (!normalized.ok) return null;
	if (normalized.rule === "v9_fill_blank_suffix_sentence") return null;
	const headerRules = ["v10_terminal_conclusion_header", ...header.rules.map((rule) => `v9_wrapper_${rule}`)];
	const valueRules = [
		"v10_terminal_independent_value",
		normalized.rule,
		...normalized.wrappers.map((wrapper) => `v9_wrapper_${wrapper}`),
		...headerRules,
	];
	const headerSpan = { start: headerLi.start, end: headerLi.end };
	const valueSpan = { start: valueLi.start, end: valueLi.end };
	const evidence: V8Evidence[] = [
		{
			channel: "content",
			source: "v10_terminal_conclusion_header",
			span: headerSpan,
			line: headerLi.index + 1,
			rules: [...new Set(headerRules)],
			excerpt: excerptOf(content, headerSpan),
		},
		{
			channel: "content",
			source: "v10_terminal_independent_value",
			span: valueSpan,
			line: valueLi.index + 1,
			rules: [...new Set(valueRules)],
			excerpt: excerptOf(content, valueSpan),
		},
	];
	return {
		status: "valid",
		prediction: [normalized.value],
		source: "v10_terminal_conclusion_value",
		rawPrediction: rawValue,
		recoveredFromReasoning: false,
		channel: "content",
		rules: [...new Set(valueRules)],
		evidence,
		legacyPreserved: false,
	};
}

function normalizeDerivedComparableV10(value: string): string {
	let text = stripFillOuterWrappersV9(value).text.trim();
	text = text.replace(/\^\s*\{?\s*\\circ\s*\}?/gu, "");
	text = text.replace(/\\circ/gu, "");
	text = text.replace(/[°º度]\s*$/u, "").trim();
	return text.replace(/\s+/gu, "");
}

function extractDerivedIndependentFillV10(
	question: BlindQuestion,
	content: string,
	nonEmpty: readonly LineInfo[],
	normalize: FillNormalizer = normalizeFillValueV10,
	isClean: FillCleanCheck = isCleanFillValueV9,
): RecoveryOutcomeV8 | null {
	if (nonEmpty.length < 2) return null;
	const last = nonEmpty[nonEmpty.length - 1];
	const previous = nonEmpty[nonEmpty.length - 2];
	if (last.index <= previous.index + 1) return null;
	const raw = last.line.trim();
	if (raw.length === 0 || /[。！？!?；;]/u.test(raw)) return null;
	if (parseConclusionHeaderV10(raw)) return null;
	if (raw.startsWith("$$") || raw.startsWith("\\[") || /[=＝]/u.test(raw)) return null;
	if (isExampleIntroLine(raw) || isRetractionLine(raw) || isNegativeOrHypotheticalLine(raw)) return null;
	const normalized = normalize(question, raw);
	if (!normalized.ok || normalized.rule === "v9_fill_blank_suffix_sentence") return null;
	const template = fillBlankTemplateV9(question);
	const compareFinal = normalizeDerivedComparableV10(normalized.value);
	if (compareFinal.length === 0) return null;
	const scanStart = Math.max(0, nonEmpty.length - 13);
	for (let index = nonEmpty.length - 2; index >= scanStart; index--) {
		const li = nonEmpty[index];
		const text = li.line.trim();
		if (isExampleIntroLine(text) || isRetractionLine(text) || isNegativeOrHypotheticalLine(text)) continue;
		const equality = Math.max(text.lastIndexOf("="), text.lastIndexOf("＝"));
		if (equality < 0) continue;
		let rhs = text.slice(equality + 1).trim();
		let previousRhs = "";
		while (rhs !== previousRhs) {
			previousRhs = rhs;
			rhs = rhs.replace(/[。．.!！?？;；]+$/u, "").trim();
			if (rhs.endsWith("$")) {
				rhs = rhs.slice(0, -1).trim();
				continue;
			}
			if (rhs.endsWith("\\)")) {
				rhs = rhs.slice(0, -2).trim();
				continue;
			}
			if (rhs.endsWith("\\]")) {
				rhs = rhs.slice(0, -2).trim();
			}
		}
		if (rhs.length === 0 || !isClean(rhs)) return null;
		let compareRhs = normalizeDerivedComparableV10(rhs);
		if (template && template.suffix.length > 0 && compareRhs.endsWith(template.suffix)) {
			compareRhs = compareRhs.slice(0, compareRhs.length - template.suffix.length);
		}
		if (compareRhs !== compareFinal) return null;
		const valueRules = [
			"v10_terminal_independent_value",
			"v10_derived_result_match",
			normalized.rule,
			...normalized.wrappers.map((wrapper) => `v9_wrapper_${wrapper}`),
		];
		const equationSpan = lineSpan(li);
		const valueSpan = lineSpan(last);
		return {
			status: "valid",
			prediction: [normalized.value],
			source: "v10_terminal_derived_value",
			rawPrediction: raw,
			recoveredFromReasoning: false,
			channel: "content",
			rules: [...new Set(valueRules)],
			evidence: [
				{
					channel: "content",
					source: "v10_derived_result_match",
					span: equationSpan,
					line: li.index + 1,
					rules: ["v10_derived_result_match"],
					excerpt: excerptOf(content, equationSpan),
				},
				{
					channel: "content",
					source: "v10_terminal_independent_value",
					span: valueSpan,
					line: last.index + 1,
					rules: [...new Set(valueRules)],
					excerpt: excerptOf(content, valueSpan),
				},
			],
			legacyPreserved: false,
		};
	}
	return null;
}

function extractTerminalAnswerFillV10(
	question: BlindQuestion,
	content: string,
	normalize: FillNormalizer = normalizeFillValueV10,
	isClean: FillCleanCheck = isCleanFillValueV9,
	rhsExtractor: (question: BlindQuestion, rawValue: string) => string | null = extractQuestionMatchedEquationRhsV10,
	displayClean: ((raw: string) => string) | null = null,
): RecoveryOutcomeV8 | null {
	if (content.trim().length === 0) return null;
	const blanks = [...question.question.matchAll(new RegExp(V9_FILL_BLANK_PATTERN.source, "gu"))].length;
	if (blanks !== 1) return null;
	const lines = splitLinesWithOffsets(content);
	const nonEmpty = lines.filter((li) => li.line.trim().length > 0);
	if (nonEmpty.length === 0) return null;
	const lastLine = nonEmpty[nonEmpty.length - 1];
	const startIndex = Math.max(0, nonEmpty.length - 24);
	for (let headerIndex = nonEmpty.length - 1; headerIndex >= startIndex; headerIndex--) {
		const headerLi = nonEmpty[headerIndex];
		const header = parseConclusionHeaderV10(headerLi.line);
		if (!header) continue;
		const previous = headerIndex > 0 ? nonEmpty[headerIndex - 1].line.trim() : "";
		if (isExampleIntroLine(previous) || isRetractionLine(previous)) continue;
		if (header.payload.length > 0) {
			if (headerIndex !== nonEmpty.length - 1) continue;
			return terminalFillOutcomeV10(question, content, headerLi, header, headerLi, header.payload, normalize);
		}
		if (headerIndex >= nonEmpty.length - 1) continue;
		let safe = true;
		for (let index = headerIndex + 1; index < nonEmpty.length - 1; index++) {
			const text = nonEmpty[index].line.trim();
			if (isExampleIntroLine(text) || isRetractionLine(text) || isNegativeOrHypotheticalLine(text)) {
				safe = false;
				break;
			}
			if (parseConclusionHeaderV10(text)) {
				safe = false;
				break;
			}
			const marker = parseMarkerLine(text);
			if (marker && (marker.payload.length > 0 || marker.kind === "header")) {
				safe = false;
				break;
			}
			if (extractProseFinalCue(text)) {
				safe = false;
				break;
			}
		}
		if (!safe) continue;
		const rawValue = lastLine.line.trim();
		if (/[。！？!?；;]/u.test(rawValue)) continue;
		if (parseConclusionHeaderV10(rawValue)) continue;
		const lastMarker = parseMarkerLine(rawValue);
		if (lastMarker && lastMarker.payload.length > 0) continue;
		return terminalFillOutcomeV10(question, content, headerLi, header, lastLine, rawValue, normalize);
	}
	const derived = extractDerivedIndependentFillV10(question, content, nonEmpty, normalize, isClean);
	if (derived) return derived;
	const lastRaw = lastLine.line.trim();
	if (
		!isExampleIntroLine(lastRaw) &&
		!isRetractionLine(lastRaw) &&
		!isNegativeOrHypotheticalLine(lastRaw) &&
		!parseConclusionHeaderV10(lastRaw)
	) {
		const rawForEquation = displayClean ? displayClean(lastRaw) : lastRaw;
		const equationLine = stripFillOuterWrappersV9(stripTrailingSentencePunctuation(rawForEquation)).text.trim();
		const equation = findEquationV10(equationLine);
		if (equation && equation !== "multiple") {
			const rhs = rhsExtractor(question, equationLine);
			if (rhs !== null) {
				const span = lineSpan(lastLine);
				return {
					status: "valid",
					prediction: [rhs],
					source: "v10_question_matched_rhs",
					rawPrediction: lastRaw,
					recoveredFromReasoning: false,
					channel: "content",
					rules: ["v10_question_matched_rhs"],
					evidence: [
						{
							channel: "content",
							source: "v10_question_matched_rhs",
							span,
							line: lastLine.index + 1,
							rules: ["v10_question_matched_rhs"],
							excerpt: excerptOf(content, span),
						},
					],
					legacyPreserved: false,
				};
			}
		}
	}
	const trimmed = content.trim();
	if (
		nonEmpty.length === 1 &&
		!/[\r\n]/u.test(trimmed) &&
		!trimmed.startsWith("$$") &&
		!trimmed.startsWith("\\[") &&
		!/[=＝]/u.test(trimmed)
	) {
		const normalized = normalize(question, trimmed);
		if (normalized.ok && normalized.rule !== "v9_fill_blank_suffix_sentence") {
			const span = lineSpan(nonEmpty[0]);
			return {
				status: "valid",
				prediction: [normalized.value],
				source: "v10_whole_body_value",
				rawPrediction: trimmed,
				recoveredFromReasoning: false,
				channel: "content",
				rules: ["v10_whole_body_value", normalized.rule],
				evidence: [
					{
						channel: "content",
						source: "v10_whole_body_value",
						span,
						line: 1,
						rules: ["v10_whole_body_value", normalized.rule],
						excerpt: excerptOf(content, span),
					},
				],
				legacyPreserved: false,
			};
		}
	}
	return null;
}

function extractTerminalAnswerFillV11(question: BlindQuestion, content: string): RecoveryOutcomeV8 | null {
	return extractTerminalAnswerFillV10(
		question,
		content,
		normalizeFillValueV11,
		isCleanFillValueV11,
		extractQuestionMatchedEquationRhsV11,
		(raw) => stripDisplayLayerFillV11(raw).text,
	);
}

function phaseBLineUsableV10(line: string): boolean {
	const trimmed = line.trim();
	if (trimmed.length === 0) return false;
	if (isExampleIntroLine(trimmed) || isRetractionLine(trimmed) || isNegativeOrHypotheticalLine(trimmed)) return false;
	if (V10_UNCERTAIN_OR_NEGATED.test(trimmed)) return false;
	if (hasProcessListCueV10(trimmed)) return false;
	if (/^(?:[-+]\s|\*\s|\d+[.)、]\s|```|FINAL_ANSWER\b)/u.test(trimmed)) return false;
	return true;
}

function openCandidateV10(
	source: string,
	channel: PhaseBCandidate["channel"],
	first: LineInfo,
	last: LineInfo,
	rule: string,
): PhaseBCandidate {
	return {
		kind: "fill",
		channel,
		span: { start: first.start, end: last.end },
		line: first.index + 1,
		fragment: source.slice(first.start, last.end),
		candidateKeys: null,
		candidateValues: null,
		rule,
	};
}

function openChoiceCandidateV10(
	source: string,
	channel: PhaseBCandidate["channel"],
	first: LineInfo,
	last: LineInfo,
	rule: string,
): PhaseBCandidate {
	return {
		kind: "choice",
		channel,
		span: { start: first.start, end: last.end },
		line: first.index + 1,
		fragment: source.slice(first.start, last.end),
		candidateKeys: null,
		candidateValues: null,
		rule,
	};
}

const V10_FILL_PROSE_CONCLUSION =
	/^(?:因此|所以|故|综上(?:所述)?)?[，,：:\s]*(?:最终|最后|正确)?(?:答案|结论|故填|应填|正确答案|最终选择|结果为)\s*(?:是|为|[:：])\s*(.+)$/u;

function findFillPhaseBCandidateOpenV10(
	question: BlindQuestion,
	content: string,
	normalize: FillNormalizer = normalizeFillValueV10,
): PhaseBCandidate | null {
	if (question.question_type !== "fill_blank" || content.trim().length === 0) return null;
	const nonEmpty = splitLinesWithOffsets(content).filter((li) => li.line.trim().length > 0);
	if (nonEmpty.length === 0) return null;
	const tail = nonEmpty.slice(-12);
	for (let offset = tail.length - 1; offset >= 0; offset--) {
		const li = tail[offset];
		const trimmed = li.line.trim();
		if (!phaseBLineUsableV10(trimmed)) continue;
		const header = parseConclusionHeaderV10(trimmed);
		if (header) {
			if (
				header.payload.length > 0 &&
				!isAbstentionPayloadV9(header.payload) &&
				!isDecorativeFillFragment(header.payload)
			) {
				return openCandidateV10(content, "content", li, li, "v10_phase_b_conclusion_header");
			}
			if (header.payload.length === 0) {
				const absoluteIndex = nonEmpty.findIndex((item) => item.index === li.index);
				const next = absoluteIndex >= 0 ? nonEmpty[absoluteIndex + 1] : undefined;
				if (
					next &&
					next.line.trim().length > 0 &&
					!isDecorativeFillFragment(next.line.trim()) &&
					!parseConclusionHeaderV10(next.line.trim()) &&
					phaseBLineUsableV10(next.line.trim())
				) {
					return openCandidateV10(content, "content", li, next, "v10_phase_b_conclusion_header_pair");
				}
			}
			continue;
		}
		const proseCue =
			extractProseFinalCue(trimmed) ??
			(() => {
				const match = V10_FILL_PROSE_CONCLUSION.exec(trimmed);
				return match ? { payload: (match[1] ?? "").trim(), rule: "v10_phase_b_prose_conclusion" } : null;
			})();
		if (
			proseCue &&
			proseCue.payload.length > 0 &&
			!isAbstentionPayloadV9(proseCue.payload) &&
			!isDecorativeFillFragment(proseCue.payload)
		) {
			return openCandidateV10(content, "content", li, li, "v10_phase_b_prose_conclusion");
		}
		if (offset === tail.length - 1 && nonEmpty.length >= 2) {
			const previous = nonEmpty[nonEmpty.length - 2];
			if (
				li.index > previous.index + 1 &&
				!/[=＝]/u.test(trimmed) &&
				!trimmed.startsWith("$$") &&
				!trimmed.startsWith("\\[") &&
				normalize(question, trimmed).ok
			) {
				return openCandidateV10(content, "content", li, li, "v10_phase_b_standalone_value");
			}
		}
	}
	return null;
}

function findFillPhaseBCandidateOpenV11(question: BlindQuestion, content: string): PhaseBCandidate | null {
	return findFillPhaseBCandidateOpenV10(question, content, normalizeFillValueV11);
}

function choiceLineHasOptionKeyV10(question: BlindQuestion, line: string): boolean {
	const keys = Object.keys(question.choices);
	for (const key of keys) {
		const pattern = new RegExp(`(?:^|[^A-Za-z])${key}(?:$|[^A-Za-z])`, "u");
		if (pattern.test(line)) return true;
	}
	return false;
}

function findChoicePhaseBCandidateOpenV10(question: BlindQuestion, content: string): PhaseBCandidate | null {
	if (question.question_type === "fill_blank" || content.trim().length === 0) return null;
	const nonEmpty = splitLinesWithOffsets(content).filter((li) => li.line.trim().length > 0);
	if (nonEmpty.length === 0) return null;
	const tail = nonEmpty.slice(-12);
	for (let offset = tail.length - 1; offset >= 0; offset--) {
		const li = tail[offset];
		const trimmed = li.line.trim();
		if (!phaseBLineUsableV10(trimmed)) continue;
		const header = parseConclusionHeaderV10(trimmed);
		if (header) {
			const payloadKeys = choiceKeysInLineV10(question, header.payload);
			const uniqueForSingle = question.question_type !== "single_choice" || payloadKeys.length <= 1;
			if (header.payload.length > 0 && choiceLineHasOptionKeyV10(question, header.payload) && uniqueForSingle) {
				return openChoiceCandidateV10(content, "content", li, li, "v10_phase_b_choice_conclusion");
			}
			if (header.payload.length === 0) {
				const absoluteIndex = nonEmpty.findIndex((item) => item.index === li.index);
				const next = absoluteIndex >= 0 ? nonEmpty[absoluteIndex + 1] : undefined;
				if (
					next &&
					phaseBLineUsableV10(next.line.trim()) &&
					choiceLineHasOptionKeyV10(question, next.line.trim()) &&
					(question.question_type !== "single_choice" ||
						choiceKeysInLineV10(question, next.line.trim()).length <= 1)
				) {
					return openChoiceCandidateV10(content, "content", li, next, "v10_phase_b_choice_conclusion_pair");
				}
			}
			continue;
		}
		const cue = extractProseFinalCue(trimmed);
		if (
			cue &&
			cue.payload.length > 0 &&
			choiceLineHasOptionKeyV10(question, cue.payload) &&
			(question.question_type !== "single_choice" || choiceKeysInLineV10(question, cue.payload).length <= 1)
		) {
			return openChoiceCandidateV10(content, "content", li, li, "v10_phase_b_choice_conclusion");
		}
		const marker = parseMarkerLine(trimmed);
		if (
			marker &&
			(marker.kind === "marker" || marker.kind === "sentence") &&
			marker.payload.length > 0 &&
			choiceLineHasOptionKeyV10(question, marker.payload) &&
			(question.question_type !== "single_choice" || choiceKeysInLineV10(question, marker.payload).length <= 1)
		) {
			return openChoiceCandidateV10(content, "content", li, li, "v10_phase_b_choice_conclusion");
		}
	}
	return null;
}

function choiceKeysInLineV10(question: BlindQuestion, line: string): readonly string[] {
	const keys: string[] = [];
	for (const key of Object.keys(question.choices)) {
		const pattern = new RegExp(`(?:^|[^A-Za-z])${key}(?:$|[^A-Za-z])`, "u");
		if (pattern.test(line)) keys.push(key);
	}
	return keys;
}

function pureConclusionHeaderClaimsV10(
	question: BlindQuestion,
	content: string,
): readonly { readonly keys: readonly string[]; readonly line: LineInfo; readonly rule: string }[] {
	const claims: { readonly keys: readonly string[]; readonly line: LineInfo; readonly rule: string }[] = [];
	for (const li of splitLinesWithOffsets(content)) {
		const trimmed = li.line.trim();
		if (trimmed.length === 0) continue;
		if (isExampleIntroLine(trimmed) || isRetractionLine(trimmed) || isNegativeOrHypotheticalLine(trimmed)) continue;
		const header = parseConclusionHeaderV10(trimmed);
		if (!header || header.payload.length === 0 || isAbstentionPayloadV9(header.payload)) continue;
		if (pureChoiceKeyListV10(header.payload) === null) continue;
		const keys = parseChoiceConclusionPayloadV10(question, header.payload);
		if (keys) claims.push({ keys, line: li, rule: "v10_choice_conclusion_header" });
	}
	return claims;
}

function choiceConflictEvidenceV10(
	content: string,
	claims: readonly { readonly keys: readonly string[]; readonly line: LineInfo; readonly rule: string }[],
): readonly V8Evidence[] {
	return claims.map((item) => ({
		channel: "content" as const,
		source: item.rule,
		span: lineSpan(item.line),
		line: item.line.index + 1,
		rules: [item.rule],
		excerpt: excerptOf(content, lineSpan(item.line)),
	}));
}

function analyzeChoiceV10(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: { readonly partial?: boolean },
): RecoveryOutcomeV8 {
	const content = completion.content ?? "";
	const v8 = analyzeCompletionV8(question, completion, gate);
	if (v8.status !== "parse_error") {
		if (v8.status === "valid") {
			const pureHeaders = pureConclusionHeaderClaimsV10(question, content);
			const headerKeys = new Set(pureHeaders.map((item) => JSON.stringify(item.keys)));
			if (headerKeys.size > 1) {
				return {
					status: "conflict",
					detail: "conflicting explicit final conclusions in content",
					evidence: choiceConflictEvidenceV10(content, pureHeaders),
				};
			}
			if (pureHeaders.length > 0) {
				const v8Keys =
					question.question_type === "multiple_choice" ? [...new Set(v8.prediction)].sort() : v8.prediction;
				if (JSON.stringify(pureHeaders[0].keys) !== JSON.stringify(v8Keys)) {
					return {
						status: "conflict",
						detail: "v8 valid answer disagrees with explicit v10 conclusion header",
						evidence: choiceConflictEvidenceV10(content, pureHeaders),
					};
				}
			}
		}
		return v8;
	}
	const globalSignal = scanGlobalConflictSignals(question, content, []);
	if (globalSignal) {
		if (globalSignal.kind === "abstention") {
			return { status: "missing_prediction", detail: globalSignal.detail, evidence: globalSignal.evidence };
		}
		if (globalSignal.kind === "retraction") {
			return { status: "parse_error", detail: globalSignal.detail, evidence: globalSignal.evidence };
		}
		return { status: "conflict", detail: globalSignal.detail, evidence: globalSignal.evidence };
	}
	const claims = extractChoiceClaimsV10(question, content);
	const unparsedHeaders: LineInfo[] = [];
	for (const li of splitLinesWithOffsets(content)) {
		const trimmed = li.line.trim();
		if (trimmed.length === 0) continue;
		const header = parseConclusionHeaderV10(trimmed);
		if (!header || header.payload.length === 0) continue;
		if (isAbstentionPayloadV9(header.payload)) continue;
		if (parseChoiceConclusionPayloadV10(question, header.payload)) continue;
		if (pureChoiceKeyListV10(header.payload) !== null && choiceKeysInLineV10(question, header.payload).length > 0) {
			unparsedHeaders.push(li);
		}
	}
	if (claims.length === 0) {
		if (unparsedHeaders.length > 0) {
			const open = findChoicePhaseBCandidateOpenV10(question, content);
			return open ? { ...v8, candidate: open } : v8;
		}
		const open = findChoicePhaseBCandidateOpenV10(question, content);
		return open ? { ...v8, candidate: open } : v8;
	}
	if (unparsedHeaders.length > 0) {
		return {
			status: "parse_error",
			detail: "conclusion header payload is not a unique option set",
			evidence: choiceConflictEvidenceV10(content, claims),
		};
	}
	const distinct = new Set(claims.map((item) => JSON.stringify(item.keys)));
	if (distinct.size > 1) {
		return {
			status: "conflict",
			detail: "conflicting explicit final conclusions in content",
			evidence: choiceConflictEvidenceV10(content, claims),
		};
	}
	const lastClaim = claims[claims.length - 1];
	if (choiceTailQuestionsV10(content.slice(lastClaim.line.end))) {
		return {
			status: "parse_error",
			detail: "post-declaration text questions the final conclusion",
			evidence: choiceConflictEvidenceV10(content, claims),
		};
	}
	const keys = claims[0].keys;
	if (question.question_type === "single_choice" && keys.length !== 1) {
		return { status: "parse_error", detail: "single_choice conclusion contains multiple option keys", evidence: [] };
	}
	const prediction = question.question_type === "multiple_choice" ? [...new Set(keys)].sort() : [...keys];
	return {
		status: "valid",
		prediction,
		source: "v10_choice_consistent_claims",
		rawPrediction: lastClaim.line.line.trim(),
		recoveredFromReasoning: false,
		channel: "content",
		rules: [
			...new Set([
				"v10_choice_consistent_claims",
				...(claims.length > 1 ? ["v10_choice_first_last_agree"] : []),
				...claims.map((item) => item.rule),
			]),
		],
		evidence: choiceConflictEvidenceV10(content, claims),
		legacyPreserved: false,
	};
}

/**
 * Runs the deterministic D-stage collector with text-recover-v10. v7/v8/v9 remain read-only
 * compatible. Conflict, abstention, retraction and truncation gates stay in front; only normal-stop
 * responses receive the v10 terminal/decorated conclusion recovery and open Phase B candidates.
 */
function analyzeCompletionFillVersioned(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate: { readonly partial?: boolean } | undefined,
	version: "v10" | "v11",
): RecoveryOutcomeV8 {
	const incomplete = incompleteCompletionOutcome(completion, gate);
	if (incomplete) return incomplete;
	if (completion.finishReason !== "stop") {
		return analyzeCompletionV9(question, completion, gate);
	}
	if (question.question_type !== "fill_blank") {
		return analyzeChoiceV10(question, completion, gate);
	}
	const content = completion.content ?? "";
	const reasoning = completion.reasoningContent ?? "";
	const legacy = analyzeCompletion(question, completion);
	const isV11 = version === "v11";
	const blockingFill = isV11 ? blockingFillOutcomeV11 : blockingFillOutcomeV10;
	const terminalFill = isV11 ? extractTerminalAnswerFillV11 : extractTerminalAnswerFillV10;
	const normalizeFill = isV11 ? normalizeFillValueV11 : normalizeFillValueV10;
	const openFillCandidate = isV11 ? findFillPhaseBCandidateOpenV11 : findFillPhaseBCandidateOpenV10;
	if (legacy.status === "valid") {
		const overturned = legacyDeclarationOverturn(legacy, content, reasoning);
		if (overturned) return overturned;
		const wholeTrimmed = content.trim();
		if (!/[\r\n]/u.test(wholeTrimmed) && wholeTrimmed.startsWith("$$") && wholeTrimmed.endsWith("$$")) {
			return {
				status: "parse_error",
				detail: "display math block is not accepted as a whole-body fill answer",
				evidence: legacyEvidence(legacy),
			};
		}
		const revalidated = isV11 ? revalidateLegacyFillV11(question, legacy) : revalidateLegacyFillV10(question, legacy);
		if (revalidated.kind === "valid") return revalidated.outcome;
		const blocking = blockingFill(question, content, legacy);
		if (blocking) return blocking;
		const terminal = terminalFill(question, content);
		if (terminal) return terminal;
		if (isV11 && /alternative annotation|whole-sentence explanation/u.test(revalidated.detail)) {
			return { status: "parse_error", detail: revalidated.detail, evidence: revalidated.evidence };
		}
		const candidate = findFillCandidateV9(question, reasoning, content);
		if (candidate) {
			return {
				status: "needs_reformat",
				detail: "clear fill conclusion fragment requires constrained transcription",
				candidate,
				evidence: revalidated.evidence,
			};
		}
		return { status: "parse_error", detail: revalidated.detail, evidence: revalidated.evidence };
	}
	const blocking = blockingFill(question, content, legacy);
	if (blocking) return blocking;
	const v8 = analyzeCompletionV8(question, completion, gate);
	if (
		v8.status === "conflict" ||
		v8.status === "truncated" ||
		v8.status === "protocol_loss" ||
		v8.status === "invalid_format"
	) {
		return v8;
	}
	const terminal = terminalFill(question, content);
	if (terminal) return terminal;
	if (v8.status === "valid") {
		const predictions: string[] = [];
		const rules = new Set<string>(["v9_fill_revalidated_v8"]);
		let validValues = true;
		for (const raw of v8.prediction) {
			const normalized = normalizeFill(question, String(raw));
			if (!normalized.ok) {
				validValues = false;
				break;
			}
			predictions.push(normalized.value);
			rules.add(normalized.rule);
			for (const wrapper of normalized.wrappers) rules.add(`v9_wrapper_${wrapper}`);
		}
		if (!validValues) {
			const candidate = findFillCandidateV9(question, reasoning, content);
			if (candidate) {
				return {
					status: "needs_reformat",
					detail: "clear fill conclusion fragment requires constrained transcription",
					candidate,
					evidence: v8.evidence,
				};
			}
			return {
				status: "parse_error",
				detail: "fill v8 value is a full sentence, process list, or explanation, not an unambiguous single answer",
				evidence: v8.evidence,
			};
		}
		const evidence = v8.evidence.map((item) => ({ ...item, rules: [...new Set([...item.rules, ...rules])] }));
		return {
			...v8,
			prediction: predictions,
			rules: [...new Set([...v8.rules, ...rules])],
			evidence,
			legacyPreserved: false,
		};
	}
	if (v8.status === "needs_reformat") return v8;
	if (v8.status === "parse_error" || v8.status === "missing_prediction") {
		const candidate = findFillCandidateV9(question, reasoning, content);
		if (candidate) {
			return {
				status: "needs_reformat",
				detail: "clear fill conclusion fragment requires constrained transcription",
				candidate,
				evidence: v8.evidence,
			};
		}
	}
	if (v8.status === "parse_error" && content.trim().length > 0) {
		const open = openFillCandidate(question, content);
		if (open) return { ...v8, candidate: open };
	}
	return v8;
}

export function analyzeCompletionV10(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: { readonly partial?: boolean },
): RecoveryOutcomeV8 {
	return analyzeCompletionFillVersioned(question, completion, gate, "v10");
}

/**
 * Runs the deterministic D-stage collector with text-recover-v11. v10 behavior is preserved
 * read-only in analyzeCompletionV10; v11 adds generic display-layer fill cleaning (Markdown
 * blockquote, harmless HTML, whole-sentence guard and alternative-annotation rejection).
 */
export function analyzeCompletionV11(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: { readonly partial?: boolean },
): RecoveryOutcomeV8 {
	return analyzeCompletionFillVersioned(question, completion, gate, "v11");
}

/** Returns the Phase B candidate carried by a needs_reformat or v10 parse_error outcome. */
export function phaseBCandidateOf(outcome: RecoveryOutcomeV8): PhaseBCandidate | null {
	if (outcome.status === "needs_reformat") return outcome.candidate;
	if (outcome.status === "parse_error") return outcome.candidate ?? null;
	return null;
}

export type PhaseBResult =
	| { readonly status: "accepted"; readonly prediction: readonly string[]; readonly gate: "V_verified" }
	| { readonly status: "undetermined"; readonly detail: string }
	| { readonly status: "rejected"; readonly detail: string };

export type ParsedPhaseBSubmission =
	| { readonly kind: "prediction"; readonly prediction: readonly string[] }
	| { readonly kind: "undetermined"; readonly detail: string }
	| { readonly kind: "invalid"; readonly detail: string };

function jsonTextHasDuplicateKeys(text: string): boolean {
	let index = 0;
	const skipWhitespace = (): void => {
		while (index < text.length && /[\t\n\r ]/u.test(text[index])) index++;
	};
	const parseString = (): string => {
		const start = index;
		index++;
		while (index < text.length) {
			if (text[index] === "\\") {
				index += 2;
				continue;
			}
			if (text[index] === '"') {
				index++;
				return JSON.parse(text.slice(start, index)) as string;
			}
			index++;
		}
		return "";
	};
	const parseValue = (): boolean => {
		skipWhitespace();
		const ch = text[index];
		if (ch === "{") {
			index++;
			skipWhitespace();
			const keys = new Set<string>();
			if (text[index] === "}") {
				index++;
				return false;
			}
			while (index < text.length) {
				skipWhitespace();
				if (text[index] !== '"') return false;
				const key = parseString();
				if (keys.has(key)) return true;
				keys.add(key);
				skipWhitespace();
				if (text[index] !== ":") return false;
				index++;
				if (parseValue()) return true;
				skipWhitespace();
				if (text[index] === ",") {
					index++;
					continue;
				}
				if (text[index] === "}") {
					index++;
					return false;
				}
				return false;
			}
			return false;
		}
		if (ch === "[") {
			index++;
			skipWhitespace();
			if (text[index] === "]") {
				index++;
				return false;
			}
			while (index < text.length) {
				if (parseValue()) return true;
				skipWhitespace();
				if (text[index] === ",") {
					index++;
					continue;
				}
				if (text[index] === "]") {
					index++;
					return false;
				}
				return false;
			}
			return false;
		}
		if (ch === '"') {
			parseString();
			return false;
		}
		while (index < text.length && !/[\s,\]}]/u.test(text[index])) index++;
		return false;
	};
	return parseValue();
}

/** Parses the strict Phase B JSON envelope: one object, no prose/fences/thinking, no duplicate keys. */
export function parsePhaseBSubmission(question: BlindQuestion, content: string): ParsedPhaseBSubmission {
	const text = content.trim();
	if (text.length === 0) return { kind: "invalid", detail: "empty Phase B content" };
	if (!text.startsWith("{") || !text.endsWith("}")) {
		return { kind: "invalid", detail: "Phase B content must be exactly one JSON object without prose or fences" };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text) as unknown;
	} catch {
		return { kind: "invalid", detail: "Phase B content is not valid JSON" };
	}
	if (jsonTextHasDuplicateKeys(text)) return { kind: "invalid", detail: "Phase B JSON has duplicate object keys" };
	if (!isPlainObject(raw)) return { kind: "invalid", detail: "Phase B result must be a JSON object" };
	const keys = Object.keys(raw);
	const status = raw.status;
	if (status === "undetermined") {
		if (keys.length !== 1) return { kind: "invalid", detail: "undetermined Phase B object must contain only status" };
		return { kind: "undetermined", detail: "Phase B returned status=undetermined" };
	}
	if (status !== "answered") {
		return { kind: "invalid", detail: "Phase B status must be answered or undetermined" };
	}
	if (keys.length !== 2 || !("answers" in raw)) {
		return { kind: "invalid", detail: "answered Phase B object must contain only status and answers" };
	}
	const answers = raw.answers;
	if (
		!Array.isArray(answers) ||
		answers.length === 0 ||
		answers.length > 16 ||
		!answers.every((value) => typeof value === "string")
	) {
		return { kind: "invalid", detail: "answers must be a non-empty string array (max 16)" };
	}
	if (answers.some((value) => normalizeWidthTrim(value).length === 0)) {
		return { kind: "invalid", detail: "blank Phase B answer value" };
	}
	if (answers.some((value) => value === "UNDETERMINED")) {
		return { kind: "invalid", detail: "UNDETERMINED cannot appear in the answered branch" };
	}
	if (question.question_type === "single_choice") {
		if (answers.length !== 1) return { kind: "invalid", detail: "single_choice requires exactly one answer key" };
		const answer = answers[0];
		if (!(answer in question.choices)) return { kind: "invalid", detail: "answer is not a legal option key" };
		return { kind: "prediction", prediction: [answer] };
	}
	if (question.question_type === "multiple_choice") {
		const optionKeys = new Set(Object.keys(question.choices));
		const unique = [...new Set(answers as string[])];
		if (unique.length !== answers.length) return { kind: "invalid", detail: "duplicate option keys" };
		if (!unique.every((key) => optionKeys.has(key))) {
			return { kind: "invalid", detail: "answers contain a non-option key" };
		}
		return { kind: "prediction", prediction: unique.sort() };
	}
	return { kind: "prediction", prediction: [...(answers as string[])] };
}

const V10_FILL_VALUE_EXTENDER = /[\p{L}\p{N}\p{M}_+\-−－＋±×÷·^/\\√∞]/u;

/** True only when [start, end) is a complete value token, not a fragment of a number, sign, exponent, or fraction. */
function fillValueBoundariesOkV10(text: string, start: number, end: number): boolean {
	const before = start > 0 ? text[start - 1] : "";
	if (before === "." || before === "．") {
		if (/\d/u.test(text[start] ?? "")) return false;
	} else if (before.length > 0 && V10_FILL_VALUE_EXTENDER.test(before)) {
		return false;
	}
	const after = end < text.length ? text[end] : "";
	if (after === "." || after === "．") {
		if (/\d/u.test(text[end + 1] ?? "")) return false;
	} else if (after.length > 0 && V10_FILL_VALUE_EXTENDER.test(after)) {
		return false;
	}
	return true;
}

function findCompleteFillValueV10(text: string, value: string, from: number): number {
	let index = text.indexOf(value, from);
	while (index >= 0) {
		if (fillValueBoundariesOkV10(text, index, index + value.length)) return index;
		index = text.indexOf(value, index + 1);
	}
	return -1;
}

/**
 * Environment-side V gate: independently re-checks that a Phase B transcription is anchored in the
 * original Phase A evidence span, preserves values/order, and is not a guess or new computation.
 */
export function verifyPhaseBSubmission(input: {
	readonly question: BlindQuestion;
	readonly phaseA: ParsedCompletion;
	readonly dOutcome: RecoveryOutcomeV8;
	readonly submission: ParsedPhaseBSubmission;
	readonly phaseB?: {
		readonly finishReason: string;
		readonly partial?: boolean;
		readonly reasoningContent?: string | null;
	};
}): PhaseBResult {
	if (input.phaseB) {
		if (input.phaseB.partial === true || input.phaseB.finishReason !== "stop") {
			return { status: "rejected", detail: "V: Phase B response was truncated, partial, or not a normal stop" };
		}
		if ((input.phaseB.reasoningContent ?? "").trim().length > 0) {
			return { status: "rejected", detail: "V: Phase B response contains extra thinking content" };
		}
	}
	if (input.submission.kind === "undetermined") {
		return { status: "undetermined", detail: "Phase B returned UNDETERMINED; keep original Phase A anomaly" };
	}
	if (input.submission.kind === "invalid") return { status: "rejected", detail: input.submission.detail };
	const candidate = phaseBCandidateOf(input.dOutcome);
	if (!candidate) {
		return { status: "rejected", detail: "Phase B result not preceded by a D candidate" };
	}
	if (candidate.kind === "choice") {
		if (input.question.question_type === "fill_blank")
			return { status: "rejected", detail: "candidate/question type mismatch" };
		const valid = classifyChoiceArrayV8(input.question, input.submission.prediction);
		if (valid.kind !== "valid") return { status: "rejected", detail: `Phase B choice result invalid: ${valid.kind}` };
		const open = candidate.candidateKeys === null;
		if (!open) {
			if (!candidate.candidateKeys || candidate.candidateKeys.length === 0) {
				return { status: "rejected", detail: "D candidate has no anchored keys" };
			}
			if (JSON.stringify(valid.prediction) !== JSON.stringify(candidate.candidateKeys)) {
				return { status: "rejected", detail: "V: Phase B choice result differs from anchored D candidate keys" };
			}
		}
		if (input.question.question_type === "single_choice" && valid.prediction.length !== 1) {
			return { status: "rejected", detail: "single_choice requires exactly one key" };
		}
		const evidenceChannel = candidate.channel;
		const original = evidenceChannel === "content" ? input.phaseA.content : (input.phaseA.reasoningContent ?? "");
		if (
			candidate.span.start < 0 ||
			candidate.span.end > original.length ||
			candidate.span.start >= candidate.span.end
		) {
			return { status: "rejected", detail: "V: candidate span is outside original Phase A channel" };
		}
		const spanRaw = original.slice(candidate.span.start, candidate.span.end);
		const spanText = normalizeWidthTrim(spanRaw);
		if (spanText.length === 0) return { status: "rejected", detail: "V: empty Phase A evidence span" };
		if (
			isExampleIntroLine(spanText) ||
			isRetractionLine(spanText) ||
			isAbstentionText(spanText) ||
			/(?:示例|样例|例如|假设|猜测|可能|也许|撤回|撤销|作废|无法确定|UNDETERMINED|example|retract|guess|maybe|probably)/iu.test(
				spanText,
			)
		) {
			return { status: "rejected", detail: "V: candidate span is example, hypothetical, retracted, or uncertain" };
		}
		if (open && V10_UNCERTAIN_OR_NEGATED.test(spanText)) {
			return { status: "rejected", detail: "V: open candidate span is uncertain or negated" };
		}
		if (
			!/(?:答案|结论|故填|应填|选择|应选|选项|选|FINAL|Final|Answer|Conclusion|correct|option|choose|select)/iu.test(
				spanText,
			)
		) {
			return { status: "rejected", detail: "V: candidate span lacks a final-answer conclusion cue" };
		}
		if (open) {
			const anchoredKeys = [...choiceKeysInLineV10(input.question, spanText)].sort();
			const submittedKeys = [...new Set(valid.prediction)].sort();
			if (JSON.stringify(anchoredKeys) !== JSON.stringify(submittedKeys)) {
				return {
					status: "rejected",
					detail: "V: open choice result does not match the complete option key set in the candidate span",
				};
			}
		} else {
			for (const key of valid.prediction) {
				const keyPattern = new RegExp(`(?:^|[^A-Za-z])${key}(?:$|[^A-Za-z])`, "u");
				if (!keyPattern.test(spanText)) {
					return { status: "rejected", detail: `V: option key ${key} is not anchored in Phase A span` };
				}
			}
		}
		return { status: "accepted", prediction: valid.prediction, gate: "V_verified" };
	}
	if (candidate.kind === "fill") {
		if (input.question.question_type !== "fill_blank")
			return { status: "rejected", detail: "candidate/question type mismatch" };
		const valid = classifyFillValuesV8(input.submission.prediction);
		if (valid.kind !== "valid") return { status: "rejected", detail: `Phase B fill result invalid: ${valid.kind}` };
		const open = candidate.candidateValues === null;
		if (!open) {
			if (!candidate.candidateValues || candidate.candidateValues.length === 0) {
				return { status: "rejected", detail: "D candidate has no anchored fill values" };
			}
			if (JSON.stringify(valid.prediction) !== JSON.stringify(candidate.candidateValues)) {
				return { status: "rejected", detail: "V: Phase B fill values/order differ from anchored D candidate" };
			}
		}
		if (open) {
			const blankCount = [...input.question.question.matchAll(new RegExp(V9_FILL_BLANK_PATTERN.source, "gu"))]
				.length;
			if (blankCount >= 1 && valid.prediction.length !== blankCount) {
				return { status: "rejected", detail: "V: fill answer count differs from question blank count" };
			}
		}
		const original = candidate.channel === "content" ? input.phaseA.content : (input.phaseA.reasoningContent ?? "");
		if (
			candidate.span.start < 0 ||
			candidate.span.end > original.length ||
			candidate.span.start >= candidate.span.end
		) {
			return { status: "rejected", detail: "V: fill candidate span is outside original Phase A channel" };
		}
		const spanText = original.slice(candidate.span.start, candidate.span.end);
		if (normalizeWidthTrim(spanText).length === 0) {
			return { status: "rejected", detail: "V: empty fill evidence span" };
		}
		if (
			isExampleIntroLine(spanText) ||
			isRetractionLine(spanText) ||
			isAbstentionText(spanText.trim()) ||
			/(?:示例|样例|例如|假设|猜测|可能|也许|撤回|撤销|作废|无法确定|UNDETERMINED|example|retract|guess|maybe|probably)/iu.test(
				spanText,
			)
		) {
			return { status: "rejected", detail: "V: fill span is example, hypothetical, retracted, or uncertain" };
		}
		if (open && V10_UNCERTAIN_OR_NEGATED.test(spanText)) {
			return { status: "rejected", detail: "V: open fill span is uncertain or negated" };
		}
		const spanStripped = stripFillOuterWrappersV9(spanText).text.trim();
		const hasCue = /(?:答案|结论|故填|应填|分别|依次|解为|值为|是|为|[:：])/u.test(spanText);
		const standaloneOk = candidate.rule === "v10_phase_b_standalone_value" && isCleanFillValueV9(spanStripped);
		if (!hasCue && !standaloneOk) {
			return { status: "rejected", detail: "V: fill candidate span lacks a conclusion cue" };
		}
		const anchorText = open ? spanText.replace(/\*\*|__|`|\$|\\\(|\\\)|\\\[|\\\]/gu, "") : spanText;
		let cursor = 0;
		for (const value of valid.prediction) {
			const found = open ? findCompleteFillValueV10(anchorText, value, cursor) : anchorText.indexOf(value, cursor);
			if (found < 0) {
				return {
					status: "rejected",
					detail: open
						? `V: fill value "${value}" is not completely anchored in order in Phase A span`
						: `V: fill value "${value}" is not anchored in order in Phase A span`,
				};
			}
			cursor = found + value.length;
		}
		return { status: "accepted", prediction: valid.prediction, gate: "V_verified" };
	}
	return { status: "rejected", detail: "V: unhandled candidate kind" };
}

export function isV2RecoveryOutcomeValid(
	outcome: RecoveryOutcomeV8,
): outcome is Extract<RecoveryOutcomeV8, { status: "valid" }> {
	return outcome.status === "valid";
}
