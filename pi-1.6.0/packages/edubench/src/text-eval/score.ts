/** Offline scoring, independent grading, summary computation, Predictions export and self-verification. */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadGoldDataset } from "./blind.ts";
import { DEFAULT_SCORING_CONFIG, fillAnswersMatch, resolveScoringConfig } from "./fill-blank.ts";
import { average, canonicalJson, isPlainObject, safeFileToken, sha256Hex } from "./normalization.ts";
import { classifyChoicePrediction, classifyFillPrediction } from "./recovery.ts";
import { RunStore, StorageError, verifySealWithStore, withTextRunLock } from "./storage.ts";
import {
	ANOMALY_REASONS,
	type AnomalyReason,
	type BlindDataset,
	type BlindQuestion,
	type CountSummary,
	type GoldDataset,
	type GroupSummary,
	type PredictionSummary,
	type PredictionsDocument,
	type ResolvedScoringConfig,
	type ScorablePredictionRow,
	TEXT_QUESTION_TYPES,
	type TerminalState,
	type TextQuestionType,
	type TypeCountSummary,
} from "./types.ts";

export class ScoringError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ScoringError";
	}
}

function emptyAnomalyBreakdown(): Record<AnomalyReason, number> {
	const result = {} as Record<AnomalyReason, number>;
	for (const reason of ANOMALY_REASONS) result[reason] = 0;
	return result;
}

type MutableCounts = {
	expected: number;
	attempted: number;
	valid: number;
	correct: number;
	incorrect: number;
	anomalies: number;
	anomalyByReason: Record<AnomalyReason, number>;
};

function emptyCounts(): MutableCounts {
	return {
		expected: 0,
		attempted: 0,
		valid: 0,
		correct: 0,
		incorrect: 0,
		anomalies: 0,
		anomalyByReason: emptyAnomalyBreakdown(),
	};
}

function addRowToCounts(counts: MutableCounts, row: ScorablePredictionRow): void {
	counts.expected++;
	if (row.loss_reason !== "not_attempted") counts.attempted++;
	if (row.score === 1) {
		counts.correct++;
		counts.valid++;
	} else if (row.score === 0) {
		counts.incorrect++;
		counts.valid++;
	} else {
		counts.anomalies++;
		const reason = row.loss_reason as AnomalyReason;
		if (reason in counts.anomalyByReason) counts.anomalyByReason[reason]++;
	}
}

function finalizeCounts(counts: MutableCounts): TypeCountSummary {
	return {
		expected: counts.expected,
		attempted: counts.attempted,
		valid: counts.valid,
		correct: counts.correct,
		incorrect: counts.incorrect,
		anomalies: counts.anomalies,
		accuracy: average(counts.correct, counts.valid),
		coverage: average(counts.valid, counts.expected),
		anomaly_rate: average(counts.anomalies, counts.expected),
		anomaly_by_reason: { ...counts.anomalyByReason },
	};
}

/** Recomputes the complete summary from rows and blind metadata. */
export function computeSummary(rows: readonly ScorablePredictionRow[], blind: BlindDataset): PredictionSummary {
	if (rows.length !== blind.questions.length) {
		throw new ScoringError(
			`Prediction row count ${rows.length} does not match blind manifest ${blind.questions.length}`,
		);
	}
	const blindById = new Map(blind.questions.map((question) => [question.id, question]));
	const total = emptyCounts();
	const byType: Record<TextQuestionType, MutableCounts> = {
		single_choice: emptyCounts(),
		multiple_choice: emptyCounts(),
		fill_blank: emptyCounts(),
	};
	const stageCounts = new Map<string, MutableCounts>();
	const subjectCounts = new Map<string, MutableCounts>();
	for (const row of rows) {
		const question = blindById.get(row.id);
		if (!question) throw new ScoringError(`Prediction contains id not present in blind manifest`);
		addRowToCounts(total, row);
		addRowToCounts(byType[question.question_type], row);
		for (const [map, key] of [
			[stageCounts, question.school_stage],
			[subjectCounts, question.subject],
		] as const) {
			let counts = map.get(key);
			if (!counts) {
				counts = emptyCounts();
				map.set(key, counts);
			}
			addRowToCounts(counts, row);
		}
	}
	const finalizedByType = {
		single_choice: finalizeCounts(byType.single_choice),
		multiple_choice: finalizeCounts(byType.multiple_choice),
		fill_blank: finalizeCounts(byType.fill_blank),
	};
	const typeAccuracies = TEXT_QUESTION_TYPES.map((type) => finalizedByType[type].accuracy);
	const macroByType = typeAccuracies.some((value) => value === null)
		? null
		: (typeAccuracies as number[]).reduce((sum, value) => sum + value, 0) / 3;
	const groupSummary = (map: Map<string, MutableCounts>): Record<string, GroupSummary> => {
		const result: Record<string, GroupSummary> = {};
		for (const key of [...map.keys()].sort()) {
			const counts = map.get(key)!;
			result[key] = {
				expected: counts.expected,
				correct: counts.correct,
				valid: counts.valid,
				accuracy: average(counts.correct, counts.valid),
			};
		}
		return result;
	};
	const finalizedTotal = finalizeCounts(total);
	return {
		expected: finalizedTotal.expected,
		attempted: finalizedTotal.attempted,
		valid: finalizedTotal.valid,
		correct: finalizedTotal.correct,
		incorrect: finalizedTotal.incorrect,
		anomalies: finalizedTotal.anomalies,
		accuracy: finalizedTotal.accuracy,
		coverage: finalizedTotal.coverage,
		anomaly_rate: finalizedTotal.anomaly_rate,
		anomaly_by_reason: finalizedTotal.anomaly_by_reason,
		macro_by_type: macroByType,
		by_type: finalizedByType,
		by_school_stage: groupSummary(stageCounts),
		by_subject: groupSummary(subjectCounts),
	};
}

function gradeValidRow(
	question: BlindQuestion,
	prediction: readonly string[],
	goldAnswers: readonly string[],
	scoring: ResolvedScoringConfig,
): { readonly prediction: readonly string[]; readonly score: 0 | 1; readonly loss_reason: string | null } {
	if (question.question_type === "fill_blank") {
		const classified = classifyFillPrediction(prediction);
		if (classified.kind !== "valid") throw new ScoringError(`Invalid fill_blank prediction for ${question.id}`);
		const normalizedPrediction = classified.prediction;
		if (fillAnswersMatch(normalizedPrediction, goldAnswers)) {
			return { prediction: [...normalizedPrediction], score: 1, loss_reason: null };
		}
		void scoring;
		return { prediction: [...normalizedPrediction], score: 0, loss_reason: "incorrect" };
	}
	const classified = classifyChoicePrediction(question, prediction);
	if (classified.kind !== "valid") throw new ScoringError(`Invalid choice prediction for ${question.id}`);
	const predicted = classified.prediction;
	if (question.question_type === "single_choice") {
		return {
			prediction: [...predicted],
			score: predicted[0] === goldAnswers[0] ? 1 : 0,
			loss_reason: predicted[0] === goldAnswers[0] ? null : "incorrect",
		};
	}
	const goldSet = new Set(goldAnswers);
	const predSet = new Set(predicted);
	const missing = [...goldSet].filter((key) => !predSet.has(key));
	const extra = [...predSet].filter((key) => !goldSet.has(key));
	if (missing.length === 0 && extra.length === 0) {
		return { prediction: [...predicted], score: 1, loss_reason: null };
	}
	const lossReason =
		missing.length > 0 && extra.length > 0
			? "missing_and_extra_options"
			: missing.length > 0
				? "missing_options"
				: "extra_options";
	return { prediction: [...predicted], score: 0, loss_reason: lossReason };
}

function buildConfig(
	protocol: RunStore["protocol"],
	scoring: ResolvedScoringConfig,
	sealSha256: string | null,
): PredictionsDocument["config"] {
	return {
		dataset_version: protocol.dataset_version,
		dataset_sha256: protocol.dataset_sha256,
		prompt_version: protocol.prompt_version,
		...(protocol.collection_protocol !== undefined ? { collection_protocol: protocol.collection_protocol } : {}),
		decoding: {
			temperature: protocol.decoding.temperature,
			top_p: protocol.decoding.top_p,
			top_k: protocol.decoding.top_k,
			min_p: protocol.decoding.min_p,
			presence_penalty: protocol.decoding.presence_penalty,
			max_tokens: protocol.decoding.max_tokens,
			seed_mode: protocol.decoding.seed_mode,
		},
		thinking: protocol.thinking,
		...(protocol.inference
			? {
					inference: protocol.inference,
					concurrency: protocol.concurrency,
					phase_b_mode: protocol.phase_b_mode,
					backend_build: protocol.backend_build,
					model_sha256: protocol.model_sha256,
					timeout_ms: protocol.timeout_ms,
					idle_timeout_ms: protocol.idle_timeout_ms,
					max_requests_per_question: protocol.max_requests_per_question,
					retry_backoff_ms: protocol.retry_backoff_ms,
				}
			: {}),
		scoring_version: scoring.config.version,
		protocol_version: protocol.protocol_version,
		protocol_hash: protocol.protocol_hash,
		seal_sha256: sealSha256,
		scoring_config_sha256: scoring.configSha256,
		recovery_version: protocol.recovery_version,
	};
}

export type BuildDocumentInput = {
	readonly protocol: RunStore["protocol"];
	readonly blind: BlindDataset;
	readonly gold: GoldDataset;
	readonly terminals: ReadonlyMap<string, TerminalState>;
	readonly scoring?: ResolvedScoringConfig;
	readonly sealSha256?: string | null;
};

export function buildPredictionsDocument(input: BuildDocumentInput): PredictionsDocument {
	const scoring = input.scoring ?? resolveScoringConfig(DEFAULT_SCORING_CONFIG);
	const sealSha256 = input.sealSha256 ?? null;
	const rows: ScorablePredictionRow[] = [];
	for (const question of input.blind.questions) {
		const terminal = input.terminals.get(question.id);
		if (!terminal) {
			rows.push({ id: question.id, prediction: null, score: null, loss_reason: "not_attempted" });
			continue;
		}
		if (terminal.outcome === "anomaly") {
			if (terminal.anomaly_reason === null)
				throw new ScoringError(`Anomaly terminal without reason for ${question.id}`);
			rows.push({ id: question.id, prediction: null, score: null, loss_reason: terminal.anomaly_reason });
			continue;
		}
		if (terminal.prediction === null) throw new ScoringError(`Valid terminal without prediction for ${question.id}`);
		const gold = input.gold.records.get(question.id);
		if (!gold) throw new ScoringError(`Gold missing id ${question.id}`);
		const graded = gradeValidRow(question, terminal.prediction, gold.answers, scoring);
		rows.push({ id: question.id, ...graded });
	}
	const summary = computeSummary(rows, input.blind);
	const document: PredictionsDocument = {
		model_id: input.protocol.model_id,
		model_version: input.protocol.model_version,
		run_id: input.protocol.run_id,
		split: input.protocol.split,
		config: buildConfig(input.protocol, scoring, sealSha256),
		summary,
		predictions: rows,
	};
	return document;
}

const TOP_LEVEL_KEYS = new Set(["model_id", "model_version", "run_id", "split", "config", "summary", "predictions"]);
const ROW_KEYS = new Set(["id", "prediction", "score", "loss_reason"]);
const SUMMARY_KEYS = new Set([
	"expected",
	"attempted",
	"valid",
	"correct",
	"incorrect",
	"anomalies",
	"accuracy",
	"coverage",
	"anomaly_rate",
	"anomaly_by_reason",
	"macro_by_type",
	"by_type",
	"by_school_stage",
	"by_subject",
]);
const CONFIG_REQUIRED = [
	"dataset_version",
	"dataset_sha256",
	"prompt_version",
	"decoding",
	"thinking",
	"scoring_version",
	"protocol_version",
] as const;
const RATE_TOLERANCE = 1e-12;

export function nearlyEqualRates(left: unknown, right: unknown): boolean {
	if (left === null || right === null) return left === right;
	if (typeof left !== "number" || typeof right !== "number") return false;
	if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
	if (left < 0 || left > 1 || right < 0 || right > 1) return false;
	return Math.abs(left - right) <= RATE_TOLERANCE;
}

function requireNonnegativeInteger(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new ScoringError(`${label} must be a non-negative integer`);
	}
	return value;
}

function requireRate(value: unknown, label: string): number | null {
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
		throw new ScoringError(`${label} must be null or a finite number between 0 and 1`);
	}
	return value;
}

function validateAnomalyBreakdown(value: unknown, label: string): void {
	if (!isPlainObject(value)) throw new ScoringError(`${label} must be an object`);
	expectExactKeySet(Object.keys(value), ANOMALY_REASONS, label);
	for (const reason of ANOMALY_REASONS) {
		requireNonnegativeInteger(value[reason], `${label}.${reason}`);
	}
}

function requireNonEmptyString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0)
		throw new ScoringError(`${label} must be a non-empty string`);
	return value;
}

function isNonEmptyStringArray(value: unknown): value is readonly string[] {
	return (
		Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string" && entry.length > 0)
	);
}

function validateRowShape(row: unknown, index: number): ScorablePredictionRow {
	if (!isPlainObject(row)) throw new ScoringError(`predictions[${index}] must be an object`);
	for (const key of Object.keys(row)) {
		if (!ROW_KEYS.has(key)) throw new ScoringError(`predictions[${index}] has unexpected field "${key}"`);
	}
	for (const key of ROW_KEYS) {
		if (!(key in row)) throw new ScoringError(`predictions[${index}] is missing field "${key}"`);
	}
	const id = requireNonEmptyString(row.id, `predictions[${index}].id`);
	const prediction = row.prediction;
	const score = row.score;
	const lossReason = row.loss_reason;
	if (score === 1) {
		if (!isNonEmptyStringArray(prediction))
			throw new ScoringError(`predictions[${index}] score=1 requires non-empty string prediction`);
		if (lossReason !== null) throw new ScoringError(`predictions[${index}] score=1 requires loss_reason null`);
		return { id, prediction, score: 1, loss_reason: null };
	}
	if (score === 0) {
		if (!isNonEmptyStringArray(prediction))
			throw new ScoringError(`predictions[${index}] score=0 requires non-empty string prediction`);
		if (typeof lossReason !== "string")
			throw new ScoringError(`predictions[${index}] score=0 requires a loss_reason string`);
		return { id, prediction, score: 0, loss_reason: lossReason };
	}
	if (score === null) {
		if (prediction !== null) throw new ScoringError(`predictions[${index}] anomaly requires prediction null`);
		if (typeof lossReason !== "string" || !ANOMALY_REASONS.includes(lossReason as AnomalyReason)) {
			throw new ScoringError(`predictions[${index}] anomaly has invalid loss_reason`);
		}
		return { id, prediction: null, score: null, loss_reason: lossReason };
	}
	throw new ScoringError(`predictions[${index}] has invalid score`);
}

function validateConfigShape(config: unknown, blind: BlindDataset, scoring: ResolvedScoringConfig): void {
	if (!isPlainObject(config)) throw new ScoringError("config must be an object");
	for (const key of CONFIG_REQUIRED) {
		if (!(key in config)) throw new ScoringError(`config missing required field "${key}"`);
	}
	requireNonEmptyString(config.dataset_version, "config.dataset_version");
	const datasetSha = requireNonEmptyString(config.dataset_sha256, "config.dataset_sha256");
	if (!/^[a-f0-9]{64}$/.test(datasetSha)) throw new ScoringError("config.dataset_sha256 must be a sha256 hex digest");
	if (datasetSha !== blind.sha256) throw new ScoringError("config.dataset_sha256 does not match blind manifest");
	requireNonEmptyString(config.prompt_version, "config.prompt_version");
	if ("collection_protocol" in config) {
		requireNonEmptyString(config.collection_protocol, "config.collection_protocol");
	}
	if (
		typeof config.decoding !== "string" &&
		!(isPlainObject(config.decoding) && Object.keys(config.decoding).length > 0)
	) {
		throw new ScoringError("config.decoding must be a non-empty string or object");
	}
	requireNonEmptyString(config.thinking, "config.thinking");
	const scoringVersion = requireNonEmptyString(config.scoring_version, "config.scoring_version");
	if (scoringVersion !== scoring.config.version)
		throw new ScoringError("config.scoring_version does not match scoring config");
	requireNonEmptyString(config.protocol_version, "config.protocol_version");
	if ("protocol_hash" in config) {
		const protocolHash = requireNonEmptyString(config.protocol_hash, "config.protocol_hash");
		if (!/^[a-f0-9]{64}$/.test(protocolHash)) {
			throw new ScoringError("config.protocol_hash must be a sha256 hex digest");
		}
	}
	if ("seal_sha256" in config && config.seal_sha256 !== null) {
		const sealSha = requireNonEmptyString(config.seal_sha256, "config.seal_sha256");
		if (!/^[a-f0-9]{64}$/.test(sealSha)) {
			throw new ScoringError("config.seal_sha256 must be null or a sha256 hex digest");
		}
	}
	if ("scoring_config_sha256" in config && config.scoring_config_sha256 !== scoring.configSha256) {
		throw new ScoringError("config.scoring_config_sha256 does not match scoring config");
	}
}

const TYPE_SUMMARY_KEYS = [
	"expected",
	"attempted",
	"valid",
	"correct",
	"incorrect",
	"anomalies",
	"accuracy",
	"coverage",
	"anomaly_rate",
	"anomaly_by_reason",
] as const;
const GROUP_SUMMARY_KEYS = ["expected", "correct", "valid", "accuracy"] as const;

function validateTypeSummaryFields(value: unknown, label: string): void {
	if (!isPlainObject(value)) throw new ScoringError(`${label} must be an object`);
	expectExactKeySet(Object.keys(value), TYPE_SUMMARY_KEYS, label);
	for (const key of ["expected", "attempted", "valid", "correct", "incorrect", "anomalies"] as const) {
		requireNonnegativeInteger(value[key], `${label}.${key}`);
	}
	for (const key of ["accuracy", "coverage", "anomaly_rate"] as const) {
		requireRate(value[key], `${label}.${key}`);
	}
	validateAnomalyBreakdown(value.anomaly_by_reason, `${label}.anomaly_by_reason`);
}

function validateGroupMap(value: unknown, label: string): void {
	if (!isPlainObject(value)) throw new ScoringError(`${label} must be an object`);
	for (const [group, rawGroup] of Object.entries(value)) {
		if (!isPlainObject(rawGroup)) throw new ScoringError(`${label}.${group} must be an object`);
		expectExactKeySet(Object.keys(rawGroup), GROUP_SUMMARY_KEYS, `${label}.${group}`);
		for (const key of ["expected", "correct", "valid"] as const) {
			requireNonnegativeInteger(rawGroup[key], `${label}.${group}.${key}`);
		}
		requireRate(rawGroup.accuracy, `${label}.${group}.accuracy`);
	}
}

function validateSummaryShape(summary: unknown): asserts summary is PredictionSummary {
	if (!isPlainObject(summary)) throw new ScoringError("summary must be an object");
	for (const key of SUMMARY_KEYS) {
		if (!(key in summary)) throw new ScoringError(`summary missing required field "${key}"`);
	}
	for (const key of Object.keys(summary)) {
		if (!SUMMARY_KEYS.has(key)) throw new ScoringError(`summary has unexpected field "${key}"`);
	}
	for (const key of ["expected", "attempted", "valid", "correct", "incorrect", "anomalies"] as const) {
		requireNonnegativeInteger(summary[key], `summary.${key}`);
	}
	for (const key of ["accuracy", "coverage", "anomaly_rate", "macro_by_type"] as const) {
		requireRate(summary[key], `summary.${key}`);
	}
	validateAnomalyBreakdown(summary.anomaly_by_reason, "summary.anomaly_by_reason");
	if (!isPlainObject(summary.by_type)) throw new ScoringError("summary.by_type must be an object");
	const byTypeKeys = Object.keys(summary.by_type);
	expectExactKeySet(byTypeKeys, TEXT_QUESTION_TYPES, "summary.by_type");
	for (const type of TEXT_QUESTION_TYPES) {
		validateTypeSummaryFields(summary.by_type[type], `summary.by_type.${type}`);
	}
	for (const field of ["by_school_stage", "by_subject"] as const) {
		validateGroupMap(summary[field], `summary.${field}`);
	}
}

function expectExactKeySet(actual: readonly string[], expected: readonly string[], label: string): void {
	if (actual.length !== expected.length || expected.some((key) => !actual.includes(key))) {
		throw new ScoringError(`${label} must have exactly keys ${expected.join(", ")}`);
	}
}

function compareCountSummary(
	actual: Record<string, unknown>,
	expected: CountSummary | TypeCountSummary,
	label: string,
): void {
	const keys = ["expected", "attempted", "valid", "correct", "incorrect", "anomalies", "accuracy"] as const;
	for (const key of keys) {
		if (key === "accuracy") {
			if (!nearlyEqualRates(actual[key] as number | null, expected.accuracy)) {
				throw new ScoringError(`${label}.accuracy does not match recomputed value`);
			}
		} else if (actual[key] !== expected[key]) {
			throw new ScoringError(`${label}.${key} does not match recomputed value`);
		}
	}
	if ("coverage" in actual || !("coverage" in expected)) {
		if (!nearlyEqualRates(actual.coverage as number | null, (expected as TypeCountSummary).coverage)) {
			throw new ScoringError(`${label}.coverage does not match recomputed value`);
		}
	}
	if ("anomaly_rate" in actual || !("anomaly_rate" in expected)) {
		if (!nearlyEqualRates(actual.anomaly_rate as number | null, (expected as TypeCountSummary).anomaly_rate)) {
			throw new ScoringError(`${label}.anomaly_rate does not match recomputed value`);
		}
	}
	if ("anomaly_by_reason" in actual || !("anomaly_by_reason" in expected)) {
		const actualBreakdown = actual.anomaly_by_reason;
		const expectedBreakdown = (expected as TypeCountSummary).anomaly_by_reason;
		if (!isPlainObject(actualBreakdown)) throw new ScoringError(`${label}.anomaly_by_reason must be an object`);
		expectExactKeySet(Object.keys(actualBreakdown), ANOMALY_REASONS, `${label}.anomaly_by_reason`);
		for (const reason of ANOMALY_REASONS) {
			if (actualBreakdown[reason] !== expectedBreakdown[reason]) {
				throw new ScoringError(`${label}.anomaly_by_reason.${reason} does not match recomputed value`);
			}
		}
	}
}

function compareSummary(actual: PredictionSummary, expected: PredictionSummary): void {
	compareCountSummary(actual as unknown as Record<string, unknown>, expected, "summary");
	if (!nearlyEqualRates(actual.macro_by_type, expected.macro_by_type)) {
		throw new ScoringError("summary.macro_by_type does not match recomputed value");
	}
	for (const type of TEXT_QUESTION_TYPES) {
		compareCountSummary(
			actual.by_type[type] as unknown as Record<string, unknown>,
			expected.by_type[type],
			`summary.by_type.${type}`,
		);
	}
	for (const [field, expectedGroups] of [
		["by_school_stage", expected.by_school_stage],
		["by_subject", expected.by_subject],
	] as const) {
		const actualGroups = actual[field] as unknown;
		if (!isPlainObject(actualGroups)) throw new ScoringError(`summary.${field} must be an object`);
		expectExactKeySet(Object.keys(actualGroups), Object.keys(expectedGroups), `summary.${field}`);
		for (const [group, expectedGroup] of Object.entries(expectedGroups)) {
			const actualGroup = actualGroups[group];
			if (!isPlainObject(actualGroup)) throw new ScoringError(`summary.${field}.${group} must be an object`);
			if (actualGroup.expected !== undefined && actualGroup.expected !== expectedGroup.expected) {
				throw new ScoringError(`summary.${field}.${group}.expected mismatch`);
			}
			if (actualGroup.correct !== expectedGroup.correct || actualGroup.valid !== expectedGroup.valid) {
				throw new ScoringError(`summary.${field}.${group} counts mismatch`);
			}
			if (!nearlyEqualRates(actualGroup.accuracy as number | null, expectedGroup.accuracy)) {
				throw new ScoringError(`summary.${field}.${group}.accuracy mismatch`);
			}
		}
	}
}

/** Validates structure, row combinations, ID order, summary arithmetic and recomputation from rows. */
export function validatePredictionsStructure(
	doc: unknown,
	blind: BlindDataset,
	scoring: ResolvedScoringConfig = resolveScoringConfig(DEFAULT_SCORING_CONFIG),
): PredictionsDocument {
	if (!isPlainObject(doc)) throw new ScoringError("Predictions document must be a JSON object");
	for (const key of Object.keys(doc)) {
		if (!TOP_LEVEL_KEYS.has(key)) throw new ScoringError(`Predictions document has unexpected field "${key}"`);
	}
	for (const key of TOP_LEVEL_KEYS) {
		if (!(key in doc)) throw new ScoringError(`Predictions document missing field "${key}"`);
	}
	const modelId = requireNonEmptyString(doc.model_id, "model_id");
	const modelVersion = requireNonEmptyString(doc.model_version, "model_version");
	const runId = requireNonEmptyString(doc.run_id, "run_id");
	if (doc.split !== "train" && doc.split !== "dev" && doc.split !== "test") throw new ScoringError("Invalid split");
	const split = doc.split;
	validateConfigShape(doc.config, blind, scoring);
	if (!Array.isArray(doc.predictions)) throw new ScoringError("predictions must be an array");
	if (doc.predictions.length !== blind.questions.length) {
		throw new ScoringError(
			`predictions length ${doc.predictions.length} does not match blind manifest ${blind.questions.length}`,
		);
	}
	const rows: ScorablePredictionRow[] = [];
	const seen = new Set<string>();
	for (const [index, rawRow] of doc.predictions.entries()) {
		const row = validateRowShape(rawRow, index);
		if (seen.has(row.id)) throw new ScoringError(`Duplicate prediction id at index ${index}`);
		seen.add(row.id);
		const blindQuestion = blind.questions[index];
		if (row.id !== blindQuestion.id) throw new ScoringError(`prediction id order mismatch at index ${index}`);
		if (row.score === 0) {
			if (blindQuestion.question_type === "multiple_choice") {
				if (!["missing_options", "extra_options", "missing_and_extra_options"].includes(row.loss_reason ?? "")) {
					throw new ScoringError(`multiple_choice incorrect row has invalid loss_reason at index ${index}`);
				}
			} else if (row.loss_reason !== "incorrect") {
				throw new ScoringError(`incorrect row must use loss_reason "incorrect" at index ${index}`);
			}
		}
		if (row.score === null && row.loss_reason === "not_attempted") {
			// accounted for by loss_reason
		}
		if (row.score !== null && row.prediction !== null) {
			if (blindQuestion.question_type === "fill_blank") {
				const classified = classifyFillPrediction(row.prediction);
				if (classified.kind !== "valid") {
					const detail = classified.kind === "needs_reformat" ? "needs reformat" : classified.detail;
					throw new ScoringError(`Invalid fill_blank prediction structure at index ${index}: ${detail}`);
				}
			} else {
				const classified = classifyChoicePrediction(blindQuestion, row.prediction);
				if (classified.kind !== "valid") {
					const detail = classified.kind === "needs_reformat" ? "needs reformat" : classified.detail;
					throw new ScoringError(`Invalid choice prediction structure at index ${index}: ${detail}`);
				}
				if (new Set(classified.prediction).size !== row.prediction.length) {
					throw new ScoringError(`Duplicate option keys in prediction at index ${index}`);
				}
			}
		}
		rows.push(row);
	}
	validateSummaryShape(doc.summary);
	const recomputed = computeSummary(rows, blind);
	compareSummary(doc.summary as unknown as PredictionSummary, recomputed);
	const summary = doc.summary as unknown as PredictionSummary;
	if (summary.expected <= 0) throw new ScoringError("summary.expected must be positive");
	if (summary.correct > summary.valid || summary.valid > summary.attempted || summary.attempted > summary.expected) {
		throw new ScoringError("summary counts violate 0 <= correct <= valid <= attempted <= expected");
	}
	for (const type of TEXT_QUESTION_TYPES) {
		const typeSummary = summary.by_type[type];
		if (
			typeSummary.correct > typeSummary.valid ||
			typeSummary.valid > typeSummary.attempted ||
			typeSummary.attempted > typeSummary.expected
		) {
			throw new ScoringError(`summary.by_type.${type} counts violate invariants`);
		}
	}
	const coverage = summary.coverage;
	const anomalyRate = summary.anomaly_rate;
	if (coverage === null || anomalyRate === null || Math.abs(coverage + anomalyRate - 1) > RATE_TOLERANCE) {
		throw new ScoringError("coverage + anomaly_rate must equal 1");
	}
	return {
		model_id: modelId,
		model_version: modelVersion,
		run_id: runId,
		split,
		config: doc.config as PredictionsDocument["config"],
		summary,
		predictions: rows,
	};
}

/** Independently re-grades every valid row against blind and gold, then verifies the whole document. */
export function validatePredictionsSemantics(
	doc: unknown,
	blind: BlindDataset,
	gold: GoldDataset,
	scoring: ResolvedScoringConfig = resolveScoringConfig(DEFAULT_SCORING_CONFIG),
): PredictionsDocument {
	const validated = validatePredictionsStructure(doc, blind, scoring);
	const blindById = new Map(blind.questions.map((question) => [question.id, question]));
	for (const [index, row] of validated.predictions.entries()) {
		if (row.score === null) {
			const reason = row.loss_reason as AnomalyReason;
			if (!ANOMALY_REASONS.includes(reason)) throw new ScoringError(`Invalid anomaly reason at index ${index}`);
			continue;
		}
		const question = blindById.get(row.id);
		if (!question) throw new ScoringError(`Unknown prediction id at index ${index}`);
		const goldRecord = gold.records.get(row.id);
		if (!goldRecord) throw new ScoringError(`Gold missing id at index ${index}`);
		if (!row.prediction) throw new ScoringError(`Missing prediction at index ${index}`);
		const expected = gradeValidRow(question, row.prediction, goldRecord.answers, scoring);
		if (row.score !== expected.score || row.loss_reason !== expected.loss_reason) {
			throw new ScoringError(`Row ${row.id} score/loss_reason disagrees with independent grading`);
		}
		// Export rows for choice must be canonical real option keys in the stored order.
		if (question.question_type !== "fill_blank") {
			const canonical = classifyChoicePrediction(question, row.prediction);
			if (canonical.kind !== "valid" || canonicalJson(canonical.prediction) !== canonicalJson(row.prediction)) {
				throw new ScoringError(`Row ${row.id} prediction is not canonical option keys`);
			}
		}
	}
	return validated;
}

async function atomicWrite(path: string, content: string): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { flag: "wx", flush: true, mode: 0o600 });
		await rename(temporary, path);
	} finally {
		if (temporary) await rm(temporary, { force: true }).catch(() => undefined);
	}
}

export type ScoreRunResult = {
	readonly predictionsPath: string;
	readonly auditPath: string;
	readonly document: PredictionsDocument;
	readonly documentSha256: string;
};

export async function scoreTextRun(input: {
	readonly runDir: string;
	readonly goldPath: string;
	readonly outDir: string;
	readonly scoringConfig?: unknown;
	readonly allowIncomplete?: boolean;
}): Promise<ScoreRunResult> {
	const scoring = resolveScoringConfig(input.scoringConfig ?? DEFAULT_SCORING_CONFIG);
	const runDir = resolve(input.runDir);
	return withTextRunLock(runDir, async () => {
		// Sealed-run scoring is read-only under the run lock: never repair/rewrite logs or terminal index while grading.
		const store = await RunStore.open(runDir, { repairTail: false, readOnly: true });
		if (store.protocol.split === "test" && input.allowIncomplete === true) {
			throw new ScoringError("Formal test runs cannot be scored as incomplete drafts");
		}
		let sealSha256: string | null = null;
		if (store.protocol.split === "test" || existsSync(join(runDir, "seal.json"))) {
			try {
				const verified = await verifySealWithStore(runDir, store);
				sealSha256 = verified.sealSha256;
			} catch (error) {
				if (error instanceof StorageError) throw new ScoringError(`Run seal verification failed: ${error.message}`);
				throw error;
			}
			if (store.protocol.split === "test" && store.terminals.size !== store.blind.questions.length) {
				throw new ScoringError("Formal test run is not complete in its seal");
			}
		}
		// Reject unterminated attempted questions and saved fatal errors before scoring.
		for (const question of store.blind.questions) {
			const meta = store.attemptInfo(question.id);
			if (meta.fatalError) throw new ScoringError("Run aborted on a fatal request error and cannot be scored");
			if (store.terminals.has(question.id)) continue;
			if (meta.openIntentCount > 0)
				throw new ScoringError("Run has unresolved request intents; resume and finalize before scoring");
			if (meta.intentCount > 0)
				throw new ScoringError("Run has attempted questions without terminal state; resume before scoring");
		}
		const missingTerminals = store.blind.questions.filter((question) => !store.terminals.has(question.id)).length;
		if (missingTerminals > 0 && input.allowIncomplete !== true) {
			throw new ScoringError(
				`Run is incomplete (${missingTerminals} questions have no terminal state); finish the run or pass --allow-incomplete-draft explicitly`,
			);
		}
		if (store.protocol.split === "test" && missingTerminals > 0) {
			throw new ScoringError("Formal test run must contain all 10,000 terminal states before scoring");
		}
		const gold = await loadGoldDataset(input.goldPath, store.blind);
		const document = buildPredictionsDocument({
			protocol: store.protocol,
			blind: store.blind,
			gold,
			terminals: store.terminals,
			scoring,
			sealSha256,
		});
		const validated = validatePredictionsSemantics(document, store.blind, gold, scoring);
		const json = `${JSON.stringify(validated, null, 2)}\n`;
		const documentSha256 = sha256Hex(json);
		await mkdir(resolve(input.outDir), { recursive: true });
		const base = `Predictions_${safeFileToken(validated.model_id)}_${safeFileToken(validated.run_id)}`;
		const predictionsPath = join(resolve(input.outDir), `${base}.json`);
		const auditPath = join(
			resolve(input.outDir),
			`ScoringAudit_${safeFileToken(validated.model_id)}_${safeFileToken(validated.run_id)}.json`,
		);
		try {
			const existing = await readFile(predictionsPath, "utf8");
			if (existing !== json) {
				throw new ScoringError("Refusing to overwrite an existing Predictions file with different content");
			}
		} catch (error) {
			if (error instanceof ScoringError) throw error;
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		try {
			const existingAudit = JSON.parse(await readFile(auditPath, "utf8")) as unknown;
			if (
				!isPlainObject(existingAudit) ||
				existingAudit.predictions_sha256 !== documentSha256 ||
				existingAudit.gold_sha256 !== gold.sha256
			) {
				throw new ScoringError("Refusing to overwrite an existing scoring audit for a different batch");
			}
		} catch (error) {
			if (error instanceof ScoringError) throw error;
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw new ScoringError("Existing scoring audit is unreadable or for a different batch");
			}
		}
		await atomicWrite(predictionsPath, json);
		const audit = {
			audit_version: "scoring-audit-v2",
			predictions_file: `${base}.json`,
			predictions_sha256: documentSha256,
			model_id: validated.model_id,
			model_version: validated.model_version,
			run_id: validated.run_id,
			split: validated.split,
			dataset_sha256: store.blind.sha256,
			gold_sha256: gold.sha256,
			scoring_version: scoring.config.version,
			scoring_config: scoring.config,
			scoring_config_sha256: scoring.configSha256,
			protocol_version: store.protocol.protocol_version,
			protocol_hash: store.protocol.protocol_hash,
			prompt_version: store.protocol.prompt_version,
			prompt_sha256: store.protocol.prompt_sha256,
			tool_schema_sha256: store.protocol.tool_schema_sha256,
			recovery_version: store.protocol.recovery_version,
			code_commit: store.protocol.code_commit,
			model_sha256: store.protocol.model_sha256,
			chat_template_sha256: store.protocol.chat_template_sha256,
			server_props_sha256: store.protocol.server_props_sha256,
			backend_build: store.protocol.backend_build,
			...(store.protocol.inference
				? {
						inference: store.protocol.inference,
						concurrency: store.protocol.concurrency,
						phase_b_mode: store.protocol.phase_b_mode,
						requested_thinking: store.protocol.thinking,
						a_responses_with_reasoning: store.events.filter(
							(e) =>
								e.type === "request_result" &&
								e.base_phase === "a_solve" &&
								e.thinking_observation === "reasoning",
						).length,
						a_responses_without_visible_reasoning: store.events.filter(
							(e) =>
								e.type === "request_result" &&
								e.base_phase === "a_solve" &&
								e.thinking_observation === "no_visible_reasoning",
						).length,
					}
				: {}),
			seal_sha256: sealSha256,
			scored_at: new Date().toISOString(),
		};
		await atomicWrite(auditPath, `${JSON.stringify(audit, null, 2)}\n`);
		return { predictionsPath, auditPath, document: validated, documentSha256 };
	});
}

export function formatSummaryDisplay(document: PredictionsDocument): string {
	const s = document.summary;
	const rate = (value: number | null): string => (value === null ? "null" : value.toFixed(6));
	const lines = [
		`Dataset: ${document.config.dataset_version} (${document.config.dataset_sha256.slice(0, 12)}...)`,
		`Model: ${document.model_id} (${document.model_version}), run_id=${document.run_id}, split=${document.split}`,
		`Expected ${s.expected}, attempted ${s.attempted}, valid ${s.valid}, correct ${s.correct}, incorrect ${s.incorrect}, anomalies ${s.anomalies}`,
		`Accuracy ${rate(s.accuracy)}, coverage ${rate(s.coverage)}, anomaly_rate ${rate(s.anomaly_rate)}, macro_by_type ${rate(s.macro_by_type)}`,
		`By type: single=${rate(s.by_type.single_choice.accuracy)} multiple=${rate(s.by_type.multiple_choice.accuracy)} fill=${rate(s.by_type.fill_blank.accuracy)}`,
	];
	return lines.join("\n");
}

export function readPredictionsFile(path: string): Promise<unknown> {
	return readFile(path, "utf8").then((text) => JSON.parse(text) as unknown);
}
