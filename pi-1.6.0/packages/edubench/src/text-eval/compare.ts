/** Offline comparison of two Predictions documents on their common valid sample. */

import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { loadBlindDataset } from "./blind.ts";
import { DEFAULT_SCORING_CONFIG, resolveScoringConfig } from "./fill-blank.ts";
import { average, canonicalJson, isPlainObject, sha256Hex } from "./normalization.ts";
import { validatePredictionsStructure } from "./score.ts";
import {
	type BlindDataset,
	type BlindQuestion,
	type PredictionSummary,
	type PredictionsDocument,
	type ResolvedScoringConfig,
	type ScorablePredictionRow,
	TEXT_QUESTION_TYPES,
	type TextQuestionType,
} from "./types.ts";

export class ComparisonError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ComparisonError";
	}
}

export type CommonTypeMetrics = {
	readonly common: number;
	readonly correct: number;
	readonly valid: number;
	readonly accuracy: number | null;
};

export type CommonMetrics = {
	readonly common_size: number;
	readonly correct: number;
	readonly valid: number;
	readonly accuracy: number | null;
	readonly macro_by_type: number | null;
	readonly by_type: Readonly<Record<TextQuestionType, CommonTypeMetrics>>;
};

export type RunComparisonSide = {
	readonly model_id: string;
	readonly model_version: string;
	readonly run_id: string;
	readonly thinking: string;
	readonly protocol_version: string;
	readonly protocol_hash: string;
	readonly prompt_version: string;
	readonly recovery_version: string | null;
	readonly expected: number;
	readonly valid: number;
	readonly missing: number;
	readonly valid_not_in_common: number;
	readonly full: PredictionSummary;
	readonly common: CommonMetrics;
};

export type ComparisonConfigDiff = {
	readonly base_protocol_version: string;
	readonly target_protocol_version: string;
	readonly base_collection_protocol: string;
	readonly target_collection_protocol: string;
	readonly base_protocol_hash: string;
	readonly target_protocol_hash: string;
	readonly base_prompt_version: string;
	readonly target_prompt_version: string;
	readonly base_recovery_version: string | null;
	readonly target_recovery_version: string | null;
	readonly different_protocol_version: boolean;
	readonly different_collection_protocol: boolean;
	readonly different_protocol_hash: boolean;
	readonly different_prompt_version: boolean;
	readonly different_recovery_version: boolean;
	readonly cross_protocol_identity: boolean;
};

export type ScoringAuditBinding = {
	readonly base_audit_sha256: string;
	readonly target_audit_sha256: string;
	readonly base_predictions_sha256: string;
	readonly target_predictions_sha256: string;
	readonly base_protocol_hash: string;
	readonly target_protocol_hash: string;
	readonly base_seal_sha256: string | null;
	readonly target_seal_sha256: string | null;
	readonly gold_sha256: string;
	readonly dataset_sha256: string;
	readonly scoring_version: string;
	readonly scoring_config_sha256: string;
};

export type PredictionComparison = {
	readonly protocol_version: string;
	readonly dataset_version: string;
	readonly dataset_sha256: string;
	readonly split: string;
	readonly scoring_version: string;
	readonly scoring_config_sha256: string;
	readonly expected: number;
	readonly common_size: number;
	readonly base: RunComparisonSide;
	readonly target: RunComparisonSide;
	readonly delta: {
		readonly direction: "target_minus_base";
		readonly label: string;
		readonly accuracy_pp: number | null;
		readonly macro_by_type_pp: number | null;
		readonly by_type_pp: Readonly<Record<TextQuestionType, number | null>>;
	};
	readonly audit_binding: ScoringAuditBinding | null;
	readonly experiment?: string;
	readonly config_diff?: ComparisonConfigDiff;
};

function commonMetrics(
	rows: readonly ScorablePredictionRow[],
	questionsById: ReadonlyMap<string, BlindQuestion>,
	commonIds: ReadonlySet<string>,
): CommonMetrics {
	const counts: Record<TextQuestionType, { correct: number; valid: number; expected: number }> = {
		single_choice: { correct: 0, valid: 0, expected: 0 },
		multiple_choice: { correct: 0, valid: 0, expected: 0 },
		fill_blank: { correct: 0, valid: 0, expected: 0 },
	};
	for (const row of rows) {
		if (!commonIds.has(row.id)) continue;
		const question = questionsById.get(row.id);
		if (!question) throw new ComparisonError("Unknown question id in common set");
		const bucket = counts[question.question_type];
		bucket.expected++;
		if (row.score === 1) {
			bucket.correct++;
			bucket.valid++;
		} else if (row.score === 0) {
			bucket.valid++;
		}
	}
	const byType = {} as Record<TextQuestionType, CommonTypeMetrics>;
	for (const type of TEXT_QUESTION_TYPES) {
		const bucket = counts[type];
		byType[type] = {
			common: bucket.expected,
			correct: bucket.correct,
			valid: bucket.valid,
			accuracy: average(bucket.correct, bucket.valid),
		};
	}
	const totalExpected = counts.single_choice.expected + counts.multiple_choice.expected + counts.fill_blank.expected;
	const totalCorrect = counts.single_choice.correct + counts.multiple_choice.correct + counts.fill_blank.correct;
	const totalValid = counts.single_choice.valid + counts.multiple_choice.valid + counts.fill_blank.valid;
	const accuracies = TEXT_QUESTION_TYPES.map((type) => byType[type].accuracy);
	const macro = accuracies.some((value) => value === null)
		? null
		: (accuracies as number[]).reduce((sum, value) => sum + value, 0) / 3;
	return {
		common_size: totalExpected,
		correct: totalCorrect,
		valid: totalValid,
		accuracy: average(totalCorrect, totalValid),
		macro_by_type: macro,
		by_type: byType,
	};
}

function collectionProtocolOf(config: { readonly [key: string]: unknown }): string {
	const value = config.collection_protocol;
	if (typeof value === "string" && value.trim().length > 0) return value.trim();
	// Legacy text-predictions-v1 documents omitted collection_protocol; they are v1 collection runs.
	return "text-collect-v1";
}

function protocolIdentityOf(config: {
	readonly protocol_version: string;
	readonly collection_protocol?: string | null;
	readonly prompt_version: string;
	readonly recovery_version?: string | null;
}): string {
	return canonicalJson({
		protocol_version: config.protocol_version,
		collection_protocol: collectionProtocolOf(config as unknown as { readonly [key: string]: unknown }),
		prompt_version: config.prompt_version,
		recovery_version: typeof config.recovery_version === "string" ? config.recovery_version : null,
	});
}

function deltaPp(base: number | null, target: number | null): number | null {
	if (base === null || target === null) return null;
	return (target - base) * 100;
}

function comparisonConfigDiff(
	baseConfig: Record<string, unknown>,
	targetConfig: Record<string, unknown>,
): ComparisonConfigDiff {
	const baseRecovery = typeof baseConfig.recovery_version === "string" ? baseConfig.recovery_version : null;
	const targetRecovery = typeof targetConfig.recovery_version === "string" ? targetConfig.recovery_version : null;
	const baseProtocolHash = typeof baseConfig.protocol_hash === "string" ? baseConfig.protocol_hash : "";
	const targetProtocolHash = typeof targetConfig.protocol_hash === "string" ? targetConfig.protocol_hash : "";
	const baseProtocolVersion = typeof baseConfig.protocol_version === "string" ? baseConfig.protocol_version : "";
	const targetProtocolVersion = typeof targetConfig.protocol_version === "string" ? targetConfig.protocol_version : "";
	const baseCollectionProtocol = collectionProtocolOf(baseConfig);
	const targetCollectionProtocol = collectionProtocolOf(targetConfig);
	const basePromptVersion = typeof baseConfig.prompt_version === "string" ? baseConfig.prompt_version : "";
	const targetPromptVersion = typeof targetConfig.prompt_version === "string" ? targetConfig.prompt_version : "";
	const crossProtocolIdentity =
		canonicalJson({
			protocol_version: baseProtocolVersion,
			collection_protocol: baseCollectionProtocol,
			prompt_version: basePromptVersion,
			recovery_version: baseRecovery,
		}) !==
		canonicalJson({
			protocol_version: targetProtocolVersion,
			collection_protocol: targetCollectionProtocol,
			prompt_version: targetPromptVersion,
			recovery_version: targetRecovery,
		});
	return {
		base_protocol_version: baseProtocolVersion,
		target_protocol_version: targetProtocolVersion,
		base_collection_protocol: baseCollectionProtocol,
		target_collection_protocol: targetCollectionProtocol,
		base_protocol_hash: baseProtocolHash,
		target_protocol_hash: targetProtocolHash,
		base_prompt_version: basePromptVersion,
		target_prompt_version: targetPromptVersion,
		base_recovery_version: baseRecovery,
		target_recovery_version: targetRecovery,
		different_protocol_version: baseProtocolVersion !== targetProtocolVersion,
		different_collection_protocol: baseCollectionProtocol !== targetCollectionProtocol,
		different_protocol_hash: baseProtocolHash !== targetProtocolHash,
		different_prompt_version: basePromptVersion !== targetPromptVersion,
		different_recovery_version: baseRecovery !== targetRecovery,
		cross_protocol_identity: crossProtocolIdentity,
	};
}

/** Validates two Predictions documents for comparability and computes common-valid-sample metrics. */
export function comparePredictionDocuments(
	baseRaw: unknown,
	targetRaw: unknown,
	blind: BlindDataset,
	scoring: ResolvedScoringConfig = resolveScoringConfig(DEFAULT_SCORING_CONFIG),
	options?: { readonly allowCrossProtocol?: boolean },
): PredictionComparison {
	const allowCrossProtocol = options?.allowCrossProtocol === true;
	const base = validatePredictionsStructure(baseRaw, blind, scoring);
	const target = validatePredictionsStructure(targetRaw, blind, scoring);
	for (const doc of [base, target]) {
		if (doc.config.scoring_version !== scoring.config.version) {
			throw new ComparisonError("Predictions scoring_version is not the requested scoring config version");
		}
		if (doc.config.scoring_config_sha256 !== scoring.configSha256) {
			throw new ComparisonError("Predictions scoring config hash mismatch");
		}
		if (doc.config.dataset_sha256 !== blind.sha256)
			throw new ComparisonError("Predictions dataset fingerprint mismatch");
	}
	if (base.split !== target.split) throw new ComparisonError("Cannot compare predictions from different splits");
	if (!allowCrossProtocol && protocolIdentityOf(base.config) !== protocolIdentityOf(target.config)) {
		throw new ComparisonError(
			"Cannot compare predictions across collection_protocol/prompt_version/recovery_version without --experiment E2",
		);
	}
	if (base.config.dataset_version !== target.config.dataset_version) {
		throw new ComparisonError("Cannot compare predictions with different dataset_version");
	}
	if (base.config.scoring_version !== target.config.scoring_version) {
		throw new ComparisonError("Cannot compare predictions with different scoring_version");
	}
	if (base.config.scoring_config_sha256 !== target.config.scoring_config_sha256) {
		throw new ComparisonError("Cannot compare predictions with different scoring rule configurations");
	}
	const baseIds = base.predictions.map((row) => row.id);
	const targetIds = target.predictions.map((row) => row.id);
	if (canonicalJson(baseIds) !== canonicalJson(targetIds)) {
		throw new ComparisonError("Cannot compare predictions with different id sets or order");
	}
	const questionsById = new Map(blind.questions.map((question) => [question.id, question]));
	const baseValid = new Set(base.predictions.filter((row) => row.score !== null).map((row) => row.id));
	const targetValid = new Set(target.predictions.filter((row) => row.score !== null).map((row) => row.id));
	const commonIds = new Set<string>();
	for (const question of blind.questions) {
		if (baseValid.has(question.id) && targetValid.has(question.id)) commonIds.add(question.id);
	}
	const baseCommon = commonMetrics(base.predictions, questionsById, commonIds);
	const targetCommon = commonMetrics(target.predictions, questionsById, commonIds);
	const side = (doc: PredictionsDocument, common: CommonMetrics): RunComparisonSide => {
		const valid = doc.predictions.filter((row) => row.score !== null).length;
		const expected = blind.questions.length;
		return {
			model_id: doc.model_id,
			model_version: doc.model_version,
			run_id: doc.run_id,
			thinking: doc.config.thinking,
			protocol_version: doc.config.protocol_version,
			protocol_hash: typeof doc.config.protocol_hash === "string" ? doc.config.protocol_hash : "",
			prompt_version: doc.config.prompt_version,
			recovery_version:
				typeof (doc.config as unknown as Record<string, unknown>).recovery_version === "string"
					? ((doc.config as unknown as Record<string, unknown>).recovery_version as string)
					: null,
			expected,
			valid,
			missing: expected - valid,
			valid_not_in_common: valid - common.common_size,
			full: doc.summary,
			common,
		};
	};
	const baseLabel = base.config.thinking;
	const targetLabel = target.config.thinking;
	const label =
		baseLabel === "off" && targetLabel === "high"
			? "High - Off"
			: baseLabel === "high" && targetLabel === "off"
				? "Off - High"
				: `${targetLabel} - ${baseLabel}`;
	const byTypePp = {} as Record<TextQuestionType, number | null>;
	for (const type of TEXT_QUESTION_TYPES) {
		byTypePp[type] = deltaPp(baseCommon.by_type[type].accuracy, targetCommon.by_type[type].accuracy);
	}
	return {
		protocol_version: base.config.protocol_version,
		dataset_version: base.config.dataset_version,
		dataset_sha256: blind.sha256,
		split: base.split,
		scoring_version: base.config.scoring_version,
		scoring_config_sha256: base.config.scoring_config_sha256,
		expected: blind.questions.length,
		common_size: commonIds.size,
		base: side(base, baseCommon),
		target: side(target, targetCommon),
		delta: {
			direction: "target_minus_base",
			label,
			accuracy_pp: deltaPp(baseCommon.accuracy, targetCommon.accuracy),
			macro_by_type_pp: deltaPp(baseCommon.macro_by_type, targetCommon.macro_by_type),
			by_type_pp: byTypePp,
		},
		config_diff: comparisonConfigDiff(
			base.config as unknown as Record<string, unknown>,
			target.config as unknown as Record<string, unknown>,
		),
		audit_binding: null,
	};
}

function deriveAuditPath(predictionsPath: string): string {
	const name = basename(predictionsPath);
	if (!name.startsWith("Predictions_") || !name.endsWith(".json")) {
		throw new ComparisonError("Cannot derive ScoringAudit path from predictions filename; pass explicit audit paths");
	}
	return join(dirname(predictionsPath), `ScoringAudit_${name.slice("Predictions_".length)}`);
}

function requireAuditString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new ComparisonError(`${label} must be a non-empty string`);
	}
	return value;
}

async function verifyAuditBinding(input: {
	readonly side: "base" | "target";
	readonly predictionsPath: string;
	readonly predictionsBytes: Buffer;
	readonly predictionsRaw: unknown;
	readonly auditPath?: string;
	readonly blind: BlindDataset;
	readonly scoring: ResolvedScoringConfig;
}): Promise<{
	readonly auditSha256: string;
	readonly predictionsSha256: string;
	readonly goldSha256: string;
	readonly protocolHash: string;
	readonly sealSha256: string | null;
	readonly audit: Record<string, unknown>;
}> {
	const side = input.side;
	const auditPath = input.auditPath ?? deriveAuditPath(input.predictionsPath);
	let auditBytes: Buffer;
	try {
		auditBytes = await readFile(auditPath);
	} catch {
		throw new ComparisonError(`${side} ScoringAudit file is missing: ${auditPath}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(auditBytes.toString("utf8")) as unknown;
	} catch {
		throw new ComparisonError(`${side} ScoringAudit file is not valid JSON`);
	}
	if (!isPlainObject(parsed)) throw new ComparisonError(`${side} ScoringAudit must be a JSON object`);
	const audit = parsed;
	if (audit.audit_version !== "scoring-audit-v2") {
		throw new ComparisonError(`${side} ScoringAudit audit_version must be scoring-audit-v2`);
	}
	if (!("seal_sha256" in audit)) {
		throw new ComparisonError(`${side} ScoringAudit seal_sha256 is missing`);
	}
	const predictionsSha256 = sha256Hex(input.predictionsBytes);
	const auditPredictionsSha = requireAuditString(audit.predictions_sha256, `${side} audit predictions_sha256`);
	if (auditPredictionsSha !== predictionsSha256) {
		throw new ComparisonError(`${side} Predictions file hash does not match its ScoringAudit`);
	}
	const predictionsFile = requireAuditString(audit.predictions_file, `${side} audit predictions_file`);
	if (predictionsFile !== basename(input.predictionsPath)) {
		throw new ComparisonError(`${side} ScoringAudit predictions_file does not match the compared file`);
	}
	if (!isPlainObject(input.predictionsRaw)) {
		throw new ComparisonError(`${side} Predictions document must be an object`);
	}
	const doc = input.predictionsRaw;
	for (const key of ["model_id", "model_version", "run_id", "split"] as const) {
		if (audit[key] !== doc[key]) {
			throw new ComparisonError(`${side} ScoringAudit ${key} does not match Predictions document`);
		}
	}
	const datasetSha = requireAuditString(audit.dataset_sha256, `${side} audit dataset_sha256`);
	if (datasetSha !== input.blind.sha256) {
		throw new ComparisonError(`${side} ScoringAudit blind dataset fingerprint does not match blind manifest`);
	}
	const goldSha = requireAuditString(audit.gold_sha256, `${side} audit gold_sha256`);
	if (!/^[a-f0-9]{64}$/.test(goldSha)) throw new ComparisonError(`${side} ScoringAudit gold_sha256 is not sha256`);
	const auditScoringVersion = requireAuditString(audit.scoring_version, `${side} audit scoring_version`);
	if (auditScoringVersion !== input.scoring.config.version) {
		throw new ComparisonError(`${side} ScoringAudit scoring_version does not match scoring config`);
	}
	const auditScoringConfigSha = requireAuditString(audit.scoring_config_sha256, `${side} audit scoring_config_sha256`);
	if (auditScoringConfigSha !== input.scoring.configSha256) {
		throw new ComparisonError(`${side} ScoringAudit scoring config hash does not match scoring config`);
	}
	const docConfig = doc.config;
	if (!isPlainObject(docConfig) || docConfig.scoring_version !== auditScoringVersion) {
		throw new ComparisonError(`${side} ScoringAudit scoring_version does not match Predictions config`);
	}
	const auditProtocolVersion = requireAuditString(audit.protocol_version, `${side} audit protocol_version`);
	if (docConfig.protocol_version !== auditProtocolVersion) {
		throw new ComparisonError(`${side} ScoringAudit protocol_version does not match Predictions config`);
	}
	const auditProtocolHash = requireAuditString(audit.protocol_hash, `${side} audit protocol_hash`);
	if (!/^[a-f0-9]{64}$/.test(auditProtocolHash)) {
		throw new ComparisonError(`${side} ScoringAudit protocol_hash is not sha256`);
	}
	const configProtocolHash =
		typeof docConfig.protocol_hash === "string"
			? docConfig.protocol_hash
			: (() => {
					throw new ComparisonError(`${side} Predictions config protocol_hash is missing`);
				})();
	if (!/^[a-f0-9]{64}$/.test(configProtocolHash)) {
		throw new ComparisonError(`${side} Predictions config protocol_hash is not sha256`);
	}
	if (configProtocolHash !== auditProtocolHash) {
		throw new ComparisonError(`${side} ScoringAudit protocol_hash does not match Predictions config`);
	}
	if (typeof audit.prompt_version === "string" && docConfig.prompt_version !== audit.prompt_version) {
		throw new ComparisonError(`${side} ScoringAudit prompt_version does not match Predictions config`);
	}
	const auditSealSha = audit.seal_sha256;
	if (auditSealSha !== null && (typeof auditSealSha !== "string" || !/^[a-f0-9]{64}$/.test(auditSealSha))) {
		throw new ComparisonError(`${side} ScoringAudit seal_sha256 must be null or sha256`);
	}
	if (!("seal_sha256" in docConfig)) {
		throw new ComparisonError(`${side} Predictions config seal_sha256 is missing`);
	}
	const configSealSha = docConfig.seal_sha256;
	if (configSealSha !== null && (typeof configSealSha !== "string" || !/^[a-f0-9]{64}$/.test(configSealSha))) {
		throw new ComparisonError(`${side} Predictions config seal_sha256 must be null or sha256`);
	}
	if (configSealSha !== auditSealSha) {
		throw new ComparisonError(`${side} ScoringAudit seal_sha256 does not match Predictions config`);
	}
	if (doc.split === "test" && (auditSealSha === null || configSealSha === null)) {
		throw new ComparisonError(`${side} formal test ScoringAudit requires a verified seal_sha256`);
	}
	return {
		auditSha256: sha256Hex(auditBytes),
		predictionsSha256,
		goldSha256: goldSha,
		protocolHash: auditProtocolHash,
		sealSha256: typeof auditSealSha === "string" ? auditSealSha : null,
		audit,
	};
}

export async function comparePredictionFiles(input: {
	readonly basePath: string;
	readonly targetPath: string;
	readonly blindPath: string;
	readonly baseAuditPath?: string;
	readonly targetAuditPath?: string;
	readonly scoringConfig?: unknown;
	readonly experiment?: string;
}): Promise<PredictionComparison> {
	const scoring = resolveScoringConfig(input.scoringConfig ?? DEFAULT_SCORING_CONFIG);
	const baseBytes = await readFile(input.basePath);
	const targetBytes = await readFile(input.targetPath);
	let baseRaw: unknown;
	let targetRaw: unknown;
	try {
		baseRaw = JSON.parse(baseBytes.toString("utf8")) as unknown;
		targetRaw = JSON.parse(targetBytes.toString("utf8")) as unknown;
	} catch {
		throw new ComparisonError("Predictions file is not valid JSON");
	}
	const baseSplit = isPlainObject(baseRaw) ? baseRaw.split : undefined;
	const targetSplit = isPlainObject(targetRaw) ? targetRaw.split : undefined;
	if (baseSplit !== targetSplit) throw new ComparisonError("Cannot compare predictions from different splits");
	if (baseSplit !== "train" && baseSplit !== "dev" && baseSplit !== "test") {
		throw new ComparisonError("Predictions have invalid split");
	}
	const blind = await loadBlindDataset(input.blindPath, { split: baseSplit });
	const baseAudit = await verifyAuditBinding({
		side: "base",
		predictionsPath: input.basePath,
		predictionsBytes: baseBytes,
		predictionsRaw: baseRaw,
		auditPath: input.baseAuditPath,
		blind,
		scoring,
	});
	const targetAudit = await verifyAuditBinding({
		side: "target",
		predictionsPath: input.targetPath,
		predictionsBytes: targetBytes,
		predictionsRaw: targetRaw,
		auditPath: input.targetAuditPath,
		blind,
		scoring,
	});
	if (baseAudit.goldSha256 !== targetAudit.goldSha256) {
		throw new ComparisonError("Cannot compare Predictions from runs scored against different gold fingerprints");
	}
	if (baseAudit.audit.scoring_version !== targetAudit.audit.scoring_version) {
		throw new ComparisonError("Cannot compare Predictions with different audit scoring versions");
	}
	if (baseAudit.audit.scoring_config_sha256 !== targetAudit.audit.scoring_config_sha256) {
		throw new ComparisonError("Cannot compare Predictions with different audit scoring config hashes");
	}
	if (baseAudit.audit.protocol_version !== targetAudit.audit.protocol_version && input.experiment !== "E2") {
		throw new ComparisonError("Cannot compare Predictions with different audit protocol versions");
	}
	if (input.experiment !== undefined && input.experiment !== "E2") {
		throw new ComparisonError("Unsupported --experiment; only E2 cross-protocol comparison is defined");
	}
	const allowCrossProtocol = input.experiment === "E2";
	const comparison = comparePredictionDocuments(baseRaw, targetRaw, blind, scoring, { allowCrossProtocol });
	return {
		...comparison,
		...(input.experiment === undefined ? {} : { experiment: input.experiment }),
		audit_binding: {
			base_audit_sha256: baseAudit.auditSha256,
			target_audit_sha256: targetAudit.auditSha256,
			base_predictions_sha256: baseAudit.predictionsSha256,
			target_predictions_sha256: targetAudit.predictionsSha256,
			base_protocol_hash: baseAudit.protocolHash,
			target_protocol_hash: targetAudit.protocolHash,
			base_seal_sha256: baseAudit.sealSha256,
			target_seal_sha256: targetAudit.sealSha256,
			gold_sha256: baseAudit.goldSha256,
			dataset_sha256: blind.sha256,
			scoring_version: scoring.config.version,
			scoring_config_sha256: scoring.configSha256,
		},
	};
}

function formatRate(value: number | null): string {
	return value === null ? "null" : value.toFixed(6);
}

function formatPp(value: number | null): string {
	return value === null ? "null" : `${value >= 0 ? "+" : ""}${value.toFixed(2)} pp`;
}

export function formatComparisonMarkdown(result: PredictionComparison): string {
	const lines = [
		"# Prediction comparison (common valid sample)",
		"",
		`Dataset: ${result.dataset_version} (${result.dataset_sha256.slice(0, 12)}...), split=${result.split}`,
		`Scoring: ${result.scoring_version} (${result.scoring_config_sha256.slice(0, 12)}...)`,
		`Expected: ${result.expected}, common valid sample: ${result.common_size}`,
		"",
		"| Run | Role | Model | Thinking | Valid | Missing | Valid not in common | Common correct | Common accuracy | Common macro |",
		"| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
		`| ${result.base.run_id} | base | ${result.base.model_id} | ${result.base.thinking} | ${result.base.valid} | ${result.base.missing} | ${result.base.valid_not_in_common} | ${result.base.common.correct} | ${formatRate(result.base.common.accuracy)} | ${formatRate(result.base.common.macro_by_type)} |`,
		`| ${result.target.run_id} | target | ${result.target.model_id} | ${result.target.thinking} | ${result.target.valid} | ${result.target.missing} | ${result.target.valid_not_in_common} | ${result.target.common.correct} | ${formatRate(result.target.common.accuracy)} | ${formatRate(result.target.common.macro_by_type)} |`,
		"",
		"## Full-run summary (as reported)",
		"",
		"| Run | Accuracy | Coverage | Anomaly rate | Macro by type |",
		"| --- | ---: | ---: | ---: | ---: |",
		`| base | ${formatRate(result.base.full.accuracy)} | ${formatRate(result.base.full.coverage)} | ${formatRate(result.base.full.anomaly_rate)} | ${formatRate(result.base.full.macro_by_type)} |`,
		`| target | ${formatRate(result.target.full.accuracy)} | ${formatRate(result.target.full.coverage)} | ${formatRate(result.target.full.anomaly_rate)} | ${formatRate(result.target.full.macro_by_type)} |`,
		"",
		"## Common valid sample by question type",
		"",
		"| Type | Common | Base correct/valid | Base accuracy | Target correct/valid | Target accuracy | Delta |",
		"| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
	];
	for (const type of TEXT_QUESTION_TYPES) {
		const b = result.base.common.by_type[type];
		const t = result.target.common.by_type[type];
		lines.push(
			`| ${type} | ${b.common} | ${b.correct}/${b.valid} | ${formatRate(b.accuracy)} | ${t.correct}/${t.valid} | ${formatRate(t.accuracy)} | ${formatPp(result.delta.by_type_pp[type])} |`,
		);
	}
	lines.push(
		"",
		`Delta (${result.delta.label}, target minus base): overall ${formatPp(result.delta.accuracy_pp)}, macro ${formatPp(result.delta.macro_by_type_pp)}.`,
	);
	if (result.experiment) {
		const diff = result.config_diff;
		lines.push(
			"",
			`Experiment: ${result.experiment ?? "(unspecified)"} cross-protocol comparison (same blind/order/split/scoring/gold only; runs not mixed).`,
		);
		if (diff) {
			lines.push(
				`Config diff: protocol_version=${diff.base_protocol_version} -> ${diff.target_protocol_version} (${diff.different_protocol_version ? "changed" : "same"}), collection_protocol=${diff.base_collection_protocol} -> ${diff.target_collection_protocol} (${diff.different_collection_protocol ? "changed" : "same"}), protocol_hash=${diff.base_protocol_hash.slice(0, 12)}... -> ${diff.target_protocol_hash.slice(0, 12)}... (${diff.different_protocol_hash ? "changed" : "same"}), prompt=${diff.base_prompt_version} -> ${diff.target_prompt_version}, recovery=${diff.base_recovery_version ?? "null"} -> ${diff.target_recovery_version ?? "null"}, cross_protocol_identity=${diff.cross_protocol_identity}.`,
			);
		}
	}
	if (result.audit_binding) {
		lines.push(
			`Audit binding: gold=${result.audit_binding.gold_sha256.slice(0, 12)}..., base_audit=${result.audit_binding.base_audit_sha256.slice(0, 12)}..., target_audit=${result.audit_binding.target_audit_sha256.slice(0, 12)}..., base_predictions=${result.audit_binding.base_predictions_sha256.slice(0, 12)}..., target_predictions=${result.audit_binding.target_predictions_sha256.slice(0, 12)}..., base_protocol=${result.audit_binding.base_protocol_hash.slice(0, 12)}..., target_protocol=${result.audit_binding.target_protocol_hash.slice(0, 12)}..., base_seal=${result.audit_binding.base_seal_sha256?.slice(0, 12) ?? "null"}, target_seal=${result.audit_binding.target_seal_sha256?.slice(0, 12) ?? "null"}`,
		);
	}
	lines.push("");
	return lines.join("\n");
}
