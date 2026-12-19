import { describe, expect, test } from "vitest";
import { BlindDatasetError, GoldDatasetError, parseBlindDataset, parseGoldDataset } from "../src/text-eval/blind.ts";
import { fillQuestion, goldRecord, multipleQuestion, singleQuestion } from "./text-fixtures.ts";

function blind(questions: unknown[]) {
	return parseBlindDataset(JSON.stringify(questions), { split: "dev" });
}

describe("strict blind dataset loader", () => {
	test("accepts the exact seven-field whitelist for all three question types including five options", () => {
		const fiveOption = singleQuestion("s5", {
			choices: { A: "1", B: "2", C: "3", D: "4", E: "5" },
			grade: null,
		});
		const dataset = blind([fiveOption, multipleQuestion("m1"), fillQuestion("f1", { subject: "英语" })]);
		expect(dataset.questions.map((q) => q.question_type)).toEqual(["single_choice", "multiple_choice", "fill_blank"]);
		expect(dataset.questions[0].choices.E).toBe("5");
		expect(dataset.questions[2].choices).toEqual({});
		expect(dataset.sha256).toMatch(/^[a-f0-9]{64}$/);
	});

	test("rejects answer fields, unknown fields, missing fields and duplicate/missing ids without echoing values", () => {
		const sentinel = "FROZEN_GOLD_SENTINEL_12345";
		const base = singleQuestion("q1");
		const cases: { readonly record: unknown; readonly pattern: RegExp }[] = [
			{ record: { ...base, answers: [sentinel] }, pattern: /forbidden answer field "answers"/ },
			{ record: { ...base, answer_text: [sentinel] }, pattern: /forbidden answer field "answer_text"/ },
			{ record: { ...base, explanation: sentinel }, pattern: /unexpected field "explanation"/ },
			{ record: { ...base, id: undefined }, pattern: /missing required field "id"/ },
			{ record: { ...base, id: " " }, pattern: /field "id" must be a non-empty string/ },
			{ record: { ...base, school_stage: "" }, pattern: /school_stage/ },
			{ record: { ...base, subject: 123 }, pattern: /subject/ },
			{ record: { ...base, grade: 1.5 }, pattern: /grade/ },
			{ record: { ...base, question_type: "essay" }, pattern: /question_type/ },
			{ record: { ...base, question: "   " }, pattern: /field "question"/ },
			{ record: { ...base, choices: { A: "1" } }, pattern: /at least two options/ },
			{ record: { ...base, choices: { A: "1", B: " " } }, pattern: /option values must be non-empty strings/ },
			{ record: { ...base, choices: { A: "1", " a ": "2" } }, pattern: /option keys/ },
			{ record: { ...base, choices: { A: "1", a: "2" } }, pattern: /option keys must be single uppercase/ },
			{
				record: { ...base, choices: { A: "1", B: "2", answers: sentinel } },
				pattern: /forbidden option key/,
			},
			{
				record: { ...base, choices: JSON.parse(`{"A":"1","B":"2","__proto__":"${sentinel}"}`) },
				pattern: /forbidden option key/,
			},
			{
				record: { ...base, choices: { A: "1", B: "2", AB: sentinel } },
				pattern: /option keys must be single uppercase/,
			},
			{
				record: { ...fillQuestion("f"), choices: { A: "1", B: "2" } },
				pattern: /fill_blank questions must have an empty choices object/,
			},
			{
				record: { ...base, choices: { A: "1", B: "2", C: "3", D: "4" }, extra: sentinel },
				pattern: /unexpected field "extra"/,
			},
		];
		for (const { record, pattern } of cases) {
			let caught: unknown;
			try {
				blind([record]);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(BlindDatasetError);
			expect((caught as Error).message).toMatch(pattern);
			expect((caught as Error).message).not.toContain(sentinel);
		}
	});

	test("rejects nested answer metadata, prototype keys and non-object choices without echoing values", () => {
		const sentinel = "NESTED_BLIND_SENTINEL_98765";
		const base = singleQuestion("q1");
		const cases: readonly string[] = [
			JSON.stringify([{ ...base, choices: { A: "甲", B: "乙", answers: sentinel } }]),
			JSON.stringify([{ ...base, choices: { A: "甲", B: "乙", answer_text: sentinel } }]),
			JSON.stringify([{ ...base, choices: JSON.parse(`{"A":"甲","B":"乙","__proto__":"${sentinel}"}`) }]),
			JSON.stringify([{ ...base, choices: JSON.parse(`{"A":"甲","B":"乙","constructor":"${sentinel}"}`) }]),
			JSON.stringify([{ ...base, choices: [] }]),
			JSON.stringify([
				JSON.parse(
					`{"id":"q1","school_stage":"高中","grade":10,"subject":"数学","question_type":"single_choice","question":"x","choices":{"A":"1","B":"2"},"answers":"${sentinel}"}`,
				),
			]),
		];
		for (const raw of cases) {
			let caught: unknown;
			try {
				parseBlindDataset(raw, { split: "dev" });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(BlindDatasetError);
			expect((caught as Error).message).not.toContain(sentinel);
		}
		// Legitimate option labels are single uppercase letters and are not limited to A-D.
		const withFiveAndZ = singleQuestion("q1", {
			choices: { A: "1", B: "2", C: "3", D: "4", E: "5", Z: "26" },
		});
		expect(parseBlindDataset(JSON.stringify([withFiveAndZ]), { split: "dev" }).questions[0].choices.Z).toBe("26");
	});

	test("rejects invalid JSON, non-arrays, empty datasets and duplicate ids", () => {
		expect(() => parseBlindDataset("{broken", { split: "dev" })).toThrow(/valid UTF-8 JSON/);
		expect(() => parseBlindDataset("{}", { split: "dev" })).toThrow(/non-empty JSON array/);
		expect(() => parseBlindDataset("[]", { split: "dev" })).toThrow(/non-empty JSON array/);
		const duplicate = singleQuestion("dup");
		expect(() => blind([duplicate, { ...duplicate, question: "另一题" }])).toThrow(/duplicate id/);
	});

	test("enforces the frozen 10,000-question test manifest and refuses truncated test inputs", () => {
		expect(() => parseBlindDataset(JSON.stringify([singleQuestion("q1")]), { split: "test" })).toThrow(
			/exactly 10000 blind questions, found 1/,
		);
		const questions: Record<string, unknown>[] = [];
		const push = (type: "single_choice" | "multiple_choice" | "fill_blank", count: number) => {
			for (let i = 0; i < count; i++) {
				const base =
					type === "single_choice"
						? singleQuestion("x")
						: type === "multiple_choice"
							? multipleQuestion("x")
							: fillQuestion("x");
				questions.push({ ...base, id: `t_${questions.length}` });
			}
		};
		push("single_choice", 9587);
		push("multiple_choice", 147);
		push("fill_blank", 266);
		const dataset = parseBlindDataset(JSON.stringify(questions), { split: "test" });
		expect(dataset.questions).toHaveLength(10000);
		// Swap one type count while keeping 10,000 records.
		const wrong = questions.map((record, index) =>
			index === 0 ? { ...record, question_type: "multiple_choice" } : record,
		);
		expect(() => parseBlindDataset(JSON.stringify(wrong), { split: "test" })).toThrow(/type count mismatch/);
	});
});

describe("independent gold loader", () => {
	const questions = [singleQuestion("s1"), multipleQuestion("m1"), fillQuestion("f1")];
	const dataset = blind(questions);

	test("accepts gold records with extra metadata and validates ids/types/answers", () => {
		const gold = parseGoldDataset(
			JSON.stringify([
				{ id: "s1", question_type: "single_choice", answers: ["C"], answer_text: ["11"], school_stage: "高中" },
				{ id: "m1", question_type: "multiple_choice", answers: ["C", "A"], answer_text: ["2", "4"] },
				{ id: "f1", question_type: "fill_blank", answers: ["1/2"], answer_text: ["1/2"] },
			]),
			dataset,
		);
		expect(gold.records.get("m1")?.answers).toEqual(["A", "C"]);
		expect(gold.records.get("f1")?.answers).toEqual(["1/2"]);
		expect(gold.records.size).toBe(3);
		expect(gold.sha256).toMatch(/^[a-f0-9]{64}$/);
	});

	test("rejects missing, extra, duplicate or invalid gold records as evaluation faults", () => {
		const validRows = [
			{ id: "s1", question_type: "single_choice", answers: ["C"] },
			{ id: "m1", question_type: "multiple_choice", answers: ["A", "C"] },
			{ id: "f1", question_type: "fill_blank", answers: ["1/2"] },
		];
		const badCases: { readonly rows: unknown[]; readonly pattern: RegExp }[] = [
			{ rows: validRows.slice(0, 2), pattern: /missing id/ },
			{
				rows: [...validRows, { id: "extra", question_type: "single_choice", answers: ["A"] }],
				pattern: /unknown id/,
			},
			{ rows: [...validRows, validRows[0]], pattern: /duplicate gold id/ },
			{
				rows: [{ ...validRows[0], question_type: "multiple_choice" }, ...validRows.slice(1)],
				pattern: /question_type/,
			},
			{ rows: [{ ...validRows[0], answers: ["Z"] }, ...validRows.slice(1)], pattern: /not a valid option key/ },
			{ rows: [{ ...validRows[0], answers: ["A", "C"] }, ...validRows.slice(1)], pattern: /exactly one option key/ },
			{
				rows: [{ ...validRows[0], answers: ["C", "c"] }, ...validRows.slice(1)],
				pattern: /duplicate gold option key/,
			},
			{ rows: [{ ...validRows[0], answers: [] }, ...validRows.slice(1)], pattern: /non-empty array/ },
			{ rows: [{ ...validRows[0], answers: [1] }, ...validRows.slice(1)], pattern: /only strings/ },
			{ rows: [...validRows.slice(0, 2), { ...validRows[2], answers: [" "] }], pattern: /non-empty strings/ },
		];
		for (const { rows, pattern } of badCases) {
			expect(() => parseGoldDataset(JSON.stringify(rows), dataset)).toThrow(GoldDatasetError);
			expect(() => parseGoldDataset(JSON.stringify(rows), dataset)).toThrow(pattern);
		}
	});

	test("does not use answer_text as an extra accepted answer", () => {
		const gold = parseGoldDataset(
			JSON.stringify([
				{ id: "s1", question_type: "single_choice", answers: ["C"], answer_text: ["SENTINEL_TEXT"] },
				{ id: "m1", question_type: "multiple_choice", answers: ["A"], answer_text: ["SENTINEL"] },
				goldRecord(questions[2], ["1/2"]),
			]),
			dataset,
		);
		expect(gold.records.get("s1")?.answers).toEqual(["C"]);
		expect(gold.records.get("m1")?.answers).toEqual(["A"]);
	});
});
