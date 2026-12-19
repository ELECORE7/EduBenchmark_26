import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parseBlindDataset } from "../src/text-eval/blind.ts";
import { runTextCommand } from "../src/text-eval/cli.ts";
import { callCompletionStream, type StreamChunkEvent } from "../src/text-eval/client.ts";
import { comparePredictionDocuments, comparePredictionFiles } from "../src/text-eval/compare.ts";
import { sha256Hex } from "../src/text-eval/normalization.ts";
import { deriveSeed, requestSha256 } from "../src/text-eval/prompts.ts";
import {
	buildAPromptMessages,
	buildPhaseBMessages,
	buildV2ARequestBody,
	PHASE_B_SYSTEM,
	PROMPT_VERSION_V2,
	phaseBModeOf,
	phaseBResponseSchema,
	RECOVERY_VERSION_V2,
} from "../src/text-eval/prompts-v2.ts";
import { analyzeCompletion } from "../src/text-eval/recovery.ts";
import {
	analyzeCompletionV8,
	analyzeCompletionV9,
	analyzeCompletionV10,
	analyzeCompletionV11,
	parsePhaseBSubmission,
	phaseBCandidateOf,
	RECOVERY_VERSION_V10,
	RECOVERY_VERSION_V11,
	verifyPhaseBSubmission,
} from "../src/text-eval/recovery-v8.ts";
import { runTextBatch } from "../src/text-eval/run.ts";
import { runQuestionV2 } from "../src/text-eval/run-v2.ts";
import { scoreTextRun } from "../src/text-eval/score.ts";
import {
	buildProtocol,
	createTextRun,
	RunStore,
	sealTextRun,
	validateProtocol,
	verifySealReceipt,
	verifyTextRunSeal,
} from "../src/text-eval/storage.ts";
import type { BlindQuestion, RequestIntentEvent, RequestResultEvent, TextProtocol } from "../src/text-eval/types.ts";
import {
	completionOf,
	fillQuestion,
	goldRecord,
	goldText,
	parsedCompletion,
	startMockServer,
} from "./text-fixtures.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	while (cleanup.length > 0) {
		const fn = cleanup.pop();
		if (fn) await fn();
	}
});

function sse(obj: unknown): string {
	return `data: ${JSON.stringify(obj)}\n\n`;
}

function completionChunk(delta: Record<string, unknown>, finish: string | null = null): Record<string, unknown> {
	return {
		id: "chatcmpl-v2",
		object: "chat.completion.chunk",
		created: 1,
		model: "test-model",
		system_fingerprint: "b11669-fixture",
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
}

function sseBody(input: {
	readonly content?: string;
	readonly reasoningContent?: string;
	readonly finishReason?: string;
	readonly includeDone?: boolean;
	readonly includeUsage?: boolean;
	readonly includeTimings?: boolean;
	readonly toolCalls?: readonly Record<string, unknown>[];
	readonly splitContent?: boolean;
}): string {
	let body = "";
	const reasoning = input.reasoningContent ?? "";
	if (reasoning.length > 0) {
		const mid = Math.floor(reasoning.length / 2);
		body += sse(completionChunk({ role: "assistant", reasoning_content: reasoning.slice(0, mid) }));
		body += sse(completionChunk({ reasoning_content: reasoning.slice(mid) }));
	} else {
		body += sse(completionChunk({ role: "assistant" }));
	}
	const content = input.content ?? "";
	if (content.length > 0) {
		if (input.splitContent) {
			const mid = Math.floor(content.length / 2);
			body += sse(completionChunk({ content: content.slice(0, mid) }));
			body += sse(completionChunk({ content: content.slice(mid) }));
		} else {
			body += sse(completionChunk({ content }));
		}
	}
	for (const [index, toolCall] of (input.toolCalls ?? []).entries()) {
		const fn = (toolCall.function as Record<string, unknown> | undefined) ?? {};
		body += sse(
			completionChunk({
				tool_calls: [
					{
						index,
						id: toolCall.id ?? `call_${index}`,
						type: "function",
						function: { name: fn.name ?? "", arguments: fn.arguments ?? "" },
					},
				],
			}),
		);
	}
	const finalChunk = completionChunk({}, input.finishReason ?? "stop") as Record<string, unknown>;
	if (input.includeUsage !== false) {
		finalChunk.usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
	}
	if (input.includeTimings === true) {
		finalChunk.timings = { prompt_n: 10, predicted_n: 5, predicted_per_second: 60 };
	}
	body += sse(finalChunk);
	if (input.includeDone !== false) body += "data: [DONE]\n\n";
	return body;
}

type Captured = {
	readonly index: number;
	readonly body: Record<string, unknown>;
	readonly rawBody: string;
};

async function startStreamingServer(
	handler: (input: {
		readonly req: IncomingMessage;
		readonly res: ServerResponse;
		readonly body: Record<string, unknown>;
		readonly index: number;
	}) => Promise<void> | void,
): Promise<{
	readonly baseUrl: string;
	readonly requests: Captured[];
	readonly close: () => Promise<void>;
}> {
	const requests: Captured[] = [];
	const server = createServer((req, res) => {
		void (async () => {
			let raw = "";
			req.setEncoding("utf8");
			for await (const chunk of req) raw += chunk;
			let body: Record<string, unknown> = {};
			try {
				body = JSON.parse(raw) as Record<string, unknown>;
			} catch {
				body = {};
			}
			const captured: Captured = { index: requests.length, body, rawBody: raw };
			requests.push(captured);
			try {
				await handler({ req, res, body, index: captured.index });
			} catch {
				if (!res.headersSent) res.writeHead(500, { "content-type": "application/json", connection: "close" });
				if (!res.writableEnded) res.end(JSON.stringify({ error: "fixture" }));
			}
		})();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.removeListener("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no server address");
	const close = async (): Promise<void> => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	};
	cleanup.push(close);
	return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests, close };
}

async function startSseReplyServer(input: {
	readonly reply: (body: Record<string, unknown>, index: number) => string;
}): Promise<{ readonly baseUrl: string; readonly requests: Captured[] }> {
	const server = await startStreamingServer(({ res, body, index }) => {
		res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
		res.end(input.reply(body, index));
	});
	return { baseUrl: server.baseUrl, requests: server.requests };
}

function v2Protocol(input: {
	readonly baseUrl: string;
	readonly thinking?: "off" | "high";
	readonly split?: "dev" | "test" | "train";
	readonly blindSha: string;
	readonly count: number;
	readonly phaseBEnabled?: boolean;
	readonly phaseBMode?: "off" | "shadow" | "active";
	readonly idleTimeoutMs?: number;
	readonly timeoutMs?: number;
	readonly modelVersion?: string;
	readonly modelSha256?: string | null;
	readonly chatTemplateSha256?: string | null;
	readonly serverPropsSha256?: string | null;
	readonly backendBuild?: string | null;
	readonly runId?: string;
}): TextProtocol {
	return buildProtocol({
		runId: input.runId ?? "20261219T000000Z-v2test01",
		split: input.split ?? "dev",
		modelId: "test-model",
		modelVersion: input.modelVersion ?? "test-v1",
		datasetVersion: "blind-v2-test",
		datasetSha256: input.blindSha,
		datasetCount: input.count,
		thinking: input.thinking ?? "off",
		decoding: {
			temperature: 0.2,
			top_p: 0.95,
			top_k: 40,
			min_p: 0.05,
			presence_penalty: 0,
			max_tokens: 512,
			seed_mode: "sha256-id-v1",
		},
		concurrency: 1,
		backendBuild: input.backendBuild ?? null,
		baseUrl: input.baseUrl,
		retryBackoffMs: 0,
		timeoutMs: input.timeoutMs ?? 5000,
		codeCommit: null,
		modelSha256: input.modelSha256 ?? null,
		chatTemplateSha256: input.chatTemplateSha256 ?? null,
		serverPropsSha256: input.serverPropsSha256 ?? null,
		collectionProtocol: "text-collect-v2",
		phaseBEnabled: input.phaseBEnabled ?? true,
		phaseBMode: input.phaseBMode ?? (input.phaseBEnabled === false ? "off" : "active"),
		phaseBMaxTokens: 64,
		idleTimeoutMs: input.idleTimeoutMs ?? 1000,
	});
}

async function makeV2Run(input: {
	readonly questions: readonly BlindQuestion[];
	readonly baseUrl: string;
	readonly thinking?: "off" | "high";
	readonly phaseBEnabled?: boolean;
	readonly phaseBMode?: "off" | "shadow" | "active";
	readonly idleTimeoutMs?: number;
	readonly timeoutMs?: number;
}) {
	const root = await mkdtemp(join(tmpdir(), "edubench-v2-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const blind = parseBlindDataset(JSON.stringify(input.questions), { split: "dev" });
	const protocol = v2Protocol({
		baseUrl: input.baseUrl,
		thinking: input.thinking ?? "off",
		blindSha: blind.sha256,
		count: blind.questions.length,
		phaseBEnabled: input.phaseBEnabled ?? input.phaseBMode !== "off",
		phaseBMode: input.phaseBMode ?? (input.phaseBEnabled === false ? "off" : "active"),
		idleTimeoutMs: input.idleTimeoutMs ?? 1000,
		timeoutMs: input.timeoutMs ?? 5000,
	});
	const runDir = await createTextRun({ outputRoot: root, protocol, blind });
	const store = await RunStore.open(runDir, { repairTail: true });
	return { root, blind, protocol, runDir, store };
}

function makeRecoveryQuestion(type: "single" | "multiple" | "fill"): BlindQuestion {
	if (type === "single") {
		return {
			id: "v8-single",
			question_type: "single_choice",
			question: "下列关于古代制度变迁的说法，正确的一项是（ ）",
			choices: { A: "禅让制", B: "王位世袭制", C: "郡县制", D: "中央集权制" },
			school_stage: "高中",
			grade: 10,
			subject: "历史",
		};
	}
	if (type === "multiple") {
		return {
			id: "v8-multi",
			question_type: "multiple_choice",
			question: "下列各项中，属于正确结论的有（ ）",
			choices: { A: "甲", B: "乙", C: "丙", D: "丁" },
			school_stage: "高中",
			grade: 10,
			subject: "数学",
		};
	}
	return {
		id: "v8-fill",
		question_type: "fill_blank",
		question: "半径为 R 的球内接正三棱柱侧面积最大值为 ______．",
		choices: {},
		school_stage: "高中",
		grade: 10,
		subject: "数学",
	};
}

describe("text-recover-v8 deterministic D patterns (8 external blind sample shapes)", () => {
	test("explanation marker + valid FINAL_ANSWER does not conflict and preserves valid final", () => {
		const q = makeRecoveryQuestion("single");
		const content =
			'分析：\n- **禅让制**（A）属于公天下。\n- **王位世袭制**（B）标志着家天下。\n\n正确答案：**王位世袭制** 标志着“公天下”向“家天下”的转变。\n\n**FINAL_ANSWER: ["B"]**';
		const out = analyzeCompletionV8(q, parsedCompletion({ content }));
		expect(out).toMatchObject({ status: "valid", prediction: ["B"] });
	});

	test("cross-line cue with bold key and labelled option full text", () => {
		const q = makeRecoveryQuestion("single");
		const cross = analyzeCompletionV8(
			q,
			parsedCompletion({ content: "计算可得 9.87 在 9 和 10 之间，因此答案是：\n\n**B**" }),
		);
		expect(cross).toMatchObject({ status: "valid", prediction: ["B"] });
		const derivative = analyzeCompletionV8(
			{
				...q,
				question: "导数定义中，自变量 x 的增量 Δx（ ）",
				choices: { A: "大于0", B: "小于0", C: "等于0", D: "不等于0" },
			},
			parsedCompletion({
				content: "导数定义分母不能为零，因此 Δx 不为零。\n\n故正确答案为：\nD. 不等于0",
			}),
		);
		expect(derivative).toMatchObject({ status: "valid", prediction: ["D"] });
	});

	test("valid tool call with empty final heading; fill numeric values preserved losslessly", () => {
		const fill = makeRecoveryQuestion("fill");
		const toolOut = analyzeCompletionV8(
			fill,
			parsedCompletion({
				content: "推导完成。\n\n## 最终答案\n\n",
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "submit_answer", arguments: JSON.stringify({ prediction: ["√6R²"] }) },
					},
				],
			}),
		);
		expect(toolOut).toMatchObject({ status: "valid", prediction: ["√6R²"], channel: "tool" });
		const numeric = analyzeCompletionV8(fill, parsedCompletion({ content: "最终答案：\nFINAL_ANSWER: [1.20]" }));
		expect(numeric).toMatchObject({ status: "valid", prediction: ["1.20"] });
	});

	test("option full-text display normalization handles TeX/Unicode subscripts and trailing punctuation", () => {
		const q: BlindQuestion = {
			...makeRecoveryQuestion("single"),
			id: "v8-chem",
			question: "下列氯化物中，既能由金属和氯气直接化合制得，又能由金属和盐酸反应制得的是",
			choices: { A: "CuCl_{2}", B: "FeCl_{2}", C: "MgCl_{2}", D: "FeCl_{3}" },
		};
		const out = analyzeCompletionV8(q, parsedCompletion({ content: "因此该物质是氯化镁。\n\n**答案：** C. MgCl₂" }));
		expect(out).toMatchObject({ status: "valid", prediction: ["C"] });
		const punctuation: BlindQuestion = {
			...q,
			id: "v8-punct",
			question: "数列问题，下列选项中正确的是（ ）",
			choices: {
				A: "①是真命题，②是真命题；",
				B: "①是真命题，②是假命题；",
				C: "①是假命题，②是真命题；",
				D: "①是假命题，②是假命题．",
			},
		};
		const punk = analyzeCompletionV8(
			punctuation,
			parsedCompletion({
				content:
					'根据分析，①和②都是假命题。\n\n正确答案是：**D. ①是假命题，②是假命题**。\n\n```\nFINAL_ANSWER: ["D"]\n```',
			}),
		);
		expect(punk).toMatchObject({ status: "valid", prediction: ["D"] });
		// A genuinely mismatched option text still rejects instead of trusting the label.
		const mismatch = analyzeCompletionV8(q, parsedCompletion({ content: "答案： C. NaOH" }));
		expect(mismatch).toMatchObject({ status: "invalid_format" });
	});

	test("numeric JSON element maps losslessly to option text; High empty content reasoning conclusion", () => {
		const q: BlindQuestion = {
			...makeRecoveryQuestion("single"),
			id: "v8-num",
			question: "求值题（ ）",
			choices: { A: "(1- 2 )20", B: "0", C: "-1", D: "1" },
		};
		const numeric = analyzeCompletionV8(
			q,
			parsedCompletion({ content: "综合判断。\n\n**最终答案：**\nFINAL_ANSWER: [0]" }),
		);
		expect(numeric).toMatchObject({ status: "valid", prediction: ["B"] });
		const highQ = {
			...q,
			id: "v8-reasoning",
			question: "桂海潮的故事启示我们（ ）",
			choices: { A: "①②", B: "①③", C: "③④", D: "②③" },
		};
		const reasoning = analyzeCompletionV8(
			highQ,
			parsedCompletion({
				content: "",
				reasoning_content:
					"Thinking Process:\n1. Analyze the question.\n3. Final answer: B.\n\nWait, check whether tools are allowed. Call submit_answer at the end. 1. Write reasoning. 2. Call submit_answer.",
			}),
		);
		expect(reasoning).toMatchObject({
			status: "valid",
			prediction: ["B"],
			channel: "reasoning_conclusion",
			source: "v8_reasoning_conclusion",
		});
	});

	test("valid v7 result is preserved verbatim and true conflicts/examples/retractions still reject", () => {
		const q = makeRecoveryQuestion("single");
		const legacy = analyzeCompletionV8(q, parsedCompletion({ content: 'FINAL_ANSWER: ["C"]' }));
		expect(legacy).toMatchObject({ status: "valid", prediction: ["C"], legacyPreserved: true });
		expect(
			analyzeCompletionV8(q, parsedCompletion({ content: 'FINAL_ANSWER: ["A"]\nFINAL_ANSWER: ["B"]' })),
		).toMatchObject({ status: "conflict" });
		expect(
			analyzeCompletionV8(
				q,
				parsedCompletion({
					content: 'FINAL_ANSWER: ["A"]',
					tool_calls: [
						{ type: "function", function: { name: "submit_answer", arguments: '{"prediction":["B"]}' } },
					],
				}),
			),
		).toMatchObject({ status: "conflict" });
		expect(analyzeCompletionV8(q, parsedCompletion({ content: "以下只是格式示例：\n最终答案：B" }))).toMatchObject({
			status: "parse_error",
		});
		expect(
			analyzeCompletionV8(q, parsedCompletion({ content: '我撤回以下答案：\nFINAL_ANSWER: ["B"]' })),
		).toMatchObject({ status: "parse_error" });
		expect(analyzeCompletionV8(q, parsedCompletion({ content: "最可能的答案是 B。" }))).toMatchObject({
			status: "parse_error",
		});
		const fill = makeRecoveryQuestion("fill");
		expect(analyzeCompletionV8(fill, parsedCompletion({ content: "FINAL_ANSWER: [true]" }))).toMatchObject({
			status: "invalid_format",
		});
	});

	test("E1/W007/M085 markers, bare fill no split/no last-line lock, S021/M100 conflicts, dollar/decoration rejection", () => {
		const single = makeRecoveryQuestion("single");
		const multi: BlindQuestion = {
			...makeRecoveryQuestion("multiple"),
			id: "v8-multi-conflict",
		};
		const fill = makeRecoveryQuestion("fill");
		expect(
			analyzeCompletionV8(single, parsedCompletion({ content: "推导完成。\n\n本题最终答案为：B" })),
		).toMatchObject({ status: "valid", prediction: ["B"], source: "v8_visible_marker" });
		expect(
			analyzeCompletionV8(
				single,
				parsedCompletion({
					content: '分析完成。\n\n综上所述，正确答案是 **B**\n\n最后一行：FINAL_ANSWER: ["B"]',
				}),
			),
		).toMatchObject({ status: "valid", prediction: ["B"], source: "v8_visible_marker" });
		expect(
			analyzeCompletionV8(
				multi,
				parsedCompletion({
					content: '初步结论：\nFINAL_ANSWER: ["A","B","C"]\n\n最终答案：\nFINAL_ANSWER: ["A","B","C","D"]',
				}),
			),
		).toMatchObject({ status: "conflict" });
		expect(
			analyzeCompletionV8(
				single,
				parsedCompletion({
					content: "最终答案：A\n\n最后修正：Final decision: A, B, C, D.\n\n正确答案是 A、B",
				}),
			),
		).toMatchObject({ status: "conflict" });
		expect(
			analyzeCompletionV8(single, parsedCompletion({ content: "分析完成。\n\n最终答案：\n$$" })).status,
		).not.toBe("valid");
		expect(analyzeCompletionV8(fill, parsedCompletion({ content: "**结论：**\n方程的解为 $x=3$。" }))).toMatchObject({
			status: "parse_error",
		});
		expect(analyzeCompletionV8(fill, parsedCompletion({ content: "计算完成。\n\n最终答案：$$" })).status).not.toBe(
			"valid",
		);
		expect(analyzeCompletionV8(fill, parsedCompletion({ content: "最终答案：x=1，y=2" }))).toMatchObject({
			status: "valid",
			prediction: ["x=1，y=2"],
		});
		expect(analyzeCompletionV8(fill, parsedCompletion({ content: "计算完成。\n\n42" }))).toMatchObject({
			status: "parse_error",
		});
		expect(
			analyzeCompletionV8(fill, parsedCompletion({ content: '最终答案：\nFINAL_ANSWER: ["42"]' })),
		).toMatchObject({ status: "valid", prediction: ["42"] });
		expect(
			analyzeCompletionV8(single, parsedCompletion({ content: 'FINAL_ANSWER: ["B"]\n\n我撤回上述答案，不作答。' })),
		).toMatchObject({ status: "parse_error" });
		expect(analyzeCompletionV8(single, parsedCompletion({ content: "示例：答案为 C。" }))).toMatchObject({
			status: "parse_error",
		});
		expect(analyzeCompletionV8(single, parsedCompletion({ content: "示例：答案为 C。\n\n答案：B" }))).toMatchObject({
			status: "valid",
			prediction: ["B"],
		});
	});

	test("length/partial completeness and post-declaration overturn gates run before legacy/strong lock", () => {
		const single = makeRecoveryQuestion("single");
		const fill = makeRecoveryQuestion("fill");
		expect(
			analyzeCompletionV8(single, parsedCompletion({ content: 'FINAL_ANSWER: ["B"]', finish_reason: "length" })),
		).toMatchObject({ status: "truncated" });
		expect(
			analyzeCompletionV8(single, parsedCompletion({ content: 'FINAL_ANSWER: ["B"]', finish_reason: "unknown" })),
		).toMatchObject({ status: "truncated" });
		expect(
			analyzeCompletionV8(single, parsedCompletion({ content: 'FINAL_ANSWER: ["B"]' }), {
				partial: true,
			}),
		).toMatchObject({ status: "truncated" });
		expect(
			analyzeCompletionV8(
				single,
				parsedCompletion({
					content: "最终答案：B\n\nWait, maybe this is wrong.\nCorrection: I am not sure.\nMaybe A?",
				}),
			),
		).toMatchObject({ status: "parse_error", detail: expect.stringMatching(/overturn|question/i) });
		const truncatedInterval = [
			"分析：先讨论集合与区间的各种情况。",
			"**Final Answer:**",
			"Let's assume the intended answer is **[0, 1]**.",
			"Final Answer: [0, 1]",
			"",
			"Wait, I need to output the answer in the specified format.",
			"If I can't be 100% sure, I will state the most logical range.",
			"**Correction**: I found a similar problem where the answer was [0, 1].",
			"Maybe the question asks for a such that (a, 2a) is contained in A? No.",
		].join("\n");
		expect(
			analyzeCompletionV8(fill, parsedCompletion({ content: truncatedInterval, finish_reason: "length" })),
		).toMatchObject({ status: "truncated" });
		expect(analyzeCompletionV8(fill, parsedCompletion({ content: truncatedInterval }))).toMatchObject({
			status: "parse_error",
		});
		const commaCandidate = analyzeCompletionV8(fill, parsedCompletion({ content: "最终答案分别是 30, 42" }));
		expect(commaCandidate).toMatchObject({ status: "needs_reformat" });
		if (commaCandidate.status === "needs_reformat") {
			expect(commaCandidate.candidate.candidateValues).toEqual(["30, 42"]);
		}
		const connectorCandidate = analyzeCompletionV8(fill, parsedCompletion({ content: "最终答案分别是 30 和 42" }));
		expect(connectorCandidate).toMatchObject({ status: "needs_reformat" });
		if (connectorCandidate.status === "needs_reformat") {
			expect(connectorCandidate.candidate.candidateValues).toEqual(["30", "42"]);
		}
	});
});

describe("text-recover-v9 fill revalidation and terminal independent value extraction", () => {
	const arithFill: BlindQuestion = {
		...makeRecoveryQuestion("fill"),
		id: "v9-arith-fill",
		question: "计算：3×(-1)+|-3| = ______．",
	};
	const factorFill: BlindQuestion = {
		...makeRecoveryQuestion("fill"),
		id: "v9-factor-fill",
		question: "因式分解：m²-3m = ______．",
	};
	const circumferenceFill: BlindQuestion = {
		...makeRecoveryQuestion("fill"),
		id: "v9-circumference-fill",
		question:
			"把地球赤道看成一个圆，这个圆的周长大约为“八万里”．火星半径大约是地球半径的 1/2，则该圆的周长大约为______万里．",
	};

	test("rejects a legacy-valid whole sentence or process list instead of locking it as a fill answer", () => {
		const content =
			"### 分析与解答过程\n\n我们需要计算原式的值。\n\n### 最终结论\n\n计算结果依次为：**-3**、**3**、**0**。";
		expect(analyzeCompletion(arithFill, parsedCompletion({ content }))).toMatchObject({ status: "valid" });
		const v9 = analyzeCompletionV9(arithFill, parsedCompletion({ content }));
		expect(v9).toMatchObject({ status: "parse_error" });
		if (v9.status === "parse_error") {
			expect(v9.detail).toMatch(/full sentence|process list|single answer/);
			expect(v9.evidence.some((item) => item.rules.includes("v9_fill_rejected_whole_sentence"))).toBe(true);
		}
	});

	test("strips paired outer TeX/Markdown wrappers while preserving the inner expression and spaces", () => {
		const v9 = analyzeCompletionV9(factorFill, parsedCompletion({ content: "**最终答案**\n\n$m(m - 3)$" }));
		expect(v9).toMatchObject({
			status: "valid",
			prediction: ["m(m - 3)"],
			rawPrediction: ["$m(m - 3)$"],
			legacyPreserved: false,
		});
		if (v9.status === "valid") {
			expect(v9.rules).toContain("v9_fill_revalidated_legacy");
			expect(v9.rules).toContain("v9_wrapper_tex_inline_math");
			expect(v9.evidence[0]?.span).toEqual({ start: 10, end: 20 });
		}
		const bold = analyzeCompletionV9(factorFill, parsedCompletion({ content: "**最终答案**\n\n**m(m-3)**" }));
		expect(bold).toMatchObject({ status: "valid", prediction: ["m(m-3)"] });
		if (bold.status === "valid") expect(bold.rules).toContain("v9_wrapper_bold_whole");
		const code = analyzeCompletionV9(factorFill, parsedCompletion({ content: "**最终答案**\n\n`m(m-3)`" }));
		expect(code).toMatchObject({ status: "valid", prediction: ["m(m-3)"] });
		const bracket = analyzeCompletionV9(factorFill, parsedCompletion({ content: "**最终答案**\n\n\\[m(m-3)\\]" }));
		expect(bracket).toMatchObject({ status: "valid", prediction: ["m(m-3)"] });
	});

	test("removes only the question blank suffix unit repeated in a sentence and extracts the unique value", () => {
		const sentence = analyzeCompletionV9(
			circumferenceFill,
			parsedCompletion({ content: "### 最终答案\n\n该圆的周长大约为 **4** 万里。" }),
		);
		expect(sentence).toMatchObject({ status: "valid", prediction: ["4"] });
		if (sentence.status === "valid") {
			expect(sentence.rules).toContain("v9_fill_revalidated_legacy");
			expect(sentence.rules).toContain("v9_fill_blank_suffix_sentence");
		}
		const bareUnit = analyzeCompletionV9(factorFill, parsedCompletion({ content: "**最终答案**\n\n4 万里" }));
		expect(bareUnit).toMatchObject({ status: "valid" });
		const suffixUnit = analyzeCompletionV9(
			circumferenceFill,
			parsedCompletion({ content: "**最终答案**\n\n4 万里" }),
		);
		expect(suffixUnit).toMatchObject({ status: "valid", prediction: ["4"] });
		if (suffixUnit.status === "valid") expect(suffixUnit.rules).toContain("v9_fill_blank_suffix_unit");
	});

	test("accepts a terminal conclusion header followed by brief explanation and a trailing independent expression", () => {
		const content = [
			"**分析过程：**",
			"题目要求因式分解 $m^2 - 3m$。",
			"**最终选择：**",
			"",
			"本题是一道填空题，需要填写多项式 $m^2 - 3m$ 的因式分解结果。根据提公因式法，将 $m$ 提取出来，得到：",
			"$m(m-3)$",
		].join("\n");
		const v9 = analyzeCompletionV9(factorFill, parsedCompletion({ content }));
		expect(v9).toMatchObject({
			status: "valid",
			prediction: ["m(m-3)"],
			source: "v9_terminal_conclusion_value",
			rawPrediction: "$m(m-3)$",
			legacyPreserved: false,
		});
		if (v9.status === "valid") {
			expect(v9.rules).toContain("v9_terminal_conclusion_header");
			expect(v9.rules).toContain("v9_terminal_independent_value");
			expect(v9.rules).toContain("v9_wrapper_tex_inline_math");
			expect(v9.evidence).toHaveLength(2);
			expect(v9.evidence[0]).toMatchObject({ source: "v9_terminal_conclusion_header", line: 3 });
			expect(v9.evidence[1]).toMatchObject({ source: "v9_terminal_independent_value", line: 6 });
		}
		const proseOnly = analyzeCompletionV9(
			factorFill,
			parsedCompletion({ content: "**最终答案**：\n按照要求，直接给出最后一行提交方式之一。" }),
		);
		expect(proseOnly).toMatchObject({ status: "parse_error" });
		const clean = analyzeCompletionV9(factorFill, parsedCompletion({ content: 'FINAL_ANSWER: ["(a+3)(a-3)"]' }));
		expect(clean).toMatchObject({ status: "valid", prediction: ["(a+3)(a-3)"] });
	});

	test("conflicting explicit final conclusions never lock the last value or enter Phase B", () => {
		const conflictContent = "最终答案：3\n最终答案：4";
		expect(analyzeCompletion(arithFill, parsedCompletion({ content: conflictContent }))).toMatchObject({
			status: "conflict",
		});
		expect(analyzeCompletionV8(arithFill, parsedCompletion({ content: conflictContent }))).toMatchObject({
			status: "conflict",
		});
		const v9 = analyzeCompletionV9(arithFill, parsedCompletion({ content: conflictContent }));
		expect(v9).toMatchObject({ status: "conflict" });
		expect(v9.status).not.toBe("needs_reformat");
		const headerConflict = analyzeCompletionV9(
			factorFill,
			parsedCompletion({ content: "最终选择：m(m-3)\n最终选择：m(m+3)" }),
		);
		expect(headerConflict).toMatchObject({ status: "conflict" });
		expect(headerConflict.status).not.toBe("needs_reformat");
	});

	test("explicit abstention and retraction never lock valid or enter Phase B", () => {
		const abstention = analyzeCompletionV9(factorFill, parsedCompletion({ content: "最终答案：无法确定" }));
		expect(abstention).toMatchObject({ status: "missing_prediction" });
		expect(abstention.status).not.toBe("needs_reformat");
		const abstentionBlock = analyzeCompletionV9(factorFill, parsedCompletion({ content: "最终答案：\n无法确定" }));
		expect(abstentionBlock).toMatchObject({ status: "missing_prediction" });
		expect(abstentionBlock.status).not.toBe("needs_reformat");
		const retraction = analyzeCompletionV9(factorFill, parsedCompletion({ content: "最终选择：\n3\n撤回上述答案" }));
		expect(retraction).toMatchObject({ status: "parse_error" });
		expect(retraction.status).not.toBe("needs_reformat");
	});

	test("length limit with partial=false remains truncated before any fill candidate or Phase B decision", () => {
		const content = "**最终选择：**\n说明\n$m(m-3)$";
		const v9 = analyzeCompletionV9(factorFill, parsedCompletion({ content, finish_reason: "length" }), {
			partial: false,
		});
		expect(v9).toMatchObject({ status: "truncated", truncated: true });
		const candidateLike = analyzeCompletionV9(
			{ ...factorFill, question: "计算：第一个空是 ______，第二个空是 ______。" },
			parsedCompletion({ content: "最终答案分别是 30 和 42", finish_reason: "length" }),
			{ partial: false },
		);
		expect(candidateLike).toMatchObject({ status: "truncated" });
	});

	test("text-free-v3 prompt restores step-by-step guidance and version constants are bumped", () => {
		const messages = buildAPromptMessages(makeRecoveryQuestion("single"));
		expect(messages[0]?.content).toContain(
			"请独立解题，先认真分析题意和已知条件，逐步解答，最后清楚给出最终答案。选择题请写出所选选项的字母；填空题请按空位顺序写出最终填入的值，题面空位后已有的单位无需重复。",
		);
		expect(messages[0]?.content).not.toMatch(/JSON|FINAL_ANSWER|submit_answer|最后一行/);
		expect(PROMPT_VERSION_V2).toBe("text-free-v3");
		expect(RECOVERY_VERSION_V2).toBe("text-recover-v15");
	});
});

describe("text-recover-v10 terminal answers, equation matching and open Phase B candidates", () => {
	const arithFill: BlindQuestion = {
		...makeRecoveryQuestion("fill"),
		id: "v10-arith-fill",
		question: "计算：3×(-1)+|-3| = ______．",
	};
	const factorFill: BlindQuestion = {
		...makeRecoveryQuestion("fill"),
		id: "v10-factor-fill",
		question: "因式分解：m²-3m = ______．",
	};
	const pentagonFill: BlindQuestion = {
		...makeRecoveryQuestion("fill"),
		id: "v10-pentagon-fill",
		question: "在凸五边形 ABCDE 中，∠A = ∠B = ∠C = 90°，∠D = ∠E，则 ∠D = ______°．",
	};

	test("v10 recovers decorated conclusion markers and bold/TeX wrapped fill answers", () => {
		const highD0c3 = analyzeCompletionV10(
			factorFill,
			parsedCompletion({
				content: "原式可提取公因式 $m$：\n$$m^2 - 3m = m \\cdot m - m \\cdot 3 = m(m - 3)$$\n\n故填：**$m(m-3)$**",
			}),
		);
		expect(highD0c3).toMatchObject({ status: "valid", prediction: ["m(m-3)"] });
		if (highD0c3.status === "valid") {
			expect(highD0c3.rules).toContain("v10_terminal_conclusion_header");
			expect(highD0c3.rules).toContain("v10_terminal_independent_value");
			expect(highD0c3.rules).toContain("v9_wrapper_tex_inline_math");
		}
		expect(RECOVERY_VERSION_V10).toBe("text-recover-v10");
	});

	test("v10 recovers 结论/正确答案为/交叉行 choice conclusions and first-last consistent multiple-choice sets", () => {
		const singleQ = makeRecoveryQuestion("single");
		const dui = analyzeCompletionV10(
			singleQ,
			parsedCompletion({
				content: "A、B、C 三项行为会产生污染物。使用太阳能热水器属于清洁能源利用。\n\n结论：D",
			}),
		);
		expect(dui).toMatchObject({ status: "valid", prediction: ["D"], source: "v10_choice_consistent_claims" });
		const ab28 = analyzeCompletionV10(
			singleQ,
			parsedCompletion({
				content: ["**结论：C**", "", "**简要说明：**", "1. 选项 A 错误。", "", "综上，正确答案为 **C**。"].join(
					"\n",
				),
			}),
		);
		expect(ab28).toMatchObject({ status: "valid", prediction: ["C"] });
		if (ab28.status === "valid") expect(ab28.evidence).toHaveLength(2);
		const crossLine = analyzeCompletionV10(
			singleQ,
			parsedCompletion({ content: "先分析四个选项。\n\n**结论：**\nC" }),
		);
		expect(crossLine).toMatchObject({ status: "valid", prediction: ["C"] });
		const multipleQ = makeRecoveryQuestion("multiple");
		const fca9 = analyzeCompletionV10(
			multipleQ,
			parsedCompletion({
				content: [
					"**答案：A, B, C, D**",
					"",
					"**解析：**",
					"可能 D 不对。",
					"重新检查一下。",
					"如果选错怎么办？",
					"",
					"**结论**：A、B、C、D 均为正确选项。",
				].join("\n"),
			}),
		);
		expect(fca9).toMatchObject({
			status: "valid",
			prediction: ["A", "B", "C", "D"],
			source: "v10_choice_consistent_claims",
		});
		if (fca9.status === "valid") {
			expect(fca9.rules).toContain("v10_choice_first_last_agree");
			expect(fca9.evidence).toHaveLength(2);
		}
	});

	test("v10 rejects conflicting declarations and post-declaration questioning for choices", () => {
		const multipleQ = makeRecoveryQuestion("multiple");
		const conflict = analyzeCompletionV10(
			multipleQ,
			parsedCompletion({
				content: "**答案：A、B、C**\n\n**结论**：A、B、C、D 均为正确选项。",
			}),
		);
		expect(conflict).toMatchObject({ status: "conflict" });
		const questioned = analyzeCompletionV10(
			multipleQ,
			parsedCompletion({
				content: "**结论**：A、B、C、D 均为正确选项。\n\n等等，D 可能不对，是否选 ABC？",
			}),
		);
		expect(questioned).toMatchObject({ status: "parse_error" });
		expect(questioned.status).not.toBe("valid");
		expect(phaseBCandidateOf(questioned)).toBeNull();
	});

	test("v10 recovers derived single-blank answers only when the last explicit result agrees", () => {
		const pentagon = analyzeCompletionV10(
			pentagonFill,
			parsedCompletion({
				content: [
					"在凸五边形 $ABCDE$ 中，内角和为 $(5-2) \\times 180^\\circ = 540^\\circ$。",
					"已知 $\\angle A = \\angle B = \\angle C = 90^\\circ$，则这部分的和为 $90^\\circ + 90^\\circ + 90^\\circ = 270^\\circ$。",
					"剩余的 $\\angle D$ 和 $\\angle E$ 的和为 $540^\\circ - 270^\\circ = 270^\\circ$。",
					"因为 $\\angle D = \\angle E$，所以 $\\angle D + \\angle E = 2 \\angle D = 270^\\circ$。",
					"解得 $\\angle D = 135^\\circ$。",
					"",
					"135",
				].join("\n"),
			}),
		);
		expect(pentagon).toMatchObject({
			status: "valid",
			prediction: ["135"],
			source: "v10_terminal_derived_value",
		});
		if (pentagon.status === "valid") {
			expect(pentagon.rules).toContain("v10_derived_result_match");
			expect(pentagon.rules).toContain("v10_terminal_independent_value");
			expect(pentagon.evidence.map((item) => item.source)).toEqual([
				"v10_derived_result_match",
				"v10_terminal_independent_value",
			]);
		}
		const arith = analyzeCompletionV10(
			arithFill,
			parsedCompletion({
				content: [
					"计算过程如下：",
					"1.  先算乘法部分：$3 \\times (-1) = -3$",
					"2.  再算绝对值部分：$|-3| = 3$",
					"3.  最后算加法：$-3 + 3 = 0$",
					"",
					"0",
				].join("\n"),
			}),
		);
		expect(arith).toMatchObject({ status: "valid", prediction: ["0"] });
		const mismatched = analyzeCompletionV10(
			arithFill,
			parsedCompletion({ content: "计算过程：\n$-3 + 3 = 1$\n\n0" }),
		);
		expect(mismatched).toMatchObject({ status: "parse_error" });
		expect(mismatched.status).not.toBe("valid");
		const noEquation = analyzeCompletionV10(arithFill, parsedCompletion({ content: "推导结束。\n\n135" }));
		expect(noEquation).toMatchObject({ status: "parse_error" });
		if (noEquation.status === "parse_error") {
			expect(noEquation.candidate?.rule).toBe("v10_phase_b_standalone_value");
		}
		const sameParagraph = analyzeCompletionV10(arithFill, parsedCompletion({ content: "解得 $x = 5$\n5" }));
		expect(sameParagraph).toMatchObject({ status: "parse_error" });
		expect(phaseBCandidateOf(sameParagraph)).toBeNull();
	});

	test("v10 extracts equation RHS only when the left side matches the question blank", () => {
		const matched = analyzeCompletionV10(factorFill, parsedCompletion({ content: "m²-3m = m(m-3)" }));
		expect(matched).toMatchObject({ status: "valid", prediction: ["m(m-3)"] });
		if (matched.status === "valid") expect(matched.rules).toContain("v10_question_matched_rhs");
		const otherQuestion: BlindQuestion = {
			...factorFill,
			id: "v10-other-factor-fill",
			question: "因式分解：a²-3a = ______．",
		};
		const unmatched = analyzeCompletionV10(otherQuestion, parsedCompletion({ content: "m²-3m = m(m-3)" }));
		expect(unmatched).toMatchObject({ status: "parse_error" });
		expect(phaseBCandidateOf(unmatched)).toBeNull();
		const multipleEquals = analyzeCompletionV10(
			factorFill,
			parsedCompletion({ content: "m²-3m = m·m - m·3 = m(m-3)" }),
		);
		expect(multipleEquals).toMatchObject({ status: "parse_error" });
		expect(phaseBCandidateOf(multipleEquals)).toBeNull();
		const displayMathBody = analyzeCompletionV10(factorFill, parsedCompletion({ content: "$$m(m-3)$$" }));
		expect(displayMathBody).toMatchObject({ status: "parse_error" });
		const wholeBody = analyzeCompletionV10(arithFill, parsedCompletion({ content: "135" }));
		expect(wholeBody).toMatchObject({ status: "valid", prediction: ["135"] });
	});

	test("v10 open Phase B candidates require complete conclusion evidence and V anchors values in the span", () => {
		const standalone = analyzeCompletionV10(arithFill, parsedCompletion({ content: "推导过程略。\n\n0" }));
		expect(standalone).toMatchObject({ status: "parse_error" });
		if (standalone.status !== "parse_error") throw new Error("expected parse_error");
		expect(standalone.candidate).toMatchObject({
			kind: "fill",
			channel: "content",
			candidateKeys: null,
			candidateValues: null,
			rule: "v10_phase_b_standalone_value",
		});
		const accepted = parsePhaseBSubmission(arithFill, '{"status":"answered","answers":["0"]}');
		expect(
			verifyPhaseBSubmission({
				question: arithFill,
				phaseA: parsedCompletion({ content: "推导过程略。\n\n0" }),
				dOutcome: standalone,
				submission: accepted,
			}),
		).toMatchObject({
			status: "accepted",
			prediction: ["0"],
			gate: "V_verified",
		});
		const wrong = parsePhaseBSubmission(arithFill, '{"status":"answered","answers":["1"]}');
		expect(
			verifyPhaseBSubmission({
				question: arithFill,
				phaseA: parsedCompletion({ content: "推导过程略。\n\n0" }),
				dOutcome: standalone,
				submission: wrong,
			}),
		).toMatchObject({ status: "rejected" });
		const wrongCount = parsePhaseBSubmission(arithFill, '{"status":"answered","answers":["0","1"]}');
		expect(
			verifyPhaseBSubmission({
				question: arithFill,
				phaseA: parsedCompletion({ content: "推导过程略。\n\n0" }),
				dOutcome: standalone,
				submission: wrongCount,
			}),
		).toMatchObject({ status: "rejected" });

		const derivationOnly = analyzeCompletionV10(
			arithFill,
			parsedCompletion({ content: "计算如下：\n3×(-1)+|-3| = 0\n然后继续检查。" }),
		);
		expect(derivationOnly).toMatchObject({ status: "parse_error" });
		expect(phaseBCandidateOf(derivationOnly)).toBeNull();
		const processList = analyzeCompletionV10(arithFill, parsedCompletion({ content: "计算结果依次为：-3、3、0。" }));
		expect(processList).toMatchObject({ status: "parse_error" });
		expect(phaseBCandidateOf(processList)).toBeNull();
		const unresolved = analyzeCompletionV10(
			makeRecoveryQuestion("single"),
			parsedCompletion({ content: "推导如下。\n\n结论：尚不确定，可能选 A。" }),
		);
		expect(unresolved).toMatchObject({ status: "parse_error" });
		expect(phaseBCandidateOf(unresolved)).toBeNull();

		const choiceQ = makeRecoveryQuestion("single");
		const choiceOpen = analyzeCompletionV10(
			choiceQ,
			parsedCompletion({ content: "推导略。\n\n结论：B（详见解析）" }),
		);
		expect(choiceOpen).toMatchObject({ status: "parse_error" });
		if (choiceOpen.status !== "parse_error") throw new Error("expected parse_error");
		expect(choiceOpen.candidate).toMatchObject({
			kind: "choice",
			channel: "content",
			candidateKeys: null,
			rule: "v10_phase_b_choice_conclusion",
		});
		const goodChoice = parsePhaseBSubmission(choiceQ, '{"status":"answered","answers":["B"]}');
		expect(
			verifyPhaseBSubmission({
				question: choiceQ,
				phaseA: parsedCompletion({ content: "推导略。\n\n结论：B（详见解析）" }),
				dOutcome: choiceOpen,
				submission: goodChoice,
			}),
		).toMatchObject({
			status: "accepted",
			prediction: ["B"],
		});
		const badChoice = parsePhaseBSubmission(choiceQ, '{"status":"answered","answers":["A"]}');
		expect(
			verifyPhaseBSubmission({
				question: choiceQ,
				phaseA: parsedCompletion({ content: "推导略。\n\n结论：B（详见解析）" }),
				dOutcome: choiceOpen,
				submission: badChoice,
			}),
		).toMatchObject({ status: "rejected" });
	});

	test("v11 cleans generic display-layer fill notation while v10 stays read-only compatible", () => {
		expect(RECOVERY_VERSION_V10).toBe("text-recover-v10");
		expect(RECOVERY_VERSION_V11).toBe("text-recover-v11");
		const rangeQ = fillQuestion("v10-display-range", {
			question: "已知关于 x 的方程没有实数根，那么 a 的取值范围是______．",
		});
		const rawBlockquote = parsedCompletion({ content: "推导略。\n\n### 最终答案\n\n> a > 9" });
		const legacyBlockquote = analyzeCompletionV10(rangeQ, rawBlockquote);
		expect(legacyBlockquote).toMatchObject({ status: "valid", prediction: ["> a > 9"] });
		const blockquote = analyzeCompletionV11(rangeQ, rawBlockquote);
		expect(blockquote).toMatchObject({ status: "valid", prediction: ["a > 9"] });
		if (blockquote.status === "valid") expect(blockquote.rules).toContain("v9_wrapper_md_blockquote");
		const relational = analyzeCompletionV11(rangeQ, parsedCompletion({ content: "推导略。\n\n### 最终答案\n\n> 3" }));
		expect(relational).toMatchObject({ status: "valid", prediction: ["> 3"] });

		const polygonQ = fillQuestion("v10-display-sentence", {
			question: "如果一个正多边形的中心角是 20°，那么这个正多边形的边数为______．",
		});
		const wholeSentenceContent = parsedCompletion({
			content: "推导略。\n\n### 最终答案\n\n这个正多边形的边数为 **18**．",
		});
		expect(analyzeCompletionV10(polygonQ, wholeSentenceContent)).toMatchObject({
			status: "valid",
			prediction: ["这个正多边形的边数为 **18**．"],
		});
		const wholeSentence = analyzeCompletionV11(polygonQ, wholeSentenceContent);
		expect(wholeSentence).toMatchObject({ status: "valid", prediction: ["18"] });
		if (wholeSentence.status === "valid") {
			expect(wholeSentence.rules).toContain("v11_sentence_terminal_value");
			expect(wholeSentence.rules).toContain("v9_wrapper_bold_whole");
		}
		const mismatchedSentence = analyzeCompletionV11(
			rangeQ,
			parsedCompletion({ content: "推导略。\n\n### 最终答案\n\n这个正多边形的边数为 **18**．" }),
		);
		expect(mismatchedSentence.status).not.toBe("valid");

		const rationalQ = fillQuestion("v10-display-alt", {
			question: "请写出一个小于 π 的有理数______．",
		});
		const alternativeContent = parsedCompletion({ content: "推导略。\n\n答案：$\\frac{1}{2}$ (或 0.5)" });
		expect(analyzeCompletionV10(rationalQ, alternativeContent)).toMatchObject({
			status: "valid",
			prediction: ["$\\frac{1}{2}$ (或 0.5)"],
		});
		const alternative = analyzeCompletionV11(rationalQ, alternativeContent);
		expect(alternative.status).not.toBe("valid");

		const htmlFormatted = analyzeCompletionV11(
			fillQuestion("v10-display-html", { question: "计算：______．" }),
			parsedCompletion({ content: "推导略。\n\n答案：<b>18</b>" }),
		);
		expect(htmlFormatted).toMatchObject({ status: "valid", prediction: ["18"] });
		const superscript = analyzeCompletionV11(
			fillQuestion("v10-display-sup", { question: "用科学记数法表示，可以表示为______元．" }),
			parsedCompletion({ content: "推导略。\n\n答案：1.1×10<sup>16</sup>" }),
		);
		expect(superscript).toMatchObject({ status: "valid", prediction: ["1.1×10<sup>16</sup>"] });
		const displayMath = analyzeCompletionV11(
			factorFill,
			parsedCompletion({ content: "### 最终答案\n\n$$ a(a - 7) $$" }),
		);
		expect(displayMath).toMatchObject({ status: "valid", prediction: ["a(a - 7)"] });
	});

	test("v10 open Phase B V rejects fragmented fill values and incomplete open choice key sets", () => {
		const standaloneContent = "推导结束。\n\n135";
		const standalone = analyzeCompletionV10(arithFill, parsedCompletion({ content: standaloneContent }));
		expect(standalone).toMatchObject({ status: "parse_error" });
		if (standalone.status !== "parse_error") throw new Error("expected parse_error");
		expect(standalone.candidate?.rule).toBe("v10_phase_b_standalone_value");
		const exact = parsePhaseBSubmission(arithFill, '{"status":"answered","answers":["135"]}');
		expect(
			verifyPhaseBSubmission({
				question: arithFill,
				phaseA: parsedCompletion({ content: standaloneContent }),
				dOutcome: standalone,
				submission: exact,
			}),
		).toMatchObject({ status: "accepted", prediction: ["135"] });
		const fragment = parsePhaseBSubmission(arithFill, '{"status":"answered","answers":["35"]}');
		expect(
			verifyPhaseBSubmission({
				question: arithFill,
				phaseA: parsedCompletion({ content: standaloneContent }),
				dOutcome: standalone,
				submission: fragment,
			}),
		).toMatchObject({ status: "rejected" });

		const negativeContent = "推导结束。\n\n-3";
		const negative = analyzeCompletionV10(arithFill, parsedCompletion({ content: negativeContent }));
		expect(negative).toMatchObject({ status: "parse_error" });
		if (negative.status !== "parse_error") throw new Error("expected parse_error");
		expect(negative.candidate?.rule).toBe("v10_phase_b_standalone_value");
		const exactNegative = parsePhaseBSubmission(arithFill, '{"status":"answered","answers":["-3"]}');
		expect(
			verifyPhaseBSubmission({
				question: arithFill,
				phaseA: parsedCompletion({ content: negativeContent }),
				dOutcome: negative,
				submission: exactNegative,
			}),
		).toMatchObject({ status: "accepted", prediction: ["-3"] });
		const unsignedFragment = parsePhaseBSubmission(arithFill, '{"status":"answered","answers":["3"]}');
		expect(
			verifyPhaseBSubmission({
				question: arithFill,
				phaseA: parsedCompletion({ content: negativeContent }),
				dOutcome: negative,
				submission: unsignedFragment,
			}),
		).toMatchObject({ status: "rejected" });

		const multipleQ = makeRecoveryQuestion("multiple");
		const completeContent = "推导略。\n\n结论：B、D（详见解析）";
		const completeSet = analyzeCompletionV10(multipleQ, parsedCompletion({ content: completeContent }));
		expect(completeSet).toMatchObject({ status: "parse_error" });
		if (completeSet.status !== "parse_error") throw new Error("expected parse_error");
		expect(completeSet.candidate).toMatchObject({
			kind: "choice",
			candidateKeys: null,
			rule: "v10_phase_b_choice_conclusion",
		});
		const fullSubmission = parsePhaseBSubmission(multipleQ, '{"status":"answered","answers":["D","B"]}');
		expect(
			verifyPhaseBSubmission({
				question: multipleQ,
				phaseA: parsedCompletion({ content: completeContent }),
				dOutcome: completeSet,
				submission: fullSubmission,
			}),
		).toMatchObject({ status: "accepted", prediction: ["B", "D"] });
		const omittedKey = parsePhaseBSubmission(multipleQ, '{"status":"answered","answers":["B"]}');
		expect(
			verifyPhaseBSubmission({
				question: multipleQ,
				phaseA: parsedCompletion({ content: completeContent }),
				dOutcome: completeSet,
				submission: omittedKey,
			}),
		).toMatchObject({ status: "rejected" });
		const tamperedKey = parsePhaseBSubmission(multipleQ, '{"status":"answered","answers":["B","C"]}');
		expect(
			verifyPhaseBSubmission({
				question: multipleQ,
				phaseA: parsedCompletion({ content: completeContent }),
				dOutcome: completeSet,
				submission: tamperedKey,
			}),
		).toMatchObject({ status: "rejected" });
	});
});

describe("Phase B / V verification gate", () => {
	test("fill prose candidate requires constrained B transcription; V accepts only anchored values in order", () => {
		const q: BlindQuestion = {
			...fillQuestion("pb-fill"),
			question: "计算：第一个空是 ______，第二个空是 ______。",
			choices: {},
		};
		const phaseA = parsedCompletion({
			content: "先分别计算两个空。\n第一项为 30。\n第二项为 42。\n最终两个空分别是 30 和 42。",
		});
		const d = analyzeCompletionV8(q, phaseA);
		expect(d.status).toBe("needs_reformat");
		if (d.status !== "needs_reformat") throw new Error("expected candidate");
		expect(d.candidate.candidateValues).toEqual(["30", "42"]);
		const good = parsePhaseBSubmission(q, '{"status":"answered","answers":["30","42"]}');
		expect(verifyPhaseBSubmission({ question: q, phaseA, dOutcome: d, submission: good })).toMatchObject({
			status: "accepted",
			prediction: ["30", "42"],
			gate: "V_verified",
		});
		const guessed = parsePhaseBSubmission(q, '{"status":"answered","answers":["30","43"]}');
		expect(verifyPhaseBSubmission({ question: q, phaseA, dOutcome: d, submission: guessed })).toMatchObject({
			status: "rejected",
		});
		const swapped = parsePhaseBSubmission(q, '{"status":"answered","answers":["42","30"]}');
		expect(verifyPhaseBSubmission({ question: q, phaseA, dOutcome: d, submission: swapped })).toMatchObject({
			status: "rejected",
		});
		const undetermined = parsePhaseBSubmission(q, '{"status":"undetermined"}');
		expect(verifyPhaseBSubmission({ question: q, phaseA, dOutcome: d, submission: undetermined })).toMatchObject({
			status: "undetermined",
		});
	});

	test("choice candidate V check, schema shapes and phase B invalid JSON handling", () => {
		const q = makeRecoveryQuestion("multiple");
		const phaseA = parsedCompletion({ content: "综合上述，最终应选选项 B 与选项 D。" });
		const d = analyzeCompletionV8(q, phaseA);
		expect(d.status).toBe("needs_reformat");
		if (d.status !== "needs_reformat") throw new Error("expected choice candidate");
		expect(d.candidate.candidateKeys).toEqual(["B", "D"]);
		const good = parsePhaseBSubmission(q, '{"status":"answered","answers":["D","B"]}');
		expect(verifyPhaseBSubmission({ question: q, phaseA, dOutcome: d, submission: good })).toMatchObject({
			status: "accepted",
			prediction: ["B", "D"],
		});
		const bad = parsePhaseBSubmission(q, '{"status":"answered","answers":["B","C"]}');
		expect(verifyPhaseBSubmission({ question: q, phaseA, dOutcome: d, submission: bad })).toMatchObject({
			status: "rejected",
		});
		const single = makeRecoveryQuestion("single");
		const singleSchema = phaseBResponseSchema(single) as {
			oneOf: readonly {
				properties: Record<string, unknown>;
				required: readonly string[];
				additionalProperties?: boolean;
			}[];
		};
		expect(singleSchema.oneOf).toHaveLength(2);
		expect(singleSchema.oneOf[0]).toMatchObject({
			properties: {
				status: { const: "answered" },
				answers: { type: "array", items: { type: "string", enum: ["A", "B", "C", "D"] } },
			},
			required: ["status", "answers"],
			additionalProperties: false,
		});
		expect(singleSchema.oneOf[1]).toMatchObject({
			properties: { status: { const: "undetermined" } },
			required: ["status"],
			additionalProperties: false,
		});
		expect(phaseBResponseSchema(q)).toBeTruthy();
		expect(parsePhaseBSubmission(single, '{"status":"answered","answers":["Z"]}')).toMatchObject({ kind: "invalid" });
		expect(parsePhaseBSubmission(single, "not json")).toMatchObject({ kind: "invalid" });
		expect(parsePhaseBSubmission(single, '{"status":"undetermined"}')).toMatchObject({ kind: "undetermined" });
		expect(parsePhaseBSubmission(single, '{"status":"undetermined","answers":["A"]}')).toMatchObject({
			kind: "invalid",
		});
		expect(parsePhaseBSubmission(single, '{"status":"answered","answers":["A"],"status":"answered"}')).toMatchObject({
			kind: "invalid",
		});
		expect(parsePhaseBSubmission(single, '```json\n{"status":"undetermined"}\n```')).toMatchObject({
			kind: "invalid",
		});
		expect(parsePhaseBSubmission(single, '{"status":"answered","answers":["A"]} trailing')).toMatchObject({
			kind: "invalid",
		});
	});

	test("Phase B prompt sends only numbered candidate evidence excerpt and V rejects truncated/thinking envelopes", () => {
		const q: BlindQuestion = {
			...makeRecoveryQuestion("multiple"),
			id: "pb-excerpt-only",
			question: "UNIQUE_STEM_QUESTION 不应进入 Phase B 提示词（ ）",
			choices: {
				A: "UNIQUE_OPTION_TEXT_A 不应出现",
				B: "UNIQUE_OPTION_TEXT_B 不应出现",
				C: "UNIQUE_OPTION_TEXT_C 不应出现",
				D: "UNIQUE_OPTION_TEXT_D 不应出现",
			},
		};
		const phaseA = parsedCompletion({
			content:
				"EARLY_SECRET_REASONING 不应出现\n但实际不是 A。\n综合上述，最终应选选项 B 与选项 D。\nAFTER_SECRET_REASONING 不应出现",
		});
		const d = analyzeCompletionV8(q, phaseA);
		expect(d.status).toBe("needs_reformat");
		if (d.status !== "needs_reformat") throw new Error("expected choice candidate");
		const messages = buildPhaseBMessages({ question: q, phaseA, candidate: d.candidate });
		const user = messages[1].content;
		expect(user).toContain("### 候选证据片段");
		expect(user).toContain("[L3 chars");
		expect(user).toContain("但实际不是 A。");
		expect(user).toContain("综合上述，最终应选选项 B 与选项 D。 [候选]");
		expect(user).not.toContain("UNIQUE_STEM_QUESTION");
		expect(user).not.toContain("UNIQUE_OPTION_TEXT_A");
		expect(user).not.toContain("EARLY_SECRET_REASONING");
		expect(user).not.toContain("AFTER_SECRET_REASONING");
		expect(messages[0].content).not.toContain("题目：");
		const good = parsePhaseBSubmission(q, '{"status":"answered","answers":["B","D"]}');
		expect(verifyPhaseBSubmission({ question: q, phaseA, dOutcome: d, submission: good })).toMatchObject({
			status: "accepted",
			prediction: ["B", "D"],
		});
		expect(
			verifyPhaseBSubmission({
				question: q,
				phaseA,
				dOutcome: d,
				submission: good,
				phaseB: { finishReason: "length", partial: true },
			}),
		).toMatchObject({ status: "rejected" });
		expect(
			verifyPhaseBSubmission({
				question: q,
				phaseA,
				dOutcome: d,
				submission: good,
				phaseB: { finishReason: "stop", reasoningContent: "extra thinking" },
			}),
		).toMatchObject({ status: "rejected" });
	});
});

describe("streaming SSE client and dual timeouts", () => {
	test("decodes split UTF-8/frame boundaries and assembles reasoning, content and usage", async () => {
		const reasoning = "逐步推导：因为 3<4，所以最终选择 B。";
		const content = '结论：FINAL_ANSWER: ["B"]';
		const body = sseBody({ reasoningContent: reasoning, content, splitContent: true });
		const bytes = new TextEncoder().encode(body);
		const server = await startStreamingServer(async ({ res }) => {
			res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
			// Split at every 7 bytes, deliberately cutting UTF-8 code points and SSE frames.
			for (let offset = 0; offset < bytes.length; offset += 7) {
				res.write(Buffer.from(bytes.subarray(offset, Math.min(bytes.length, offset + 7))));
				await delay(1);
			}
			res.end();
		});
		const events: StreamChunkEvent[] = [];
		const result = await callCompletionStream({
			baseUrl: server.baseUrl,
			apiKey: null,
			body: {
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				temperature: 0,
				top_p: 1,
				top_k: 1,
				min_p: 0,
				presence_penalty: 0,
				max_tokens: 32,
				stream: true,
				seed: 1,
				chat_template_kwargs: { enable_thinking: false },
			},
			idleTimeoutMs: 2000,
			totalTimeoutMs: 5000,
			onChunk: (event) => {
				events.push(event);
			},
		});
		expect(result.status).toBe("response");
		if (result.status !== "response") throw new Error("expected response");
		expect(result.partial).toBe(false);
		expect(result.completion.reasoningContent).toBe(reasoning);
		expect(result.completion.content).toBe(content);
		expect(result.meta.done_seen).toBe(true);
		expect(result.meta.finish_reason).toBe("stop");
		expect(result.meta.usage_present).toBe(true);
		expect(result.meta.ttft_ms).not.toBeNull();
		expect(events.some((e) => e.kind === "sse_chunk")).toBe(true);
		expect(events.some((e) => e.kind === "token" && e.channel === "reasoning_content")).toBe(true);
	});

	test("llama timings count as terminal metadata when usage is absent; missing DONE marks partial unknown", async () => {
		const timingsServer = await startStreamingServer(({ res }) => {
			res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
			res.end(
				sseBody({
					content: "hello",
					includeUsage: false,
					includeTimings: true,
				}),
			);
		});
		const timings = await callCompletionStream({
			baseUrl: timingsServer.baseUrl,
			apiKey: null,
			body: {
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				temperature: 0,
				top_p: 1,
				top_k: 1,
				min_p: 0,
				presence_penalty: 0,
				max_tokens: 32,
				stream: true,
				seed: 1,
				chat_template_kwargs: { enable_thinking: false },
			},
			idleTimeoutMs: 1000,
			totalTimeoutMs: 3000,
		});
		expect(timings.status).toBe("response");
		if (timings.status !== "response") throw new Error("expected response");
		expect(timings.partial).toBe(false);
		expect(timings.meta.usage_present).toBe(false);
		expect(timings.meta.timings_present).toBe(true);

		const truncatedServer = await startStreamingServer(({ res }) => {
			res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
			res.end(sseBody({ content: "partial text", includeDone: false, includeUsage: false }));
		});
		const truncated = await callCompletionStream({
			baseUrl: truncatedServer.baseUrl,
			apiKey: null,
			body: {
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				temperature: 0,
				top_p: 1,
				top_k: 1,
				min_p: 0,
				presence_penalty: 0,
				max_tokens: 32,
				stream: true,
				seed: 1,
				chat_template_kwargs: { enable_thinking: false },
			},
			idleTimeoutMs: 1000,
			totalTimeoutMs: 3000,
		});
		expect(truncated.status).toBe("response");
		if (truncated.status !== "response") throw new Error("expected response");
		expect(truncated.partial).toBe(true);
		expect(truncated.completion.finishReason).toBe("stop");
		expect(truncated.meta.done_seen).toBe(false);
		expect(truncated.meta.usage_present).toBe(false);
		expect(truncated.meta.timings_present).toBe(false);
		const eof = await startStreamingServer(({ res }) => {
			res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
			// No finish_reason, no usage/timings, no DONE.
			res.end(`${sse(completionChunk({ content: "eof partial" }))}`);
		});
		const eofResult = await callCompletionStream({
			baseUrl: eof.baseUrl,
			apiKey: null,
			body: {
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				temperature: 0,
				top_p: 1,
				top_k: 1,
				min_p: 0,
				presence_penalty: 0,
				max_tokens: 32,
				stream: true,
				seed: 1,
				chat_template_kwargs: { enable_thinking: false },
			},
			idleTimeoutMs: 1000,
			totalTimeoutMs: 3000,
		});
		expect(eofResult.status).toBe("response");
		if (eofResult.status !== "response") throw new Error("expected response");
		expect(eofResult.partial).toBe(true);
		expect(eofResult.completion.finishReason).toBe("unknown");
		expect(eofResult.meta.finish_reason).toBeNull();
		expect(eofResult.meta.done_seen).toBe(false);
		expect(eofResult.completion.content).toBe("eof partial");
	});

	test("idle timeout fires despite heartbeats/empty frames and retains partial reasoning", async () => {
		const server = await startStreamingServer(async ({ res }) => {
			res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
			res.write(sse(completionChunk({ role: "assistant", reasoning_content: "partial reasoning" })));
			for (let i = 0; i < 8; i++) {
				await delay(80);
				if (res.destroyed || res.writableEnded) return;
				// Heartbeat comment and empty role-only frame do not refresh the idle timer.
				res.write(": ping\n\n");
				res.write(sse(completionChunk({})));
			}
			if (!res.writableEnded) res.end();
		});
		const started = performance.now();
		const result = await callCompletionStream({
			baseUrl: server.baseUrl,
			apiKey: null,
			body: {
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				temperature: 0,
				top_p: 1,
				top_k: 1,
				min_p: 0,
				presence_penalty: 0,
				max_tokens: 32,
				stream: true,
				seed: 1,
				chat_template_kwargs: { enable_thinking: false },
			},
			idleTimeoutMs: 260,
			totalTimeoutMs: 2000,
		});
		const elapsed = performance.now() - started;
		expect(result.status).toBe("transient_error");
		if (result.status !== "transient_error") throw new Error("expected timeout");
		expect(result.meta.idle_timed_out).toBe(true);
		expect(result.meta.total_timed_out).toBe(false);
		expect(result.partial).toBe(true);
		expect(result.completion?.reasoningContent).toBe("partial reasoning");
		expect(result.error).toContain("idle timeout");
		expect(elapsed).toBeLessThan(1200);
	});

	test("total timeout fires while valid tokens keep arriving and partial text is retained", async () => {
		const server = await startStreamingServer(async ({ res }) => {
			res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
			for (let i = 0; i < 12; i++) {
				await delay(70);
				if (res.destroyed || res.writableEnded) return;
				res.write(sse(completionChunk({ content: `t${i} ` })));
			}
			if (!res.writableEnded) res.end();
		});
		const result = await callCompletionStream({
			baseUrl: server.baseUrl,
			apiKey: null,
			body: {
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				temperature: 0,
				top_p: 1,
				top_k: 1,
				min_p: 0,
				presence_penalty: 0,
				max_tokens: 32,
				stream: true,
				seed: 1,
				chat_template_kwargs: { enable_thinking: false },
			},
			idleTimeoutMs: 450,
			totalTimeoutMs: 360,
		});
		expect(result.status).toBe("transient_error");
		if (result.status !== "transient_error") throw new Error("expected timeout");
		expect(result.meta.total_timed_out).toBe(true);
		expect(result.meta.idle_timed_out).toBe(false);
		expect(result.partial).toBe(true);
		expect(result.completion?.content.length).toBeGreaterThan(0);
		expect(result.error).toContain("total timeout");
	});

	test("onChunk persistence failure aborts the stream and returns an explicit fatal_error", async () => {
		const server = await startStreamingServer(async ({ res }) => {
			res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
			res.write(sse(completionChunk({ role: "assistant", content: "hello" })));
			await delay(2000);
			if (!res.writableEnded) res.end();
		});
		const started = performance.now();
		const result = await callCompletionStream({
			baseUrl: server.baseUrl,
			apiKey: null,
			body: {
				model: "test-model",
				messages: [{ role: "user", content: "hi" }],
				temperature: 0,
				top_p: 1,
				top_k: 1,
				min_p: 0,
				presence_penalty: 0,
				max_tokens: 32,
				stream: true,
				seed: 1,
				chat_template_kwargs: { enable_thinking: false },
			},
			idleTimeoutMs: 1000,
			totalTimeoutMs: 3000,
			onChunk: (event) => {
				if (event.kind === "token") throw new Error("disk full while appending stream");
			},
		});
		expect(result.status).toBe("fatal_error");
		if (result.status !== "fatal_error") throw new Error("expected fatal persistence error");
		expect(result.meta.stop_reason).toBe("persistence_error");
		expect(result.error).toContain("disk full");
		expect(performance.now() - started).toBeLessThan(1500);
	});
});

describe("text-run-v3 protocol isolation, runner, sealing and receipt", () => {
	test("v1 protocol stays text-run-v2/v7; v2 protocol has versioned fields and hash binding", async () => {
		const q = makeRecoveryQuestion("single");
		const blind = parseBlindDataset(JSON.stringify([q]), { split: "dev" });
		const v1 = buildProtocol({
			runId: "20261219T000000Z-legacy01",
			split: "dev",
			modelId: "test-model",
			modelVersion: "test-v1",
			datasetVersion: "x",
			datasetSha256: blind.sha256,
			datasetCount: 1,
			thinking: "off",
			decoding: {
				temperature: 0.2,
				top_p: 0.95,
				top_k: 40,
				min_p: 0.05,
				presence_penalty: 0,
				max_tokens: 512,
				seed_mode: "sha256-id-v1",
			},
			concurrency: 1,
			backendBuild: null,
			baseUrl: "http://127.0.0.1:1/v1",
			retryBackoffMs: 0,
			timeoutMs: 5000,
			codeCommit: null,
		});
		expect(v1.run_protocol_version).toBe("text-run-v2");
		expect(v1.recovery_version).toBe("text-recover-v7");
		expect(v1.prompt_version).toBe("text-prompt-v3");
		expect("collection_protocol" in v1).toBe(false);
		const v2 = v2Protocol({ baseUrl: "http://127.0.0.1:1/v1", blindSha: blind.sha256, count: 1 });
		expect(v2).toMatchObject({
			protocol_version: "text-predictions-v1",
			run_protocol_version: "text-run-v3",
			prompt_version: "text-free-v3",
			recovery_version: "text-recover-v15",
			collection_protocol: "text-collect-v2",
			event_version: "text-stream-v1",
			phase_b_enabled: true,
		});
		expect(v2.protocol_hash).not.toBe(v1.protocol_hash);
		const tampered = { ...v2, phase_b_enabled: false };
		expect(() => validateProtocol(tampered)).toThrow(/match|hash/i);
		expect(() => validateProtocol({ ...v2, phase_b_mode: "shadow" })).toThrow(/hash/i);
		expect(phaseBModeOf(v2)).toBe("active");
		expect(() => validateProtocol({ ...v2, phase_b_max_tokens: 65 })).toThrow(/phase_b_max_tokens/);
		const defaultMode = buildProtocol({
			runId: "20261219T000000Z-defaultmode",
			split: "dev",
			modelId: "test-model",
			modelVersion: "test-v1",
			datasetVersion: "x",
			datasetSha256: blind.sha256,
			datasetCount: 1,
			thinking: "off",
			decoding: {
				temperature: 0.2,
				top_p: 0.95,
				top_k: 40,
				min_p: 0.05,
				presence_penalty: 0,
				max_tokens: 512,
				seed_mode: "sha256-id-v1",
			},
			concurrency: 1,
			backendBuild: null,
			baseUrl: "http://127.0.0.1:1/v1",
			retryBackoffMs: 0,
			timeoutMs: 5000,
			codeCommit: null,
			collectionProtocol: "text-collect-v2",
		});
		expect(defaultMode).toMatchObject({ phase_b_enabled: true, phase_b_mode: "active", phase_b_max_tokens: 64 });
	});

	test("v2 streaming runner accepts D, records stages/recovery_kind, seals with v2 receipt and detects tamper", async () => {
		const server = await startSseReplyServer({
			reply: () =>
				sseBody({
					reasoningContent: "推理完成，答案为 B。",
					content: 'FINAL_ANSWER: ["B"]',
					splitContent: true,
				}),
		});
		const questions = [makeRecoveryQuestion("single"), { ...makeRecoveryQuestion("single"), id: "v8-single-2" }];
		const fixture = await makeV2Run({ questions, baseUrl: server.baseUrl });
		const summary = await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 2 });
		expect(summary).toMatchObject({ planned: 2, completed: 2, pending: 0, valid: 2, anomalies: 0 });
		expect(server.requests).toHaveLength(2);
		for (const req of server.requests) {
			expect(req.body.stream).toBe(true);
			expect(req.body.tools).toBeUndefined();
			expect(req.body.response_format).toBeUndefined();
			const messages = req.body.messages as { role: string; content: string }[];
			expect(messages[0].role).toBe("system");
			expect(messages[0].content).not.toMatch(/FINAL_ANSWER|submit_answer|JSON/);
			expect(messages[1].content).toContain("题目：");
		}
		const events = fixture.store.events;
		const intents = events.filter((e): e is RequestIntentEvent => e.type === "request_intent");
		const results = events.filter((e): e is RequestResultEvent => e.type === "request_result");
		expect(intents).toHaveLength(2);
		expect(results).toHaveLength(2);
		expect(intents.every((e) => e.base_phase === "a_solve" && e.phase === "a_solve")).toBe(true);
		expect(intents.every((e) => e.collection_stage === "A" && e.recovery_kind === "none")).toBe(true);
		expect(results.every((e) => e.status === "response" && e.partial === false)).toBe(true);
		expect(events.some((e) => e.type === "recovery_decision" && e.collection_stage === "D")).toBe(true);
		expect(events.every((e) => typeof e.collection_stage === "string")).toBe(true);
		expect(events.every((e) => typeof e.recovery_kind === "string")).toBe(true);
		expect(JSON.stringify(events)).not.toContain("reinference");
		const terminals = [...fixture.store.terminals.values()];
		expect(terminals.every((t) => t.outcome === "valid" && t.recovery_kind === "deterministic")).toBe(true);
		// Stream records are durably written incrementally.
		for (const intent of intents) {
			const streamPath = join(fixture.runDir, "streams", `${intent.attempt_id}.jsonl`);
			expect((await readFile(streamPath, "utf8")).trim().split("\n").length).toBeGreaterThan(0);
		}
		await fixture.store.flush();
		const receiptPath = join(fixture.root, "receipt-v2.json");
		const sealStarted = await sealTextRun(fixture.runDir, { receiptPath });
		expect(sealStarted.seal.seal_version).toBe("text-seal-v2");
		expect("streams_sha256" in sealStarted.seal).toBe(true);
		const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;
		expect(receipt.receipt_version).toBe("text-seal-receipt-v2");
		const verified = await verifySealReceipt(receiptPath, fixture.runDir);
		expect(verified.seal.seal_version).toBe("text-seal-v2");
		await expect(verifyTextRunSeal(fixture.runDir)).resolves.toMatchObject({
			seal: { seal_version: "text-seal-v2" },
		});
		// Tampering with the stream sidecar or events invalidates the v2 seal.
		const streamFile = join(fixture.runDir, "streams", `${intents[0].attempt_id}.jsonl`);
		const originalStream = await readFile(streamFile);
		await appendFile(streamFile, '{"tamper":true}\n');
		await expect(verifySealReceipt(receiptPath, fixture.runDir)).rejects.toThrow(/streams_sha256|seal/i);
		await writeFile(streamFile, originalStream);
		await expect(verifySealReceipt(receiptPath, fixture.runDir)).resolves.toBeTruthy();
		const eventsPath = join(fixture.runDir, "events.jsonl");
		const originalEvents = await readFile(eventsPath);
		await appendFile(eventsPath, "\n");
		await expect(verifySealReceipt(receiptPath, fixture.runDir)).rejects.toThrow();
		await writeFile(eventsPath, originalEvents);
	});

	test("v2 resume does not resend saved attempts and remains idempotent after completion", async () => {
		const server = await startSseReplyServer({
			reply: () => sseBody({ content: 'FINAL_ANSWER: ["B"]' }),
		});
		const questions = [makeRecoveryQuestion("single"), { ...makeRecoveryQuestion("single"), id: "v8-single-2" }];
		const fixture = await makeV2Run({ questions, baseUrl: server.baseUrl });
		const firstTerminal = await runQuestionV2(questions[0], fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(firstTerminal.outcome).toBe("valid");
		expect(server.requests).toHaveLength(1);
		await fixture.store.flush();
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		const summary = await runTextBatch(reopened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(summary).toMatchObject({ planned: 2, completed: 2, valid: 2, anomalies: 0 });
		expect(server.requests).toHaveLength(2);
		const eventsAfter = await readFile(join(fixture.runDir, "events.jsonl"), "utf8");
		const terminalsAfter = await readFile(join(fixture.runDir, "terminals.json"), "utf8");
		const reopenedAgain = await RunStore.open(fixture.runDir, { repairTail: true });
		const again = await runTextBatch(reopenedAgain, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(again.completed).toBe(2);
		expect(server.requests).toHaveLength(2);
		expect(await readFile(join(fixture.runDir, "events.jsonl"), "utf8")).toBe(eventsAfter);
		expect(await readFile(join(fixture.runDir, "terminals.json"), "utf8")).toBe(terminalsAfter);
	});
});

describe("v2 Phase A -> B -> V runner, disabled/truncated paths and partial timeout", () => {
	test("legal fill B transcription is accepted by V and frozen request settings are present", async () => {
		const server = await startSseReplyServer({
			reply: (_body, index) =>
				index === 0
					? sseBody({ content: "先分别计算两个空。\n第一项为 30。\n第二项为 42。\n最终两个空分别是 30 和 42。" })
					: sseBody({ content: '{"status":"answered","answers":["30","42"]}' }),
		});
		const q: BlindQuestion = {
			...fillQuestion("v2-pb-fill"),
			question: "计算：第一个空是 ______，第二个空是 ______。",
			choices: {},
		};
		const fixture = await makeV2Run({ questions: [q], baseUrl: server.baseUrl });
		const terminal = await runQuestionV2(q, fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(terminal).toMatchObject({
			outcome: "valid",
			prediction: ["30", "42"],
			source: "v2_phase_b_verified",
			stage: "V",
			recovery_kind: "constrained_submit",
			attempts_used: 2,
		});
		expect(server.requests).toHaveLength(2);
		const phaseB = server.requests[1].body;
		expect(phaseB).toMatchObject({
			stream: true,
			temperature: 0,
			top_p: 1,
			top_k: 1,
			min_p: 0,
			presence_penalty: 0,
			max_tokens: 64,
			chat_template_kwargs: { enable_thinking: false },
		});
		expect(phaseB.tools).toBeUndefined();
		expect(phaseB.response_format).toMatchObject({ type: "json_schema" });
		const messages = phaseB.messages as { role: string; content: string }[];
		expect(messages[0].content).toBe(PHASE_B_SYSTEM);
		expect(messages[1].content).toContain("阶段A原文中的候选证据片段");
		expect(messages[1].content).toContain("### 候选证据片段");
		expect(messages[1].content).toContain("最终两个空分别是 30 和 42。");
		expect(messages[1].content).not.toContain("先分别计算两个空");
		expect(messages[1].content).not.toContain("第一项为 30");
		expect(messages[1].content).not.toContain("题目：计算");
		const events = fixture.store.events;
		expect(events.some((e) => e.type === "recovery_decision" && e.collection_stage === "B")).toBe(true);
		expect(events.some((e) => e.type === "recovery_decision" && e.collection_stage === "V")).toBe(true);
		expect(intentStages(fixture)).toEqual(["A", "B"]);
	});

	test("B UNDETERMINED keeps A anomaly; V rejects guessed values; B disabled never sends B", async () => {
		const undeterminedServer = await startSseReplyServer({
			reply: (_body, index) =>
				index === 0
					? sseBody({ content: "先分别计算两个空。\n第一项为 30。\n第二项为 42。\n最终两个空分别是 30 和 42。" })
					: sseBody({ content: '{"status":"undetermined"}' }),
		});
		const q: BlindQuestion = {
			...fillQuestion("v2-pb-undet"),
			question: "计算：第一个空是 ______，第二个空是 ______。",
			choices: {},
		};
		const undetFixture = await makeV2Run({ questions: [q], baseUrl: undeterminedServer.baseUrl });
		const undetTerminal = await runQuestionV2(q, undetFixture.store, {
			baseUrl: undeterminedServer.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(undetTerminal).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			source: "v2_phase_b_undetermined",
			attempts_used: 2,
		});
		expect(undeterminedServer.requests).toHaveLength(2);

		const guessServer = await startSseReplyServer({
			reply: (_body, index) =>
				index === 0
					? sseBody({ content: "先分别计算两个空。\n第一项为 30。\n第二项为 42。\n最终两个空分别是 30 和 42。" })
					: sseBody({ content: '{"status":"answered","answers":["30","43"]}' }),
		});
		const guessFixture = await makeV2Run({ questions: [q], baseUrl: guessServer.baseUrl });
		const guessTerminal = await runQuestionV2(q, guessFixture.store, {
			baseUrl: guessServer.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(guessTerminal).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			source: "v2_phase_b_v_rejected",
			stage: "V",
			attempts_used: 2,
		});
		expect(
			guessFixture.store.events.some(
				(e) => e.type === "recovery_decision" && e.action === "verify_phase_b" && e.outcome === "rejected",
			),
		).toBe(true);

		const disabledServer = await startSseReplyServer({
			reply: () =>
				sseBody({ content: "先分别计算两个空。\n第一项为 30。\n第二项为 42。\n最终两个空分别是 30 和 42。" }),
		});
		const disabledFixture = await makeV2Run({
			questions: [q],
			baseUrl: disabledServer.baseUrl,
			phaseBEnabled: false,
		});
		const disabledTerminal = await runQuestionV2(q, disabledFixture.store, {
			baseUrl: disabledServer.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(disabledTerminal).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			source: "v2_d_needs_reformat",
			attempts_used: 1,
		});
		expect(disabledServer.requests).toHaveLength(1);
		expect(intentStages(disabledFixture)).toEqual(["A"]);
	});

	test("truncated A never triggers B and High reasoning conclusion can lock deterministically", async () => {
		const truncatedServer = await startSseReplyServer({
			reply: () => sseBody({ content: "推导到一半，还没得到最终结果", finishReason: "length" }),
		});
		const q: BlindQuestion = {
			...fillQuestion("v2-trunc"),
			question: "计算：第一个空是 ______，第二个空是 ______。",
			choices: {},
		};
		const truncatedFixture = await makeV2Run({ questions: [q], baseUrl: truncatedServer.baseUrl });
		const truncatedTerminal = await runQuestionV2(q, truncatedFixture.store, {
			baseUrl: truncatedServer.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(truncatedTerminal).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			source: "v2_d_truncated",
			attempts_used: 1,
		});
		expect(truncatedServer.requests).toHaveLength(1);
		expect(intentStages(truncatedFixture)).toEqual(["A"]);

		const reasoningServer = await startSseReplyServer({
			reply: () =>
				sseBody({
					reasoningContent:
						"逐步推理：条件指出①③正确。\n\nTherefore, B is the correct answer.\n\nWait, check format only. Call submit_answer at the end.",
					content: "",
				}),
		});
		const reasoningQ = makeRecoveryQuestion("single");
		const reasoningFixture = await makeV2Run({
			questions: [reasoningQ],
			baseUrl: reasoningServer.baseUrl,
			thinking: "high",
		});
		const reasoningTerminal = await runQuestionV2(reasoningQ, reasoningFixture.store, {
			baseUrl: reasoningServer.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(reasoningTerminal).toMatchObject({
			outcome: "valid",
			prediction: ["B"],
			source: "v8_reasoning_conclusion",
			stage: "D",
			attempts_used: 1,
		});
		const events = reasoningFixture.store.events;
		const decision = events.find((e) => e.type === "recovery_decision" && e.stage === "D");
		expect(decision).toMatchObject({ stage: "D", collection_stage: "D" });
		const detail = (decision as { detail?: { channel?: string } }).detail;
		expect(detail?.channel).toBe("reasoning_conclusion");
		expect(serverBody(reasoningServer)).toMatchObject({
			stream: true,
			chat_template_kwargs: { enable_thinking: true },
		});
	});

	test("stream idle timeout retains partial text and records request_failed without B or R3", async () => {
		const server = await startStreamingServer(async ({ res }) => {
			res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
			res.write(sse(completionChunk({ role: "assistant", reasoning_content: "尚未得到最终结论，仅部分推理。" })));
			await delay(1000);
			if (!res.writableEnded) res.end();
		});
		const q = makeRecoveryQuestion("single");
		const fixture = await makeV2Run({
			questions: [q],
			baseUrl: server.baseUrl,
			idleTimeoutMs: 160,
			timeoutMs: 2000,
		});
		const terminal = await runQuestionV2(q, fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(terminal).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "request_failed",
			source: "v2_stream_partial_interrupted",
			attempts_used: 1,
		});
		expect(server.requests).toHaveLength(1);
		const result = fixture.store.events.find((e): e is RequestResultEvent => e.type === "request_result");
		expect(result).toBeDefined();
		expect(result?.partial).toBe(true);
		expect(result?.response?.reasoningContent).toContain("尚未得到最终结论");
		expect((result?.stream_meta as { idle_timed_out?: boolean } | undefined)?.idle_timed_out).toBe(true);
		expect(fixture.store.events.some((e) => e.type === "recovery_decision" && e.stage === "B")).toBe(false);
		expect(fixture.store.events.some((e) => e.type === "recovery_decision" && e.stage === "R3")).toBe(false);
	});

	test("missing DONE retains partial provenance while a complete visible final array can be recovered", async () => {
		const server = await startSseReplyServer({
			reply: () => sseBody({ content: 'FINAL_ANSWER: ["B"]', includeDone: false }),
		});
		const q = makeRecoveryQuestion("single");
		const fixture = await makeV2Run({ questions: [q], baseUrl: server.baseUrl });
		const terminal = await runQuestionV2(q, fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(terminal).toMatchObject({
			outcome: "valid",
			anomaly_reason: null,
			prediction: ["B"],
			source: "v12_closed_interrupted",
			attempts_used: 1,
			stage: "D",
		});
		expect(server.requests).toHaveLength(1);
		const result = fixture.store.events.find((e): e is RequestResultEvent => e.type === "request_result");
		expect(result?.partial).toBe(true);
		const decision = fixture.store.events.find((e) => e.type === "recovery_decision" && e.stage === "D") as
			| { detail?: { partial?: boolean; status?: string } }
			| undefined;
		expect(decision?.detail).toMatchObject({ partial: true, status: "valid" });
	});

	test("shadow Phase B sends the transcription request but never changes the D anomaly terminal", async () => {
		const server = await startSseReplyServer({
			reply: (_body, index) =>
				index === 0
					? sseBody({ content: "先分别计算两个空。\n第一项为 30。\n第二项为 42。\n最终两个空分别是 30 和 42。" })
					: sseBody({ content: '{"status":"answered","answers":["30","42"]}' }),
		});
		const q: BlindQuestion = {
			...fillQuestion("v2-shadow-fill"),
			question: "计算：第一个空是 ______，第二个空是 ______。",
			choices: {},
		};
		const fixture = await makeV2Run({ questions: [q], baseUrl: server.baseUrl, phaseBMode: "shadow" });
		const terminal = await runQuestionV2(q, fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(terminal).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			source: "v2_d_needs_reformat_shadow",
			stage: "D",
			attempts_used: 2,
			recovery_kind: "none",
		});
		expect(server.requests).toHaveLength(2);
		const events = fixture.store.events;
		const verify = events.find((e) => e.type === "recovery_decision" && e.action === "verify_phase_b") as
			| { outcome?: string; detail?: Record<string, unknown> }
			| undefined;
		expect(verify).toMatchObject({ outcome: "accepted" });
		expect(verify?.detail).toMatchObject({
			shadow: true,
			shadow_prediction: ["30", "42"],
			terminal_effect: "none",
		});
		expect(events.some((e) => e.type === "terminal" && e.terminal?.outcome === "valid")).toBe(false);
	});

	test("shadow Phase B also accepts a v10 parse_error candidate and keeps the D-only parse_error terminal", async () => {
		const server = await startSseReplyServer({
			reply: (_body, index) =>
				index === 0
					? sseBody({ content: "推导过程略。\n\n0" })
					: sseBody({ content: '{"status":"answered","answers":["0"]}' }),
		});
		const q: BlindQuestion = {
			...fillQuestion("v2-shadow-parse-error"),
			question: "UNIQUE_SHADOW_STEM_不应出现：3×(-1)+|-3| = ______．",
			choices: {},
		};
		const fixture = await makeV2Run({ questions: [q], baseUrl: server.baseUrl, phaseBMode: "shadow" });
		const terminal = await runQuestionV2(q, fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(terminal).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			source: "v2_d_parse_error_shadow",
			stage: "D",
			attempts_used: 2,
			recovery_kind: "none",
		});
		expect(server.requests).toHaveLength(2);
		const bRequest = server.requests[1];
		const serialized = JSON.stringify(bRequest.body);
		expect(serialized).not.toContain("UNIQUE_SHADOW_STEM_不应出现");
		expect(bRequest.body.stream).toBe(true);
		expect(bRequest.body.tools).toBeUndefined();
		expect(bRequest.body.temperature).toBe(0);
		expect((bRequest.body.max_tokens as number) <= 64).toBe(true);
		expect(bRequest.body.response_format).toMatchObject({ type: "json_schema" });
		const events = fixture.store.events;
		const schedule = events.find(
			(event) => event.type === "recovery_decision" && event.action === "schedule_phase_b",
		) as { outcome?: string; detail?: Record<string, unknown> } | undefined;
		expect(schedule).toMatchObject({ outcome: "parse_error" });
		expect(schedule?.detail).toMatchObject({
			d_status: "parse_error",
			candidate_rule: "v10_phase_b_standalone_value",
		});
		const verify = events.find((event) => event.type === "recovery_decision" && event.action === "verify_phase_b") as
			| { outcome?: string; detail?: Record<string, unknown> }
			| undefined;
		expect(verify).toMatchObject({ outcome: "accepted" });
		expect(verify?.detail).toMatchObject({
			shadow: true,
			shadow_prediction: ["0"],
			terminal_effect: "none",
		});
		expect(events.some((event) => event.type === "terminal" && event.terminal?.outcome === "valid")).toBe(false);
	});

	test("pure derivation parse_error without complete conclusion evidence never schedules Phase B", async () => {
		const server = await startSseReplyServer({
			reply: () => sseBody({ content: "计算如下：\n3×(-1)+|-3| = 0\n然后继续检查。" }),
		});
		const q: BlindQuestion = {
			...fillQuestion("v2-no-open-candidate"),
			question: "计算：3×(-1)+|-3| = ______．",
			choices: {},
		};
		const fixture = await makeV2Run({ questions: [q], baseUrl: server.baseUrl, phaseBMode: "shadow" });
		const terminal = await runQuestionV2(q, fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(terminal).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			source: "v2_d_parse_error",
			stage: "D",
			attempts_used: 1,
		});
		expect(server.requests).toHaveLength(1);
		expect(
			fixture.store.events.some(
				(event) => event.type === "recovery_decision" && event.action === "schedule_phase_b",
			),
		).toBe(false);
	});

	test("length completion with partial=false never schedules Phase B in the v2 runner", async () => {
		const server = await startSseReplyServer({
			reply: () => sseBody({ content: "最终答案分别是 30 和 42", finishReason: "length" }),
		});
		const q: BlindQuestion = {
			...fillQuestion("v2-length-no-b"),
			question: "计算：第一个空是 ______，第二个空是 ______。",
			choices: {},
		};
		const fixture = await makeV2Run({ questions: [q], baseUrl: server.baseUrl, phaseBMode: "shadow" });
		const terminal = await runQuestionV2(q, fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(server.requests).toHaveLength(1);
		expect(terminal).toMatchObject({
			outcome: "anomaly",
			source: "v2_d_truncated",
			stage: "D",
			attempts_used: 1,
		});
		expect(
			fixture.store.events.some((event) => event.type === "request_intent" && event.base_phase === "b_submit"),
		).toBe(false);
		expect(
			fixture.store.events.some(
				(event) => event.type === "recovery_decision" && event.action === "schedule_phase_b",
			),
		).toBe(false);
	});

	test("active Phase B strictly rejects truncated, fenced, duplicate-key and extra-thinking responses", async () => {
		const q: BlindQuestion = {
			...fillQuestion("v2-b-reject"),
			question: "计算：第一个空是 ______，第二个空是 ______。",
			choices: {},
		};
		const cases: readonly {
			readonly name: string;
			readonly reply: string;
			readonly source: string;
			readonly stage: string;
		}[] = [
			{
				name: "truncated-envelope",
				reply: sseBody({
					content: '{"status":"answered","answers":["30","42"]',
					finishReason: "length",
				}),
				source: "v2_phase_b_response_rejected",
				stage: "B",
			},
			{
				name: "fenced-json",
				reply: sseBody({
					content: '```json\n{"status":"answered","answers":["30","42"]}\n```',
				}),
				source: "v2_phase_b_invalid_format",
				stage: "B",
			},
			{
				name: "duplicate-keys",
				reply: sseBody({
					content: '{"status":"answered","status":"answered","answers":["30","42"]}',
				}),
				source: "v2_phase_b_invalid_format",
				stage: "B",
			},
			{
				name: "extra-thinking",
				reply: sseBody({
					content: '{"status":"answered","answers":["30","42"]}',
					reasoningContent: "hidden extra reasoning",
				}),
				source: "v2_phase_b_response_rejected",
				stage: "B",
			},
		];
		for (const testCase of cases) {
			const server = await startSseReplyServer({
				reply: (_body, index) =>
					index === 0
						? sseBody({
								content: "先分别计算两个空。\n第一项为 30。\n第二项为 42。\n最终两个空分别是 30 和 42。",
							})
						: testCase.reply,
			});
			const fixture = await makeV2Run({ questions: [q], baseUrl: server.baseUrl });
			const terminal = await runQuestionV2(q, fixture.store, {
				baseUrl: server.baseUrl,
				apiKey: null,
				concurrency: 1,
			});
			expect(terminal, testCase.name).toMatchObject({
				outcome: "anomaly",
				anomaly_reason: "parse_error",
				source: testCase.source,
				stage: testCase.stage,
				attempts_used: 2,
				recovery_kind: "constrained_submit",
			});
			expect(server.requests, testCase.name).toHaveLength(2);
			expect(
				fixture.store.events.some((e) => e.type === "recovery_decision" && e.action === "verify_phase_b"),
				testCase.name,
			).toBe(true);
		}
	});

	test("resume rebuilds an unresolved intent from persisted stream fragments and never resends", async () => {
		const q = makeRecoveryQuestion("single");
		const fixture = await makeV2Run({ questions: [q], baseUrl: "http://127.0.0.1:9/v1" });
		const seed = deriveSeed(q.id);
		const body = buildV2ARequestBody({
			model_id: fixture.protocol.model_id,
			thinking: fixture.protocol.thinking,
			decoding: fixture.protocol.decoding,
			messages: buildAPromptMessages(q),
			seed,
		});
		const attemptId = `${sha256Hex(q.id).slice(0, 12)}-a1`;
		fixture.store.appendIntent({
			question_id: q.id,
			attempt_id: attemptId,
			attempt_no: 1,
			phase: "a_solve",
			base_phase: "a_solve",
			retry_of: null,
			seed,
			enable_thinking: false,
			request_sha256: requestSha256(body),
			request: body,
			collection_stage: "A",
			recovery_kind: "none",
		});
		fixture.store.appendStreamRecord(attemptId, {
			kind: "sse_chunk",
			text: 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
			at_ms: 0,
		});
		fixture.store.appendStreamRecord(attemptId, {
			kind: "token",
			channel: "content",
			delta: 'FINAL_ANSWER: ["B"]',
			index: null,
			at_ms: 1,
		});
		fixture.store.appendStreamRecord(attemptId, { kind: "done", at_ms: 2 });
		await fixture.store.flush();
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		const server = await startSseReplyServer({
			reply: () => {
				throw new Error("resume must not resend an unresolved intent");
			},
		});
		const terminal = await runQuestionV2(q, reopened, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(terminal).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "request_failed",
			source: "v2_stream_partial_interrupted",
			attempts_used: 1,
			stage: "D",
		});
		expect(server.requests).toHaveLength(0);
		const result = reopened.events.find((e): e is RequestResultEvent => e.type === "request_result");
		expect(result).toMatchObject({
			status: "response",
			partial: true,
			stream_meta: { recovered_from_stream: true },
		});
		// A conflicting derived token must never override the raw "ok" SSE frame.
		expect(result?.response?.content).toBe("ok");
		expect(result?.response?.raw).toMatchObject({ _stream: { recovered_from_stream: true } });
		expect(
			reopened.events.some(
				(e) =>
					e.type === "recovery_decision" &&
					e.action === "recover_unresolved_intent" &&
					e.outcome === "recovered_partial",
			),
		).toBe(true);
		const dDecision = reopened.events.find((e) => e.type === "recovery_decision" && e.stage === "D") as
			| { detail?: { status?: string; partial?: boolean; detail?: string } }
			| undefined;
		expect(dDecision?.detail).toMatchObject({
			status: "truncated",
			partial: true,
			detail: expect.stringMatching(/partial/i),
		});
		expect(reopened.events.filter((e) => e.type === "request_intent")).toHaveLength(1);
	});

	test("resume marks an empty unresolved intent interrupted and allows a bounded, recorded transport retry", async () => {
		const q = makeRecoveryQuestion("single");
		const fixture = await makeV2Run({ questions: [q], baseUrl: "http://127.0.0.1:9/v1" });
		const seed = deriveSeed(q.id);
		const body = buildV2ARequestBody({
			model_id: fixture.protocol.model_id,
			thinking: fixture.protocol.thinking,
			decoding: fixture.protocol.decoding,
			messages: buildAPromptMessages(q),
			seed,
		});
		const attemptId = `${sha256Hex(q.id).slice(0, 12)}-a1`;
		fixture.store.appendIntent({
			question_id: q.id,
			attempt_id: attemptId,
			attempt_no: 1,
			phase: "a_solve",
			base_phase: "a_solve",
			retry_of: null,
			seed,
			enable_thinking: false,
			request_sha256: requestSha256(body),
			request: body,
			collection_stage: "A",
			recovery_kind: "none",
		});
		await fixture.store.flush();
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		const server = await startSseReplyServer({
			reply: () => sseBody({ content: "最终答案：C。" }),
		});
		const terminal = await runQuestionV2(q, reopened, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(terminal).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			attempts_used: 2,
		});
		expect(server.requests).toHaveLength(1);
		expect(
			reopened.events.some((e) => e.type === "request_intent" && e.phase === "t_retry" && e.retry_of === attemptId),
		).toBe(true);
		expect(
			reopened.events.some(
				(e) =>
					e.type === "recovery_decision" &&
					e.action === "recover_unresolved_intent" &&
					e.outcome === "interrupted_no_stream_fragments",
			),
		).toBe(true);
	});

	test("stream persistence failure in the v2 runner fails fatal instead of silently dropping stream records", async () => {
		const server = await startSseReplyServer({
			reply: () => sseBody({ content: 'FINAL_ANSWER: ["B"]' }),
		});
		const q = makeRecoveryQuestion("single");
		const fixture = await makeV2Run({ questions: [q], baseUrl: server.baseUrl });
		const original = fixture.store.appendStreamRecord.bind(fixture.store);
		fixture.store.appendStreamRecord = () => {
			throw new Error("disk full on stream sidecar");
		};
		await expect(
			runQuestionV2(q, fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 }),
		).rejects.toThrow(/disk full|fatal|persistence/i);
		fixture.store.appendStreamRecord = original;
		expect(fixture.store.terminals.size).toBe(0);
		expect(fixture.store.events.some((e) => e.type === "request_result" && e.status === "fatal_error")).toBe(true);
	});
});

function intentStages(fixture: Awaited<ReturnType<typeof makeV2Run>>): string[] {
	return fixture.store.events
		.filter((e): e is RequestIntentEvent => e.type === "request_intent")
		.map((e) => String(e.collection_stage));
}

function serverBody(server: { readonly requests: Captured[] }): Record<string, unknown> {
	return server.requests[0]?.body ?? {};
}

describe("v2 CLI flag wiring and E2 cross-protocol comparison", () => {
	test("CLI text-run selects v2 protocol with --collection-protocol and seals with v2 receipt", async () => {
		const server = await startSseReplyServer({
			reply: () => sseBody({ content: 'FINAL_ANSWER: ["B"]' }),
		});
		const root = await mkdtemp(join(tmpdir(), "edubench-v2-cli-"));
		cleanup.push(() => rm(root, { recursive: true, force: true }));
		const question = makeRecoveryQuestion("single");
		const blindPath = join(root, "blind.json");
		await writeFile(blindPath, JSON.stringify([question]));
		const outputDir = join(root, "runs");
		const code = await runTextCommand("text-run", [
			"--no-shuffle",
			"--blind",
			blindPath,
			"--split",
			"dev",
			"--model",
			"test-model",
			"--model-version",
			"test-v1",
			"--dataset-version",
			"blind-v2-cli",
			"--base-url",
			server.baseUrl,
			"--thinking",
			"off",
			"--collection-protocol",
			"text-collect-v2",
			"--idle-timeout-ms",
			"1000",
			"--disable-phase-b",
			"--concurrency",
			"1",
			"--max-tokens",
			"512",
			"--timeout-ms",
			"5000",
			"--retry-backoff-ms",
			"0",
			"--output-dir",
			outputDir,
		]);
		expect(code, "text-run CLI exit").toBe(0);
		const entries = await readdir(outputDir);
		expect(entries).toHaveLength(1);
		const runDir = join(outputDir, entries[0]);
		const protocol = JSON.parse(await readFile(join(runDir, "protocol.json"), "utf8")) as Record<string, unknown>;
		expect(protocol).toMatchObject({
			run_protocol_version: "text-run-v3",
			prompt_version: "text-free-v3",
			recovery_version: "text-recover-v15",
			collection_protocol: "text-collect-v2",
			event_version: "text-stream-v1",
			phase_b_enabled: false,
			phase_b_mode: "off",
			idle_timeout_ms: 1000,
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await runTextCommand("text-run", ["--no-shuffle", "--resume", runDir])).toBe(0);
		const implicitResume = await runTextCommand("text-run", [
			"--no-shuffle",
			"--resume",
			runDir,
			"--collection-protocol",
			"text-collect-v1",
		]);
		const implicitResumeError = errorSpy.mock.calls.flat().map(String).join("\n");
		expect(implicitResume, "v2 resume with explicit v1 must be rejected").toBe(1);
		expect(implicitResumeError).toMatch(
			/--collection-protocol does not match the saved run protocol.*saved=text-collect-v2.*requested=text-collect-v1/u,
		);
		errorSpy.mockRestore();
		expect(
			await runTextCommand("text-run", [
				"--no-shuffle",
				"--resume",
				runDir,
				"--collection-protocol",
				"text-collect-v2",
			]),
		).toBe(0);
		const receiptPath = join(root, "cli-receipt.json");
		expect(await runTextCommand("seal-run", ["--run-dir", runDir, "--receipt-out", receiptPath])).toBe(0);
		const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;
		expect(receipt.receipt_version).toBe("text-seal-receipt-v2");
	});

	test("CLI text-run resume rejects a run directory without a saved protocol instead of rebuilding it", async () => {
		const root = await mkdtemp(join(tmpdir(), "edubench-v2-missing-protocol-"));
		cleanup.push(() => rm(root, { recursive: true, force: true }));
		const orphanRunDir = join(root, "run-orphan");
		await mkdir(orphanRunDir, { recursive: true });
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const code = await runTextCommand("text-run", ["--no-shuffle", "--resume", orphanRunDir]);
		const message = errorSpy.mock.calls.flat().map(String).join("\n");
		errorSpy.mockRestore();
		expect(code).toBe(1);
		expect(message).toMatch(/Cannot read protocol\.json from run directory/u);
		await expect(readFile(join(orphanRunDir, "protocol.json"), "utf8")).rejects.toThrow();
	});

	test("E2 comparison accepts v1 vs v2 Prediction documents and reports config diff while enforcing shared bindings", async () => {
		const root = await mkdtemp(join(tmpdir(), "edubench-v2-compare-"));
		cleanup.push(() => rm(root, { recursive: true, force: true }));
		const questions = [
			{ ...makeRecoveryQuestion("single"), id: "cmp-1" },
			{ ...makeRecoveryQuestion("single"), id: "cmp-2" },
		];
		const blindPath = join(root, "blind.json");
		await writeFile(blindPath, JSON.stringify(questions));
		const blind = parseBlindDataset(JSON.stringify(questions), { split: "dev" });
		const goldPath = join(root, "gold.json");
		await writeFile(goldPath, goldText(questions.map((q) => goldRecord(q, ["B"]))));
		// v1 non-streaming server.
		const v1Server = await startMockServer(() => ({
			status: 200,
			body: completionOf({ content: 'FINAL_ANSWER: ["B"]' }),
		}));
		cleanup.push(() => v1Server.close());
		const v1Protocol = buildProtocol({
			runId: "20261219T000000Z-cmpv1",
			split: "dev",
			modelId: "test-model",
			modelVersion: "test-v1",
			datasetVersion: "blind-v2-test",
			datasetSha256: blind.sha256,
			datasetCount: blind.questions.length,
			thinking: "off",
			decoding: {
				temperature: 0.2,
				top_p: 0.95,
				top_k: 40,
				min_p: 0.05,
				presence_penalty: 0,
				max_tokens: 512,
				seed_mode: "sha256-id-v1",
			},
			concurrency: 1,
			backendBuild: null,
			baseUrl: v1Server.baseUrl,
			retryBackoffMs: 0,
			timeoutMs: 5000,
			codeCommit: null,
		});
		const v1RunDir = await createTextRun({
			outputRoot: join(root, "v1"),
			protocol: v1Protocol,
			blind,
		});
		const v1Store = await RunStore.open(v1RunDir, { repairTail: true });
		await runTextBatch(v1Store, { baseUrl: v1Server.baseUrl, apiKey: null, concurrency: 1 });
		await v1Store.flush();
		// v2 streaming server.
		const v2Server = await startSseReplyServer({
			reply: () => sseBody({ content: 'FINAL_ANSWER: ["B"]' }),
		});
		const v2ProtocolValue = v2Protocol({
			baseUrl: v2Server.baseUrl,
			blindSha: blind.sha256,
			count: blind.questions.length,
			runId: "20261219T000000Z-cmpv2",
		});
		const v2RunDir = await createTextRun({
			outputRoot: join(root, "v2"),
			protocol: v2ProtocolValue,
			blind,
		});
		const v2Store = await RunStore.open(v2RunDir, { repairTail: true });
		await runTextBatch(v2Store, { baseUrl: v2Server.baseUrl, apiKey: null, concurrency: 1 });
		await v2Store.flush();
		const v1Scored = await scoreTextRun({
			runDir: v1RunDir,
			goldPath,
			outDir: join(root, "v1-pred"),
		});
		const v2Scored = await scoreTextRun({
			runDir: v2RunDir,
			goldPath,
			outDir: join(root, "v2-pred"),
		});
		const comparison = await comparePredictionFiles({
			basePath: v1Scored.predictionsPath,
			targetPath: v2Scored.predictionsPath,
			blindPath,
			experiment: "E2",
		});
		expect(comparison.experiment).toBe("E2");
		expect(comparison.config_diff).toMatchObject({
			different_protocol_hash: true,
			different_collection_protocol: true,
			base_collection_protocol: "text-collect-v1",
			target_collection_protocol: "text-collect-v2",
			different_prompt_version: true,
			different_recovery_version: true,
			base_prompt_version: "text-prompt-v3",
			target_prompt_version: "text-free-v3",
			base_recovery_version: "text-recover-v7",
			target_recovery_version: "text-recover-v15",
			cross_protocol_identity: true,
		});
		expect(comparison.common_size).toBe(2);
		expect(comparison.delta.direction).toBe("target_minus_base");
		await expect(
			comparePredictionFiles({
				basePath: v1Scored.predictionsPath,
				targetPath: v2Scored.predictionsPath,
				blindPath,
			}),
		).rejects.toThrow(/collection_protocol|E2/i);
		const v2Doc = JSON.parse(await readFile(v2Scored.predictionsPath, "utf8")) as Record<string, unknown>;
		const v2Config = v2Doc.config as Record<string, unknown>;
		const collectionOnlyBase = {
			...v2Doc,
			config: { ...v2Config, collection_protocol: "text-collect-v1" },
		};
		expect(() => comparePredictionDocuments(collectionOnlyBase, v2Doc, blind)).toThrow(/collection_protocol|E2/i);
		const collectionOnly = comparePredictionDocuments(collectionOnlyBase, v2Doc, blind, undefined, {
			allowCrossProtocol: true,
		});
		expect(collectionOnly.config_diff).toMatchObject({
			different_collection_protocol: true,
			different_prompt_version: false,
			different_recovery_version: false,
			cross_protocol_identity: true,
		});
		const reversedV2 = {
			...v2Doc,
			predictions: [...(v2Doc.predictions as unknown[])].reverse(),
		};
		expect(() =>
			comparePredictionDocuments(v2Doc, reversedV2, blind, undefined, {
				allowCrossProtocol: true,
			}),
		).toThrow(/order|id sets/i);
		const otherGoldPath = join(root, "gold-other.json");
		await writeFile(otherGoldPath, goldText(questions.map((q) => goldRecord(q, ["A"]))));
		const v2OtherGold = await scoreTextRun({
			runDir: v2RunDir,
			goldPath: otherGoldPath,
			outDir: join(root, "v2-pred-other-gold"),
		});
		await expect(
			comparePredictionFiles({
				basePath: v1Scored.predictionsPath,
				targetPath: v2OtherGold.predictionsPath,
				blindPath,
				experiment: "E2",
			}),
		).rejects.toThrow(/gold/i);
		const compareOut = join(root, "compare-e2.json");
		expect(
			await runTextCommand("compare-predictions", [
				"--base",
				v1Scored.predictionsPath,
				"--target",
				v2Scored.predictionsPath,
				"--blind",
				blindPath,
				"--experiment",
				"E2",
				"--out",
				compareOut,
			]),
		).toBe(0);
		const cliComparison = JSON.parse(await readFile(compareOut, "utf8")) as {
			experiment?: string;
			config_diff?: { different_protocol_hash?: boolean };
		};
		expect(cliComparison.experiment).toBe("E2");
		expect(cliComparison.config_diff?.different_protocol_hash).toBe(true);
		await expect(
			comparePredictionFiles({
				basePath: v1Scored.predictionsPath,
				targetPath: v2Scored.predictionsPath,
				blindPath,
				experiment: "E3",
			}),
		).rejects.toThrow(/E2/);
	});

	test("v1 --no-reinference sends one request, records would_reinfer and never sends R3", async () => {
		const server = await startMockServer(() => ({
			status: 200,
			body: completionOf({ content: "推导到一半，尚未得到答案", finish_reason: "length" }),
		}));
		cleanup.push(() => server.close());
		const root = await mkdtemp(join(tmpdir(), "edubench-v1-noreinfer-"));
		cleanup.push(() => rm(root, { recursive: true, force: true }));
		const blindPath = join(root, "blind.json");
		await writeFile(blindPath, JSON.stringify([makeRecoveryQuestion("single")]));
		const outputDir = join(root, "runs");
		const code = await runTextCommand("text-run", [
			"--no-shuffle",
			"--blind",
			blindPath,
			"--split",
			"dev",
			"--model",
			"test-model",
			"--model-version",
			"test-v1",
			"--dataset-version",
			"blind-v1-noreinfer",
			"--base-url",
			server.baseUrl,
			"--thinking",
			"off",
			"--concurrency",
			"1",
			"--max-tokens",
			"512",
			"--timeout-ms",
			"5000",
			"--retry-backoff-ms",
			"0",
			"--output-dir",
			outputDir,
			"--no-reinference",
			"--collection-protocol",
			"text-collect-v1",
		]);
		expect(code).toBe(0);
		expect(server.requests).toHaveLength(1);
		const entries = await readdir(outputDir);
		const runDir = join(outputDir, entries[0]);
		const protocol = JSON.parse(await readFile(join(runDir, "protocol.json"), "utf8")) as Record<string, unknown>;
		expect(protocol).toMatchObject({
			run_protocol_version: "text-run-v2",
			recovery_version: "text-recover-v7",
			no_reinference: true,
		});
		const lines = (await readFile(join(runDir, "events.jsonl"), "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(lines.some((event) => event.type === "request_intent" && event.phase === "r3_reinference")).toBe(false);
		const wouldReinfer = lines.find(
			(event) => event.type === "recovery_decision" && event.action === "would_reinfer",
		) as { detail?: { disabled_by?: string; detail?: string } } | undefined;
		expect(wouldReinfer?.detail).toMatchObject({ disabled_by: "no_reinference" });
		expect(lines.filter((event) => event.type === "request_intent")).toHaveLength(1);
	});

	test("v1 --no-reinference suppresses uncertain timeout T retries and records request_failed", async () => {
		const server = await startMockServer(() => ({
			status: 200,
			body: completionOf({ content: "late response after client timeout" }),
			delayMs: 160,
		}));
		cleanup.push(() => server.close());
		const q = makeRecoveryQuestion("single");
		const blind = parseBlindDataset(JSON.stringify([q]), { split: "dev" });
		const protocol = buildProtocol({
			runId: "20261219T000000Z-noreinfer-timeout",
			split: "dev",
			modelId: "test-model",
			modelVersion: "test-v1",
			datasetVersion: "blind-v1-timeout",
			datasetSha256: blind.sha256,
			datasetCount: 1,
			thinking: "off",
			decoding: {
				temperature: 0.2,
				top_p: 0.95,
				top_k: 40,
				min_p: 0.05,
				presence_penalty: 0,
				max_tokens: 512,
				seed_mode: "sha256-id-v1",
			},
			concurrency: 1,
			backendBuild: null,
			baseUrl: server.baseUrl,
			retryBackoffMs: 0,
			timeoutMs: 30,
			codeCommit: null,
			noReinference: true,
		});
		const root = await mkdtemp(join(tmpdir(), "edubench-v1-timeout-"));
		cleanup.push(() => rm(root, { recursive: true, force: true }));
		const runDir = await createTextRun({ outputRoot: root, protocol, blind });
		const store = await RunStore.open(runDir, { repairTail: true });
		await runTextBatch(store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		const events = store.events;
		expect(
			events
				.filter((event): event is RequestIntentEvent => event.type === "request_intent")
				.map((event) => event.phase),
		).toEqual(["r0"]);
		expect(store.terminals.get(q.id)).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "request_failed",
			source: "request_failed_no_response",
			attempts_used: 1,
		});
		const decision = events.find(
			(event) => event.type === "recovery_decision" && event.action === "transient_failure",
		) as { detail?: { retry_suppressed?: boolean; disabled_by?: string; error?: string } } | undefined;
		expect(decision?.detail).toMatchObject({
			retry_suppressed: true,
			disabled_by: "no_reinference",
		});
		expect(decision?.detail?.error).toMatch(/timed out/i);
	});
});
