import { describe, expect, test } from "vitest";
import { parsePhaseBSubmission, phaseBCandidateOf } from "../src/text-eval/recovery-v8.ts";
import {
	analyzeCompletionV12,
	analyzeCompletionV15,
	collectorFor,
	verifyTranscription,
} from "../src/text-eval/recovery-v12.ts";
import type { BlindQuestion } from "../src/text-eval/types.ts";
import { fillQuestion, multipleQuestion, parsedCompletion, singleQuestion } from "./text-fixtures.ts";

const s = singleQuestion("s", { choices: { A: "猫", B: "狗", C: "鹿", D: "兔" } });
const m = multipleQuestion("m");
const f = fillQuestion("f");
const pair = fillQuestion("pair", { question: "填 ____，再填 ____。" });
test("v13 cleans only the explicit fill label while v12 still replays its original B decision", () => {
	const phaseA = parsedCompletion({ content: "最终填空答案为：$\\frac{3-3t}{1-t}$" });
	expect(collectorFor({ recovery_version: "text-recover-v12" })).toBe(analyzeCompletionV12);
	expect(phaseBCandidateOf(analyzeCompletionV12(f, phaseA))).not.toBeNull();
	const now = collectorFor({ recovery_version: "text-recover-v13" })(f, phaseA);
	expect(now).toMatchObject({ status: "valid", prediction: ["\\frac{3-3t}{1-t}"] });
	expect(phaseBCandidateOf(now)).toBeNull();
});
const formatted = fillQuestion("template", { question: "成本 ____ 和利润 ____，用（数值）和（数值）作答。" });
test("only explicitly declared numeric slots can have template parentheses removed", () => {
	const completion = parsedCompletion({ content: "最终两个空分别是（-5.00）和（+12）。" });
	const v13 = collectorFor({ recovery_version: "text-recover-v13" })(formatted, completion);
	expect(v13.status).not.toBe("valid");
	expect(analyzeCompletionV15(formatted, completion)).toMatchObject({ status: "valid", prediction: ["-5.00", "+12"] });
	expect(analyzeCompletionV15(pair, completion)).not.toMatchObject({ status: "valid", prediction: ["-5.00", "+12"] });
});
const uncertain: readonly [BlindQuestion, string][] = [
	[pair, "两个空分别是 12 和 5。\n最终两个空分别是 5 和 12。"],
	[pair, "两个空分别是 4 和 9。\n最终两个空分别是 4 和 10。"],
	[pair, "两个空分别是 4 和 9。\n我撤回答案。\n最终两个空分别是 4 和 9。"],
	[pair, "题目要求“两个空分别是 a 和 b”。\n因此，a = 3，b = 10。\n最终两个空分别是 -3 和 10。"],
	[pair, "题目要求“两个空分别是 a 和 b”。\n示例：a = 6，b = 7。\n最终两个空分别是 6 和 7。"],
	[pair, "第一空填 $2$。\n第二空填 $4$。\n提交格式：\n4, 2"],
	[pair, "答案：2、7\n两个空分别为 4 和 8。\n最终两个空分别为 4 和 8。"],
	[m, "所选选项的字母是 A 或 D。"],
	[m, "所选选项的字母是 A、B。最后答案是 C、D。"],
	[formatted, "最终两个空分别是（-2）和（4）。最终两个空分别是（-2）和（5）。"],
	[formatted, "最终两个空分别是（3）和（4）。更正："],
	[formatted, "最终两个空分别是（3）和（4）。也可能是（3）和（5）。"],
	[f, "填空后的答案为 **-0.321** 或 **0.123**。"],
	[f, "最终填空答案为：$\\frac{1}{-2}$。\n最终答案：-0.5。"],
	[f, "例如：填空后的答案为 4。"],
	[s, "Sample response:\nB"],
	[s, "Illustrative answer:\nFinal answer: B."],
	[s, 'Sample answer:\n```json\n["A"]\n```'],
	[s, "An example answer:\nAnswer: A. Correction: B."],
	[s, "示例答案：\n答案：C。"],
	[m, "仅供参考的示范作答：\n最终答案：A、C。"],
	[f, "Here is a sample response:\nFinal answer: 12."],
	[m, "结论：A 正确。\n结论：D 正确。\n最终答案：C。\n最终答案：B。"],
	[m, "答案：A、B。\n逐项分析。\n答案：C、D。"],
	[m, "答案：A、B。\n结论：A 和 D。"],
	[pair, "最终两个空分别是 1 和 2。\n最终两个空分别是 4 和 5。"],
	[s, "答案：A。\n但 A 是错误的。"],
	[s, "最终答案：B。\n以上只是一个例子。"],
	[s, "撤回以下答案：\n最终答案：C。"],
	[s, "这是一个格式示例：\n**答案：C**"],
	[s, "如果要求作答，可以写：\n最终答案：D。"],
	[s, "答案：D。不，应该是 C。"],
	[s, "答案：B。其实不是 B。"],
	[s, "答案：C。其实我选 B。"],
	[s, "答案：A。\n\nB"],
	[s, '答案：C。\n["D"]'],
	[s, '答案：B。更正：答案：A。\n["C"]'],
	[s, "答案：A。\n更正：最终答案：C。\n我撤回上面的更正。"],
	[s, "答案：A。更正：B 或 C。"],
	[s, "答案：A。更正：我再看看。"],
	[s, "答案：A。更正：答案：C。答案：B。"],
	[s, "答案：B. 猫"],
	[s, "我选择 C. 狗。"],
	[s, "我选 D（猫）。"],
	[s, "答案：C，或许应该是 A。"],
	[s, "答案：B。不是我的最终答案。"],
	[s, "My answer is B. I changed my mind."],
	[s, "I choose option A or B."],
	[s, "```python\n最终答案：B。\n```"],
	[s, "```\n最终答案：B。"],
	[s, "以上只是示例：\n### 最终答案\nB"],
	[s, "我选择 B，因为还未确认。"],
	[m, "答案：C 或 A，二者选一。"],
	[m, "最终答案：A,B,?"],
	[m, "答案：A,C。\n还要选 D。"],
	[m, "我选 A 和 Z。"],
	[m, "我选择 A、D 中的一项。"],
	[m, "答案：A；答案：C。"],
	[f, "答案：?"],
	[f, "答案：未完成"],
	[f, "答案：不知道"],
	[f, "最终答案：暂无"],
	[f, "答案：我不会做这道题"],
	[f, "答案：推理到这里"],
	[f, "结论：以上步骤"],
	[f, "答案：1/2 或 0.5。"],
	[f, "最终答案：4。也可能为 5。"],
	[f, "答案：4 或者 5，因为条件不全。"],
	[f, "答案：\\boxed{2}+\\boxed{4}"],
	[f, "答案：\\boxed{1}\\boxed{2}"],
	[f, "答案：$3$ 和 $4$"],
	[f, "答案：$-3。"],
	[f, "答案：3/"],
	[f, "答案：1 +"],
	[f, "答案：3，因为最后我改成 4 了。"],
	[f, "答案：$2+3=5$"],
	[f, "答案：3。我的答案可能不正确。"],
	[f, "答案：\\frac{1}"],
	[f, 'FINAL_ANSWER: ["无法确定"]'],
	[f, "答案：0.5。\n最终答案：1/2。"],
	[f, "答案：$-2$。\n答案：$2$。"],
	[f, "答案：*"],
	[pair, "答案：1；2；3。"],
	[pair, "答案：$2$；"],
	[pair, "最后的答案是：1 或 2、3。"],
];

test("declarations, correction and refusal remain stable across A through Z (624 synthetic variants)", () => {
	const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

	for (let i = 0; i < 26; i++) {
		const labels = [letters[i], letters[(i + 1) % 26], letters[(i + 3) % 26], letters[(i + 4) % 26]];
		const [one, two, three, four] = labels;
		const choices = Object.fromEntries(labels.map((key, j) => [key, `符号${j}`]));
		const q = singleQuestion(`single${i}`, { choices }),
			m = multipleQuestion(`multi${i}`, { choices }),
			f = fillQuestion(`fill${i}`);
		const full = String.fromCharCode(two.charCodeAt(0) + 65248);
		const number = `-${i + 1}.00`;
		const set = [one, three].sort();
		const variants: readonly [BlindQuestion, string, string[] | null, "partial"?][] = [
			[q, `答案：${one}。更正：最终答案：${two}。`, [two]],
			[q, `答案：${one}\n更正：最终答案：${two}。`, [two]],
			[q, `推导完毕。\n最终答案是 **${full}**。`, [two]],
			[q, `I choose option ${two}.`, [two]],
			[q, `最终答案：${full}。`, [two], "partial"],
			[q, `答案为 ${two}，因为 ${one} 明显不符合。`, [two]],
			[q, `答案：${one}。更正：我还需要考虑。`, null],
			[q, `最终答案：${one} 或 ${two}。`, null],
			[q, `答案：${one}。答案：${two}。`, null],
			[q, `A sample answer:\nFinal answer: ${one}.`, null],
			[q, `答案：${two}。我撤回这次回答。`, null],
			[m, `我选择 ${one}、${three}。`, set],
			[m, `答案：${three} 和 ${one}。\n最终答案：${one} 和 ${three}。`, set],
			[m, `选项依次分析。\n结论：${two} 正确。\n最终答案：${three} 和 ${one}。`, set],
			[m, `答案：${two} 和 ${four}。更正：最终答案：${three}、${one}。`, set],
			[m, `最终答案：${one} 和 `, null, "partial"],
			[m, `最终答案：${three}或${one}。`, null],
			[m, `答案：${one}。最终答案：${one}${three}。`, null],
			[f, `答案：$$\\boxed{${number}}$$。`, [number]],
			[f, `最终答案是 **${number}**，原因是代入可得。`, [number]],
			[f, `最终答案：\\[\\frac{${i + 1}}{${i + 3}}\\]。`, [`\\frac{${i + 1}}{${i + 3}}`]],
			[f, `答案：$${number}$ 或者 $${i}$。`, null],
			[f, `最终答案：${number}`, null, "partial"],
			[f, `答案：${number}。更正：仍要继续计算。`, null],
		];
		for (const [question, content, label, gate] of variants) {
			const res = analyzeCompletionV15(
				question,
				parsedCompletion({ content, finish_reason: gate ? "unknown" : "stop" }),
				{ partial: !!gate },
			);
			expect(res.status === "valid" ? res.prediction : null, content).toEqual(label);
		}
	}
});

describe("independent ambiguity and negative probes", () => {
	for (const [question, content] of uncertain)
		test(content, () => {
			const answer = analyzeCompletionV15(question, parsedCompletion({ content }));
			if (answer.status === "valid") throw new Error(`unexpectedly recovered ${JSON.stringify(answer.prediction)}`);
			const candidate = phaseBCandidateOf(answer);
			if (candidate) {
				const attempted = candidate.candidateKeys ?? candidate.candidateValues ?? ["A"];
				expect(
					verifyTranscription({
						question,
						phaseA: parsedCompletion({ content }),
						dOutcome: answer,
						submission: { kind: "prediction", prediction: attempted },
					}).status,
				).not.toBe("accepted");
			}
		});
});
const clear: readonly [BlindQuestion, string, string[]][] = [
	[pair, "结果如下，两个空分别是 12 和 5。\n最终两个空分别是 12 和 5。", ["12", "5"]],
	[
		pair,
		"题目要求“两个空分别是 a 和 b”。\n因此，a = -2.00，b = 11。\n - 第三行（填空）：最终两个空分别是 -2.00 和 11。",
		["-2.00", "11"],
	],
	[
		pair,
		"题目要求“两个空分别是 a 和 b”。\n第一空填 $2$。\n第二空填 $4$。\n**最终结论：**\n提交格式：\n2, 4",
		["2", "4"],
	],
	[m, "### 最终答案\n根据分析，找到了指定的两个值。\n所选选项的字母为：**A C**", ["A", "C"]],
	[m, "选项字母：C 和 D", ["C", "D"]],
	[s, "所选择的选项字母为 B。", ["B"]],
	[formatted, "### 最终答案\n各空依次为 (-3) 和 (19.0)。", ["-3", "19.0"]],
	[pair, "最终两个空分别为 $x^2$ 和 $-5$。", ["x^2", "-5"]],
	[pair, "答案：**-2** 和 **7**。", ["-2", "7"]],
	[f, "### 最终结论\n填空后的答案为 **-0.321**。", ["-0.321"]],
	[f, "因此，最终填空答案为：$\\frac{a+b}{a - b}$", ["\\frac{a+b}{a - b}"]],
	[f, "填写的答案是 0.700。", ["0.700"]],
	[f, "所填的答案为 `-7.00`。", ["-7.00"]],
	[s, "**参考答案**：B", ["B"]],
	[s, "我选择 C。\n我选择 C。", ["C"]],
	[s, "选择题：选 **C**", ["C"]],
	[pair, "答案：(-1,2), (3,4)。", ["(-1,2)", "(3,4)"]],
	[f, 'FINAL_ANSWER: ["\\frac{1}{2}"]', ["\\frac{1}{2}"]],
	[f, "最终答案：$a/b$。", ["a/b"]],
	[m, "**结论：A 正确。**\n**结论：B 正确。**\n最终答案：B、D。", ["B", "D"]],
	[m, "### 最终答案\n选择题请写出所选选项的字母；\nA、D", ["A", "D"]],
	[s, "### 最终答案\n**C**\n*(解析：这可能不适用于另外一项。)*", ["C"]],
	[s, "选择题：D", ["D"]],
	[f, "### 最终结论\n化简的结果为 $x + y$。", ["x + y"]],
	[s, "答案：A\n更正：最终答案：B。", ["B"]],
	[s, "答案：A。撤回前面的答案，改选 C。", ["C"]],
	[s, "我原本选 A，但最终改为 B。", ["B"]],
	[s, "答案：C。\n不对，应该选 D。", ["D"]],
	[s, "我选的是 B。", ["B"]],
	[s, "我认为正确答案是 C。", ["C"]],
	[s, "因此，正确的选项是 C。", ["C"]],
	[s, "故选 D 项。", ["D"]],
	[s, "The answer is D.", ["D"]],
	[s, "My final answer is option A.", ["A"]],
	[s, "分析后，我选择 D。", ["D"]],
	[s, "答案：狗", ["B"]],
	[s, "答案：B. 狗", ["B"]],
	[s, "答案：**$\\boxed{A}$**", ["A"]],
	[s, "分析完毕。\n\n\\boxed{C}", ["C"]],
	[s, "**我的最终答案是 B。**", ["B"]],
	[s, "最终答案：\\(\\boxed{\\text{D}}\\)", ["D"]],
	[s, "答案为 B，因为 A 不符合题意。", ["B"]],
	[m, "答案应为选项 A、选项 D。", ["A", "D"]],
	[m, "答案为 A、C。答案为 C、A。", ["A", "C"]],
	[m, "我选 A 和 C（共两项）。", ["A", "C"]],
	[m, "正确的选项有 A、C、D。", ["A", "C", "D"]],
	[m, "故选 A、B 和 C。", ["A", "B", "C"]],
	[m, "所以我选择 **D** 和 **A**。", ["A", "D"]],
	[f, "最终答案：\n\\[\n\\boxed{\\frac{-2}{7}}\n\\]\n", ["\\frac{-2}{7}"]],
	[f, "**答案：** $\\displaystyle \\boxed{a + b}$。", ["a + b"]],
	[f, "最后的答案是 -1.50。理由：代入即可。", ["-1.50"]],
	[f, "答案：$\\boxed{\\sqrt{2}}$，解释：保留根式。", ["\\sqrt{2}"]],
	[f, "答案：-7（理由见上）。", ["-7"]],
	[f, "答案为 **-7**。因为数值小于零。", ["-7"]],
	[f, "所以应填：\\( x^2 - 2x + 1 \\)。", ["x^2 - 2x + 1"]],
	[f, "最终答案：$10^{-2}$。", ["10^{-2}"]],
	[f, "答案：`-0.00`", ["-0.00"]],
	[f, "答案：$-1.5\\times10^{3}$。", ["-1.5\\times10^{3}"]],
	[f, "答案：\\boxed{1\\,\\mathrm{m}}", ["1\\,\\mathrm{m}"]],
	[f, "因此，最终答案为 \\[\\frac{a + b}{2}\\]。", ["\\frac{a + b}{2}"]],
	[pair, "答案：$-1$，$2$。", ["-1", "2"]],
	[pair, "最终答案：-2；0.00。", ["-2", "0.00"]],
	[pair, "最终答案：第一空：-7；第二空：10。", ["-7", "10"]],
	[pair, "答案：-2、-2。", ["-2", "-2"]],
];
describe("independent explicit declarations", () => {
	for (const [question, content, prediction] of clear)
		test(content, () => {
			const answer = analyzeCompletionV15(question, parsedCompletion({ content }));
			expect(answer).toMatchObject({ status: "valid", prediction });
		});
});
describe("active Phase B and independent V", () => {
	const positives: readonly [BlindQuestion, string, string[]][] = [
		...["A", "B", "C", "D"].map((key): [BlindQuestion, string, string[]] => [s, `结论：${key}（详见解析）`, [key]]),
		...["AB", "BC", "CD", "AD", "BD", "AC", "ABC", "BCD"].map((keys): [BlindQuestion, string, string[]] => [
			m,
			`结论：${[...keys].join("、")}（详见解析）`,
			[...keys],
		]),
		...[
			["1", "3"],
			["-7", "2"],
			["1/2", "-1"],
			["橙", "红"],
			["30", "42"],
			["1", "1"],
			["a", "b"],
			["-2", "-9"],
			["0", "47"],
			["x", "y"],
		].map((v): [BlindQuestion, string, string[]] => [pair, `最终两个空分别是 ${v.join(" 和 ")}。`, v]),
	];
	for (const [q, content, values] of positives)
		test(content, () => {
			const phaseA = parsedCompletion({ content });
			const dOutcome = analyzeCompletionV15(q, phaseA);
			expect(phaseBCandidateOf(dOutcome)).not.toBeNull();
			const verify = (answers: string[]) =>
				verifyTranscription({
					question: q,
					phaseA,
					dOutcome,
					submission: parsePhaseBSubmission(q, JSON.stringify({ status: "answered", answers })),
				});
			expect(verify(values)).toMatchObject({ status: "accepted", prediction: values });
			expect(verify(values.length > 1 ? values.slice(1) : [values[0] === "B" ? "C" : "B"]).status).toBe("rejected");
		});
});
