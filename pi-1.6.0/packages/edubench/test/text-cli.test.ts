import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parseBlindDataset, parseGoldDataset } from "../src/text-eval/blind.ts";
import { fillAnswersMatch } from "../src/text-eval/fill-blank.ts";
import { validatePredictionsSemantics } from "../src/text-eval/score.ts";
import type { PredictionsDocument } from "../src/text-eval/types.ts";
import { completionOf, fillQuestion, multipleQuestion, singleQuestion, startMockServer } from "./text-fixtures.ts";

// Invoke the standalone text-only CLI entry so this regression suite works both in the full
// monorepo and in the trimmed Qwen3.5 evaluation kit (which does not ship legacy Pi packages).
const launcher = fileURLToPath(new URL("../src/text-eval/standalone-cli.ts", import.meta.url));
const command = process.execPath;
const commandPrefix = [launcher];

let root: string;
let server: Awaited<ReturnType<typeof startMockServer>> | undefined;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "edubench-text-cli-"));
});

async function removeRootWithRetry(): Promise<void> {
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (attempt === 4 || (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")) throw error;
			await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
		}
	}
}

afterEach(async () => {
	try {
		await server?.close();
	} finally {
		server = undefined;
		await removeRootWithRetry();
	}
});

function cli(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			command,
			[...commandPrefix, ...args],
			{
				cwd: root,
				env: {
					PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
					HOME: join(root, "home"),
					PI_CODING_AGENT_DIR: join(root, "agent"),
					TMPDIR: root,
				},
				timeout: 90_000,
			},
			(error, stdout, stderr) => {
				if (error && typeof error.code !== "number") {
					reject(error);
					return;
				}
				resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
			},
		);
	});
}

const questions = [
	singleQuestion("s1", { question: "Q_S1 下列各数中，是质数的是（  ）。" }),
	multipleQuestion("m1", { question: "Q_M1 下列各数中，是偶数的有（  ）。" }),
	fillQuestion("f1", { question: "Q_F1 计算 1/2 + 0 = ______．" }),
	singleQuestion("s2", { question: "Q_S2 下列各数中，是质数的是（  ）。" }),
];

async function writeInputs() {
	const blindPath = join(root, "blind.json");
	const goldPath = join(root, "gold.json");
	const blindText = JSON.stringify(questions);
	await writeFile(blindPath, blindText, "utf8");
	await writeFile(
		goldPath,
		JSON.stringify([
			{ id: "s1", question_type: "single_choice", answers: ["C"], answer_text: ["11"] },
			{ id: "m1", question_type: "multiple_choice", answers: ["A", "C"], answer_text: ["2", "4"] },
			{ id: "f1", question_type: "fill_blank", answers: ["1/2"], answer_text: ["1/2"] },
			{ id: "s2", question_type: "single_choice", answers: ["C"], answer_text: ["11"] },
		]),
		"utf8",
	);
	return { blindPath, goldPath, blindText };
}

function questionMarker(body: Record<string, unknown>): string | null {
	const text = JSON.stringify(body.messages);
	for (const marker of ["Q_S1", "Q_M1", "Q_F1", "Q_S2"]) {
		if (text.includes(marker)) return marker;
	}
	return null;
}

async function startBehaviorServer() {
	const mock = await startMockServer((request) => {
		const body = request.body as Record<string, unknown>;
		const thinking = (body.chat_template_kwargs as { enable_thinking?: boolean } | undefined)?.enable_thinking;
		const text = JSON.stringify(body.messages);
		if (text.includes("答案片段")) {
			return { status: 200, body: completionOf({ content: 'FINAL_ANSWER: ["A", "C"]' }) };
		}
		const marker = questionMarker(body);
		if (thinking === false) {
			if (marker === "Q_S1") return { status: 200, body: completionOf({ content: 'FINAL_ANSWER: ["C"]' }) };
			if (marker === "Q_M1") return { status: 200, body: completionOf({ content: 'FINAL_ANSWER: ["A"]' }) };
			if (marker === "Q_F1") return { status: 200, body: completionOf({ content: 'FINAL_ANSWER: ["１／２"]' }) };
			return { status: 200, body: completionOf({ content: "无法确定答案" }) };
		}
		if (marker === "Q_S1") return { status: 200, body: completionOf({ content: 'FINAL_ANSWER: ["C"]' }) };
		if (marker === "Q_M1") return { status: 200, body: completionOf({ content: "推导略\n答案：A、C" }) };
		if (marker === "Q_F1") {
			if (text.includes("上一次作答没有产生完整可解析的最终答案")) {
				return { status: 200, body: completionOf({ content: 'FINAL_ANSWER: ["1/2"]' }) };
			}
			return { status: 200, body: completionOf({ content: "推导未完成", finish_reason: "length" }) };
		}
		return { status: 200, body: completionOf({ content: 'FINAL_ANSWER: ["A"]' }) };
	});
	server = mock;
	return mock;
}

describe("text-run CLI contract", () => {
	test("help lists the new text-only commands alongside legacy commands", async () => {
		const result = await cli(["--help"]);
		expect(result.code, result.stderr).toBe(0);
		for (const name of [
			"validate",
			"run",
			"report",
			"compare",
			"text-run",
			"seal-run",
			"score",
			"compare-predictions",
		]) {
			expect(result.stdout).toContain(`edubench ${name}`);
		}
	});

	test("requires --no-shuffle and rejects shuffle, variant, subset, gold and test-truncation inputs", async () => {
		const { blindPath, goldPath } = await writeInputs();
		const baseArgs = [
			"text-run",
			"--blind",
			blindPath,
			"--split",
			"dev",
			"--model",
			"qwen3.5-2b",
			"--model-version",
			"v1",
			"--base-url",
			"http://127.0.0.1:1/v1",
			"--thinking",
			"off",
			"--max-tokens",
			"64",
			"--output-dir",
			join(root, "runs"),
		];
		const noShuffle = await cli(baseArgs);
		expect(noShuffle.code).toBe(1);
		expect(noShuffle.stderr).toMatch(/--no-shuffle/);
		const withGold = await cli([...baseArgs, "--no-shuffle", "--gold", goldPath]);
		expect(withGold.code).toBe(1);
		expect(withGold.stderr).toMatch(/--gold|gold/i);
		const withSeeds = await cli([...baseArgs, "--no-shuffle", "--shuffle-seeds", "101"]);
		expect(withSeeds.code).toBe(1);
		const withVariants = await cli([...baseArgs, "--no-shuffle", "--variant-pairs"]);
		expect(withVariants.code).toBe(1);
		const withLimit = await cli([...baseArgs, "--no-shuffle", "--limit", "10"]);
		expect(withLimit.code).toBe(1);
		const testTruncated = await cli(baseArgs.map((arg) => (arg === "dev" ? "test" : arg)).concat("--no-shuffle"));
		expect(testTruncated.code).toBe(1);
		expect(testTruncated.stderr).toMatch(/exactly 10000 blind questions/);
		const baseUrlIndex = baseArgs.indexOf("--base-url");
		const missingBaseUrlArgs = [
			...baseArgs.slice(0, baseUrlIndex),
			...baseArgs.slice(baseUrlIndex + 2),
			"--no-shuffle",
		];
		const missingBaseUrl = await cli(missingBaseUrlArgs);
		expect(missingBaseUrl.code).toBe(1);
		expect(missingBaseUrl.stderr).toMatch(/--base-url/);
		const wrongSha = await cli([...baseArgs, "--no-shuffle", "--expected-dataset-sha256", "0".repeat(64)]);
		expect(wrongSha.code).toBe(1);
		expect(wrongSha.stderr).toMatch(/does not match --expected-dataset-sha256/);
	}, 120_000);

	test("end-to-end Off/High runs, offline scoring, export, comparison and idempotent resume", async () => {
		const { blindPath, goldPath, blindText } = await writeInputs();
		const mock = await startBehaviorServer();
		const runsDir = join(root, "runs");
		const commonArgs = [
			"text-run",
			"--collection-protocol",
			"text-collect-v1",
			"--blind",
			blindPath,
			"--no-shuffle",
			"--split",
			"dev",
			"--model",
			"qwen3.5-2b",
			"--model-version",
			`Q4_K_M:${"a".repeat(64)}`,
			"--base-url",
			mock.baseUrl,
			"--max-tokens",
			"321",
			"--output-dir",
			runsDir,
			"--concurrency",
			"2",
			"--timeout-ms",
			"10000",
			"--retry-backoff-ms",
			"0",
		];
		const off = await cli([...commonArgs, "--thinking", "off", "--run-id", "cli-off-001"]);
		expect(off.code, off.stderr).toBe(0);
		expect(off.stdout).not.toMatch(/accuracy|correct/i);
		expect(off.stdout).not.toMatch(/Predictions/);
		const offRunDir = join(runsDir, "run-cli-off-001");
		const offProtocol = JSON.parse(await readFile(join(offRunDir, "protocol.json"), "utf8")) as {
			thinking: string;
			decoding: { max_tokens: number };
			model_sha256: string | null;
			code_commit: string | null;
		};
		expect(offProtocol.thinking).toBe("off");
		expect(offProtocol.decoding.max_tokens).toBe(321);
		expect(offProtocol.model_sha256).toBe("a".repeat(64));
		expect(offProtocol.code_commit).toMatch(/^[a-f0-9]{40}$/);
		const offRequests = [...mock.requests];
		expect(
			offRequests.every(
				(req) => (req.body.chat_template_kwargs as { enable_thinking: boolean }).enable_thinking === false,
			),
		).toBe(true);
		expect(offRequests.every((req) => req.body.max_tokens === 321)).toBe(true);
		// The gold answer text must never appear in any request.
		expect(offRequests.every((req) => !req.rawBody.includes("answer_text"))).toBe(true);
		const offTiming = JSON.parse(await readFile(join(offRunDir, "timing.json"), "utf8")) as {
			schema: string;
			invocation: string;
			started_mono_ms: number;
			ended_mono_ms: number;
			wall_ms: number;
			first_request_started_mono_ms: number | null;
			first_request_offset_ms: number | null;
			last_request_finished_mono_ms: number | null;
			last_request_finished_offset_ms: number | null;
			last_request_to_flush_ms: number | null;
			physical_requests: number;
			flushed: boolean;
			planned: number;
			completed: number;
			pending: number;
			valid: number;
			anomalies: number;
		};
		expect(offTiming).toMatchObject({
			schema: "text-run-timing-v1",
			invocation: "new",
			physical_requests: offRequests.length,
			flushed: true,
			planned: 4,
			completed: 4,
			pending: 0,
			valid: 3,
			anomalies: 1,
		});
		expect(offTiming.wall_ms).toBeCloseTo(offTiming.ended_mono_ms - offTiming.started_mono_ms, 9);
		expect(offTiming.first_request_started_mono_ms).not.toBeNull();
		expect(offTiming.last_request_finished_mono_ms).not.toBeNull();
		expect(offTiming.first_request_offset_ms).toBeGreaterThanOrEqual(0);
		expect(offTiming.last_request_finished_offset_ms).toBeGreaterThanOrEqual(offTiming.first_request_offset_ms ?? 0);
		expect(offTiming.last_request_to_flush_ms).toBeGreaterThanOrEqual(0);

		const high = await cli([...commonArgs, "--thinking", "high", "--run-id", "cli-high-001"]);
		expect(high.code, high.stderr).toBe(0);
		const highRunDir = join(runsDir, "run-cli-high-001");
		const highRequests = mock.requests.slice(offRequests.length);
		expect(highRequests.length).toBe(5);
		expect(
			highRequests.every(
				(req) => (req.body.chat_template_kwargs as { enable_thinking: boolean }).enable_thinking === true,
			),
		).toBe(true);
		expect(highRequests.every((req) => req.body.max_tokens === 321)).toBe(true);
		const highTerminals = JSON.parse(await readFile(join(highRunDir, "terminals.json"), "utf8")) as Record<
			string,
			{ outcome: string; stage: string; source: string; attempts_used: number }
		>;
		expect(highTerminals.m1).toMatchObject({
			outcome: "valid",
			stage: "R1",
			source: "r1_generic_marker",
			attempts_used: 1,
		});
		expect(highTerminals.f1).toMatchObject({ outcome: "valid", stage: "R3", attempts_used: 2 });
		expect(highTerminals.s1).toMatchObject({ outcome: "valid", stage: "R0", attempts_used: 1 });
		expect(highTerminals.s2).toMatchObject({ outcome: "valid", stage: "R0", attempts_used: 1 });

		// Same seed per question across Off and High.
		const seedByMarker = (reqs: typeof offRequests, marker: string) =>
			reqs.find((req) => JSON.stringify(req.body.messages).includes(marker))?.body.seed;
		expect(seedByMarker(offRequests, "Q_S1")).toBe(seedByMarker(highRequests, "Q_S1"));

		// Offline scoring produces schema-valid Predictions and never touches the run terminal states.
		const predsDir = join(root, "preds");
		const scoreOff = await cli(["score", "--run-dir", offRunDir, "--gold", goldPath, "--out-dir", predsDir]);
		expect(scoreOff.code, scoreOff.stderr).toBe(0);
		const offPredPath = join(predsDir, "Predictions_qwen3.5-2b_cli-off-001.json");
		const offDoc = JSON.parse(await readFile(offPredPath, "utf8")) as PredictionsDocument;
		const blind = parseBlindDataset(blindText, { split: "dev" });
		const gold = parseGoldDataset(await readFile(goldPath, "utf8"), blind);
		expect(() => validatePredictionsSemantics(offDoc, blind, gold)).not.toThrow();
		expect(Object.keys(offDoc).sort()).toEqual([
			"config",
			"model_id",
			"model_version",
			"predictions",
			"run_id",
			"split",
			"summary",
		]);
		expect(offDoc.summary).toMatchObject({
			expected: 4,
			attempted: 4,
			valid: 3,
			correct: 2,
			incorrect: 1,
			anomalies: 1,
			coverage: 0.75,
			anomaly_rate: 0.25,
		});
		expect(offDoc.summary.accuracy).toBeCloseTo(2 / 3, 12);
		expect(offDoc.summary.macro_by_type).toBeCloseTo(2 / 3, 12);
		expect(offDoc.predictions.find((row) => row.id === "f1")).toMatchObject({ prediction: ["１／２"], score: 1 });
		expect(offDoc.predictions.find((row) => row.id === "s2")).toEqual({
			id: "s2",
			prediction: null,
			score: null,
			loss_reason: "missing_prediction",
		});
		expect(fillAnswersMatch(["１／２"], ["1/2"])).toBe(true);
		const audit = JSON.parse(await readFile(join(predsDir, "ScoringAudit_qwen3.5-2b_cli-off-001.json"), "utf8")) as {
			gold_sha256: string;
			predictions_sha256: string;
			scoring_config_sha256: string;
		};
		expect(audit.gold_sha256).toBe(gold.sha256);
		expect(audit.predictions_sha256).toMatch(/^[a-f0-9]{64}$/);
		expect(audit.scoring_config_sha256).toMatch(/^[a-f0-9]{64}$/);
		// Scoring is offline: no additional model requests and terminal files are unchanged.
		expect(mock.requests.length).toBe(offRequests.length + highRequests.length);
		const offTerminalsBefore = await readFile(join(offRunDir, "terminals.json"), "utf8");

		const sealedHigh = await cli(["seal-run", "--run-dir", highRunDir]);
		expect(sealedHigh.code, sealedHigh.stderr).toBe(0);
		expect(sealedHigh.stdout).toContain("Sealed run cli-high-001");
		const highSealSha = (await readFile(join(highRunDir, "seal.sha256"), "utf8")).trim();
		expect(highSealSha).toMatch(/^[a-f0-9]{64}$/);
		const highEventsSealed = await readFile(join(highRunDir, "events.jsonl"), "utf8");
		const sealedHighResume = await cli(["text-run", "--no-shuffle", "--resume", highRunDir]);
		expect(sealedHighResume.code, sealedHighResume.stderr).toBe(0);
		expect(sealedHighResume.stdout).toContain("already sealed");
		expect(await readFile(join(highRunDir, "events.jsonl"), "utf8")).toBe(highEventsSealed);
		const scoreHigh = await cli(["score", "--run-dir", highRunDir, "--gold", goldPath, "--out-dir", predsDir]);
		expect(scoreHigh.code, scoreHigh.stderr).toBe(0);
		const highPredPath = join(predsDir, "Predictions_qwen3.5-2b_cli-high-001.json");
		const highDoc = JSON.parse(await readFile(highPredPath, "utf8")) as PredictionsDocument;
		expect(() => validatePredictionsSemantics(highDoc, blind, gold)).not.toThrow();
		expect(highDoc.summary).toMatchObject({ expected: 4, valid: 4, correct: 3, incorrect: 1, anomalies: 0 });
		expect(highDoc.summary.accuracy).toBeCloseTo(0.75, 12);
		expect(highDoc.summary.macro_by_type).toBeCloseTo((0.5 + 1 + 1) / 3, 12);
		const highAudit = JSON.parse(
			await readFile(join(predsDir, "ScoringAudit_qwen3.5-2b_cli-high-001.json"), "utf8"),
		) as { seal_sha256: string };
		expect(highAudit.seal_sha256).toBe(highSealSha);

		const compareOut = join(root, "comparison.json");
		const compared = await cli([
			"compare-predictions",
			"--base",
			offPredPath,
			"--target",
			highPredPath,
			"--blind",
			blindPath,
			"--out",
			compareOut,
		]);
		expect(compared.code, compared.stderr).toBe(0);
		expect(compared.stdout).toContain("High - Off");
		const comparison = JSON.parse(await readFile(compareOut, "utf8")) as {
			common_size: number;
			base: {
				valid: number;
				missing: number;
				valid_not_in_common: number;
				common: { correct: number; accuracy: number; macro_by_type: number };
			};
			target: {
				valid: number;
				missing: number;
				valid_not_in_common: number;
				common: { correct: number; accuracy: number; macro_by_type: number };
			};
			delta: { label: string; accuracy_pp: number; macro_by_type_pp: number };
			audit_binding: {
				gold_sha256: string;
				dataset_sha256: string;
				base_audit_sha256: string;
				target_audit_sha256: string;
				base_predictions_sha256: string;
				target_predictions_sha256: string;
			};
		};
		expect(comparison.audit_binding.gold_sha256).toBe(gold.sha256);
		expect(comparison.audit_binding.dataset_sha256).toBe(blind.sha256);
		expect(comparison.audit_binding.base_audit_sha256).toMatch(/^[a-f0-9]{64}$/);
		expect(comparison.audit_binding.target_audit_sha256).toMatch(/^[a-f0-9]{64}$/);
		expect(compared.stdout).toContain("Audit binding:");
		expect(comparison.common_size).toBe(3);
		expect(comparison.base).toMatchObject({ valid: 3, missing: 1, valid_not_in_common: 0 });
		expect(comparison.target).toMatchObject({ valid: 4, missing: 0, valid_not_in_common: 1 });
		expect(comparison.base.common).toMatchObject({ correct: 2 });
		expect(comparison.base.common.accuracy).toBeCloseTo(2 / 3, 12);
		expect(comparison.base.common.macro_by_type).toBeCloseTo(2 / 3, 12);
		expect(comparison.target.common.correct).toBe(3);
		expect(comparison.target.common.accuracy).toBe(1);
		expect(comparison.target.common.macro_by_type).toBe(1);
		expect(comparison.delta.label).toBe("High - Off");
		expect(comparison.delta.accuracy_pp).toBeCloseTo(100 / 3, 8);
		expect(comparison.delta.macro_by_type_pp).toBeCloseTo(100 / 3, 8);

		// Idempotent resume: no new requests and no terminal rewrite.
		const requestCount = mock.requests.length;
		const resumed = await cli(["text-run", "--no-shuffle", "--resume", offRunDir]);
		expect(resumed.code, resumed.stderr).toBe(0);
		expect(resumed.stdout).toContain("Resuming run cli-off-001");
		expect(mock.requests.length).toBe(requestCount);
		expect(await readFile(join(offRunDir, "terminals.json"), "utf8")).toBe(offTerminalsBefore);
		const resumedTiming = JSON.parse(await readFile(join(offRunDir, "timing.json"), "utf8")) as {
			invocation: string;
			physical_requests: number;
			first_request_started_mono_ms: number | null;
			last_request_finished_mono_ms: number | null;
			flushed: boolean;
			pending: number;
		};
		expect(resumedTiming).toMatchObject({
			invocation: "resume",
			physical_requests: 0,
			first_request_started_mono_ms: null,
			last_request_finished_mono_ms: null,
			flushed: true,
			pending: 0,
		});
		const mismatch = await cli(["text-run", "--no-shuffle", "--resume", offRunDir, "--thinking", "high"]);
		expect(mismatch.code).toBe(1);
		expect(mismatch.stderr).toMatch(/does not match the saved run protocol/);
		const baseMismatch = await cli([
			"text-run",
			"--no-shuffle",
			"--resume",
			offRunDir,
			"--base-url",
			"http://127.0.0.1:1/v1",
		]);
		expect(baseMismatch.code).toBe(1);
		expect(baseMismatch.stderr).toMatch(/--base-url does not match the saved run protocol/);
		const concurrencyMismatch = await cli(["text-run", "--no-shuffle", "--resume", offRunDir, "--concurrency", "3"]);
		expect(concurrencyMismatch.code).toBe(1);
		expect(concurrencyMismatch.stderr).toMatch(/--concurrency does not match the saved run protocol/);
	}, 180_000);

	test("score refuses bad gold keys and writes no Predictions file", async () => {
		const { blindPath, goldPath } = await writeInputs();
		const mock = await startBehaviorServer();
		const run = await cli([
			"text-run",
			"--collection-protocol",
			"text-collect-v1",
			"--blind",
			blindPath,
			"--no-shuffle",
			"--split",
			"dev",
			"--model",
			"qwen3.5-2b",
			"--model-version",
			"v1",
			"--base-url",
			mock.baseUrl,
			"--thinking",
			"off",
			"--max-tokens",
			"128",
			"--output-dir",
			join(root, "runs"),
			"--run-id",
			"badgold-001",
			"--retry-backoff-ms",
			"0",
		]);
		expect(run.code, run.stderr).toBe(0);
		const badGold = join(root, "bad-gold.json");
		await writeFile(badGold, JSON.stringify([{ id: "s1", question_type: "single_choice", answers: ["C"] }]), "utf8");
		const outDir = join(root, "bad-preds");
		const score = await cli([
			"score",
			"--run-dir",
			join(root, "runs", "run-badgold-001"),
			"--gold",
			badGold,
			"--out-dir",
			outDir,
		]);
		expect(score.code).toBe(1);
		expect(score.stderr).toMatch(/missing id/);
		const entries = await readdir(outDir).catch(() => []);
		expect(entries).toEqual([]);
		void goldPath;
	});

	test("score rejects a run with an unresolved request intent", async () => {
		const { blindPath, goldPath } = await writeInputs();
		const mock = await startBehaviorServer();
		const run = await cli([
			"text-run",
			"--collection-protocol",
			"text-collect-v1",
			"--blind",
			blindPath,
			"--no-shuffle",
			"--split",
			"dev",
			"--model",
			"qwen3.5-2b",
			"--model-version",
			"v1",
			"--base-url",
			mock.baseUrl,
			"--thinking",
			"off",
			"--max-tokens",
			"128",
			"--output-dir",
			join(root, "runs"),
			"--run-id",
			"unresolved-001",
			"--retry-backoff-ms",
			"0",
		]);
		expect(run.code, run.stderr).toBe(0);
		const runDir = join(root, "runs", "run-unresolved-001");
		const eventsPath = join(runDir, "events.jsonl");
		const lines = (await readFile(eventsPath, "utf8")).trim().split("\n");
		const kept = lines
			.map((line) => JSON.parse(line) as { type: string; seq: number })
			.filter((event) => event.type === "request_intent" || event.type === "request_result")
			.map((event, index) => ({ ...event, seq: index + 1 }));
		await writeFile(eventsPath, `${kept.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");
		await writeFile(join(runDir, "terminals.json"), "{}\n", "utf8");
		const score = await cli([
			"score",
			"--run-dir",
			runDir,
			"--gold",
			goldPath,
			"--out-dir",
			join(root, "preds-unres"),
		]);
		expect(score.code).toBe(1);
		expect(score.stderr).toMatch(/without terminal state|resume/);
	});
});
