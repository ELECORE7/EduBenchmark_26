import { describe, expect, test } from "vitest";
import { parseExtractPointerCompletion, verifyExtractPointerLine } from "../src/text-eval/extract-pointer.ts";
import { analyzeCompletion } from "../src/text-eval/recovery.ts";
import type { BlindQuestion } from "../src/text-eval/types.ts";
import { parsedCompletion } from "./text-fixtures.ts";

const base: BlindQuestion = {
	id: "synth",
	question_type: "single_choice",
	choices: { A: "甲", B: "乙", C: "丙", D: "丁" },
	school_stage: "x",
	grade: 1,
	subject: "x",
	question: "x",
};

function analyze(content: string, type: BlindQuestion["question_type"] = "single_choice") {
	const question: BlindQuestion =
		type === "fill_blank" ? { ...base, question_type: type, choices: {} } : { ...base, question_type: type };
	return analyzeCompletion(question, parsedCompletion({ content }));
}

const probes: readonly [
	name: string,
	content: string,
	type?: BlindQuestion["question_type"],
	expected?: "valid" | "reject",
][] = [
	["example_single_fence", '以下只是格式示例：\n```["B"]```'],
	["example_header_key", "以下只是格式示例：\n### 最终答案\n\nB"],
	["example_echo", '例如：\n最后一行输出 FINAL_ANSWER: ["A"]'],
	["example_suffix", "以下只是示例，对应选项 A。"],
	["example_fill_suffix", "以下只是示例，按空位顺序，答案为：[1,2]", "fill_blank"],
	["conflicting_fill_headers", "最终答案：\n5\n\n最终答案：\n6", "fill_blank"],
	["conflicting_multi_headers", "最终答案：\nA、B\n\n最终答案：\nC、D", "multiple_choice"],
	["conflicting_choice_headers", "最终答案：\nB\n\n最终答案：\nA"],
	["conflicting_single_fence_before", '```["A"]```\nFINAL_ANSWER: ["B"]'],
	["conflicting_single_fence_after", 'FINAL_ANSWER: ["B"]\n```["A"]```'],
	["conflicting_decision", "Final Decision: A\nFinal Answer: B"],
	["conflicting_prose", "结论，对应选项 A。\n最终答案：B"],
	["conflicting_tail", "就选 A。\n\n就选 B。"],
	["conflicting_inline", '最终答案为 A。这是我的最终选择。\nFINAL_ANSWER: ["B"]'],
	["code_fence_unclosed", "```python\n\nA"],
	["code_comment", "# 最终答案：B\nprint(1)"],
	["retracted_fence", '我撤回以下答案：\n```["A"]```'],
	["retracted_plain", "我撤回以下答案：\n\nA"],
	["negative_suffix", "这不是我的答案，对应选项 A。"],
	["same_fill_headers", "最终答案：\n5\n\n最终答案：\n5", "fill_blank", "valid"],
	["same_multi", "最终答案：\nA、B\n\n最终答案：\nB、A", "multiple_choice", "valid"],
	["trusted_single_fence", '```["B"]```', "single_choice", "valid"],
];

describe("Phase 3B text-recover-v7 Reviewer probe regressions (22/22)", () => {
	test("all 22 synthetic probes match expected valid/reject decisions", () => {
		expect(probes).toHaveLength(22);
		for (const [name, content, type = "single_choice", expected = "reject"] of probes) {
			const outcome = analyze(content, type);
			if (expected === "valid") {
				expect(outcome.status, name).toBe("valid");
			} else {
				expect(["valid", "needs_reformat", "truncated"], name).not.toContain(outcome.status);
			}
		}
	});

	test("same-value fill/multi headers merge; conflicting values remain conflict", () => {
		expect(analyze("最终答案：\n5\n\n最终答案：\n5", "fill_blank")).toMatchObject({
			status: "valid",
			prediction: ["5"],
		});
		expect(analyze("最终答案：\nA、B\n\n最终答案：\nB、A", "multiple_choice")).toMatchObject({
			status: "valid",
			prediction: ["A", "B"],
		});
		expect(analyze("最终答案：\n5\n\n最终答案：\n6", "fill_blank")).toMatchObject({ status: "conflict" });
		expect(analyze("最终答案：\nB\n\n最终答案：\nA")).toMatchObject({ status: "conflict" });
	});

	test("example/retraction lead-ins and unclosed fences cannot supply declarations", () => {
		for (const [name, content, type] of [
			["example_single_fence", '以下只是格式示例：\n```["B"]```', "single_choice"],
			["example_header_key", "以下只是格式示例：\n### 最终答案\n\nB", "single_choice"],
			["example_suffix", "以下只是示例，对应选项 A。", "single_choice"],
			["example_fill_suffix", "以下只是示例，按空位顺序，答案为：[1,2]", "fill_blank"],
			["retracted_fence", '我撤回以下答案：\n```["A"]```', "single_choice"],
			["retracted_plain", "我撤回以下答案：\n\nA", "single_choice"],
			["code_fence_unclosed", "```python\n\nA", "single_choice"],
			["code_comment", "# 最终答案：B\nprint(1)", "single_choice"],
		] as const) {
			expect(analyze(content, type).status, name).toBe("parse_error");
		}
	});

	test("earlier prose/tail/Final-Decision/inline declarations veto later different markers", () => {
		for (const [name, content] of [
			["conflicting_decision", "Final Decision: A\nFinal Answer: B"],
			["conflicting_prose", "结论，对应选项 A。\n最终答案：B"],
			["conflicting_tail", "就选 A。\n\n就选 B。"],
			["conflicting_inline", '最终答案为 A。这是我的最终选择。\nFINAL_ANSWER: ["B"]'],
		] as const) {
			expect(analyze(content).status, name).toBe("conflict");
		}
	});

	test("shadow extract-pointer rejects duplicate line keys and non-terminal selected lines", () => {
		expect(parseExtractPointerCompletion(parsedCompletion({ content: '{"line":0,"line":2}' }), 2)).toMatchObject({
			status: "rejected",
		});
		expect(verifyExtractPointerLine({ ...base, choices: { A: "7g", B: "9g" } }, "x=7g\n所以 y=9g", 1)).toMatchObject({
			status: "rejected",
		});
	});
});
