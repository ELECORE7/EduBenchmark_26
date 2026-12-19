/** Fill-blank scoring contract fill-width-trim-v1 and strict scoring config resolution. */

import { canonicalJson, isPlainObject, normalizeWidthTrim, sha256Hex } from "./normalization.ts";
import type { FillBlankScoringConfig, ResolvedScoringConfig } from "./types.ts";

export const DEFAULT_SCORING_CONFIG: FillBlankScoringConfig = {
	version: "fill-width-trim-v1",
	trim: "ECMAScript.String.trim",
	width: "FF01-FF5E_to_ASCII_and_3000_to_0020",
	internal_whitespace: "preserve",
	case: "preserve",
	ordered: true,
	math: {
		mode: "off",
		abs_tol: "0",
		rel_tol: "0",
		units: "literal",
		policy_id: null,
	},
};

export class ScoringConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ScoringConfigError";
	}
}

const CONFIG_KEYS = new Set(["version", "trim", "width", "internal_whitespace", "case", "ordered", "math"]);
const MATH_KEYS = new Set(["mode", "abs_tol", "rel_tol", "units", "policy_id"]);

/**
 * Validates a fill-blank scoring configuration and binds its hash to the implementation and scope.
 * Only fill-width-trim-v1 with math.mode="off" is implemented; any other math mode is rejected.
 */
export function resolveScoringConfig(input: unknown = DEFAULT_SCORING_CONFIG): ResolvedScoringConfig {
	if (!isPlainObject(input)) throw new ScoringConfigError("Scoring config must be a JSON object");
	for (const key of Object.keys(input)) {
		if (!CONFIG_KEYS.has(key)) throw new ScoringConfigError(`Unknown scoring config field "${key}"`);
	}
	const expectedStrings: readonly [keyof FillBlankScoringConfig, string][] = [
		["version", "fill-width-trim-v1"],
		["trim", "ECMAScript.String.trim"],
		["width", "FF01-FF5E_to_ASCII_and_3000_to_0020"],
		["internal_whitespace", "preserve"],
		["case", "preserve"],
	];
	for (const [field, expected] of expectedStrings) {
		if (input[field] !== expected) {
			throw new ScoringConfigError(`Unsupported scoring config field "${String(field)}": expected "${expected}"`);
		}
	}
	if (input.ordered !== true)
		throw new ScoringConfigError('Unsupported scoring config field "ordered": expected true');
	const mathRaw = input.math;
	if (!isPlainObject(mathRaw)) throw new ScoringConfigError('Scoring config field "math" must be an object');
	for (const key of Object.keys(mathRaw)) {
		if (!MATH_KEYS.has(key)) throw new ScoringConfigError(`Unknown scoring math field "${key}"`);
	}
	for (const key of MATH_KEYS) {
		if (!(key in mathRaw)) throw new ScoringConfigError(`Missing scoring math field "${key}"`);
	}
	const mode = mathRaw.mode;
	if (typeof mode !== "string") throw new ScoringConfigError('Scoring math field "mode" must be a string');
	if (mode !== "off") {
		if (mode === "exact_rational" || mode === "tolerance") {
			throw new ScoringConfigError(
				`Scoring math mode "${mode}" is not implemented in this build; refusing to enable it`,
			);
		}
		throw new ScoringConfigError(`Unknown scoring math mode "${mode}"`);
	}
	if (
		mathRaw.abs_tol !== "0" ||
		mathRaw.rel_tol !== "0" ||
		mathRaw.units !== "literal" ||
		mathRaw.policy_id !== null
	) {
		throw new ScoringConfigError(
			'Scoring math mode "off" requires abs_tol="0", rel_tol="0", units="literal" and policy_id=null',
		);
	}
	const config: FillBlankScoringConfig = {
		version: "fill-width-trim-v1",
		trim: "ECMAScript.String.trim",
		width: "FF01-FF5E_to_ASCII_and_3000_to_0020",
		internal_whitespace: "preserve",
		case: "preserve",
		ordered: true,
		math: {
			mode: "off",
			abs_tol: "0",
			rel_tol: "0",
			units: "literal",
			policy_id: null,
		},
	};
	const configSha256 = sha256Hex(canonicalJson({ scope: "fill_blank", implementation: "fill-width-trim-v1", config }));
	return { config, configSha256 };
}

/** Applies only the contract width conversion and trim; internal text is preserved verbatim. */
export function normalizeFillAnswer(value: string): string {
	return normalizeWidthTrim(value);
}

/** Compares a non-empty, all-nonblank fill prediction against gold in blank order. */
export function fillAnswersMatch(prediction: readonly string[], gold: readonly string[]): boolean {
	if (prediction.length !== gold.length) return false;
	for (let index = 0; index < gold.length; index++) {
		if (normalizeFillAnswer(prediction[index]) !== normalizeFillAnswer(gold[index])) return false;
	}
	return true;
}
