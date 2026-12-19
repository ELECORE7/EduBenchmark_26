/** Strict blind-input and independent gold loaders for the text-only evaluation path. */

import { readFile } from "node:fs/promises";
import { isPlainObject, normalizeChoiceLabel, sha256Hex } from "./normalization.ts";
import {
	BLIND_FIELDS,
	type BlindDataset,
	type BlindQuestion,
	type GoldDataset,
	type GoldRecord,
	type PredictionSplit,
	TEXT_QUESTION_TYPES,
	type TextQuestionType,
} from "./types.ts";

export class BlindDatasetError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BlindDatasetError";
	}
}

export class GoldDatasetError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GoldDatasetError";
	}
}

const BLIND_FIELD_SET = new Set<string>(BLIND_FIELDS);
const TEST_TYPE_COUNTS: Readonly<Record<TextQuestionType, number>> = {
	single_choice: 9587,
	multiple_choice: 147,
	fill_blank: 266,
};

export type BlindLoadOptions = {
	readonly split: PredictionSplit;
};

/** Parses blind JSON text with a strict 7-field whitelist and metadata validation. */
export function parseBlindDataset(text: string, options: BlindLoadOptions): BlindDataset {
	let raw: unknown;
	try {
		raw = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch {
		throw new BlindDatasetError("Blind input is not valid UTF-8 JSON");
	}
	if (!Array.isArray(raw) || raw.length === 0)
		throw new BlindDatasetError("Blind input must be a non-empty JSON array");
	const questions: BlindQuestion[] = [];
	const seen = new Set<string>();
	for (const [index, record] of raw.entries()) {
		questions.push(parseBlindRecord(record, index + 1, seen));
	}
	if (options.split === "test") {
		if (questions.length !== 10000) {
			throw new BlindDatasetError(
				`Test split must contain exactly 10000 blind questions, found ${questions.length}`,
			);
		}
		const counts = countByType(questions);
		for (const type of TEXT_QUESTION_TYPES) {
			if (counts[type] !== TEST_TYPE_COUNTS[type]) {
				throw new BlindDatasetError(
					`Test split type count mismatch for ${type}: expected ${TEST_TYPE_COUNTS[type]}, found ${counts[type]}`,
				);
			}
		}
	}
	return {
		split: options.split,
		questions,
		sha256: sha256Hex(text),
		text,
	};
}

export async function loadBlindDataset(path: string, options: BlindLoadOptions): Promise<BlindDataset> {
	const bytes = await readFile(path);
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new BlindDatasetError("Blind input is not valid UTF-8");
	}
	const dataset = parseBlindDataset(text, options);
	const rawSha = sha256Hex(bytes);
	return { ...dataset, sha256: rawSha };
}

function parseBlindRecord(record: unknown, index: number, seen: Set<string>): BlindQuestion {
	const location = `Blind record #${index}`;
	if (!isPlainObject(record)) throw new BlindDatasetError(`${location}: record must be a JSON object`);
	const keys = Object.keys(record);
	for (const key of keys) {
		if (key === "answers" || key === "answer_text") {
			throw new BlindDatasetError(`${location}: forbidden answer field "${key}" is not allowed in blind input`);
		}
		if (!BLIND_FIELD_SET.has(key)) throw new BlindDatasetError(`${location}: unexpected field "${key}"`);
	}
	for (const field of BLIND_FIELDS) {
		if (!Object.hasOwn(record, field)) throw new BlindDatasetError(`${location}: missing required field "${field}"`);
	}
	const id = record.id;
	if (typeof id !== "string" || id.trim().length === 0) {
		throw new BlindDatasetError(`${location}: field "id" must be a non-empty string`);
	}
	if (seen.has(id)) throw new BlindDatasetError(`${location}: duplicate id`);
	seen.add(id);

	const schoolStage = record.school_stage;
	if (typeof schoolStage !== "string" || schoolStage.trim().length === 0) {
		throw new BlindDatasetError(`${location}: field "school_stage" must be a non-empty string`);
	}
	const subject = record.subject;
	if (typeof subject !== "string" || subject.trim().length === 0) {
		throw new BlindDatasetError(`${location}: field "subject" must be a non-empty string`);
	}
	const grade = record.grade;
	const gradeValid =
		grade === null ||
		(typeof grade === "string" && grade.trim().length > 0) ||
		(typeof grade === "number" && Number.isInteger(grade));
	if (!gradeValid)
		throw new BlindDatasetError(`${location}: field "grade" must be null, an integer, or a non-empty string`);

	const questionType = record.question_type;
	if (typeof questionType !== "string" || !TEXT_QUESTION_TYPES.includes(questionType as TextQuestionType)) {
		throw new BlindDatasetError(
			`${location}: field "question_type" must be single_choice, multiple_choice or fill_blank`,
		);
	}
	const question = record.question;
	if (typeof question !== "string" || question.trim().length === 0) {
		throw new BlindDatasetError(`${location}: field "question" must be a non-empty string`);
	}

	const choicesRaw = record.choices;
	if (!isPlainObject(choicesRaw)) throw new BlindDatasetError(`${location}: field "choices" must be a JSON object`);
	const choices: Record<string, string> = {};
	const normalizedKeys = new Set<string>();
	for (const [rawKey, choice] of Object.entries(choicesRaw)) {
		if (typeof choice !== "string" || choice.trim().length === 0) {
			throw new BlindDatasetError(`${location}: option values must be non-empty strings`);
		}
		if (
			rawKey === "answers" ||
			rawKey === "answer_text" ||
			rawKey === "__proto__" ||
			rawKey === "constructor" ||
			rawKey === "prototype"
		) {
			throw new BlindDatasetError(`${location}: forbidden option key`);
		}
		if (!/^[A-Z]$/.test(rawKey)) {
			throw new BlindDatasetError(`${location}: option keys must be single uppercase ASCII letters A-Z`);
		}
		const normalized = normalizeChoiceLabel(rawKey);
		if (normalizedKeys.has(normalized)) {
			throw new BlindDatasetError(`${location}: duplicate option key`);
		}
		normalizedKeys.add(normalized);
		choices[rawKey] = choice;
	}
	const typed = questionType as TextQuestionType;
	if (typed === "fill_blank") {
		if (Object.keys(choices).length !== 0) {
			throw new BlindDatasetError(`${location}: fill_blank questions must have an empty choices object`);
		}
	} else if (Object.keys(choices).length < 2) {
		throw new BlindDatasetError(`${location}: choice questions require at least two options`);
	}

	return {
		id,
		school_stage: schoolStage,
		grade,
		subject,
		question_type: typed,
		question,
		choices,
	};
}

function countByType(questions: readonly BlindQuestion[]): Record<TextQuestionType, number> {
	const counts: Record<TextQuestionType, number> = { single_choice: 0, multiple_choice: 0, fill_blank: 0 };
	for (const question of questions) counts[question.question_type]++;
	return counts;
}

/** Parses independent gold JSON text and cross-checks it against the blind manifest. */
export function parseGoldDataset(text: string, blind: BlindDataset): GoldDataset {
	let raw: unknown;
	try {
		raw = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch {
		throw new GoldDatasetError("Gold file is not valid UTF-8 JSON");
	}
	if (!Array.isArray(raw)) throw new GoldDatasetError("Gold file must be a JSON array");
	const blindById = new Map(blind.questions.map((question) => [question.id, question]));
	const records = new Map<string, GoldRecord>();
	for (const [index, record] of raw.entries()) {
		const location = `Gold record #${index + 1}`;
		if (!isPlainObject(record)) throw new GoldDatasetError(`${location}: record must be a JSON object`);
		const id = record.id;
		if (typeof id !== "string" || id.trim().length === 0) {
			throw new GoldDatasetError(`${location}: field "id" must be a non-empty string`);
		}
		const question = blindById.get(id);
		if (!question) throw new GoldDatasetError(`${location}: unknown id not present in blind manifest`);
		if (records.has(id)) throw new GoldDatasetError(`${location}: duplicate gold id`);
		if (record.question_type !== question.question_type) {
			throw new GoldDatasetError(`${location}: question_type does not match blind manifest`);
		}
		const answers = parseGoldAnswers(record.answers, question, location);
		records.set(id, { id, question_type: question.question_type, answers });
	}
	for (const question of blind.questions) {
		if (!records.has(question.id)) throw new GoldDatasetError(`Gold file is missing id from blind manifest`);
	}
	return { records, sha256: sha256Hex(text), text };
}

export async function loadGoldDataset(path: string, blind: BlindDataset): Promise<GoldDataset> {
	const bytes = await readFile(path);
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new GoldDatasetError("Gold file is not valid UTF-8");
	}
	const parsed = parseGoldDataset(text, blind);
	return { ...parsed, sha256: sha256Hex(bytes) };
}

function parseGoldAnswers(value: unknown, question: BlindQuestion, location: string): readonly string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new GoldDatasetError(`${location}: answers must be a non-empty array`);
	}
	if (!value.every((item): item is string => typeof item === "string")) {
		throw new GoldDatasetError(`${location}: answers must contain only strings`);
	}
	if (question.question_type === "fill_blank") {
		if (value.some((item) => item.trim().length === 0)) {
			throw new GoldDatasetError(`${location}: fill_blank gold answers must be non-empty strings`);
		}
		return [...value];
	}
	const normalizedToKey = new Map<string, string>();
	for (const key of Object.keys(question.choices)) normalizedToKey.set(normalizeChoiceLabel(key), key);
	const mapped: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		const key = normalizedToKey.get(normalizeChoiceLabel(item));
		if (!key) throw new GoldDatasetError(`${location}: gold answer is not a valid option key`);
		if (seen.has(key)) throw new GoldDatasetError(`${location}: duplicate gold option key`);
		seen.add(key);
		mapped.push(key);
	}
	if (question.question_type === "single_choice" && mapped.length !== 1) {
		throw new GoldDatasetError(`${location}: single_choice gold must contain exactly one option key`);
	}
	return mapped.sort();
}
