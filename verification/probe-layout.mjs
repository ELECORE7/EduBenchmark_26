// Pure synthetic cases. Check the written value and its supporting span independently.
import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
if (process.argv.length !== 3)
	throw Error("Expected path to the extracted kit or source checkout");
const mod = async (f) =>
	import(
		pathToFileURL(resolve(process.argv[2], "pi-1.6.0/packages/edubench", f))
			.href
	);
const { analyzeCompletionV21: scan } = await mod(
	"src/text-eval/recovery-v12.ts",
);
const { parsedCompletion, fillQuestion } = await mod("test/text-fixtures.ts");
const { phaseBCandidateOf } = await mod("src/text-eval/recovery-v8.ts");
const q = fillQuestion("subject", {
	question: "已知数据，则 ab 的值为______。",
});
const counter = { count: 0, missed: 0, unsound: 0, wrong: 0, evidence: 0 };
let diff = new Set();
function check(s, expected) {
	counter.count++;
	const r = scan(q, parsedCompletion({ content: s }));
	const got =
		r.status === "valid" ? r.prediction[0] : phaseBCandidateOf(r) ? "B" : null;
	if ((expected ?? null) !== got) {
		if (!expected) counter.unsound++;
		else if (got === null) counter.missed++;
		else counter.wrong++;
		const label = JSON.stringify([
			s.split("\n").slice(0, 4).join(" "),
			expected,
			got,
		]);
		if (!diff.has(label) && diff.size < 32) {
			console.log(label);
			diff.add(label);
		}
	} else if (
		expected &&
		!r.evidence.some(
			(e) =>
				e.span &&
				!e.source.startsWith("v21_") &&
				s.slice(e.span.start, e.span.end).includes(expected),
		)
	)
		counter.evidence++;
}
for (const heading of [
	"### 最终答案",
	"**答案：**",
	"最终结论：",
	"Answer:",
	"### Final Answer",
]) {
	for (const intro of [
		"1. 对照题面。\n2. 再复核。",
		"1. 先列出已知数据，然后核算。",
		"2. **推导**\n3. 代入。",
		"1. 先分析条件。",
		"1． 开始。",
		"1. First analyze.\n2. Substitute.",
		"第一步",
		"第一步：列出条件。",
		"Step 1. Recheck.",
		"思考过程",
		"解题思路",
		"先列式",
		"开始计算",
		"尚未解出",
		"填写答案时无需单位。",
		"本题只有 1 个空。",
		"题目要求填写数值。",
		"按题目要求填写数值。",
		"这里只需要填一个空。",
		"填空题请按空位顺序写出最终填入的值。",
		"请按空位顺序回答。",
		"请按空位顺序作答。",
		"请依次填写。",
		"填写格式如下：",
		"此处仅有一个空。",
		"只需要给出数值。",
		"空格中请填写数字。",
		"请填写一个数。",
		"本题共有两个空。",
		"结果如下",
		"请填入符号。",
		"依次写出答案，不必带单位。",
		"1. \n2. 待确认",
		"1、首先推导。\n2、再次检验。",
		"1) 列出数量。",
		"(1) 解方程。",
		"**1.** 先列式。",
		"**1**. 先列式。",
		"- 1. 分析。",
		"1. 代入原式。\n20",
		"填空处应填的数。",
		"填空题无需重复题目中已有的单位。",
		"请根据题目要求填写。",
		"本题是填空题。",
		"第一步是列式。",
		"只填写数字即可。",
		"请选择合适的数值填空。",
		"先检查条件是否充分。",
		"重新分析。",
		"下面是详细步骤。",
		"暂无结论。",
		"我需要更多信息。",
		"还在思考中。",
	]) {
		const s = heading + "\n" + intro;
		check(s, null);
		check(s + "\n最终答案：-25.0。", "-25.0");
		check("答案：33。\n" + s + "\n最终答案：-25.0。", null);
	}
}
console.log(counter);

assert.deepEqual(counter, {
	count: 795,
	missed: 0,
	unsound: 0,
	wrong: 0,
	evidence: 0,
});
