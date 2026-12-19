import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runTextCommand } from "../src/text-eval/cli.ts";
import {
	inferenceRuntime,
	thinkingFields,
	thinkingObservation,
	validateInference,
} from "../src/text-eval/inference.ts";
import { modelIdentity } from "../src/text-eval/model-identity.ts";
import { preflight } from "../src/text-eval/preflight.ts";
import { buildAPromptMessages, buildV2ARequestBody, buildV2BRequestBody } from "../src/text-eval/prompts-v2.ts";
import { verifyTextRunSeal } from "../src/text-eval/storage.ts";
import type { DecodingConfig, ThinkingControl } from "../src/text-eval/types.ts";
import { parsedCompletion, singleQuestion, startMockServer } from "./text-fixtures.ts";

const decoding: DecodingConfig = {
	temperature: 1,
	top_p: 0.95,
	top_k: 20,
	min_p: 0,
	presence_penalty: 1.5,
	max_tokens: 512,
	seed_mode: "sha256-id-v1",
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	while (cleanup.length) await cleanup.pop()?.();
});
const synthetic = singleQuestion("q");
const sse = (content: string, reasoning = "") =>
	`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content, reasoning }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

describe("deployment-specific wire format", () => {
	test("a model directory fingerprints each weight and config but excludes logs", async () => {
		const dir = await mkdtemp(join(tmpdir(), "edu-shards-"));
		cleanup.push(() => rm(dir, { recursive: true, force: true }));
		await expect(modelIdentity(dir)).rejects.toThrow(/weight shards/);
		await writeFile(join(dir, "model-00002-of-00002.safetensors"), "second");
		await writeFile(join(dir, "model-00001-of-00002.safetensors"), "first");
		await writeFile(join(dir, "config.json"), "one");
		const original = await modelIdentity(dir);
		expect(original.files).toBe(3);
		await writeFile(join(dir, "out.log"), "ignored");
		expect(await modelIdentity(dir)).toEqual(original);
		await writeFile(join(dir, "model-00002-of-00002.safetensors"), "SECOND");
		const modified = await modelIdentity(dir);
		expect(modified.sha256).not.toBe(original.sha256);
		await writeFile(join(dir, "config.json"), "two");
		expect((await modelIdentity(dir)).sha256).not.toBe(modified.sha256);
	});
	test("portable API omits backend extensions from both A and B", async () => {
		const server = await startMockServer(({ body }) => ({
			rawBody: sse(body.response_format ? '{"status":"answered","answers":["30","42"]}' : "D"),
		}));
		cleanup.push(server.close);
		await preflight({
			model_id: "m",
			baseUrl: server.baseUrl,
			apiKey: null,
			decoding: { ...decoding, top_k: 0, min_p: 0 },
			inference: inferenceRuntime(4000, { backend: "openai-compatible", thinking_control: "none" }),
			timeoutMs: 4000,
			idleTimeoutMs: 1200,
			phaseBMode: "active",
			thinking: "off",
			count: 1,
		});
		expect(server.requests).toHaveLength(2);
		for (const { body } of server.requests) {
			expect(body.stream).toBe(true);
			for (const key of ["min_p", "top_k", "tools", "chat_template_kwargs", "reasoning_effort"])
				expect(body).not.toHaveProperty(key);
		}
	});
	test("a silent model substitution fails preflight", async () => {
		const server = await startMockServer(() => ({
			rawBody: sse("C").replace('{"choices"', '{"model":"other","choices"'),
		}));
		cleanup.push(server.close);
		await expect(
			preflight({
				model_id: "m",
				baseUrl: server.baseUrl,
				apiKey: null,
				decoding,
				inference: inferenceRuntime(4000),
				timeoutMs: 4000,
				idleTimeoutMs: 1200,
				phaseBMode: "off",
				thinking: "off",
				count: 1,
			}),
		).rejects.toThrow(/model ID/);
	});
	for (const control of ["enable_thinking", "thinking", "reasoning_effort", "none"] as ThinkingControl[]) {
		test(`${control} maps the requested mode, and every B request remains off`, () => {
			const shared = { model_id: "model", control, seed: 1, messages: buildAPromptMessages(synthetic) };
			const b = buildV2BRequestBody({ ...shared, question: synthetic });
			expect(b).toMatchObject(thinkingFields("off", control));
			const a = buildV2ARequestBody({ ...shared, thinking: control === "none" ? "off" : "high", decoding });
			if (control === "none") {
				expect(a).not.toHaveProperty("chat_template_kwargs");
				expect(a).not.toHaveProperty("reasoning_effort");
				expect(b).not.toHaveProperty("chat_template_kwargs");
				expect(() => thinkingFields("high", control)).toThrow(/requires/);
			} else if (control === "reasoning_effort") {
				expect(a.reasoning_effort).toBe("high");
				expect(b.reasoning_effort).toBe("none");
				expect(a).not.toHaveProperty("chat_template_kwargs");
			} else {
				expect(a.chat_template_kwargs).toEqual({ [control]: true });
				expect(b.chat_template_kwargs).toEqual({ [control]: false });
			}
		});
	}
	test("observations are evidence, distinct from the requested mode", () => {
		expect(thinkingObservation(parsedCompletion({ content: "<think>\n</think>\nA" }))).toBe("no_visible_reasoning");
		expect(thinkingObservation(parsedCompletion({ content: "<think>思考</think>\nA" }))).toBe("reasoning");
		expect(
			thinkingObservation(
				parsedCompletion({ content: "B", usage: { completion_tokens_details: { reasoning_tokens: 3 } } }),
			),
		).toBe("reasoning");
		expect(() =>
			validateInference(inferenceRuntime(1000, { first_token_timeout_ms: 1200 }), "off", 1000, 1),
		).toThrow();
	});
	for (const observed of ["off", "high"] as const)
		test(`probes real streaming A and B and rejects ignored ${observed} toggle`, async () => {
			const server = await startMockServer(({ body }) => {
				const b = !!body.response_format;
				return {
					rawBody: sse(
						b ? '{"status":"answered","answers":["30","42"]}' : "最终答案：B。",
						b || observed === "off" ? "" : "推理",
					),
					headers: { "content-type": "text/event-stream" },
				};
			});
			cleanup.push(server.close);
			const input = {
				model_id: "mock",
				baseUrl: server.baseUrl,
				apiKey: null,
				decoding,
				inference: inferenceRuntime(4000, { backend: "vllm", thinking_control: "thinking" }),
				timeoutMs: 4000,
				idleTimeoutMs: 1200,
				phaseBMode: "active" as const,
				thinking: observed,
			};
			const report = await preflight(input);
			expect(report.attempts.map((x) => x.question_type)).toEqual([
				"single_choice",
				"multiple_choice",
				"fill_blank",
			]);
			expect(report.phase_b?.transcription).toBe("accepted");
			expect(server.requests).toHaveLength(4);
			for (const request of server.requests) {
				expect(request.body.stream).toBe(true);
				expect(request.body.tools).toBeUndefined();
				expect(request.rawBody).not.toContain("answer_text");
				expect(request.body.chat_template_kwargs).toEqual({
					thinking: observed === "high" && !request.body.response_format,
				});
			}
			await expect(preflight({ ...input, thinking: observed === "off" ? "high" : "off" })).rejects.toThrow(
				/mismatch/,
			);
		});
	test("preflight rejects a non-streaming server and unsupported B schema", async () => {
		for (const rawBody of [JSON.stringify({ choices: [{ message: { content: "A" } }] }), sse("invalid schema")]) {
			const server = await startMockServer(() => ({ rawBody }));
			cleanup.push(server.close);
			await expect(
				preflight({
					model_id: "m",
					baseUrl: server.baseUrl,
					apiKey: null,
					decoding,
					inference: inferenceRuntime(4000),
					timeoutMs: 4000,
					idleTimeoutMs: 1200,
					phaseBMode: "active",
					thinking: "off",
					count: 1,
				}),
			).rejects.toThrow(/preflight/i);
		}
	});
});

describe("real protocol CLI and context accounting", () => {
	for (const tokens of [400, null, 1200]) {
		test(`tokenizer result ${tokens} constrains output only when measured, binds resume and seal`, async () => {
			const calls: { url: string; body: Record<string, unknown> }[] = [];
			const server = createServer(async (req, res) => {
				let raw = "";
				req.setEncoding("utf8");
				for await (const chunk of req) raw += chunk;
				calls.push({ url: req.url ?? "", body: JSON.parse(raw) });
				if (req.url === "/apply-template")
					return res.end(JSON.stringify({ prompt: "TEMPLATE_WITH_RENDERED_MESSAGES" }));
				if (req.url === "/tokenize") {
					if (tokens === null) {
						res.writeHead(404);
						return res.end();
					}
					return res.end(JSON.stringify({ tokens: Array(tokens).fill(1) }));
				}
				res.end(sse("答案：B。", "reasoning"));
			});
			await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
			cleanup.push(async () => {
				server.closeAllConnections();
				await new Promise<void>((ok) => server.close(() => ok()));
			});
			const a = server.address();
			if (!a || typeof a === "string") throw new Error("listen");
			const out = await mkdtemp(join(tmpdir(), "edu-deployment-"));
			cleanup.push(() => rm(out, { recursive: true, force: true }));
			const blind = join(out, "blind.json");
			await writeFile(blind, JSON.stringify([synthetic]));
			const args = [
				"--no-shuffle",
				"--split",
				"dev",
				"--blind",
				blind,
				"--base-url",
				`http://127.0.0.1:${a.port}/v1`,
				"--output-dir",
				out,
				"--run-id",
				"measure",
				"--model",
				"m",
				"--model-version",
				"f16-1",
				"--thinking",
				"high",
				"--thinking-control",
				"reasoning_effort",
				"--quantization",
				"F16",
				"--queue-timeout-ms",
				"4000",
				"--first-token-timeout-ms",
				"7000",
				"--context-window",
				"800",
				"--max-tokens",
				"512",
			];
			expect(await runTextCommand("text-run", args)).toBe(0);
			expect(calls.map((c) => c.url)).toEqual(["/apply-template", "/tokenize", "/v1/chat/completions"]);
			const body = calls[2].body;
			expect(body).toMatchObject({ max_tokens: tokens === 400 ? 400 : 512, reasoning_effort: "high", stream: true });
			expect(body.messages).toEqual(buildAPromptMessages(synthetic));
			const run = join(out, "run-measure");
			const saved = JSON.parse(await readFile(join(run, "protocol.json"), "utf8"));
			expect(saved).toMatchObject({
				collection_protocol: "text-collect-v2",
				phase_b_mode: "active",
				inference: {
					thinking_control: "reasoning_effort",
					quantization: "F16",
					context_window: 800,
					first_token_timeout_ms: 7000,
					queue_timeout_ms: 4000,
				},
			});
			for (const flag of [
				"--thinking-control",
				"--context-window",
				"--backend",
				"--quantization",
				"--queue-timeout-ms",
				"--first-token-timeout-ms",
			]) {
				expect(await runTextCommand("text-run", ["--no-shuffle", "--resume", run, flag, "changed"])).toBe(1);
			}
			expect(await runTextCommand("text-run", ["--no-shuffle", "--resume", run])).toBe(0);
			expect(calls.length).toBe(3);
			expect(await runTextCommand("seal-run", ["--run-dir", run])).toBe(0);
			expect((await verifyTextRunSeal(run)).seal.valid_count).toBe(1);
		});
	}
});
