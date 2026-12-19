/** Shared types for the text-only blind evaluation path (contract text-v1). */

export type TextQuestionType = "single_choice" | "multiple_choice" | "fill_blank";

export const TEXT_QUESTION_TYPES: readonly TextQuestionType[] = ["single_choice", "multiple_choice", "fill_blank"];

export type AnomalyReason =
	| "missing_prediction"
	| "not_attempted"
	| "request_failed"
	| "parse_error"
	| "invalid_format";

export const ANOMALY_REASONS: readonly AnomalyReason[] = [
	"missing_prediction",
	"not_attempted",
	"request_failed",
	"parse_error",
	"invalid_format",
];

export type ThinkingMode = "off" | "high";

export type ThinkingControl = "enable_thinking" | "thinking" | "reasoning_effort" | "none";
export type Backend = "llama.cpp" | "vllm" | "sglang" | "openai-compatible";

export type InferenceRuntime = {
	readonly backend: Backend;
	readonly quantization: string | null;
	readonly thinking_control: ThinkingControl;
	readonly queue_timeout_ms: number;
	readonly first_token_timeout_ms: number;
	readonly context_window: number | null;
	readonly server_slots: number | null;
	readonly server_args_sha256: string | null;
};
export type ContextBudget = {
	readonly source: "tokenizer" | "rejection";
	readonly context_window: number;
	readonly prompt_tokens: number;
};

export type PredictionSplit = "train" | "dev" | "test";

export type BlindQuestion = {
	readonly id: string;
	readonly school_stage: string;
	readonly grade: number | string | null;
	readonly subject: string;
	readonly question_type: TextQuestionType;
	readonly question: string;
	readonly choices: Readonly<Record<string, string>>;
};

export const BLIND_FIELDS = ["id", "school_stage", "grade", "subject", "question_type", "question", "choices"] as const;

export type BlindDataset = {
	readonly split: PredictionSplit;
	readonly questions: readonly BlindQuestion[];
	readonly sha256: string;
	/** Exact decoded input bytes, kept so the run snapshot reproduces the fingerprint. */
	readonly text: string;
};

export type GoldRecord = {
	readonly id: string;
	readonly question_type: TextQuestionType;
	readonly answers: readonly string[];
};

export type GoldDataset = {
	readonly records: ReadonlyMap<string, GoldRecord>;
	readonly sha256: string;
	readonly text: string;
};

export type DecodingConfig = {
	readonly temperature: number;
	readonly top_p: number;
	readonly top_k: number;
	readonly min_p: number;
	readonly max_tokens: number;
	readonly presence_penalty: number;
	readonly seed_mode: "sha256-id-v1";
};

export type TextProtocol = {
	readonly protocol_version: "text-predictions-v1";
	readonly run_protocol_version: "text-run-v2" | "text-run-v3";
	readonly run_id: string;
	readonly split: PredictionSplit;
	readonly model_id: string;
	readonly model_version: string;
	readonly dataset_version: string;
	readonly dataset_sha256: string;
	readonly dataset_count: number;
	readonly thinking: ThinkingMode;
	readonly prompt_version: string;
	readonly prompt_sha256: string;
	readonly tool_schema_sha256: string;
	readonly recovery_version:
		| "text-recover-v7"
		| "text-recover-v8"
		| "text-recover-v9"
		| "text-recover-v10"
		| "text-recover-v11"
		| "text-recover-v12"
		| "text-recover-v13"
		| "text-recover-v14"
		| "text-recover-v15";
	readonly inference?: InferenceRuntime;
	readonly collection_protocol?: "text-collect-v2";
	readonly event_version?: "text-stream-v1";
	readonly phase_b_enabled?: boolean;
	readonly phase_b_mode?: PhaseBMode;
	readonly phase_b_max_tokens?: number;
	readonly idle_timeout_ms?: number;
	readonly no_reinference?: boolean;
	readonly max_requests_per_question: 3;
	readonly retry_backoff_ms: number;
	readonly timeout_ms: number;
	readonly decoding: DecodingConfig;
	readonly concurrency: number;
	readonly backend_build: string | null;
	readonly base_url: string;
	readonly code_commit: string | null;
	readonly model_sha256: string | null;
	readonly chat_template_sha256: string | null;
	readonly server_props_sha256: string | null;
	readonly protocol_hash: string;
};

export type ImmutableProtocolFields = Omit<TextProtocol, "protocol_hash">;

export type BasePhase = "r0" | "r2_repair" | "r3_reinference" | "a_solve" | "b_submit" | "c_continue";
export type PhaseBMode = "off" | "shadow" | "active";
export type AttemptPhase = BasePhase | "t_retry";
export type CollectionStage = "A" | "D" | "B" | "V" | "C" | "FINAL";
export type RecoveryKind =
	| "none"
	| "deterministic"
	| "format_only"
	| "constrained_submit"
	| "continuation"
	| "transport_retry";

export type ChatMessage = {
	readonly role: "system" | "user" | "assistant";
	readonly content: string;
};

export type RequestToolSchema = {
	readonly type: "function";
	readonly function: {
		readonly name: string;
		readonly description: string;
		readonly parameters: Record<string, unknown>;
	};
};

export type CompletionRequestBody = {
	readonly model: string;
	readonly messages: readonly ChatMessage[];
	readonly temperature: number;
	readonly top_p: number;
	readonly top_k?: number;
	readonly min_p?: number;
	readonly presence_penalty: number;
	readonly max_tokens: number;
	readonly stream: boolean;
	readonly seed: number;
	readonly chat_template_kwargs?: { readonly enable_thinking?: boolean; readonly thinking?: boolean };
	readonly reasoning_effort?: "none" | "high";
	readonly tools?: readonly RequestToolSchema[];
	readonly tool_choice?: "auto";
	readonly response_format?: {
		readonly type: "json_schema";
		readonly json_schema: Record<string, unknown>;
	};
};

export type ParsedCompletion = {
	readonly finishReason: string;
	readonly content: string;
	readonly reasoningContent: string | null;
	readonly toolCalls: readonly unknown[];
	readonly usage: unknown;
	readonly systemFingerprint: string | null;
	readonly raw: unknown;
};

export type TerminalOutcome = "valid" | "anomaly";

export type TerminalState = {
	readonly question_id: string;
	readonly outcome: TerminalOutcome;
	readonly prediction: readonly string[] | null;
	readonly anomaly_reason: AnomalyReason | null;
	readonly attempted: boolean;
	readonly source: string;
	readonly stage: "R0" | "R1" | "R2" | "R3" | "A" | "D" | "B" | "V" | "C" | "FINAL" | "none";
	readonly attempts_used: number;
	readonly collection_stage?: CollectionStage;
	readonly recovery_kind?: RecoveryKind;
};

export type EventBase = {
	readonly seq: number;
	readonly run_id: string;
	readonly ts: string;
	readonly question_id: string;
	readonly collection_stage?: CollectionStage;
	readonly recovery_kind?: RecoveryKind;
};

export type RequestIntentEvent = EventBase & {
	readonly type: "request_intent";
	readonly attempt_id: string;
	readonly attempt_no: number;
	readonly phase: AttemptPhase;
	readonly base_phase: BasePhase;
	readonly retry_of: string | null;
	readonly seed: number;
	readonly enable_thinking: boolean;
	readonly request_sha256: string;
	readonly context_budget?: ContextBudget;
	readonly request: CompletionRequestBody;
};

export type RequestResultStatus =
	| "response"
	| "transport_error"
	| "http_error"
	| "bad_response"
	| "interrupted"
	| "fatal_error";

export type RequestResultEvent = EventBase & {
	readonly type: "request_result";
	readonly attempt_id: string;
	readonly phase: AttemptPhase;
	readonly base_phase: BasePhase;
	readonly status: RequestResultStatus;
	readonly http_status: number | null;
	readonly duration_ms: number;
	readonly response?: ParsedCompletion;
	readonly raw_text?: string;
	readonly error?: string;
	readonly partial?: boolean;
	readonly stream_meta?: unknown;
	readonly retry_after_ms?: number;
	readonly thinking_observation?: "reasoning" | "no_visible_reasoning";
};

export type RecoveryDecisionEvent = EventBase & {
	readonly type: "recovery_decision";
	readonly attempt_id: string | null;
	readonly stage: "R0" | "R1" | "R2" | "R3" | "A" | "D" | "B" | "V" | "C" | "FINAL";
	readonly action: string;
	readonly outcome: string | null;
	readonly source: string | null;
	readonly detail?: unknown;
};

export type TerminalEvent = EventBase & {
	readonly type: "terminal";
	readonly terminal: TerminalState;
};

export type RunEvent = RequestIntentEvent | RequestResultEvent | RecoveryDecisionEvent | TerminalEvent;

export type ScorablePredictionRow = {
	readonly id: string;
	readonly prediction: readonly string[] | null;
	readonly score: 0 | 1 | null;
	readonly loss_reason: string | null;
};

export type CountSummary = {
	readonly expected: number;
	readonly attempted: number;
	readonly valid: number;
	readonly correct: number;
	readonly incorrect: number;
	readonly anomalies: number;
	readonly accuracy: number | null;
};

export type AnomalyBreakdown = Readonly<Record<AnomalyReason, number>>;

export type TypeCountSummary = CountSummary & {
	readonly coverage: number | null;
	readonly anomaly_rate: number | null;
	readonly anomaly_by_reason: AnomalyBreakdown;
};

export type GroupSummary = {
	readonly expected: number;
	readonly correct: number;
	readonly valid: number;
	readonly accuracy: number | null;
};

export type PredictionSummary = CountSummary & {
	readonly coverage: number | null;
	readonly anomaly_rate: number | null;
	readonly anomaly_by_reason: AnomalyBreakdown;
	readonly macro_by_type: number | null;
	readonly by_type: Readonly<Record<TextQuestionType, TypeCountSummary>>;
	readonly by_school_stage: Readonly<Record<string, GroupSummary>>;
	readonly by_subject: Readonly<Record<string, GroupSummary>>;
};

export type PredictionsConfig = {
	readonly dataset_version: string;
	readonly dataset_sha256: string;
	readonly prompt_version: string;
	readonly collection_protocol?: string | null;
	readonly inference?: InferenceRuntime;
	readonly concurrency?: number;
	readonly backend_build?: string | null;
	readonly model_sha256?: string | null;
	readonly phase_b_mode?: PhaseBMode;
	readonly timeout_ms?: number;
	readonly idle_timeout_ms?: number;
	readonly max_requests_per_question?: number;
	readonly retry_backoff_ms?: number;
	readonly decoding: Readonly<Record<string, unknown>>;
	readonly thinking: string;
	readonly scoring_version: string;
	readonly protocol_version: string;
	readonly protocol_hash: string;
	readonly seal_sha256: string | null;
	readonly scoring_config_sha256: string;
	readonly recovery_version: string;
};

export type PredictionsDocument = {
	readonly model_id: string;
	readonly model_version: string;
	readonly run_id: string;
	readonly split: PredictionSplit;
	readonly config: PredictionsConfig;
	readonly summary: PredictionSummary;
	readonly predictions: readonly ScorablePredictionRow[];
};

export type ScoringMathConfig = {
	readonly mode: string;
	readonly abs_tol: string;
	readonly rel_tol: string;
	readonly units: string;
	readonly policy_id: string | null;
};

export type FillBlankScoringConfig = {
	readonly version: string;
	readonly trim: string;
	readonly width: string;
	readonly internal_whitespace: string;
	readonly case: string;
	readonly ordered: boolean;
	readonly math: ScoringMathConfig;
};

export type ResolvedScoringConfig = {
	readonly config: FillBlankScoringConfig;
	readonly configSha256: string;
};
