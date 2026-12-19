import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseBlindDataset, parseGoldDataset } from "../src/text-eval/blind.ts";
import { ComparisonError, comparePredictionDocuments } from "../src/text-eval/compare.ts";
import {
	DEFAULT_SCORING_CONFIG,
	fillAnswersMatch,
	normalizeFillAnswer,
	resolveScoringConfig,
	ScoringConfigError,
} from "../src/text-eval/fill-blank.ts";
import {
	buildPredictionsDocument,
	computeSummary,
	nearlyEqualRates,
	ScoringError,
	scoreTextRun,
	validatePredictionsSemantics,
	validatePredictionsStructure,
} from "../src/text-eval/score.ts";
import { buildProtocol, createTextRun, RunStore } from "../src/text-eval/storage.ts";
import type {
	AnomalyReason,
	BlindDataset,
	BlindQuestion,
	GoldDataset,
	GoldRecord,
	PredictionsDocument,
	TerminalState,
	ThinkingMode,
} from "../src/text-eval/types.ts";
import { fillQuestion, goldRecord, goldText, multipleQuestion, singleQuestion } from "./text-fixtures.ts";

function makeBlind(questions: readonly BlindQuestion[], split: BlindDataset["split"] = "dev"): BlindDataset {
	const text = JSON.stringify(questions);
	return parseBlindDataset(text, { split });
}

function makeGold(
	questions: readonly BlindQuestion[],
	answers: Readonly<Record<string, readonly string[]>>,
): GoldDataset {
	const records: GoldRecord[] = questions.map((question) => goldRecord(question, answers[question.id]));
	return parseGoldDataset(JSON.stringify(records), makeBlind(questions));
}

function makeProtocol(
	blind: BlindDataset,
	options: { readonly thinking?: ThinkingMode; readonly runId?: string; readonly modelId?: string } = {},
) {
	return buildProtocol({
		runId: options.runId ?? "20261218T000000Z-test0001",
		split: blind.split,
		modelId: options.modelId ?? "qwen3.5-2b",
		modelVersion: "Q4_K_M-sha256",
		datasetVersion: "synthetic-dev",
		datasetSha256: blind.sha256,
		datasetCount: blind.questions.length,
		thinking: options.thinking ?? "off",
		decoding: {
			temperature: 0.2,
			top_p: 0.95,
			top_k: 40,
			min_p: 0.05,
			presence_penalty: 0,
			max_tokens: 4096,
			seed_mode: "sha256-id-v1",
		},
		concurrency: 1,
		backendBuild: "b11669-fixture",
		baseUrl: "http://127.0.0.1:19101/v1",
		retryBackoffMs: 0,
		timeoutMs: 5000,
	});
}

function valid(questionId: string, prediction: readonly string[], attempts = 1): TerminalState {
	return {
		question_id: questionId,
		outcome: "valid",
		prediction,
		anomaly_reason: null,
		attempted: true,
		source: "r1_content_marker",
		stage: "R0",
		attempts_used: attempts,
	};
}

function anomaly(questionId: string, reason: AnomalyReason, attempted = true): TerminalState {
	return {
		question_id: questionId,
		outcome: "anomaly",
		prediction: null,
		anomaly_reason: reason,
		attempted,
		source: "test",
		stage: "R1",
		attempts_used: attempted ? 1 : 0,
	};
}

function makeDoc(input: {
	readonly blind: BlindDataset;
	readonly gold: GoldDataset;
	readonly terminals: ReadonlyMap<string, TerminalState>;
	readonly thinking?: ThinkingMode;
	readonly runId?: string;
}) {
	const protocol = makeProtocol(input.blind, { thinking: input.thinking, runId: input.runId });
	return buildPredictionsDocument({ protocol, blind: input.blind, gold: input.gold, terminals: input.terminals });
}

describe("fill-width-trim-v1 scoring contract", () => {
	test("normalizes only targeted width characters and trim, never NFKC", () => {
		expect(normalizeFillAnswer(" １／２ ")).toBe("1/2");
		expect(normalizeFillAnswer("　Ａ　B　")).toBe("A B");
		expect(normalizeFillAnswer("A  B")).toBe("A  B");
		expect(normalizeFillAnswer("x²")).toBe("x²");
		expect(normalizeFillAnswer("②③④")).toBe("②③④");
		expect(normalizeFillAnswer("10¹²")).toBe("10¹²");
		expect(normalizeFillAnswer("90°或50°")).toBe("90°或50°");
		expect(normalizeFillAnswer("AbC")).toBe("AbC");
	});

	test("compares normalized ordered arrays and preserves duplicates and multi-blank order", () => {
		expect(fillAnswersMatch(["１／２"], ["1/2"])).toBe(true);
		expect(fillAnswersMatch(["0.5"], ["1/2"])).toBe(false);
		expect(fillAnswersMatch(["1", "1"], ["1", "1"])).toBe(true);
		expect(fillAnswersMatch(["1", "2"], ["2", "1"])).toBe(false);
		expect(fillAnswersMatch(["1"], ["1", "2"])).toBe(false);
		expect(fillAnswersMatch(["x²"], ["x²"])).toBe(true);
		expect(fillAnswersMatch(["x2"], ["x²"])).toBe(false);
		expect(fillAnswersMatch(["②③④"], ["234"])).toBe(false);
		expect(fillAnswersMatch(["(-5, -1)"], ["(-5, -1)"])).toBe(true);
	});

	test("resolves the default config and rejects unknown or unimplemented math extensions", () => {
		const resolved = resolveScoringConfig(DEFAULT_SCORING_CONFIG);
		expect(resolved.config.version).toBe("fill-width-trim-v1");
		expect(resolved.configSha256).toMatch(/^[a-f0-9]{64}$/);
		expect(resolveScoringConfig().config).toEqual(DEFAULT_SCORING_CONFIG);
		expect(resolveScoringConfig(DEFAULT_SCORING_CONFIG).configSha256).toBe(resolved.configSha256);
		const withTolerance = {
			...DEFAULT_SCORING_CONFIG,
			math: { ...DEFAULT_SCORING_CONFIG.math, mode: "tolerance", abs_tol: "0.01" },
		};
		expect(() => resolveScoringConfig(withTolerance)).toThrow(ScoringConfigError);
		expect(() => resolveScoringConfig(withTolerance)).toThrow(/not implemented/);
		const withRational = {
			...DEFAULT_SCORING_CONFIG,
			math: { ...DEFAULT_SCORING_CONFIG.math, mode: "exact_rational" },
		};
		expect(() => resolveScoringConfig(withRational)).toThrow(/not implemented/);
		const unknownMode = { ...DEFAULT_SCORING_CONFIG, math: { ...DEFAULT_SCORING_CONFIG.math, mode: "llm-judge" } };
		expect(() => resolveScoringConfig(unknownMode)).toThrow(/Unknown scoring math mode/);
		const nonzeroOff = { ...DEFAULT_SCORING_CONFIG, math: { ...DEFAULT_SCORING_CONFIG.math, abs_tol: "0.1" } };
		expect(() => resolveScoringConfig(nonzeroOff)).toThrow(/math mode "off" requires/);
		expect(() => resolveScoringConfig({ ...DEFAULT_SCORING_CONFIG, version: "fill-width-trim-v2" })).toThrow(
			/Unsupported scoring config field "version"/,
		);
		expect(() => resolveScoringConfig({ ...DEFAULT_SCORING_CONFIG, extra: true })).toThrow(
			/Unknown scoring config field/,
		);
		expect(() => resolveScoringConfig({ ...DEFAULT_SCORING_CONFIG, ordered: false })).toThrow(/ordered/);
	});
});

describe("summary math, anomalies and zero denominators", () => {
	const questions = [
		singleQuestion("s1"),
		multipleQuestion("m1"),
		fillQuestion("f1"),
		fillQuestion("f2", { question: "另一道填空题 ______．" }),
	];
	const blind = makeBlind(questions);
	const gold = makeGold(questions, { s1: ["C"], m1: ["A", "C"], f1: ["1/2"], f2: ["18"] });

	test("accepts five-option single-choice answers and their option keys", () => {
		const q5 = singleQuestion("s5", { choices: { A: "1", B: "2", C: "3", D: "4", E: "5" } });
		const b = makeBlind([q5]);
		const g = makeGold([q5], { s5: ["E"] });
		const correct = makeDoc({ blind: b, gold: g, terminals: new Map([["s5", valid("s5", ["E"])]]) });
		expect(correct.predictions[0]).toEqual({ id: "s5", prediction: ["E"], score: 1, loss_reason: null });
		const wrong = makeDoc({ blind: b, gold: g, terminals: new Map([["s5", valid("s5", ["D"])]]) });
		expect(wrong.predictions[0]).toEqual({ id: "s5", prediction: ["D"], score: 0, loss_reason: "incorrect" });
	});

	test("matches the course four-question example exactly", () => {
		const doc = makeDoc({
			blind,
			gold,
			terminals: new Map<string, TerminalState>([
				["s1", valid("s1", ["C"])],
				["m1", valid("m1", ["A"])],
				["f1", valid("f1", ["1/2"])],
				["f2", anomaly("f2", "missing_prediction")],
			]),
		});
		const s = doc.summary;
		expect(s).toMatchObject({
			expected: 4,
			attempted: 4,
			valid: 3,
			correct: 2,
			incorrect: 1,
			anomalies: 1,
			coverage: 0.75,
			anomaly_rate: 0.25,
		});
		expect(s.accuracy).toBeCloseTo(2 / 3, 12);
		expect(s.macro_by_type).toBeCloseTo(2 / 3, 12);
		expect(s.by_type.single_choice).toMatchObject({
			expected: 1,
			attempted: 1,
			valid: 1,
			correct: 1,
			incorrect: 0,
			anomalies: 0,
			accuracy: 1,
		});
		expect(s.by_type.multiple_choice).toMatchObject({
			expected: 1,
			attempted: 1,
			valid: 1,
			correct: 0,
			incorrect: 1,
			anomalies: 0,
			accuracy: 0,
		});
		expect(s.by_type.fill_blank).toMatchObject({
			expected: 2,
			attempted: 2,
			valid: 1,
			correct: 1,
			incorrect: 0,
			anomalies: 1,
			accuracy: 1,
		});
		expect(s.anomaly_by_reason).toEqual({
			missing_prediction: 1,
			not_attempted: 0,
			request_failed: 0,
			parse_error: 0,
			invalid_format: 0,
		});
		expect(s.by_school_stage.高中).toMatchObject({ correct: 1, valid: 1, accuracy: 1 });
		expect(s.by_subject.数学).toMatchObject({ expected: 4, correct: 2, valid: 3 });
		expect(s.by_subject.数学.accuracy).toBeCloseTo(2 / 3, 12);
		expect(doc.predictions).toEqual([
			{ id: "s1", prediction: ["C"], score: 1, loss_reason: null },
			{ id: "m1", prediction: ["A"], score: 0, loss_reason: "missing_options" },
			{ id: "f1", prediction: ["1/2"], score: 1, loss_reason: null },
			{ id: "f2", prediction: null, score: null, loss_reason: "missing_prediction" },
		]);
		expect(() => validatePredictionsSemantics(doc, blind, gold)).not.toThrow();
	});

	test("distinguishes overall accuracy from the three-type macro average", () => {
		const qs = [
			singleQuestion("s1"),
			singleQuestion("s2"),
			singleQuestion("s3"),
			multipleQuestion("m1"),
			fillQuestion("f1"),
		];
		const b = makeBlind(qs);
		const g = makeGold(qs, { s1: ["C"], s2: ["C"], s3: ["C"], m1: ["A", "C"], f1: ["1/2"] });
		const doc = makeDoc({
			blind: b,
			gold: g,
			terminals: new Map<string, TerminalState>([
				["s1", valid("s1", ["C"])],
				["s2", valid("s2", ["C"])],
				["s3", valid("s3", ["C"])],
				["m1", valid("m1", ["A"])],
				["f1", valid("f1", ["0.5"])],
			]),
		});
		expect(doc.summary.valid).toBe(5);
		expect(doc.summary.correct).toBe(3);
		expect(doc.summary.accuracy).toBeCloseTo(3 / 5, 12);
		expect(doc.summary.macro_by_type).toBeCloseTo(1 / 3, 12);
		expect(doc.summary.macro_by_type).not.toBeCloseTo(doc.summary.accuracy as number, 6);
	});

	test("returns null for zero denominators and for macro when any type has no valid answer", () => {
		const qs = [singleQuestion("s1"), multipleQuestion("m1"), fillQuestion("f1")];
		const b = makeBlind(qs);
		const g = makeGold(qs, { s1: ["C"], m1: ["A"], f1: ["1/2"] });
		const allAnomalies = makeDoc({
			blind: b,
			gold: g,
			terminals: new Map<string, TerminalState>([
				["s1", anomaly("s1", "not_attempted", false)],
				["m1", anomaly("m1", "request_failed")],
				["f1", anomaly("f1", "invalid_format")],
			]),
		});
		expect(allAnomalies.summary.accuracy).toBeNull();
		expect(allAnomalies.summary.macro_by_type).toBeNull();
		expect(allAnomalies.summary.coverage).toBe(0);
		expect(allAnomalies.summary.anomaly_rate).toBe(1);
		expect(allAnomalies.summary.attempted).toBe(2);
		expect(allAnomalies.summary.by_type.single_choice.accuracy).toBeNull();
		expect(allAnomalies.summary.by_school_stage.高中.accuracy).toBeNull();
		expect(allAnomalies.summary.by_subject.数学.valid).toBe(0);
		expect(allAnomalies.summary.anomaly_by_reason).toEqual({
			missing_prediction: 0,
			not_attempted: 1,
			request_failed: 1,
			parse_error: 0,
			invalid_format: 1,
		});
		const missingType = makeDoc({
			blind: b,
			gold: g,
			terminals: new Map<string, TerminalState>([
				["s1", valid("s1", ["C"])],
				["m1", anomaly("m1", "parse_error")],
				["f1", valid("f1", ["1/2"])],
			]),
		});
		expect(missingType.summary.accuracy).toBe(1);
		expect(missingType.summary.macro_by_type).toBeNull();
		expect(missingType.summary.by_type.multiple_choice.accuracy).toBeNull();
		expect(missingType.summary.by_type.single_choice.accuracy).toBe(1);
	});

	test("distinguishes multiple-choice loss reasons and fill-blank ordering rules", () => {
		const qs = [
			multipleQuestion("m_missing"),
			multipleQuestion("m_extra"),
			multipleQuestion("m_both"),
			fillQuestion("f_width"),
			fillQuestion("f_order", { question: "两空 ______ ______" }),
			fillQuestion("f_len", { question: "两空 ______ ______" }),
			singleQuestion("s_wrong"),
		];
		const b = makeBlind(qs);
		const g = makeGold(qs, {
			m_missing: ["A", "C"],
			m_extra: ["A", "C"],
			m_both: ["A", "C"],
			f_width: ["1/2"],
			f_order: ["1", "2"],
			f_len: ["1", "2"],
			s_wrong: ["C"],
		});
		const doc = makeDoc({
			blind: b,
			gold: g,
			terminals: new Map<string, TerminalState>([
				["m_missing", valid("m_missing", ["A"])],
				["m_extra", valid("m_extra", ["A", "B", "C"])],
				["m_both", valid("m_both", ["B"])],
				["f_width", valid("f_width", ["１／２"])],
				["f_order", valid("f_order", ["2", "1"])],
				["f_len", valid("f_len", ["1"])],
				["s_wrong", valid("s_wrong", ["A"])],
			]),
		});
		const rows = new Map(doc.predictions.map((row) => [row.id, row]));
		expect(rows.get("m_missing")).toMatchObject({ score: 0, loss_reason: "missing_options" });
		expect(rows.get("m_extra")).toMatchObject({ score: 0, loss_reason: "extra_options" });
		expect(rows.get("m_both")).toMatchObject({ score: 0, loss_reason: "missing_and_extra_options" });
		expect(rows.get("f_width")).toMatchObject({ score: 1, loss_reason: null, prediction: ["１／２"] });
		expect(rows.get("f_order")).toMatchObject({ score: 0, loss_reason: "incorrect" });
		expect(rows.get("f_len")).toMatchObject({ score: 0, loss_reason: "incorrect" });
		expect(rows.get("s_wrong")).toMatchObject({ score: 0, loss_reason: "incorrect" });
		expect(doc.summary.correct).toBe(1);
		expect(doc.summary.incorrect).toBe(6);
	});

	test("counts all five mutually exclusive anomaly reasons in the summary breakdown", () => {
		const qs = [
			singleQuestion("a_missing"),
			singleQuestion("a_not_attempted"),
			singleQuestion("a_request_failed"),
			singleQuestion("a_parse_error"),
			singleQuestion("a_invalid_format"),
		];
		const b = makeBlind(qs);
		const g = makeGold(b.questions, {
			a_missing: ["C"],
			a_not_attempted: ["C"],
			a_request_failed: ["C"],
			a_parse_error: ["C"],
			a_invalid_format: ["C"],
		});
		const doc = makeDoc({
			blind: b,
			gold: g,
			terminals: new Map<string, TerminalState>([
				["a_missing", anomaly("a_missing", "missing_prediction")],
				["a_not_attempted", anomaly("a_not_attempted", "not_attempted", false)],
				["a_request_failed", anomaly("a_request_failed", "request_failed")],
				["a_parse_error", anomaly("a_parse_error", "parse_error")],
				["a_invalid_format", anomaly("a_invalid_format", "invalid_format")],
			]),
		});
		expect(doc.summary).toMatchObject({
			expected: 5,
			attempted: 4,
			valid: 0,
			correct: 0,
			incorrect: 0,
			anomalies: 5,
			accuracy: null,
		});
		expect(doc.summary.coverage).toBe(0);
		expect(doc.summary.anomaly_rate).toBe(1);
		expect(doc.summary.anomaly_by_reason).toEqual({
			missing_prediction: 1,
			not_attempted: 1,
			request_failed: 1,
			parse_error: 1,
			invalid_format: 1,
		});
		expect(doc.summary.by_type.single_choice).toMatchObject({
			expected: 5,
			attempted: 4,
			valid: 0,
			anomalies: 5,
			accuracy: null,
		});
		expect(() => validatePredictionsSemantics(doc, b, g)).not.toThrow();
	});

	test("treats a missing terminal as not_attempted without fabricating attempts", () => {
		const b = makeBlind([singleQuestion("s1"), singleQuestion("s2")]);
		const g = makeGold(b.questions, { s1: ["C"], s2: ["C"] });
		const doc = makeDoc({ blind: b, gold: g, terminals: new Map([["s1", valid("s1", ["C"])]]) });
		expect(doc.summary).toMatchObject({ expected: 2, attempted: 1, valid: 1, anomalies: 1 });
		expect(doc.summary.anomaly_by_reason.not_attempted).toBe(1);
		expect(doc.predictions[1]).toEqual({ id: "s2", prediction: null, score: null, loss_reason: "not_attempted" });
	});
});

describe("Predictions self-validation", () => {
	const questions = [singleQuestion("s1"), multipleQuestion("m1"), fillQuestion("f1")];
	const blind = makeBlind(questions);
	const gold = makeGold(questions, { s1: ["C"], m1: ["A", "C"], f1: ["1/2"] });
	const baseDoc = makeDoc({
		blind,
		gold,
		terminals: new Map<string, TerminalState>([
			["s1", valid("s1", ["C"])],
			["m1", valid("m1", ["A"])],
			["f1", anomaly("f1", "missing_prediction")],
		]),
	});
	const clone = (): PredictionsDocument => JSON.parse(JSON.stringify(baseDoc)) as PredictionsDocument;

	test("accepts a valid export and rejects structural or arithmetic tampering", () => {
		expect(() => validatePredictionsSemantics(baseDoc, blind, gold)).not.toThrow();
		const badSummary = clone() as unknown as { summary: Record<string, unknown> };
		badSummary.summary.correct = 99;
		expect(() => validatePredictionsStructure(badSummary, blind)).toThrow(ScoringError);
		const badCoverage = clone() as unknown as { summary: Record<string, unknown> };
		badCoverage.summary.coverage = 0.1;
		expect(() => validatePredictionsStructure(badCoverage, blind)).toThrow(/coverage|accuracy|recomputed/);
		const extraKey = clone() as unknown as Record<string, unknown>;
		extraKey.extra = true;
		expect(() => validatePredictionsStructure(extraKey, blind)).toThrow(/unexpected field/);
		const badRowKey = clone() as unknown as { predictions: Record<string, unknown>[] };
		badRowKey.predictions[0].answers = ["C"];
		expect(() => validatePredictionsStructure(badRowKey, blind)).toThrow(/unexpected field "answers"/);
		const wrongIdOrder = clone() as unknown as { predictions: Record<string, unknown>[] };
		[wrongIdOrder.predictions[0], wrongIdOrder.predictions[1]] = [
			wrongIdOrder.predictions[1],
			wrongIdOrder.predictions[0],
		];
		expect(() => validatePredictionsStructure(wrongIdOrder, blind)).toThrow(/order mismatch/);
		const duplicateId = clone() as unknown as { predictions: Record<string, unknown>[] };
		duplicateId.predictions[1].id = duplicateId.predictions[0].id;
		expect(() => validatePredictionsStructure(duplicateId, blind)).toThrow(/Duplicate prediction id|order mismatch/);
		const anomalyScored = clone() as unknown as { predictions: Record<string, unknown>[] };
		anomalyScored.predictions[2] = { id: "f1", prediction: [], score: 0, loss_reason: "incorrect" };
		expect(() => validatePredictionsStructure({ ...anomalyScored, summary: baseDoc.summary }, blind)).toThrow();
		const wrongCombo = clone() as unknown as { predictions: Record<string, unknown>[] };
		wrongCombo.predictions[0] = { id: "s1", prediction: ["C"], score: 1, loss_reason: "incorrect" };
		expect(() => validatePredictionsStructure({ ...wrongCombo, summary: baseDoc.summary }, blind)).toThrow();
		const multiWrongReason = clone() as unknown as { predictions: Record<string, unknown>[] };
		multiWrongReason.predictions[1] = { id: "m1", prediction: ["A"], score: 0, loss_reason: "incorrect" };
		expect(() => validatePredictionsStructure({ ...multiWrongReason, summary: baseDoc.summary }, blind)).toThrow(
			/multiple_choice incorrect row/,
		);
	});

	test("semantic validation catches score/loss_reason tampering and config mismatches", () => {
		const tampered = clone() as unknown as {
			predictions: Record<string, unknown>[];
			summary: Record<string, unknown>;
		};
		tampered.predictions[0] = { id: "s1", prediction: ["A"], score: 1, loss_reason: null };
		const summary = computeSummary(tampered.predictions as unknown as PredictionsDocument["predictions"], blind);
		tampered.summary = summary as unknown as Record<string, unknown>;
		expect(() => validatePredictionsStructure(tampered, blind)).not.toThrow();
		expect(() => validatePredictionsSemantics(tampered, blind, gold)).toThrow(/disagrees with independent grading/);
		const wrongHash = clone() as unknown as { config: Record<string, unknown> };
		wrongHash.config.dataset_sha256 = "0".repeat(64);
		expect(() => validatePredictionsStructure(wrongHash, blind)).toThrow(/dataset_sha256/);
		const wrongScoring = clone() as unknown as { config: Record<string, unknown> };
		wrongScoring.config.scoring_config_sha256 = "0".repeat(64);
		expect(() => validatePredictionsStructure(wrongScoring, blind)).toThrow(/scoring_config_sha256/);
	});
});

describe("common valid sample comparison", () => {
	const questions = [
		singleQuestion("s1"),
		singleQuestion("s2"),
		multipleQuestion("m1"),
		multipleQuestion("m2"),
		fillQuestion("f1"),
		fillQuestion("f2"),
	];
	const blind = makeBlind(questions);
	const gold = makeGold(questions, {
		s1: ["C"],
		s2: ["C"],
		m1: ["A", "C"],
		m2: ["A", "C"],
		f1: ["1/2"],
		f2: ["18"],
	});

	function build(thinking: ThinkingMode, runId: string, terminals: Map<string, TerminalState>) {
		return makeDoc({ blind, gold, terminals, thinking, runId });
	}

	const base = build(
		"off",
		"20261218T000001Z-off00001",
		new Map<string, TerminalState>([
			["s1", valid("s1", ["C"])],
			["s2", valid("s2", ["C"])],
			["m1", valid("m1", ["A"])],
			["m2", anomaly("m2", "missing_prediction")],
			["f1", valid("f1", ["1/2"])],
			["f2", anomaly("f2", "parse_error")],
		]),
	);
	const target = build(
		"high",
		"20261218T000002Z-high0001",
		new Map<string, TerminalState>([
			["s1", valid("s1", ["C"])],
			["s2", valid("s2", ["A"])],
			["m1", anomaly("m1", "request_failed")],
			["m2", valid("m2", ["A", "C"])],
			["f1", valid("f1", ["1/2"])],
			["f2", valid("f2", ["18"])],
		]),
	);

	test("intersects valid ID sets, reports removals and uses null rules when a type is absent from the intersection", () => {
		const comparison = comparePredictionDocuments(base, target, blind);
		expect(comparison.expected).toBe(6);
		expect(comparison.common_size).toBe(3);
		expect(comparison.base).toMatchObject({ valid: 4, missing: 2, valid_not_in_common: 1 });
		expect(comparison.target).toMatchObject({ valid: 5, missing: 1, valid_not_in_common: 2 });
		expect(comparison.base.common.by_type).toEqual({
			single_choice: { common: 2, correct: 2, valid: 2, accuracy: 1 },
			multiple_choice: { common: 0, correct: 0, valid: 0, accuracy: null },
			fill_blank: { common: 1, correct: 1, valid: 1, accuracy: 1 },
		});
		expect(comparison.target.common.by_type.single_choice).toEqual({
			common: 2,
			correct: 1,
			valid: 2,
			accuracy: 0.5,
		});
		expect(comparison.base.common.accuracy).toBe(1);
		expect(comparison.target.common.accuracy).toBeCloseTo(2 / 3, 12);
		expect(comparison.base.common.macro_by_type).toBeNull();
		expect(comparison.target.common.macro_by_type).toBeNull();
		expect(comparison.base.full.accuracy).toBeCloseTo(3 / 4, 12);
		expect(comparison.target.full.accuracy).toBeCloseTo(4 / 5, 12);
		expect(comparison.delta.direction).toBe("target_minus_base");
		expect(comparison.delta.label).toBe("High - Off");
		expect(comparison.delta.accuracy_pp).toBeCloseTo((2 / 3 - 1) * 100, 10);
		expect(comparison.delta.macro_by_type_pp).toBeNull();
		expect(comparison.delta.by_type_pp.single_choice).toBeCloseTo(-50, 10);
		expect(comparison.delta.by_type_pp.multiple_choice).toBeNull();
		expect(comparison.delta.by_type_pp.fill_blank).toBeCloseTo(0, 10);
	});

	test("rejects mismatched blind fingerprints, splits, scoring versions, datasets and id sets", () => {
		const reordered = [...blind.questions].reverse();
		const differentBlind = parseBlindDataset(JSON.stringify(reordered), { split: "dev" });
		const tamperedTarget = JSON.parse(JSON.stringify(target)) as PredictionsDocument;
		(tamperedTarget.config as { dataset_sha256: string }).dataset_sha256 = differentBlind.sha256;
		expect(() => comparePredictionDocuments(base, tamperedTarget, blind)).toThrow(/dataset_sha256/);
		const differentScoring = JSON.parse(JSON.stringify(target)) as PredictionsDocument;
		(differentScoring.config as { scoring_version: string }).scoring_version = "fill-width-trim-v2";
		expect(() => comparePredictionDocuments(base, differentScoring, blind)).toThrow(ScoringError);
		const differentProtocol = JSON.parse(JSON.stringify(target)) as PredictionsDocument;
		(differentProtocol.config as { protocol_version: string }).protocol_version = "text-predictions-v2";
		expect(() => comparePredictionDocuments(base, differentProtocol, blind)).toThrow(ComparisonError);
		const differentDatasetVersion = JSON.parse(JSON.stringify(target)) as PredictionsDocument;
		(differentDatasetVersion.config as { dataset_version: string }).dataset_version = "other-dev";
		expect(() => comparePredictionDocuments(base, differentDatasetVersion, blind)).toThrow(ComparisonError);
		const splitTarget = JSON.parse(JSON.stringify(target)) as PredictionsDocument;
		(splitTarget as { split: string }).split = "test";
		expect(() => comparePredictionDocuments(base, splitTarget, blind)).toThrow(ComparisonError);
		const idChanged = JSON.parse(JSON.stringify(target)) as { predictions: { id: string }[] };
		idChanged.predictions[0].id = "different";
		expect(() => comparePredictionDocuments(base, idChanged, blind)).toThrow(ScoringError);
	});

	test("uses null delta when either common metric is null and labels non-off/high pairs", () => {
		const offlineTarget = build(
			"off",
			"20261218T000003Z-off00002",
			new Map<string, TerminalState>([
				["s1", valid("s1", ["C"])],
				["s2", valid("s2", ["C"])],
				["m1", valid("m1", ["A", "C"])],
				["m2", valid("m2", ["A", "C"])],
				["f1", valid("f1", ["1/2"])],
				["f2", valid("f2", ["18"])],
			]),
		);
		const comparison = comparePredictionDocuments(base, offlineTarget, blind);
		expect(comparison.common_size).toBe(4);
		expect(comparison.delta.label).toBe("off - off");
		expect(comparison.delta.macro_by_type_pp).not.toBeNull();
	});
});

describe("Phase 2 code-review regressions (C3/C4 validation and sealed scoring)", () => {
	test("rejects malformed option keys, blank fill values, non-finite or string rates before comparison", () => {
		const questions = [singleQuestion("s1"), multipleQuestion("m1"), fillQuestion("f1")];
		const blind = makeBlind(questions);
		const gold = makeGold(questions, { s1: ["C"], m1: ["A", "C"], f1: ["1/2"] });
		const doc = makeDoc({
			blind,
			gold,
			terminals: new Map<string, TerminalState>([
				["s1", valid("s1", ["C"])],
				["m1", valid("m1", ["A", "C"])],
				["f1", valid("f1", ["1/2"])],
			]),
		});
		const clone = (): PredictionsDocument => JSON.parse(JSON.stringify(doc)) as PredictionsDocument;

		const badSingle = clone() as unknown as { predictions: Record<string, unknown>[] };
		badSingle.predictions[0].prediction = ["Z", "X"];
		expect(() => validatePredictionsStructure(badSingle, blind)).toThrow(ScoringError);
		expect(() => comparePredictionDocuments(doc, badSingle, blind)).toThrow(/Invalid choice prediction structure/);

		const singleMultiple = clone() as unknown as { predictions: Record<string, unknown>[] };
		singleMultiple.predictions[0].prediction = ["A", "C"];
		expect(() => validatePredictionsStructure(singleMultiple, blind)).toThrow(/single_choice/);

		const duplicateMulti = clone() as unknown as { predictions: Record<string, unknown>[] };
		duplicateMulti.predictions[1].prediction = ["A", "A"];
		expect(() => validatePredictionsStructure(duplicateMulti, blind)).toThrow(/Duplicate option keys/);

		const blankFill = clone() as unknown as { predictions: Record<string, unknown>[] };
		blankFill.predictions[2].prediction = ["　"];
		expect(() => validatePredictionsStructure(blankFill, blind)).toThrow(/fill_blank/);

		const badStringRate = clone() as unknown as { summary: Record<string, unknown> };
		badStringRate.summary.accuracy = "1";
		expect(() => validatePredictionsStructure(badStringRate, blind)).toThrow(/summary\.accuracy/);
		expect(() => comparePredictionDocuments(doc, badStringRate, blind)).toThrow(/summary\.accuracy/);

		const badGroupRate = clone() as unknown as { summary: { by_subject: Record<string, Record<string, unknown>> } };
		badGroupRate.summary.by_subject.数学.accuracy = "1";
		expect(() => validatePredictionsStructure(badGroupRate, blind)).toThrow(/by_subject/);

		const badTypeRate = clone() as unknown as { summary: { by_type: Record<string, Record<string, unknown>> } };
		badTypeRate.summary.by_type.single_choice.accuracy = "1";
		expect(() => validatePredictionsStructure(badTypeRate, blind)).toThrow(/by_type\.single_choice\.accuracy/);

		const nonFiniteRate = clone() as unknown as { summary: Record<string, unknown> };
		nonFiniteRate.summary.accuracy = Number.NaN;
		expect(() => validatePredictionsStructure(nonFiniteRate, blind)).toThrow(/summary\.accuracy/);
		const outOfRange = clone() as unknown as { summary: Record<string, unknown> };
		outOfRange.summary.macro_by_type = 1.5;
		expect(() => validatePredictionsStructure(outOfRange, blind)).toThrow(/macro_by_type/);

		expect(nearlyEqualRates(1, 1)).toBe(true);
		expect(nearlyEqualRates(null, null)).toBe(true);
		expect(nearlyEqualRates(1, null)).toBe(false);
		expect(nearlyEqualRates("1", 1)).toBe(false);
		expect(nearlyEqualRates(Number.NaN, Number.NaN)).toBe(false);
		expect(nearlyEqualRates(1.1, 1.1)).toBe(false);
	});

	test("requires complete terminating runs by default, scores read-only under lock and never overwrites a different batch", async () => {
		const root = await mkdtemp(join(tmpdir(), "edubench-score-sealed-"));
		try {
			const questions = [singleQuestion("s1"), singleQuestion("s2")];
			const blind = makeBlind(questions);
			const goldPath = join(root, "gold.json");
			await writeFile(goldPath, goldText(questions.map((question) => goldRecord(question, ["C"]))), "utf8");
			const protocol = makeProtocol(blind, { runId: "sealed-score-001" });
			const runDir = await createTextRun({ outputRoot: join(root, "runs"), protocol, blind });
			const store = await RunStore.open(runDir, { repairTail: true });
			await store.writeTerminal(anomaly("s1", "not_attempted", false));
			await store.flush();
			const eventsBefore = await readFile(join(runDir, "events.jsonl"), "utf8");
			const terminalsBefore = await readFile(join(runDir, "terminals.json"), "utf8");
			const outDir = join(root, "preds");

			await expect(scoreTextRun({ runDir, goldPath, outDir })).rejects.toThrow(/Run is incomplete/);
			await expect(readFile(join(outDir, "Predictions_qwen3.5-2b_sealed-score-001.json"), "utf8")).rejects.toThrow();

			const scored = await scoreTextRun({ runDir, goldPath, outDir, allowIncomplete: true });
			const predictionsPath = join(outDir, "Predictions_qwen3.5-2b_sealed-score-001.json");
			expect(scored.predictionsPath).toBe(predictionsPath);
			const document = JSON.parse(await readFile(predictionsPath, "utf8")) as PredictionsDocument;
			expect(document.summary).toMatchObject({
				expected: 2,
				attempted: 0,
				valid: 0,
				anomalies: 2,
				coverage: 0,
				anomaly_rate: 1,
				accuracy: null,
				macro_by_type: null,
			});
			expect(document.predictions).toEqual([
				{ id: "s1", prediction: null, score: null, loss_reason: "not_attempted" },
				{ id: "s2", prediction: null, score: null, loss_reason: "not_attempted" },
			]);
			expect(await readFile(join(runDir, "events.jsonl"), "utf8")).toBe(eventsBefore);
			expect(await readFile(join(runDir, "terminals.json"), "utf8")).toBe(terminalsBefore);

			// Re-scoring the identical sealed batch is idempotent.
			const rescored = await scoreTextRun({ runDir, goldPath, outDir, allowIncomplete: true });
			expect(rescored.documentSha256).toBe(scored.documentSha256);

			// Existing different predictions or audit files are never overwritten.
			await writeFile(predictionsPath, '{"tampered":true}\n', "utf8");
			await expect(scoreTextRun({ runDir, goldPath, outDir, allowIncomplete: true })).rejects.toThrow(
				/Refusing to overwrite/,
			);

			const outDir2 = join(root, "preds2");
			const first = await scoreTextRun({ runDir, goldPath, outDir: outDir2, allowIncomplete: true });
			const auditPath = first.auditPath;
			const audit = JSON.parse(await readFile(auditPath, "utf8")) as Record<string, unknown>;
			audit.predictions_sha256 = "0".repeat(64);
			await writeFile(auditPath, `${JSON.stringify(audit)}\n`, "utf8");
			await expect(scoreTextRun({ runDir, goldPath, outDir: outDir2, allowIncomplete: true })).rejects.toThrow(
				/scoring audit/,
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
