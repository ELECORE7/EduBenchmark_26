/** Deterministic R1 recovery, R2 fragment extraction/verification and response analysis (text-recover-v7). */

import { isPlainObject, normalizeChoiceLabel, normalizeWidthTrim } from "./normalization.ts";
import { SUBMIT_ANSWER_TOOL_NAME } from "./prompts.ts";
import type { AnomalyReason, BlindQuestion, ParsedCompletion } from "./types.ts";

export type CandidateResult =
	| { readonly kind: "valid"; readonly prediction: readonly string[]; readonly raw: unknown }
	| { readonly kind: "invalid_format"; readonly detail: string; readonly raw?: unknown }
	| { readonly kind: "missing_prediction"; readonly detail: string }
	| { readonly kind: "parse_error"; readonly detail: string; readonly truncated?: boolean }
	| { readonly kind: "conflict"; readonly detail: string }
	| { readonly kind: "needs_reformat"; readonly fragment: RepairFragment };

export type RepairFragment = {
	readonly kind: "choice_tokens" | "fill_value";
	readonly raw: string;
	readonly expectedValues: readonly string[];
	readonly sourceLine: string;
};

export type DeclarationEvidence = {
	readonly source: string;
	readonly channel: string;
	readonly span: { readonly start: number; readonly end: number } | null;
	readonly line: number | null;
	readonly wrapper: string | null;
	readonly rules: readonly string[];
	readonly outcome: CandidateResult["kind"];
};

export type RecoveryOutcome = (
	| {
			readonly status: "valid";
			readonly prediction: readonly string[];
			readonly source: string;
			readonly rawPrediction: unknown;
			readonly recoveredFromReasoning: boolean;
	  }
	| { readonly status: "invalid_format"; readonly detail: string; readonly rawCandidate?: unknown }
	| { readonly status: "parse_error"; readonly detail: string; readonly evidence: readonly string[] }
	| { readonly status: "missing_prediction"; readonly detail: string }
	| { readonly status: "conflict"; readonly detail: string }
	| { readonly status: "needs_reformat"; readonly detail: string; readonly fragment: RepairFragment }
	| { readonly status: "truncated"; readonly detail: string }
	| { readonly status: "protocol_loss"; readonly detail: string }
) & { readonly declarationEvidence?: readonly DeclarationEvidence[] };

type ChoiceInfo = {
	readonly keys: readonly string[];
	readonly normalizedToKey: ReadonlyMap<string, string>;
	readonly textToKeys: ReadonlyMap<string, readonly string[]>;
};

function choiceInfo(question: BlindQuestion): ChoiceInfo {
	const normalizedToKey = new Map<string, string>();
	const textToKeys = new Map<string, string[]>();
	for (const [key, text] of Object.entries(question.choices)) {
		normalizedToKey.set(normalizeChoiceLabel(key), key);
		const normalizedText = normalizeWidthTrim(text);
		const existing = textToKeys.get(normalizedText) ?? [];
		existing.push(key);
		textToKeys.set(normalizedText, existing);
	}
	return { keys: Object.keys(question.choices), normalizedToKey, textToKeys };
}

type EntryMatch =
	| { readonly kind: "key"; readonly key: string }
	| { readonly kind: "keys"; readonly keys: readonly string[] }
	| { readonly kind: "blank" }
	| { readonly kind: "invalid"; readonly detail: string };

/** Maps a single array entry to one or more real option keys without consulting gold. */
function matchChoiceEntry(question: BlindQuestion, info: ChoiceInfo, entry: string): EntryMatch {
	const trimmed = normalizeWidthTrim(entry);
	if (trimmed.length === 0) return { kind: "blank" };
	const normalizedLabel = normalizeChoiceLabel(trimmed);
	const directKey = info.normalizedToKey.get(normalizedLabel);
	if (directKey) return { kind: "key", key: directKey };

	const textKeys = info.textToKeys.get(trimmed);
	if (textKeys && textKeys.length === 1) return { kind: "key", key: textKeys[0] };
	if (textKeys && textKeys.length > 1) return { kind: "invalid", detail: "option text maps to multiple keys" };

	// Explicit "A. option text" form: the text must exactly match the stated key's option.
	const labelled = /^([A-Za-z0-9Ａ-Ｚａ-ｚ０-９]{1,8})\s*[.、．:：]\s*(.+)$/su.exec(trimmed);
	if (labelled) {
		const key = info.normalizedToKey.get(normalizeChoiceLabel(labelled[1]));
		if (!key) return { kind: "invalid", detail: "option text label has no matching option key" };
		const expectedText = normalizeWidthTrim(question.choices[key]);
		if (normalizeWidthTrim(labelled[2]) !== expectedText) {
			return { kind: "invalid", detail: `option text does not match label ${key}` };
		}
		return { kind: "key", key };
	}

	// Compact multi-key token (e.g. "AC") only when every character is a real option key.
	if (normalizedLabel.length > 1) {
		let chars = "";
		for (let index = 0; index < trimmed.length; index++) {
			const code = trimmed.charCodeAt(index);
			if (code > 0x7f) {
				chars = "";
				break;
			}
			chars += trimmed[index];
		}
		if (chars.length > 1) {
			const keys: string[] = [];
			let allKeys = true;
			for (const char of normalizeChoiceLabel(chars)) {
				const key = info.normalizedToKey.get(char);
				if (!key) {
					allKeys = false;
					break;
				}
				keys.push(key);
			}
			if (allKeys) return { kind: "keys", keys };
		}
	}
	return { kind: "invalid", detail: "unknown option key" };
}

export function classifyChoicePrediction(question: BlindQuestion, raw: unknown): CandidateResult {
	if (raw === null) return { kind: "missing_prediction", detail: "prediction is null" };
	if (!Array.isArray(raw)) return { kind: "invalid_format", detail: "prediction must be an array", raw };
	if (raw.length === 0) return { kind: "missing_prediction", detail: "empty prediction array" };
	const info = choiceInfo(question);
	const keys: string[] = [];
	let blankCount = 0;
	for (const entry of raw) {
		if (typeof entry !== "string")
			return { kind: "invalid_format", detail: "prediction entries must be strings", raw };
		const match = matchChoiceEntry(question, info, entry);
		if (match.kind === "blank") {
			blankCount++;
			continue;
		}
		if (match.kind === "invalid") return { kind: "invalid_format", detail: match.detail, raw };
		if (match.kind === "key") keys.push(match.key);
		else keys.push(...match.keys);
	}
	if (blankCount === raw.length) return { kind: "missing_prediction", detail: "all prediction entries are blank" };
	if (blankCount > 0) return { kind: "invalid_format", detail: "blank entry mixed with answer values", raw };
	if (question.question_type === "single_choice") {
		if (keys.length !== 1) {
			return { kind: "invalid_format", detail: "single_choice requires exactly one option key", raw };
		}
		return { kind: "valid", prediction: [keys[0]], raw };
	}
	const unique = [...new Set(keys)].sort();
	return { kind: "valid", prediction: unique, raw };
}

export function classifyFillPrediction(raw: unknown): CandidateResult {
	if (raw === null) return { kind: "missing_prediction", detail: "prediction is null" };
	if (!Array.isArray(raw)) return { kind: "invalid_format", detail: "prediction must be an array", raw };
	if (raw.length === 0) return { kind: "missing_prediction", detail: "empty prediction array" };
	let blankCount = 0;
	for (const entry of raw) {
		if (typeof entry !== "string")
			return { kind: "invalid_format", detail: "prediction entries must be strings", raw };
		if (normalizeWidthTrim(entry).length === 0) blankCount++;
	}
	if (blankCount === raw.length) return { kind: "missing_prediction", detail: "all prediction entries are blank" };
	if (blankCount > 0) return { kind: "invalid_format", detail: "blank entry mixed with answer values", raw };
	return { kind: "valid", prediction: [...(raw as readonly string[])], raw };
}

type ChoiceSyntaxResult =
	| { readonly kind: "keys"; readonly keys: readonly string[] }
	| { readonly kind: "blank" }
	| { readonly kind: "invalid"; readonly detail: string }
	| { readonly kind: "ambiguous"; readonly detail: string }
	| { readonly kind: "not_syntax" };

/** Parses plain-text choice label syntax (no JSON, no arithmetic, no connector splitting). */
function parseChoiceSyntax(question: BlindQuestion, payload: string): ChoiceSyntaxResult {
	const trimmed = normalizeWidthTrim(payload);
	if (trimmed.length === 0) return { kind: "blank" };
	if (/[\r\n]/u.test(payload)) return { kind: "not_syntax" };
	const info = choiceInfo(question);
	// Explicit single-letter label wins over option full-text mapping (a key may equal another option's text).
	const directLabel = info.normalizedToKey.get(normalizeChoiceLabel(trimmed));
	if (directLabel) return { kind: "keys", keys: [directLabel] };
	const directText = info.textToKeys.get(trimmed);
	if (directText && directText.length === 1) return { kind: "keys", keys: [directText[0]] };
	if (directText && directText.length > 1) return { kind: "ambiguous", detail: "option text maps to multiple keys" };
	if (/^[[\]{}()（）]/u.test(trimmed) || /[[\]{}()（）]$/u.test(trimmed)) return { kind: "not_syntax" };
	const labelled = /^([A-Za-z0-9Ａ-Ｚａ-ｚ０-９]{1,8})\s*[.、．:：]\s*(.+)$/su.exec(trimmed);
	let labelledKey: string | undefined;
	if (labelled) {
		const key = info.normalizedToKey.get(normalizeChoiceLabel(labelled[1]));
		if (key) {
			labelledKey = key;
			if (normalizeWidthTrim(labelled[2]) === normalizeWidthTrim(question.choices[key])) {
				return { kind: "keys", keys: [key] };
			}
		}
	}
	const parts = trimmed.split(/[,，、;；\s]+/u).filter((part) => part.length > 0);
	const keys: string[] = [];
	const unknown: string[] = [];
	for (const part of parts) {
		const match = matchChoiceEntry(question, info, part);
		if (match.kind === "key") keys.push(match.key);
		else if (match.kind === "keys") keys.push(...match.keys);
		else if (match.kind === "blank") continue;
		else unknown.push(normalizeWidthTrim(part));
	}
	if (unknown.length === 0 && keys.length > 0) return { kind: "keys", keys };
	if (
		question.question_type === "multiple_choice" &&
		keys.length > 0 &&
		!/(?:或者|或|\bor\b)/iu.test(trimmed) &&
		unknown.every((token) => /^(?:和|与|及|and)$/iu.test(token))
	) {
		return { kind: "keys", keys };
	}
	if (/(?:或者|或|\bor\b|和|与|及|\band\b)/iu.test(trimmed)) {
		return { kind: "ambiguous", detail: "ambiguous connector between choices" };
	}
	if (labelledKey) return { kind: "invalid", detail: `option text does not match label ${labelledKey}` };
	if (unknown.length > 0) {
		const shortAsciiLabels = unknown.every((token) => /^[A-Za-z0-9]+$/.test(token) && token.length <= 2);
		if (shortAsciiLabels) return { kind: "invalid", detail: "unknown option key" };
	}
	return { kind: "not_syntax" };
}

type FillLexemeArrayResult =
	| { readonly ok: true; readonly values: readonly string[]; readonly numericUsed: boolean }
	| { readonly ok: false };

/** Strictly parses a JSON array of strings and raw JSON number tokens, preserving number spellings. */
function parseFillArrayWithNumberLexemes(source: string): FillLexemeArrayResult {
	let index = 0;
	const length = source.length;
	const skipWhitespace = (): void => {
		while (index < length) {
			const char = source[index];
			if (char === " " || char === "\t" || char === "\n" || char === "\r") index++;
			else break;
		}
	};
	const parseStringToken = (): string | null => {
		const start = index;
		index++;
		while (index < length) {
			const char = source[index];
			if (char === '"') {
				index++;
				try {
					const parsed = JSON.parse(source.slice(start, index)) as unknown;
					return typeof parsed === "string" ? parsed : null;
				} catch {
					return null;
				}
			}
			if (char === "\\") {
				index += 2;
				if (index > length) return null;
			} else {
				if (source.charCodeAt(index) < 0x20) return null;
				index++;
			}
		}
		return null;
	};
	skipWhitespace();
	if (source[index] !== "[") return { ok: false };
	index++;
	skipWhitespace();
	if (source[index] === "]") {
		index++;
		skipWhitespace();
		return index === length ? { ok: true, values: [], numericUsed: false } : { ok: false };
	}
	const values: string[] = [];
	let numericUsed = false;
	while (index < length) {
		skipWhitespace();
		if (source[index] === '"') {
			const parsedString = parseStringToken();
			if (parsedString === null) return { ok: false };
			values.push(parsedString);
		} else {
			const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(source.slice(index));
			if (!match) return { ok: false };
			const token = match[0];
			const next = source[index + token.length];
			if (next !== undefined && !/[ \t\r\n,\]]/u.test(next)) return { ok: false };
			if (!Number.isFinite(Number(token))) return { ok: false };
			values.push(token);
			numericUsed = true;
			index += token.length;
		}
		skipWhitespace();
		if (source[index] === ",") {
			index++;
			skipWhitespace();
			if (source[index] === "]") return { ok: false };
			continue;
		}
		if (source[index] === "]") {
			index++;
			skipWhitespace();
			return index === length ? { ok: true, values, numericUsed } : { ok: false };
		}
		return { ok: false };
	}
	return { ok: false };
}

type VisibleFillLexemeResult =
	| {
			readonly ok: true;
			readonly values: readonly string[];
			readonly numericUsed: boolean;
			readonly texUsed: boolean;
	  }
	| { readonly ok: false };

// Visible model responses sometimes contain TeX commands inside a JSON-looking string array. A single
// backslash before a known TeX command is preserved lexically; valid JSON double-backslash escapes keep
// their JSON meaning. Unknown escapes are rejected rather than guessed.
const TEX_CONTROL_WORDS = new Set([
	"alpha",
	"aligned",
	"angle",
	"approx",
	"arccos",
	"arcsin",
	"arctan",
	"array",
	"ast",
	"asymp",
	"bar",
	"because",
	"begin",
	"beta",
	"bf",
	"bmatrix",
	"bmod",
	"bot",
	"boxed",
	"bullet",
	"cap",
	"cases",
	"cdot",
	"cdots",
	"circ",
	"cos",
	"cot",
	"csc",
	"cup",
	"dashv",
	"ddots",
	"dfrac",
	"delta",
	"Delta",
	"diamond",
	"div",
	"dots",
	"dotsb",
	"dotsc",
	"dotsi",
	"dotsm",
	"dotso",
	"downarrow",
	"ell",
	"emptyset",
	"em",
	"end",
	"equiv",
	"exists",
	"fbox",
	"flat",
	"forall",
	"frac",
	"gamma",
	"Gamma",
	"ge",
	"geq",
	"gg",
	"gt",
	"hat",
	"hbar",
	"hspace",
	"in",
	"infty",
	"int",
	"it",
	"lambda",
	"Lambda",
	"langle",
	"lceil",
	"le",
	"left",
	"leftarrow",
	"Leftarrow",
	"leftrightarrow",
	"Leftrightarrow",
	"leq",
	"lg",
	"lim",
	"limits",
	"lfloor",
	"ln",
	"log",
	"longleftarrow",
	"Longleftarrow",
	"longleftrightarrow",
	"Longleftrightarrow",
	"longrightarrow",
	"Longrightarrow",
	"lt",
	"mapsto",
	"mathbb",
	"mathbf",
	"mathcal",
	"mathrm",
	"mathsf",
	"mathtt",
	"max",
	"mid",
	"min",
	"mod",
	"mp",
	"mu",
	"nabla",
	"natural",
	"ne",
	"neg",
	"neq",
	"ni",
	"nolimits",
	"not",
	"notin",
	"nu",
	"odot",
	"oint",
	"omega",
	"Omega",
	"ominus",
	"oplus",
	"otimes",
	"overline",
	"partial",
	"perp",
	"phi",
	"Phi",
	"pi",
	"Pi",
	"pm",
	"pmod",
	"prime",
	"prod",
	"propto",
	"psi",
	"Psi",
	"qquad",
	"quad",
	"rangle",
	"rceil",
	"rfloor",
	"rho",
	"right",
	"rightarrow",
	"Rightarrow",
	"rm",
	"root",
	"sec",
	"setminus",
	"sharp",
	"sigma",
	"Sigma",
	"sim",
	"simeq",
	"sin",
	"sqcap",
	"sqcup",
	"sqrt",
	"sqsubset",
	"sqsubseteq",
	"sqsupset",
	"sqsupseteq",
	"square",
	"stackrel",
	"star",
	"subset",
	"subseteq",
	"subsetneq",
	"succ",
	"sum",
	"sup",
	"supset",
	"supseteq",
	"supsetneq",
	"tan",
	"tau",
	"text",
	"textbf",
	"textit",
	"textrm",
	"textsf",
	"texttt",
	"tfrac",
	"theta",
	"Theta",
	"tilde",
	"times",
	"to",
	"top",
	"triangle",
	"triangleleft",
	"triangleright",
	"underbrace",
	"underline",
	"uparrow",
	"uplus",
	"varepsilon",
	"varphi",
	"vdots",
	"vec",
	"vee",
	"varnothing",
	"wedge",
	"widehat",
	"widetilde",
	"wp",
	"xi",
	"Xi",
	"zeta",
	"Zeta",
]);

const TEX_SYMBOL_ESCAPES = new Set([",", ";", ":", "!", "{", "}", "%", "$", "_", "&", "#", " "]);

/** Parses a visible fill-blank JSON array while keeping TeX commands and number lexemes verbatim. */
function parseVisibleFillLexemes(source: string): VisibleFillLexemeResult {
	let index = 0;
	const length = source.length;
	const skipWhitespace = (): void => {
		while (index < length) {
			const char = source[index];
			if (char === " " || char === "\t" || char === "\n" || char === "\r") index++;
			else break;
		}
	};
	const parseStringToken = (): { readonly value: string; readonly texUsed: boolean } | null => {
		if (source[index] !== '"') return null;
		index++;
		let value = "";
		let texUsed = false;
		while (index < length) {
			const char = source[index];
			if (char === '"') {
				index++;
				return { value, texUsed };
			}
			if (char === "\\") {
				if (index + 1 >= length) return null;
				const next = source[index + 1];
				if (next === '"' || next === "\\" || next === "/") {
					value += next;
					index += 2;
					continue;
				}
				let wordEnd = index + 1;
				while (wordEnd < length && /[A-Za-z]/u.test(source[wordEnd])) wordEnd++;
				const word = source.slice(index + 1, wordEnd);
				if (TEX_CONTROL_WORDS.has(word)) {
					value += `\\${word}`;
					texUsed = true;
					index = wordEnd;
					continue;
				}
				if (next === "b") {
					value += "\b";
					index += 2;
					continue;
				}
				if (next === "f") {
					value += "\f";
					index += 2;
					continue;
				}
				if (next === "n") {
					value += "\n";
					index += 2;
					continue;
				}
				if (next === "r") {
					value += "\r";
					index += 2;
					continue;
				}
				if (next === "t") {
					value += "\t";
					index += 2;
					continue;
				}
				if (next === "u") {
					const hex = source.slice(index + 2, index + 6);
					if (!/^[0-9a-fA-F]{4}$/u.test(hex)) return null;
					value += String.fromCharCode(Number.parseInt(hex, 16));
					index += 6;
					continue;
				}
				if (TEX_SYMBOL_ESCAPES.has(next)) {
					value += `\\${next}`;
					texUsed = true;
					index += 2;
					continue;
				}
				return null;
			}
			if (source.charCodeAt(index) < 0x20) return null;
			value += char;
			index++;
		}
		return null;
	};
	const parseArrayBody = (): VisibleFillLexemeResult => {
		skipWhitespace();
		if (source[index] !== "[") return { ok: false };
		index++;
		skipWhitespace();
		if (source[index] === "]") {
			index++;
			return { ok: true, values: [], numericUsed: false, texUsed: false };
		}
		const values: string[] = [];
		let numericUsed = false;
		let texUsed = false;
		while (index < length) {
			skipWhitespace();
			if (source[index] === '"') {
				const parsedString = parseStringToken();
				if (parsedString === null) return { ok: false };
				values.push(parsedString.value);
				if (parsedString.texUsed) texUsed = true;
			} else {
				const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(source.slice(index));
				if (!match) return { ok: false };
				const token = match[0];
				const next = source[index + token.length];
				if (next !== undefined && !/[ \t\r\n,\]]/u.test(next)) return { ok: false };
				if (!Number.isFinite(Number(token))) return { ok: false };
				values.push(token);
				numericUsed = true;
				index += token.length;
			}
			skipWhitespace();
			if (source[index] === ",") {
				index++;
				skipWhitespace();
				if (source[index] === "]") return { ok: false };
				continue;
			}
			if (source[index] === "]") {
				index++;
				skipWhitespace();
				const rest = source.slice(index);
				if (rest.length === 0 || rest === "." || rest === "。") {
					return { ok: true, values, numericUsed, texUsed };
				}
				return { ok: false };
			}
			return { ok: false };
		}
		return { ok: false };
	};
	return parseArrayBody();
}

function stripPairedBold(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith("**") || !trimmed.endsWith("**") || trimmed.length <= 4) return null;
	const inner = trimmed.slice(2, -2).trim();
	if (inner.length === 0 || inner.includes("**")) return null;
	return inner;
}

/** Parses a plain payload that consists only of real option keys or direct key lists. */
function parseDirectChoiceKeys(question: BlindQuestion, payload: string): readonly string[] | null {
	const info = choiceInfo(question);
	const trimmed = normalizeWidthTrim(payload);
	if (trimmed.length === 0) return null;
	const direct = info.normalizedToKey.get(normalizeChoiceLabel(trimmed));
	if (direct) return [direct];
	const parts = trimmed.split(/[,，、;；\s]+/u).filter((part) => part.length > 0);
	if (parts.length === 0) return null;
	const keys: string[] = [];
	for (const part of parts) {
		const directPart = info.normalizedToKey.get(normalizeChoiceLabel(part));
		if (directPart) {
			keys.push(directPart);
			continue;
		}
		const label = normalizeChoiceLabel(part);
		if (label.length <= 1) return null;
		const compact: string[] = [];
		let allKeys = true;
		for (const char of label) {
			const key = info.normalizedToKey.get(char);
			if (!key) {
				allKeys = false;
				break;
			}
			compact.push(key);
		}
		if (!allKeys) return null;
		keys.push(...compact);
	}
	return keys;
}

function needsReformatChoice(rawLine: string, keys: readonly string[]): CandidateResult {
	return {
		kind: "needs_reformat",
		fragment: {
			kind: "choice_tokens",
			raw: rawLine.trim(),
			expectedValues: keys,
			sourceLine: rawLine,
		},
	};
}

function evalKeysAsChoice(question: BlindQuestion, keys: readonly string[], raw: unknown): CandidateResult {
	if (keys.length === 0) return { kind: "missing_prediction", detail: "no option keys" };
	if (question.question_type === "single_choice") {
		if (keys.length !== 1) {
			return { kind: "invalid_format", detail: "single_choice requires exactly one option key", raw };
		}
		return { kind: "valid", prediction: [keys[0]], raw };
	}
	return { kind: "valid", prediction: [...new Set(keys)].sort(), raw };
}

function evalChoiceString(question: BlindQuestion, value: string): CandidateResult {
	const syntax = parseChoiceSyntax(question, value);
	if (syntax.kind === "keys") return evalKeysAsChoice(question, syntax.keys, value);
	if (syntax.kind === "blank") return { kind: "missing_prediction", detail: "blank choice answer" };
	if (syntax.kind === "invalid") return { kind: "invalid_format", detail: syntax.detail, raw: value };
	if (syntax.kind === "ambiguous") return { kind: "parse_error", detail: syntax.detail };
	return { kind: "parse_error", detail: "choice answer is not in a clear label format" };
}

function evalChoiceValue(question: BlindQuestion, value: unknown): CandidateResult {
	if (typeof value === "string") return evalChoiceString(question, value);
	return classifyChoicePrediction(question, value);
}

function evalFillValue(value: unknown): CandidateResult {
	if (typeof value === "string") {
		if (isAbstentionValue(value)) return { kind: "missing_prediction", detail: "explicit abstention" };
		return classifyFillPrediction([value]);
	}
	if (Array.isArray(value)) {
		for (const entry of value) {
			if (typeof entry === "string" && isAbstentionValue(entry)) {
				return { kind: "missing_prediction", detail: "explicit abstention" };
			}
		}
		return classifyFillPrediction(value);
	}
	return classifyFillPrediction(value);
}

function evalJsonValue(question: BlindQuestion, value: unknown, rawText: string): CandidateResult {
	if (Array.isArray(value)) {
		return question.question_type === "fill_blank" ? evalFillValue(value) : classifyChoicePrediction(question, value);
	}
	if (value === null) return { kind: "missing_prediction", detail: "null declaration" };
	if (typeof value === "string") {
		if (isAbstentionValue(value)) return { kind: "missing_prediction", detail: "explicit abstention" };
		return question.question_type === "fill_blank" ? evalFillValue(value) : evalChoiceString(question, value);
	}
	if (typeof value === "number" || typeof value === "boolean") {
		if (question.question_type === "fill_blank") {
			if (isAbstentionValue(rawText)) return { kind: "missing_prediction", detail: "explicit abstention" };
			return classifyFillPrediction([rawText.trim()]);
		}
		return { kind: "invalid_format", detail: "choice declaration must be an array or string", raw: value };
	}
	if (isPlainObject(value)) {
		if ("prediction" in value || "selected_choices" in value) {
			return combineCandidateResults(evaluateObjectDeclaration(question, value));
		}
		return { kind: "parse_error", detail: "JSON declaration object is not an answer wrapper" };
	}
	return { kind: "parse_error", detail: "JSON declaration is not an answer value" };
}

function evaluateObjectDeclaration(question: BlindQuestion, object: Record<string, unknown>): CandidateResult[] {
	const results: CandidateResult[] = [];
	if ("prediction" in object) {
		results.push(
			question.question_type === "fill_blank"
				? evalFillValue(object.prediction)
				: evalChoiceValue(question, object.prediction),
		);
	}
	if ("selected_choices" in object) {
		if (question.question_type === "fill_blank") {
			return [{ kind: "parse_error", detail: "selected_choices is only valid for choice questions" }];
		}
		results.push(evalChoiceValue(question, object.selected_choices));
	}
	if (results.length === 0) return [{ kind: "parse_error", detail: "JSON object has no prediction field" }];
	return results;
}

function combineCandidateResults(results: readonly CandidateResult[]): CandidateResult {
	if (results.length === 0) return { kind: "parse_error", detail: "empty declaration object" };
	if (results.length === 1) return results[0];
	const invalid = results.find((result) => result.kind === "invalid_format");
	if (invalid) return invalid;
	const valid = results.filter(
		(result): result is Extract<CandidateResult, { kind: "valid" }> => result.kind === "valid",
	);
	if (valid.length === results.length) {
		const canonical = new Set(valid.map((result) => JSON.stringify(result.prediction)));
		if (canonical.size === 1) return { kind: "valid", prediction: valid[0].prediction, raw: valid[0].raw };
		return { kind: "conflict", detail: "object fields disagree" };
	}
	const missing = results.find((result) => result.kind === "missing_prediction");
	if (missing && valid.length === 0) return missing;
	const parse = results.find(
		(result): result is Extract<CandidateResult, { kind: "parse_error" }> => result.kind === "parse_error",
	);
	if (parse) return parse;
	return { kind: "parse_error", detail: "object declaration is not uniquely usable" };
}

const STANDARD_FENCE_LANGUAGE = /^[ \t]*```(?:json|text)?[ \t]*$/iu;
const CLOSING_FENCE_LINE = /^[ \t]*```[ \t]*$/u;
const FUSED_FENCE_OPEN = /^[ \t]*```(\[[^\r\n]*\])[ \t]*$/u;

function stripVerifiableWrappers(text: string): string {
	let value = text.trim();
	const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/iu.exec(value);
	if (fence) value = fence[1].trim();
	if (value.startsWith("`") && value.endsWith("`") && value.length >= 2 && !value.startsWith("```")) {
		value = value.slice(1, -1).trim();
	}
	return value;
}

type WholeWrapper = { readonly inner: string; readonly wrapper: "none" | "inline_code" };

function parseWholeWrapper(content: string): WholeWrapper {
	const trimmed = content.trim();
	if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2 && !trimmed.startsWith("```")) {
		return { inner: trimmed.slice(1, -1).trim(), wrapper: "inline_code" };
	}
	return { inner: trimmed, wrapper: "none" };
}

function tryParseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false };
	}
}

function lastNonEmptyLineIndex(lines: readonly string[]): number {
	for (let index = lines.length - 1; index >= 0; index--) {
		if (lines[index].trim().length > 0) return index;
	}
	return -1;
}

const FROZEN_MARKER = /^\s*(?:FINAL_ANSWER|最终答案)\s*[:：]\s*(.*)$|^\s*最终答案为\s*(.*)$/iu;
const GENERIC_MARKER = /^\s*(?:FINAL_ANSWER|最终答案|答案|Answer)\s*(?:[:：]|为|是)\s*(.*)$/iu;

function markerPayload(line: string): string | null {
	const frozen = FROZEN_MARKER.exec(line);
	if (frozen) return frozen[1] ?? frozen[2] ?? "";
	const generic = GENERIC_MARKER.exec(line);
	if (generic) return generic[1] ?? "";
	return null;
}

const BOLD_MARKER_COLON =
	/^[ \t]*\*\*((?:FINAL_ANSWER|Final[ \t]+Answer|最终答案|正确答案|正确选项|题目答案|答案选择|答案|Answer)[ \t]*[:：])[ \t]*\*\*[ \t]*(.*)$/iu;
const BOLD_MARKER_LABEL =
	/^[ \t]*\*\*((?:FINAL_ANSWER|Final[ \t]+Answer|最终答案|正确答案|正确选项|题目答案|答案选择|答案|Answer))[ \t]*\*\*[ \t]*[:：][ \t]*(.*)$/iu;
const FINAL_DECISION_STRICT =
	/^[ \t]*\*\*(?:Final[ \t]+Decision|Correct[ \t]+Answer)\*\*[ \t]*[:：][ \t]*([A-Z](?:[.、．:：][ \t]*\S.*)?)$/u;
const PLAIN_DECISION_LINE = /^[ \t]*(?:Final[ \t]+Decision|Correct[ \t]+Answer)[ \t]*[:：][ \t]*(.*)$/iu;
const FROZEN_MARKER_LINE = /^[ \t]*(?:FINAL_ANSWER|最终答案)[ \t]*[:：][ \t]*(.*)$/iu;
const FROZEN_MARKER_WEI = /^[ \t]*最终答案为[ \t]*(.*)$/iu;
const FINAL_ANSWER_ALIAS_LINE = /^[ \t]*Final[ \t]+Answer[ \t]*[:：][ \t]*(.*)$/iu;
const GENERIC_MARKER_LINE =
	/^[ \t]*(?:FINAL_ANSWER|最终答案|最终结论|正确答案|正确选项|题目答案|答案选择|答案|Answer)[ \t]*(?:[:：]|为[ \t]*[:：]?|是[ \t]*[:：]?)[ \t]*(.*)$/iu;
const HEADER_ONLY_LINE =
	/^[ \t]*(?:FINAL_ANSWER|Final[ \t]+(?:Answer|Decision)|Correct[ \t]+Answer|最终答案|最终结论|正确答案|正确选项|题目答案|答案选择|答案|Answer)[ \t]*[:：]?[ \t]*$/iu;
const MARKER_START =
	/^(?:\*\*)?(?:\\textbf\{FINAL_ANSWER\}|FINAL_ANSWER|Final[ \t]+(?:Answer|Decision)|Correct[ \t]+Answer|最终答案|最终结论|正确答案|正确选项|题目答案|答案选择|答案|Answer)/iu;

type VisibleMarkerLine = {
	readonly kind: "frozen" | "generic" | "alias" | "header";
	readonly payload: string;
	readonly wrapper: string | null;
	readonly rule: string;
	readonly extraRules: readonly string[];
};

function peelNestedMarkerPayload(payload: string): string | null {
	const trimmed = payload.trim();
	if (trimmed.length === 0) return null;
	const withoutBold = stripPairedBold(trimmed) ?? trimmed;
	const match =
		/^(?:FINAL_ANSWER|Final[ \t]+(?:Answer|Decision)|Correct[ \t]+Answer|最终答案|最终结论|正确答案|正确选项|题目答案|答案选择|答案|Answer)[ \t]*(?:[:：]|为[ \t]*[:：]?|是[ \t]*[:：]?)[ \t]*([\s\S]*)$/iu.exec(
			withoutBold,
		);
	if (!match) return null;
	const inner = (match[1] ?? "").trim();
	return inner.length > 0 ? inner : null;
}

function parseVisibleMarkerLine(rawLine: string): VisibleMarkerLine | null {
	let text = rawLine;
	const decorations: string[] = [];
	const heading = /^[ \t]*#{1,6}[ \t]+(.*)$/u.exec(text);
	if (heading) {
		const headingBody = heading[1] ?? "";
		// A lone "# label: payload" is far more often a Python/shell comment than a Markdown heading;
		// only empty single-hash headings or "##"+ headings may carry a visible marker.
		const singleHashInline = /^[ \t]*#[ \t]/u.test(text) && !HEADER_ONLY_LINE.test(headingBody.trim());
		if (!singleHashInline) {
			text = headingBody;
			decorations.push("markdown_heading");
		}
	}
	const wholeBold = stripPairedBold(text);
	if (wholeBold !== null) {
		text = wholeBold;
		decorations.push("bold_whole");
	}
	if (!MARKER_START.test(text.trim())) {
		const echo = /^[ \t]*(?:最后一行输出|最后一行答案|提交答案)[ \t]*[:：]?[ \t]*(.*)$/u.exec(text);
		if (!echo) return null;
		const remainder = (echo[1] ?? "").trim();
		if (remainder.length === 0 || !MARKER_START.test(remainder)) return null;
		text = remainder;
		decorations.push("echo_prefix");
		const innerBold = stripPairedBold(text);
		if (innerBold !== null) {
			text = innerBold;
			decorations.push("bold_whole");
		}
	}
	const line = text.trim();
	let marker: VisibleMarkerLine | null = null;
	const texShell = /^\\textbf\{FINAL_ANSWER\}[ \t]*(?:[:：][ \t]*)?(.*)$/u.exec(line);
	if (texShell) {
		marker = {
			kind: "frozen",
			payload: (texShell[1] ?? "").trim(),
			wrapper: "texlabel",
			rule: "r1_content_marker",
			extraRules: ["r1_texlabel"],
		};
	}
	if (!marker) {
		const boldColon = BOLD_MARKER_COLON.exec(line);
		if (boldColon) {
			const payload = boldColon[2] ?? "";
			if (/^[ \t]*\*/u.test(payload)) return null;
			marker = {
				kind: "alias",
				payload: payload.trim(),
				wrapper: "bold_marker_colon",
				rule: "r1_visible_alias",
				extraRules: [],
			};
		}
	}
	if (!marker) {
		const boldLabel = BOLD_MARKER_LABEL.exec(line);
		if (boldLabel) {
			const payload = boldLabel[2] ?? "";
			if (/^[ \t]*\*/u.test(payload)) return null;
			marker = {
				kind: "alias",
				payload: payload.trim(),
				wrapper: "bold_marker",
				rule: "r1_visible_alias",
				extraRules: [],
			};
		}
	}
	if (!marker) {
		const strictDecision = FINAL_DECISION_STRICT.exec(line);
		if (strictDecision) {
			marker = {
				kind: "alias",
				payload: (strictDecision[1] ?? "").trim(),
				wrapper: "bold_marker_decision",
				rule: "r1_visible_alias",
				extraRules: [],
			};
		}
	}
	if (!marker) {
		const plainDecision = PLAIN_DECISION_LINE.exec(line);
		if (plainDecision) {
			marker = {
				kind: "alias",
				payload: (plainDecision[1] ?? "").trim(),
				wrapper: "plain_decision",
				rule: "r1_visible_alias",
				extraRules: [],
			};
		}
	}
	if (!marker) {
		const frozen = FROZEN_MARKER_LINE.exec(line);
		if (frozen) {
			marker = {
				kind: "frozen",
				payload: (frozen[1] ?? "").trim(),
				wrapper: null,
				rule: "r1_content_marker",
				extraRules: [],
			};
		}
	}
	if (!marker) {
		const frozenWei = FROZEN_MARKER_WEI.exec(line);
		if (frozenWei) {
			marker = {
				kind: "frozen",
				payload: (frozenWei[1] ?? "").trim(),
				wrapper: null,
				rule: "r1_content_marker",
				extraRules: [],
			};
		}
	}
	if (!marker) {
		const alias = FINAL_ANSWER_ALIAS_LINE.exec(line);
		if (alias) {
			marker = {
				kind: "alias",
				payload: (alias[1] ?? "").trim(),
				wrapper: null,
				rule: "r1_visible_alias",
				extraRules: [],
			};
		}
	}
	if (!marker) {
		const generic = GENERIC_MARKER_LINE.exec(line);
		if (generic) {
			marker = {
				kind: "generic",
				payload: (generic[1] ?? "").trim(),
				wrapper: null,
				rule: "r1_generic_marker",
				extraRules: [],
			};
		}
	}
	if (!marker && HEADER_ONLY_LINE.test(line)) {
		marker = {
			kind: "header",
			payload: "",
			wrapper: decorations.length > 0 ? decorations.join("+") : null,
			rule: "r1_header",
			extraRules: [],
		};
	}
	if (!marker) return null;
	if (marker.payload.length === 0 && /^[ \t]*#{1,6}[ \t]+\*\*/u.test(rawLine)) return null;
	const nested = peelNestedMarkerPayload(marker.payload);
	let payload = marker.payload;
	const extraRules = [...marker.extraRules];
	if (nested !== null) {
		payload = nested;
		extraRules.push("r1_nested_marker");
	}
	for (const decoration of decorations) extraRules.push(`r1_${decoration}`);
	let wrapper = marker.wrapper;
	if (wrapper === null && decorations.length > 0) wrapper = decorations.join("+");
	if (nested !== null && wrapper === null) wrapper = "nested_marker";
	return {
		...marker,
		payload,
		wrapper,
		extraRules: [...new Set(extraRules)],
	};
}

const CHOICE_SENTENCE_BEN_TI = /^[ \t]*本题选(?:择)?[ \t]*[:：]?[ \t]*(.*)$/u;
const CHOICE_SENTENCE_CORRECT =
	/^[ \t]*(?:(?:因此|故)[ \t]*(?:[，,][ \t]*)?)?(?:本题的?|这道题的?|题目(?:的)?)?(?:正确(?:的)?(?:选项|答案)|正确答案|正确选项)(?:[ \t]*(?:是|为)[ \t]*[:：]?|[ \t]*[:：])[ \t]*(.*)$/u;

function choiceSentencePayload(line: string): string | null {
	const benTi = CHOICE_SENTENCE_BEN_TI.exec(line);
	if (benTi) return (benTi[1] ?? "").trim();
	const correct = CHOICE_SENTENCE_CORRECT.exec(line);
	if (correct) return (correct[1] ?? "").trim();
	return null;
}

const ABSTENTION_ATOM =
	"(?:(?:我\\s*)?(?:无法确定(?:答案)?|不能确定(?:答案)?|不知道(?:答案)?|不确定(?:答案)?|无法给出(?:答案)?|不能给出(?:答案)?)|无法作答|无法判断|不会做|不能作答|i\\s*(?:don't|do not)\\s*know(?:\\s+the\\s+answer)?|i\\s*(?:can't|cannot)\\s*(?:determine|answer)(?:\\s+it)?|unable\\s+to\\s+(?:determine|answer))";

// Whole-value abstention check for fill-blank arrays/tool payloads; anchored so ordinary values are not rejected by substring.
const ABSTENTION_VALUE = new RegExp(`^${ABSTENTION_ATOM}[。.!！?？\\s]*$`, "iu");
const ABSTENTION_SENTENCE = new RegExp(
	`^${ABSTENTION_ATOM}(?:[，,。.!！?？;；\\s]+${ABSTENTION_ATOM})*[。.!！?？\\s]*$`,
	"iu",
);

function isAbstentionValue(value: string): boolean {
	return ABSTENTION_VALUE.test(normalizeWidthTrim(value));
}

function isAbstentionExpression(value: string): boolean {
	const normalized = normalizeWidthTrim(value);
	return ABSTENTION_VALUE.test(normalized) || ABSTENTION_SENTENCE.test(normalized);
}

function hasVisibleAbstention(content: string): boolean {
	const lines = content
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return lines.some((line) => ABSTENTION_SENTENCE.test(normalizeWidthTrim(line)));
}

// A visible declaration is untrusted when its immediately preceding non-empty line introduces it as an
// example/format illustration, or when a following independent line retracts/negates/abandons it.
const VISIBLE_RETRACTION_CUE =
	/(?:撤回|撤销|作废|改口|改选|改答|(?:更正|取消|忽略|不要采用|不要使用)(?:上述|以上|前面|该|此)?(?:答案|回答|提交|结论)|(?:这|那)?不是(?:最终|正确)?(?:的)?答案|不是最终|非最终|not\s+(?:the\s+)?final(?:\s+answer)?|retract\w*|withdraw\w*|disregard|ignore\s+(?:the\s+)?(?:above|previous)|cancel\s+(?:the\s+)?(?:above|previous|answer))/iu;

function isExampleIntroLine(line: string): boolean {
	const trimmed = line.trim();
	if (trimmed.length === 0) return false;
	if (
		/(?:^|[\s，,。；;])(?:以下|如下|下面|这只是|这仅仅是|仅为|只是|仅供)[^。.!！?？\n]{0,20}(?:示例|样例|例子|示范)/u.test(
			trimmed,
		)
	) {
		return true;
	}
	if (
		/(?:示例|样例|例子|示范|举例|例如|比如|for\s+example|e\.g\.?|example|sample|illustrat\w*)[^。.!！?？\n]{0,12}[：:]\s*$/iu.test(
			trimmed,
		)
	) {
		return true;
	}
	if (
		/^\s*(?:示例|样例|例子|举例|例如|比如|example|sample|illustration|e\.g\.?)(?:\s*(?:如下|答案|格式|输出))?\s*[。.!！]?\s*$/iu.test(
			trimmed,
		)
	) {
		return true;
	}
	return /(?:this\s+is\s+(?:just\s+|only\s+)?an?\s+example|just\s+an\s+example|example\s+only|for\s+example\s+only)/iu.test(
		trimmed,
	);
}

const WRAPPER_ONLY_LINE =
	/^[ \t]*(?:#{1,6}[ \t]+)?(?:\*{0,2})(?:FINAL_ANSWER|Final[ \t]+(?:Answer|Decision)|Correct[ \t]+Answer|最终答案|最终结论|正确答案|正确选项|题目答案|答案选择|答案|Answer)[ \t]*[:：]?[ \t]*\*{0,2}[ \t]*$/iu;

function localUntrustedVisibleReason(lines: readonly SourceLine[], lineIndex: number): string | null {
	for (let probe = lineIndex - 1; probe >= 0; probe--) {
		const text = lines[probe].text;
		const trimmed = text.trim();
		if (trimmed.length === 0) continue;
		if (isExampleIntroLine(text)) return "visible declaration introduced as an example";
		if (VISIBLE_RETRACTION_CUE.test(trimmed)) return "visible declaration retracted before submission";
		if (WRAPPER_ONLY_LINE.test(trimmed)) continue;
		break;
	}
	for (let probe = lineIndex + 1; probe < lines.length; probe++) {
		const text = lines[probe].text.trim();
		if (text.length === 0) continue;
		if (
			isExampleIntroLine(text) ||
			VISIBLE_RETRACTION_CUE.test(text) ||
			ABSTENTION_SENTENCE.test(normalizeWidthTrim(text))
		) {
			return "visible declaration retracted or abandoned after submission";
		}
	}
	return null;
}

const UNTRUSTED_VISIBLE_CUE =
	/(?:示例|样例|举例|例如|比如|引述|引用|示范|格式(?:如下|示例|样例|为|是)|仅供(?:参考|示例)|不是(?:最终|答案)|非最终|草稿|改口|改选|改答|example|e\.g\.|for\s+example|sample|illustrat|format\s+(?:example|shown|below|is|for)|not\s+(?:the\s+)?final|draft|tentative)/iu;

const REASONING_UNTRUSTED_CUE =
	/(?:示例|样例|举例|例如|比如|引述|引用|示范|格式(?:如下|示例|样例|为|是)|仅供(?:参考|示例)|不是(?:最终|答案)|非最终|草稿|撤回|撤销|作废|更正|改口|改选|改答|忽略(?:上述|以上|前面)|不要采用|example|e\.g\.|for\s+example|sample|illustrat|format\s+(?:example|shown|below|is|for)|retract|withdraw|cancel|ignore\s+(?:the\s+)?(?:above|previous)|not\s+(?:the\s+)?final|draft|tentative)/iu;

const ACKNOWLEDGEMENT =
	/^(?:已提交(?:答案)?|提交成功|已作答|答案已提交|已完成提交|已给出答案|已填写|submitted|submission\s+(?:complete|done)|done|ok(?:ay)?|好的?)[。.!！?？\s]*$/iu;

const FILL_DERIVATION_CUE =
	/(?:因为|所以|因此|解析|推导|步骤|详解|说明|理由|解得|可得|由题意|由此|综上|故(?:而)?|答案(?:是|为|[:：])|首先|接下来|我们|撤回|撤销|作废|更正|改口|改答|therefore|because|explanation|solution|the answer is)/iu;

// Sentence-like starts require a following word so a single-word English answer such as "find" is not rejected.
const PROSE_STARTER =
	/^(?:let\s+us\b|let's\b|we\s+|we're\b|i\s+|i'm\b|first(?:ly)?\s+|now\s+|next\s+|then\s+|so\s+|thus\s+|therefore\b|because\b|since\s+|to\s+find\b|we\s+need\b|we\s+can\b|we\s+should\b|let\s+me\b|the\s+question\b|given\s+|consider\s+|suppose\s+|assume\s+|compute\s+|calculate\s+|solve\s+|find\s+)/iu;

const TRAILING_FUNCTION_WORDS = new Set([
	"of",
	"the",
	"a",
	"an",
	"to",
	"and",
	"or",
	"but",
	"if",
	"that",
	"which",
	"who",
	"in",
	"on",
	"at",
	"by",
	"for",
	"with",
	"from",
	"as",
	"is",
	"are",
	"was",
	"were",
	"be",
	"been",
	"being",
	"has",
	"have",
	"had",
	"do",
	"does",
	"did",
	"will",
	"would",
	"can",
	"could",
	"should",
	"may",
	"might",
	"must",
	"because",
	"when",
	"while",
	"where",
	"how",
	"what",
	"why",
]);

function looksLikeCompleteFillValue(text: string): boolean {
	if (text.length === 0 || text.length > 160) return false;
	if (/[\r\n]/u.test(text)) return false;
	if (/^\$+\s*$/u.test(text)) return false;
	if (text.startsWith("$$") && !text.endsWith("$$")) return false;
	if (/[?？]/u.test(text)) return false;
	if (/。[ \t]*[^ \t\r\n]/u.test(text)) return false;
	if (/[；;]/u.test(text)) return false;
	if (ACKNOWLEDGEMENT.test(text)) return false;
	if (isAbstentionExpression(text)) return false;
	if (FILL_DERIVATION_CUE.test(text)) return false;
	if (PROSE_STARTER.test(text)) return false;
	if (/(?:\.\.\.|…)\s*$/u.test(text)) return false;
	if (/[[{(（【]$/u.test(text)) return false;
	if (/\s/u.test(text)) {
		const words = text.match(/[A-Za-z]+(?:'[A-Za-z]+)?/g) ?? [];
		if (words.length > 6) return false;
		if (words.length >= 4) {
			const last = words[words.length - 1].toLowerCase();
			if (TRAILING_FUNCTION_WORDS.has(last)) return false;
		}
	}
	return true;
}

function isStandaloneFillValue(content: string): string | null {
	const trimmed = content.trim();
	if (trimmed.length === 0 || trimmed.length > 160) return null;
	if (/[\r\n]/u.test(trimmed)) return null;
	if (/^[[\]{}]/u.test(trimmed)) return null;
	if (!looksLikeCompleteFillValue(trimmed)) return null;
	return trimmed;
}

type Declaration = {
	readonly source: string;
	readonly result: CandidateResult;
	readonly channel?: string;
	readonly wrapper?: string | null;
	readonly line?: number | null;
	readonly span?: { readonly start: number; readonly end: number } | null;
	readonly rules?: readonly string[];
};

type ContentAnalysis = {
	readonly declarations: Declaration[];
};

type DetailedEvaluation = {
	readonly result: CandidateResult;
	readonly extraRules: readonly string[];
};

type ChoiceLexeme = { readonly candidate: string; readonly extraRules: readonly string[] };

function normalizeChoiceLexeme(payload: string): ChoiceLexeme {
	const extraRules: string[] = [];
	let candidate = payload.trim();
	for (let pass = 0; pass < 4; pass++) {
		const normalized = normalizeWidthTrim(candidate);
		if (!/[\r\n]/u.test(candidate) && /[.。．]$/u.test(normalized)) {
			candidate = normalized.slice(0, -1).trim();
			if (!extraRules.includes("r1_choice_punctuation")) extraRules.push("r1_choice_punctuation");
			continue;
		}
		const bold = stripPairedBold(candidate);
		if (bold !== null) {
			candidate = bold;
			if (!extraRules.includes("r1_bold_key")) extraRules.push("r1_bold_key");
			continue;
		}
		break;
	}
	return { candidate: normalizeWidthTrim(candidate), extraRules };
}

function evaluateChoicePayloadDetailed(question: BlindQuestion, stripped: string): DetailedEvaluation {
	const bracketPseudo = /^\[.*\]$/su.test(stripped);
	if (bracketPseudo) return { result: parseChoiceFragment(question, stripped), extraRules: [] };
	if (/^[[\]{}"]/u.test(stripped)) {
		return {
			result: { kind: "parse_error", detail: "unclosed choice declaration", truncated: true },
			extraRules: [],
		};
	}
	const normalized = normalizeChoiceLexeme(stripped);
	const syntax = parseChoiceSyntax(question, normalized.candidate);
	if (syntax.kind === "keys") {
		return { result: evalKeysAsChoice(question, syntax.keys, stripped), extraRules: normalized.extraRules };
	}
	if (syntax.kind === "blank") {
		return {
			result: { kind: "missing_prediction", detail: "blank choice marker" },
			extraRules: normalized.extraRules,
		};
	}
	if (syntax.kind === "invalid") {
		return {
			result: { kind: "invalid_format", detail: syntax.detail, raw: stripped },
			extraRules: normalized.extraRules,
		};
	}
	if (syntax.kind === "ambiguous") {
		return {
			result: { kind: "parse_error", detail: syntax.detail },
			extraRules: normalized.extraRules,
		};
	}
	return {
		result: { kind: "parse_error", detail: "choice marker payload is not a clear label answer" },
		extraRules: normalized.extraRules,
	};
}

function evaluateDeclaredPayloadDetailed(question: BlindQuestion, payload: string): DetailedEvaluation {
	const stripped = stripVerifiableWrappers(payload);
	if (stripped.length === 0) {
		return { result: { kind: "missing_prediction", detail: "empty answer marker" }, extraRules: [] };
	}
	if (isAbstentionExpression(stripped)) {
		return { result: { kind: "missing_prediction", detail: "explicit abstention" }, extraRules: [] };
	}
	if (question.question_type === "fill_blank" && stripped.trim().startsWith("[")) {
		const lexemes = parseVisibleFillLexemes(stripped.trim());
		if (lexemes.ok) {
			const extraRules: string[] = [];
			if (lexemes.numericUsed) extraRules.push("r1_numeric_lexeme");
			if (lexemes.texUsed) extraRules.push("r1_tex_lexeme");
			return { result: evalFillValue(lexemes.values), extraRules };
		}
	}
	const trimmed = stripped.trim();
	const withoutPeriod =
		/[.。]$/u.test(trimmed) && /[\]}]$/u.test(trimmed.slice(0, -1).trimEnd())
			? trimmed.slice(0, -1).trimEnd()
			: trimmed;
	const parsed = tryParseJson(withoutPeriod);
	if (parsed.ok) {
		const extraRules = withoutPeriod !== trimmed ? ["r1_json_sentence_period"] : [];
		return { result: evalJsonValue(question, parsed.value, withoutPeriod), extraRules };
	}
	if (question.question_type === "fill_blank") {
		const scalar = /^\[([^[\]{}",，;；\r\n]+)\]$/u.exec(trimmed);
		if (scalar) {
			const inner = scalar[1].trim();
			if (
				inner.length > 0 &&
				/[+\-*/=<>^_]/u.test(inner) &&
				looksLikeCompleteFillValue(inner) &&
				!isAbstentionExpression(inner)
			) {
				return { result: evalFillValue(inner), extraRules: ["r1_scalar_bracket"] };
			}
		}
		if (/^[[\]{}"]/u.test(stripped) || /[\r\n]/u.test(payload)) {
			return {
				result: { kind: "parse_error", detail: "broken fill_blank declaration", truncated: true },
				extraRules: [],
			};
		}
		if (/^\*|\*$/u.test(stripped)) {
			return {
				result: { kind: "parse_error", detail: "unpaired markdown bold in declared value" },
				extraRules: [],
			};
		}
		if (!looksLikeCompleteFillValue(stripped)) {
			return {
				result: { kind: "parse_error", detail: "incomplete or non-value fill_blank declaration", truncated: true },
				extraRules: [],
			};
		}
		return { result: classifyFillPrediction([stripped]), extraRules: [] };
	}
	return evaluateChoicePayloadDetailed(question, stripped);
}

function evaluateDeclaredPayload(question: BlindQuestion, payload: string): CandidateResult {
	return evaluateDeclaredPayloadDetailed(question, payload).result;
}

/** Evaluates a hidden reasoning marker with the original frozen payload grammar (no v4/v5 extensions). */
function evaluateFrozenReasoningPayload(question: BlindQuestion, payload: string): CandidateResult {
	const stripped = stripVerifiableWrappers(payload);
	if (stripped.length === 0) return { kind: "missing_prediction", detail: "empty answer marker" };
	if (isAbstentionExpression(stripped)) return { kind: "missing_prediction", detail: "explicit abstention" };
	const parsed = tryParseJson(stripped);
	if (parsed.ok) return evalJsonValue(question, parsed.value, stripped);
	if (question.question_type === "fill_blank") {
		if (/^[[\]{}"]/u.test(stripped) || /[\r\n]/u.test(payload)) {
			return { kind: "parse_error", detail: "broken fill_blank declaration", truncated: true };
		}
		if (!looksLikeCompleteFillValue(stripped)) {
			return { kind: "parse_error", detail: "incomplete or non-value fill_blank declaration", truncated: true };
		}
		return classifyFillPrediction([stripped]);
	}
	const bracketPseudo = /^\[.*\]$/su.test(stripped);
	if (bracketPseudo) return parseChoiceFragment(question, stripped);
	if (/^[[\]{}"]/u.test(stripped)) {
		return { kind: "parse_error", detail: "unclosed choice declaration", truncated: true };
	}
	const syntax = parseChoiceSyntax(question, stripped);
	if (syntax.kind === "keys") return evalKeysAsChoice(question, syntax.keys, stripped);
	if (syntax.kind === "blank") return { kind: "missing_prediction", detail: "blank choice marker" };
	if (syntax.kind === "invalid") return { kind: "invalid_format", detail: syntax.detail, raw: stripped };
	if (syntax.kind === "ambiguous") return { kind: "parse_error", detail: syntax.detail };
	return { kind: "parse_error", detail: "choice marker payload is not a clear label answer" };
}

function parseChoiceFragment(question: BlindQuestion, rawPayload: string): CandidateResult {
	const trimmed = normalizeWidthTrim(rawPayload);
	if (trimmed.length === 0) return { kind: "missing_prediction", detail: "empty fragment payload" };
	const info = choiceInfo(question);
	const bracketPseudo = /^\[(.*)\]$/su.exec(trimmed);
	if (bracketPseudo) {
		const inner = normalizeWidthTrim(bracketPseudo[1]);
		if (inner.length === 0) return { kind: "missing_prediction", detail: "empty pseudo array" };
		if (/(?:或者|或|\bor\b|和|与|及|\band\b)/iu.test(inner)) {
			return { kind: "parse_error", detail: "ambiguous connector inside answer fragment" };
		}
		const parts = inner.split(/[,，、;；\s]+/u).filter((part) => part.length > 0);
		const keys: string[] = [];
		for (const part of parts) {
			const match = matchChoiceEntry(question, info, part);
			if (match.kind === "key") keys.push(match.key);
			else if (match.kind === "keys") keys.push(...match.keys);
			else if (match.kind === "blank") continue;
			else return { kind: "invalid_format", detail: "unknown option key inside answer fragment" };
		}
		if (keys.length === 0) return { kind: "missing_prediction", detail: "no keys inside answer fragment" };
		if (question.question_type === "single_choice") {
			if (keys.length !== 1) {
				return { kind: "invalid_format", detail: "single_choice requires exactly one option key", raw: trimmed };
			}
			// Unambiguous single key in a bracketed pseudo-array is safe to accept directly in R1.
			return evalKeysAsChoice(question, keys, trimmed);
		}
		return needsReformatChoice(rawPayload, keys);
	}
	if (/^[[\]{}"]/u.test(trimmed)) {
		return { kind: "parse_error", detail: "unclosed or malformed answer fragment", truncated: true };
	}
	const syntax = parseChoiceSyntax(question, rawPayload);
	if (syntax.kind === "keys") return needsReformatChoice(rawPayload, syntax.keys);
	if (syntax.kind === "blank") return { kind: "missing_prediction", detail: "blank fragment" };
	if (syntax.kind === "invalid") return { kind: "invalid_format", detail: syntax.detail };
	if (syntax.kind === "ambiguous") return { kind: "parse_error", detail: syntax.detail };
	return { kind: "parse_error", detail: "answer fragment is not a clear choice label list" };
}

function isJsonDeclarationValue(value: unknown): boolean {
	if (Array.isArray(value) || typeof value === "string") return true;
	return isPlainObject(value) && ("prediction" in value || "selected_choices" in value);
}

function pushDeclaration(
	declarations: Declaration[],
	seenSpans: Set<string>,
	input: {
		readonly rules: readonly string[];
		readonly result: CandidateResult;
		readonly channel: string;
		readonly wrapper: string | null;
		readonly line: number | null;
		readonly span: { readonly start: number; readonly end: number } | null;
	},
): void {
	if (input.span) {
		const key = `${input.span.start}:${input.span.end}`;
		if (seenSpans.has(key)) return;
		seenSpans.add(key);
	}
	const rules = [...new Set(input.rules)];
	declarations.push({
		source: rules.join("+"),
		result: input.result,
		channel: input.channel,
		wrapper: input.wrapper,
		line: input.line,
		span: input.span,
		rules,
	});
}

type ParsedBareJsonLine = {
	readonly value: unknown;
	readonly rawText: string;
};

function parseBareJsonLine(text: string): ParsedBareJsonLine | null {
	const trimmed = text.trim();
	if (!/^[[{"]./u.test(trimmed)) return null;
	const parsed = tryParseJson(stripVerifiableWrappers(trimmed));
	if (!parsed.ok) return null;
	const value = parsed.value;
	if (!Array.isArray(value) && !isPlainObject(value) && typeof value !== "string") return null;
	return { value, rawText: trimmed };
}

function isAnswerShapedJsonValue(value: unknown): boolean {
	if (Array.isArray(value)) return value.every((entry) => typeof entry === "string");
	if (typeof value === "string") return isTrustedJsonStringDeclaration(value);
	return isPlainObject(value) && ("prediction" in value || "selected_choices" in value);
}

function isTrustedJsonStringDeclaration(value: string): boolean {
	if (UNTRUSTED_VISIBLE_CUE.test(value) || REASONING_UNTRUSTED_CUE.test(value)) return false;
	return !/(?:FINAL_ANSWER|Final[ \t]+Answer|最终答案|答案|Answer)[ \t]*(?:[:：]|为|是)/iu.test(value);
}

type SourceLine = { readonly text: string; readonly start: number; readonly end: number };

function splitSourceLines(content: string): SourceLine[] {
	const lines: SourceLine[] = [];
	let start = 0;
	let cursor = 0;
	while (cursor <= content.length) {
		const newline = content.indexOf("\n", cursor);
		if (newline === -1) {
			let end = content.length;
			let text = content.slice(start, end);
			if (text.endsWith("\r")) {
				text = text.slice(0, -1);
				end--;
			}
			lines.push({ text, start, end });
			break;
		}
		let end = newline;
		let text = content.slice(start, end);
		if (text.endsWith("\r")) {
			text = text.slice(0, -1);
			end--;
		}
		lines.push({ text, start, end });
		start = newline + 1;
		cursor = start;
		if (start === content.length) {
			lines.push({ text: "", start, end: content.length });
			break;
		}
	}
	return lines;
}

function fenceLineStates(lines: readonly SourceLine[]): {
	readonly inside: readonly boolean[];
	readonly unclosed: readonly boolean[];
	readonly suppressed: readonly boolean[];
} {
	const inside = lines.map(() => false);
	const unclosed = lines.map(() => false);
	const suppressed = lines.map(() => false);
	let open = -1;
	let kind: "standard" | "fused" | "unsupported" | null = null;
	for (let index = 0; index < lines.length; index++) {
		const text = lines[index].text;
		if (kind === null) {
			if (FUSED_FENCE_OPEN.test(text)) {
				kind = "fused";
				open = index;
				inside[index] = true;
				continue;
			}
			if (STANDARD_FENCE_LANGUAGE.test(text)) {
				kind = "standard";
				open = index;
				inside[index] = true;
				continue;
			}
			if (/^[ \t]*```/u.test(text)) {
				kind = "unsupported";
				open = index;
				inside[index] = true;
				suppressed[index] = true;
			}
			continue;
		}
		inside[index] = true;
		if (kind === "unsupported") suppressed[index] = true;
		if (CLOSING_FENCE_LINE.test(text)) {
			kind = null;
			open = -1;
		}
	}
	if (kind !== null && open >= 0) {
		for (let index = open; index < lines.length; index++) unclosed[index] = true;
	}
	return { inside, unclosed, suppressed };
}

type TerminalFenceBlock = {
	readonly kind: "standard" | "fused";
	readonly open: number;
	readonly close: number;
	readonly start: number;
	readonly end: number;
	readonly inner: string;
};

type TerminalRegion = {
	readonly blocks: readonly TerminalFenceBlock[];
	readonly bareJson: readonly { readonly index: number; readonly parsed: ParsedBareJsonLine }[];
};

function isTerminalDeclarationLine(text: string): boolean {
	return (
		parseVisibleMarkerLine(text) !== null || choiceSentencePayload(text) !== null || parseBareJsonLine(text) !== null
	);
}

/**
 * Scans the contiguous terminal answer region from the last non-empty line backwards. Markers, bare JSON
 * lines and complete fence blocks inside the same region are collected together so declaration order
 * (fence before marker or marker before fence) never changes the conflict verdict.
 */
function scanTerminalRegion(lines: readonly SourceLine[], includeBareJson: boolean): TerminalRegion {
	const last = lastNonEmptyLineIndex(lines.map((line) => line.text));
	if (last < 0) return { blocks: [], bareJson: [] };
	const allBlocks: TerminalFenceBlock[] = [];
	let index = 0;
	while (index < lines.length) {
		const text = lines[index].text;
		const fused = FUSED_FENCE_OPEN.exec(text);
		if (fused) {
			if (index + 1 < lines.length && CLOSING_FENCE_LINE.test(lines[index + 1].text)) {
				allBlocks.push({
					kind: "fused",
					open: index,
					close: index + 1,
					start: lines[index].start,
					end: lines[index + 1].end,
					inner: fused[1] ?? "",
				});
				index += 2;
				continue;
			}
			index++;
			continue;
		}
		if (STANDARD_FENCE_LANGUAGE.test(text)) {
			let close = -1;
			for (let candidate = index + 1; candidate < lines.length; candidate++) {
				if (CLOSING_FENCE_LINE.test(lines[candidate].text)) {
					close = candidate;
					break;
				}
			}
			if (close < 0) break;
			allBlocks.push({
				kind: "standard",
				open: index,
				close,
				start: lines[index].start,
				end: lines[close].end,
				inner: lines
					.slice(index + 1, close)
					.map((line) => line.text)
					.join("\n"),
			});
			index = close + 1;
			continue;
		}
		index++;
	}
	const terminal: TerminalFenceBlock[] = [];
	let regionStart = last;
	let cursor = last;
	while (cursor >= 0) {
		const block = allBlocks.find((candidate) => candidate.close === cursor);
		if (block) {
			terminal.unshift(block);
			regionStart = block.open;
			cursor = block.open - 1;
		} else if (isTerminalDeclarationLine(lines[cursor].text)) {
			regionStart = cursor;
			cursor--;
		} else {
			break;
		}
		while (cursor >= 0 && lines[cursor].text.trim().length === 0) cursor--;
	}
	const bareJson: { index: number; parsed: ParsedBareJsonLine }[] = [];
	if (includeBareJson) {
		for (let lineIndex = regionStart; lineIndex <= last; lineIndex++) {
			if (terminal.some((block) => lineIndex >= block.open && lineIndex <= block.close)) continue;
			const parsed = parseBareJsonLine(lines[lineIndex].text);
			if (parsed) bareJson.push({ index: lineIndex, parsed });
		}
	}
	return { blocks: terminal, bareJson };
}

function evaluateFenceInnerLine(question: BlindQuestion, line: string): DetailedEvaluation {
	const marker = parseVisibleMarkerLine(line);
	if (marker) {
		if (marker.payload.length === 0) {
			return { result: { kind: "missing_prediction", detail: "empty answer marker" }, extraRules: [] };
		}
		const evaluated = evaluateDeclaredPayloadDetailed(question, marker.payload);
		return {
			result: evaluated.result,
			extraRules: [marker.rule, ...marker.extraRules, ...evaluated.extraRules],
		};
	}
	const bare = parseBareJsonLine(line);
	if (bare) {
		const raw = bare.value;
		if (typeof raw === "string" && !isTrustedJsonStringDeclaration(raw)) {
			return {
				result: { kind: "parse_error", detail: "terminal fence content is not an answer value" },
				extraRules: [],
			};
		}
		const result = isPlainObject(raw)
			? combineCandidateResults(evaluateObjectDeclaration(question, raw))
			: evalJsonValue(question, raw, bare.rawText);
		return { result, extraRules: ["r1_content_json"] };
	}
	const evaluated = evaluateDeclaredPayloadDetailed(question, line);
	return { result: evaluated.result, extraRules: ["r1_terminal_fence", ...evaluated.extraRules] };
}

function combineFenceLineEvaluations(results: readonly DetailedEvaluation[]): DetailedEvaluation {
	const rules = [...new Set(results.flatMap((result) => result.extraRules))];
	if (results.length === 0) {
		return { result: { kind: "parse_error", detail: "empty terminal fence" }, extraRules: rules };
	}
	const valid = results.filter(
		(result): result is DetailedEvaluation & { result: Extract<CandidateResult, { kind: "valid" }> } =>
			result.result.kind === "valid",
	);
	if (valid.length === results.length) {
		const canonical = new Set(valid.map((result) => canonicalKeyOf(result.result)));
		if (canonical.size === 1) return { result: valid[0].result, extraRules: rules };
		return { result: { kind: "conflict", detail: "terminal fence declarations disagree" }, extraRules: rules };
	}
	if (valid.length > 0) {
		return {
			result: { kind: "parse_error", detail: "terminal fence mixes valid and malformed declarations" },
			extraRules: rules,
		};
	}
	const invalid = results.find((result) => result.result.kind === "invalid_format");
	if (invalid) return { result: invalid.result, extraRules: rules };
	const conflict = results.find((result) => result.result.kind === "conflict");
	if (conflict) return { result: conflict.result, extraRules: rules };
	const parseError = results.find((result) => result.result.kind === "parse_error");
	if (parseError) return { result: parseError.result, extraRules: rules };
	return { result: results[0].result, extraRules: rules };
}

function evaluateChoiceSentencePayload(question: BlindQuestion, payload: string): DetailedEvaluation | null {
	if (payload.length === 0) {
		return { result: { kind: "missing_prediction", detail: "empty choice sentence" }, extraRules: [] };
	}
	const normalized = normalizeChoiceLexeme(payload);
	const syntax = parseChoiceSyntax(question, normalized.candidate);
	if (syntax.kind === "keys") {
		return { result: evalKeysAsChoice(question, syntax.keys, payload), extraRules: normalized.extraRules };
	}
	if (syntax.kind === "invalid") {
		return {
			result: { kind: "invalid_format", detail: syntax.detail, raw: payload },
			extraRules: normalized.extraRules,
		};
	}
	if (syntax.kind === "ambiguous") {
		return {
			result: { kind: "parse_error", detail: syntax.detail },
			extraRules: normalized.extraRules,
		};
	}
	if (syntax.kind === "blank") {
		return {
			result: { kind: "missing_prediction", detail: "blank choice sentence" },
			extraRules: normalized.extraRules,
		};
	}
	return null;
}

function hasMalformedFallbackSyntax(content: string): boolean {
	if (UNTRUSTED_VISIBLE_CUE.test(content) || REASONING_UNTRUSTED_CUE.test(content)) return true;
	if (content.includes("`")) return true;
	if (/^[ \t]*[>"'“”]/mu.test(content)) return true;
	if (/\[[ \t]*(?:答案|answer|待填|填空|placeholder)[ \t]*\]/iu.test(content)) return true;
	if (/(?:FINAL_ANSWER|Final[ \t]+Answer|最终答案|答案|Answer)[ \t]*(?:[:：]|为|是)/iu.test(content)) return true;
	if (
		/(?:答案|Answer)[ \t]*(?:应该|应|可能|大概|似乎|就)?[ \t]*(?:是|为|[:：])|(?:故选|所以选|因此选|应选|正确选项(?:是|为)|我觉得|我认为|应该是|可能是)/iu.test(
			content,
		)
	) {
		return true;
	}
	if (choiceSentencePayload(content.trim()) !== null) return true;
	if (/^[ \t]*\*\*/mu.test(content)) return true;
	if (/\*\*/u.test(content)) {
		const markerWords = /(?:FINAL_ANSWER|Final[ \t]+Answer|最终答案|答案|Answer)/iu.test(content);
		const startsOrEndsBold = /^[ \t]*\*\*/mu.test(content) || /\*\*[ \t]*$/mu.test(content);
		if (markerWords || startsOrEndsBold) return true;
	}
	if (
		/^[ \t]*(?:\*+[ \t]*)?(?:FINAL_ANSWER|Final[ \t]+Answer|最终答案)(?![ \t]*(?:[:：]|为|是))[^\r\n]*$/imu.test(
			content,
		)
	) {
		return true;
	}
	return false;
}

function lineHasUntrustedSuffixContext(line: string): boolean {
	const trimmed = line.trim();
	return (
		isExampleIntroLine(trimmed) ||
		UNTRUSTED_VISIBLE_CUE.test(trimmed) ||
		VISIBLE_RETRACTION_CUE.test(trimmed) ||
		/(?:不是|并非|不能|无法|不一定|不确定|如果|若|假设|可能|也许|大概|似乎|或者|还是|而非|而不是)/u.test(trimmed)
	);
}

function choiceProseSuffix(line: string): string | null {
	const trimmed = line.trim();
	if (/[?？]/u.test(trimmed)) return null;
	if (lineHasUntrustedSuffixContext(trimmed)) return null;
	const match =
		/(?:^|[，,。；;：:])\s*对应选项\s*(?:为|是)?\s*(\*{0,2})([A-Z](?:\s*[、,，]\s*[A-Z])*)\1\s*[。.!！]?$/u.exec(
			trimmed,
		);
	return match ? (match[2] ?? null) : null;
}

function choiceTailPayload(line: string): string | null {
	const trimmed = line.trim();
	if (lineHasUntrustedSuffixContext(trimmed)) return null;
	const match = /^(?:算了[，,]?[ \t]*)?就选[ \t]*([A-Z](?:[、,，]?[ \t]*[A-Z])*)[.。]?$/u.exec(trimmed);
	return match ? (match[1] ?? null) : null;
}

function evaluateFillProseArraySuffix(line: string): DetailedEvaluation | null {
	const trimmed = line.trim();
	if (!/(?:空位顺序|按空位)/u.test(trimmed)) return null;
	if (/[?？]/u.test(trimmed) || lineHasUntrustedSuffixContext(trimmed)) return null;
	const match = /答案为[ \t]*[:：][ \t]*`?(\[[^\]\r\n]*\])`?[。.]?$/u.exec(trimmed);
	if (!match) return null;
	const lexemes = parseVisibleFillLexemes(match[1] ?? "");
	if (!lexemes.ok) return null;
	const extraRules = ["r1_prose_array_suffix"];
	if (lexemes.numericUsed) extraRules.push("r1_numeric_lexeme");
	if (lexemes.texUsed) extraRules.push("r1_tex_lexeme");
	return { result: evalFillValue(lexemes.values), extraRules };
}

function analyzeContent(question: BlindQuestion, content: string): ContentAnalysis {
	const declarations: Declaration[] = [];
	const seenSpans = new Set<string>();
	const lines = splitSourceLines(content);
	const lineTexts = lines.map((line) => line.text);
	const lastIndex = lastNonEmptyLineIndex(lineTexts);
	if (lastIndex < 0) return { declarations };
	const fenceStates = fenceLineStates(lines);

	// 1. Explicit visible marker lines (old markers, new visible aliases and verified bold wrappers).
	const parsedMarkers = new Map<number, VisibleMarkerLine>();
	for (let index = 0; index < lines.length; index++) {
		if (fenceStates.inside[index]) continue;
		const marker = parseVisibleMarkerLine(lines[index].text);
		if (marker) parsedMarkers.set(index, marker);
	}
	const emptyMarkerIndexes: number[] = [];
	for (const [index, marker] of parsedMarkers) {
		if (marker.payload.length === 0) {
			emptyMarkerIndexes.push(index);
			continue;
		}
		let effectivePayload = marker.payload;
		const extraRules = [...marker.extraRules];
		const inlineWei =
			marker.rule === "r1_content_marker" &&
			/^[ \t]*最终答案为/u.test(lines[index].text) &&
			/。[ \t]*\S/u.test(marker.payload);
		if (inlineWei) {
			// Inline fictional prose with an internal period is not a fill submission; for a choice
			// question the first sentence may still be a complete key/option declaration and must veto
			// any later conflicting marker.
			if (question.question_type === "fill_blank") continue;
			const firstSentence = (marker.payload.split("。")[0] ?? "").trim();
			if (firstSentence.length === 0) continue;
			effectivePayload = firstSentence;
			extraRules.push("r1_inline_sentence");
		}
		const evaluated = evaluateDeclaredPayloadDetailed(question, effectivePayload);
		if (marker.wrapper === "plain_decision") {
			if (question.question_type === "fill_blank") continue;
			if (evaluated.result.kind === "parse_error" || evaluated.result.kind === "missing_prediction") continue;
		}
		if (
			/[?？]/u.test(effectivePayload) &&
			evaluated.result.kind !== "valid" &&
			evaluated.result.kind !== "needs_reformat"
		) {
			// Interrogative/uncertain marker lines are reasoning commentary, not a submission declaration.
			continue;
		}
		pushDeclaration(declarations, seenSpans, {
			rules: [marker.rule, ...extraRules, ...evaluated.extraRules],
			result: evaluated.result,
			channel: marker.kind === "alias" ? "visible_alias" : "content_marker",
			wrapper: marker.wrapper,
			line: index + 1,
			span: { start: lines[index].start, end: lines[index].end },
		});
	}

	// 2. Independent whole-line choice sentences (last line or explicit earlier submission, conflict-checked).
	if (question.question_type !== "fill_blank") {
		for (let index = 0; index < lines.length; index++) {
			if (fenceStates.inside[index]) continue;
			const payload = choiceSentencePayload(lines[index].text);
			if (payload === null) continue;
			const evaluated = evaluateChoiceSentencePayload(question, payload);
			if (!evaluated) continue;
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_visible_alias", ...evaluated.extraRules],
				result: evaluated.result,
				channel: "choice_sentence",
				wrapper: null,
				line: index + 1,
				span: { start: lines[index].start, end: lines[index].end },
			});
		}
	}

	// 3. Complete JSON declarations: whole content, terminal fenced blocks and trailing bare-JSON blocks.
	const whole = parseWholeWrapper(content);
	const wholeParsed = tryParseJson(whole.inner);
	const wholeStringTrusted =
		!wholeParsed.ok || typeof wholeParsed.value !== "string" || isTrustedJsonStringDeclaration(wholeParsed.value);
	const wholeJsonDeclaration = wholeParsed.ok && isJsonDeclarationValue(wholeParsed.value) && wholeStringTrusted;
	if (wholeJsonDeclaration) {
		const rawValue = wholeParsed.value;
		const result = isPlainObject(rawValue)
			? combineCandidateResults(evaluateObjectDeclaration(question, rawValue))
			: evalJsonValue(question, rawValue, whole.inner);
		pushDeclaration(declarations, seenSpans, {
			rules: ["r1_content_json"],
			result,
			channel: "content_json",
			wrapper: whole.wrapper === "inline_code" ? "inline_code" : "plain",
			line: 1,
			span: { start: 0, end: content.trimEnd().length },
		});
	}
	const region = scanTerminalRegion(lines, !wholeJsonDeclaration);
	const blocks = region.blocks;
	for (const block of blocks) {
		const prefix = content.slice(0, block.start);
		if (UNTRUSTED_VISIBLE_CUE.test(prefix) || REASONING_UNTRUSTED_CUE.test(prefix)) continue;
		const innerNonEmpty = block.inner
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter((line) => line.length > 0);
		let result: CandidateResult;
		let extraRules: readonly string[] = [];
		let blockRules: readonly string[] = [];
		if (block.kind === "fused") {
			const parsed = tryParseJson(block.inner.trim());
			blockRules = ["r1_terminal_fence"];
			if (!parsed.ok || !Array.isArray(parsed.value)) {
				result = { kind: "parse_error", detail: "terminal fence is not a valid JSON array" };
			} else {
				const evaluated = evaluateDeclaredPayloadDetailed(question, block.inner.trim());
				result = evaluated.result;
				extraRules = evaluated.extraRules;
			}
		} else if (innerNonEmpty.length === 0) {
			blockRules = ["r1_terminal_fence"];
			result = { kind: "parse_error", detail: "empty terminal fence" };
		} else if (innerNonEmpty.length === 1) {
			const marker = parseVisibleMarkerLine(innerNonEmpty[0]);
			if (marker) {
				if (marker.payload.length === 0) {
					result = { kind: "missing_prediction", detail: "empty answer marker" };
					extraRules = marker.extraRules;
				} else {
					const evaluated = evaluateDeclaredPayloadDetailed(question, marker.payload);
					result = evaluated.result;
					extraRules = [...marker.extraRules, ...evaluated.extraRules];
				}
				blockRules = [marker.rule];
			} else {
				const parsed = tryParseJson(block.inner.trim());
				if (parsed.ok) {
					blockRules = ["r1_content_json"];
					if (isJsonDeclarationValue(parsed.value)) {
						const evaluated = evaluateDeclaredPayloadDetailed(question, block.inner.trim());
						result = evaluated.result;
						extraRules = evaluated.extraRules;
					} else {
						result = { kind: "parse_error", detail: "terminal fence content is not an answer value" };
					}
				} else {
					blockRules = ["r1_terminal_fence"];
					const evaluated = evaluateDeclaredPayloadDetailed(question, innerNonEmpty[0]);
					result = evaluated.result;
					extraRules = evaluated.extraRules;
				}
			}
		} else {
			const evaluations = innerNonEmpty.map((line) => evaluateFenceInnerLine(question, line));
			const combined = combineFenceLineEvaluations(evaluations);
			result = combined.result;
			extraRules = combined.extraRules;
			blockRules = ["r1_terminal_fence"];
		}
		pushDeclaration(declarations, seenSpans, {
			rules: [...blockRules, ...extraRules],
			result,
			channel: "terminal_fence",
			wrapper: block.kind === "fused" ? "fused_fence" : "standard_fence",
			line: block.kind === "fused" ? block.open + 1 : block.open + 2,
			span: { start: block.start, end: block.end },
		});
	}
	// Bare JSON declarations inside the contiguous terminal answer region.
	if (region.bareJson.length > 0) {
		const firstIndex = region.bareJson[0].index;
		const prefixLines = lines.slice(0, firstIndex).map((line) => line.text);
		const prefix = prefixLines.join("\n");
		const hasFenceRemnant = prefixLines.some(
			(line, index) => line.includes("```") && !blocks.some((block) => index >= block.open && index <= block.close),
		);
		if (!UNTRUSTED_VISIBLE_CUE.test(prefix) && !REASONING_UNTRUSTED_CUE.test(prefix) && !hasFenceRemnant) {
			const answerShaped = region.bareJson.filter((item) => isAnswerShapedJsonValue(item.parsed.value));
			const chosen = answerShaped.length > 0 ? answerShaped : [region.bareJson[region.bareJson.length - 1]];
			for (const item of chosen) {
				const raw = item.parsed.value;
				if (typeof raw === "string" && !isTrustedJsonStringDeclaration(raw)) continue;
				const result = isPlainObject(raw)
					? combineCandidateResults(evaluateObjectDeclaration(question, raw))
					: evalJsonValue(question, raw, item.parsed.rawText);
				pushDeclaration(declarations, seenSpans, {
					rules: ["r1_content_json"],
					result,
					channel: "content_json",
					wrapper: "bare_json",
					line: item.index + 1,
					span: { start: lines[item.index].start, end: lines[item.index].end },
				});
			}
		}
	}
	// Single-line triple-backtick wrapping of a complete JSON array at the end of the response.
	const singleLineFence = /^[ \t]*```(?:json|text)?[ \t]*(\[[^\r\n]*\])[ \t]*```[ \t]*$/iu.exec(lines[lastIndex].text);
	if (singleLineFence) {
		const prefixText = content.slice(0, lines[lastIndex].start);
		const fenceReason =
			localUntrustedVisibleReason(lines, lastIndex) ??
			(UNTRUSTED_VISIBLE_CUE.test(prefixText) || REASONING_UNTRUSTED_CUE.test(prefixText)
				? "visible declaration introduced in untrusted context"
				: null);
		if (fenceReason === null) {
			const evaluated = evaluateDeclaredPayloadDetailed(question, singleLineFence[1] ?? "");
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_terminal_fence", ...evaluated.extraRules],
				result: evaluated.result,
				channel: "terminal_fence",
				wrapper: "single_line_fence",
				line: lastIndex + 1,
				span: { start: lines[lastIndex].start, end: lines[lastIndex].end },
			});
		}
	}

	// Deterministic prose suffixes and standalone final-line keys. Every complete suffix declaration
	// participates in conflict checking; declarations inside untrusted/example/retracted context are dropped.
	const lastText = lines[lastIndex].text.trim();
	for (let index = 0; index < lines.length; index++) {
		if (fenceStates.inside[index]) continue;
		const lineText = lines[index].text.trim();
		if (lineText.length === 0) continue;
		if (localUntrustedVisibleReason(lines, index) !== null) continue;
		if (question.question_type !== "fill_blank") {
			const proseKeys = choiceProseSuffix(lineText);
			if (proseKeys !== null) {
				const keys = parseDirectChoiceKeys(question, proseKeys);
				if (keys && keys.length > 0) {
					pushDeclaration(declarations, seenSpans, {
						rules: ["r1_visible_alias", "r1_prose_choice_suffix"],
						result: evalKeysAsChoice(question, keys, lineText),
						channel: "choice_sentence",
						wrapper: "prose_suffix",
						line: index + 1,
						span: { start: lines[index].start, end: lines[index].end },
					});
				}
			}
			const tailKeys = choiceTailPayload(lineText);
			if (tailKeys !== null) {
				const keys = parseDirectChoiceKeys(question, tailKeys);
				if (keys && keys.length > 0) {
					pushDeclaration(declarations, seenSpans, {
						rules: ["r1_visible_alias", "r1_choice_sentence_tail"],
						result: evalKeysAsChoice(question, keys, lineText),
						channel: "choice_sentence",
						wrapper: "choice_tail",
						line: index + 1,
						span: { start: lines[index].start, end: lines[index].end },
					});
				}
			}
		} else {
			const proseArray = evaluateFillProseArraySuffix(lineText);
			if (proseArray) {
				pushDeclaration(declarations, seenSpans, {
					rules: proseArray.extraRules,
					result: proseArray.result,
					channel: "prose_suffix",
					wrapper: "prose_array_suffix",
					line: index + 1,
					span: { start: lines[index].start, end: lines[index].end },
				});
			}
		}
	}
	const lastLineUntrusted = localUntrustedVisibleReason(lines, lastIndex);
	const lastLineInsideFence = fenceStates.inside[lastIndex] === true;
	if (question.question_type !== "fill_blank") {
		const standaloneParagraph = lastIndex === 0 || lines[lastIndex - 1].text.trim().length === 0;
		if (standaloneParagraph && !parsedMarkers.has(lastIndex) && !lastLineInsideFence && lastLineUntrusted === null) {
			const lastSyntax = parseChoiceSyntax(question, lastText);
			if (lastSyntax.kind === "keys") {
				pushDeclaration(declarations, seenSpans, {
					rules: [lastIndex === 0 ? "r1_standalone" : "r1_standalone_last_key"],
					result: evalKeysAsChoice(question, lastSyntax.keys, lastText),
					channel: lastIndex === 0 ? "standalone" : "last_line",
					wrapper: null,
					line: lastIndex + 1,
					span: { start: lines[lastIndex].start, end: lines[lastIndex].end },
				});
			}
		}
	}

	// Cross-line headings consume only the immediately following complete answer block.
	for (const emptyIndex of emptyMarkerIndexes) {
		const marker = parsedMarkers.get(emptyIndex);
		if (!marker) continue;
		let next = emptyIndex + 1;
		while (next < lines.length) {
			if (lines[next].text.trim().length === 0) {
				next++;
				continue;
			}
			if (parsedMarkers.get(next)?.payload.length === 0) {
				next++;
				continue;
			}
			break;
		}
		if (next >= lines.length) continue;
		const nextMarker = parsedMarkers.get(next);
		if (nextMarker && nextMarker.payload.length > 0) continue;
		if (/^[ \t]*```/u.test(lines[next].text)) continue;
		if (declarations.some((declaration) => declaration.line === next + 1)) continue;
		const payloadText = lines[next].text.trim();
		if (next !== lastIndex) {
			// A non-terminal heading only declares when its adjacent line is itself a compact answer:
			// a clear choice key/label, or a compact numeric/symbolic fill token. Prose, display math,
			// placeholder tags and full sentences remain wrappers.
			if (question.question_type === "fill_blank") {
				if (!/^[^\s<>$`。，；;：:\u4e00-\u9fff]{1,32}$/u.test(payloadText) || fenceStates.inside[next]) {
					continue;
				}
			} else if (!/^(?:\*{0,2})[A-Za-z](?:[.、．:：][ \t]*[^\r\n]+)?(?:\*{0,2})$/u.test(payloadText)) {
				continue;
			}
		}
		const evaluated = evaluateDeclaredPayloadDetailed(question, payloadText);
		if (evaluated.result.kind !== "valid" && evaluated.result.kind !== "needs_reformat") {
			continue;
		}
		const reason = localUntrustedVisibleReason(lines, emptyIndex);
		const rules = [...new Set([marker.rule, "r1_header_payload", ...marker.extraRules, ...evaluated.extraRules])];
		pushDeclaration(declarations, seenSpans, {
			rules: reason ? [...rules, "r1_untrusted_context"] : rules,
			result: reason ? { kind: "parse_error", detail: reason } : evaluated.result,
			channel: marker.kind === "alias" || marker.kind === "header" ? "visible_alias" : "content_marker",
			wrapper: "header_payload",
			line: next + 1,
			span: { start: lines[next].start, end: lines[next].end },
		});
	}

	if (declarations.length === 0 && emptyMarkerIndexes.length > 0) {
		const firstEmpty = emptyMarkerIndexes[0];
		const onlyEmptyMarkers = lines.every(
			(line, index) => line.text.trim().length === 0 || parsedMarkers.get(index)?.payload.length === 0,
		);
		const marker = parsedMarkers.get(firstEmpty);
		if (marker) {
			pushDeclaration(declarations, seenSpans, {
				rules: [marker.rule, ...marker.extraRules],
				result: onlyEmptyMarkers
					? { kind: "missing_prediction", detail: "empty answer marker" }
					: { kind: "parse_error", detail: "malformed empty visible answer submission" },
				channel: marker.kind === "alias" ? "visible_alias" : "content_marker",
				wrapper: marker.wrapper,
				line: firstEmpty + 1,
				span: { start: lines[firstEmpty].start, end: lines[firstEmpty].end },
			});
		}
	}
	if (declarations.length > 0) {
		// An empty marker is tolerated only as a heading before a real later submission. A legal answer
		// followed by an extra empty final-answer marker must not be swallowed.
		for (const emptyIndex of emptyMarkerIndexes) {
			if (declarations.some((declaration) => declaration.line != null && declaration.line - 1 > emptyIndex))
				continue;
			const marker = parsedMarkers.get(emptyIndex);
			if (!marker) continue;
			pushDeclaration(declarations, seenSpans, {
				rules: [marker.rule, ...marker.extraRules],
				result: { kind: "parse_error", detail: "empty answer marker is not a heading before a submission" },
				channel: marker.kind === "alias" ? "visible_alias" : "content_marker",
				wrapper: marker.wrapper,
				line: emptyIndex + 1,
				span: { start: lines[emptyIndex].start, end: lines[emptyIndex].end },
			});
		}
		// Screen visible declarations with nearby example/retraction/abstention context. Tool calls and
		// complete terminal fences keep their own prefix/conflict checks.
		for (let index = 0; index < declarations.length; index++) {
			const declaration = declarations[index];
			if (declaration.channel === "terminal_fence") continue;
			if (
				declaration.channel === "content_json" &&
				(declaration.wrapper === "plain" || declaration.wrapper === "inline_code")
			) {
				continue;
			}
			if (declaration.line === null || declaration.line === undefined) continue;
			const reason = localUntrustedVisibleReason(lines, declaration.line - 1);
			if (!reason) continue;
			const rules = [...new Set([...(declaration.rules ?? declaration.source.split("+")), "r1_untrusted_context"])];
			declarations[index] = {
				...declaration,
				source: rules.join("+"),
				result: { kind: "parse_error", detail: reason },
				rules,
			};
		}
		return { declarations };
	}

	// 4. No explicit declaration: an unambiguous standalone answer or final-line choice label.
	if (hasMalformedFallbackSyntax(content)) return { declarations };
	const lastLine = lines[lastIndex].text.trim();
	if (question.question_type === "fill_blank") {
		const standalone = isStandaloneFillValue(content);
		if (standalone !== null) {
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_standalone"],
				result: classifyFillPrediction([standalone]),
				channel: "standalone",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: 0, end: content.length },
			});
		}
		return { declarations };
	}

	const wholeTrim = content.trim();
	if (ACKNOWLEDGEMENT.test(wholeTrim)) return { declarations };
	if (!/[\r\n]/u.test(wholeTrim)) {
		if (/^[[{"]./u.test(wholeTrim)) {
			if (parseBareJsonLine(wholeTrim) !== null) return { declarations };
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_content_last_line"],
				result: evaluateDeclaredPayload(question, wholeTrim),
				channel: "last_line",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: 0, end: content.length },
			});
			return { declarations };
		}
		const syntax = parseChoiceSyntax(question, wholeTrim);
		if (syntax.kind === "keys") {
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_standalone"],
				result: evalKeysAsChoice(question, syntax.keys, wholeTrim),
				channel: "standalone",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: 0, end: content.length },
			});
			return { declarations };
		}
		if (syntax.kind === "invalid") {
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_standalone"],
				result: { kind: "invalid_format", detail: syntax.detail, raw: wholeTrim },
				channel: "standalone",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: 0, end: content.length },
			});
			return { declarations };
		}
		if (syntax.kind === "ambiguous") {
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_standalone"],
				result: { kind: "parse_error", detail: syntax.detail },
				channel: "standalone",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: 0, end: content.length },
			});
			return { declarations };
		}
		if (syntax.kind === "blank") {
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_standalone"],
				result: { kind: "missing_prediction", detail: "blank answer" },
				channel: "standalone",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: 0, end: content.length },
			});
			return { declarations };
		}
	}
	if (lastLine.length > 0) {
		if (/^[[{"]./u.test(lastLine)) {
			if (parseBareJsonLine(lastLine) !== null) return { declarations };
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_content_last_line"],
				result: evaluateDeclaredPayload(question, lastLine),
				channel: "last_line",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: lines[lastIndex].start, end: lines[lastIndex].end },
			});
			return { declarations };
		}
		const lastDirectKeys = parseDirectChoiceKeys(question, lastLine);
		if (lastDirectKeys && lastDirectKeys.length > 0) {
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_content_last_line"],
				result: evalKeysAsChoice(question, lastDirectKeys, lastLine),
				channel: "last_line",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: lines[lastIndex].start, end: lines[lastIndex].end },
			});
			return { declarations };
		}
		const lastSyntax = parseChoiceSyntax(question, lastLine);
		if (lastSyntax.kind === "keys") {
			// Multi-line option analysis ("A. text" / "B. text") is not a submission by itself.
			return { declarations };
		}
		if (lastSyntax.kind === "invalid") {
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_content_last_line"],
				result: { kind: "invalid_format", detail: lastSyntax.detail, raw: lastLine },
				channel: "last_line",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: lines[lastIndex].start, end: lines[lastIndex].end },
			});
			return { declarations };
		}
		if (lastSyntax.kind === "ambiguous" && lastIndex > 0) {
			pushDeclaration(declarations, seenSpans, {
				rules: ["r1_content_last_line"],
				result: { kind: "parse_error", detail: lastSyntax.detail },
				channel: "last_line",
				wrapper: null,
				line: lastIndex + 1,
				span: { start: lines[lastIndex].start, end: lines[lastIndex].end },
			});
			return { declarations };
		}
	}
	return { declarations };
}

function analyzeReasoning(question: BlindQuestion, reasoning: string): RecoveryOutcome | null {
	const lines = reasoning.split(/\r?\n/u);
	const declarations: Declaration[] = [];
	const aliasDeclarations: Declaration[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		if (FROZEN_MARKER.test(line)) {
			declarations.push({
				source: "r1_reasoning_marker",
				result: evaluateFrozenReasoningPayload(question, markerPayload(line) ?? ""),
				channel: "reasoning",
				wrapper: null,
				line: index + 1,
				span: null,
				rules: ["r1_reasoning_marker"],
			});
			continue;
		}
		const visible = parseVisibleMarkerLine(line);
		if (visible && visible.kind === "alias" && visible.payload.length > 0) {
			const evaluated = evaluateDeclaredPayloadDetailed(question, visible.payload);
			aliasDeclarations.push({
				source: [visible.rule, ...visible.extraRules].join("+"),
				result: evaluated.result,
				channel: "reasoning_alias",
				wrapper: visible.wrapper,
				line: index + 1,
				span: null,
				rules: [visible.rule, ...visible.extraRules, ...evaluated.extraRules],
			});
		}
	}
	if (declarations.length === 0) return null;
	const combined = combineDeclarations(declarations);
	if (combined.status === "missing_prediction") return null;
	if (combined.status !== "valid") {
		return {
			status: "parse_error",
			detail: "reasoning_content declarations are not a unique complete final marker",
			evidence: ["reasoning_marker"],
			declarationEvidence: evidenceOf([...declarations, ...aliasDeclarations]),
		};
	}
	if (aliasDeclarations.length > 0) {
		const allCombined = combineDeclarations([...declarations, ...aliasDeclarations]);
		if (allCombined.status !== "valid") {
			return {
				status: "parse_error",
				detail: "reasoning_content alias declaration conflicts with the frozen final marker",
				evidence: ["reasoning_marker", "reasoning_alias_conflict"],
				declarationEvidence: evidenceOf([...declarations, ...aliasDeclarations]),
			};
		}
	}
	const lastIndex = lastNonEmptyLineIndex(lines);
	if (lastIndex < 0 || !FROZEN_MARKER.test(lines[lastIndex])) return null;
	if (REASONING_UNTRUSTED_CUE.test(reasoning)) return null;
	return {
		status: "valid",
		prediction: combined.prediction,
		source: "r1_reasoning_marker",
		rawPrediction: combined.rawPrediction,
		recoveredFromReasoning: true,
		declarationEvidence: evidenceOf(declarations),
	};
}

function scanJsonStringEnd(text: string, start: number): number | null {
	let index = start + 1;
	while (index < text.length) {
		if (text[index] === '"') return index + 1;
		if (text[index] === "\\") {
			index += 2;
			continue;
		}
		index++;
	}
	return null;
}

function skipJsonValueSpan(text: string, start: number): number | null {
	let index = start;
	while (index < text.length && /[ \t\r\n]/u.test(text[index])) index++;
	if (index >= text.length) return null;
	const first = text[index];
	if (first === '"') return scanJsonStringEnd(text, index);
	if (first === "{" || first === "[") {
		const stack: string[] = [];
		while (index < text.length) {
			const char = text[index];
			if (char === '"') {
				const end = scanJsonStringEnd(text, index);
				if (end === null) return null;
				index = end;
				continue;
			}
			if (char === "{" || char === "[") {
				stack.push(char);
				index++;
				continue;
			}
			if (char === "}" || char === "]") {
				const expected = char === "}" ? "{" : "[";
				if (stack[stack.length - 1] !== expected) return null;
				stack.pop();
				index++;
				if (stack.length === 0) return index;
				continue;
			}
			index++;
		}
		return null;
	}
	const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(text.slice(index));
	if (!literal) return null;
	return index + literal[0].length;
}

/** Locates a unique raw top-level prediction value in valid tool-argument JSON so number lexemes survive. */
function extractRawPredictionValue(argsRaw: string): string | null {
	let index = 0;
	const skip = (): void => {
		while (index < argsRaw.length && /[ \t\r\n]/u.test(argsRaw[index])) index++;
	};
	skip();
	if (argsRaw[index] !== "{") return null;
	index++;
	const found: string[] = [];
	skip();
	if (argsRaw[index] === "}") return null;
	while (index < argsRaw.length) {
		skip();
		if (argsRaw[index] !== '"') return null;
		const keyEnd = scanJsonStringEnd(argsRaw, index);
		if (keyEnd === null) return null;
		let key: unknown;
		try {
			key = JSON.parse(argsRaw.slice(index, keyEnd));
		} catch {
			return null;
		}
		index = keyEnd;
		skip();
		if (argsRaw[index] !== ":") return null;
		index++;
		skip();
		const valueStart = index;
		const valueEnd = skipJsonValueSpan(argsRaw, index);
		if (valueEnd === null) return null;
		if (key === "prediction") found.push(argsRaw.slice(valueStart, valueEnd).trim());
		index = valueEnd;
		skip();
		if (argsRaw[index] === ",") {
			index++;
			continue;
		}
		if (argsRaw[index] === "}") {
			index++;
			break;
		}
		return null;
	}
	if (found.length !== 1) return null;
	return found[0];
}

function collectToolDeclarations(
	question: BlindQuestion,
	toolCalls: readonly unknown[],
	declarations: Declaration[],
): void {
	for (const rawCall of toolCalls) {
		if (!isPlainObject(rawCall)) continue;
		const fn = isPlainObject(rawCall.function) ? rawCall.function : undefined;
		const name = fn?.name ?? rawCall.name;
		if (name !== SUBMIT_ANSWER_TOOL_NAME) continue;
		const argsRaw = fn?.arguments ?? rawCall.arguments;
		let args: unknown = argsRaw;
		if (typeof argsRaw === "string") {
			const parsed = tryParseJson(argsRaw);
			if (!parsed.ok) {
				declarations.push({
					source: "r1_tool_call",
					result: { kind: "parse_error", detail: "tool arguments are not valid JSON" },
					channel: "tool",
					wrapper: "tool_arguments",
					line: null,
					span: null,
					rules: ["r1_tool_call"],
				});
				continue;
			}
			args = parsed.value;
			if (
				question.question_type === "fill_blank" &&
				isPlainObject(args) &&
				"prediction" in args &&
				!("selected_choices" in args)
			) {
				const rawPrediction = extractRawPredictionValue(argsRaw);
				if (rawPrediction?.startsWith("[")) {
					const lexemes = parseFillArrayWithNumberLexemes(rawPrediction);
					if (lexemes.ok && lexemes.numericUsed) {
						declarations.push({
							source: "r1_tool_call+r1_numeric_lexeme",
							result: evalFillValue(lexemes.values),
							channel: "tool",
							wrapper: "tool_arguments",
							line: null,
							span: null,
							rules: ["r1_tool_call", "r1_numeric_lexeme"],
						});
						continue;
					}
				}
			}
		}
		if (!isPlainObject(args)) {
			declarations.push({
				source: "r1_tool_call",
				result: { kind: "parse_error", detail: "tool arguments are not a JSON object" },
				channel: "tool",
				wrapper: "tool_arguments",
				line: null,
				span: null,
				rules: ["r1_tool_call"],
			});
			continue;
		}
		const results = evaluateObjectDeclaration(question, args);
		for (const result of results) {
			declarations.push({
				source: "r1_tool_call",
				result,
				channel: "tool",
				wrapper: "tool_arguments",
				line: null,
				span: null,
				rules: ["r1_tool_call"],
			});
		}
	}
}

function canonicalKeyOf(result: Extract<CandidateResult, { kind: "valid" }>): string {
	return JSON.stringify(result.prediction);
}

function evidenceOf(declarations: readonly Declaration[]): DeclarationEvidence[] {
	return declarations.map((declaration) => ({
		source: declaration.source,
		channel: declaration.channel ?? "unknown",
		span: declaration.span ?? null,
		line: declaration.line ?? null,
		wrapper: declaration.wrapper ?? null,
		rules: declaration.rules ?? declaration.source.split("+"),
		outcome: declaration.result.kind,
	}));
}

function combineDeclarations(declarations: readonly Declaration[]): RecoveryOutcome {
	if (declarations.length === 0) {
		return { status: "parse_error", detail: "no declarations", evidence: [] };
	}
	const valid = declarations.filter(
		(d): d is Declaration & { result: Extract<CandidateResult, { kind: "valid" }> } => d.result.kind === "valid",
	);
	if (valid.length > 0) {
		if (valid.length === declarations.length) {
			const canonical = new Set(valid.map((d) => canonicalKeyOf(d.result)));
			if (canonical.size === 1) {
				const mergedPrediction = valid[0].result.prediction;
				const sources = [...new Set(valid.map((d) => d.source))].join("+");
				return {
					status: "valid",
					prediction: mergedPrediction,
					source: sources,
					rawPrediction: valid.length === 1 ? valid[0].result.raw : valid.map((d) => d.result.raw),
					recoveredFromReasoning: false,
				};
			}
			return { status: "conflict", detail: "multiple declarations disagree" };
		}
		// A valid declaration coexists with an invalid/broken one: not a unique trustworthy submission.
		return { status: "conflict", detail: "valid declaration conflicts with another declaration" };
	}
	const invalid = declarations.filter((d) => d.result.kind === "invalid_format");
	if (invalid.length > 0) {
		const first = invalid[0].result as Extract<CandidateResult, { kind: "invalid_format" }>;
		return { status: "invalid_format", detail: first.detail, rawCandidate: first.raw };
	}
	const conflicts = declarations.filter((d) => d.result.kind === "conflict");
	if (conflicts.length > 0) {
		return { status: "parse_error", detail: "multiple declarations disagree", evidence: ["conflict"] };
	}
	const parseErrors = declarations.filter((d) => d.result.kind === "parse_error");
	if (parseErrors.length > 0) {
		const detail = (parseErrors[0].result as Extract<CandidateResult, { kind: "parse_error" }>).detail;
		return { status: "parse_error", detail, evidence: ["parse_error"] };
	}
	const missing = declarations.filter((d) => d.result.kind === "missing_prediction");
	if (missing.length === declarations.length) {
		const detail = (missing[0].result as Extract<CandidateResult, { kind: "missing_prediction" }>).detail;
		return { status: "missing_prediction", detail };
	}
	return { status: "parse_error", detail: "unclassified declaration failure", evidence: [] };
}

/** Applies R1 deterministic recovery to a consumable completion response without touching gold. */
export function analyzeCompletion(question: BlindQuestion, completion: ParsedCompletion): RecoveryOutcome {
	const declarations: Declaration[] = [];
	collectToolDeclarations(question, completion.toolCalls, declarations);
	const contentAnalysis = analyzeContent(question, completion.content);
	declarations.push(...contentAnalysis.declarations);

	if (declarations.length > 0) {
		const fragmentDeclarations = declarations.filter(
			(d): d is Declaration & { result: Extract<CandidateResult, { kind: "needs_reformat" }> } =>
				d.result.kind === "needs_reformat",
		);
		const declarationEvidence = evidenceOf(declarations);
		if (hasVisibleAbstention(completion.content)) {
			return { status: "missing_prediction", detail: "explicit abstention", declarationEvidence };
		}
		if (fragmentDeclarations.length > 0) {
			if (declarations.length === 1) {
				const fragment = fragmentDeclarations[0].result.fragment;
				return {
					status: "needs_reformat",
					detail: "clear answer fragment needs format repair",
					fragment,
					declarationEvidence,
				};
			}
			return {
				status: "conflict",
				detail: "fragment declaration conflicts with another declaration",
				declarationEvidence,
			};
		}
		const combined = combineDeclarations(declarations);
		if (
			combined.status === "parse_error" &&
			completion.finishReason === "length" &&
			declarations.every(
				(d) =>
					d.result.kind === "parse_error" &&
					(d.result as Extract<CandidateResult, { kind: "parse_error" }>).truncated === true,
			)
		) {
			return {
				status: "truncated",
				detail: "incomplete declaration truncated at output limit",
				declarationEvidence,
			};
		}
		return { ...combined, declarationEvidence };
	}

	const content = completion.content;
	const trimmed = content.trim();
	// Explicit abstention in the visible response always wins over reasoning-channel fallback and length status.
	if (hasVisibleAbstention(content)) return { status: "missing_prediction", detail: "explicit abstention" };

	// Visible content/tool has no declaration: strict, unique frozen-marker fallback from reasoning_content only.
	const reasoningOutcome = analyzeReasoning(question, completion.reasoningContent ?? "");
	if (reasoningOutcome) return reasoningOutcome;

	if (completion.finishReason === "length") {
		return { status: "truncated", detail: "output truncated with no complete answer" };
	}
	if (completion.finishReason === "tool_calls" && completion.toolCalls.length === 0) {
		return { status: "protocol_loss", detail: "finish_reason tool_calls without tool calls" };
	}
	if (trimmed.length === 0) return { status: "missing_prediction", detail: "empty response content" };
	return { status: "parse_error", detail: "no unambiguous final answer declaration", evidence: ["derivation_only"] };
}

export type RepairVerification =
	| { readonly status: "accepted"; readonly prediction: readonly string[]; readonly raw: unknown }
	| { readonly status: "rejected"; readonly detail: string }
	| { readonly status: "invalid_format"; readonly detail: string };

type StrictArrayParse =
	| { readonly kind: "array"; readonly values: readonly unknown[] }
	| { readonly kind: "missing" }
	| { readonly kind: "rejected"; readonly detail: string };

function parseStrictArrayFromCompletion(question: BlindQuestion, completion: ParsedCompletion): StrictArrayParse {
	const arrays: unknown[] = [];
	let structuredDeclaration = false;
	for (const rawCall of completion.toolCalls) {
		if (!isPlainObject(rawCall)) continue;
		const fn = isPlainObject(rawCall.function) ? rawCall.function : undefined;
		const name = fn?.name ?? rawCall.name;
		if (name !== SUBMIT_ANSWER_TOOL_NAME) continue;
		let argsRaw = fn?.arguments ?? rawCall.arguments;
		if (typeof argsRaw === "string") {
			const parsed = tryParseJson(argsRaw);
			if (!parsed.ok) return { kind: "rejected", detail: "repair tool arguments are not valid JSON" };
			argsRaw = parsed.value;
		}
		if (!isPlainObject(argsRaw)) return { kind: "rejected", detail: "repair tool arguments are not an object" };
		if (!("prediction" in argsRaw)) return { kind: "rejected", detail: "repair tool call missing prediction" };
		if (argsRaw.selected_choices !== undefined) {
			return { kind: "rejected", detail: "repair must not use selected_choices" };
		}
		const value = argsRaw.prediction;
		structuredDeclaration = true;
		if (typeof value === "string" && question.question_type === "fill_blank") arrays.push([value]);
		else arrays.push(value);
	}
	const lines = completion.content.split(/\r?\n/u);
	let aliasMalformed = false;
	for (const line of lines) {
		const fusedFence = FUSED_FENCE_OPEN.exec(line);
		if (fusedFence) {
			const parsedFused = tryParseJson(fusedFence[1] ?? "");
			if (parsedFused.ok) arrays.push(parsedFused.value);
			else aliasMalformed = true;
			continue;
		}
		const visible = parseVisibleMarkerLine(line);
		if (visible) {
			if (visible.kind === "alias") {
				const parsedAlias = tryParseJson(stripVerifiableWrappers(visible.payload));
				if (parsedAlias.ok) arrays.push(parsedAlias.value);
				else aliasMalformed = true;
				continue;
			}
			structuredDeclaration = true;
			const parsed = tryParseJson(stripVerifiableWrappers(visible.payload));
			if (!parsed.ok) return { kind: "rejected", detail: "repair marker payload is not valid JSON" };
			arrays.push(parsed.value);
			continue;
		}
		if (choiceSentencePayload(line) !== null) {
			aliasMalformed = true;
			continue;
		}
		// Any extra bare JSON declaration in a repair response must also agree; conflicting declarations are rejected.
		const extra = parseBareJsonLine(line);
		if (extra) arrays.push(extra.value);
	}
	if (!structuredDeclaration) return { kind: "missing" };
	if (aliasMalformed)
		return { kind: "rejected", detail: "repair response has malformed or non-JSON extra declaration" };
	if (arrays.length > 1) {
		const canonical = new Set(arrays.map((value) => JSON.stringify(value)));
		if (canonical.size !== 1) return { kind: "rejected", detail: "repair response has conflicting declarations" };
	}
	const value = arrays[0];
	if (value === null || (Array.isArray(value) && value.length === 0)) return { kind: "missing" };
	if (!Array.isArray(value)) return { kind: "rejected", detail: "repair payload is not a JSON array" };
	return { kind: "array", values: value };
}

function mapChoiceSequence(
	question: BlindQuestion,
	raw: readonly unknown[],
): { keys: string[] } | { rejected: string } | { invalid: string } {
	const info = choiceInfo(question);
	const keys: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string") return { invalid: "repair array contains a non-string entry" };
		const match = matchChoiceEntry(question, info, entry);
		if (match.kind === "key") keys.push(match.key);
		else if (match.kind === "keys") keys.push(...match.keys);
		else if (match.kind === "blank") return { invalid: "repair array contains a blank entry" };
		else return { invalid: "repair array contains an unknown option key" };
	}
	return { keys };
}

/** Verifies an R2 format-repair response mechanically against the original fragment values and order. */
export function verifyRepairResponse(
	question: BlindQuestion,
	completion: ParsedCompletion,
	fragment: RepairFragment,
): RepairVerification {
	const parsed = parseStrictArrayFromCompletion(question, completion);
	if (parsed.kind === "missing")
		return { status: "rejected", detail: "repair response has no strict array declaration" };
	if (parsed.kind === "rejected") return { status: "rejected", detail: parsed.detail };
	if (question.question_type === "fill_blank") {
		if (!parsed.values.every((entry): entry is string => typeof entry === "string")) {
			return { status: "rejected", detail: "repair fill_blank array contains non-string entries" };
		}
		const normalizedRepaired = parsed.values.map((value) => normalizeWidthTrim(value));
		const normalizedExpected = fragment.expectedValues.map((value) => normalizeWidthTrim(value));
		if (normalizedRepaired.length !== normalizedExpected.length) {
			return { status: "rejected", detail: "repair changed the number of blank values" };
		}
		for (let index = 0; index < normalizedExpected.length; index++) {
			if (normalizedRepaired[index] !== normalizedExpected[index]) {
				return { status: "rejected", detail: "repair changed a value or blank order" };
			}
		}
		const classified = classifyFillPrediction(parsed.values);
		if (classified.kind === "valid") {
			return { status: "accepted", prediction: classified.prediction, raw: parsed.values };
		}
		if (classified.kind === "invalid_format") return { status: "invalid_format", detail: classified.detail };
		return { status: "rejected", detail: "repair result is missing or unparseable" };
	}
	const mapped = mapChoiceSequence(question, parsed.values);
	if ("invalid" in mapped) return { status: "rejected", detail: mapped.invalid };
	if ("rejected" in mapped) return { status: "rejected", detail: mapped.rejected };
	if (mapped.keys.length !== fragment.expectedValues.length) {
		return { status: "rejected", detail: "repair changed the number of selected choices" };
	}
	for (let index = 0; index < fragment.expectedValues.length; index++) {
		if (mapped.keys[index] !== fragment.expectedValues[index]) {
			return { status: "rejected", detail: "repair changed a selected choice or its order" };
		}
	}
	const classified = classifyChoicePrediction(question, parsed.values);
	if (classified.kind === "valid") {
		return { status: "accepted", prediction: classified.prediction, raw: parsed.values };
	}
	if (classified.kind === "invalid_format") return { status: "invalid_format", detail: classified.detail };
	return { status: "rejected", detail: "repair result is not a valid answer" };
}

/** Priority among accumulated failure evidence: invalid_format > parse_error > missing_prediction. */
export function resolveFailureReason(
	flags: { readonly invalidFormat: boolean; readonly parseError: boolean; readonly missingPrediction: boolean },
	requestFailed: boolean,
): AnomalyReason {
	if (flags.invalidFormat) return "invalid_format";
	if (flags.parseError) return "parse_error";
	if (flags.missingPrediction) return "missing_prediction";
	if (requestFailed) return "request_failed";
	return "parse_error";
}
