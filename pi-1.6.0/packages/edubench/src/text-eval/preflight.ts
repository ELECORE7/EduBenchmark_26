/** Synthetic capability probes. Uses the production A/B bodies without reading a question bank or a scoring key. */
import { callCompletionStream } from "./client.ts";
import { thinkingObservation, validateInference } from "./inference.ts";
import { isPlainObject } from "./normalization.ts";
import { deriveSeed, requestSha256 } from "./prompts.ts";
import { buildAPromptMessages, buildPhaseBMessages, buildV2ARequestBody, buildV2BRequestBody } from "./prompts-v2.ts";
import { parsePhaseBSubmission, phaseBCandidateOf } from "./recovery-v8.ts";
import { analyzeCompletionV15, verifyTranscription } from "./recovery-v12.ts";
import { budgetFromError, contextRefusal, measurePrompt, outputBudget } from "./request-policy.ts";
import type {
	BlindQuestion,
	CompletionRequestBody,
	DecodingConfig,
	InferenceRuntime,
	ParsedCompletion,
	PhaseBMode,
	ThinkingMode,
} from "./types.ts";

const common = { school_stage: "synthetic", grade: null, subject: "预检" };
const probes: readonly BlindQuestion[] = [
	{
		...common,
		id: "probe-single",
		question_type: "single_choice",
		question: "请指出哪个选项的文字是蓝色。",
		choices: { A: "蓝色", B: "圆形" },
	},
	{
		...common,
		id: "probe-multi",
		question_type: "multiple_choice",
		question: "选出所有表示颜色的词。",
		choices: { A: "蓝色", B: "圆形", C: "红色" },
	},
	{
		...common,
		id: "probe-fill",
		question_type: "fill_blank",
		question: "请抄写 7 和 13，依次填入 ____ 和 ____。",
		choices: {},
	},
];

type ProbeOptions = {
	readonly model_id: string;
	readonly thinking: ThinkingMode;
	readonly inference: InferenceRuntime;
	readonly decoding: DecodingConfig;
	readonly baseUrl: string;
	readonly apiKey: string | null;
	readonly phaseBMode: PhaseBMode;
	readonly idleTimeoutMs: number;
	readonly timeoutMs: number;
	readonly count?: number;
};

async function probe(body: CompletionRequestBody, options: ProbeOptions) {
	const budget = await measurePrompt(
		body,
		{ inference: options.inference, timeout_ms: options.timeoutMs, base_url: options.baseUrl },
		options.apiKey,
	);
	let wire = { ...body, max_tokens: outputBudget(body.max_tokens, budget) };
	const send = () =>
		callCompletionStream({
			baseUrl: options.baseUrl,
			apiKey: options.apiKey,
			body: wire,
			queueTimeoutMs: options.inference.queue_timeout_ms,
			firstTokenTimeoutMs: options.inference.first_token_timeout_ms,
			idleTimeoutMs: options.idleTimeoutMs,
			totalTimeoutMs: options.timeoutMs,
		});
	let result = await send();
	if (result.status !== "response" && result.raw_text && contextRefusal(result.http_status, result.raw_text)) {
		const adjusted = budgetFromError(result.raw_text, options);
		if (adjusted && outputBudget(wire.max_tokens, adjusted) < wire.max_tokens) {
			wire = { ...wire, max_tokens: outputBudget(wire.max_tokens, adjusted) };
			result = await send();
		}
	}
	if (result.status !== "response" || result.partial || !["stop", "length"].includes(result.completion.finishReason)) {
		throw new Error(
			"Streaming preflight failed (HTTP " +
				String(result.http_status) +
				", " +
				result.meta.stop_reason +
				", finish=" +
				String(result.meta.finish_reason) +
				")",
		);
	}
	const completion = result.completion;
	const raw = completion.raw;
	if (isPlainObject(raw) && typeof raw.model === "string" && raw.model !== body.model)
		throw new Error("Preflight returned a model ID different from the requested deployment");
	const observation = thinkingObservation(completion);
	return {
		completion,
		evidence: {
			request_sha256: requestSha256(wire),
			requested_max_tokens: body.max_tokens,
			effective_max_tokens: wire.max_tokens,
			requested_model: body.model,
			reported_model: isPlainObject(raw) && typeof raw.model === "string" ? raw.model : null,
			fingerprint: completion.systemFingerprint,
			thinking_observation: observation,
			stream: result.meta,
		},
	};
}

/** Require protocol evidence, not a correct solution to the synthetic question. */
export async function preflight(options: ProbeOptions) {
	validateInference(options.inference, options.thinking, options.timeoutMs, 1);
	const control = options.inference.thinking_control;
	const attempts = [];
	const count = options.count ?? probes.length;
	if (!Number.isInteger(count) || count < 1 || count > 32) throw new Error("Invalid preflight probe count");
	for (let index = 0; index < count; index++) {
		const q = probes[index % probes.length];
		const request = buildV2ARequestBody({
			model_id: options.model_id,
			thinking: options.thinking,
			decoding: options.decoding,
			control,
			backend: options.inference.backend,
			messages: buildAPromptMessages(q),
			seed: deriveSeed(q.id),
		});
		const { completion, evidence } = await probe(request, options);
		if (completion.toolCalls.length || (!completion.content.trim() && !completion.reasoningContent?.trim()))
			throw new Error("Preflight did not produce a usable text stream");
		attempts.push({
			...evidence,
			question_type: q.question_type,
			recovery: analyzeCompletionV15(q, completion).status,
		});
	}
	const thinkingSeen = attempts.some((item) => item.thinking_observation === "reasoning");
	if ((options.thinking === "high") !== thinkingSeen)
		throw new Error(
			"Thinking control mismatch: requested " +
				options.thinking +
				", reasoning evidence " +
				thinkingSeen +
				". Check template, backend and --thinking-control.",
		);
	if (!attempts.some((item) => item.stream.finish_reason === "stop"))
		throw new Error("All synthetic probes reached a length limit; verify the context and generation budget.");
	if (!attempts.some((item) => item.stream.content_chars > 0))
		throw new Error("No visible answer in preflight. Check template or generation budget.");
	let phaseB = null;
	if (options.phaseBMode !== "off") {
		const q = probes[2];
		const phaseA: ParsedCompletion = {
			content: "最终两个空分别是 30 和 42。",
			toolCalls: [],
			reasoningContent: null,
			usage: null,
			systemFingerprint: null,
			finishReason: "stop",
			raw: null,
		};
		const dOutcome = analyzeCompletionV15(q, phaseA);
		const candidate = phaseBCandidateOf(dOutcome);
		if (!candidate) throw new Error("Internal transcription fixture lost its candidate");
		const body = buildV2BRequestBody({
			model_id: options.model_id,
			control,
			backend: options.inference.backend,
			question: q,
			seed: deriveSeed(q.id),
			messages: buildPhaseBMessages({ question: q, phaseA, candidate }),
		});
		const { completion, evidence } = await probe(body, options);
		const submission = parsePhaseBSubmission(q, completion.content);
		const verified = verifyTranscription({ question: q, phaseA, dOutcome, submission, phaseB: completion });
		if (
			completion.toolCalls.length ||
			completion.finishReason !== "stop" ||
			evidence.thinking_observation === "reasoning" ||
			submission.kind === "invalid"
		) {
			throw new Error(
				"Preflight Phase B needs a complete, thinking-off schema response. Check deployment or select --phase-b-mode off for this run.",
			);
		}
		phaseB = { ...evidence, transcription: verified.status };
	}
	return {
		protocol: "text-collect-v2",
		thinking: options.thinking,
		control,
		thinking_observed: thinkingSeen,
		attempts,
		phase_b: phaseB,
	};
}
