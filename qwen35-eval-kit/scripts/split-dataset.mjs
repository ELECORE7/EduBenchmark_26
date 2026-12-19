// Split an official text question bank into a strict 7-field blind input file and an offline-only gold file.
// Safety: the blind file never contains answer fields; the tool never prints answer values to stdout/stderr.
// Works on Windows and Linux with Node.js >= 22.19. No external dependencies.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const BLIND_FIELDS = ["id", "school_stage", "grade", "subject", "question_type", "question", "choices"];
export const GOLD_FIELDS = ["id", "question_type", "school_stage", "subject", "answers", "answer_text"];
export const TEST_COUNT = 10000;
export const TEST_DISTRIBUTION = { single_choice: 9587, multiple_choice: 147, fill_blank: 266 };
const QUESTION_TYPES = new Set(Object.keys(TEST_DISTRIBUTION));
const BLIND_FIELD_SET = new Set(BLIND_FIELDS);
const FORBIDDEN_CHOICE_KEYS = new Set(["answers", "answer_text", "__proto__", "constructor", "prototype"]);

function sha256Hex(input) {
	return createHash("sha256").update(input).digest("hex");
}

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function describe(value) {
	if (typeof value === "string") return "string";
	if (typeof value === "number") return "number";
	if (typeof value === "boolean") return "boolean";
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return "object";
}

function assertSourceRow(record, index) {
	const location = `source row #${index + 1}`;
	if (!isPlainObject(record)) throw new Error(`${location}: record must be a JSON object`);
	const id = record.id;
	if (typeof id !== "string" || id.trim().length === 0) throw new Error(`${location}: field "id" must be a non-empty string`);
	if (typeof record.school_stage !== "string" || record.school_stage.trim().length === 0) {
		throw new Error(`${location}: field "school_stage" must be a non-empty string`);
	}
	const grade = record.grade;
	const gradeValid =
		grade === null ||
		(typeof grade === "string" && grade.trim().length > 0) ||
		(typeof grade === "number" && Number.isInteger(grade));
	if (!gradeValid) throw new Error(`${location}: field "grade" must be null, an integer or a non-empty string`);
	if (typeof record.subject !== "string" || record.subject.trim().length === 0) {
		throw new Error(`${location}: field "subject" must be a non-empty string`);
	}
	if (typeof record.question_type !== "string" || !QUESTION_TYPES.has(record.question_type)) {
		throw new Error(`${location}: field "question_type" must be single_choice, multiple_choice or fill_blank`);
	}
	if (typeof record.question !== "string" || record.question.trim().length === 0) {
		throw new Error(`${location}: field "question" must be a non-empty string`);
	}
	const choices = record.choices;
	if (!isPlainObject(choices)) throw new Error(`${location}: field "choices" must be a JSON object`);
	const keys = Object.keys(choices);
	for (const key of keys) {
		if (FORBIDDEN_CHOICE_KEYS.has(key)) throw new Error(`${location}: forbidden option key`);
		if (!/^[A-Z]$/.test(key)) throw new Error(`${location}: option keys must be single uppercase ASCII letters A-Z`);
		if (typeof choices[key] !== "string" || choices[key].trim().length === 0) {
			throw new Error(`${location}: option text must be a non-empty string`);
		}
	}
	if (record.question_type === "fill_blank") {
		if (keys.length !== 0) throw new Error(`${location}: fill_blank questions must have an empty choices object`);
	} else if (keys.length < 2) {
		throw new Error(`${location}: choice questions require at least two options`);
	}
	const answers = record.answers;
	if (!Array.isArray(answers) || answers.length === 0) {
		throw new Error(`${location}: field "answers" must be a non-empty array of strings`);
	}
	if (!answers.every((item) => typeof item === "string" && item.trim().length > 0)) {
		throw new Error(`${location}: field "answers" must contain only non-empty strings`);
	}
	if (record.question_type === "fill_blank") {
		// Every fill_blank blank needs a non-empty string answer (the framework compares per blank).
	} else {
		const seen = new Set();
		for (const answer of answers) {
			if (!Object.hasOwn(choices, answer)) {
				throw new Error(`${location}: a choice answer is not one of the option keys`);
			}
			if (seen.has(answer)) throw new Error(`${location}: duplicate choice answer key`);
			seen.add(answer);
		}
		if (record.question_type === "single_choice" && answers.length !== 1) {
			throw new Error(`${location}: single_choice answers must contain exactly one option key`);
		}
	}
	if ("answer_text" in record) {
		const answerText = record.answer_text;
		const answerTextValid =
			answerText === null ||
			typeof answerText === "string" ||
			(Array.isArray(answerText) && answerText.every((item) => typeof item === "string"));
		if (!answerTextValid) {
			throw new Error(`${location}: field "answer_text" must be a string, an array of strings, or null when present`);
		}
	}
}

function copyChoices(choices) {
	const out = {};
	for (const key of Object.keys(choices).sort()) out[key] = choices[key];
	return out;
}

/** Builds one strict 7-field blind row from a validated source row. */
export function buildBlindRow(record) {
	return {
		id: record.id,
		school_stage: record.school_stage,
		grade: record.grade,
		subject: record.subject,
		question_type: record.question_type,
		question: record.question,
		choices: copyChoices(record.choices),
	};
}

/** Builds one gold row (offline scoring only) from a validated source row. */
export function buildGoldRow(record) {
	const row = {
		id: record.id,
		question_type: record.question_type,
		school_stage: record.school_stage,
		subject: record.subject,
		answers: [...record.answers],
	};
	if ("answer_text" in record) {
		row.answer_text = Array.isArray(record.answer_text) ? [...record.answer_text] : record.answer_text;
	}
	return row;
}

/**
 * Validates source rows and returns blind + gold arrays plus type distribution.
 * `split === "test"` enforces the formal test shape (10,000 rows; 9587/147/266).
 */
export function splitDataset(rows, split = "test") {
	if (split !== "test" && split !== "dev" && split !== "train") {
		throw new Error('split must be "test", "dev" or "train"');
	}
	if (!Array.isArray(rows) || rows.length === 0) throw new Error("source dataset must be a non-empty JSON array");
	const ids = new Set();
	const distribution = { single_choice: 0, multiple_choice: 0, fill_blank: 0 };
	const blind = [];
	const gold = [];
	for (const [index, record] of rows.entries()) {
		assertSourceRow(record, index);
		if (ids.has(record.id)) throw new Error(`source row #${index + 1}: duplicate id`);
		ids.add(record.id);
		distribution[record.question_type]++;
		const blindRow = buildBlindRow(record);
		const keys = Object.keys(blindRow);
		if (keys.length !== BLIND_FIELDS.length || keys.some((key) => !BLIND_FIELD_SET.has(key))) {
			throw new Error(`internal error: blind row #${index + 1} does not have exactly 7 whitelisted fields`);
		}
		if (Object.hasOwn(blindRow, "answers") || Object.hasOwn(blindRow, "answer_text")) {
			throw new Error(`internal error: blind row #${index + 1} would contain answer fields`);
		}
		blind.push(blindRow);
		gold.push(buildGoldRow(record));
	}
	if (split === "test") {
		if (blind.length !== TEST_COUNT) {
			throw new Error(`test split must contain exactly ${TEST_COUNT} questions, found ${blind.length}; use --split dev or --split train for other sizes`);
		}
		for (const [type, expected] of Object.entries(TEST_DISTRIBUTION)) {
			if (distribution[type] !== expected) {
				throw new Error(`test split type count mismatch for ${type}: expected ${expected}, found ${distribution[type]}`);
			}
		}
	}
	return { blind, gold, distribution, count: blind.length };
}

function parseArgs(argv) {
	const values = new Map();
	const flags = new Set();
	const valueFlags = new Set(["source", "split", "blind-out", "gold-out"]);
	const booleanFlags = new Set(["dry-run", "force", "help"]);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (!arg.startsWith("--")) throw new Error(`unexpected positional argument: ${arg}`);
		const key = arg.slice(2);
		if (booleanFlags.has(key)) {
			flags.add(key);
			continue;
		}
		if (!valueFlags.has(key)) throw new Error(`unknown option --${key}`);
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) throw new Error(`--${key} requires a value`);
		values.set(key, value);
		index++;
	}
	return { values, flags };
}

function printHelp() {
	console.log(`Usage: node qwen35-eval-kit/scripts/split-dataset.mjs --source <file> --blind-out <file> --gold-out <file> [options]

Splits an official question bank (JSON array with id/school_stage/grade/subject/question_type/question/choices/answers)
into a strict 7-field blind input file and an offline-only gold file. No answer value is ever printed.

Required:
  --source <file>     Official question bank JSON (UTF-8)
  --blind-out <file>  Output blind JSON (id, school_stage, grade, subject, question_type, question, choices only)
  --gold-out <file>   Output gold JSON (offline scoring only; keep away from the model/server and Git)

Options:
  --split <test|dev|train>  Default: test. "test" enforces 10,000 rows and 9587/147/266 distribution.
  --dry-run                 Validate and print summary only; do not write files
  --force                   Overwrite existing blind/gold output files
`);
}

async function main() {
	const { values, flags } = parseArgs(process.argv.slice(2));
	if (flags.has("help")) {
		printHelp();
		return;
	}
	const sourcePath = resolve(values.get("source") ?? "");
	if (!values.get("source")) throw new Error("Missing --source");
	const blindOut = resolve(values.get("blind-out") ?? "");
	if (!values.get("blind-out")) throw new Error("Missing --blind-out");
	const goldOut = resolve(values.get("gold-out") ?? "");
	if (!values.get("gold-out")) throw new Error("Missing --gold-out");
	if (blindOut === goldOut) throw new Error("--blind-out and --gold-out must be different files");
	const split = values.get("split") ?? "test";
	if (!existsSync(sourcePath)) throw new Error(`source file not found: ${sourcePath}`);
	const sourceBytes = readFileSync(sourcePath);
	let sourceText;
	try {
		sourceText = new TextDecoder("utf-8", { fatal: true }).decode(sourceBytes);
	} catch {
		throw new Error("source file is not valid UTF-8");
	}
	let raw;
	try {
		raw = JSON.parse(sourceText.replace(/^\uFEFF/, ""));
	} catch {
		throw new Error("source file is not valid JSON");
	}
	const result = splitDataset(raw, split);
	const blindText = `${JSON.stringify(result.blind, null, 2)}\n`;
	const goldText = `${JSON.stringify(result.gold, null, 2)}\n`;
	const blindBytes = Buffer.from(blindText, "utf8");
	const goldBytes = Buffer.from(goldText, "utf8");
	const summary = {
		ok: true,
		dry_run: flags.has("dry-run"),
		split,
		source: { path: sourcePath, sha256: sha256Hex(sourceBytes), count: result.count },
		blind: {
			path: blindOut,
			sha256: sha256Hex(blindBytes),
			bytes: blindBytes.length,
			count: result.count,
			fields: BLIND_FIELDS,
			distribution: result.distribution,
			contains_gold_fields: false,
		},
		gold: {
			path: goldOut,
			sha256: sha256Hex(goldBytes),
			bytes: goldBytes.length,
			count: result.count,
			fields: result.gold.some((row) => Object.hasOwn(row, "answer_text")) ? GOLD_FIELDS : GOLD_FIELDS.filter((field) => field !== "answer_text"),
			contains_answers: true,
			keep_local_for_scoring_only: true,
		},
		answers_printed: false,
	};
	if (!flags.has("dry-run")) {
		if (!flags.has("force")) {
			for (const path of [blindOut, goldOut]) {
				if (existsSync(path)) throw new Error(`output file already exists (pass --force to overwrite): ${path}`);
			}
		}
		mkdirSync(dirname(blindOut), { recursive: true });
		mkdirSync(dirname(goldOut), { recursive: true });
		writeFileSync(blindOut, blindBytes);
		writeFileSync(goldOut, goldBytes);
	}
	console.log(JSON.stringify(summary, null, 2));
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
	main().catch((error) => {
		console.error(`split-dataset: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	});
}
