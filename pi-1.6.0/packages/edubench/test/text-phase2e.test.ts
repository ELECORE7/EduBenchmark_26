import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { parseBlindDataset } from "../src/text-eval/blind.ts";
import { comparePredictionFiles, formatComparisonMarkdown } from "../src/text-eval/compare.ts";
import { sanitizeServerProps, serverPropsIdentitySha256 } from "../src/text-eval/config.ts";
import { DEFAULT_SCORING_CONFIG } from "../src/text-eval/fill-blank.ts";
import { sha256Hex } from "../src/text-eval/normalization.ts";
import { buildInitialMessages, buildRequestBody, deriveSeed, requestSha256 } from "../src/text-eval/prompts.ts";
import { runTextBatch } from "../src/text-eval/run.ts";
import { scoreTextRun } from "../src/text-eval/score.ts";
import {
	buildProtocol,
	createTextRun,
	RunStore,
	sealTextRun,
	sha256File,
	validateProtocol,
	verifyTextRunSeal,
} from "../src/text-eval/storage.ts";
import type { BlindDataset, BlindQuestion, TerminalState, TextProtocol } from "../src/text-eval/types.ts";
import {
	completionOf,
	fillQuestion,
	goldRecord,
	goldText,
	multipleQuestion,
	singleQuestion,
	startMockServer,
} from "./text-fixtures.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	roots.push(root);
	return root;
}

const DECODING = {
	temperature: 0.2,
	top_p: 0.95,
	top_k: 40,
	min_p: 0.05,
	presence_penalty: 0,
	max_tokens: 64,
	seed_mode: "sha256-id-v1",
} as const;

const RAW_SERVER_PROPS = {
	build_info: "b11669-synthetic",
	total_slots: 2,
	model_alias: "qwen3.5-2b",
	model_ftype: "Q4_K - Medium",
	model_path: "C:\\models\\Qwen3.5-2B-Q4_K_M.gguf",
	modalities: { vision: false, video: false, audio: false },
	media_marker: "[img]",
	chat_template: "synthetic chat template {{ messages }}",
	chat_template_caps: { supports_tools: true, supports_tool_calls: true, supports_system_role: true },
	default_generation_settings: {
		n_ctx: 16384,
		params: {
			temperature: 0.2,
			top_p: 0.95,
			top_k: 40,
			min_p: 0.05,
			presence_penalty: 0,
			frequency_penalty: 0,
			repeat_penalty: 1,
			repeat_last_n: 64,
			max_tokens: 12288,
		},
	},
};
const SANITIZED_SERVER_PROPS = sanitizeServerProps(RAW_SERVER_PROPS);
const IDENTITY = {
	codeCommit: "a".repeat(40),
	modelSha256: "b".repeat(64),
	chatTemplateSha256: SANITIZED_SERVER_PROPS.chat_template_sha256 as string,
	serverPropsSha256: serverPropsIdentitySha256(SANITIZED_SERVER_PROPS),
	backendBuild: "b11669-synthetic",
} as const;

function protocolFor(
	blind: BlindDataset,
	runId: string,
	overrides: Partial<Parameters<typeof buildProtocol>[0]> = {},
): TextProtocol {
	return buildProtocol({
		runId,
		split: blind.split,
		modelId: "qwen3.5-2b",
		modelVersion: "v1",
		datasetVersion: "synthetic-v1",
		datasetSha256: blind.sha256,
		datasetCount: blind.questions.length,
		thinking: "off",
		decoding: DECODING,
		concurrency: 2,
		backendBuild: null,
		baseUrl: "http://127.0.0.1:1/v1",
		retryBackoffMs: 0,
		timeoutMs: 5000,
		...overrides,
	});
}

let cachedTestBlind: BlindDataset | undefined;
const TEST_COUNTS = { single_choice: 9587, multiple_choice: 147, fill_blank: 266 } as const;

function syntheticTestBlind(): BlindDataset {
	if (cachedTestBlind) return cachedTestBlind;
	const questions: BlindQuestion[] = [];
	let index = 0;
	for (let count = 0; count < TEST_COUNTS.single_choice; count++, index++) {
		questions.push(singleQuestion(`syn-${String(index).padStart(5, "0")}`));
	}
	for (let count = 0; count < TEST_COUNTS.multiple_choice; count++, index++) {
		questions.push(multipleQuestion(`syn-${String(index).padStart(5, "0")}`));
	}
	for (let count = 0; count < TEST_COUNTS.fill_blank; count++, index++) {
		questions.push(fillQuestion(`syn-${String(index).padStart(5, "0")}`));
	}
	cachedTestBlind = parseBlindDataset(JSON.stringify(questions), { split: "test" });
	return cachedTestBlind;
}

function answerFor(question: BlindQuestion): readonly string[] {
	if (question.question_type === "single_choice") return ["C"];
	if (question.question_type === "multiple_choice") return ["A", "C"];
	return ["1/2"];
}

describe("Phase 2E C1: protocol identity, sealing, formal-test gates", () => {
	test("validates deep protocol identity fields and rejects missing bindings or unsupported recovery versions", () => {
		const testBlind = syntheticTestBlind();
		const testProtocol = protocolFor(testBlind, "formal-proto-001", {
			split: "test",
			datasetCount: 10000,
			...IDENTITY,
		});
		expect(testProtocol.recovery_version).toBe("text-recover-v7");
		expect(() => validateProtocol(testProtocol)).not.toThrow();
		expect(() => validateProtocol({ ...testProtocol, model_sha256: null })).toThrow(/Formal test protocol requires/);
		expect(() => validateProtocol({ ...testProtocol, chat_template_sha256: null })).toThrow(
			/Formal test protocol requires/,
		);
		expect(() => validateProtocol({ ...testProtocol, server_props_sha256: null })).toThrow(
			/Formal test protocol requires/,
		);
		expect(() => validateProtocol({ ...testProtocol, backend_build: null })).toThrow(/Formal test protocol requires/);
		expect(() => validateProtocol({ ...testProtocol, recovery_version: "text-recover-v2" })).toThrow(
			/Unsupported recovery_version/,
		);
		const { chat_template_sha256: _omitted, ...withoutTemplate } = testProtocol as unknown as Record<string, unknown>;
		expect(() => validateProtocol(withoutTemplate)).toThrow(/missing field "chat_template_sha256"/);
		const otherHash = protocolFor(testBlind, "formal-proto-001", {
			split: "test",
			datasetCount: 10000,
			...IDENTITY,
			modelSha256: "e".repeat(64),
		});
		expect(otherHash.protocol_hash).not.toBe(testProtocol.protocol_hash);
	});

	test("seals a complete run, verifies immutable files and audit binding, and rejects post-seal tampering", async () => {
		const root = await tempRoot("edubench-phase2e-seal-");
		const questions = [singleQuestion("s1"), multipleQuestion("m1"), fillQuestion("f1")];
		const blind = parseBlindDataset(JSON.stringify(questions), { split: "dev" });
		const protocol = protocolFor(blind, "seal-complete-001", {
			...IDENTITY,
		});
		const runDir = await createTextRun({
			outputRoot: join(root, "runs"),
			protocol,
			blind,
			serverProps: RAW_SERVER_PROPS,
		});
		const mock = await startMockServer((request) => {
			const text = JSON.stringify(request.body.messages);
			if (text.includes("质数")) return { body: completionOf({ content: 'FINAL_ANSWER: ["C"]' }) };
			if (text.includes("偶数")) return { body: completionOf({ content: 'FINAL_ANSWER: ["A", "C"]' }) };
			return { body: completionOf({ content: 'FINAL_ANSWER: ["1/2"]' }) };
		});
		try {
			const store = await RunStore.open(runDir, { repairTail: true });
			const summary = await runTextBatch(store, { baseUrl: mock.baseUrl, apiKey: null, concurrency: 2 });
			expect(summary).toMatchObject({ planned: 3, completed: 3, pending: 0, valid: 3, anomalies: 0 });
			await store.flush();
		} finally {
			await mock.close();
		}
		const sealed = await sealTextRun(runDir);
		expect(sealed.seal).toMatchObject({
			seal_version: "text-seal-v1",
			run_id: protocol.run_id,
			split: "dev",
			protocol_hash: protocol.protocol_hash,
			expected: 3,
			terminal_count: 3,
			valid_count: 3,
			anomaly_count: 0,
			code_commit: IDENTITY.codeCommit,
			model_sha256: IDENTITY.modelSha256,
			chat_template_sha256: IDENTITY.chatTemplateSha256,
			server_props_sha256: protocol.server_props_sha256,
			backend_build: IDENTITY.backendBuild,
		});
		expect(sealed.seal.blind_source_sha256).toBe(blind.sha256);
		expect(sealed.seal.events_sha256).toMatch(/^[a-f0-9]{64}$/);
		expect(sealed.seal.terminals_sha256).toMatch(/^[a-f0-9]{64}$/);
		const sealText = await readFile(join(runDir, "seal.json"), "utf8");
		expect(sealed.sealSha256).toBe(sha256Hex(sealText));
		expect((await readFile(join(runDir, "seal.sha256"), "utf8")).trim()).toBe(sealed.sealSha256);
		const verified = await verifyTextRunSeal(runDir);
		expect(verified.sealSha256).toBe(sealed.sealSha256);
		await expect(RunStore.open(runDir, { repairTail: true })).rejects.toThrow(/sealed/);

		const goldPath = join(root, "gold.json");
		await writeFile(
			goldPath,
			goldText([
				goldRecord(questions[0], ["C"]),
				goldRecord(questions[1], ["A", "C"]),
				goldRecord(questions[2], ["1/2"]),
			]),
			"utf8",
		);
		const eventsPath = join(runDir, "events.jsonl");
		const terminalsPath = join(runDir, "terminals.json");
		const eventsBefore = await readFile(eventsPath, "utf8");
		const terminalsBefore = await readFile(terminalsPath, "utf8");
		const scored = await scoreTextRun({ runDir, goldPath, outDir: join(root, "preds") });
		const audit = JSON.parse(await readFile(scored.auditPath, "utf8")) as Record<string, unknown>;
		expect(audit).toMatchObject({
			audit_version: "scoring-audit-v2",
			seal_sha256: sealed.sealSha256,
			protocol_hash: protocol.protocol_hash,
			code_commit: IDENTITY.codeCommit,
			model_sha256: IDENTITY.modelSha256,
			chat_template_sha256: IDENTITY.chatTemplateSha256,
			server_props_sha256: protocol.server_props_sha256,
			backend_build: IDENTITY.backendBuild,
			recovery_version: "text-recover-v7",
		});
		expect(await readFile(eventsPath, "utf8")).toBe(eventsBefore);
		expect(await readFile(terminalsPath, "utf8")).toBe(terminalsBefore);

		await writeFile(eventsPath, `${eventsBefore}\n`, "utf8");
		await expect(verifyTextRunSeal(runDir)).rejects.toThrow(/events_sha256/);
		await expect(scoreTextRun({ runDir, goldPath, outDir: join(root, "preds-after-events-tamper") })).rejects.toThrow(
			/seal verification failed/,
		);
		await writeFile(eventsPath, eventsBefore, "utf8");
		await writeFile(terminalsPath, `${terminalsBefore}\n`, "utf8");
		await expect(verifyTextRunSeal(runDir)).rejects.toThrow(/terminals_sha256/);
		await writeFile(terminalsPath, terminalsBefore, "utf8");
		await expect(verifyTextRunSeal(runDir)).resolves.toMatchObject({ sealSha256: sealed.sealSha256 });
	});

	test("refuses to seal incomplete runs and rejects formal-test draft scoring or missing seal", async () => {
		const root = await tempRoot("edubench-phase2e-formal-");
		const incompleteBlind = parseBlindDataset(JSON.stringify([singleQuestion("i1"), singleQuestion("i2")]), {
			split: "dev",
		});
		const incompleteDir = await createTextRun({
			outputRoot: join(root, "runs"),
			protocol: protocolFor(incompleteBlind, "seal-incomplete-001"),
			blind: incompleteBlind,
		});
		await expect(sealTextRun(incompleteDir)).rejects.toThrow(/Cannot seal incomplete run/);

		const testBlind = syntheticTestBlind();
		const testProtocol = protocolFor(testBlind, "formal-score-draft-001", {
			split: "test",
			datasetCount: 10000,
			...IDENTITY,
		});
		const testRunDir = await createTextRun({
			outputRoot: join(root, "runs"),
			protocol: testProtocol,
			blind: testBlind,
			serverProps: RAW_SERVER_PROPS,
		});
		const goldPath = join(root, "absent-gold.json");
		await expect(
			scoreTextRun({
				runDir: testRunDir,
				goldPath,
				outDir: join(root, "preds"),
				allowIncomplete: true,
			}),
		).rejects.toThrow(/Formal test runs cannot be scored as incomplete drafts/);
		await expect(scoreTextRun({ runDir: testRunDir, goldPath, outDir: join(root, "preds") })).rejects.toThrow(
			/seal verification failed: seal\.json is missing/,
		);
	});
});

describe("Phase 2E C2: streaming log, incremental terminal index, 10k resume and scoring", () => {
	test("streams a >10k long-output event log with bounded retention, resumes two pending questions offline, seals and scores", async () => {
		const root = await tempRoot("edubench-phase2e-capacity-");
		const blind = syntheticTestBlind();
		const protocol = protocolFor(blind, "capacity-10k-001", {
			split: "test",
			datasetCount: 10000,
			...IDENTITY,
		});
		const runDir = await createTextRun({
			outputRoot: join(root, "runs"),
			protocol,
			blind,
			serverProps: RAW_SERVER_PROPS,
		});
		const eventsFile = join(runDir, "events.jsonl");
		const fd = openSync(eventsFile, "w");
		const terminals: Record<string, TerminalState> = {};
		const reasoning = "思考过程".repeat(150);
		let seq = 0;
		let buffered: string[] = [];
		let bufferedChars = 0;
		const writeLine = (value: unknown): void => {
			const line = `${JSON.stringify(value)}\n`;
			buffered.push(line);
			bufferedChars += line.length;
			if (bufferedChars >= 1_500_000) {
				writeSync(fd, buffered.join(""));
				buffered = [];
				bufferedChars = 0;
			}
		};
		const timestamp = "2026-12-18T00:00:00.000Z";
		const lastIndex = blind.questions.length - 1;
		try {
			for (const [index, question] of blind.questions.entries()) {
				const prediction = answerFor(question);
				const content = `FINAL_ANSWER: ${JSON.stringify(prediction)}`;
				const seed = deriveSeed(question.id);
				const request = buildRequestBody({
					model_id: protocol.model_id,
					thinking: protocol.thinking,
					decoding: protocol.decoding,
					messages: buildInitialMessages(question),
					seed,
					includeTools: true,
					questionType: question.question_type,
				});
				const attemptId = `cap-${question.id}-a1`;
				writeLine({
					seq: ++seq,
					run_id: protocol.run_id,
					ts: timestamp,
					question_id: question.id,
					type: "request_intent",
					attempt_id: attemptId,
					attempt_no: 1,
					phase: "r0",
					base_phase: "r0",
					retry_of: null,
					seed,
					enable_thinking: false,
					request_sha256: requestSha256(request),
					request,
				});
				writeLine({
					seq: ++seq,
					run_id: protocol.run_id,
					ts: timestamp,
					question_id: question.id,
					type: "request_result",
					attempt_id: attemptId,
					phase: "r0",
					base_phase: "r0",
					status: "response",
					http_status: 200,
					duration_ms: 1,
					response: {
						finishReason: "stop",
						content,
						reasoningContent: reasoning,
						toolCalls: [],
						usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
						systemFingerprint: null,
						raw: { choices: [{ message: { role: "assistant", content, reasoning_content: reasoning } }] },
					},
				});
				if (index < lastIndex - 1) {
					const terminal: TerminalState = {
						question_id: question.id,
						outcome: "valid",
						prediction,
						anomaly_reason: null,
						attempted: true,
						source: "r1_content_marker",
						stage: "R0",
						attempts_used: 1,
					};
					terminals[question.id] = terminal;
					writeLine({
						seq: ++seq,
						run_id: protocol.run_id,
						ts: timestamp,
						question_id: question.id,
						type: "terminal",
						terminal,
					});
				}
			}
			if (buffered.length > 0) writeSync(fd, buffered.join(""));
		} finally {
			closeSync(fd);
		}
		await writeFile(join(runDir, "terminals.json"), `${JSON.stringify(terminals, null, 2)}\n`, "utf8");
		const eventsSize = (await stat(eventsFile)).size;
		expect(eventsSize).toBeGreaterThan(20 * 1024 * 1024);

		const heapBefore = process.memoryUsage().heapUsed;
		const store = await RunStore.open(runDir, { repairTail: true });
		const heapAfter = process.memoryUsage().heapUsed;
		expect(store.terminals.size).toBe(9998);
		expect(store.events).toHaveLength(9998 * 3 + 4);
		expect(store.eventsFor(blind.questions[0].id)).toEqual([]);
		expect(store.eventsFor(blind.questions[lastIndex].id)).toHaveLength(2);
		expect(store.attemptInfo(blind.questions[0].id)).toMatchObject({
			terminated: true,
			intentCount: 1,
			resultCount: 1,
			responseCount: 1,
			openIntentCount: 0,
		});
		// Completed question payloads are dropped from memory; only lightweight summaries remain in public events.
		const firstIntent = store.events.find((event) => event.type === "request_intent");
		expect(firstIntent).toBeDefined();
		expect("request" in (firstIntent as object)).toBe(false);
		const firstResult = store.events.find((event) => event.type === "request_result");
		expect(firstResult).toBeDefined();
		expect("response" in (firstResult as object)).toBe(false);
		expect(heapAfter - heapBefore).toBeLessThan(180 * 1024 * 1024);

		const summary = await runTextBatch(store, {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: null,
			concurrency: 2,
		});
		expect(summary).toMatchObject({
			planned: 10000,
			completed: 10000,
			pending: 0,
			valid: 10000,
			anomalies: 0,
		});
		await store.flush();
		const sealed = await sealTextRun(runDir);
		expect(sealed.seal).toMatchObject({
			expected: 10000,
			terminal_count: 10000,
			valid_count: 10000,
			anomaly_count: 0,
		});
		expect(sealed.seal.raw_responses_sha256).toMatch(/^[a-f0-9]{64}$/);

		const goldPath = join(root, "gold-10k.json");
		await writeFile(
			goldPath,
			goldText(blind.questions.map((question) => goldRecord(question, answerFor(question)))),
			"utf8",
		);
		const scored = await scoreTextRun({ runDir, goldPath, outDir: join(root, "preds") });
		expect(scored.document.summary).toMatchObject({
			expected: 10000,
			attempted: 10000,
			valid: 10000,
			correct: 10000,
			incorrect: 0,
			anomalies: 0,
			accuracy: 1,
		});
		expect(scored.document.predictions).toHaveLength(10000);
		const audit = JSON.parse(await readFile(scored.auditPath, "utf8")) as { seal_sha256?: string };
		expect(audit.seal_sha256).toBe(sealed.sealSha256);
		const runFiles = await readdir(runDir);
		let totalBytes = 0;
		for (const name of runFiles) totalBytes += (await stat(join(runDir, name))).size;
		expect(totalBytes).toBeGreaterThan(eventsSize);
		expect(totalBytes).toBeLessThan(500 * 1024 * 1024);
	}, 60_000);
});

describe("Phase 2E C4: compare binds both scoring audits", () => {
	test("requires and verifies Predictions hashes, same gold, blind and scoring config, and emits audit binding", async () => {
		const root = await tempRoot("edubench-phase2e-compare-");
		const questions = [singleQuestion("s1"), multipleQuestion("m1")];
		const blind = parseBlindDataset(JSON.stringify(questions), { split: "dev" });
		const blindPath = join(root, "blind.json");
		await writeFile(blindPath, JSON.stringify(questions), "utf8");
		const goldPath = join(root, "gold.json");
		await writeFile(
			goldPath,
			goldText([goldRecord(questions[0], ["C"]), goldRecord(questions[1], ["A", "C"])]),
			"utf8",
		);
		const mock = await startMockServer((request) => {
			const text = JSON.stringify(request.body.messages);
			if (text.includes("质数")) return { body: completionOf({ content: 'FINAL_ANSWER: ["C"]' }) };
			const thinking = (request.body.chat_template_kwargs as { enable_thinking?: boolean }).enable_thinking;
			return {
				body: completionOf({
					content: thinking === true ? 'FINAL_ANSWER: ["A", "C"]' : 'FINAL_ANSWER: ["A"]',
				}),
			};
		});
		const runs: { runDir: string; predictionsPath: string; auditPath: string }[] = [];
		try {
			for (const [thinking, runId] of [
				["off", "compare-base-001"],
				["high", "compare-target-001"],
			] as const) {
				const protocol = protocolFor(blind, runId, { thinking });
				const runDir = await createTextRun({ outputRoot: join(root, "runs"), protocol, blind });
				const store = await RunStore.open(runDir, { repairTail: true });
				const summary = await runTextBatch(store, { baseUrl: mock.baseUrl, apiKey: null, concurrency: 2 });
				expect(summary.pending).toBe(0);
				await store.flush();
				const outDir = join(root, "preds", runId);
				const scored = await scoreTextRun({ runDir, goldPath, outDir });
				runs.push({ runDir, predictionsPath: scored.predictionsPath, auditPath: scored.auditPath });
			}
		} finally {
			await mock.close();
		}
		const [base, target] = runs;
		const comparison = await comparePredictionFiles({
			basePath: base.predictionsPath,
			targetPath: target.predictionsPath,
			blindPath,
			scoringConfig: DEFAULT_SCORING_CONFIG,
		});
		expect(comparison.common_size).toBe(2);
		expect(comparison.audit_binding).not.toBeNull();
		const binding = comparison.audit_binding;
		if (!binding) throw new Error("missing audit binding");
		expect(binding.gold_sha256).toBe(sha256Hex(await readFile(goldPath)));
		expect(binding.dataset_sha256).toBe(blind.sha256);
		expect(binding.base_audit_sha256).toBe(await sha256File(base.auditPath));
		expect(binding.target_audit_sha256).toBe(await sha256File(target.auditPath));
		expect(binding.base_predictions_sha256).toBe(await sha256File(base.predictionsPath));
		expect(binding.target_predictions_sha256).toBe(await sha256File(target.predictionsPath));
		expect(formatComparisonMarkdown(comparison)).toContain("Audit binding:");
		const explicit = await comparePredictionFiles({
			basePath: base.predictionsPath,
			targetPath: target.predictionsPath,
			blindPath,
			baseAuditPath: base.auditPath,
			targetAuditPath: target.auditPath,
		});
		expect(explicit.audit_binding).toEqual(binding);

		// Missing sibling audit is rejected.
		const missingDir = join(root, "missing-audit");
		await mkdir(missingDir, { recursive: true });
		const missingPredictions = join(missingDir, "Predictions_qwen3.5-2b_compare-base-001.json");
		await writeFile(missingPredictions, await readFile(base.predictionsPath), "utf8");
		await expect(
			comparePredictionFiles({
				basePath: missingPredictions,
				targetPath: target.predictionsPath,
				blindPath,
			}),
		).rejects.toThrow(/ScoringAudit file is missing/);

		// Tampered Predictions bytes no longer match their audit.
		const tamperedPredictions = join(root, "tampered-predictions.json");
		await writeFile(tamperedPredictions, `${await readFile(base.predictionsPath, "utf8")} `, "utf8");
		await expect(
			comparePredictionFiles({
				basePath: tamperedPredictions,
				targetPath: target.predictionsPath,
				blindPath,
				baseAuditPath: base.auditPath,
			}),
		).rejects.toThrow(/Predictions file hash does not match/);

		const targetAudit = JSON.parse(await readFile(target.auditPath, "utf8")) as Record<string, unknown>;
		const writeTargetAudit = async (name: string, patch: Record<string, unknown>): Promise<string> => {
			const path = join(root, name);
			await writeFile(path, `${JSON.stringify({ ...targetAudit, ...patch }, null, 2)}\n`, "utf8");
			return path;
		};
		const differentGold = await writeTargetAudit("audit-different-gold.json", { gold_sha256: "f".repeat(64) });
		await expect(
			comparePredictionFiles({
				basePath: base.predictionsPath,
				targetPath: target.predictionsPath,
				blindPath,
				targetAuditPath: differentGold,
			}),
		).rejects.toThrow(/different gold fingerprints/);
		const differentConfig = await writeTargetAudit("audit-different-config.json", {
			scoring_config_sha256: "0".repeat(64),
		});
		await expect(
			comparePredictionFiles({
				basePath: base.predictionsPath,
				targetPath: target.predictionsPath,
				blindPath,
				targetAuditPath: differentConfig,
			}),
		).rejects.toThrow(/scoring config hash does not match/);
		const differentDataset = await writeTargetAudit("audit-different-dataset.json", {
			dataset_sha256: "1".repeat(64),
		});
		await expect(
			comparePredictionFiles({
				basePath: base.predictionsPath,
				targetPath: target.predictionsPath,
				blindPath,
				targetAuditPath: differentDataset,
			}),
		).rejects.toThrow(/blind dataset fingerprint/);
	});
});
