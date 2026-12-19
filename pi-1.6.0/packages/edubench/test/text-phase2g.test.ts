import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { parseBlindDataset } from "../src/text-eval/blind.ts";
import { RECOVERY_VERSION } from "../src/text-eval/prompts.ts";
import { analyzeCompletion, verifyRepairResponse } from "../src/text-eval/recovery.ts";
import { runTextBatch } from "../src/text-eval/run.ts";
import { buildProtocol, createTextRun, RunStore, validateProtocol } from "../src/text-eval/storage.ts";
import type { DecodingConfig, ParsedCompletion } from "../src/text-eval/types.ts";
import {
	completionOf,
	fillQuestion,
	multipleQuestion,
	parsedCompletion,
	singleQuestion,
	startMockServer,
	toolCall,
} from "./text-fixtures.ts";

const single = singleQuestion("g-single");
const multi = multipleQuestion("g-multi");
const fill = fillQuestion("g-fill");

function analyze(question: Parameters<typeof analyzeCompletion>[0], input: Parameters<typeof parsedCompletion>[0]) {
	return analyzeCompletion(question, parsedCompletion(input));
}

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Phase 2G text-recover-v7 visible aliases and formatting", () => {
	test("uses the new recovery version and rejects runs bound to the old v4 version", () => {
		expect(RECOVERY_VERSION).toBe("text-recover-v7");
		const blind = parseBlindDataset(JSON.stringify([single]), { split: "dev" });
		const decoding: DecodingConfig = {
			temperature: 1.0,
			top_p: 0.95,
			top_k: 20,
			min_p: 0,
			presence_penalty: 1.5,
			max_tokens: 512,
			seed_mode: "sha256-id-v1",
		};
		const protocol = buildProtocol({
			runId: "phase2g-version",
			split: "dev",
			modelId: "qwen3.5-2b",
			modelVersion: "fixture",
			datasetVersion: "phase2g",
			datasetSha256: blind.sha256,
			datasetCount: 1,
			thinking: "off",
			decoding,
			concurrency: 1,
			backendBuild: "b11669-fixture",
			baseUrl: "http://127.0.0.1:1/v1",
			retryBackoffMs: 0,
			timeoutMs: 5000,
		});
		expect(protocol.recovery_version).toBe("text-recover-v7");
		expect(validateProtocol(protocol).recovery_version).toBe("text-recover-v7");
		expect(() => validateProtocol({ ...protocol, recovery_version: "text-recover-v4" })).toThrow(
			/Unsupported recovery_version/,
		);
	});

	test("accepts paired bold markers and Final Answer case/space variants with conflict checking", () => {
		expect(analyze(single, { content: "Final Answer: D" })).toMatchObject({
			status: "valid",
			prediction: ["D"],
			source: "r1_visible_alias",
		});
		expect(analyze(single, { content: "final    answer : D" })).toMatchObject({
			status: "valid",
			prediction: ["D"],
			source: "r1_visible_alias",
		});
		expect(analyze(single, { content: "**最终答案：** B" })).toMatchObject({
			status: "valid",
			prediction: ["B"],
			source: "r1_visible_alias",
		});
		expect(analyze(single, { content: "**最终答案**：C" })).toMatchObject({
			status: "valid",
			prediction: ["C"],
			source: "r1_visible_alias",
		});
		expect(analyze(single, { content: "**Final Answer:** D" })).toMatchObject({
			status: "valid",
			prediction: ["D"],
			source: "r1_visible_alias",
		});
		expect(analyze(fill, { content: "**最终答案：** 1/(x+3)" })).toMatchObject({
			status: "valid",
			prediction: ["1/(x+3)"],
			source: "r1_visible_alias",
		});
		expect(analyze(fill, { content: "Final Answer: 18" })).toMatchObject({
			status: "valid",
			prediction: ["18"],
			source: "r1_visible_alias",
		});
		expect(analyze(single, { content: 'Final Answer: D\nFINAL_ANSWER: ["A"]' })).toMatchObject({
			status: "conflict",
		});
		expect(
			analyze(single, {
				content: "**最终答案：** B",
				tool_calls: [toolCall("submit_answer", { prediction: ["C"] })],
			}),
		).toMatchObject({ status: "conflict" });
		expect(analyze(single, { content: '**最终答案：** B\nFINAL_ANSWER: ["B"]' })).toMatchObject({
			status: "valid",
			prediction: ["B"],
		});
	});

	test("rejects unpaired, nested or quoted bold markers without falling back to bare fill or last-letter answers", () => {
		for (const content of [
			"**最终答案： 1/2",
			"***最终答案：*** 1/2",
			"**1/2",
			"> **最终答案：** 1/2",
			'" Final Answer: 1/2"',
		]) {
			expect(analyze(fill, { content })).not.toMatchObject({ status: "valid" });
		}
		// Phase 3A H1: a complete cross-line terminal heading is accepted; ambiguous/conflicting pairs stay rejected.
		expect(analyze(fill, { content: "**最终答案：**\n1/2" })).toMatchObject({
			status: "valid",
			prediction: ["1/2"],
			source: "r1_content_marker+r1_header_payload+r1_bold_whole",
		});
		expect(analyze(single, { content: "**最终答案：**\nD" })).toMatchObject({
			status: "valid",
			prediction: ["D"],
			source: "r1_content_marker+r1_header_payload+r1_bold_whole",
		});
		expect(analyze(single, { content: "**最终答案：**\nD 或 B" })).toMatchObject({ status: "parse_error" });
		expect(analyze(single, { content: '**最终答案：**\nD\nFINAL_ANSWER: ["B"]' })).toMatchObject({
			status: "conflict",
		});
		expect(analyze(single, { content: "**最终答案： D" })).not.toMatchObject({ status: "valid" });
		expect(analyze(single, { content: "> Final Answer: D" })).not.toMatchObject({ status: "valid" });
		expect(analyze(single, { content: "他说“Final Answer: D”" })).not.toMatchObject({ status: "valid" });
		// Mathematical exponent syntax without marker words is still a normal standalone fill value.
		expect(analyze(fill, { content: "x**2" })).toMatchObject({
			status: "valid",
			prediction: ["x**2"],
			source: "r1_standalone",
		});
	});

	test("strips one external sentence period only for clear choice keys and never for fill", () => {
		expect(analyze(single, { content: '最终答案是 D。\n\nFINAL_ANSWER: ["D"]' })).toMatchObject({
			status: "valid",
			prediction: ["D"],
		});
		expect(analyze(single, { content: '答案是 A。\n\nFINAL_ANSWER: ["A"]' })).toMatchObject({
			status: "valid",
			prediction: ["A"],
		});
		expect(analyze(single, { content: "答案：A." })).toMatchObject({ status: "valid", prediction: ["A"] });
		expect(analyze(single, { content: "答案：A．" })).toMatchObject({ status: "valid", prediction: ["A"] });
		expect(analyze(multi, { content: "答案：A、C。" })).toMatchObject({
			status: "valid",
			prediction: ["A", "C"],
		});
		expect(analyze(single, { content: '答案是 A。\nFINAL_ANSWER: ["C"]' })).toMatchObject({ status: "conflict" });
		expect(analyze(single, { content: "答案是 A。" })).toMatchObject({ status: "valid", prediction: ["A"] });
		const evidence = analyzeCompletion(single, parsedCompletion({ content: "答案是 A。" }));
		expect(evidence.declarationEvidence?.[0]).toMatchObject({
			channel: "content_marker",
			rules: ["r1_generic_marker", "r1_choice_punctuation"],
		});
		expect(analyze(fill, { content: "答案：1/2。" })).toMatchObject({
			status: "valid",
			prediction: ["1/2。"],
		});
		expect(analyze(fill, { content: "答案：1/2。" })).not.toMatchObject({ prediction: ["1/2"] });
		expect(analyze(single, { content: "答案：A。请解释" })).not.toMatchObject({ status: "valid" });
		expect(analyze(single, { content: "答案：A 或 C" })).toMatchObject({ status: "parse_error" });
		expect(analyze(single, { content: "答案：Z。" })).toMatchObject({ status: "invalid_format" });
	});

	test("accepts independent whole-line choice sentences and checks earlier ones for conflicts", () => {
		expect(analyze(single, { content: "本题选 C。" })).toMatchObject({
			status: "valid",
			prediction: ["C"],
			source: "r1_visible_alias+r1_choice_punctuation",
		});
		expect(analyze(single, { content: "因此正确答案是 C。" })).toMatchObject({
			status: "valid",
			prediction: ["C"],
		});
		expect(analyze(single, { content: "因此，正确答案为 C" })).toMatchObject({
			status: "valid",
			prediction: ["C"],
		});
		expect(analyze(single, { content: "本题选 C。\n解析过程\n因此正确答案是 C。" })).toMatchObject({
			status: "valid",
			prediction: ["C"],
			source: "r1_visible_alias+r1_choice_punctuation",
		});
		expect(analyze(single, { content: "本题选 A。\n解析过程\n因此正确答案是 C。" })).toMatchObject({
			status: "conflict",
		});
		expect(analyze(single, { content: "A. 甲\nB. 乙\n因此正确答案是 B。" })).toMatchObject({
			status: "valid",
			prediction: ["B"],
		});
		expect(analyze(multi, { content: "本题选 A、C。" })).toMatchObject({
			status: "valid",
			prediction: ["A", "C"],
		});
		expect(analyze(single, { content: "本题选 A、C。" })).toMatchObject({ status: "invalid_format" });
		expect(analyze(single, { content: "本题选 Z。" })).toMatchObject({ status: "invalid_format" });
		expect(analyze(single, { content: "本题选 A 或 C" })).toMatchObject({ status: "parse_error" });
		expect(analyze(fill, { content: "本题选 C。" })).not.toMatchObject({ status: "valid" });
		expect(analyze(single, { content: "经过分析，我认为答案是 C" })).not.toMatchObject({ status: "valid" });
		expect(analyze(single, { content: "所以正确答案是 C" })).not.toMatchObject({ status: "valid" });
		expect(analyze(fill, { content: "答案应该是 1/2" })).not.toMatchObject({ status: "valid" });
		expect(analyze(fill, { content: "我觉得是 1/2" })).not.toMatchObject({ status: "valid" });
		expect(analyze(fill, { content: "改口：1/2" })).not.toMatchObject({ status: "valid" });
		expect(analyze(fill, { content: "FINAL_ANSWER: 1/2。改口：3/4" })).not.toMatchObject({ status: "valid" });
		expect(analyze(fill, { content: "**最终答案：** 1/2 **" })).not.toMatchObject({ status: "valid" });
		expect(analyze(fill, { content: "**最终答案：** 2**3" })).toMatchObject({
			status: "valid",
			prediction: ["2**3"],
		});
		expect(analyze(single, { content: "解析：\nA. 9\nB. 10\nC. 11\nD. 12" })).not.toMatchObject({
			status: "valid",
		});
		expect(analyze(single, { content: "A. 9" })).toMatchObject({ status: "valid", prediction: ["A"] });
	});

	test("recovers fill-blank numeric arrays with original lexemes only in explicit submission contexts", () => {
		expect(analyze(fill, { content: "FINAL_ANSWER: [18]" })).toMatchObject({
			status: "valid",
			prediction: ["18"],
			source: "r1_content_marker+r1_numeric_lexeme",
		});
		expect(analyze(fill, { content: "FINAL_ANSWER: [-4]" })).toMatchObject({
			status: "valid",
			prediction: ["-4"],
		});
		expect(analyze(fill, { content: 'Final Answer: [-0,1.00,2e-3,9007199254740993,"x","x"]' })).toMatchObject({
			status: "valid",
			prediction: ["-0", "1.00", "2e-3", "9007199254740993", "x", "x"],
			source: "r1_visible_alias+r1_numeric_lexeme",
		});
		expect(analyze(fill, { content: "FINAL_ANSWER: [1.00]" })).toMatchObject({
			status: "valid",
			prediction: ["1.00"],
		});
		expect(analyze(fill, { content: "FINAL_ANSWER: [1]" })).toMatchObject({
			status: "valid",
			prediction: ["1"],
		});
		expect(analyze(fill, { content: "FINAL_ANSWER: [1]" })).not.toMatchObject({ prediction: ["1.00"] });
		expect(analyze(fill, { content: "FINAL_ANSWER: [18, true]" })).toMatchObject({ status: "invalid_format" });
		expect(analyze(fill, { content: "FINAL_ANSWER: [null]" })).toMatchObject({ status: "invalid_format" });
		expect(analyze(fill, { content: "FINAL_ANSWER: [{}]" })).toMatchObject({ status: "invalid_format" });
		expect(analyze(fill, { content: "FINAL_ANSWER: [[18]]" })).toMatchObject({ status: "invalid_format" });
		expect(analyze(fill, { content: 'FINAL_ANSWER: [18, ""]' })).toMatchObject({ status: "invalid_format" });
		expect(analyze(fill, { content: "FINAL_ANSWER: [1e999]" })).toMatchObject({ status: "invalid_format" });
		expect(analyze(fill, { content: "FINAL_ANSWER: [01]" })).not.toMatchObject({ status: "valid" });
		expect(analyze(fill, { content: "FINAL_ANSWER: [18" })).not.toMatchObject({ status: "valid" });
		expect(analyze(fill, { content: "[18]" })).toMatchObject({ status: "invalid_format" });
		expect(analyze(fill, { content: "推导过程\n[18]" })).not.toMatchObject({ status: "valid" });
		expect(analyze(single, { content: "FINAL_ANSWER: [18]" })).toMatchObject({ status: "invalid_format" });
		expect(
			analyze(fill, {
				content: "",
				tool_calls: [toolCall("submit_answer", { prediction: [18] })],
			}),
		).toMatchObject({ status: "valid", prediction: ["18"], source: "r1_tool_call+r1_numeric_lexeme" });
		const rawTool = parsedCompletion({
			content: "",
			tool_calls: [
				{
					id: "call_raw",
					type: "function",
					function: { name: "submit_answer", arguments: '{"prediction":[-0,1.00,2e-3]}' },
				},
			],
		});
		expect(analyzeCompletion(fill, rawTool)).toMatchObject({
			status: "valid",
			prediction: ["-0", "1.00", "2e-3"],
			source: "r1_tool_call+r1_numeric_lexeme",
		});
		const parsedNumberObject = {
			...parsedCompletion({ content: "" }),
			toolCalls: [
				{
					id: "call_obj",
					type: "function",
					function: { name: "submit_answer", arguments: { prediction: [18] } },
				},
			],
		} as unknown as ParsedCompletion;
		expect(analyzeCompletion(fill, parsedNumberObject)).toMatchObject({ status: "invalid_format" });
	});

	test("supports complete terminal fence variants while rejecting malformed or non-terminal fences", () => {
		expect(analyze(single, { content: '```["A"]\n```' })).toMatchObject({
			status: "valid",
			prediction: ["A"],
			source: "r1_terminal_fence",
		});
		expect(analyze(single, { content: '推导\n\n```["A"]\n```  ' })).toMatchObject({
			status: "valid",
			prediction: ["A"],
			source: "r1_terminal_fence",
		});
		expect(analyze(single, { content: '推导\r\n```["A"]\r\n```\r\n' })).toMatchObject({
			status: "valid",
			prediction: ["A"],
		});
		expect(analyze(fill, { content: "推导\n```[18]\n```" })).toMatchObject({
			status: "valid",
			prediction: ["18"],
			source: "r1_terminal_fence+r1_numeric_lexeme",
		});
		expect(analyze(single, { content: '推理结束\n```\n["A"]\n```' })).toMatchObject({
			status: "valid",
			prediction: ["A"],
		});
		expect(analyze(single, { content: '推理结束\n```json\n["A"]\n```' })).toMatchObject({
			status: "valid",
			prediction: ["A"],
		});
		expect(analyze(fill, { content: "```json\n[18]\n```" })).toMatchObject({
			status: "valid",
			prediction: ["18"],
			source: "r1_content_json+r1_numeric_lexeme",
		});
		expect(analyze(single, { content: '推导\n```json\nFINAL_ANSWER: ["A"]\n```' })).toMatchObject({
			status: "valid",
			prediction: ["A"],
		});
		expect(analyze(single, { content: '格式示例：\n```json\nFINAL_ANSWER: ["A"]\n```' })).not.toMatchObject({
			status: "valid",
		});
		for (const content of [
			'```python\n["A"]\n```',
			'```["A"]\n``` 垃圾',
			'```["A"]\n["B"]\n```',
			'推导\n```["A"]\n```\n继续',
			'推导\n```json\n["A"]\n',
			'推导\n```["A"]\n',
			'格式示例：\n```json\n["B"]\n```',
			'此前撤回该答案。\n```json\n["B"]\n```',
		]) {
			expect(analyze(single, { content })).not.toMatchObject({ status: "valid" });
		}
		expect(analyze(single, { content: '推导\n```json\n["A"]\n```\n```json\n["C"]\n```' })).toMatchObject({
			status: "conflict",
		});
		expect(analyze(single, { content: '推导\n```json\n["A"]\n```\n```json\n["A"]\n```' })).toMatchObject({
			status: "valid",
			prediction: ["A"],
		});
		const fenceEvidence = analyzeCompletion(single, parsedCompletion({ content: '推导\n\n```["A"]\n```' }));
		expect(fenceEvidence.declarationEvidence).toHaveLength(1);
		expect(fenceEvidence.declarationEvidence?.[0]).toMatchObject({
			channel: "terminal_fence",
			wrapper: "fused_fence",
			rules: ["r1_terminal_fence"],
		});
	});

	test("preserves the malformed empty visible submission as parse_error but isolated empty markers as missing", () => {
		const malformed =
			"的图象开口向上，对称轴为直线 $x=-2$。\n当 $x > -2$ 时，函数在对称轴右侧处于单调递增状态。\n\n提交结果：\n[答案]\n\nFinal Answer: ";
		expect(analyze(fill, { content: malformed })).toMatchObject({ status: "parse_error" });
		expect(analyze(fill, { content: "Final Answer: " })).toMatchObject({ status: "missing_prediction" });
		expect(analyze(fill, { content: "Final Answer:" })).toMatchObject({ status: "missing_prediction" });
		expect(analyze(single, { content: "Final Answer: " })).toMatchObject({ status: "missing_prediction" });
		expect(analyze(fill, { content: "提交结果：\n[答案]\n\nFinal Answer: " })).toMatchObject({
			status: "parse_error",
		});
	});

	test("keeps reasoning fallback on the original frozen marker and ignores new aliases/examples/retractions", () => {
		expect(
			analyze(single, {
				content: "",
				reasoning_content: '思考……\nFinal Answer: ["A"]',
			}),
		).not.toMatchObject({ status: "valid" });
		expect(
			analyze(single, {
				content: "",
				reasoning_content: "**最终答案：** A",
			}),
		).not.toMatchObject({ status: "valid" });
		expect(
			analyze(single, {
				content: "",
				reasoning_content: '思考……\nFINAL_ANSWER: ["A"]',
			}),
		).toMatchObject({
			status: "valid",
			prediction: ["A"],
			source: "r1_reasoning_marker",
			recoveredFromReasoning: true,
		});
		expect(
			analyze(single, {
				content: "",
				reasoning_content: '例如 FINAL_ANSWER: ["B"]\n这只是示例，不是最终答案',
			}),
		).toMatchObject({ status: "missing_prediction" });
		expect(
			analyze(single, {
				content: "",
				reasoning_content: 'FINAL_ANSWER: ["A"]\n等等，撤回。',
			}),
		).toMatchObject({ status: "missing_prediction" });
		expect(
			analyze(single, {
				content: "FINAL_ANSWER: 我不知道",
				reasoning_content: '思考……\nFINAL_ANSWER: ["A"]',
			}),
		).toMatchObject({ status: "missing_prediction" });
	});

	test("keeps R2 strict: new aliases only detect conflicts and cannot validate a non-compliant repair", () => {
		const fragment = {
			kind: "choice_tokens" as const,
			raw: "A",
			expectedValues: ["A"],
			sourceLine: "答案：A",
		};
		expect(verifyRepairResponse(single, parsedCompletion({ content: 'Final Answer: ["A"]' }), fragment).status).toBe(
			"rejected",
		);
		expect(verifyRepairResponse(single, parsedCompletion({ content: '**最终答案：** ["A"]' }), fragment).status).toBe(
			"rejected",
		);
		expect(
			verifyRepairResponse(
				single,
				parsedCompletion({
					content: 'Final Answer: ["A"]',
					tool_calls: [toolCall("submit_answer", { prediction: ["A"] })],
				}),
				fragment,
			).status,
		).toBe("accepted");
		expect(
			verifyRepairResponse(
				single,
				parsedCompletion({
					content: 'Final Answer: ["B"]',
					tool_calls: [toolCall("submit_answer", { prediction: ["A"] })],
				}),
				fragment,
			).status,
		).toBe("rejected");
		expect(
			verifyRepairResponse(
				single,
				parsedCompletion({
					content: "Final Answer: A",
					tool_calls: [toolCall("submit_answer", { prediction: ["A"] })],
				}),
				fragment,
			).status,
		).toBe("rejected");
		expect(
			verifyRepairResponse(
				single,
				parsedCompletion({
					content: "本题选 A。",
					tool_calls: [toolCall("submit_answer", { prediction: ["A"] })],
				}),
				fragment,
			).status,
		).toBe("rejected");
		const fillFragment = {
			kind: "fill_value" as const,
			raw: "18",
			expectedValues: ["18"],
			sourceLine: "答案：18",
		};
		expect(verifyRepairResponse(fill, parsedCompletion({ content: "FINAL_ANSWER: [18]" }), fillFragment).status).toBe(
			"rejected",
		);
		expect(
			verifyRepairResponse(multi, parsedCompletion({ content: 'FINAL_ANSWER: ["A", "C"]' }), {
				kind: "choice_tokens",
				raw: "A、C",
				expectedValues: ["A", "C"],
				sourceLine: "答案：A、C",
			}).status,
		).toBe("accepted");
	});

	test("maps new R1 formats to terminal stage R1/R3 while old markers remain R0", async () => {
		const root = await mkdtemp(join(tmpdir(), "edubench-phase2g-stage-"));
		roots.push(root);
		const blind = parseBlindDataset(
			JSON.stringify([
				singleQuestion("old-marker", { question: "OLD_MARKER_Q" }),
				singleQuestion("new-alias", { question: "NEW_ALIAS_Q" }),
				fillQuestion("numeric-fill", { question: "NUMERIC_FILL_Q ______．" }),
				singleQuestion("r3-alias", { question: "R3_ALIAS_Q" }),
			]),
			{ split: "dev" },
		);
		const decoding: DecodingConfig = {
			temperature: 1.0,
			top_p: 0.95,
			top_k: 20,
			min_p: 0,
			presence_penalty: 1.5,
			max_tokens: 512,
			seed_mode: "sha256-id-v1",
		};
		const protocol = buildProtocol({
			runId: "phase2g-stage",
			split: "dev",
			modelId: "qwen3.5-2b",
			modelVersion: "fixture",
			datasetVersion: "phase2g",
			datasetSha256: blind.sha256,
			datasetCount: 4,
			thinking: "high",
			decoding,
			concurrency: 1,
			backendBuild: "b11669-fixture",
			baseUrl: "http://127.0.0.1:1/v1",
			retryBackoffMs: 0,
			timeoutMs: 5000,
		});
		const runDir = await createTextRun({ outputRoot: join(root, "runs"), protocol, blind });
		const mock = await startMockServer((request) => {
			const text = JSON.stringify(request.body.messages);
			if (text.includes("上一次作答")) return { body: completionOf({ content: "**最终答案：** C" }) };
			if (text.includes("OLD_MARKER_Q")) return { body: completionOf({ content: 'FINAL_ANSWER: ["C"]' }) };
			if (text.includes("NEW_ALIAS_Q")) return { body: completionOf({ content: "最终答案是 C。" }) };
			if (text.includes("NUMERIC_FILL_Q")) return { body: completionOf({ content: "FINAL_ANSWER: [42]" }) };
			return { body: completionOf({ content: "推导未完成", finish_reason: "length" }) };
		});
		try {
			const store = await RunStore.open(runDir, { repairTail: true });
			const summary = await runTextBatch(store, { baseUrl: mock.baseUrl, apiKey: null, concurrency: 1 });
			expect(summary).toMatchObject({ planned: 4, completed: 4, pending: 0, valid: 4, anomalies: 0 });
			expect(store.terminals.get("old-marker")).toMatchObject({
				outcome: "valid",
				prediction: ["C"],
				stage: "R0",
				source: "r1_content_marker",
				attempts_used: 1,
			});
			expect(store.terminals.get("new-alias")).toMatchObject({
				outcome: "valid",
				prediction: ["C"],
				stage: "R1",
				source: "r1_generic_marker+r1_choice_punctuation",
				attempts_used: 1,
			});
			expect(store.terminals.get("numeric-fill")).toMatchObject({
				outcome: "valid",
				prediction: ["42"],
				stage: "R1",
				source: "r1_content_marker+r1_numeric_lexeme",
				attempts_used: 1,
			});
			expect(store.terminals.get("r3-alias")).toMatchObject({
				outcome: "valid",
				prediction: ["C"],
				stage: "R3",
				source: "r3_reinference:r1_visible_alias",
				attempts_used: 2,
			});
			const log = await readFile(join(runDir, "events.jsonl"), "utf8");
			expect(log).toContain("declaration_evidence");
			expect(log).not.toContain("GOLD_SENTINEL");
		} finally {
			await mock.close();
		}
	});
});
