import { describe, expect, test } from "vitest";
import { analyzeCompletionV11, phaseBCandidateOf } from "../src/text-eval/recovery-v8.ts";
import {
	analyzeCompletionV12,
	analyzeCompletionV13,
	analyzeCompletionV14,
	analyzeCompletionV15,
} from "../src/text-eval/recovery-v12.ts";
import type { BlindQuestion } from "../src/text-eval/types.ts";
import { fillQuestion, multipleQuestion, parsedCompletion, singleQuestion, toolCall } from "./text-fixtures.ts";

// Labels describe what the assistant asserted. Some answers are deliberately wrong.
const single = singleQuestion("s");
const multiple = multipleQuestion("m");
const fill = fillQuestion("f");
const pair = fillQuestion("pair", { question: "按顺序填写 ____、____。" });
type Sample = readonly [BlindQuestion, string, string[] | null, ("length" | "partial")?];
const samples: Sample[] = [
	[single, "答案：A。更正：最终答案：B。", ["B"]],
	[single, "答案：A。\n更正：最终答案为 **D**。", ["D"]],
	[single, "答案：D。改为 B。更正：我选 A。", ["A"]],
	[single, "Answer: A. Correction: Final answer: C.", ["C"]],
	[single, "我选择选项 B，因为这项符合条件。", ["B"]],
	[single, "因此，本题应该选择的是Ｃ选项。", ["C"]],
	[single, "I would choose option D.", ["D"]],
	[single, "B 是正确的选项。", ["B"]],
	[single, "我选 B。答案：B。", ["B"]],
	[single, "答案：D。", ["D"]],
	[single, "答案：A。最终答案：C。", null],
	[single, "答案：A。更正：", null],
	[single, "答案：A。更正：可能是 B。", null],
	[single, "答案：A。撤回上述答案。", null],
	[single, "答案：A。等等，我不确定。", null],
	[single, "答案：B？", null],
	[single, "答案：B 不正确。", null],
	[single, "示例：答案：A。更正：答案：B。", null],
	[single, "如果选择 A，答案是 B。", null],
	[single, "答案：B 或 D。", null],
	[single, "答案：B。答案：Z。", null],
	[single, "答案：A。\n我选择 B。", null],
	[single, "最终答案：B。仅为示例。", null],
	[single, "<think>最终答案：B。</think>\n我选 C。", ["C"]],
	[single, "<think>最终答案：B。", null],
	[multiple, "我会选择 A、C 和 D。", ["A", "C", "D"]],
	[multiple, "正确选项为 B 和 D。", ["B", "D"]],
	[multiple, "答案：A、C。更正：最终答案：C 和 D。", ["C", "D"]],
	[multiple, "答案：D、A。\n答案：A 和 D。", ["A", "D"]],
	[multiple, "I choose options A and D.", ["A", "D"]],
	[multiple, "答案：A。", ["A"]],
	[multiple, "答案：A 或 B。", null],
	[multiple, "答案：A 和 C。最终答案：A。", null],
	[multiple, "答案：A 和 Z。", null],
	[multiple, "答案：A、B。更正：尚未确定。", null],
	[multiple, "答案：A 和 B，也可能是 C。", null],
	[multiple, "选择 A 和", null],
	[fill, "答案：$$\\boxed{\\frac{1}{2}}$$。", ["\\frac{1}{2}"]],
	[fill, "**最终答案：** \\[\\boxed{-3.00}\\]。", ["-3.00"]],
	[fill, "\\[\n \\boxed{a(a - 7)}\n\\]", ["a(a - 7)"]],
	[fill, "$$-5$$", ["-5"]],
	[fill, "答案：**-2**。解释：由题意可得。", ["-2"]],
	[fill, "答案：1/2，因为相加后值不变。", ["1/2"]],
	[fill, "答案：-4。更正：最终答案：+4。", ["+4"]],
	[fill, "最终答案为 `1.00`。", ["1.00"]],
	[fill, "答案：$3\\text{ cm}$。", ["3\\text{ cm}"]],
	[fill, "答案：$a > 9$。", ["a > 9"]],
	[fill, "答案：> 3", ["> 3"]],
	[fill, "答案：1.1×10<sup>16</sup>", ["1.1×10<sup>16</sup>"]],
	[fill, "答案：**光合作用**。解析：绿色植物可以合成有机物。", ["光合作用"]],
	[fill, "最终答案：0.50", ["0.50"]],
	[pair, "答案：**-3**、$2.00$。", ["-3", "2.00"]],
	[pair, "最终答案：$1$；$-5$。", ["1", "-5"]],
	[pair, 'FINAL_ANSWER: ["-0","1.00"]', ["-0", "1.00"]],
	[fill, "答案：$$\\boxed{3}$$ 或 $$\\boxed{4}$$。", null],
	[fill, "答案：$\\boxed{1/2}$，但也可能是 2。", null],
	[fill, "答案：\\boxed{\\frac{2}{3}", null],
	[fill, "答案：50。答案：51。", null],
	[fill, "答案：3。解释：上面的答案有误。", null],
	[fill, "答案：$$3", null],
	[fill, "示例：最终答案为 35。", null],
	[fill, "答案：未知，无法确定。", null],
	[fill, "计算过程如下：\n3 + 5 = 8\n接下来考虑另一种情况。", null],
	[pair, "答案：1、2 或 3。", null],
	[single, "最终答案：B。", ["B"], "length"],
	[single, 'FINAL_ANSWER: ["A"]', ["A"], "partial"],
	[single, "最终答案：D", ["D"], "partial"],
	[multiple, "最终答案：A、C。", ["A", "C"], "partial"],
	[fill, "最终答案：\\boxed{-3.25}", ["-3.25"], "length"],
	[fill, "最终答案：**12**。", ["12"], "partial"],
	[single, "可能是 B。还需要验证", null, "length"],
	[single, "答案：A。更正：", null, "length"],
	[single, "答案：A。等等，重新考虑", null, "partial"],
	[single, "B", null, "partial"],
	[multiple, "最终答案：A 和", null, "partial"],
	[multiple, "最终答案：A", null, "length"],
	[fill, "最终答案：-3", null, "partial"],
	[fill, "最终答案：\\frac{1}", null, "length"],
	[fill, "最终答案：$\\boxed{4}", null, "partial"],
];

function recover(analyze: typeof analyzeCompletionV11, [question, content, , end]: Sample) {
	return analyze(question, parsedCompletion({ content, finish_reason: end === "partial" ? "unknown" : end }), {
		partial: end === "partial",
	});
}

describe("blind recovery v12", () => {
	for (const sample of samples) {
		const [q, text, expected, end] = sample;
		test([q.id, end ?? "stop", text].join(" "), () => {
			const result = recover(analyzeCompletionV12, sample);
			if (expected === null) {
				expect(result.status).not.toBe("valid");
				expect(phaseBCandidateOf(result)).toBeNull();
			} else {
				expect(result).toMatchObject({ status: "valid", prediction: expected });
				if (result.status === "valid") expect(result.evidence.length).toBeGreaterThan(0);
			}
		});
	}
	test("reports omissions, substitutions and unsupported acceptance independently", () => {
		for (const analyze of [
			analyzeCompletionV11,
			analyzeCompletionV12,
			analyzeCompletionV13,
			analyzeCompletionV14,
			analyzeCompletionV15,
		]) {
			let missed = 0,
				wrong = 0,
				unsupported = 0;
			for (const sample of samples) {
				const result = recover(analyze, sample);
				const expected = sample[2];
				if (result.status !== "valid") {
					if (expected) missed++;
				} else if (!expected) unsupported++;
				else if (JSON.stringify(expected) !== JSON.stringify(result.prediction)) wrong++;
			}
			console.log(analyze.name, {
				count: samples.length,
				positive: samples.filter((sample) => sample[2]).length,
				missed,
				wrong,
				unsupported,
			});
			if (analyze !== analyzeCompletionV11)
				expect({ missed, wrong, unsupported }).toEqual({ missed: 0, wrong: 0, unsupported: 0 });
		}
	});
	test("keeps evidence offsets in the unmodified response after a correction", () => {
		const content = "推导略。\r\n答案：A。更正：最终答案：B。";
		const result = analyzeCompletionV12(single, parsedCompletion({ content }));
		expect(result.status).toBe("valid");
		expect(
			result.evidence.some(
				(ev) => ev.span && content.slice(ev.span.start, ev.span.end).includes("B") && ev.line === 2,
			),
		).toBe(true);
	});
	test("does not replace a conflicting tool answer or harvest interrupted reasoning", () => {
		const mixed = parsedCompletion({
			content: "答案：A。更正：答案：B。",
			tool_calls: [toolCall("submit_answer", { prediction: ["C"] })],
		});
		expect(analyzeCompletionV12(single, mixed).status).not.toBe("valid");
		const hidden = parsedCompletion({ content: "", reasoning_content: "最终答案：A。", finish_reason: "length" });
		expect(analyzeCompletionV12(single, hidden).status).not.toBe("valid");
	});
});
