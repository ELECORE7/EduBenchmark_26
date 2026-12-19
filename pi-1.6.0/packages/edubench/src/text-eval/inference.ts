/** Frozen controls shared by streaming inference, protocol validation and synthetic preflight. */
import { isPlainObject } from "./normalization.ts";
import type {
	Backend,
	CompletionRequestBody,
	InferenceRuntime,
	ParsedCompletion,
	ThinkingControl,
	ThinkingMode,
} from "./types.ts";

export function parseThinkingControl(raw: string): ThinkingControl {
	if (raw === "enable_thinking" || raw === "thinking" || raw === "reasoning_effort" || raw === "none") return raw;
	throw new Error("--thinking-control must be enable_thinking, thinking, reasoning_effort or none");
}
export function parseBackend(raw: string): Backend {
	if (raw === "llama.cpp" || raw === "vllm" || raw === "sglang" || raw === "openai-compatible") return raw;
	throw new Error("--backend must be llama.cpp, vllm, sglang or openai-compatible");
}

export function inferenceRuntime(timeoutMs: number, options: Partial<InferenceRuntime> = {}): InferenceRuntime {
	return {
		backend: options.backend ?? "llama.cpp",
		quantization: options.quantization ?? null,
		thinking_control: options.thinking_control ?? "enable_thinking",
		queue_timeout_ms: options.queue_timeout_ms ?? Math.min(120000, timeoutMs),
		first_token_timeout_ms: options.first_token_timeout_ms ?? Math.min(120000, timeoutMs),
		context_window: options.context_window ?? null,
		server_slots: options.server_slots ?? null,
		server_args_sha256: options.server_args_sha256 ?? null,
	};
}

/** Validate the persisted wire-format controls, including nullable fields, before a request can be sent. */
export function validateInference(
	value: unknown,
	thinking: ThinkingMode,
	timeoutMs: number,
	concurrency: number,
): void {
	if (!isPlainObject(value) || Object.keys(value).some((key) => !Object.hasOwn(inferenceRuntime(timeoutMs), key)))
		throw new Error("Invalid inference fields");
	parseBackend(String(value.backend));
	parseThinkingControl(String(value.thinking_control));
	if (value.thinking_control === "none" && thinking !== "off")
		throw new Error("Thinking high cannot be requested with --thinking-control none");
	for (const key of ["queue_timeout_ms", "first_token_timeout_ms", "context_window", "server_slots"]) {
		const n = value[key];
		if ((key === "server_slots" || key === "context_window") && n === null) continue;
		if (
			typeof n !== "number" ||
			!Number.isSafeInteger(n) ||
			n <= 0 ||
			n > 2147483647 ||
			(key.endsWith("_ms") && n > timeoutMs)
		)
			throw new Error(`Invalid inference.${key}`);
	}
	if (typeof value.server_slots === "number" && value.server_slots < concurrency)
		throw new Error("Server slots below concurrency");
	if (
		value.server_args_sha256 !== null &&
		(typeof value.server_args_sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.server_args_sha256))
	)
		throw new Error("Invalid server_args_sha256");
	if (
		value.quantization !== null &&
		(typeof value.quantization !== "string" ||
			!value.quantization.trim() ||
			!/^[\w .+/-]{1,80}$/u.test(value.quantization))
	)
		throw new Error("Invalid --quantization");
}

/** Map only supported parameters. Never serialize a false template flag as proof that a backend honored it. */
export function thinkingFields(
	mode: ThinkingMode,
	control: ThinkingControl = "enable_thinking",
): Pick<CompletionRequestBody, "chat_template_kwargs" | "reasoning_effort"> {
	switch (control) {
		case "enable_thinking":
			return { chat_template_kwargs: { enable_thinking: mode === "high" } };
		case "thinking":
			return { chat_template_kwargs: { thinking: mode === "high" } };
		case "reasoning_effort":
			return { reasoning_effort: mode === "high" ? "high" : "none" };
		case "none":
			if (mode !== "off") throw new Error("Thinking high requires a supported control");
			return {};
	}
}

export function thinkingObservation(completion: ParsedCompletion): "reasoning" | "no_visible_reasoning" {
	const details = isPlainObject(completion.usage) ? completion.usage.completion_tokens_details : null;
	const tokens = isPlainObject(details) ? details.reasoning_tokens : null;
	if (
		completion.reasoningContent?.trim() ||
		(typeof tokens === "number" && tokens > 0) ||
		/<think>\s*(?!<\/think>)[^<\s]/iu.test(completion.content)
	)
		return "reasoning";
	return "no_visible_reasoning";
}
