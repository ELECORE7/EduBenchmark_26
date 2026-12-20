// Synthetic statements only. Give the path to an extracted v21 kit or its source checkout.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { strict as assert } from "node:assert";
if (process.argv.length !== 3)
	throw new Error("Expected the path to the unpacked kit");
const { analyzeCompletionV21: analyze } = await import(
	pathToFileURL(
		resolve(
			process.argv[2],
			"pi-1.6.0/packages/edubench/src/text-eval/recovery-v12.ts",
		),
	).href
);
const { phaseBCandidateOf } = await import(
	pathToFileURL(
		resolve(
			process.argv[2],
			"pi-1.6.0/packages/edubench/src/text-eval/recovery-v8.ts",
		),
	).href
);
const { singleQuestion, multipleQuestion, fillQuestion, parsedCompletion } =
	await import(
		pathToFileURL(
			resolve(
				process.argv[2],
				"pi-1.6.0/packages/edubench/test/text-fixtures.ts",
			),
		).href
	);
const single = singleQuestion("single"),
	multi = multipleQuestion("multi"),
	fill = fillQuestion("fill"),
	pair = fillQuestion("pair", { question: "填写 ____ 和 ____" });
const groups = [
	[
		single,
		"A",
		"B",
		[
			"最终答案为 B",
			"我会选择 B",
			"我的最终选择是 B",
			"选项 B 正确",
			"最后我会选 B",
			"我改选 B",
			"答案：B",
			"B，因为 C 不满足",
			"B",
			"\\boxed{B}",
			"The correct answer is B",
			"我觉得是 B",
			"我认为是 B",
			"我选择了 B",
			"我最终的选择是 B",
			"最后应选 B",
			"正确答案是 B",
			"我认为应该选 B",
			"我认为 B 是正确选项",
			"最终答案：B（理由见上）",
			"我最后的答案是 B",
			"我的选择为 B",
			"我的答案应该为 B",
			"我最后提交 B",
			"我的答案是 B",
			"Answer: B",
			"我选 B（详见解析）",
		],
	],
	[
		multi,
		"A、C",
		"B、D",
		[
			"最终答案：B、D",
			"选项 B、D 都正确",
			"我认为是 B、D",
			"我的答案是 B，D",
			"最后我会选 B、D",
			"我选 BD",
			"B、D",
			"\\boxed{BD}",
			"最终答案：B、D（理由见上）",
			"我最后选择 B、D",
			"应选择 B 和 D",
			"Both B and D are correct",
			"B and D are correct",
		],
	],
	[
		fill,
		"42",
		"43",
		[
			"我认为是 43",
			"答：43",
			"应填 43",
			"填 43",
			"答案为 43",
			"最终答案是 43",
			"最后我会填写 43",
			"最终填写的值是 43",
			"最终结果是 43",
			"我最后的答案是 43",
			"43",
			"\\boxed{43}",
			"\\[43\\]",
			"最后填入的是 43",
			"所以填写43",
			"答案：$43$",
			"最后答案：43",
			"填写答案：43",
			"最终答案应为 43",
			"填入值为 43",
			"综上应该填 43",
			"最后我写 43",
			"我提交的答案是 43",
			"填写的答案为 43",
			"填空的最终答案为 43",
			"The answer is 43",
			"Final answer: 43",
		],
	],
	[
		pair,
		"2、1",
		"1、2",
		[
			"最终答案：1、2",
			"我认为是 1、2",
			"第一空填 1，第二空填 2",
			"第一个空为1，第二个空为2",
			"应该填写 1、2",
			"最后我会填 1、2",
			"最终两个空分别是 1 和 2",
			"我依次填写1和2",
			"填空题答案为1、2",
			"我选择填写 1、2",
			"应填：1、2",
			"最终答案是 1 和 2",
			"各空依次为1、2",
		],
	],
];
const bad = new Map();
let n = 0,
	rejectB = 0;
const mark = (q, item, w, what, pred) => {
	const k = [q.id, item, what].join(" ");
	const d = bad.get(k) ?? { count: 0, example: w, pred };
	d.count++;
	bad.set(k, d);
};
const fence = String.fromCharCode(96).repeat(3);
for (const [q, a, b, late] of groups) {
	for (const body of late) {
		if (body.includes("改选")) continue;
		for (const pre of [
			"答案：" + a + "。",
			"我认为是 " + a + "。",
			"最终答案：" + a + "。\n",
			"答案：" + b + "。更正：答案：" + a + "。\n",
		]) {
			for (const format of [
				(x) => x + "。",
				(x) => "**" + x + "。**",
				(x) => "**" + x + "**。",
				(x) => "__" + x + "。__",
				(x) => "### " + x + "。",
				(x) => "**" + x + "**",
				(x) => "最终答案：" + (q === pair ? "1、2" : b) + "。",
				(x) => "\n" + fence + "text\n" + x + "\n" + fence,
			]) {
				const content = pre + format(body);
				const d = analyze(q, parsedCompletion({ content }));
				n++;
				if (d.status === "valid")
					mark(q, body, content, "falseValid", d.prediction);
				if (phaseBCandidateOf(d)) {
					mark(q, body, content, "candidate", d.detail);
					rejectB++;
				}
			}
		}
	}
}
console.log({
	count: n,
	badGroups: bad.size,
	rejectB,
	overaccepted: [...bad.values()].reduce((n, x) => n + x.count, 0) - rejectB,
});
for (const [k, r] of [...bad]
	.sort((a, b) => b[1].count - a[1].count)
	.slice(0, 60))
	console.log(JSON.stringify([k, r.count, r.example, r.pred]));
assert.equal(n, 2528);
assert.equal(bad.size, 0);
