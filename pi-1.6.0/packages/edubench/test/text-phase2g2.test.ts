import { describe, expect, test } from "vitest";
import { analyzeCompletion, verifyRepairResponse } from "../src/text-eval/recovery.ts";
import { fillQuestion, multipleQuestion, parsedCompletion, singleQuestion } from "./text-fixtures.ts";

const single = singleQuestion("h-single");
const multi = multipleQuestion("h-multi");
const fill = fillQuestion("h-fill");

function analyze(question: Parameters<typeof analyzeCompletion>[0], content: string, reasoning = "", finish = "stop") {
	return analyzeCompletion(
		question,
		parsedCompletion({ content, reasoning_content: reasoning, finish_reason: finish }),
	);
}

const invalid = (outcome: ReturnType<typeof analyzeCompletion>) =>
	["parse_error", "conflict", "missing_prediction", "invalid_format"].includes(outcome.status);

function expectValid(outcome: ReturnType<typeof analyzeCompletion>, prediction: readonly string[]) {
	expect(outcome.status).toBe("valid");
	if (outcome.status === "valid") expect(outcome.prediction).toEqual(prediction);
}

describe("Phase 2G-2 H1: visible declaration trust", () => {
	test("example: a marker introduced by a format-example line and negated afterwards is rejected", () => {
		expect(invalid(analyze(single, "以下只是格式示例：\nFinal Answer: D\n这不是最终答案。"))).toBe(true);
	});

	test("retracted: a bold final answer followed by a retraction is rejected", () => {
		expect(invalid(analyze(single, "**最终答案：** A\n撤回上述答案。"))).toBe(true);
	});

	test("abstained: a final answer followed by an independent abstention line is rejected", () => {
		expect(invalid(analyze(single, "Final Answer: A\n我不知道。"))).toBe(true);
	});

	test("old_abstention: visible abstention still wins over a hidden reasoning marker", () => {
		expect(invalid(analyze(single, "无法确定", 'FINAL_ANSWER: ["B"]', "length"))).toBe(true);
	});

	test("trailing_empty: a trailing empty final answer marker invalidates the earlier valid marker", () => {
		expect(invalid(analyze(single, 'FINAL_ANSWER: ["A"]\nFinal Answer:'))).toBe(true);
	});

	test("empty_heading: an empty heading immediately before a real submission stays a valid wrapper", () => {
		expectValid(analyze(single, '**Final Answer:**\nFINAL_ANSWER: ["C"]'), ["C"]);
	});

	test("false_conflict: a plain correct answer sentence matching the final marker is accepted", () => {
		expectValid(analyze(single, '最终答案是 D。\nFINAL_ANSWER: ["D"]'), ["D"]);
	});

	test("conflict_length: conflicting visible declarations remain a conflict even when finish_reason is length", () => {
		expect(invalid(analyze(single, '答案是 A。\nFINAL_ANSWER: ["C"]', "", "length"))).toBe(true);
	});

	test("keep_alias: an isolated paired bold final answer remains valid", () => {
		expectValid(analyze(single, "过程\n**最终答案：** A"), ["A"]);
	});

	test("mixed context: an example marker combined with a later real marker never yields a valid prediction", () => {
		expect(invalid(analyze(single, "格式示例：\nFinal Answer: D\n\nFinal Answer: A"))).toBe(true);
	});

	test("no extra request: a bracketed example declaration is a parse_error, not a repair fragment", () => {
		expect(analyze(multi, "格式示例：\nFINAL_ANSWER: [A, C]\n这不是最终答案。").status).toBe("parse_error");
	});

	test("incidental example words in the body do not invalidate a clean final marker", () => {
		expectValid(analyze(single, '例如当 x=1 时，f(x)=1。\nFINAL_ANSWER: ["A"]'), ["A"]);
	});
});

describe("Phase 2G-2 H2: conflict completeness and channel isolation", () => {
	test("conflicting_object: whole-content bare JSON object with disagreeing fields is rejected", () => {
		expect(invalid(analyze(single, '{"prediction":["A"],"selected_choices":["C"]}'))).toBe(true);
	});

	test("conflicting_object_tail: trailing bare JSON object with disagreeing fields is rejected", () => {
		expect(invalid(analyze(single, '过程\n{"prediction":["A"],"selected_choices":["C"]}'))).toBe(true);
	});

	test("same_object: whole-content bare JSON object with agreeing fields is valid", () => {
		expectValid(analyze(single, '{"prediction":["A"],"selected_choices":["A"]}'), ["A"]);
	});

	test("fence_then_alias: fence followed by a conflicting visible alias is rejected", () => {
		expect(invalid(analyze(single, '```json\n["B"]\n```\nFinal Answer: A'))).toBe(true);
	});

	test("alias_then_fence: visible alias followed by a conflicting fence is rejected", () => {
		expect(invalid(analyze(single, 'Final Answer: A\n```json\n["B"]\n```'))).toBe(true);
	});

	test("keep_fence: a terminal fused fence remains valid", () => {
		expectValid(analyze(single, '推导\n```["A"]\n```'), ["A"]);
	});

	test("reasoning_conflict: a hidden reasoning alias that disagrees with the frozen marker vetoes recovery", () => {
		expect(invalid(analyze(single, "", 'Final Answer: B\nFINAL_ANSWER: ["A"]'))).toBe(true);
	});

	test("reasoning_numeric_only: reasoning fallback keeps the old frozen grammar and rejects numeric arrays", () => {
		expect(invalid(analyze(fill, "", "FINAL_ANSWER: [18]"))).toBe(true);
	});

	test("reasoning_original: the original string-array frozen reasoning marker is unchanged", () => {
		expectValid(analyze(single, "", '推理结束\nFINAL_ANSWER: ["A"]'), ["A"]);
	});

	test("visible_numeric: visible fill-blank numeric lexemes keep their original spelling", () => {
		expectValid(analyze(fill, "FINAL_ANSWER: [-0,1.00,2e-3,9007199254740993]"), [
			"-0",
			"1.00",
			"2e-3",
			"9007199254740993",
		]);
	});

	test("R2_fragment: a bracketed multi-choice token list still needs format repair", () => {
		expect(analyze(multi, "FINAL_ANSWER: [A, C]").status).toBe("needs_reformat");
	});

	test("R2_clean: a strict JSON repair array matching the fragment is accepted", () => {
		const fragment = analyze(multi, "FINAL_ANSWER: [A, C]");
		expect(fragment.status).toBe("needs_reformat");
		if (fragment.status !== "needs_reformat") return;
		const repaired = verifyRepairResponse(
			multi,
			parsedCompletion({ content: 'FINAL_ANSWER: ["A","C"]' }),
			fragment.fragment,
		);
		expect(repaired.status).toBe("accepted");
	});

	test("R2_conflicting_fused: an extra fused fence with a conflicting array makes the repair rejected", () => {
		const fragment = analyze(multi, "FINAL_ANSWER: [A, C]");
		expect(fragment.status).toBe("needs_reformat");
		if (fragment.status !== "needs_reformat") return;
		const repaired = verifyRepairResponse(
			multi,
			parsedCompletion({ content: 'FINAL_ANSWER: ["A","C"]\n```["B"]\n```' }),
			fragment.fragment,
		);
		expect(repaired.status).toBe("rejected");
	});
});
