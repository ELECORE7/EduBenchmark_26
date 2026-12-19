/** R0/R1/R2/R3/T trial state machine with event-sourced replay, hard request budget and idempotent resume. */

import { setTimeout as delay } from "node:timers/promises";
import { callCompletion } from "./client.ts";
import { TextRunFatalError } from "./errors.ts";
import { sha256Hex } from "./normalization.ts";
import {
	buildInitialMessages,
	buildReinferenceMessages,
	buildRepairMessages,
	buildRequestBody,
	deriveSeed,
	requestSha256,
} from "./prompts.ts";
import { isV2Protocol } from "./prompts-v2.ts";
import {
	analyzeCompletion,
	type RecoveryOutcome,
	type RepairFragment,
	resolveFailureReason,
	verifyRepairResponse,
} from "./recovery.ts";
import { runQuestionV2 } from "./run-v2.ts";
import type { RunStore } from "./storage.ts";
import { StorageError } from "./storage.ts";
import type {
	AnomalyReason,
	BasePhase,
	BlindQuestion,
	CompletionRequestBody,
	ParsedCompletion,
	RequestIntentEvent,
	RequestResultEvent,
	TerminalState,
} from "./types.ts";

export { TextRunFatalError } from "./errors.ts";

function isUncertainTransientFailure(result: RequestResultEvent): boolean {
	if (result.status === "response" || result.status === "fatal_error") return false;
	if (result.status === "interrupted") return true;
	if (result.http_status === null || result.http_status === 408 || result.http_status === 200) return true;
	const error = result.error ?? "";
	return /timed out|timeout|transport error|connection|socket|fetch failed|aborted|response read error/i.test(error);
}

export type RunBatchOptions = {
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

export type RunBatchSummary = {
	readonly planned: number;
	readonly completed: number;
	readonly pending: number;
	readonly valid: number;
	readonly anomalies: number;
};

type AttemptView = {
	readonly intent: RequestIntentEvent;
	readonly result: RequestResultEvent;
};

type EvidenceFlags = {
	invalidFormat: boolean;
	parseError: boolean;
	missingPrediction: boolean;
};

const DECLARED_SOURCES = new Set(["r1_tool_call", "r1_content_marker", "r1_content_json"]);

function declaredStage(source: string): "R0" | "R1" {
	const parts = source.split("+");
	return parts.every((part) => DECLARED_SOURCES.has(part)) ? "R0" : "R1";
}

function anomalyTerminal(input: {
	questionId: string;
	reason: AnomalyReason;
	attempted: boolean;
	source: string;
	stage: TerminalState["stage"];
	attemptsUsed: number;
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
	};
}

function validTerminal(input: {
	questionId: string;
	prediction: readonly string[];
	source: string;
	stage: TerminalState["stage"];
	attemptsUsed: number;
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
	};
}

async function loadAttempts(questionId: string, store: RunStore): Promise<AttemptView[]> {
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
	// A persisted intent without a result means a crash in flight. Record it as interrupted and never resend it silently.
	for (const intent of ordered) {
		if (results.has(intent.attempt_id)) continue;
		const result = store.appendResult({
			question_id: questionId,
			attempt_id: intent.attempt_id,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: "interrupted",
			http_status: null,
			duration_ms: 0,
			error: "unresolved request intent recovered on resume",
		});
		results.set(intent.attempt_id, result);
		store.appendDecision({
			question_id: questionId,
			attempt_id: intent.attempt_id,
			stage: intent.base_phase === "r0" ? "R1" : intent.base_phase === "r2_repair" ? "R2" : "R3",
			action: "recover_unresolved_intent",
			outcome: "interrupted",
			source: null,
			detail: { phase: intent.phase, base_phase: intent.base_phase },
		});
	}
	return ordered.map((intent) => {
		const result = results.get(intent.attempt_id);
		if (!result) throw new StorageError(`Missing result for attempt ${intent.attempt_id}`);
		return { intent, result };
	});
}

function buildActionRequest(
	question: BlindQuestion,
	store: RunStore,
	pendingAction: BasePhase,
	fragment: RepairFragment | null,
): { readonly body: CompletionRequestBody; readonly seed: number; readonly messages: string } {
	const seed = deriveSeed(question.id);
	const includeTools = pendingAction !== "r2_repair";
	let messages: CompletionRequestBody["messages"];
	if (pendingAction === "r0") messages = buildInitialMessages(question);
	else if (pendingAction === "r3_reinference") messages = buildReinferenceMessages(question);
	else {
		if (!fragment) throw new StorageError("R2 repair scheduled without a fragment");
		messages = buildRepairMessages(fragment.raw);
	}
	const body = buildRequestBody({
		model_id: store.protocol.model_id,
		thinking: store.protocol.thinking,
		decoding: store.protocol.decoding,
		messages,
		seed,
		includeTools,
		questionType: question.question_type,
	});
	return { body, seed, messages: JSON.stringify(messages) };
}

async function sendAttempt(input: {
	question: BlindQuestion;
	store: RunStore;
	options: RunBatchOptions;
	pendingAction: BasePhase;
	isRetry: boolean;
	retryOf: string | null;
	fragment: RepairFragment | null;
	attemptNo: number;
}): Promise<AttemptView> {
	const { question, store, options, pendingAction, isRetry, retryOf, fragment, attemptNo } = input;
	const request = buildActionRequest(question, store, pendingAction, fragment);
	const attemptId = `${sha256Hex(question.id).slice(0, 12)}-a${attemptNo}`;
	const intent = store.appendIntent({
		question_id: question.id,
		attempt_id: attemptId,
		attempt_no: attemptNo,
		phase: isRetry ? "t_retry" : pendingAction,
		base_phase: pendingAction,
		retry_of: isRetry ? retryOf : null,
		seed: request.seed,
		enable_thinking: store.protocol.thinking === "high",
		request_sha256: requestSha256(request.body),
		request: request.body,
	});
	options.onRequestStart?.({ questionId: question.id, attemptId, monoMs: performance.now() });
	const call = await callCompletion({
		baseUrl: options.baseUrl,
		apiKey: options.apiKey,
		body: request.body,
		timeoutMs: store.protocol.timeout_ms,
	});
	options.onRequestFinished?.({ questionId: question.id, attemptId, monoMs: performance.now() });
	let result: RequestResultEvent;
	if (call.status === "response") {
		result = store.appendResult({
			question_id: question.id,
			attempt_id: attemptId,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: "response",
			http_status: call.http_status,
			duration_ms: call.duration_ms,
			response: call.completion,
		});
	} else if (call.status === "fatal_error") {
		result = store.appendResult({
			question_id: question.id,
			attempt_id: attemptId,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: "fatal_error",
			http_status: call.http_status,
			duration_ms: call.duration_ms,
			raw_text: call.raw_text,
			error: call.error,
		});
	} else if (call.http_status === null) {
		result = store.appendResult({
			question_id: question.id,
			attempt_id: attemptId,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: "transport_error",
			http_status: null,
			duration_ms: call.duration_ms,
			raw_text: call.raw_text ?? undefined,
			error: call.error,
		});
	} else if (call.http_status === 200) {
		result = store.appendResult({
			question_id: question.id,
			attempt_id: attemptId,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: "bad_response",
			http_status: 200,
			duration_ms: call.duration_ms,
			raw_text: call.raw_text ?? undefined,
			error: call.error,
		});
	} else {
		result = store.appendResult({
			question_id: question.id,
			attempt_id: attemptId,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: "http_error",
			http_status: call.http_status,
			duration_ms: call.duration_ms,
			raw_text: call.raw_text ?? undefined,
			error: call.error,
		});
	}
	return { intent, result };
}

/**
 * Executes one blind question. Completed attempts already present in the event log are replayed
 * offline first, so a crash after persisting a response never needs another physical request.
 */
export async function runQuestion(
	question: BlindQuestion,
	store: RunStore,
	options: RunBatchOptions,
): Promise<TerminalState> {
	if (isV2Protocol(store.protocol)) {
		return runQuestionV2(question, store, options);
	}
	const existingTerminal = store.terminals.get(question.id);
	if (existingTerminal) return existingTerminal;
	const attempts = await loadAttempts(question.id, store);
	const maxRequests = store.protocol.max_requests_per_question;
	const noReinference = store.protocol.no_reinference === true;
	const evidence: EvidenceFlags = { invalidFormat: false, parseError: false, missingPrediction: false };
	let consumableSeen = false;
	let pendingAction: BasePhase = "r0";
	let isRetry = false;
	let retryOf: string | null = null;
	let r2Used = false;
	let r3Used = false;
	let fragment: RepairFragment | null = null;
	let transientFailuresOnAction = 0;
	let cursor = 0;
	let attemptsUsed = 0;
	let terminal: TerminalState | null = null;

	const decision = (
		attemptId: string | null,
		stage: "R0" | "R1" | "R2" | "R3" | "FINAL",
		action: string,
		outcome: string | null,
		source: string | null,
		detail?: unknown,
	): void => {
		store.appendDecision({
			question_id: question.id,
			attempt_id: attemptId,
			stage,
			action,
			outcome,
			source,
			...(detail === undefined ? {} : { detail }),
		});
	};

	const finalizeEvidence = (source: string, stage: TerminalState["stage"]): TerminalState => {
		const reason = resolveFailureReason(evidence, !consumableSeen);
		const finalSource = reason === "request_failed" ? "request_failed_no_response" : source;
		const terminalStage = reason === "request_failed" ? "none" : stage;
		return anomalyTerminal({
			questionId: question.id,
			reason,
			attempted: attemptsUsed > 0,
			source: finalSource,
			stage: terminalStage,
			attemptsUsed,
		});
	};

	while (terminal === null) {
		let attempt: AttemptView | undefined;
		const existing = attempts[cursor];
		if (existing) {
			if (existing.intent.base_phase !== pendingAction) {
				throw new StorageError("Saved event log does not match the deterministic trial state machine");
			}
			const retryAttempt = existing.intent.phase === "t_retry";
			if (retryAttempt !== isRetry) {
				throw new StorageError("Saved retry phase does not match the deterministic trial state machine");
			}
			if (isRetry && existing.intent.retry_of !== retryOf) {
				throw new StorageError("Saved retry_of link does not match the deterministic trial state machine");
			}
			cursor++;
			attemptsUsed++;
			attempt = existing;
			if (attempt.result.status === "fatal_error") {
				throw new TextRunFatalError(
					`Saved fatal request error (${attempt.result.error ?? "unknown"})`,
					attempt.result.http_status,
				);
			}
		} else {
			if (attemptsUsed >= maxRequests) {
				decision(null, "FINAL", "budget_exhausted", null, null, { attemptsUsed });
				terminal = finalizeEvidence("request_budget_exhausted", "none");
				break;
			}
			if (isRetry && store.protocol.retry_backoff_ms > 0) {
				const waitMs = Math.min(
					store.protocol.retry_backoff_ms * 2 ** Math.max(0, transientFailuresOnAction - 1),
					4000,
				);
				await delay(waitMs);
			}
			attempt = await sendAttempt({
				question,
				store,
				options,
				pendingAction,
				isRetry,
				retryOf,
				fragment,
				attemptNo: attemptsUsed + 1,
			});
			attemptsUsed++;
			if (attempt.result.status === "fatal_error") {
				throw new TextRunFatalError(
					`Provider rejected the request as fatal (${attempt.result.http_status ?? "?"}): ${attempt.result.error ?? ""}`,
					attempt.result.http_status,
				);
			}
		}

		// Non-consumable outcomes: transport errors, HTTP failures (transient), bad packages, interrupted intents.
		if (attempt.result.status !== "response") {
			transientFailuresOnAction++;
			const failedPhase = pendingAction;
			const retryBlockedByNoReinference = noReinference && isUncertainTransientFailure(attempt.result);
			decision(
				attempt.intent.attempt_id,
				failedPhase === "r0" ? "R1" : failedPhase === "r2_repair" ? "R2" : "R3",
				"transient_failure",
				attempt.result.status,
				null,
				{
					error: attempt.result.error ?? null,
					http_status: attempt.result.http_status,
					...(retryBlockedByNoReinference ? { retry_suppressed: true, disabled_by: "no_reinference" } : {}),
				},
			);
			if (!retryBlockedByNoReinference && attemptsUsed < maxRequests) {
				isRetry = true;
				retryOf = attempt.intent.attempt_id;
				continue;
			}
			if (!consumableSeen) {
				terminal = anomalyTerminal({
					questionId: question.id,
					reason: "request_failed",
					attempted: attemptsUsed > 0,
					source: "request_failed_no_response",
					stage: "none",
					attemptsUsed,
				});
			} else {
				terminal = finalizeEvidence("transport_failure_after_response", failedPhase === "r2_repair" ? "R2" : "R3");
			}
			break;
		}

		// Consumable response.
		consumableSeen = true;
		const completion: ParsedCompletion | undefined = attempt.result.response;
		if (!completion) throw new StorageError("Response event is missing the saved completion");
		const currentAttemptId = attempt.intent.attempt_id;
		if (pendingAction === "r2_repair") {
			if (!fragment) throw new StorageError("R2 response without fragment");
			const verification = verifyRepairResponse(question, completion, fragment);
			decision(currentAttemptId, "R2", "verify_repair", verification.status, null, {
				finish_reason: completion.finishReason,
				detail: verification.status === "rejected" ? verification.detail : null,
			});
			if (verification.status === "accepted") {
				terminal = validTerminal({
					questionId: question.id,
					prediction: verification.prediction,
					source: "r2_format_repair",
					stage: "R2",
					attemptsUsed,
				});
				break;
			}
			if (verification.status === "invalid_format") {
				evidence.invalidFormat = true;
				terminal = finalizeEvidence("r2_invalid_format", "R2");
				break;
			}
			evidence.parseError = true;
			terminal = finalizeEvidence("r2_repair_rejected", "R2");
			break;
		}

		const outcome: RecoveryOutcome = analyzeCompletion(question, completion);
		const declarationDetail =
			outcome.declarationEvidence && outcome.declarationEvidence.length > 0
				? { declaration_evidence: outcome.declarationEvidence }
				: {};
		const isReinference = pendingAction === "r3_reinference";
		if (outcome.status === "valid") {
			const stage: TerminalState["stage"] = isReinference ? "R3" : declaredStage(outcome.source);
			const source = isReinference ? `r3_reinference:${outcome.source}` : outcome.source;
			decision(
				currentAttemptId,
				isReinference ? "R3" : outcome.recoveredFromReasoning ? "R1" : stage,
				"accept",
				"valid",
				source,
				{
					finish_reason: completion.finishReason,
					recovered_from_reasoning: outcome.recoveredFromReasoning,
					...declarationDetail,
				},
			);
			terminal = validTerminal({
				questionId: question.id,
				prediction: outcome.prediction,
				source,
				stage,
				attemptsUsed,
			});
			break;
		}

		if (outcome.status === "invalid_format") {
			evidence.invalidFormat = true;
			decision(currentAttemptId, isReinference ? "R3" : "R1", "analyze", "invalid_format", null, {
				detail: outcome.detail,
				...declarationDetail,
			});
			terminal = finalizeEvidence(
				isReinference ? "r3_invalid_format" : "r1_invalid_format",
				isReinference ? "R3" : "R1",
			);
			break;
		}
		if (outcome.status === "conflict" || outcome.status === "parse_error") {
			const detail = outcome.status === "conflict" ? outcome.detail : outcome.detail;
			evidence.parseError = true;
			decision(currentAttemptId, isReinference ? "R3" : "R1", "analyze", outcome.status, null, {
				detail,
				...declarationDetail,
			});
			terminal = finalizeEvidence(
				isReinference ? "r3_parse_error" : outcome.status === "conflict" ? "r1_conflict" : "r1_parse_error",
				isReinference ? "R3" : "R1",
			);
			break;
		}
		if (outcome.status === "missing_prediction") {
			evidence.missingPrediction = true;
			decision(currentAttemptId, isReinference ? "R3" : "R1", "analyze", "missing_prediction", null, {
				detail: outcome.detail,
				...declarationDetail,
			});
			terminal = finalizeEvidence(
				isReinference ? "r3_missing_prediction" : "r1_missing_prediction",
				isReinference ? "R3" : "R1",
			);
			break;
		}
		if (outcome.status === "needs_reformat") {
			evidence.parseError = true;
			if (!isReinference && !r2Used && attemptsUsed < maxRequests) {
				r2Used = true;
				fragment = outcome.fragment;
				pendingAction = "r2_repair";
				isRetry = false;
				retryOf = null;
				transientFailuresOnAction = 0;
				decision(currentAttemptId, "R1", "schedule_r2", "needs_reformat", outcome.fragment.kind, {
					fragment_kind: outcome.fragment.kind,
					fragment_length: outcome.fragment.raw.length,
					...declarationDetail,
				});
				continue;
			}
			decision(currentAttemptId, isReinference ? "R3" : "R1", "analyze", "needs_reformat", null, {
				detail: outcome.detail,
				...declarationDetail,
			});
			terminal = finalizeEvidence(
				isReinference ? "r3_needs_reformat" : "r1_needs_reformat",
				isReinference ? "R3" : "R1",
			);
			break;
		}
		if (outcome.status === "truncated" || outcome.status === "protocol_loss") {
			evidence.parseError = true;
			if (!isReinference && !r3Used && attemptsUsed < maxRequests) {
				r3Used = true;
				if (noReinference) {
					// v1-first/safe: record the counterfactual R3 trigger but never send an independent
					// reinference request, preserving first-attempt-only attribution for E2.
					decision(currentAttemptId, "R1", "would_reinfer", outcome.status, null, {
						detail: outcome.detail,
						disabled_by: "no_reinference",
						...declarationDetail,
					});
				} else {
					fragment = null;
					pendingAction = "r3_reinference";
					isRetry = false;
					retryOf = null;
					transientFailuresOnAction = 0;
					decision(currentAttemptId, "R1", "schedule_r3", outcome.status, null, {
						detail: outcome.detail,
						...declarationDetail,
					});
					continue;
				}
			}
			decision(currentAttemptId, isReinference ? "R3" : "R1", "analyze", outcome.status, null, {
				detail: outcome.detail,
				...declarationDetail,
			});
			terminal = finalizeEvidence(
				isReinference ? "r3_technical_loss" : "r1_technical_loss",
				isReinference ? "R3" : "R1",
			);
			break;
		}
	}

	if (cursor < attempts.length) {
		throw new StorageError("Saved event log contains attempts after the terminal decision");
	}
	await store.writeTerminal(terminal);
	return terminal;
}

export async function runTextBatch(store: RunStore, options: RunBatchOptions): Promise<RunBatchSummary> {
	const pending = store.blind.questions.filter((question) => !store.terminals.has(question.id));
	const planned = store.blind.questions.length;
	let cursor = 0;
	let completed = 0;
	let failed: unknown;
	let failedFlag = false;
	const worker = async (): Promise<void> => {
		while (!failedFlag) {
			const index = cursor++;
			const question = pending[index];
			if (!question) return;
			try {
				await runQuestion(question, store, options);
				completed++;
				options.onProgress?.({ completed, pending: pending.length, questionId: question.id });
			} catch (error) {
				failedFlag = true;
				failed = error;
				throw error;
			}
		}
	};
	const outcomes = await Promise.allSettled(
		Array.from({ length: Math.min(options.concurrency, Math.max(pending.length, 1)) }, () => worker()),
	);
	await store.flush();
	const rejection = outcomes.find((outcome) => outcome.status === "rejected");
	if (rejection && rejection.status === "rejected") throw rejection.reason;
	if (failed !== undefined) throw failed;
	let valid = 0;
	let anomalies = 0;
	for (const terminal of store.terminals.values()) {
		if (terminal.outcome === "valid") valid++;
		else anomalies++;
	}
	return {
		planned,
		completed: store.terminals.size,
		pending: planned - store.terminals.size,
		valid,
		anomalies,
	};
}
