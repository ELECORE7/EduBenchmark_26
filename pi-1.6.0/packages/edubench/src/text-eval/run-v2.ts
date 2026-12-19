/**
 * text-run-v3 runner: streaming Phase A, deterministic D, optional shadow/active Phase B and V gate.
 * Only failed transports and explicit server rejections with no response may retry.
 * Every physical attempt is event-sourced before the call; persisted stream fragments are rebuilt on resume.
 */

import { setTimeout as delay } from "node:timers/promises";
import { callCompletionStream, replayStream, type StreamingCallResult } from "./client.ts";
import { TextRunFatalError } from "./errors.ts";
import { thinkingObservation } from "./inference.ts";
import { isPlainObject, sha256Hex } from "./normalization.ts";
import { deriveSeed, requestSha256 } from "./prompts.ts";
import {
	buildAPromptMessages,
	buildPhaseBMessages,
	buildV2ARequestBody,
	buildV2BRequestBody,
	phaseBBudget,
	phaseBModeOf,
} from "./prompts-v2.ts";
import {
	parsePhaseBSubmission,
	phaseBCandidateOf,
	type RecoveryOutcomeV8,
	verifyPhaseBSubmission,
} from "./recovery-v8.ts";
import { collectorFor, verifyTranscription } from "./recovery-v12.ts";
import { contextRefusal, measurePrompt, outputBudget, type RetryPlan, retryPlan } from "./request-policy.ts";
import { type RunStore, readStreamRecords, StorageError } from "./storage.ts";
import type {
	AnomalyReason,
	BlindQuestion,
	CollectionStage,
	CompletionRequestBody,
	ParsedCompletion,
	RecoveryKind,
	RequestIntentEvent,
	RequestResultEvent,
	TerminalState,
} from "./types.ts";

export type RunV2Options = {
	readonly baseUrl: string;
	readonly apiKey: string | null;
	readonly concurrency: number;
	readonly onProgress?: (update: {
		readonly completed: number;
		readonly pending: number;
		readonly questionId: string;
	}) => void;
	readonly onRequestStart?: (info: {
		readonly questionId: string;
		readonly attemptId: string;
		readonly monoMs: number;
	}) => void;
	readonly onRequestFinished?: (info: {
		readonly questionId: string;
		readonly attemptId: string;
		readonly monoMs: number;
	}) => void;
};

type AttemptViewV2 = {
	readonly intent: RequestIntentEvent;
	readonly result: RequestResultEvent;
};

function anomalyTerminalV2(input: {
	readonly questionId: string;
	readonly reason: AnomalyReason;
	readonly attempted: boolean;
	readonly source: string;
	readonly stage: TerminalState["stage"];
	readonly attemptsUsed: number;
	readonly recoveryKind: RecoveryKind;
}): TerminalState {
	return {
		question_id: input.questionId,
		outcome: "anomaly",
		prediction: null,
		anomaly_reason: input.reason,
		attempted: input.attempted,
		source: input.source,
		stage: input.stage,
		attempts_used: input.attemptsUsed,
		collection_stage: "FINAL",
		recovery_kind: input.recoveryKind,
	};
}

function validTerminalV2(input: {
	readonly questionId: string;
	readonly prediction: readonly string[];
	readonly source: string;
	readonly stage: TerminalState["stage"];
	readonly attemptsUsed: number;
	readonly recoveryKind: RecoveryKind;
}): TerminalState {
	return {
		question_id: input.questionId,
		outcome: "valid",
		prediction: [...input.prediction],
		anomaly_reason: null,
		attempted: true,
		source: input.source,
		stage: input.stage,
		attempts_used: input.attemptsUsed,
		collection_stage: "FINAL",
		recovery_kind: input.recoveryKind,
	};
}

function outcomeDetail(outcome: RecoveryOutcomeV8): Record<string, unknown> {
	if (outcome.status === "valid") {
		return {
			status: outcome.status,
			source: outcome.source,
			channel: outcome.channel,
			rules: outcome.rules,
			legacy_preserved: outcome.legacyPreserved,
			evidence: outcome.evidence.slice(0, 6).map((e) => ({
				channel: e.channel,
				source: e.source,
				span: e.span,
				line: e.line,
				rules: e.rules,
				excerpt: e.excerpt,
			})),
		};
	}
	if (outcome.status === "needs_reformat") {
		return {
			status: outcome.status,
			detail: outcome.detail,
			candidate: {
				kind: outcome.candidate.kind,
				channel: outcome.candidate.channel,
				span: outcome.candidate.span,
				line: outcome.candidate.line,
				candidate_keys: outcome.candidate.candidateKeys,
				candidate_values: outcome.candidate.candidateValues,
				fragment_excerpt: outcome.candidate.fragment.slice(0, 240),
			},
			evidence: outcome.evidence.slice(0, 4).map((e) => ({
				channel: e.channel,
				source: e.source,
				span: e.span,
				line: e.line,
				rules: e.rules,
				excerpt: e.excerpt,
			})),
		};
	}
	return {
		status: outcome.status,
		detail: outcome.detail,
		evidence: outcome.evidence.slice(0, 6).map((e) => ({
			channel: e.channel,
			source: e.source,
			span: e.span,
			line: e.line,
			rules: e.rules,
			excerpt: e.excerpt,
		})),
		...(outcome.status === "parse_error" && outcome.candidate
			? {
					phase_b_candidate: {
						kind: outcome.candidate.kind,
						channel: outcome.candidate.channel,
						rule: outcome.candidate.rule ?? null,
						candidate_keys: outcome.candidate.candidateKeys,
						candidate_values: outcome.candidate.candidateValues,
						fragment_excerpt: outcome.candidate.fragment.slice(0, 240),
					},
				}
			: {}),
	};
}

function anomalyFromOutcomeV2(
	outcome: Exclude<RecoveryOutcomeV8, { readonly status: "valid" } | { readonly status: "needs_reformat" }>,
	extra: {
		readonly recoveryKind: RecoveryKind;
		readonly stage: TerminalState["stage"];
		readonly attemptsUsed: number;
		readonly preferRequestFailed?: boolean;
	},
): { readonly reason: AnomalyReason; readonly source: string } {
	if (extra.preferRequestFailed) {
		return { reason: "request_failed", source: "v2_stream_partial_interrupted" };
	}
	switch (outcome.status) {
		case "invalid_format":
			return { reason: "invalid_format", source: "v2_d_invalid_format" };
		case "missing_prediction":
			return { reason: "missing_prediction", source: "v2_d_missing_prediction" };
		case "conflict":
			return { reason: "parse_error", source: "v2_d_conflict" };
		case "truncated":
			return { reason: "parse_error", source: "v2_d_truncated" };
		case "protocol_loss":
			return { reason: "parse_error", source: "v2_d_protocol_loss" };
		case "parse_error":
			return { reason: "parse_error", source: "v2_d_parse_error" };
	}
}

async function loadAttemptsV2(questionId: string, store: RunStore): Promise<AttemptViewV2[]> {
	const events = store.eventsFor(questionId);
	const intents = new Map<string, RequestIntentEvent>();
	const results = new Map<string, RequestResultEvent>();
	const ordered: RequestIntentEvent[] = [];
	for (const event of events) {
		if (event.type === "request_intent") {
			intents.set(event.attempt_id, event);
			ordered.push(event);
		} else if (event.type === "request_result") {
			results.set(event.attempt_id, event);
		}
	}
	for (const intent of ordered) {
		if (results.has(intent.attempt_id)) continue;
		const stage: CollectionStage = intent.base_phase === "b_submit" ? "B" : "A";
		const records = await readStreamRecords(store.runDir, intent.attempt_id);
		const restored = replayStream(
			{
				model: intent.request.model,
				idleTimeoutMs: store.protocol.idle_timeout_ms ?? 15000,
				queueTimeoutMs: store.protocol.inference?.queue_timeout_ms,
				firstTokenTimeoutMs: store.protocol.inference?.first_token_timeout_ms,
				totalTimeoutMs: store.protocol.timeout_ms,
			},
			records,
		);
		const reconstructed = restored?.completion;
		let result: RequestResultEvent;
		if (restored && reconstructed) {
			result = store.appendResult({
				question_id: questionId,
				attempt_id: intent.attempt_id,
				phase: intent.phase,
				base_phase: intent.base_phase,
				status: "response",
				http_status: 200,
				duration_ms: restored.meta.duration_ms,
				response: reconstructed,
				partial: restored.partial,
				stream_meta: restored.meta,
				thinking_observation: thinkingObservation(reconstructed),
				...(restored.partial ? { error: "partial SSE response recovered after resume" } : {}),
				collection_stage: stage,
				recovery_kind: "none",
			});
			store.appendDecision({
				question_id: questionId,
				attempt_id: intent.attempt_id,
				stage,
				action: "recover_unresolved_intent",
				outcome: restored.partial ? "recovered_partial" : "recovered_complete",
				source: null,
				detail: {
					phase: intent.phase,
					base_phase: intent.base_phase,
					stream_records: records.length,
					content_chars: reconstructed.content.length,
					reasoning_chars: reconstructed.reasoningContent?.length ?? 0,
				},
				collection_stage: stage,
				recovery_kind: "none",
			});
		} else {
			result = store.appendResult({
				question_id: questionId,
				attempt_id: intent.attempt_id,
				phase: intent.phase,
				base_phase: intent.base_phase,
				status: "interrupted",
				http_status: null,
				duration_ms: 0,
				error: "unresolved v2 request intent recovered on resume with no persisted stream fragments",
				collection_stage: stage,
				recovery_kind: "none",
			});
			store.appendDecision({
				question_id: questionId,
				attempt_id: intent.attempt_id,
				stage,
				action: "recover_unresolved_intent",
				outcome: "interrupted_no_stream_fragments",
				source: null,
				detail: { phase: intent.phase, base_phase: intent.base_phase, stream_records: records.length },
				collection_stage: stage,
				recovery_kind: "none",
			});
		}
		results.set(intent.attempt_id, result);
	}
	return ordered.map((intent) => {
		const result = results.get(intent.attempt_id);
		if (!result) throw new StorageError(`Missing v2 result for attempt ${intent.attempt_id}`);
		return { intent, result };
	});
}

function buildV2RequestBodyForAttempt(input: {
	readonly question: BlindQuestion;
	readonly store: RunStore;
	readonly pendingAction: "a_solve" | "b_submit";
	readonly aCompletion: ParsedCompletion | null;
	readonly aOutcome: RecoveryOutcomeV8 | null;
}): { readonly body: CompletionRequestBody; readonly seed: number } {
	const seed = deriveSeed(input.question.id);
	if (input.pendingAction === "a_solve") {
		return {
			seed,
			body: buildV2ARequestBody({
				model_id: input.store.protocol.model_id,
				control: input.store.protocol.inference?.thinking_control,
				backend: input.store.protocol.inference?.backend,
				thinking: input.store.protocol.thinking,
				decoding: input.store.protocol.decoding,
				messages: buildAPromptMessages(input.question),
				seed,
			}),
		};
	}
	const candidate = input.aOutcome ? phaseBCandidateOf(input.aOutcome) : null;
	if (!input.aCompletion || !candidate) {
		throw new StorageError("v2 B request requires a stored Phase A completion and D candidate");
	}
	const messages = buildPhaseBMessages({
		question: input.question,
		phaseA: input.aCompletion,
		candidate,
	});
	return {
		seed,
		body: buildV2BRequestBody({
			model_id: input.store.protocol.model_id,
			control: input.store.protocol.inference?.thinking_control,
			backend: input.store.protocol.inference?.backend,
			question: input.question,
			messages,
			seed,
			maxTokens: phaseBBudget(input.question, input.store.protocol.phase_b_max_tokens ?? 64),
		}),
	};
}

async function sendAttemptV2(input: {
	readonly question: BlindQuestion;
	readonly store: RunStore;
	readonly options: RunV2Options;
	readonly pendingAction: "a_solve" | "b_submit";
	readonly attemptNo: number;
	readonly retry: RetryPlan | null;
	readonly aCompletion: ParsedCompletion | null;
	readonly aOutcome: RecoveryOutcomeV8 | null;
}): Promise<AttemptViewV2> {
	const { question, store, options, pendingAction, attemptNo } = input;
	const built = buildV2RequestBodyForAttempt({
		question,
		store,
		pendingAction,
		aCompletion: input.aCompletion,
		aOutcome: input.aOutcome,
	});
	const budget = input.retry ? input.retry.budget : await measurePrompt(built.body, store.protocol, options.apiKey);
	const request = {
		seed: built.seed,
		body: { ...built.body, max_tokens: outputBudget(built.body.max_tokens, budget) },
	};
	const attemptId = `${sha256Hex(question.id).slice(0, 12)}-a${attemptNo}`;
	const stage: CollectionStage = pendingAction === "b_submit" ? "B" : "A";
	const baseRecoveryKind: RecoveryKind = input.retry
		? "transport_retry"
		: pendingAction === "b_submit"
			? "constrained_submit"
			: "none";
	const intent = store.appendIntent({
		question_id: question.id,
		attempt_id: attemptId,
		attempt_no: attemptNo,
		phase: input.retry ? "t_retry" : pendingAction,
		base_phase: pendingAction,
		retry_of: input.retry?.previous.attempt_id ?? null,
		...(budget ? { context_budget: budget } : {}),
		seed: request.seed,
		enable_thinking: pendingAction === "a_solve" && store.protocol.thinking === "high",
		request_sha256: requestSha256(request.body),
		request: request.body,
		collection_stage: stage,
		recovery_kind: baseRecoveryKind,
	});
	const idleTimeoutMs = store.protocol.idle_timeout_ms ?? 15_000;
	const totalTimeoutMs = store.protocol.timeout_ms;
	options.onRequestStart?.({ questionId: question.id, attemptId, monoMs: performance.now() });
	let streamResult: StreamingCallResult;
	try {
		streamResult = await callCompletionStream({
			baseUrl: options.baseUrl,
			apiKey: options.apiKey,
			body: request.body,
			idleTimeoutMs,
			queueTimeoutMs: store.protocol.inference?.queue_timeout_ms,
			firstTokenTimeoutMs: store.protocol.inference?.first_token_timeout_ms,
			totalTimeoutMs,
			onChunk: (event) => {
				store.appendStreamRecord(attemptId, event);
			},
		});
	} finally {
		store.finishStream(attemptId);
		options.onRequestFinished?.({ questionId: question.id, attemptId, monoMs: performance.now() });
	}
	let result: RequestResultEvent;
	if (streamResult.status === "response") {
		result = store.appendResult({
			question_id: question.id,
			attempt_id: attemptId,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: "response",
			http_status: streamResult.http_status,
			duration_ms: streamResult.duration_ms,
			response: streamResult.completion,
			thinking_observation: thinkingObservation(streamResult.completion),
			partial: streamResult.partial,
			stream_meta: streamResult.meta,
			...(streamResult.error === undefined ? {} : { error: streamResult.error }),
			collection_stage: stage,
			recovery_kind: baseRecoveryKind,
		});
	} else if (streamResult.status === "fatal_error") {
		result = store.appendResult({
			question_id: question.id,
			attempt_id: attemptId,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: contextRefusal(streamResult.http_status, streamResult.raw_text) ? "http_error" : "fatal_error",
			stream_meta: streamResult.meta,
			http_status: streamResult.http_status,
			duration_ms: streamResult.duration_ms,
			raw_text: streamResult.raw_text,
			error: streamResult.error,
			collection_stage: stage,
			recovery_kind: baseRecoveryKind,
		});
	} else if (streamResult.completion !== null && streamResult.partial) {
		result = store.appendResult({
			question_id: question.id,
			attempt_id: attemptId,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: "response",
			http_status: streamResult.http_status,
			duration_ms: streamResult.duration_ms,
			response: streamResult.completion,
			thinking_observation: thinkingObservation(streamResult.completion),
			partial: true,
			stream_meta: streamResult.meta,
			error: streamResult.error,
			collection_stage: stage,
			recovery_kind: baseRecoveryKind,
		});
	} else {
		const status =
			streamResult.http_status === null
				? "transport_error"
				: streamResult.http_status === 200
					? "bad_response"
					: "http_error";
		result = store.appendResult({
			question_id: question.id,
			attempt_id: attemptId,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status,
			http_status: streamResult.http_status,
			duration_ms: streamResult.duration_ms,
			raw_text: streamResult.raw_text ?? undefined,
			...(streamResult.retryAfterMs ? { retry_after_ms: streamResult.retryAfterMs } : {}),
			error: streamResult.error,
			stream_meta: streamResult.meta,
			collection_stage: stage,
			recovery_kind: baseRecoveryKind,
		});
	}
	return { intent, result };
}

/**
 * Runs one v2 question: streaming A -> D -> optional shadow/active B -> V. Every saved attempt is
 * replayed without resending; unresolved intents rebuild persisted stream fragments before D/V.
 */
export async function runQuestionV2(
	question: BlindQuestion,
	store: RunStore,
	options: RunV2Options,
): Promise<TerminalState> {
	const existingTerminal = store.terminals.get(question.id);
	if (existingTerminal) return existingTerminal;
	if (store.protocol.phase_b_enabled === undefined) {
		throw new StorageError("v2 protocol is missing phase_b_enabled");
	}
	const phaseBMode = phaseBModeOf(store.protocol);
	const attempts = await loadAttemptsV2(question.id, store);
	const maxRequests = store.protocol.max_requests_per_question;
	let cursor = 0;
	let attemptsUsed = 0;
	let pendingAction: "a_solve" | "b_submit" = "a_solve";
	let aCompletion: ParsedCompletion | null = null;
	let aOutcome: RecoveryOutcomeV8 | null = null;
	let bAttempted = false;
	let aPartial = false;
	let retry: RetryPlan | null = null;
	let terminal: TerminalState | null = null;

	const decision = (input: {
		readonly attemptId: string | null;
		readonly stage: "A" | "D" | "B" | "V" | "C" | "FINAL";
		readonly action: string;
		readonly outcome: string | null;
		readonly source: string | null;
		readonly detail?: unknown;
		readonly stageForEvent: CollectionStage;
		readonly recoveryKind: RecoveryKind;
	}): void => {
		store.appendDecision({
			question_id: question.id,
			attempt_id: input.attemptId,
			stage: input.stage,
			action: input.action,
			outcome: input.outcome,
			source: input.source,
			...(input.detail === undefined ? {} : { detail: input.detail }),
			collection_stage: input.stageForEvent,
			recovery_kind: input.recoveryKind,
		});
	};

	const finalizeAnomalyFromA = (input: {
		readonly outcome: RecoveryOutcomeV8;
		readonly stage: TerminalState["stage"];
		readonly recoveryKind: RecoveryKind;
		readonly sourceOverride?: string;
		readonly reasonOverride?: AnomalyReason;
		readonly preferRequestFailed?: boolean;
	}): TerminalState => {
		if (input.outcome.status === "valid") {
			throw new StorageError("Cannot finalize anomaly from valid v2 D outcome");
		}
		let reason: AnomalyReason;
		let source: string;
		if (input.reasonOverride !== undefined) {
			reason = input.reasonOverride;
			source = input.sourceOverride ?? "v2_final_anomaly";
		} else if (input.outcome.status === "needs_reformat") {
			reason = input.preferRequestFailed ? "request_failed" : "parse_error";
			source =
				input.sourceOverride ??
				(input.preferRequestFailed ? "v2_stream_partial_interrupted" : "v2_d_needs_reformat");
		} else {
			const mapped = anomalyFromOutcomeV2(input.outcome, {
				recoveryKind: input.recoveryKind,
				stage: input.stage,
				attemptsUsed,
				preferRequestFailed: input.preferRequestFailed,
			});
			reason = mapped.reason;
			source = input.sourceOverride ?? mapped.source;
		}
		decision({
			attemptId: null,
			stage: "FINAL",
			action: "terminal_anomaly",
			outcome: input.outcome.status,
			source,
			detail: { ...outcomeDetail(input.outcome), reason },
			stageForEvent: "FINAL",
			recoveryKind: input.recoveryKind,
		});
		return anomalyTerminalV2({
			questionId: question.id,
			reason,
			attempted: attemptsUsed > 0,
			source,
			stage: input.stage,
			attemptsUsed,
			recoveryKind: input.recoveryKind,
		});
	};

	const shadowTerminal = (input: {
		readonly gateOutcome: string;
		readonly gateDetail?: unknown;
		readonly attemptId: string | null;
	}): TerminalState => {
		if (!aOutcome || !phaseBCandidateOf(aOutcome)) {
			throw new StorageError("Shadow Phase B terminal requires a D candidate outcome");
		}
		const dStatus = aOutcome.status;
		if (dStatus !== "needs_reformat" && dStatus !== "parse_error") {
			throw new StorageError("Shadow Phase B terminal requires a D needs_reformat or parse_error outcome");
		}
		const source = dStatus === "needs_reformat" ? "v2_d_needs_reformat_shadow" : "v2_d_parse_error_shadow";
		decision({
			attemptId: input.attemptId,
			stage: "FINAL",
			action: "terminal_anomaly",
			outcome: dStatus,
			source,
			detail: {
				shadow: true,
				d_status: dStatus,
				gate_outcome: input.gateOutcome,
				gate_detail: input.gateDetail ?? null,
				d_detail: aOutcome.detail,
				terminal_effect: "none",
			},
			stageForEvent: "FINAL",
			recoveryKind: "none",
		});
		return anomalyTerminalV2({
			questionId: question.id,
			reason: "parse_error",
			attempted: true,
			source,
			stage: "D",
			attemptsUsed,
			recoveryKind: "none",
		});
	};

	while (terminal === null) {
		let attempt: AttemptViewV2 | undefined;
		const existing = attempts[cursor];
		if (existing) {
			if (existing.intent.base_phase !== pendingAction) {
				throw new StorageError("Saved v2 event log does not match the deterministic A/B state machine");
			}
			if (
				existing.intent.phase !== (retry ? "t_retry" : pendingAction) ||
				existing.intent.retry_of !== (retry?.previous.attempt_id ?? null)
			) {
				throw new StorageError("Saved v2 event log contains an inconsistent transport retry");
			}
			cursor++;
			attemptsUsed++;
			attempt = existing;
			if (
				attempt.result.status === "fatal_error" &&
				!contextRefusal(attempt.result.http_status, attempt.result.raw_text)
			) {
				throw new TextRunFatalError(
					`Saved fatal request error (${attempt.result.error ?? "unknown"})`,
					attempt.result.http_status,
				);
			}
		} else {
			if (attemptsUsed >= maxRequests) {
				decision({
					attemptId: null,
					stage: "FINAL",
					action: "budget_exhausted",
					outcome: null,
					source: null,
					detail: { attemptsUsed },
					stageForEvent: "FINAL",
					recoveryKind: "none",
				});
				if (aCompletion === null || aOutcome === null) {
					terminal = anomalyTerminalV2({
						questionId: question.id,
						reason: "request_failed",
						attempted: attemptsUsed > 0,
						source: "v2_request_budget_exhausted",
						stage: "none",
						attemptsUsed,
						recoveryKind: "none",
					});
				} else {
					terminal = finalizeAnomalyFromA({
						outcome: aOutcome,
						stage: pendingAction === "b_submit" ? "B" : "D",
						recoveryKind: "none",
						preferRequestFailed: aPartial,
					});
				}
				break;
			}
			if (retry?.waitMs) await delay(retry.waitMs);
			attempt = await sendAttemptV2({
				retry,
				question,
				store,
				options,
				pendingAction,
				attemptNo: attemptsUsed + 1,
				aCompletion,
				aOutcome,
			});
			attemptsUsed++;
			if (
				attempt.result.status === "fatal_error" &&
				!contextRefusal(attempt.result.http_status, attempt.result.raw_text)
			) {
				throw new TextRunFatalError(
					`Provider rejected the request as fatal (${attempt.result.http_status ?? "?"}): ${attempt.result.error ?? ""}`,
					attempt.result.http_status,
				);
			}
		}

		retry = null;
		const result = attempt.result;
		const stageLetter: CollectionStage = pendingAction === "b_submit" ? "B" : "A";
		const isPartialResponse = result.status === "response" && result.partial === true;
		if (result.status !== "response") {
			const context = contextRefusal(result.http_status, result.raw_text);
			retry = retryPlan(store.protocol, attempt.intent, result);
			decision({
				attemptId: attempt.intent.attempt_id,
				stage: pendingAction === "b_submit" ? "B" : "A",
				action: context ? "context_limit" : "transient_failure",
				outcome: result.status,
				source: null,
				detail: {
					error: result.error ?? null,
					http_status: result.http_status,
					retry: !!retry,
					wait_ms: retry?.waitMs ?? null,
					budget: retry?.budget ?? null,
				},
				stageForEvent: stageLetter,
				recoveryKind: retry ? "transport_retry" : "none",
			});
			if (retry) continue;
			if (aCompletion === null || aOutcome === null) {
				terminal = anomalyTerminalV2({
					questionId: question.id,
					reason: "request_failed",
					attempted: attemptsUsed > 0,
					source: context ? "v2_context_limit" : "v2_request_failed_no_response",
					stage: "none",
					attemptsUsed,
					recoveryKind: "none",
				});
			} else if (phaseBMode === "shadow" && pendingAction === "b_submit") {
				terminal = shadowTerminal({
					gateOutcome: result.status,
					gateDetail: { error: result.error ?? null, http_status: result.http_status },
					attemptId: attempt.intent.attempt_id,
				});
			} else {
				terminal = finalizeAnomalyFromA({
					outcome: aOutcome,
					stage: "B",
					recoveryKind: "none",
					sourceOverride: "v2_phase_b_transport_failed",
					reasonOverride: "parse_error",
				});
			}
			break;
		}

		const completion = result.response;
		if (!completion) throw new StorageError("v2 response result is missing completion");
		if (pendingAction === "a_solve") {
			aCompletion = completion;
			aPartial = isPartialResponse;
			const analyzeFill = collectorFor(store.protocol);
			const protocolErrors = isPlainObject(result.stream_meta) ? Number(result.stream_meta.protocol_errors ?? 0) : 0;
			aOutcome = analyzeFill(question, completion, { partial: isPartialResponse, protocolErrors });
			decision({
				attemptId: attempt.intent.attempt_id,
				stage: "D",
				action: "deterministic_collect",
				outcome: aOutcome.status,
				source: aOutcome.status === "valid" ? aOutcome.source : null,
				detail: {
					...outcomeDetail(aOutcome),
					partial: isPartialResponse,
					finish_reason: completion.finishReason,
					stream_meta: result.stream_meta ?? null,
				},
				stageForEvent: "D",
				recoveryKind: "deterministic",
			});
			if (aOutcome.status === "valid") {
				terminal = validTerminalV2({
					questionId: question.id,
					prediction: aOutcome.prediction,
					source: aOutcome.source,
					stage: "D",
					attemptsUsed,
					recoveryKind: "deterministic",
				});
				break;
			}
			const candidate = phaseBCandidateOf(aOutcome);
			const visibleContent = (completion.content ?? "").trim().length > 0;
			const canPhaseB =
				candidate !== null &&
				(aOutcome.status === "needs_reformat" || aOutcome.status === "parse_error") &&
				candidate.channel === "content" &&
				phaseBMode !== "off" &&
				!bAttempted &&
				attemptsUsed < maxRequests &&
				!isPartialResponse &&
				completion.finishReason === "stop" &&
				visibleContent;
			if (canPhaseB && candidate !== null) {
				decision({
					attemptId: attempt.intent.attempt_id,
					stage: "D",
					action: "schedule_phase_b",
					outcome: aOutcome.status,
					source: null,
					detail: {
						phase_b_mode: phaseBMode,
						d_status: aOutcome.status,
						candidate_rule: candidate.rule ?? null,
						candidate_kind: candidate.kind,
						candidate_channel: candidate.channel,
						candidate_keys: candidate.candidateKeys,
						candidate_values: candidate.candidateValues,
					},
					stageForEvent: "D",
					recoveryKind: "constrained_submit",
				});
				pendingAction = "b_submit";
				continue;
			}
			terminal = finalizeAnomalyFromA({
				outcome: aOutcome,
				stage: "D",
				recoveryKind: isPartialResponse ? "none" : "deterministic",
				...(isPartialResponse
					? { reasonOverride: "request_failed" as const, sourceOverride: "v2_stream_partial_interrupted" }
					: {}),
			});
			break;
		}

		// Phase B response: strict envelope checks -> parse -> V -> shadow/active terminal.
		bAttempted = true;
		if (!aCompletion || !aOutcome || !phaseBCandidateOf(aOutcome)) {
			throw new StorageError("v2 Phase B response exists without a D candidate from Phase A");
		}
		const bEnvelopeReject = completion.toolCalls.length
			? "unexpected Phase B tool call"
			: isPartialResponse
				? "Phase B response is partial/truncated"
				: completion.finishReason !== "stop"
					? `Phase B finish_reason is ${completion.finishReason}`
					: thinkingObservation(completion) === "reasoning"
						? "Phase B response contains extra thinking content"
						: null;
		if (bEnvelopeReject !== null) {
			decision({
				attemptId: attempt.intent.attempt_id,
				stage: "B",
				action: "parse_phase_b",
				outcome: "rejected_envelope",
				source: null,
				detail: {
					detail: bEnvelopeReject,
					finish_reason: completion.finishReason,
					partial: isPartialResponse,
					has_reasoning: thinkingObservation(completion) === "reasoning",
				},
				stageForEvent: "B",
				recoveryKind: "constrained_submit",
			});
			if (phaseBMode === "shadow") {
				terminal = shadowTerminal({
					gateOutcome: "rejected_envelope",
					gateDetail: { detail: bEnvelopeReject },
					attemptId: attempt.intent.attempt_id,
				});
			} else {
				decision({
					attemptId: attempt.intent.attempt_id,
					stage: "V",
					action: "verify_phase_b",
					outcome: "rejected",
					source: null,
					detail: { detail: bEnvelopeReject },
					stageForEvent: "V",
					recoveryKind: "constrained_submit",
				});
				terminal = anomalyTerminalV2({
					questionId: question.id,
					reason: "parse_error",
					attempted: true,
					source: "v2_phase_b_response_rejected",
					stage: "B",
					attemptsUsed,
					recoveryKind: "constrained_submit",
				});
			}
			break;
		}
		const parsedB = parsePhaseBSubmission(question, completion.content);
		decision({
			attemptId: attempt.intent.attempt_id,
			stage: "B",
			action: "parse_phase_b",
			outcome: parsedB.kind === "prediction" ? "prediction" : parsedB.kind,
			source: null,
			detail:
				parsedB.kind === "invalid"
					? { detail: parsedB.detail, shadow: phaseBMode === "shadow" }
					: {
							prediction: parsedB.kind === "prediction" ? parsedB.prediction : null,
							shadow: phaseBMode === "shadow",
						},
			stageForEvent: "B",
			recoveryKind: "constrained_submit",
		});
		if (parsedB.kind === "prediction") {
			const verify = store.protocol.inference ? verifyTranscription : verifyPhaseBSubmission;
			const verified = verify({
				question,
				phaseA: aCompletion,
				dOutcome: aOutcome,
				submission: parsedB,
				phaseB: {
					finishReason: completion.finishReason,
					partial: isPartialResponse,
					reasoningContent: completion.reasoningContent,
				},
			});
			decision({
				attemptId: attempt.intent.attempt_id,
				stage: "V",
				action: "verify_phase_b",
				outcome: verified.status,
				source: verified.status === "accepted" ? "v2_phase_b_verified" : null,
				detail:
					verified.status === "accepted"
						? {
								gate: verified.gate,
								...(phaseBMode === "shadow"
									? { shadow_prediction: verified.prediction }
									: { prediction: verified.prediction }),
								shadow: phaseBMode === "shadow",
								terminal_effect: phaseBMode === "shadow" ? "none" : "valid",
							}
						: { detail: verified.detail, shadow: phaseBMode === "shadow" },
				stageForEvent: "V",
				recoveryKind: "constrained_submit",
			});
			if (phaseBMode === "shadow") {
				terminal = shadowTerminal({
					gateOutcome: verified.status,
					gateDetail:
						verified.status === "accepted"
							? { gate: verified.gate, shadow_prediction: verified.prediction }
							: { detail: verified.detail },
					attemptId: attempt.intent.attempt_id,
				});
				break;
			}
			if (verified.status === "accepted") {
				terminal = validTerminalV2({
					questionId: question.id,
					prediction: verified.prediction,
					source: "v2_phase_b_verified",
					stage: "V",
					attemptsUsed,
					recoveryKind: "constrained_submit",
				});
			} else {
				decision({
					attemptId: null,
					stage: "FINAL",
					action: "terminal_anomaly",
					outcome: verified.status,
					source: "v2_phase_b_v_rejected",
					detail: { detail: verified.detail },
					stageForEvent: "FINAL",
					recoveryKind: "constrained_submit",
				});
				terminal = anomalyTerminalV2({
					questionId: question.id,
					reason: "parse_error",
					attempted: true,
					source: "v2_phase_b_v_rejected",
					stage: "V",
					attemptsUsed,
					recoveryKind: "constrained_submit",
				});
			}
			break;
		}
		if (parsedB.kind === "undetermined") {
			decision({
				attemptId: attempt.intent.attempt_id,
				stage: "V",
				action: "verify_phase_b",
				outcome: "undetermined",
				source: null,
				detail: { detail: parsedB.detail, d_detail: aOutcome.detail, shadow: phaseBMode === "shadow" },
				stageForEvent: "V",
				recoveryKind: "constrained_submit",
			});
			if (phaseBMode === "shadow") {
				terminal = shadowTerminal({
					gateOutcome: "undetermined",
					gateDetail: { detail: parsedB.detail },
					attemptId: attempt.intent.attempt_id,
				});
				break;
			}
			decision({
				attemptId: null,
				stage: "FINAL",
				action: "terminal_anomaly",
				outcome: "undetermined",
				source: "v2_phase_b_undetermined",
				detail: { detail: parsedB.detail, d_detail: aOutcome.detail },
				stageForEvent: "FINAL",
				recoveryKind: "constrained_submit",
			});
			terminal = anomalyTerminalV2({
				questionId: question.id,
				reason: "parse_error",
				attempted: true,
				source: "v2_phase_b_undetermined",
				stage: "B",
				attemptsUsed,
				recoveryKind: "constrained_submit",
			});
			break;
		}
		decision({
			attemptId: attempt.intent.attempt_id,
			stage: "V",
			action: "verify_phase_b",
			outcome: "invalid",
			source: null,
			detail: { detail: parsedB.detail, shadow: phaseBMode === "shadow" },
			stageForEvent: "V",
			recoveryKind: "constrained_submit",
		});
		if (phaseBMode === "shadow") {
			terminal = shadowTerminal({
				gateOutcome: "invalid",
				gateDetail: { detail: parsedB.detail },
				attemptId: attempt.intent.attempt_id,
			});
			break;
		}
		decision({
			attemptId: null,
			stage: "FINAL",
			action: "terminal_anomaly",
			outcome: "invalid_format",
			source: "v2_phase_b_invalid_format",
			detail: { detail: parsedB.detail },
			stageForEvent: "FINAL",
			recoveryKind: "constrained_submit",
		});
		terminal = anomalyTerminalV2({
			questionId: question.id,
			reason: "parse_error",
			attempted: true,
			source: "v2_phase_b_invalid_format",
			stage: "B",
			attemptsUsed,
			recoveryKind: "constrained_submit",
		});
		break;
	}
	if (cursor < attempts.length) {
		throw new StorageError("Saved v2 event log contains attempts after the terminal decision");
	}
	if (!terminal) throw new StorageError("v2 runner reached no terminal state");
	await store.writeTerminal(terminal);
	return terminal;
}
