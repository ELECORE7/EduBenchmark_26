import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { parseBlindDataset } from "../src/text-eval/blind.ts";
import { runTextCommand } from "../src/text-eval/cli.ts";
import { callCompletion } from "../src/text-eval/client.ts";
import { ConfigError, sanitizeServerProps, serverPropsIdentitySha256 } from "../src/text-eval/config.ts";
import {
	buildInitialMessages,
	buildReinferenceMessages,
	buildRepairMessages,
	buildRequestBody,
	deriveSeed,
	requestSha256,
} from "../src/text-eval/prompts.ts";
import { runQuestion, runTextBatch, TextRunFatalError } from "../src/text-eval/run.ts";
import { buildProtocol, createTextRun, RunStore, StorageError } from "../src/text-eval/storage.ts";
import type {
	BlindQuestion,
	ParsedCompletion,
	RequestIntentEvent,
	TextProtocol,
	ThinkingMode,
} from "../src/text-eval/types.ts";
import {
	completionOf,
	fillQuestion,
	goldText,
	type MockReply,
	multipleQuestion,
	singleQuestion,
	startMockServer,
	toolCall,
} from "./text-fixtures.ts";

const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (cleanup.length > 0) {
		const fn = cleanup.pop();
		if (fn) await fn();
	}
});

async function makeFixture(input: {
	readonly questions: readonly BlindQuestion[];
	readonly baseUrl: string;
	readonly thinking?: ThinkingMode;
	readonly maxTokens?: number;
	readonly timeoutMs?: number;
	readonly retryBackoffMs?: number;
	readonly runId?: string;
}) {
	const root = await mkdtemp(join(tmpdir(), "edubench-text-run-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const blindText = JSON.stringify(input.questions);
	const blind = parseBlindDataset(blindText, { split: "dev" });
	const protocol: TextProtocol = buildProtocol({
		runId: input.runId ?? "20261218T000000Z-run00001",
		split: "dev",
		modelId: "qwen3.5-2b",
		modelVersion: "Q4_K_M-fixture",
		datasetVersion: "dev-synthetic",
		datasetSha256: blind.sha256,
		datasetCount: blind.questions.length,
		thinking: input.thinking ?? "off",
		decoding: {
			temperature: 0.2,
			top_p: 0.95,
			top_k: 40,
			min_p: 0.05,
			presence_penalty: 0,
			max_tokens: input.maxTokens ?? 512,
			seed_mode: "sha256-id-v1",
		},
		concurrency: 1,
		backendBuild: "b11669-fixture",
		baseUrl: input.baseUrl,
		retryBackoffMs: input.retryBackoffMs ?? 0,
		timeoutMs: input.timeoutMs ?? 5000,
	});
	const runDir = await createTextRun({ outputRoot: root, protocol, blind });
	const store = await RunStore.open(runDir, { repairTail: true });
	return { root, blind, blindText, protocol, runDir, store };
}

function reply(input: Parameters<typeof completionOf>[0]): MockReply {
	return { status: 200, body: completionOf(input) };
}

function resultEvents(store: RunStore, questionId?: string) {
	return store.events.filter(
		(event): event is Extract<(typeof store.events)[number], { type: "request_result" }> =>
			event.type === "request_result" && (questionId === undefined || event.question_id === questionId),
	);
}

function intentEvents(store: RunStore, questionId?: string): RequestIntentEvent[] {
	return store.events.filter(
		(event): event is RequestIntentEvent =>
			event.type === "request_intent" && (questionId === undefined || event.question_id === questionId),
	);
}

describe("text blind execution and full request/response retention", () => {
	test("sends real enable_thinking for Off/High, deterministic seed, frozen budget and retains full response fields", async () => {
		const q = singleQuestion("s_5opt", { choices: { A: "1", B: "2", C: "3", D: "4", E: "5" } });
		for (const thinking of ["off", "high"] as const) {
			const server = await startMockServer(() =>
				reply({
					content: 'FINAL_ANSWER: ["E"]',
					reasoning_content: thinking === "high" ? "思考过程：逐一排除。" : null,
					usage: {
						prompt_tokens: 123,
						completion_tokens: 45,
						total_tokens: 168,
						prompt_tokens_details: { cached_tokens: 7 },
					},
				}),
			);
			cleanup.push(server.close);
			const fixture = await makeFixture({ questions: [q], baseUrl: server.baseUrl, thinking, maxTokens: 777 });
			const summary = await runTextBatch(fixture.store, {
				baseUrl: server.baseUrl,
				apiKey: "secret-test-key",
				concurrency: 1,
			});
			expect(summary).toMatchObject({ planned: 1, completed: 1, pending: 0, valid: 1, anomalies: 0 });
			expect(server.requests).toHaveLength(1);
			const body = server.requests[0].body as Record<string, unknown>;
			expect(body).toMatchObject({
				model: "qwen3.5-2b",
				max_tokens: 777,
				temperature: 0.2,
				top_p: 0.95,
				top_k: 40,
				min_p: 0.05,
				presence_penalty: 0,
				stream: false,
				seed: deriveSeed("s_5opt"),
				chat_template_kwargs: { enable_thinking: thinking === "high" },
			});
			expect(body.tools).toEqual([expect.objectContaining({ type: "function" })]);
			expect(server.requests[0].headers.authorization).toBe("Bearer secret-test-key");
			const messages = body.messages as { role: string; content: string }[];
			expect(messages[0].role).toBe("system");
			expect(messages[1].content).toContain("E. 5");
			const intent = intentEvents(fixture.store)[0];
			expect(intent).toMatchObject({
				phase: "r0",
				base_phase: "r0",
				retry_of: null,
				seed: deriveSeed("s_5opt"),
				enable_thinking: thinking === "high",
				request_sha256: requestSha256(intent.request),
			});
			expect(JSON.stringify(fixture.store.events)).not.toContain("secret-test-key");
			const result = resultEvents(fixture.store)[0];
			expect(result.status).toBe("response");
			const parsed = result.response as ParsedCompletion;
			expect(parsed).toMatchObject({
				finishReason: "stop",
				content: 'FINAL_ANSWER: ["E"]',
				reasoningContent: thinking === "high" ? "思考过程：逐一排除。" : null,
				systemFingerprint: "b11669-fixture",
			});
			expect(parsed.usage).toMatchObject({
				prompt_tokens: 123,
				completion_tokens: 45,
				prompt_tokens_details: { cached_tokens: 7 },
			});
			expect(parsed.raw).toMatchObject({ object: "chat.completion", usage: { total_tokens: 168 } });
			const terminal = fixture.store.terminals.get("s_5opt");
			expect(terminal).toMatchObject({
				outcome: "valid",
				prediction: ["E"],
				stage: "R0",
				source: "r1_content_marker",
				attempts_used: 1,
				attempted: true,
			});
			const onDisk = JSON.parse(await readFile(join(fixture.runDir, "terminals.json"), "utf8")) as Record<
				string,
				unknown
			>;
			expect(Object.keys(onDisk)).toEqual(["s_5opt"]);
			const snapshot = await readFile(join(fixture.runDir, "snapshot.json"), "utf8");
			expect(snapshot).not.toContain("secret-test-key");
			expect(JSON.parse(snapshot)).toMatchObject({
				protocol: { thinking, model_id: "qwen3.5-2b" },
				backend_build: "b11669-fixture",
			});
		}
	});

	test("stops immediately on a valid declaration regardless of correctness (wrong answers are never retried)", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["A"]' }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["A"],
			attempts_used: 1,
		});
	});

	test("accepts native submit_answer tool calls and stores tool_calls in the raw response", async () => {
		const calls = [toolCall("submit_answer", { prediction: ["c"] })];
		const server = await startMockServer(() =>
			reply({ content: "已提交", tool_calls: calls, finish_reason: "tool_calls" }),
		);
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			source: "r1_tool_call",
			stage: "R0",
		});
		const result = resultEvents(fixture.store)[0];
		expect((result.response as ParsedCompletion).toolCalls).toEqual(calls);
	});
});

describe("R2 format repair and R3 reinference", () => {
	test("R2 sends only the fragment without question/gold, preserves mode and budget, and accepts mechanically identical repair", async () => {
		const multi = multipleQuestion("m1");
		let repairRequest: Record<string, unknown> | undefined;
		const server = await startMockServer((request) => {
			const body = request.body as Record<string, unknown>;
			const messages = body.messages as { content: string }[];
			const user = messages[1].content;
			if (user.includes("答案片段")) {
				repairRequest = body;
				return reply({ content: 'FINAL_ANSWER: ["A", "C"]' });
			}
			return reply({ content: "推导略\nFINAL_ANSWER: [A, C]" });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({
			questions: [multi],
			baseUrl: server.baseUrl,
			thinking: "high",
			maxTokens: 900,
		});
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(2);
		expect(repairRequest).toBeDefined();
		expect(repairRequest).toMatchObject({
			max_tokens: 900,
			seed: deriveSeed("m1"),
			chat_template_kwargs: { enable_thinking: true },
		});
		expect(repairRequest?.tools).toBeUndefined();
		const repairMessages = JSON.stringify(repairRequest?.messages);
		expect(repairMessages).toContain("[A, C]");
		expect(repairMessages).not.toContain("下列各数中");
		expect(repairMessages).not.toContain("是偶数的有");
		expect(repairMessages).not.toContain("选项：");
		const intents = intentEvents(fixture.store);
		expect(intents.map((intent) => [intent.phase, intent.base_phase])).toEqual([
			["r0", "r0"],
			["r2_repair", "r2_repair"],
		]);
		expect(intents[1].enable_thinking).toBe(true);
		expect(fixture.store.terminals.get("m1")).toMatchObject({
			outcome: "valid",
			prediction: ["A", "C"],
			source: "r2_format_repair",
			stage: "R2",
			attempts_used: 2,
		});
	});

	test("R2 rejects a repair that changes values or order and ends as parse_error without R3", async () => {
		let calls = 0;
		const server = await startMockServer(() => {
			calls++;
			if (calls === 1) return reply({ content: "推导略\nFINAL_ANSWER: [A, C]" });
			return reply({ content: 'FINAL_ANSWER: ["A", "D"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [multipleQuestion("m1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(2);
		expect(fixture.store.terminals.get("m1")).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			source: "r2_repair_rejected",
			stage: "R2",
			attempts_used: 2,
		});
	});

	test("R3 triggers only for truncation/protocol loss, keeps same mode/budget/seed, and accepts the reinference", async () => {
		const server = await startMockServer((request) => {
			const index = request.index;
			if (index === 0) return reply({ content: "很长但没有给出最终答案", finish_reason: "length" });
			return reply({ content: 'FINAL_ANSWER: ["C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({
			questions: [singleQuestion("s1")],
			baseUrl: server.baseUrl,
			thinking: "high",
			maxTokens: 333,
		});
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(2);
		const first = server.requests[0].body as Record<string, unknown>;
		const second = server.requests[1].body as Record<string, unknown>;
		expect(second).toMatchObject({
			max_tokens: first.max_tokens,
			seed: first.seed,
			temperature: first.temperature,
			chat_template_kwargs: { enable_thinking: true },
		});
		expect(JSON.stringify(second.messages)).toContain("下列各数中");
		expect(JSON.stringify(second.messages)).toContain("上一次作答没有产生完整可解析的最终答案");
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			stage: "R3",
			attempts_used: 2,
		});
		expect(fixture.store.terminals.get("s1")?.source).toMatch(/^r3_reinference:/);
		expect(intentEvents(fixture.store).map((intent) => [intent.phase, intent.base_phase])).toEqual([
			["r0", "r0"],
			["r3_reinference", "r3_reinference"],
		]);
	});

	test("truncation with a complete trustworthy answer is accepted without R3", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]', finish_reason: "length" }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		expect(fixture.store.terminals.get("s1")).toMatchObject({ outcome: "valid", prediction: ["C"], stage: "R0" });
	});

	test.each([
		{
			name: "conflict",
			content: 'FINAL_ANSWER: ["A"]\nFINAL_ANSWER: ["C"]',
			reason: "parse_error",
			source: "r1_conflict",
		},
		{ name: "abstain", content: "无法确定答案", reason: "missing_prediction", source: "r1_missing_prediction" },
		{ name: "blank content", content: "", reason: "missing_prediction", source: "r1_missing_prediction" },
		{
			name: "single multiple keys",
			content: 'FINAL_ANSWER: ["A", "C"]',
			reason: "invalid_format",
			source: "r1_invalid_format",
		},
		{ name: "unknown key", content: 'FINAL_ANSWER: ["Z"]', reason: "invalid_format", source: "r1_invalid_format" },
		{ name: "derivation only", content: "推导过程，没有结论", reason: "parse_error", source: "r1_parse_error" },
	])("does not grant R3 to $name", async ({ content, reason, source }) => {
		const server = await startMockServer(() => reply({ content }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: reason,
			source,
			attempts_used: 1,
		});
	});
});

describe("transport retries and request budget", () => {
	test("429 retries use identical request parameters and seed, then succeed within budget", async () => {
		let calls = 0;
		const server = await startMockServer(() => {
			calls++;
			if (calls === 1) return { status: 429, body: { error: { message: "rate limited" } } };
			return reply({ content: 'FINAL_ANSWER: ["C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(2);
		expect(server.requests[0].rawBody).toBe(server.requests[1].rawBody);
		const intents = intentEvents(fixture.store);
		expect(intents).toHaveLength(2);
		expect(intents[1]).toMatchObject({
			phase: "t_retry",
			base_phase: "r0",
			retry_of: intents[0].attempt_id,
			request_sha256: intents[0].request_sha256,
		});
		const results = resultEvents(fixture.store);
		expect(results[0]).toMatchObject({ status: "http_error", http_status: 429 });
		expect(results[1]).toMatchObject({ status: "response", http_status: 200 });
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			attempts_used: 2,
		});
	});

	test("a bad 200 response package is retried as transient and then succeeds", async () => {
		let calls = 0;
		const server = await startMockServer(() => {
			calls++;
			if (calls === 1) return { status: 200, rawBody: "{not-json" };
			return reply({ content: 'FINAL_ANSWER: ["C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(2);
		const results = resultEvents(fixture.store);
		expect(results[0]).toMatchObject({ status: "bad_response", http_status: 200 });
		expect(results[0].raw_text).toBe("{not-json");
		expect(fixture.store.terminals.get("s1")).toMatchObject({ outcome: "valid", attempts_used: 2 });
	});

	test("a later transport failure after a consumable gate never overwrites the original evidence", async () => {
		let calls = 0;
		const server = await startMockServer(() => {
			calls++;
			if (calls === 1) return reply({ content: "截断无答案", finish_reason: "length" });
			return { status: 503, body: { error: { message: "busy" } } };
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(intentEvents(fixture.store).map((intent) => [intent.phase, intent.base_phase])).toEqual([
			["r0", "r0"],
			["r3_reinference", "r3_reinference"],
			["t_retry", "r3_reinference"],
		]);
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			attempts_used: 3,
		});
	});

	test("timeouts are transient retries and do not change the request body", async () => {
		let calls = 0;
		const server = await startMockServer(() => {
			calls++;
			if (calls === 1) return { ...reply({ content: 'FINAL_ANSWER: ["C"]' }), delayMs: 150 };
			return reply({ content: 'FINAL_ANSWER: ["C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({
			questions: [singleQuestion("s1")],
			baseUrl: server.baseUrl,
			timeoutMs: 40,
		});
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(2);
		expect(server.requests[0].rawBody).toBe(server.requests[1].rawBody);
		const results = resultEvents(fixture.store);
		expect(results[0]).toMatchObject({ status: "transport_error", http_status: null });
		expect(results[0].error).toMatch(/timed out/);
		expect(fixture.store.terminals.get("s1")).toMatchObject({ outcome: "valid", attempts_used: 2 });
	});

	test("exhausting three transient failures yields request_failed and never more than three physical requests", async () => {
		const server = await startMockServer(() => ({ status: 500, body: { error: { message: "boom" } } }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(intentEvents(fixture.store)).toHaveLength(3);
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "request_failed",
			attempted: true,
			attempts_used: 3,
		});
	});

	test("budget is shared across R0, T, R2 and R3 and never exceeds three requests", async () => {
		let calls = 0;
		const server = await startMockServer(() => {
			calls++;
			if (calls <= 2) return { status: 503, body: { error: { message: "busy" } } };
			if (calls === 3) return reply({ content: "截断", finish_reason: "length" });
			return reply({ content: 'FINAL_ANSWER: ["C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "parse_error",
			attempts_used: 3,
		});
		expect(intentEvents(fixture.store).map((intent) => intent.phase)).toEqual(["r0", "t_retry", "t_retry"]);
	});

	test("R3 transport failure still classifies from the earlier consumable response and stays within budget", async () => {
		let calls = 0;
		const server = await startMockServer(() => {
			calls++;
			if (calls === 1) return reply({ content: "截断无答案", finish_reason: "length" });
			if (calls === 2) return { status: 429, body: { error: { message: "busy" } } };
			return reply({ content: 'FINAL_ANSWER: ["C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(intentEvents(fixture.store).map((intent) => [intent.phase, intent.base_phase])).toEqual([
			["r0", "r0"],
			["r3_reinference", "r3_reinference"],
			["t_retry", "r3_reinference"],
		]);
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			stage: "R3",
			attempts_used: 3,
		});
	});

	test("non-retryable 4xx aborts as a fatal evaluation error without fabricating an anomaly terminal", async () => {
		const server = await startMockServer(() => ({ status: 400, body: { error: { message: "bad request" } } }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await expect(
			runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 }),
		).rejects.toBeInstanceOf(TextRunFatalError);
		expect(server.requests).toHaveLength(1);
		expect(fixture.store.terminals.size).toBe(0);
		expect(resultEvents(fixture.store)[0]).toMatchObject({ status: "fatal_error", http_status: 400 });
	});
});

describe("crash recovery, tail repair and idempotent resume", () => {
	test("resuming a completed run sends no new requests and changes no terminal", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		const firstTerminal = fixture.store.terminals.get("s1");
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		const summary = await runTextBatch(reopened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		expect(summary).toMatchObject({ planned: 1, completed: 1, pending: 0 });
		expect(reopened.terminals.get("s1")).toEqual(firstTerminal);
	});

	test("a persisted response without a terminal event is replayed offline with zero new requests", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]', reasoning_content: "思考" }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		// Simulate a crash after persisting intent+response but before writing decision/terminal events.
		const eventsPath = join(fixture.runDir, "events.jsonl");
		const lines = (await readFile(eventsPath, "utf8")).trim().split("\n");
		const kept = lines.filter((line) => {
			const event = JSON.parse(line) as { type: string };
			return event.type === "request_intent" || event.type === "request_result";
		});
		await writeFile(eventsPath, `${kept.join("\n")}\n`, "utf8");
		await writeFile(join(fixture.runDir, "terminals.json"), "{}\n", "utf8");
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		expect(reopened.terminals.size).toBe(0);
		await runTextBatch(reopened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		expect(reopened.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			attempts_used: 1,
		});
		const after = await readFile(join(fixture.runDir, "terminals.json"), "utf8");
		expect(JSON.parse(after)).toMatchObject({ s1: { outcome: "valid", prediction: ["C"] } });
	});

	test("an open intent without a result is marked interrupted, consumes budget and is retried as a new attempt", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		const seed = deriveSeed("s1");
		const body = buildRequestBody({
			model_id: fixture.protocol.model_id,
			thinking: fixture.protocol.thinking,
			decoding: fixture.protocol.decoding,
			messages: buildInitialMessages(fixture.blind.questions[0]),
			seed,
			includeTools: true,
		});
		fixture.store.appendIntent({
			question_id: "s1",
			attempt_id: "openintent01-a1",
			attempt_no: 1,
			phase: "r0",
			base_phase: "r0",
			retry_of: null,
			seed,
			enable_thinking: false,
			request_sha256: requestSha256(body),
			request: body,
		});
		// Simulate abrupt process death here: no result event, no terminal.
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		await runTextBatch(reopened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		const intents = intentEvents(reopened);
		expect(intents).toHaveLength(2);
		expect(intents[1]).toMatchObject({
			phase: "t_retry",
			base_phase: "r0",
			retry_of: "openintent01-a1",
			request_sha256: intents[0].request_sha256,
		});
		expect(resultEvents(reopened)[0]).toMatchObject({ status: "interrupted", attempt_id: "openintent01-a1" });
		expect(reopened.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			attempts_used: 2,
		});
	});

	test("resume never resets the request budget: two open intents leave only one physical request", async () => {
		const server = await startMockServer(() => ({ status: 500, body: { error: { message: "down" } } }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		const seed = deriveSeed("s1");
		const body = buildRequestBody({
			model_id: fixture.protocol.model_id,
			thinking: fixture.protocol.thinking,
			decoding: fixture.protocol.decoding,
			messages: buildInitialMessages(fixture.blind.questions[0]),
			seed,
			includeTools: true,
		});
		const requestHash = requestSha256(body);
		fixture.store.appendIntent({
			question_id: "s1",
			attempt_id: "intent01-a1",
			attempt_no: 1,
			phase: "r0",
			base_phase: "r0",
			retry_of: null,
			seed,
			enable_thinking: false,
			request_sha256: requestHash,
			request: body,
		});
		fixture.store.appendIntent({
			question_id: "s1",
			attempt_id: "intent01-a2",
			attempt_no: 2,
			phase: "t_retry",
			base_phase: "r0",
			retry_of: "intent01-a1",
			seed,
			enable_thinking: false,
			request_sha256: requestHash,
			request: body,
		});
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		await runTextBatch(reopened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		expect(intentEvents(reopened)).toHaveLength(3);
		expect(reopened.terminals.get("s1")).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "request_failed",
			attempted: true,
			attempts_used: 3,
		});
	});

	test("repairs a torn final JSONL line and continues without losing completed work", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		const eventsPath = join(fixture.runDir, "events.jsonl");
		await appendFile(eventsPath, '{"seq":99,"run_id":"torn', "utf8");
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		expect(reopened.terminals.get("s1")).toMatchObject({ outcome: "valid", prediction: ["C"] });
		const repairedText = await readFile(eventsPath, "utf8");
		expect(repairedText.endsWith("\n")).toBe(true);
		expect(() => JSON.parse(repairedText.split("\n").filter(Boolean).at(-1) as string)).not.toThrow();
		// Appending new events after tail repair keeps contiguous sequence numbers.
		const reopened2 = await RunStore.open(fixture.runDir, { repairTail: true });
		expect(reopened2.events.at(-1)?.seq).toBe(reopened.events.at(-1)?.seq);
	});

	test("rejects middle corruption, conflicting terminals, foreign run ids, unknown ids and protocol tampering", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		const eventsPath = join(fixture.runDir, "events.jsonl");
		const goodEvents = await readFile(eventsPath, "utf8");
		const lines = goodEvents.trim().split("\n");
		const brokenMiddle = [lines[0], "{broken", ...lines.slice(1)].join("\n");
		await writeFile(eventsPath, `${brokenMiddle}\n`, "utf8");
		await expect(RunStore.open(fixture.runDir, { repairTail: true })).rejects.toThrow(StorageError);
		await writeFile(eventsPath, goodEvents, "utf8");

		const conflicting = [
			...lines,
			JSON.stringify({
				...JSON.parse(lines.at(-1) as string),
				seq: lines.length + 1,
				terminal: { ...JSON.parse(lines.at(-1) as string).terminal, prediction: ["A"] },
			}),
		].join("\n");
		await writeFile(eventsPath, `${conflicting}\n`, "utf8");
		await expect(RunStore.open(fixture.runDir, { repairTail: true })).rejects.toThrow(/Conflicting terminal/);
		await writeFile(eventsPath, goodEvents, "utf8");

		const foreign = lines.map((line, index) => {
			if (index !== 0) return line;
			return JSON.stringify({ ...JSON.parse(line), run_id: "other-run-id" });
		});
		await writeFile(eventsPath, `${foreign.join("\n")}\n`, "utf8");
		await expect(RunStore.open(fixture.runDir, { repairTail: true })).rejects.toThrow(/different run_id/);
		await writeFile(eventsPath, goodEvents, "utf8");

		const unknownId = lines.map((line, index) => {
			if (index !== 0) return line;
			return JSON.stringify({ ...JSON.parse(line), question_id: "unknown-id" });
		});
		await writeFile(eventsPath, `${unknownId.join("\n")}\n`, "utf8");
		await expect(RunStore.open(fixture.runDir, { repairTail: true })).rejects.toThrow(/unknown question id/);
		await writeFile(eventsPath, goodEvents, "utf8");

		const protocolPath = join(fixture.runDir, "protocol.json");
		const protocolRaw = await readFile(protocolPath, "utf8");
		const tampered = JSON.parse(protocolRaw) as Record<string, unknown>;
		tampered.thinking = "high";
		await writeFile(protocolPath, JSON.stringify(tampered), "utf8");
		await expect(RunStore.open(fixture.runDir, { repairTail: true })).rejects.toThrow(/protocol hash mismatch/);
		await writeFile(protocolPath, protocolRaw, "utf8");

		const terminalsPath = join(fixture.runDir, "terminals.json");
		const terminalsRaw = await readFile(terminalsPath, "utf8");
		const badTerminals = JSON.parse(terminalsRaw) as Record<string, { prediction: string[] }>;
		badTerminals.s1 = { ...badTerminals.s1, prediction: ["A"] };
		await writeFile(terminalsPath, JSON.stringify(badTerminals), "utf8");
		await expect(RunStore.open(fixture.runDir, { repairTail: true })).rejects.toThrow(/disagrees with event log/);
	});
});

describe("concurrency and gold isolation", () => {
	test("worker pool respects concurrency, preserves all terminals and leaves contiguous event sequence", async () => {
		const questions = Array.from({ length: 6 }, (_, i) => singleQuestion(`c${i}`));
		const server = await startMockServer(() => ({ ...reply({ content: 'FINAL_ANSWER: ["C"]' }), delayMs: 25 }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions, baseUrl: server.baseUrl });
		const summary = await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 3 });
		expect(summary).toMatchObject({ planned: 6, completed: 6, pending: 0, valid: 6 });
		expect(server.maxActive).toBeGreaterThanOrEqual(2);
		expect(server.maxActive).toBeLessThanOrEqual(3);
		expect(fixture.store.terminals.size).toBe(6);
		for (let i = 0; i < fixture.store.events.length; i++) {
			expect(fixture.store.events[i].seq).toBe(i + 1);
		}
		const seeds = new Set(intentEvents(fixture.store).map((intent) => intent.seed));
		expect(seeds.size).toBe(6);
		// Reopen and verify persisted terminal index matches the event log.
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		expect(reopened.terminals.size).toBe(6);
	});

	test("fake gold sentinels never enter requests, events or stop decisions", async () => {
		const q = singleQuestion("s1");
		const sentinelA = "GOLD_SENTINEL_ALPHA_111";
		const sentinelB = "GOLD_SENTINEL_BETA_222";
		const root = await mkdtemp(join(tmpdir(), "edubench-gold-isolation-"));
		cleanup.push(() => rm(root, { recursive: true, force: true }));
		const blindText = JSON.stringify([q]);
		const blind = parseBlindDataset(blindText, { split: "dev" });
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(server.close);
		const makeRun = async (runId: string, goldSentinel: string) => {
			const goldPath = join(root, `gold-${runId}.json`);
			await writeFile(
				goldPath,
				goldText([{ id: "s1", question_type: "single_choice", answers: [goldSentinel] }]),
				"utf8",
			);
			const protocol = buildProtocol({
				runId,
				split: "dev",
				modelId: "qwen3.5-2b",
				modelVersion: "Q4_K_M-fixture",
				datasetVersion: "dev-synthetic",
				datasetSha256: blind.sha256,
				datasetCount: 1,
				thinking: "off",
				decoding: {
					temperature: 0.2,
					top_p: 0.95,
					top_k: 40,
					min_p: 0.05,
					presence_penalty: 0,
					max_tokens: 512,
					seed_mode: "sha256-id-v1",
				},
				concurrency: 1,
				backendBuild: null,
				baseUrl: server.baseUrl,
				retryBackoffMs: 0,
				timeoutMs: 5000,
			});
			const runDir = await createTextRun({ outputRoot: root, protocol, blind });
			const store = await RunStore.open(runDir, { repairTail: true });
			await runTextBatch(store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
			return { runDir, store, goldSentinel };
		};
		const runA = await makeRun("20261218T000010Z-gold000a", sentinelA);
		const runB = await makeRun("20261218T000011Z-gold000b", sentinelB);
		expect(server.requests).toHaveLength(2);
		expect(server.requests[0].rawBody).toBe(server.requests[1].rawBody);
		for (const run of [runA, runB]) {
			const eventText = await readFile(join(run.runDir, "events.jsonl"), "utf8");
			const snapshotText = await readFile(join(run.runDir, "snapshot.json"), "utf8");
			const terminalText = await readFile(join(run.runDir, "terminals.json"), "utf8");
			for (const sentinel of [sentinelA, sentinelB]) {
				expect(eventText).not.toContain(sentinel);
				expect(snapshotText).not.toContain(sentinel);
				expect(terminalText).not.toContain(sentinel);
			}
			expect(run.store.terminals.get("s1")).toMatchObject({ outcome: "valid", prediction: ["C"] });
		}
		expect(runA.store.terminals.get("s1")?.prediction).toEqual(runB.store.terminals.get("s1")?.prediction);
		void runA.goldSentinel;
	});

	test("runQuestion is idempotent once a terminal exists and skips network work", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runQuestion(fixture.blind.questions[0], fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		await runQuestion(fixture.blind.questions[0], fixture.store, {
			baseUrl: server.baseUrl,
			apiKey: null,
			concurrency: 1,
		});
		expect(server.requests).toHaveLength(1);
	});
});

describe("Phase 2 code-review regressions (A1/A2/A5)", () => {
	const legitServerProps = {
		default_generation_settings: {
			params: {
				seed: 4294967295,
				temperature: 0.8,
				top_k: 40,
				top_p: 0.95,
				min_p: 0.05,
				max_tokens: 12288,
				presence_penalty: 0,
				frequency_penalty: 0,
				repeat_penalty: 1,
				repeat_last_n: 64,
				n_predict: -1,
				chat_format: "Content-only",
				reasoning_format: "none",
				reasoning_in_content: false,
				ignore_eos: false,
				stream: false,
				generation_prompt: "GENERATION_PROMPT_SENTINEL",
				samplers: ["top_k", "top_p"],
				"speculative.types": "none",
				lora: [],
			},
			n_ctx: 16384,
		},
		total_slots: 1,
		model_alias: "qwen3.5-2b",
		model_ftype: "Q4_K - Medium",
		model_path: "C:\\private-models\\qwen3.5-2b\\Qwen3.5-2B-Q4_K_M.gguf",
		modalities: { vision: false, video: false, audio: false },
		media_marker: "[img]",
		endpoint_slots: true,
		endpoint_props: true,
		endpoint_metrics: true,
		ui: false,
		ui_settings: {},
		chat_template: "CHAT_TEMPLATE_RAW_SENTINEL {{ messages }}",
		chat_template_caps: {
			supports_object_arguments: true,
			supports_parallel_tool_calls: true,
			supports_preserve_reasoning: false,
			supports_reasoning_effort: false,
			supports_string_content: true,
			supports_system_role: true,
			supports_tool_calls: true,
			supports_tools: true,
			supports_typed_content: false,
		},
		bos_token: "BOS_TOKEN_SENTINEL",
		eos_token: "EOS_TOKEN_SENTINEL",
		build_info: "b11669-fixture",
		is_sleeping: false,
		cors_proxy_enabled: false,
	};

	test("renders question, option and repair fragment text literally without dollar or template substitution", () => {
		const trickyQuestion = "price $$ / $& / $' / $` / $1 / {optionsBlock} / {question} / {fragment}";
		const tricky = singleQuestion("tricky", {
			question: trickyQuestion,
			choices: { E: "$&", A: "$$", C: "{optionsBlock}", B: "$'" },
		});
		const parsed = parseBlindDataset(JSON.stringify([tricky]), { split: "dev" });
		const question = parsed.questions[0];
		expect(question.question).toBe(trickyQuestion);
		expect(Object.keys(question.choices)).toEqual(["E", "A", "C", "B"]);
		const initial = buildInitialMessages(question);
		const reinf = buildReinferenceMessages(question);
		for (const message of [initial[1].content, reinf[1].content]) {
			expect(message).toContain(trickyQuestion);
			for (const [key, value] of Object.entries(tricky.choices)) {
				expect(message).toContain(`${key}. ${value}`);
			}
			expect(message.indexOf("E. $&")).toBeLessThan(message.indexOf("A. $$"));
			expect(message.indexOf("A. $$")).toBeLessThan(message.indexOf("C. {optionsBlock}"));
			expect(message.indexOf("C. {optionsBlock}")).toBeLessThan(message.indexOf("B. $'"));
		}
		const fragment = "答案：$& $$ $' $` $1 {fragment} {optionsBlock}";
		const repair = buildRepairMessages(fragment);
		expect(repair[1].content).toContain(fragment);
		expect(repair[1].content).not.toContain("题型：");
		const request = buildRequestBody({
			model_id: "qwen3.5-2b",
			thinking: "off",
			decoding: {
				temperature: 0.2,
				top_p: 0.95,
				top_k: 40,
				min_p: 0.05,
				presence_penalty: 0,
				max_tokens: 512,
				seed_mode: "sha256-id-v1",
			},
			messages: initial,
			seed: deriveSeed(question.id),
			includeTools: true,
		});
		expect(request.messages[1].content).toContain(trickyQuestion);
	});

	test("sanitizes legal llama.cpp /props and rejects arbitrary, nested or array props before runs or requests", async () => {
		const summary = sanitizeServerProps(legitServerProps);
		expect(summary).toMatchObject({
			total_slots: 1,
			model_alias: "qwen3.5-2b",
			model_ftype: "Q4_K - Medium",
			model_file: "Qwen3.5-2B-Q4_K_M.gguf",
			build_info: "b11669-fixture",
			modalities: { vision: false, video: false, audio: false },
			default_generation_settings: { n_ctx: 16384, params: { max_tokens: 12288 } },
		});
		expect(summary).not.toHaveProperty("chat_template");
		expect(summary).not.toHaveProperty("model_path");
		expect(summary).not.toHaveProperty("bos_token");
		expect(summary).not.toHaveProperty("eos_token");
		const summaryText = JSON.stringify(summary);
		for (const sentinel of [
			"CHAT_TEMPLATE_RAW_SENTINEL",
			"private-models",
			"BOS_TOKEN_SENTINEL",
			"EOS_TOKEN_SENTINEL",
			"GENERATION_PROMPT_SENTINEL",
		]) {
			expect(summaryText).not.toContain(sentinel);
		}
		const invalidProps: readonly unknown[] = [
			{ answers: ["PRIVATE_IN_PROPS"], answer_text: ["PRIVATE_SENTINEL"], credentials: "NOT_A_REAL_KEY" },
			[],
			[legitServerProps],
			{ ...legitServerProps, answer_text: ["PRIVATE_SENTINEL"] },
			{
				...legitServerProps,
				default_generation_settings: { n_ctx: 1, params: { answers: ["PRIVATE_SENTINEL"] } },
			},
			{ ...legitServerProps, modalities: { vision: "PRIVATE_SENTINEL" } },
			{ ...legitServerProps, chat_template_caps: { supports_tools: ["PRIVATE_SENTINEL"] } },
			{ ...legitServerProps, ui_settings: { answers: "PRIVATE_SENTINEL" } },
			{ ...legitServerProps, default_generation_settings: [1, 2, 3] },
		];
		for (const bad of invalidProps) {
			let caught: unknown;
			try {
				sanitizeServerProps(bad);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(ConfigError);
			const message = (caught as Error).message;
			expect(message).not.toContain("PRIVATE_SENTINEL");
			expect(message).not.toContain("NOT_A_REAL_KEY");
			expect(message).not.toContain("PRIVATE_IN_PROPS");
		}

		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(server.close);
		const roots = await Promise.all([
			mkdtemp(join(tmpdir(), "edubench-props-api-")),
			mkdtemp(join(tmpdir(), "edubench-props-cli-")),
		]);
		for (const dir of roots) cleanup.push(() => rm(dir, { recursive: true, force: true }));
		const [root, cliRoot] = roots;
		const blind = parseBlindDataset(JSON.stringify([singleQuestion("s1")]), { split: "dev" });
		const sanitizedLegalProps = sanitizeServerProps(legitServerProps);
		const protocol = buildProtocol({
			runId: "props-legal",
			split: "dev",
			modelId: "qwen3.5-2b",
			modelVersion: "Q4_K_M-fixture",
			datasetVersion: "dev-synthetic",
			datasetSha256: blind.sha256,
			datasetCount: 1,
			thinking: "off",
			decoding: {
				temperature: 0.2,
				top_p: 0.95,
				top_k: 40,
				min_p: 0.05,
				presence_penalty: 0,
				max_tokens: 512,
				seed_mode: "sha256-id-v1",
			},
			concurrency: 1,
			backendBuild: "b11669-fixture",
			baseUrl: server.baseUrl,
			retryBackoffMs: 0,
			timeoutMs: 5000,
			chatTemplateSha256: sanitizedLegalProps.chat_template_sha256 as string,
			serverPropsSha256: serverPropsIdentitySha256(sanitizedLegalProps),
		});
		for (const bad of invalidProps) {
			const before = await readdir(root);
			await expect(createTextRun({ outputRoot: root, protocol, blind, serverProps: bad })).rejects.toBeInstanceOf(
				ConfigError,
			);
			expect(await readdir(root)).toEqual(before);
		}
		expect(server.requests).toHaveLength(0);
		const legalDir = await createTextRun({
			outputRoot: root,
			protocol,
			blind,
			serverProps: legitServerProps,
		});
		const legalSnapshot = await readFile(join(legalDir, "snapshot.json"), "utf8");
		expect(legalSnapshot).toContain("chat_template_sha256");
		expect(legalSnapshot).not.toContain("CHAT_TEMPLATE_RAW_SENTINEL");
		expect(legalSnapshot).not.toContain("private-models");
		expect(legalSnapshot).not.toContain("PRIVATE_SENTINEL");
		const snapshotObject = JSON.parse(legalSnapshot) as { server_props: Record<string, unknown> };
		expect(snapshotObject.server_props).toHaveProperty("model_file", "Qwen3.5-2B-Q4_K_M.gguf");
		expect(snapshotObject.server_props).not.toHaveProperty("model_path");
		expect(snapshotObject.server_props).not.toHaveProperty("chat_template");
		const legalStore = await RunStore.open(legalDir, { repairTail: true });
		await runTextBatch(legalStore, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		expect(legalStore.terminals.get("s1")).toMatchObject({ outcome: "valid", prediction: ["C"] });

		// CLI path: fake or array props return nonzero before any request or run directory; legal props pass.
		const blindPath = join(cliRoot, "blind.json");
		await writeFile(blindPath, JSON.stringify([singleQuestion("s1")]), "utf8");
		const fakePropsPath = join(cliRoot, "fake-props.json");
		await writeFile(
			fakePropsPath,
			JSON.stringify({
				answers: ["PRIVATE_IN_PROPS"],
				answer_text: ["PRIVATE_SENTINEL"],
				credentials: "NOT_A_REAL_KEY",
			}),
			"utf8",
		);
		const arrayPropsPath = join(cliRoot, "array-props.json");
		await writeFile(arrayPropsPath, JSON.stringify([legitServerProps]), "utf8");
		const baseArgs = [
			"--split",
			"dev",
			"--blind",
			blindPath,
			"--no-shuffle",
			"--model",
			"qwen3.5-2b",
			"--model-version",
			"fixture",
			"--base-url",
			server.baseUrl,
			"--thinking",
			"off",
			"--max-tokens",
			"512",
			"--output-dir",
			cliRoot,
		];
		expect(
			await runTextCommand("text-run", [...baseArgs, "--server-props", fakePropsPath, "--run-id", "fakeprops"]),
		).toBe(1);
		expect(
			await runTextCommand("text-run", [...baseArgs, "--server-props", arrayPropsPath, "--run-id", "arrayprops"]),
		).toBe(1);
		expect(server.requests).toHaveLength(1);
		expect((await readdir(cliRoot)).filter((entry) => entry.startsWith("run-"))).toEqual([]);
		const legalPropsPath = join(cliRoot, "legal-props.json");
		await writeFile(legalPropsPath, JSON.stringify(legitServerProps), "utf8");
		expect(
			await runTextCommand("text-run", [...baseArgs, "--server-props", legalPropsPath, "--run-id", "legalprops"]),
		).toBe(0);
		expect(server.requests).toHaveLength(2);
		const cliSnapshot = await readFile(join(cliRoot, "run-legalprops", "snapshot.json"), "utf8");
		expect(cliSnapshot).toContain("chat_template_sha256");
		expect(cliSnapshot).not.toContain("private-models");
		expect(cliSnapshot).not.toContain("PRIVATE_SENTINEL");
	});

	test("fake gold sentinels swapped or removed across R0/T/R2/R3 and both modes leave requests/decisions/terminals identical", async () => {
		const questions = [
			singleQuestion("artificial-s", { question: "SENTINEL_SINGLE_Q" }),
			multipleQuestion("artificial-m", { question: "SENTINEL_MULTI_Q" }),
			fillQuestion("artificial-f", { question: "SENTINEL_FILL_Q ______" }),
		];
		const root = await mkdtemp(join(tmpdir(), "edubench-sentinel-phases-"));
		cleanup.push(() => rm(root, { recursive: true, force: true }));
		const goldPath = join(root, "fixture-gold.json");
		for (const mode of ["off", "high"] as const) {
			let reference: string | undefined;
			for (const markerId of ["ALPHA", "BETA", null] as const) {
				if (markerId) {
					await writeFile(
						goldPath,
						JSON.stringify([
							{
								id: "artificial-s",
								answers: [markerId === "ALPHA" ? "A" : "C"],
								answer_text: [`PRIVATE_${markerId}`],
							},
						]),
						"utf8",
					);
				} else {
					await rm(goldPath, { force: true });
				}
				const queue: MockReply[] = [
					{ status: 503, body: { error: { message: "busy" } } },
					reply({ content: 'FINAL_ANSWER: ["B"]' }),
					reply({ content: "推导略\nFINAL_ANSWER: [A, C]" }),
					reply({ content: 'FINAL_ANSWER: ["A", "C"]' }),
					reply({ content: "推导未完成", finish_reason: "length" }),
					reply({ content: 'FINAL_ANSWER: ["42"]' }),
				];
				const server = await startMockServer(() => {
					const next = queue.shift();
					if (!next) throw new Error("unexpected mock request");
					return next;
				});
				cleanup.push(server.close);
				const runId = `sentinel-${mode}-${markerId ?? "none"}`;
				const blindText = JSON.stringify(questions);
				const blind = parseBlindDataset(blindText, { split: "dev" });
				const protocol = buildProtocol({
					runId,
					split: "dev",
					modelId: "qwen3.5-2b",
					modelVersion: "fixture",
					datasetVersion: "fixture",
					datasetSha256: blind.sha256,
					datasetCount: questions.length,
					thinking: mode,
					decoding: {
						temperature: 0.2,
						top_p: 0.95,
						top_k: 40,
						min_p: 0.05,
						presence_penalty: 0,
						max_tokens: 512,
						seed_mode: "sha256-id-v1",
					},
					concurrency: 1,
					backendBuild: "b11669-fixture",
					baseUrl: server.baseUrl,
					retryBackoffMs: 0,
					timeoutMs: 10000,
				});
				const runDir = await createTextRun({ outputRoot: root, protocol, blind });
				const store = await RunStore.open(runDir, { repairTail: true });
				await runTextBatch(store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
				expect(server.requests).toHaveLength(6);
				expect(store.terminals.get("artificial-s")).toMatchObject({
					outcome: "valid",
					prediction: ["B"],
					stage: "R0",
					attempts_used: 2,
				});
				expect(store.terminals.get("artificial-m")).toMatchObject({
					outcome: "valid",
					prediction: ["A", "C"],
					stage: "R2",
					attempts_used: 2,
				});
				expect(store.terminals.get("artificial-f")).toMatchObject({
					outcome: "valid",
					prediction: ["42"],
					stage: "R3",
					attempts_used: 2,
				});
				const phases = intentEvents(store).map((intent) => intent.phase);
				expect(phases).toContain("t_retry");
				expect(phases).toContain("r2_repair");
				expect(phases).toContain("r3_reinference");
				const eventsPath = join(runDir, "events.jsonl");
				const eventText = await readFile(eventsPath, "utf8");
				const snapshotText = await readFile(join(runDir, "snapshot.json"), "utf8");
				const terminalText = await readFile(join(runDir, "terminals.json"), "utf8");
				for (const text of [eventText, snapshotText, terminalText, JSON.stringify(server.requests)]) {
					expect(text).not.toContain("PRIVATE_");
				}
				const events = eventText
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as Record<string, unknown>);
				const decisions = events
					.filter((event) => event.type === "recovery_decision")
					.map(({ run_id: _runId, seq: _seq, ts: _ts, ...rest }) => rest);
				const evidence = JSON.stringify({
					requests: server.requests.map((request) => request.body),
					decisions,
					terminals: Array.from(store.terminals.values()),
				});
				if (reference === undefined) reference = evidence;
				else expect(evidence).toBe(reference);
			}
		}
	});

	test("offline replay completes a third persisted response without new requests and can be reopened repeatedly", async () => {
		let calls = 0;
		const server = await startMockServer(() => {
			calls++;
			if (calls === 1) return { status: 503, body: { error: { message: "busy" } } };
			if (calls === 2) return { status: 429, body: { error: { message: "rate" } } };
			return reply({ content: 'FINAL_ANSWER: ["C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		const eventsPath = join(fixture.runDir, "events.jsonl");
		const lines = (await readFile(eventsPath, "utf8")).trim().split("\n");
		const lastResult = lines.findLastIndex((line) => JSON.parse(line).type === "request_result");
		await writeFile(eventsPath, `${lines.slice(0, lastResult + 1).join("\n")}\n`, "utf8");
		await writeFile(join(fixture.runDir, "terminals.json"), "{}\n", "utf8");
		const replay = await RunStore.open(fixture.runDir, { repairTail: true });
		await runTextBatch(replay, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(replay.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			attempts_used: 3,
		});
		const reopened = await RunStore.open(fixture.runDir, { repairTail: false });
		expect(reopened.terminals.get("s1")).toEqual(replay.terminals.get("s1"));
		await runTextBatch(reopened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(reopened.terminals.get("s1")).toEqual(replay.terminals.get("s1"));
	});

	test("offline replay of a third in-flight intent converges to request_failed without a fourth request", async () => {
		let calls = 0;
		const server = await startMockServer(() => {
			calls++;
			if (calls === 1) return { status: 503, body: { error: { message: "busy" } } };
			if (calls === 2) return { status: 429, body: { error: { message: "rate" } } };
			return reply({ content: 'FINAL_ANSWER: ["C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		const eventsPath = join(fixture.runDir, "events.jsonl");
		const lines = (await readFile(eventsPath, "utf8")).trim().split("\n");
		const lastIntent = lines.findLastIndex((line) => JSON.parse(line).type === "request_intent");
		await writeFile(eventsPath, `${lines.slice(0, lastIntent + 1).join("\n")}\n`, "utf8");
		await writeFile(join(fixture.runDir, "terminals.json"), "{}\n", "utf8");
		const replay = await RunStore.open(fixture.runDir, { repairTail: true });
		await runTextBatch(replay, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(replay.terminals.get("s1")).toMatchObject({
			outcome: "anomaly",
			anomaly_reason: "request_failed",
			attempted: true,
			attempts_used: 3,
		});
		const reopened = await RunStore.open(fixture.runDir, { repairTail: false });
		expect(reopened.terminals.get("s1")).toEqual(replay.terminals.get("s1"));
		await runTextBatch(reopened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
	});

	test("offline replay completes a third R2 repair response with zero new requests", async () => {
		let calls = 0;
		const server = await startMockServer((request) => {
			calls++;
			const text = JSON.stringify(request.body.messages);
			if (!text.includes("答案片段")) return reply({ content: "推导略\nFINAL_ANSWER: [A, C]" });
			if (calls === 2) return { status: 503, body: { error: { message: "busy" } } };
			return reply({ content: 'FINAL_ANSWER: ["A", "C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [multipleQuestion("m1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(fixture.store.terminals.get("m1")).toMatchObject({
			outcome: "valid",
			prediction: ["A", "C"],
			stage: "R2",
			attempts_used: 3,
		});
		const eventsPath = join(fixture.runDir, "events.jsonl");
		const lines = (await readFile(eventsPath, "utf8")).trim().split("\n");
		const lastResult = lines.findLastIndex((line) => JSON.parse(line).type === "request_result");
		await writeFile(eventsPath, `${lines.slice(0, lastResult + 1).join("\n")}\n`, "utf8");
		await writeFile(join(fixture.runDir, "terminals.json"), "{}\n", "utf8");
		const replay = await RunStore.open(fixture.runDir, { repairTail: true });
		await runTextBatch(replay, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(replay.terminals.get("m1")).toMatchObject({
			outcome: "valid",
			prediction: ["A", "C"],
			stage: "R2",
			attempts_used: 3,
		});
		const reopened = await RunStore.open(fixture.runDir, { repairTail: false });
		expect(reopened.terminals.get("m1")).toEqual(replay.terminals.get("m1"));
		await runTextBatch(reopened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
	});

	test("offline replay completes a third R3 response with zero new requests", async () => {
		let calls = 0;
		const server = await startMockServer((request) => {
			calls++;
			const text = JSON.stringify(request.body.messages);
			if (!text.includes("上一次作答没有产生完整可解析的最终答案")) {
				return reply({ content: "推导未完成", finish_reason: "length" });
			}
			if (calls === 2) return { status: 429, body: { error: { message: "rate" } } };
			return reply({ content: 'FINAL_ANSWER: ["C"]' });
		});
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(fixture.store.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			stage: "R3",
			attempts_used: 3,
		});
		const eventsPath = join(fixture.runDir, "events.jsonl");
		const lines = (await readFile(eventsPath, "utf8")).trim().split("\n");
		const lastResult = lines.findLastIndex((line) => JSON.parse(line).type === "request_result");
		await writeFile(eventsPath, `${lines.slice(0, lastResult + 1).join("\n")}\n`, "utf8");
		await writeFile(join(fixture.runDir, "terminals.json"), "{}\n", "utf8");
		const replay = await RunStore.open(fixture.runDir, { repairTail: true });
		await runTextBatch(replay, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
		expect(replay.terminals.get("s1")).toMatchObject({
			outcome: "valid",
			prediction: ["C"],
			stage: "R3",
			attempts_used: 3,
		});
		const reopened = await RunStore.open(fixture.runDir, { repairTail: false });
		expect(reopened.terminals.get("s1")).toEqual(replay.terminals.get("s1"));
		await runTextBatch(reopened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(3);
	});

	test("repairs a valid final record missing LF and rejects a newline-terminated incomplete record as corruption", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		const eventsPath = join(fixture.runDir, "events.jsonl");
		const lines = (await readFile(eventsPath, "utf8")).trim().split("\n");
		const prefix = lines.filter((line) => {
			const event = JSON.parse(line) as { type: string };
			return event.type === "request_intent" || event.type === "request_result";
		});
		await writeFile(eventsPath, prefix.join("\n"), "utf8");
		await writeFile(join(fixture.runDir, "terminals.json"), "{}\n", "utf8");
		const opened = await RunStore.open(fixture.runDir, { repairTail: true });
		expect((await readFile(eventsPath, "utf8")).endsWith("\n")).toBe(true);
		await runTextBatch(opened, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		expect(server.requests).toHaveLength(1);
		expect(opened.terminals.get("s1")).toMatchObject({ outcome: "valid", prediction: ["C"] });
		const reopened = await RunStore.open(fixture.runDir, { repairTail: true });
		expect(reopened.terminals.get("s1")).toEqual(opened.terminals.get("s1"));
		expect(reopened.events.every((event, index) => event.seq === index + 1)).toBe(true);
		const complete = await readFile(eventsPath, "utf8");
		await writeFile(eventsPath, `${complete}{broken\n`, "utf8");
		await expect(RunStore.open(fixture.runDir, { repairTail: true })).rejects.toThrow(/Corrupt events.jsonl/);
	});

	test("rejects tampered requests even with recomputed hashes, unknown events, post-terminal events and mismatched counts", async () => {
		const server = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(server.close);
		const fixture = await makeFixture({ questions: [singleQuestion("s1")], baseUrl: server.baseUrl });
		await runTextBatch(fixture.store, { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 });
		const eventsPath = join(fixture.runDir, "events.jsonl");
		const protocolPath = join(fixture.runDir, "protocol.json");
		const goodProtocol = await readFile(protocolPath, "utf8");
		const goodLines = (await readFile(eventsPath, "utf8")).trim().split("\n");
		const writeEvents = async (lines: readonly string[]) => {
			await writeFile(eventsPath, `${lines.join("\n")}\n`, "utf8");
		};
		const expectRejected = async (lines: readonly string[], pattern: RegExp) => {
			await writeEvents(lines);
			await expect(RunStore.open(fixture.runDir, { repairTail: true })).rejects.toThrow(pattern);
			await writeEvents(goodLines);
		};

		const unknownType = JSON.parse(goodLines[1]) as Record<string, unknown>;
		unknownType.type = "mystery_event";
		await expectRejected([goodLines[0], JSON.stringify(unknownType), ...goodLines.slice(2)], /unknown event type/);

		const hashTampered = JSON.parse(goodLines[0]) as {
			request: { chat_template_kwargs: { enable_thinking: boolean } };
		};
		hashTampered.request.chat_template_kwargs.enable_thinking = true;
		await expectRejected([JSON.stringify(hashTampered), ...goodLines.slice(1)], /hash does not match/);

		const protocolTampered = JSON.parse(goodLines[0]) as {
			request: { chat_template_kwargs: { enable_thinking: boolean } };
			request_sha256: string;
		};
		protocolTampered.request.chat_template_kwargs.enable_thinking = true;
		protocolTampered.request_sha256 = requestSha256(
			protocolTampered.request as unknown as Parameters<typeof requestSha256>[0],
		);
		await expectRejected(
			[JSON.stringify(protocolTampered), ...goodLines.slice(1)],
			/does not match the frozen protocol/,
		);

		const maxTokensTampered = JSON.parse(goodLines[0]) as {
			request: { max_tokens: number };
			request_sha256: string;
		};
		maxTokensTampered.request.max_tokens = 9999;
		maxTokensTampered.request_sha256 = requestSha256(
			maxTokensTampered.request as unknown as Parameters<typeof requestSha256>[0],
		);
		await expectRejected(
			[JSON.stringify(maxTokensTampered), ...goodLines.slice(1)],
			/does not match the frozen protocol/,
		);

		const attemptNoTampered = JSON.parse(goodLines[0]) as { attempt_no: number };
		attemptNoTampered.attempt_no = 2;
		await expectRejected([JSON.stringify(attemptNoTampered), ...goodLines.slice(1)], /attempt_no is not sequential/);

		const attemptsTampered = JSON.parse(goodLines.at(-1) as string) as {
			terminal: { attempts_used: number };
		};
		attemptsTampered.terminal.attempts_used = 2;
		await expectRejected([...goodLines.slice(0, -1), JSON.stringify(attemptsTampered)], /attempts_used/);

		const attemptedTampered = JSON.parse(goodLines.at(-1) as string) as {
			terminal: { attempted: boolean };
		};
		attemptedTampered.terminal.attempted = false;
		await expectRejected([...goodLines.slice(0, -1), JSON.stringify(attemptedTampered)], /attempted flag/);

		const firstIntent = JSON.parse(goodLines[0]) as Record<string, unknown>;
		const afterTerminal = {
			...firstIntent,
			seq: goodLines.length + 1,
			attempt_id: "after-terminal-a2",
			attempt_no: 2,
			phase: "t_retry",
			retry_of: firstIntent.attempt_id,
		};
		await expectRejected(
			[...goodLines, JSON.stringify(afterTerminal)],
			/after the question already reached a terminal state/,
		);

		const tamperedProtocol = JSON.parse(goodProtocol) as { recovery_version: string };
		tamperedProtocol.recovery_version = "text-recover-v1";
		await writeFile(protocolPath, `${JSON.stringify(tamperedProtocol, null, 2)}\n`, "utf8");
		await expect(RunStore.open(fixture.runDir, { repairTail: true })).rejects.toThrow(/Unsupported recovery_version/);
		await writeFile(protocolPath, goodProtocol, "utf8");

		const twoServer = await startMockServer(() => reply({ content: 'FINAL_ANSWER: ["C"]' }));
		cleanup.push(twoServer.close);
		const twoFixture = await makeFixture({
			questions: [singleQuestion("s1"), singleQuestion("s2")],
			baseUrl: twoServer.baseUrl,
		});
		await runTextBatch(twoFixture.store, { baseUrl: twoServer.baseUrl, apiKey: null, concurrency: 1 });
		const twoEventsPath = join(twoFixture.runDir, "events.jsonl");
		const twoLines = (await readFile(twoEventsPath, "utf8")).trim().split("\n");
		const terminalIndex = twoLines.findIndex((line) => {
			const event = JSON.parse(line) as { type: string; terminal?: { question_id: string } };
			return event.type === "terminal" && event.terminal?.question_id === "s1";
		});
		expect(terminalIndex).toBeGreaterThanOrEqual(0);
		const mismatchedTerminal = JSON.parse(twoLines[terminalIndex]) as { question_id: string };
		mismatchedTerminal.question_id = "s2";
		const alteredLines = [...twoLines];
		alteredLines[terminalIndex] = JSON.stringify(mismatchedTerminal);
		await writeFile(twoEventsPath, `${alteredLines.join("\n")}\n`, "utf8");
		await expect(RunStore.open(twoFixture.runDir, { repairTail: true })).rejects.toThrow(
			/does not match its payload/,
		);
	});

	test("does not follow redirects and keeps 4xx fatal even when the error body is unreadable", async () => {
		const server = await startMockServer(() => ({
			status: 307,
			headers: { location: "/v1/chat/completions" },
			body: {},
		}));
		cleanup.push(server.close);
		const question = singleQuestion("s1");
		const body = buildRequestBody({
			model_id: "qwen3.5-2b",
			thinking: "off",
			decoding: {
				temperature: 0.2,
				top_p: 0.95,
				top_k: 40,
				min_p: 0.05,
				presence_penalty: 0,
				max_tokens: 512,
				seed_mode: "sha256-id-v1",
			},
			messages: buildInitialMessages(question),
			seed: deriveSeed(question.id),
			includeTools: true,
		});
		const redirectResult = await callCompletion({
			baseUrl: server.baseUrl,
			apiKey: null,
			body,
			timeoutMs: 5000,
		});
		expect(redirectResult).toMatchObject({ status: "fatal_error", http_status: 307 });
		expect(server.requests).toHaveLength(1);

		const originalFetch = globalThis.fetch;
		try {
			globalThis.fetch = (async () =>
				({
					status: 400,
					text: async () => {
						throw new Error("body unreadable");
					},
				}) as unknown as Response) as unknown as typeof fetch;
			const fatalResult = await callCompletion({
				baseUrl: "http://127.0.0.1:1/v1",
				apiKey: null,
				body,
				timeoutMs: 5000,
			});
			expect(fatalResult).toMatchObject({ status: "fatal_error", http_status: 400 });
			expect(fatalResult.status === "fatal_error" && fatalResult.error).toMatch(/unreadable/);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
