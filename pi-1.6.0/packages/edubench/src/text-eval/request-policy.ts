/** Bound transport retries to non-answers. A local context refusal never changes the question or its seed. */
import { isPlainObject } from "./normalization.ts";
import type {
	CompletionRequestBody,
	ContextBudget,
	RequestIntentEvent,
	RequestResultEvent,
	TextProtocol,
} from "./types.ts";

function rejectionBody(raw: string) {
	try {
		const obj: unknown = JSON.parse(raw);
		if (isPlainObject(obj)) return isPlainObject(obj.error) ? obj.error : obj;
	} catch {
		/* A few gateways return the rejection as plain text. */
	}
	return { message: raw };
}

export function contextRefusal(status: number | null, raw: string | undefined): boolean {
	if (status === 413) return true;
	if (!raw || ![400, 422, 500, 503].includes(status ?? 0)) return false;
	const body = rejectionBody(raw);
	const message = [body.type, body.code, body.message, body.detail]
		.filter((item) => typeof item === "string")
		.join(" ");
	return /(?:context[_ -](?:length|window|size)[_ -](?:exceeded|overflow|limit)|exceed(?:s|ed)?[ _-](?:the[ _-])?context[ _-]size|context[_ -]overflow|prompt[_ -]too[_ -]long|n_ctx.{0,32}(?:exceed|small|limit)|exceed(?:s|ed)? (?:the )?(?:available |maximum )?(?:context|n_ctx)|(?:maximum|max) context length|prompt (?:is )?too long|request (?:exceeds|is too large)|too many (?:input |prompt )?tokens|n_prompt_tokens.*n_ctx|(?:prompt|input).{0,40}(?:longer than |exceeds? |too large for ).{0,30}(?:context|tokens)|上下文.{0,8}(?:超限|过长|超过))/iu.test(
		message,
	);
}

export function budgetFromError(raw: string, protocol: Pick<TextProtocol, "inference">): ContextBudget | null {
	const error = rejectionBody(raw);
	const msg = typeof error.message === "string" ? error.message : "";
	const ctx = Number(
		error.n_ctx ?? error.max_context_length ?? /(?:maximum context length is|n_ctx\s*[:=])\s*(\d+)/iu.exec(msg)?.[1],
	);
	const prompt = Number(
		error.n_prompt_tokens ??
			error.prompt_tokens ??
			error.input_tokens ??
			/(?:prompt (?:contains|has)|n_prompt_tokens\s*[:=])\s*(\d+)/iu.exec(msg)?.[1] ??
			/(\d+) (?:tokens? )?in the messages/iu.exec(msg)?.[1],
	);
	if (!Number.isSafeInteger(ctx) || !Number.isSafeInteger(prompt) || prompt < 1 || ctx <= prompt) return null;
	const limit = Math.min(ctx, protocol.inference?.context_window ?? ctx);
	if (prompt >= limit) return null;
	return { source: "rejection", context_window: limit, prompt_tokens: prompt };
}

export function outputBudget(maxTokens: number, context?: ContextBudget): number {
	return context ? Math.min(maxTokens, context.context_window - context.prompt_tokens) : maxTokens;
}

/** Consult the serving tokenizer only near the limit. Bytes may trigger measurement, never rejection or clipping. */
export async function measurePrompt(
	body: CompletionRequestBody,
	protocol: Pick<TextProtocol, "base_url" | "inference" | "timeout_ms">,
	apiKey: string | null,
): Promise<ContextBudget | undefined> {
	const runtime = protocol.inference;
	const limit = runtime?.context_window;
	if (
		runtime?.backend !== "llama.cpp" ||
		!limit ||
		limit - body.max_tokens > Buffer.byteLength(JSON.stringify(body.messages)) + 512
	)
		return;
	const root = protocol.base_url.replace(/\/v1\/?$/u, "").replace(/\/$/u, "");
	const signal = AbortSignal.timeout(Math.min(10000, protocol.timeout_ms));
	const query = async (path: string, input: unknown): Promise<unknown> => {
		const response = await fetch(root + path, {
			method: "POST",
			body: JSON.stringify(input),
			redirect: "manual",
			signal,
			headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
		});
		if (!response.ok) {
			await response.body?.cancel();
			return null;
		}
		return response.json();
	};
	try {
		const rendered = await query("/apply-template", {
			messages: body.messages,
			chat_template_kwargs: body.chat_template_kwargs,
			reasoning_effort: body.reasoning_effort,
		});
		if (!isPlainObject(rendered) || typeof rendered.prompt !== "string" || !rendered.prompt) return;
		const result = await query("/tokenize", { content: rendered.prompt, add_special: true, parse_special: true });
		if (
			!isPlainObject(result) ||
			!Array.isArray(result.tokens) ||
			!result.tokens.length ||
			!result.tokens.every(Number.isInteger)
		)
			return;
		// The chat endpoint is authoritative when a count says the entire prompt cannot fit.
		if (result.tokens.length >= limit) return;
		return { source: "tokenizer", context_window: limit, prompt_tokens: result.tokens.length };
	} catch {
		return;
	}
}

export type RetryPlan = {
	readonly previous: RequestIntentEvent;
	readonly budget?: ContextBudget;
	readonly waitMs: number;
};

/** No retry of a response, including partial answers, knowledge errors or model abstentions. */
export function retryPlan(
	protocol: TextProtocol,
	previous: RequestIntentEvent,
	result: RequestResultEvent,
): RetryPlan | null {
	if (
		!protocol.inference ||
		previous.base_phase !== "a_solve" ||
		previous.attempt_no >= protocol.max_requests_per_question ||
		result.status === "response" ||
		result.status === "fatal_error"
	)
		return null;
	if (contextRefusal(result.http_status, result.raw_text)) {
		const budget = budgetFromError(result.raw_text ?? "", protocol);
		if (!budget || outputBudget(previous.request.max_tokens, budget) >= previous.request.max_tokens) return null;
		return { previous, budget, waitMs: 0 };
	}
	if (
		result.status === "http_error" &&
		result.http_status !== 408 &&
		result.http_status !== 429 &&
		(result.http_status ?? 0) < 500
	)
		return null;
	if (result.status === "bad_response" && result.raw_text?.trim()) {
		const meta = isPlainObject(result.stream_meta) ? result.stream_meta : null;
		// Role-only heartbeats before a deadline are not a model answer. Never retry damaged answer frames.
		if (
			!meta ||
			meta.token_events !== 0 ||
			meta.protocol_errors !== 0 ||
			!["first_token_timeout", "total_timeout", "transport_error"].includes(String(meta.stop_reason))
		)
			return null;
	}
	const delay = Math.min(4000, protocol.retry_backoff_ms * 2 ** (previous.attempt_no - 1));
	return {
		previous,
		budget: previous.context_budget,
		waitMs: Math.max(delay, Math.min(60000, result.retry_after_ms ?? 0)),
	};
}
