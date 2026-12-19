import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { parseBlindDataset } from "../src/text-eval/blind.ts";
import { sha256Hex } from "../src/text-eval/normalization.ts";
import { deriveSeed, requestSha256 } from "../src/text-eval/prompts.ts";
import { buildV2RequestForValidation } from "../src/text-eval/prompts-v2.ts";
import { runTextBatch } from "../src/text-eval/run.ts";
import { buildProtocol, createTextRun, RunStore, sealTextRun, verifyTextRunSeal } from "../src/text-eval/storage.ts";
import {
	fillQuestion,
	type MockHttpRequest,
	type MockReply,
	singleQuestion,
	startMockServer,
} from "./text-fixtures.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	while (cleanup.length) await cleanup.pop()?.();
});
const frame = (text: string, finish: string | null = null) =>
	`data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: finish, delta: { content: text } }] })}\n\n`;
const done = "data: [DONE]\n\n";
const reply = (text: string, finish = "stop"): MockReply => ({
	rawBody: frame(text, finish) + done,
	headers: { "content-type": "text/event-stream" },
});

async function fixture(handler: (request: MockHttpRequest) => MockReply, questions = [singleQuestion("q")]) {
	const server = await startMockServer(handler);
	cleanup.push(server.close);
	const root = await mkdtemp(join(tmpdir(), "edu-reliability-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const blind = parseBlindDataset(JSON.stringify(questions), { split: "dev" });
	const protocol = buildProtocol({
		runId: "reliability",
		split: "dev",
		modelId: "fixture",
		modelVersion: "2026",
		datasetVersion: "dev",
		datasetSha256: blind.sha256,
		datasetCount: questions.length,
		thinking: "off",
		decoding: {
			temperature: 0,
			top_p: 1,
			top_k: 1,
			min_p: 0,
			presence_penalty: 0,
			max_tokens: 512,
			seed_mode: "sha256-id-v1",
		},
		concurrency: 1,
		backendBuild: null,
		baseUrl: server.baseUrl,
		retryBackoffMs: 0,
		timeoutMs: 3000,
		idleTimeoutMs: 500,
		collectionProtocol: "text-collect-v2",
		phaseBMode: "active",
		codeCommit: null,
	});
	const runDir = await createTextRun({ outputRoot: root, protocol, blind });
	const store = await RunStore.open(runDir, { repairTail: true });
	const options = { baseUrl: server.baseUrl, apiKey: null, concurrency: 1 };
	const resume = async () => {
		const reopened = await RunStore.open(runDir, { repairTail: true });
		await runTextBatch(reopened, options);
		return reopened;
	};
	const start = () => {
		const question = questions[0];
		const seed = deriveSeed(question.id);
		const request = buildV2RequestForValidation({ protocol, question, seed });
		return store.appendIntent({
			question_id: question.id,
			attempt_id: `${sha256Hex(question.id).slice(0, 12)}-a1`,
			attempt_no: 1,
			phase: "a_solve",
			base_phase: "a_solve",
			retry_of: null,
			seed,
			enable_thinking: false,
			request_sha256: requestSha256(request),
			request,
			collection_stage: "A",
			recovery_kind: "none",
		});
	};
	const seal = async () => {
		await sealTextRun(runDir);
		expect((await verifyTextRunSeal(runDir)).seal.terminal_count).toBe(questions.length);
	};
	return { server, store, runDir, resume, start, seal, options };
}

describe("single-question failures, retry and crash recovery", () => {
	test("context overflow does not terminate the batch or poison resume", async () => {
		const f = await fixture(
			({ index }) =>
				index === 0
					? { status: 400, body: { error: { code: "context_length_exceeded", message: "prompt too long" } } }
					: reply("答案：B。"),
			[singleQuestion("x"), singleQuestion("y")],
		);
		const result = await runTextBatch(f.store, f.options);
		expect(result).toMatchObject({ completed: 2, valid: 1, anomalies: 1 });
		expect(f.store.terminals.get("x")).toMatchObject({
			source: "v2_context_limit",
			anomaly_reason: "request_failed",
			attempts_used: 1,
		});
		await f.resume();
		expect(f.server.requests).toHaveLength(2);
		await f.seal();
	});
	test("a server-reported context budget may shrink only the refused request, never the prompt", async () => {
		const f = await fixture(({ index }) =>
			index === 0
				? { status: 400, body: { error: { code: "context_length_exceeded", n_ctx: 1024, n_prompt_tokens: 633 } } }
				: reply("答案：C。"),
		);
		await runTextBatch(f.store, f.options);
		const bodies = f.server.requests.map((r) => r.body);
		expect(bodies).toHaveLength(2);
		expect(bodies[1]).toEqual({ ...bodies[0], max_tokens: 391 });
		expect(f.store.terminals.get("q")?.prediction).toEqual(["C"]);
		await f.resume();
		await f.seal();
	});
	for (const status of [408, 429, 500, 502, 503]) {
		test(`retries HTTP ${status} preserving request and accepts a wrong answer as submitted`, async () => {
			const f = await fixture(({ index }) =>
				index === 0 ? { status, body: { error: "busy" } } : reply("答案：D。"),
			);
			await runTextBatch(f.store, f.options);
			expect(f.server.requests).toHaveLength(2);
			expect(f.server.requests[0].body).toEqual(f.server.requests[1].body);
			expect(f.store.terminals.get("q")).toMatchObject({ prediction: ["D"], attempts_used: 2 });
			await f.resume();
			expect(f.server.requests).toHaveLength(2);
			await f.seal();
		});
	}
	test("resume consumes saved transient failures exactly once and keeps the three-request cap", async () => {
		const f = await fixture(() => ({ status: 503, body: "unavailable" }));
		const intent = f.start();
		f.store.appendResult({
			question_id: "q",
			attempt_id: intent.attempt_id,
			phase: intent.phase,
			base_phase: intent.base_phase,
			status: "http_error",
			http_status: 503,
			duration_ms: 4,
			collection_stage: "A",
			recovery_kind: "none",
		});
		const resumed = await f.resume();
		expect(resumed.terminals.get("q")).toMatchObject({ anomaly_reason: "request_failed", attempts_used: 3 });
		await f.resume();
		expect(f.server.requests).toHaveLength(2);
		await f.seal();
	});
	test("auth and incompatible request shape still fail fast", async () => {
		for (const status of [401, 403, 400]) {
			const f = await fixture(() => ({ status, body: { error: "unsupported API parameter" } }));
			await expect(runTextBatch(f.store, f.options)).rejects.toThrow(/fatal/i);
			expect(f.server.requests).toHaveLength(1);
			expect(f.store.terminals.size).toBe(0);
		}
	});
	test("recover a whole SSE response saved before derived tokens or result, with no usage", async () => {
		const f = await fixture(() => reply("答案：A。"));
		const id = f.start().attempt_id;
		const wire = frame("最终答案：B。", "stop") + done;
		for (const text of [wire.slice(0, 20), wire.slice(20)])
			f.store.appendStreamRecord(id, { kind: "sse_chunk", text, at_ms: 25 });
		await f.store.flush();
		const resumed = await f.resume();
		expect(resumed.terminals.get("q")).toMatchObject({ prediction: ["B"], attempts_used: 1 });
		expect(resumed.events.find((e) => e.type === "request_result")).toMatchObject({
			partial: false,
			stream_meta: { done_seen: true, usage_present: false, recovered_from_stream: true },
		});
		await f.resume();
		expect(f.server.requests).toHaveLength(0);
		await f.seal();
	});
	test("an unfinished reasoning prefix or corrupted data cannot be promoted or rerolled", async () => {
		for (const wire of [
			frame("推导中，还要考虑 A"),
			`${frame("最终答案：B。")}data: invalid\n\n${done}`,
			frame("答案：A。更正："),
			`${frame("最终答案：B。")}data: {"choices":[{"delta":`,
		]) {
			const f = await fixture(() => reply("答案：D。"));
			const id = f.start().attempt_id;
			f.store.appendStreamRecord(id, { kind: "sse_chunk", text: wire, at_ms: 11 });
			await f.store.flush();
			const resumed = await f.resume();
			expect(resumed.terminals.get("q")?.prediction).toBeNull();
			expect(f.server.requests).toHaveLength(0);
			await f.seal();
		}
	});
	test("only a torn final sidecar record can be ignored", async () => {
		const f = await fixture(() => reply("B"));
		const id = f.start().attempt_id;
		f.store.appendStreamRecord(id, { kind: "sse_chunk", text: frame("最终答案：C。", "stop") + done, at_ms: 7 });
		await f.store.flush();
		const path = join(f.runDir, "streams", `${id}.jsonl`);
		await appendFile(path, '{"torn":');
		const resumed = await f.resume();
		expect(resumed.terminals.get("q")?.prediction).toEqual(["C"]);
		const bad = await fixture(() => reply("C"));
		const badId = bad.start().attempt_id;
		bad.store.appendStreamRecord(badId, { kind: "token", channel: "content", delta: "A", at_ms: 0 });
		await bad.store.flush();
		await appendFile(join(bad.runDir, "streams", `${badId}.jsonl`), "broken\n");
		await expect(bad.resume()).rejects.toThrow(/stream/i);
	});
	test("simultaneous event and index edits cannot promote a different answer at seal time", async () => {
		const f = await fixture(() => reply("最终答案：D。"));
		await runTextBatch(f.store, f.options);
		for (const filename of ["events.jsonl", "terminals.json"]) {
			const path = join(f.runDir, filename);
			const text = await readFile(path, "utf8");
			await writeFile(path, text.replace(/"prediction":\s*\[\s*"D"\s*\]/gu, '"prediction":["C"]'));
		}
		await expect(sealTextRun(f.runDir)).rejects.toThrow(/valid terminal/i);
	});
	test("a length-limited wrong answer remains wrong and a malformed stream never locks", async () => {
		const f = await fixture(
			({ index }) =>
				index === 0
					? reply("最终答案：D。", "length")
					: { rawBody: `${frame("最终答案：B。")}data: broken\n\n${done}` },
			[singleQuestion("x"), singleQuestion("y")],
		);
		await runTextBatch(f.store, f.options);
		expect(f.store.terminals.get("x")).toMatchObject({ prediction: ["D"], source: "v12_closed_interrupted" });
		expect(f.store.terminals.get("y")?.outcome).toBe("anomaly");
		expect(f.server.requests).toHaveLength(2);
		await f.seal();
	});
	test("valid JSON and stop in the sidecar complete a live B after a crash", async () => {
		const q = fillQuestion("q", { question: "填 ____，再填 ____。" });
		const f = await fixture(
			({ index }) =>
				index === 0 ? reply("最终两个空分别是 30 和 42。") : reply('{"status":"answered","answers":["30","42"]}'),
			[q],
		);
		await runTextBatch(f.store, f.options);
		const path = join(f.runDir, "events.jsonl");
		const lines = (await readFile(path, "utf8")).trim().split("\n");
		const last = lines.findIndex(
			(line) => JSON.parse(line).type === "request_intent" && JSON.parse(line).phase === "b_submit",
		);
		expect(last).toBeGreaterThan(0);
		await writeFile(path, `${lines.slice(0, last + 1).join("\n")}\n`);
		await writeFile(join(f.runDir, "terminals.json"), "{}\n");
		const reopened = await f.resume();
		expect(reopened.terminals.get("q")).toMatchObject({ prediction: ["30", "42"], stage: "V" });
		expect(f.server.requests).toHaveLength(2);
		await f.seal();
	});
	test("active B changes the terminal only after independent whole-value verification", async () => {
		const q = fillQuestion("q", { question: "保密题干 ____ 和 ____" });
		for (const values of [
			["30", "42"],
			["30", "4"],
			["42", "30"],
		]) {
			const f = await fixture(
				({ index }) =>
					index === 0
						? reply("先推理。\n最终两个空分别是 30 和 42。")
						: reply(JSON.stringify({ status: "answered", answers: values })),
				[q],
			);
			await runTextBatch(f.store, f.options);
			expect(f.server.requests).toHaveLength(2);
			expect(f.server.requests[1].rawBody).not.toContain("保密题干");
			expect(f.store.terminals.get("q")?.prediction).toEqual(values[1] === "42" ? values : null);
			await f.seal();
			expect(await readFile(join(f.runDir, "events.jsonl"), "utf8")).toContain("verify_phase_b");
		}
	});
});
