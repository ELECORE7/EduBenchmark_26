/** Direct OpenAI-compatible HTTP client with no SDK retries and full raw response retention. */

import { isPlainObject } from "./normalization.ts";
import type { CompletionRequestBody, ParsedCompletion } from "./types.ts";

export type CompletionCallResult =
	| {
			readonly status: "response";
			readonly http_status: number;
			readonly duration_ms: number;
			readonly completion: ParsedCompletion;
	  }
	| {
			readonly status: "transient_error";
			readonly http_status: number | null;
			readonly duration_ms: number;
			readonly raw_text: string | null;
			readonly error: string;
	  }
	| {
			readonly status: "fatal_error";
			readonly http_status: number;
			readonly duration_ms: number;
			readonly raw_text: string;
			readonly error: string;
	  };

export type CallCompletionInput = {
	readonly baseUrl: string;
	readonly apiKey: string | null;
	readonly body: CompletionRequestBody;
	readonly timeoutMs: number;
};

function completionUrl(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/u, "");
	return `${trimmed}/chat/completions`;
}

export function parseCompletionResponse(json: unknown): ParsedCompletion | string {
	if (!isPlainObject(json)) return "response body is not a JSON object";
	const choices = json.choices;
	if (!Array.isArray(choices) || choices.length === 0 || !isPlainObject(choices[0])) {
		return "response has no choices[0]";
	}
	const choice = choices[0];
	const message = choice.message;
	if (!isPlainObject(message)) return "response choice has no message object";
	const finishReason = typeof choice.finish_reason === "string" ? choice.finish_reason : "stop";
	let content = "";
	if (typeof message.content === "string") content = message.content;
	else if (message.content !== null && message.content !== undefined) return "response content is not a string";
	let reasoningContent: string | null = null;
	if (typeof message.reasoning_content === "string") reasoningContent = message.reasoning_content;
	else if (typeof message.reasoning === "string") reasoningContent = message.reasoning;
	const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
	return {
		finishReason,
		content,
		reasoningContent,
		toolCalls,
		usage: json.usage ?? null,
		systemFingerprint: typeof json.system_fingerprint === "string" ? json.system_fingerprint : null,
		raw: json,
	};
}

/**
 * Sends exactly one physical chat-completions request. Transport retries are decided by the caller,
 * never by an SDK; the HTTP request body is sent verbatim.
 */
export async function callCompletion(input: CallCompletionInput): Promise<CompletionCallResult> {
	const started = performance.now();
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json",
	};
	if (input.apiKey) headers.authorization = `Bearer ${input.apiKey}`;
	let response: Response;
	try {
		response = await fetch(completionUrl(input.baseUrl), {
			method: "POST",
			headers,
			body: JSON.stringify(input.body),
			redirect: "manual",
			signal: AbortSignal.timeout(input.timeoutMs),
		});
	} catch (error) {
		const duration = Math.round(performance.now() - started);
		const message = error instanceof Error ? error.message : String(error);
		const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
		return {
			status: "transient_error",
			http_status: null,
			duration_ms: duration,
			raw_text: null,
			error: isTimeout ? "request timed out" : `transport error: ${message}`,
		};
	}
	if (response.status !== 200) {
		let rawText: string | null = null;
		let readError: string | null = null;
		try {
			rawText = await response.text();
		} catch (error) {
			readError = error instanceof Error ? error.message : String(error);
		}
		const duration = Math.round(performance.now() - started);
		// Classify by HTTP status before reading the error body: a 4xx remains fatal even if its body is unreadable.
		const transient = response.status === 408 || response.status === 429 || response.status >= 500;
		if (transient) {
			return {
				status: "transient_error",
				http_status: response.status,
				duration_ms: duration,
				raw_text: rawText,
				error: `HTTP ${response.status}${readError === null ? "" : " (response body unreadable)"}`,
			};
		}
		return {
			status: "fatal_error",
			http_status: response.status,
			duration_ms: duration,
			raw_text: rawText ?? "",
			error: `HTTP ${response.status}${readError === null ? "" : " (response body unreadable)"}`,
		};
	}
	let rawText: string;
	try {
		rawText = await response.text();
	} catch (error) {
		const duration = Math.round(performance.now() - started);
		return {
			status: "transient_error",
			http_status: response.status,
			duration_ms: duration,
			raw_text: null,
			error: `response read error: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const duration = Math.round(performance.now() - started);
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(rawText) as unknown;
	} catch {
		return {
			status: "transient_error",
			http_status: response.status,
			duration_ms: duration,
			raw_text: rawText,
			error: "bad response: invalid JSON body",
		};
	}
	const completion = parseCompletionResponse(parsedJson);
	if (typeof completion === "string") {
		return {
			status: "transient_error",
			http_status: response.status,
			duration_ms: duration,
			raw_text: rawText,
			error: `bad response: ${completion}`,
		};
	}
	return { status: "response", http_status: response.status, duration_ms: duration, completion };
}

export type StreamStopReason =
	| "done"
	| "finish_eof"
	| "eof_no_done"
	| "idle_timeout"
	| "total_timeout"
	| "transport_error"
	| "protocol_error"
	| "persistence_error"
	| "http_error"
	| "fatal_error";

export type StreamMeta = {
	readonly ttft_ms: number | null;
	readonly duration_ms: number;
	readonly raw_chunk_count: number;
	readonly sse_data_count: number;
	readonly token_events: number;
	readonly reasoning_chars: number;
	readonly content_chars: number;
	readonly tool_call_count: number;
	readonly finish_reason: string | null;
	readonly done_seen: boolean;
	readonly usage_present: boolean;
	readonly timings_present: boolean;
	readonly idle_timeout_ms: number;
	readonly total_timeout_ms: number;
	readonly idle_timed_out: boolean;
	readonly total_timed_out: boolean;
	readonly protocol_errors: number;
	readonly max_token_gap_ms: number | null;
	readonly last_token_at_ms: number | null;
	readonly stop_reason: StreamStopReason;
};

export type StreamChunkEvent =
	| { readonly kind: "sse_chunk"; readonly text: string; readonly at_ms: number }
	| {
			readonly kind: "token";
			readonly channel: "reasoning_content" | "content" | "tool_calls";
			readonly delta: string;
			readonly index: number | null;
			readonly at_ms: number;
	  }
	| { readonly kind: "finish"; readonly finish_reason: string; readonly at_ms: number }
	| { readonly kind: "usage"; readonly usage: unknown; readonly at_ms: number }
	| { readonly kind: "done"; readonly at_ms: number };

export type StreamingCallInput = {
	readonly baseUrl: string;
	readonly apiKey: string | null;
	readonly body: CompletionRequestBody;
	readonly idleTimeoutMs: number;
	readonly totalTimeoutMs: number;
	readonly onChunk?: (event: StreamChunkEvent) => void;
};

export type StreamingCallResult =
	| {
			readonly status: "response";
			readonly http_status: number;
			readonly duration_ms: number;
			readonly completion: ParsedCompletion;
			readonly partial: boolean;
			readonly meta: StreamMeta;
			readonly raw_sse: string;
			readonly error?: string;
	  }
	| {
			readonly status: "transient_error";
			readonly http_status: number | null;
			readonly duration_ms: number;
			readonly raw_text: string | null;
			readonly error: string;
			readonly completion: ParsedCompletion | null;
			readonly partial: boolean;
			readonly meta: StreamMeta;
			readonly raw_sse: string;
	  }
	| {
			readonly status: "fatal_error";
			readonly http_status: number;
			readonly duration_ms: number;
			readonly raw_text: string;
			readonly error: string;
			readonly meta: StreamMeta;
			readonly raw_sse: string;
	  };

type ToolCallAccumulator = {
	id: string;
	type: string;
	name: string;
	arguments: string;
};

/**
 * Sends one streaming chat-completions request, decodes SSE incrementally (including split UTF-8
 * and multi-line/split-frame data), and keeps partial text on interruption. Idle timeout resets
 * only on valid token deltas; total timeout is an independent wall-clock bound.
 */
export async function callCompletionStream(input: StreamingCallInput): Promise<StreamingCallResult> {
	const started = performance.now();
	const controller = new AbortController();
	let disposed = false;
	let idleTimer: ReturnType<typeof setTimeout> | null = null;
	let totalTimer: ReturnType<typeof setTimeout> | null = null;
	let abortReason: "idle_timeout" | "total_timeout" | null = null;
	let rawChunkCount = 0;
	let sseDataCount = 0;
	let tokenEvents = 0;
	let protocolErrors = 0;
	let finishReason: string | null = null;
	let finishSeen = false;
	let doneSeen = false;
	let usagePresent = false;
	let timingsPresent = false;
	let timingsValue: unknown = null;
	let usage: unknown = null;
	let systemFingerprint: string | null = null;
	let model: string | null = null;
	let responseId: string | null = null;
	let created: number | null = null;
	let content = "";
	let reasoningContent = "";
	let firstTokenAt: number | null = null;
	let lastTokenAt: number | null = null;
	let maxTokenGapMs: number | null = null;
	let transportError: string | null = null;
	let protocolError: string | null = null;
	let persistenceError: string | null = null;
	let rawSse = "";
	const toolCalls = new Map<number, ToolCallAccumulator>();

	const cleanup = (): void => {
		disposed = true;
		if (idleTimer !== null) clearTimeout(idleTimer);
		if (totalTimer !== null) clearTimeout(totalTimer);
		idleTimer = null;
		totalTimer = null;
	};
	const armIdle = (): void => {
		if (disposed) return;
		if (idleTimer !== null) clearTimeout(idleTimer);
		idleTimer = setTimeout(() => {
			if (abortReason === null) abortReason = "idle_timeout";
			controller.abort();
		}, input.idleTimeoutMs);
	};
	totalTimer = setTimeout(() => {
		if (abortReason === null) abortReason = "total_timeout";
		controller.abort();
	}, input.totalTimeoutMs);
	armIdle();
	const nowMs = (): number => Math.round(performance.now() - started);
	const emit = (event: StreamChunkEvent): void => {
		try {
			input.onChunk?.(event);
		} catch (error) {
			// Persistence callbacks are a hard failure: never silently lose saved stream fragments.
			persistenceError = error instanceof Error ? error.message : String(error);
			controller.abort();
		}
	};
	const recordToken = (
		channel: "reasoning_content" | "content" | "tool_calls",
		delta: string,
		index: number | null,
	): void => {
		const at = performance.now();
		const atMs = Math.round(at - started);
		if (firstTokenAt === null) firstTokenAt = at;
		if (lastTokenAt !== null) {
			const gap = Math.round(at - lastTokenAt);
			maxTokenGapMs = maxTokenGapMs === null ? gap : Math.max(maxTokenGapMs, gap);
		}
		lastTokenAt = at;
		tokenEvents++;
		armIdle();
		emit({ kind: "token", channel, delta, index, at_ms: atMs });
	};
	const meta = (stopReason: StreamStopReason, durationMs: number): StreamMeta => ({
		ttft_ms: firstTokenAt === null ? null : Math.round(firstTokenAt - started),
		duration_ms: durationMs,
		raw_chunk_count: rawChunkCount,
		sse_data_count: sseDataCount,
		token_events: tokenEvents,
		reasoning_chars: reasoningContent.length,
		content_chars: content.length,
		tool_call_count: toolCalls.size,
		finish_reason: finishSeen ? finishReason : null,
		done_seen: doneSeen,
		usage_present: usagePresent,
		timings_present: timingsPresent,
		idle_timeout_ms: input.idleTimeoutMs,
		total_timeout_ms: input.totalTimeoutMs,
		idle_timed_out: abortReason === "idle_timeout",
		total_timed_out: abortReason === "total_timeout",
		protocol_errors: protocolErrors,
		max_token_gap_ms: maxTokenGapMs,
		last_token_at_ms: lastTokenAt === null ? null : Math.round(lastTokenAt - started),
		stop_reason: stopReason,
	});
	const assembledToolCalls = (): unknown[] =>
		[...toolCalls.entries()]
			.sort(([left], [right]) => left - right)
			.map(([index, state]) => ({
				id: state.id || `call_stream_${index}`,
				type: state.type || "function",
				function: { name: state.name, arguments: state.arguments },
			}));
	const buildCompletion = (stopReason: StreamStopReason, durationMs: number): ParsedCompletion | null => {
		const hasPartial =
			content.length > 0 || reasoningContent.length > 0 || toolCalls.size > 0 || firstTokenAt !== null;
		if (!hasPartial && stopReason !== "done" && stopReason !== "finish_eof" && stopReason !== "eof_no_done")
			return null;
		const toolCallList = assembledToolCalls();
		const finalFinishReason = finishSeen && finishReason !== null ? finishReason : "unknown";
		return {
			finishReason: finalFinishReason,
			content,
			reasoningContent: reasoningContent.length > 0 ? reasoningContent : null,
			toolCalls: toolCallList,
			usage,
			systemFingerprint,
			raw: {
				id: responseId ?? "chatcmpl-stream",
				object: "chat.completion",
				created: created ?? 0,
				model: model ?? input.body.model,
				system_fingerprint: systemFingerprint,
				usage,
				timings: timingsValue,
				choices: [
					{
						index: 0,
						finish_reason: finishSeen && finishReason !== null ? finishReason : null,
						message: {
							role: "assistant",
							content,
							reasoning_content: reasoningContent.length > 0 ? reasoningContent : null,
							tool_calls: toolCallList,
						},
					},
				],
				_stream: { ...meta(stopReason, durationMs), raw_sse_chars: rawSse.length },
			},
		};
	};
	const ensureToolState = (index: number): ToolCallAccumulator => {
		let state = toolCalls.get(index);
		if (!state) {
			state = { id: "", type: "", name: "", arguments: "" };
			toolCalls.set(index, state);
		}
		return state;
	};
	let stopReading = false;
	const processSseBlock = (block: string): void => {
		const dataLines: string[] = [];
		for (const rawLine of block.split(/\r?\n/u)) {
			if (rawLine.startsWith(":")) continue;
			if (rawLine.startsWith("data:")) {
				let data = rawLine.slice(5);
				if (data.startsWith(" ")) data = data.slice(1);
				dataLines.push(data);
			}
		}
		if (dataLines.length === 0) return;
		const data = dataLines.join("\n");
		if (data.trim() === "[DONE]") {
			doneSeen = true;
			emit({ kind: "done", at_ms: nowMs() });
			stopReading = true;
			return;
		}
		sseDataCount++;
		let payload: unknown;
		try {
			payload = JSON.parse(data) as unknown;
		} catch {
			protocolErrors++;
			protocolError = "invalid SSE JSON data";
			return;
		}
		if (!isPlainObject(payload)) {
			protocolErrors++;
			protocolError = "SSE data is not a JSON object";
			return;
		}
		if (typeof payload.system_fingerprint === "string") systemFingerprint = payload.system_fingerprint;
		if (typeof payload.model === "string") model = payload.model;
		if (typeof payload.id === "string") responseId = payload.id;
		if (typeof payload.created === "number") created = payload.created;
		if (payload.usage !== undefined && payload.usage !== null) {
			usage = payload.usage;
			usagePresent = true;
			emit({ kind: "usage", usage: payload.usage, at_ms: nowMs() });
		}
		if (payload.timings !== undefined && payload.timings !== null) {
			// llama.cpp streams timings on the final chunk instead of OpenAI usage; this is known
			// terminal accounting metadata, so the stream is not marked partial merely for lacking usage.
			timingsPresent = true;
			timingsValue = payload.timings;
		}
		const choices = payload.choices;
		if (!Array.isArray(choices) || choices.length === 0) return;
		const choice = choices[0];
		if (!isPlainObject(choice)) return;
		if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
			finishSeen = true;
			finishReason = choice.finish_reason;
			emit({ kind: "finish", finish_reason: choice.finish_reason, at_ms: nowMs() });
		}
		const delta = isPlainObject(choice.delta) ? choice.delta : isPlainObject(choice.message) ? choice.message : null;
		if (!delta) return;
		const reasoningDelta =
			typeof delta.reasoning_content === "string"
				? delta.reasoning_content
				: typeof delta.reasoning === "string"
					? delta.reasoning
					: null;
		if (reasoningDelta !== null && reasoningDelta.length > 0) {
			reasoningContent += reasoningDelta;
			recordToken("reasoning_content", reasoningDelta, null);
		}
		if (typeof delta.content === "string" && delta.content.length > 0) {
			content += delta.content;
			recordToken("content", delta.content, null);
		}
		if (Array.isArray(delta.tool_calls)) {
			for (const [arrayIndex, rawCall] of delta.tool_calls.entries()) {
				if (!isPlainObject(rawCall)) continue;
				const index =
					typeof rawCall.index === "number" && Number.isInteger(rawCall.index) ? rawCall.index : arrayIndex;
				const state = ensureToolState(index);
				const stateExisted = toolCalls.has(index);
				let toolActivity = !stateExisted;
				if (typeof rawCall.id === "string" && rawCall.id.length > 0) {
					state.id = rawCall.id;
					toolActivity = true;
				}
				if (typeof rawCall.type === "string" && rawCall.type.length > 0) state.type = rawCall.type;
				if (isPlainObject(rawCall.function)) {
					const fn = rawCall.function;
					if (typeof fn.name === "string" && fn.name.length > 0) {
						if (state.name.length === 0) state.name = fn.name;
						else if (state.name !== fn.name && !state.name.endsWith(fn.name)) state.name += fn.name;
						toolActivity = true;
					}
					if (typeof fn.arguments === "string" && fn.arguments.length > 0) {
						state.arguments += fn.arguments;
						toolActivity = true;
						recordToken("tool_calls", fn.arguments, index);
					}
				}
				if (toolActivity && (typeof rawCall.id === "string" || isPlainObject(rawCall.function))) {
					// A first tool delta may contain only id/name; still refresh idle because it consumed tokens.
					if (
						!(
							isPlainObject(rawCall.function) &&
							typeof rawCall.function.arguments === "string" &&
							rawCall.function.arguments.length > 0
						)
					) {
						recordToken("tool_calls", "", index);
					}
				}
			}
		}
	};
	const drainSse = (final: boolean): void => {
		while (true) {
			const match = /\r?\n\r?\n/u.exec(sseBuffer);
			if (!match || match.index === undefined) break;
			const block = sseBuffer.slice(0, match.index);
			sseBuffer = sseBuffer.slice(match.index + match[0].length);
			if (block.trim().length > 0) processSseBlock(block);
			if (stopReading) break;
		}
		if (final && !stopReading && sseBuffer.trim().length > 0) {
			processSseBlock(sseBuffer);
			sseBuffer = "";
		}
	};
	let sseBuffer = "";
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "text/event-stream",
	};
	if (input.apiKey) headers.authorization = `Bearer ${input.apiKey}`;
	let response: Response;
	try {
		response = await fetch(completionUrl(input.baseUrl), {
			method: "POST",
			headers,
			body: JSON.stringify(input.body),
			redirect: "manual",
			signal: controller.signal,
		});
	} catch (error) {
		const duration = Math.round(performance.now() - started);
		const message = error instanceof Error ? error.message : String(error);
		const stopReason: StreamStopReason =
			abortReason === "idle_timeout"
				? "idle_timeout"
				: abortReason === "total_timeout"
					? "total_timeout"
					: "transport_error";
		const text =
			stopReason === "idle_timeout"
				? `idle timeout after ${input.idleTimeoutMs} ms`
				: stopReason === "total_timeout"
					? `total timeout after ${input.totalTimeoutMs} ms`
					: `transport error: ${message}`;
		cleanup();
		return {
			status: "transient_error",
			http_status: null,
			duration_ms: duration,
			raw_text: null,
			error: text,
			completion: null,
			partial: false,
			meta: meta(stopReason, duration),
			raw_sse: "",
		};
	}
	if (response.status !== 200) {
		let rawText: string | null = null;
		try {
			rawText = await response.text();
		} catch (error) {
			rawText = null;
			transportError = error instanceof Error ? error.message : String(error);
		}
		const duration = Math.round(performance.now() - started);
		const transient = response.status === 408 || response.status === 429 || response.status >= 500;
		const timeout = abortReason !== null;
		const stopReason: StreamStopReason = timeout
			? abortReason === "idle_timeout"
				? "idle_timeout"
				: "total_timeout"
			: transient
				? "transport_error"
				: "http_error";
		cleanup();
		if (transient || timeout) {
			return {
				status: "transient_error",
				http_status: response.status,
				duration_ms: duration,
				raw_text: rawText,
				error: `HTTP ${response.status}${transportError ? " (response body unreadable)" : ""}`,
				completion: null,
				partial: false,
				meta: meta(stopReason, duration),
				raw_sse: rawText ?? "",
			};
		}
		return {
			status: "fatal_error",
			http_status: response.status,
			duration_ms: duration,
			raw_text: rawText ?? "",
			error: `HTTP ${response.status}`,
			meta: meta("fatal_error", duration),
			raw_sse: rawText ?? "",
		};
	}
	let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	try {
		if (!response.body) {
			protocolErrors++;
			protocolError = "response has no streaming body";
		} else {
			reader = response.body.getReader();
			const decoder = new TextDecoder("utf-8", { fatal: false });
			while (!stopReading) {
				const read = await reader.read();
				if (read.done) {
					const tail = decoder.decode();
					if (tail.length > 0) {
						rawChunkCount++;
						rawSse += tail;
						sseBuffer += tail;
						emit({ kind: "sse_chunk", text: tail, at_ms: nowMs() });
					}
					drainSse(true);
					break;
				}
				const decoded = decoder.decode(read.value, { stream: true });
				if (decoded.length === 0) continue;
				rawChunkCount++;
				rawSse += decoded;
				sseBuffer += decoded;
				emit({ kind: "sse_chunk", text: decoded, at_ms: nowMs() });
				drainSse(false);
			}
			if (reader && stopReading) {
				try {
					await reader.cancel();
				} catch {
					// The server may have already closed the connection after [DONE].
				}
			}
		}
	} catch (error) {
		transportError = error instanceof Error ? error.message : String(error);
	}
	cleanup();
	const duration = Math.round(performance.now() - started);
	if (persistenceError !== null) {
		return {
			status: "fatal_error",
			http_status: response.status,
			duration_ms: duration,
			raw_text: rawSse,
			error: `stream persistence failed: ${persistenceError}`,
			meta: meta("persistence_error", duration),
			raw_sse: rawSse,
		};
	}
	const timedOut = abortReason !== null;
	if (timedOut || transportError !== null) {
		const stopReason: StreamStopReason = timedOut
			? abortReason === "idle_timeout"
				? "idle_timeout"
				: "total_timeout"
			: "transport_error";
		const errorText = timedOut
			? abortReason === "idle_timeout"
				? `idle timeout after ${input.idleTimeoutMs} ms`
				: `total timeout after ${input.totalTimeoutMs} ms`
			: `stream read error: ${transportError}`;
		const completion = buildCompletion(stopReason, duration);
		return {
			status: "transient_error",
			http_status: response.status,
			duration_ms: duration,
			raw_text: rawSse,
			error: errorText,
			completion,
			partial: completion !== null,
			meta: meta(stopReason, duration),
			raw_sse: rawSse,
		};
	}
	if (protocolErrors > 0 && tokenEvents === 0) {
		const completion = buildCompletion("protocol_error", duration);
		cleanup();
		return {
			status: "transient_error",
			http_status: response.status,
			duration_ms: duration,
			raw_text: rawSse,
			error: protocolError ?? "bad streaming response",
			completion,
			partial: completion !== null,
			meta: meta("protocol_error", duration),
			raw_sse: rawSse,
		};
	}
	const missingDone = !doneSeen;
	const missingFinish = !finishSeen;
	const missingTerminalAccounting = !usagePresent && !timingsPresent;
	const partial = missingDone || missingFinish || missingTerminalAccounting || protocolErrors > 0;
	const stopReason: StreamStopReason = doneSeen ? "done" : finishSeen ? "finish_eof" : "eof_no_done";
	const completion = buildCompletion(stopReason, duration) as ParsedCompletion;
	return {
		status: "response",
		http_status: response.status,
		duration_ms: duration,
		completion,
		partial,
		meta: meta(stopReason, duration),
		raw_sse: rawSse,
		...(protocolError !== null ? { error: protocolError } : {}),
	};
}
