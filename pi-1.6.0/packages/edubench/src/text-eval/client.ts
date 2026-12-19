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
	| "queue_timeout"
	| "first_token_timeout"
	| "idle_timeout"
	| "total_timeout"
	| "transport_error"
	| "protocol_error"
	| "persistence_error"
	| "http_error"
	| "fatal_error";

export type StreamMeta = {
	readonly ttft_ms: number | null;
	readonly response_headers_ms: number | null;
	readonly queue_timeout_ms: number;
	readonly first_token_timeout_ms: number;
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
	readonly queueTimeoutMs?: number;
	readonly firstTokenTimeoutMs?: number;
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
			readonly retryAfterMs?: number;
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

type DecoderOptions = {
	readonly model: string;
	readonly idleTimeoutMs: number;
	readonly queueTimeoutMs?: number;
	readonly firstTokenTimeoutMs?: number;
	readonly totalTimeoutMs: number;
};

/** Shared live/replay SSE decoder. A complete raw frame is authoritative even if its derived events were never saved. */
function createStreamDecoder(input: DecoderOptions, emit: (event: StreamChunkEvent) => void, onToken: () => void) {
	let headersAt: number | null = null;
	let elapsed = 0;
	const nowMs = () => elapsed;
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
	let protocolError: string | null = null;
	let rawSse = "";
	const toolCalls = new Map<number, ToolCallAccumulator>();

	const recordToken = (
		channel: "reasoning_content" | "content" | "tool_calls",
		delta: string,
		index: number | null,
	): void => {
		const at = nowMs();
		const atMs = at;
		if (firstTokenAt === null) firstTokenAt = at;
		if (lastTokenAt !== null) {
			const gap = Math.round(at - lastTokenAt);
			maxTokenGapMs = maxTokenGapMs === null ? gap : Math.max(maxTokenGapMs, gap);
		}
		lastTokenAt = at;
		tokenEvents++;
		onToken();
		emit({ kind: "token", channel, delta, index, at_ms: atMs });
	};
	const meta = (stopReason: StreamStopReason, durationMs: number): StreamMeta => ({
		ttft_ms: firstTokenAt,
		duration_ms: durationMs,
		response_headers_ms: headersAt,
		queue_timeout_ms: input.queueTimeoutMs ?? input.totalTimeoutMs,
		first_token_timeout_ms: input.firstTokenTimeoutMs ?? input.totalTimeoutMs,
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
		idle_timed_out: stopReason === "idle_timeout",
		total_timed_out: stopReason === "total_timeout",
		protocol_errors: protocolErrors,
		max_token_gap_ms: maxTokenGapMs,
		last_token_at_ms: lastTokenAt,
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
				id: responseId,
				object: "chat.completion",
				created,
				model,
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
		if (dataLines.length === 0) {
			if (block.split(/\r?\n/u).some((line) => line.trim() && !/^(?::|event:|id:|retry:)/u.test(line))) {
				protocolErrors++;
				protocolError = "unrecognized SSE block";
			}
			return;
		}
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
		if (
			(typeof payload.id === "string" && responseId && payload.id !== responseId) ||
			(typeof payload.model === "string" && model && payload.model !== model)
		) {
			protocolErrors++;
			protocolError = "stream response identity changed";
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
			// Accounting is optional and independent of the completion envelope.
			timingsPresent = true;
			timingsValue = payload.timings;
		}
		if (payload.error !== undefined && payload.error !== null) {
			protocolErrors++;
			protocolError = "provider error in SSE";
			return;
		}
		const choices = payload.choices;
		if (choices !== undefined && !Array.isArray(choices)) {
			protocolErrors++;
			protocolError = "invalid choices envelope";
			return;
		}
		if (!Array.isArray(choices) || choices.length === 0) return;
		const choice = choices[0];
		if (!isPlainObject(choice) || choices.length !== 1 || (choice.index !== undefined && choice.index !== 0)) {
			protocolErrors++;
			protocolError = "invalid or ambiguous choice in SSE";
			return;
		}
		const deltaFields = isPlainObject(choice.delta)
			? choice.delta
			: isPlainObject(choice.message)
				? choice.message
				: null;
		if (
			finishSeen &&
			(choice.finish_reason ||
				deltaFields?.content ||
				deltaFields?.reasoning ||
				deltaFields?.reasoning_content ||
				deltaFields?.tool_calls)
		) {
			protocolErrors++;
			protocolError = "data after finish_reason";
			return;
		}
		if (
			deltaFields &&
			["content", "reasoning", "reasoning_content"].some(
				(k) => deltaFields[k] != null && typeof deltaFields[k] !== "string",
			)
		) {
			protocolErrors++;
			protocolError = "unsupported delta content";
			return;
		}
		if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
			finishSeen = true;
			finishReason = choice.finish_reason;
			emit({ kind: "finish", finish_reason: choice.finish_reason, at_ms: nowMs() });
		}
		const delta = deltaFields;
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
				const stateExisted = toolCalls.has(index);
				const state = ensureToolState(index);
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

	return {
		headers(at: number) {
			headersAt = at;
		},
		push(text: string, at: number) {
			elapsed = at;
			rawChunkCount++;
			rawSse += text;
			sseBuffer += text;
			emit({ kind: "sse_chunk", text, at_ms: at });
			drainSse(false);
		},
		eof() {
			drainSse(true);
		},
		get done() {
			return doneSeen;
		},
		get raw() {
			return rawSse;
		},
		meta,
		finish(duration: number, interruption?: StreamStopReason) {
			const reason = interruption ?? (doneSeen ? "done" : finishSeen ? "finish_eof" : "eof_no_done");
			if (!doneSeen && sseBuffer.trim().length > 0) {
				protocolErrors++;
				protocolError = "unfinished SSE frame";
			}
			const partial = !finishSeen || !doneSeen || protocolErrors > 0 || !!interruption;
			const completion = buildCompletion(reason, duration);
			return { completion, partial, meta: meta(reason, duration), error: protocolError };
		},
	};
}

/** Replay raw SSE without a provider call. Never promote a derived token log over its source. */
export function replayStream(input: DecoderOptions, records: readonly unknown[]) {
	const decoder = createStreamDecoder(
		input,
		() => {},
		() => {},
	);
	let at = 0;
	const chunks = records
		.map((entry) => (isPlainObject(entry) && isPlainObject(entry.record) ? entry.record : entry))
		.filter(isPlainObject);
	const raw = chunks.some((chunk) => chunk.kind === "sse_chunk");
	for (const record of chunks) {
		if (typeof record.at_ms === "number") at = Math.max(at, record.at_ms);
		if (raw) {
			if (record.kind === "sse_chunk" && typeof record.text === "string" && !decoder.done)
				decoder.push(record.text, at);
			continue;
		}
		// Legacy semantic-only files lack the wire envelope. Require both finish and done, in order.
		if (
			record.kind === "token" &&
			typeof record.delta === "string" &&
			(record.channel === "content" || record.channel === "reasoning_content")
		) {
			decoder.push(`data: ${JSON.stringify({ choices: [{ delta: { [record.channel]: record.delta } }] })}\n\n`, at);
		} else if (record.kind === "finish" && typeof record.finish_reason === "string") {
			decoder.push(
				`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: record.finish_reason }] })}\n\n`,
				at,
			);
		} else if (record.kind === "usage") {
			decoder.push(`data: ${JSON.stringify({ usage: record.usage })}\n\n`, at);
		} else if (record.kind === "done") decoder.push("data: [DONE]\n\n", at);
		else decoder.push("data: invalid\n\n", at);
	}
	if (!records.length) return null;
	const decoded = decoder.finish(at);
	if (!decoded.completion || (!decoded.meta.token_events && !decoded.meta.finish_reason)) return null;
	const meta = { ...decoded.meta, recovered_from_stream: true, stream_records: records.length, raw_frames: raw };
	const data = decoded.completion.raw;
	const completion = { ...decoded.completion, raw: { ...(isPlainObject(data) ? data : {}), _stream: meta } };
	return { completion, partial: decoded.partial, meta };
}

/** One physical request. Headers bound connection/queue wait; only real deltas arm the generation idle timer. */
export async function callCompletionStream(input: StreamingCallInput): Promise<StreamingCallResult> {
	const started = performance.now();
	const elapsed = () => Math.round(performance.now() - started);
	const controller = new AbortController();
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let timeout: StreamStopReason | undefined;
	let diskError: string | null = null;
	const abort = (reason: StreamStopReason) => {
		if (controller.signal.aborted) return;
		timeout = reason;
		controller.abort();
	};
	const arm = (reason: StreamStopReason, ms: number) => {
		clearTimeout(deadline);
		deadline = setTimeout(() => abort(reason), ms);
	};
	const total = setTimeout(() => abort("total_timeout"), input.totalTimeoutMs);
	arm("queue_timeout", input.queueTimeoutMs ?? input.totalTimeoutMs);
	const decoder = createStreamDecoder(
		{ ...input, model: input.body.model },
		(event) => {
			try {
				input.onChunk?.(event);
			} catch (error) {
				diskError = error instanceof Error ? error.message : String(error);
				controller.abort();
				throw error;
			}
		},
		() => arm("idle_timeout", input.idleTimeoutMs),
	);
	const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
	if (input.apiKey) headers.authorization = `Bearer ${input.apiKey}`;
	let response: Response | undefined;
	try {
		response = await fetch(completionUrl(input.baseUrl), {
			method: "POST",
			headers,
			body: JSON.stringify(input.body),
			redirect: "manual",
			signal: controller.signal,
		});
		decoder.headers(elapsed());
		arm("first_token_timeout", input.firstTokenTimeoutMs ?? input.totalTimeoutMs);
		if (response.status !== 200) {
			const status = response.status;
			const raw = await response.text().catch(() => null);
			const duration_ms = elapsed();
			const error = `HTTP ${status}${raw === null ? " (response body unreadable)" : ""}`;
			const base = { http_status: status, duration_ms, error, raw_sse: raw ?? "" };
			if (status === 408 || status === 429 || status >= 500) {
				const retryAfter = response.headers.get("retry-after");
				const wait =
					retryAfter === null
						? 0
						: /^\d+$/u.test(retryAfter)
							? Number(retryAfter) * 1000
							: Date.parse(retryAfter) - Date.now();
				return {
					...(Number.isFinite(wait) && wait > 0 ? { retryAfterMs: Math.min(wait, 60000) } : {}),
					...base,
					status: "transient_error",
					raw_text: raw,
					completion: null,
					partial: false,
					meta: decoder.meta("http_error", duration_ms),
				};
			}
			return { ...base, status: "fatal_error", raw_text: raw ?? "", meta: decoder.meta("fatal_error", duration_ms) };
		}
		if (!response.body) throw new Error("no streaming response body");
		const reader = response.body.getReader();
		const utf8 = new TextDecoder("utf-8");
		while (!decoder.done) {
			const chunk = await reader.read();
			const text = utf8.decode(chunk.value, { stream: !chunk.done });
			if (text) decoder.push(text, elapsed());
			if (chunk.done) {
				decoder.eof();
				break;
			}
		}
		if (decoder.done) await reader.cancel().catch(() => {});
		const duration_ms = elapsed();
		const { completion, partial, meta, error } = decoder.finish(duration_ms);
		if (!completion || (!meta.token_events && (!meta.finish_reason || meta.protocol_errors))) {
			return {
				status: "transient_error",
				http_status: 200,
				duration_ms,
				raw_sse: decoder.raw,
				raw_text: decoder.raw,
				error: error ?? "no usable SSE frames",
				completion: null,
				partial: false,
				meta: decoder.meta("protocol_error", duration_ms),
			};
		}
		return {
			status: "response",
			http_status: 200,
			duration_ms,
			completion,
			partial,
			meta,
			raw_sse: decoder.raw,
			...(error ? { error } : {}),
		};
	} catch (error) {
		const duration_ms = elapsed();
		if (diskError !== null) {
			return {
				status: "fatal_error",
				http_status: 200,
				duration_ms,
				raw_sse: decoder.raw,
				raw_text: decoder.raw,
				error: `stream persistence failed: ${diskError}`,
				meta: decoder.meta("persistence_error", duration_ms),
			};
		}
		const cause = timeout ?? "transport_error";
		const { completion, meta } = decoder.finish(duration_ms, cause);
		return {
			status: "transient_error",
			http_status: response?.status ?? null,
			duration_ms,
			raw_sse: decoder.raw,
			raw_text: decoder.raw || null,
			error: timeout
				? `${String(timeout).replaceAll("_", " ")} after ${duration_ms} ms`
				: `stream transport error: ${error instanceof Error ? error.message : String(error)}`,
			completion,
			partial: completion !== null,
			meta,
		};
	} finally {
		clearTimeout(deadline);
		clearTimeout(total);
	}
}
