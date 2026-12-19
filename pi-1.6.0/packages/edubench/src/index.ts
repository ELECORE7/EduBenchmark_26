export { gradeChoiceSubmission } from "./domain/grader.ts";
export { parseDatasetJson, parseDatasetJsonl } from "./domain/schema.ts";
export { shuffleChoices, unmapSubmittedKeys } from "./domain/shuffle.ts";
export type {
	BenchmarkQuestion,
	ChoiceQuestionType,
	DatasetAsset,
	GradeResult,
	ParsedDataset,
	QuarantinedRecord,
	QuarantineReason,
	RunProtocol,
	ShuffledTrialQuestion,
	SubmissionPayload,
	TrialIdentity,
	TrialObservation,
	TrialUsage,
} from "./domain/types.ts";
export {
	BlindDatasetError,
	GoldDatasetError,
	loadBlindDataset,
	loadGoldDataset,
	parseBlindDataset,
	parseGoldDataset,
} from "./text-eval/blind.ts";
export type {
	CommonMetrics,
	PredictionComparison,
	RunComparisonSide,
	ScoringAuditBinding,
} from "./text-eval/compare.ts";
export {
	ComparisonError,
	comparePredictionDocuments,
	comparePredictionFiles,
	formatComparisonMarkdown,
} from "./text-eval/compare.ts";
export {
	ConfigError,
	sanitizeServerProps,
	serverPropsIdentitySha256,
	stableServerPropsSummary,
	validateSanitizedServerPropsSummary,
} from "./text-eval/config.ts";
export {
	DEFAULT_SCORING_CONFIG,
	fillAnswersMatch,
	normalizeFillAnswer,
	resolveScoringConfig,
	ScoringConfigError,
} from "./text-eval/fill-blank.ts";
export {
	MAX_REQUESTS_PER_QUESTION,
	PREDICTIONS_PROTOCOL_VERSION,
	PROMPT_VERSION,
	RECOVERY_VERSION,
	RUN_PROTOCOL_VERSION,
} from "./text-eval/prompts.ts";
export {
	analyzeCompletion,
	classifyChoicePrediction,
	classifyFillPrediction,
	resolveFailureReason,
	verifyRepairResponse,
} from "./text-eval/recovery.ts";
export { runQuestion, runTextBatch, TextRunFatalError } from "./text-eval/run.ts";
export {
	buildPredictionsDocument,
	computeSummary,
	ScoringError,
	scoreTextRun,
	validatePredictionsSemantics,
	validatePredictionsStructure,
} from "./text-eval/score.ts";
export type {
	BuildProtocolInput,
	QuestionAttemptMeta,
	RunTimingRecord,
	SealReceiptRecord,
	SealRecord,
	SealVerification,
} from "./text-eval/storage.ts";
export {
	buildProtocol,
	codeCommit,
	createTextRun,
	generateRunId,
	isGitWorktreeClean,
	loadRunFiles,
	RunStore,
	StorageError,
	sealTextRun,
	sha256File,
	verifySealReceipt,
	verifySealWithStore,
	verifyTextRunSeal,
	withTextRunLock,
	writeRunTiming,
} from "./text-eval/storage.ts";
export type {
	AnomalyReason,
	BlindDataset,
	BlindQuestion,
	DecodingConfig,
	GoldDataset,
	GoldRecord,
	PredictionSplit,
	PredictionSummary,
	PredictionsDocument,
	ScorablePredictionRow,
	TerminalState,
	TextProtocol,
	TextQuestionType,
	ThinkingMode,
} from "./text-eval/types.ts";
