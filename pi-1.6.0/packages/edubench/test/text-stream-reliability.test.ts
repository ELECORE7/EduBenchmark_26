import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { callCompletionStream } from "../src/text-eval/client.ts";
import { buildAPromptMessages, buildV2ARequestBody } from "../src/text-eval/prompts-v2.ts";
import { singleQuestion } from "./text-fixtures.ts";

const body = buildV2ARequestBody({
	model_id: "sse",
	thinking: "off",
	decoding: {
		temperature: 0,
		top_p: 1,
		top_k: 1,
		min_p: 0,
		presence_penalty: 0,
		max_tokens: 600,
		seed_mode: "sha256-id-v1",
	},
	messages: buildAPromptMessages(singleQuestion("s")),
	seed: 1,
});
const frame = (content: string, finish: string | null = null) =>
	`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;
const done = "data: [DONE]\n\n";

async function collect(
	chunks: string[],
	options: { queue?: number; first?: number; idle?: number; total?: number; wait?: number[]; headers?: number } = {},
) {
	const server = createServer(async (_req, res) => {
		if (options.headers) await delay(options.headers);
		if (res.destroyed) return;
		res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
		res.flushHeaders();
		for (const [i, chunk] of chunks.entries()) {
			if (options.wait?.[i]) await delay(options.wait[i]);
			if (res.destroyed) return;
			res.write(chunk);
		}
		res.end();
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("mock listen failed");
	try {
		return await callCompletionStream({
			apiKey: null,
			body,
			baseUrl: `http://127.0.0.1:${addr.port}/v1`,
			idleTimeoutMs: options.idle ?? 150,
			queueTimeoutMs: options.queue ?? 2000,
			firstTokenTimeoutMs: options.first ?? 1500,
			totalTimeoutMs: options.total ?? 3000,
		});
	} finally {
		server.closeAllConnections();
		server.close();
	}
}
describe("SSE integrity and deadlines", () => {
	test("accounting is optional; no tokens are invented", async () => {
		const result = await collect([frame("最终答案：B。", "stop"), done]);
		expect(result).toMatchObject({
			status: "response",
			partial: false,
			completion: { finishReason: "stop", usage: null },
			meta: { usage_present: false, timings_present: false, done_seen: true, protocol_errors: 0 },
		});
	});
	test("waiting for headers and the first delta does not use the inter-token deadline", async () => {
		const result = await collect([":ping\n\n", frame("D", "stop"), done], { headers: 220, wait: [0, 220], idle: 80 });
		expect(result).toMatchObject({ status: "response", partial: false, meta: { stop_reason: "done" } });
		expect(result.meta.response_headers_ms).toBeGreaterThan(100);
		expect(result.meta.ttft_ms).toBeGreaterThan(300);
	});
	test("header wait is bounded separately", async () => {
		expect(await collect([done], { headers: 400, queue: 100 })).toMatchObject({
			status: "transient_error",
			meta: { stop_reason: "queue_timeout", ttft_ms: null },
		});
	});
	test("comments and empty deltas do not count as a first token", async () => {
		expect(await collect([":ping\n\n", frame(""), done], { wait: [0, 40, 400], first: 120 })).toMatchObject({
			status: "transient_error",
			meta: { stop_reason: "first_token_timeout", ttft_ms: null },
		});
	});
	test("idle timeout after a real delta retains the prefix", async () => {
		expect(await collect([frame("最终答案：C。"), ": ping\n\n", done], { wait: [0, 50, 350] })).toMatchObject({
			status: "transient_error",
			partial: true,
			completion: { content: "最终答案：C。", finishReason: "unknown" },
			meta: { stop_reason: "idle_timeout" },
		});
	});
	test("total timeout includes queue and prefill", async () => {
		expect(await collect([frame("A", "stop"), done], { headers: 60, total: 150, wait: [300] })).toMatchObject({
			status: "transient_error",
			meta: { stop_reason: "total_timeout" },
		});
	});
	for (const [name, bad] of [
		["dropped frame", "data: broken JSON\n\n"],
		["error frame", 'data: {"error":{"message":"lost"}}\n\n'],
		["mixed choices", 'data: {"choices":[{"index":1,"delta":{"content":"B"}}]}\n\n'],
		["extra delta after finish", frame("追加内容")],
	]) {
		test(name, async () => {
			const result = await collect([frame("最终答案：B。", "stop"), bad, done]);
			expect(result.meta.protocol_errors).toBeGreaterThan(0);
			expect(result).toMatchObject({ partial: true });
		});
	}
});
