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
const one = singleQuestion("s"),
	multi = multipleQuestion("m"),
	fill = fillQuestion("f");
const defs = [
	[
		one,
		["A"],
		["C"],
		[
			"答案：",
			"最终答案为 ",
			"我选 ",
			"最终我选择 ",
			"我认为是 ",
			"The correct answer is ",
			"我觉得是 ",
			"My final choice is ",
			"我会选 ",
			"所以选 ",
			"我的选择是 ",
			"最后我选了 ",
			"最终选择：",
		],
		[
			"\\boxed{C}",
			"C，因为其他不合题意",
			"选项 C 正确",
			"C",
			"**C**",
			'FINAL_ANSWER: ["C"]',
			"我认为C正确",
			"$C$",
			"我的最终选择为 C",
			"我确定选 C",
			"C 是正确选项",
			"C 是正确的",
			"Option C is correct",
			"我认为选项 C 是正确的",
		],
	],
	[
		multi,
		["A", "C"],
		["B", "D"],
		[
			"最终答案：",
			"我选 ",
			"我认为是 ",
			"正确选项为 ",
			"最终我选择 ",
			"应选 ",
			"我会选择 ",
			"最后选择 ",
			"最后我选了 ",
		],
		[
			"选项 B、D 都正确",
			"\\boxed{BD}",
			"**BD**",
			'FINAL_ANSWER: ["B","D"]',
			"BD",
			"B、D 都正确",
			"BD，因为它们都符合",
		],
	],
	[
		fill,
		["42"],
		["-43.0"],
		[
			"最终答案：",
			"我认为是 ",
			"最后填写 ",
			"应该填入 ",
			"填空题答案为 ",
			"最后我填 ",
			"最终答案是 ",
			"Answer: ",
			"应填：",
			"我填入 ",
			"最终答案应为 ",
			"故填：",
		],
		[
			"\\boxed{-43.0}",
			"$$\\boxed{-43.0}$$",
			"**-43.0**",
			"-43.0",
			"$-43.0$",
			'FINAL_ANSWER: ["-43.0"]',
			"\\[-43.0\\]",
		],
	],
];
let count = 0,
	miss = 0,
	wrong = 0,
	unsupported = 0,
	other = 0;
const errors = new Map();
function probe(q, content, expected, kind, label) {
	const d = analyze(q, parsedCompletion({ content }));
	count++;
	let k;
	if (expected && d.status !== "valid") {
		k = "miss";
		miss++;
	} else if (!expected && d.status === "valid") {
		k = "unsupported";
		unsupported++;
	} else if (
		d.status === "valid" &&
		JSON.stringify(d.prediction) !== JSON.stringify(expected)
	) {
		k = "wrong";
		wrong++;
	} else if (!expected && phaseBCandidateOf(d)) {
		k = "B";
		other++;
	}
	if (k) {
		const key = [k, q.id, kind, label].join("/");
		const e = errors.get(key) ?? [0, content, d.prediction ?? d.detail];
		e[0]++;
		errors.set(key, e);
	}
}
for (const [q, a, b, heads, others] of defs) {
	const early = heads.map((h) => h + a.join("、")),
		late = [...heads.map((h) => h + b.join("、")), ...others];
	for (const body of late) probe(q, body + "。", b, "alone", body);
	for (const [i, first] of early.entries()) {
		for (const second of late) {
			for (const sep of ["。", "。\n", "\n", "；", "，", "。\n\n"]) {
				if (
					/[；，]/.test(sep) &&
					!/(?:答案|选|填|answer|choice|我|boxed)/.test(second)
				)
					continue;
				probe(q, first + sep + second + "。", null, sep, second);
				if (first === early[0])
					probe(
						q,
						first + "。更正：" + early[1] + sep + second + "。",
						null,
						"after-revision",
						second,
					);
			}
		}
		for (const rev of [
			"更正：",
			"修正：",
			"改为",
			"我改为",
			"不，应该" + (q === fill ? "填" : "选"),
			"不对，应该" + (q === fill ? "填" : "选"),
			"不，应该是",
			"No, it should be ",
		])
			probe(q, first + "。" + rev + b.join("、") + "。", b, "rev", rev);
	}
}
console.log({ count, miss, wrong, unsupported, other, groups: errors.size });
for (const [k, r] of [...errors]
	.sort((a, b) => b[1][0] - a[1][0])
	.slice(0, 120))
	console.log(JSON.stringify([k, ...r]));
assert.deepEqual(
	{ count, miss, wrong, unsupported, other },
	{ count: 4592, miss: 0, wrong: 0, unsupported: 0, other: 0 },
);
