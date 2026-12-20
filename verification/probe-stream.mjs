// Run as a standalone Node process. Synthetic byte streams, no network or course files.
import { strict as assert } from "node:assert";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	unlinkSync,
	rmdirSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (process.argv.length !== 3)
	throw Error("Expected the path to the extracted kit");
const root = resolve(
	process.argv[2],
	"pi-1.6.0/packages/edubench/src/text-eval",
);
const { callCompletionStream, replayStream } = await import(
	pathToFileURL(join(root, "client.ts")).href
);
const { readStreamRecords } = await import(
	pathToFileURL(join(root, "storage.ts")).href
);
const frame = (delta, finish_reason = null) =>
	"data: " +
	JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) +
	"\n\n";
const done = "data: [DONE]\n\n";
const simple = frame({ content: "A" }, "stop"),
	fill = "最终答案：42";
const two =
	frame({ reasoning_content: "检查" }) +
	frame({ content: fill }) +
	frame({}, "stop");
const broken = Buffer.concat([
	Buffer.from('data: {"choices":[{"delta":{"content":"X'),
	Buffer.from([0x81]),
	Buffer.from('Y"},"finish_reason":"stop"}]}\n\n'),
]);
const cases = [
	["letter", simple, false, "stop", "A", "finish_eof"],
	[
		"number",
		frame({ content: "42" }, "stop").trimEnd(),
		false,
		"stop",
		"42",
		"finish_eof",
	],
	["multibyte", two, false, "stop", fill, "finish_eof"],
	[
		"crlf",
		(": heartbeat\n\nevent: message\n" + two).replaceAll("\n", "\r\n"),
		false,
		"stop",
		fill,
		"finish_eof",
	],
	[
		"usage",
		two +
			'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":5,"total_tokens":6}}\n\n',
		false,
		"stop",
		fill,
		"finish_eof",
	],
	["done", two + done, false, "stop", fill, "done"],
	[
		"length",
		frame({ content: "4" }, "length"),
		false,
		"length",
		"4",
		"finish_eof",
	],
	["no_terminal", frame({ content: "A" }), true, "unknown", "A", "eof_no_done"],
	["no_reason", frame({ content: "A" }) + done, true, "unknown", "A", "done"],
	[
		"bad_tail",
		simple + 'data: {"choices":[',
		true,
		"stop",
		"A",
		"finish_eof",
		true,
	],
	["bad_utf8", broken, true, "stop", "X\uFFFDY", "finish_eof", true],
	[
		"extra_choice",
		simple + frame({ content: "B" }),
		true,
		"stop",
		"A",
		"finish_eof",
		true,
	],
	[
		"invalid_first",
		'data: {"choices":[}\n\n',
		false,
		null,
		null,
		"protocol_error",
		true,
	],
	["interrupted_after_stop", simple, true, "stop", "A", "transport_error"],
	[
		"interrupted_inside_frame",
		'data: {"choices":[{"delta":{"content":"甲',
		false,
		null,
		null,
		"transport_error",
		true,
	],
];
const temp = mkdtempSync(join(tmpdir(), "edubench-sse-"));
const dir = join(temp, "streams"),
	id = "synthetic-wire",
	file = join(dir, id + ".jsonl");
mkdirSync(dir, { mode: 0o700 });
const config = {
	model: "synthetic",
	idleTimeoutMs: 2000,
	totalTimeoutMs: 5000,
};
const original = globalThis.fetch;
const counts = {};
try {
	for (const [
		name,
		text,
		partial,
		finish,
		content,
		reason,
		damaged = false,
	] of cases) {
		const bytes = Buffer.from(text),
			size = bytes.length;
		for (let cut = 0; cut <= size; cut++) {
			// Every two-way byte split, plus a byte-at-a-time stream and a single chunk.
			const parts =
				cut === 0
					? Array.from(bytes, (b) => Uint8Array.of(b))
					: cut === size
						? [bytes]
						: [bytes.subarray(0, cut), bytes.subarray(cut)];
			globalThis.fetch = async () =>
				new Response(
					new ReadableStream(
						{
							pull(controller) {
								if (parts.length > 0) {
									controller.enqueue(parts.shift());
									return;
								}
								if (reason === "transport_error")
									controller.error(new Error("fixture socket reset"));
								else controller.close();
							},
						},
						{ highWaterMark: 0 },
					),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			const log = [];
			const live = await callCompletionStream({
				...config,
				baseUrl: "http://127.0.0.1/v1",
				apiKey: null,
				body: { model: config.model, messages: [], stream: true },
				onChunk: (record) => log.push({ attempt_id: id, record }),
			});
			writeFileSync(file, log.map((x) => JSON.stringify(x) + "\n").join(""), {
				mode: 0o600,
			});
			const replay = replayStream(config, await readStreamRecords(temp, id));
			for (const result of [live, replay]) {
				const what = name + " @ " + cut;
				assert(result, what);
				assert.equal(result.partial, partial, what);
				assert.equal(result.completion?.finishReason ?? null, finish, what);
				assert.equal(result.completion?.content ?? null, content, what);
				assert.equal(result.meta.stop_reason, reason, what);
				assert.equal(result.meta.protocol_errors > 0, damaged, what);
			}
			for (const k of ["reasoningContent", "toolCalls", "usage"])
				assert.deepEqual(replay.completion?.[k], live.completion?.[k]);
			for (const k of [
				"token_events",
				"protocol_errors",
				"done_seen",
				"finish_reason",
			])
				assert.equal(replay.meta[k], live.meta[k]);
			counts[name] = (counts[name] ?? 0) + 1;
		}
	}
	console.log(
		JSON.stringify({
			streams: Object.values(counts).reduce((a, b) => a + b, 0),
			cases: counts,
			mismatches: 0,
		}),
	);
} finally {
	globalThis.fetch = original;
	if (existsSync(file)) unlinkSync(file);
	rmdirSync(dir);
	rmdirSync(temp);
}
