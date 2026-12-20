// Run the official launcher against deterministic synthetic data emitted by verify-pipeline.mjs.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import {
	readFileSync,
	writeFileSync,
	mkdirSync,
	existsSync,
	appendFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
const [kit, fixture, out] = process.argv.slice(2).map((x) => resolve(x)),
	scripts = join(kit, "qwen35-eval-kit/scripts");
const load = (f) => JSON.parse(readFileSync(f, "utf8"));
const save = (p, x) =>
	writeFileSync(join(out, p), JSON.stringify(x, null, 2) + "\n", {
		flag: "wx",
		mode: 0o600,
	});
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const blind = join(fixture, "synthetic-blind.json"),
	model = join(fixture, "fixture.gguf");
const rows = load(blind),
	ids = rows.map((q) => q.id);
assert.equal(rows.length, 10000);
assert(
	rows.every(
		(q) => q.question.startsWith("SYN_CLASS_" + q.id) && !("answers" in q),
	),
);
assert.equal(readFileSync(model, "utf8"), "synthetic weight");
const manifest = load(join(kit, "MANIFEST.json"));
const props = {
	...load(join(fixture, "props.json")),
	model_path: model,
	default_generation_settings: { n_ctx: 16384 },
};
mkdirSync(out, { mode: 0o700 });
let mode = "off",
	failure = null,
	count = 0,
	preflight = 0,
	outage = null,
	rejected = 0,
	after = 0,
	transcriptions = 0;
let submitted, started;
const server = createServer(async (req, res) => {
	try {
		if (req.url === "/props") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(props));
			return;
		}
		assert.equal(req.url, "/v1/chat/completions");
		let raw = "";
		req.setEncoding("utf8");
		for await (const chunk of req) raw += chunk;
		assert(!raw.includes("NEVER_TRANSMIT_THIS_KEY"));
		const body = JSON.parse(raw);
		assert.equal(body.stream, true);
		assert.equal(body.tools, undefined);
		const id = /SYN_CLASS_(\w+-\d+)/u.exec(body.messages[1].content)?.[1];
		const b = !!body.response_format;
		assert.equal(
			body.chat_template_kwargs.enable_thinking,
			!b && mode === "high",
		);
		assert.equal(body.model, "fixture");
		assert.equal(body.max_tokens, b ? 64 : 12288);
		if (!b)
			assert.deepEqual(
				[
					body.temperature,
					body.top_p,
					body.top_k,
					body.min_p,
					body.presence_penalty,
				],
				[1, 0.95, 20, 0, 1.5],
			);
		if (id) {
			assert(!submitted.has(id), "resent successfully served item " + id);
			count++;
			started.add(id);
			if (outage && started.size >= after) {
				rejected++;
				res.writeHead(outage);
				res.end('{"error":"simulated outage"}');
				return;
			}
			submitted.add(id);
		} else if (b) {
			assert(!raw.includes("SYN_CLASS_"));
			if (body.messages[1].content.includes("30和42")) transcriptions++;
			else preflight++;
		} else preflight++;
		res.writeHead(200, { "content-type": "text/event-stream" });
		const frame = (delta, finish_reason = null) =>
			"data: " +
			JSON.stringify({
				model: "fixture",
				choices: [{ index: 0, delta, finish_reason }],
			}) +
			"\n\n";
		const think =
			!b && mode === "high"
				? frame({
						reasoning_content:
							"Synthetic reasoning with an irrelevant guess A.",
					})
				: "";
		const content = b
			? '{"status":"answered","answers":["30","42"]}'
			: id === "single_choice-16"
				? "答案：A。更正：B。最终我选 D。"
				: id === "single_choice-17"
					? "答案：B。不，应该选 D。"
					: id === "single_choice-18"
						? "最终答案：B。"
						: id === "fill_blank-0"
							? "最终填写30和42。"
							: id?.startsWith("fill_blank-")
								? "答案：1/2、42。"
								: id?.startsWith("multiple_choice-")
									? "最终答案：C、A 都正确。"
									: id === "single_choice-19"
										? "B"
										: id === "single_choice-20"
											? "The correct answer is B."
											: "我认为是 B。";
		res.end(
			think +
				frame({ content }, id === "single_choice-18" ? "length" : "stop") +
				(id === "single_choice-19" || b ? "" : "data: [DONE]\n\n"),
		);
	} catch (err) {
		failure = err;
		res.writeHead(500);
		res.end();
	}
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const launcher = "run-qwen35-eval.mjs";
async function invoke(file, args, allowed = 0) {
	const proc = spawn(process.execPath, [join(scripts, file), ...args], {
		cwd: kit,
		env: { ...process.env, LLAMA_API_KEY: "" },
	});
	let log = "";
	for (const stream of [proc.stdout, proc.stderr])
		stream.on("data", (chunk) => (log += chunk));
	const code = await new Promise((ok, reject) => {
		proc.once("close", ok);
		proc.once("error", reject);
	});
	appendFileSync(
		join(out, mode + ".log"),
		JSON.stringify({ file, args, code }) + "\n" + log + "\n",
		{ mode: 0o600 },
	);
	if (failure) throw failure;
	assert.equal(code, allowed, log.slice(-1800));
	return log;
}
const report = {
	source: "paired-synthetic-formal-launcher",
	source_commit: manifest.source.commit,
	kit_snapshot: manifest.git_snapshot.commit,
	blind_sha256: sha(readFileSync(blind)),
	modes: [],
};
const bothSeeds = [];
try {
	for (mode of ["off", "high"]) {
		const runId = "paired-" + mode,
			run = join(out, runId),
			client = join(run, "client", "run-" + runId),
			ev = join(client, "events.jsonl");
		const args = [
			"--model-file",
			model,
			"--model-id",
			"fixture",
			"--model-version-prefix",
			"synthetic",
			"--base-url",
			"http://127.0.0.1:" + server.address().port + "/v1",
			"--preset",
			"qwen3.5-2b",
			"--gpu",
			"24",
			"--sampling",
			"frozen-b",
			"--ctx-per-slot",
			"16384",
			"--max-tokens",
			"12288",
			"--retry-backoff-ms",
			"20",
			"--thinking",
			mode,
			"--split",
			"test",
			"--phase-b-mode",
			"active",
			"--parallel",
			"8",
			"--concurrency",
			"8",
			"--runs-dir",
			out,
			"--run-id",
			runId,
			"--blind",
			blind,
		];
		started = new Set();
		submitted = new Set();
		count = 0;
		transcriptions = 0;
		preflight = 0;
		const pauses = [];
		let prefix = "",
			next = "run";
		for (const http of [401, 503]) {
			outage = http;
			after = started.size + 600;
			rejected = 0;
			const msg = await invoke(launcher, [next, ...args], 1);
			assert.match(msg, /Evaluation paused/);
			const history = readFileSync(ev, "utf8");
			assert(history.startsWith(prefix));
			prefix = history;
			assert(rejected > 0 && rejected <= 9);
			assert(!existsSync(join(client, "seal.json")));
			const t = load(join(client, "terminals.json"));
			assert.equal(Object.keys(t).length, submitted.size);
			const pause = {
				http,
				rejected,
				completed: submitted.size,
				prefix: sha(history),
			};
			pauses.push(pause);
			console.log(mode, pause);
			next = "resume";
			outage = null;
		}
		await invoke(launcher, ["resume", ...args]);
		const history = readFileSync(ev, "utf8");
		assert(history.startsWith(prefix));
		const totalBefore = count + transcriptions + preflight;
		assert.equal(submitted.size, 10000);
		assert.equal(transcriptions, 1);
		const repeat = JSON.parse(await invoke(launcher, ["run", ...args]));
		assert.equal(repeat.already_sealed, true);
		assert.equal(count + transcriptions + preflight, totalBefore);
		assert.equal(sha(history), sha(readFileSync(ev)));
		const protocol = load(join(client, "protocol.json"));
		assert.equal(protocol.code_commit, manifest.git_snapshot.commit);
		assert.equal(protocol.recovery_version, "text-recover-v21");
		const seal = load(join(client, "seal.json"));
		assert.equal(seal.terminal_count, 10000);
		assert.equal(seal.intent_count, seal.result_count);
		const requests = history
			.trim()
			.split("\n")
			.filter((l) => l.includes('"type":"request_intent"'))
			.map((l) => JSON.parse(l));
		const seeds = new Map();
		for (const r of requests) {
			assert(r.attempt_no <= 3);
			assert.equal(r.seed, seeds.get(r.question_id) ?? r.seed);
			seeds.set(r.question_id, r.seed);
		}
		assert.equal(seeds.size, 10000);
		bothSeeds.push(ids.map((id) => seeds.get(id)));
		const receipt = join(run, "receipt/seal-receipt.json");
		const verify = JSON.parse(
			await invoke("verify-seal-receipt.mjs", [
				"--run-dir",
				client,
				"--receipt",
				receipt,
			]),
		);
		assert(verify.ok);
		assert.equal(
			verify.seal_sha256,
			sha(readFileSync(join(client, "seal.json"))),
		);
		await invoke("text-cli-entry.mjs", [
			"score",
			"--run-dir",
			client,
			"--gold",
			join(fixture, "synthetic-key.json"),
			"--out-dir",
			join(out, "scores"),
		]);
		const scored = load(
			join(out, "scores", "Predictions_fixture_" + runId + ".json"),
		);
		assert.deepEqual(
			scored.predictions.map((p) => p.id),
			ids,
		);
		assert.equal(scored.summary.correct, 9997);
		assert.equal(scored.summary.valid, 9999);
		assert.deepEqual(scored.predictions[17].prediction, ["D"]);
		assert.equal(scored.predictions[17].score, 0);
		assert.equal(scored.predictions[16].prediction, null);
		report.modes.push({
			mode,
			pauses,
			questions: submitted.size,
			attempts: requests.length,
			max_attempts: Math.max(...requests.map((r) => r.attempt_no)),
			verified_b_calls: transcriptions,
			preflight,
			repeated_after_completion: 0,
			events_sha256: sha(history),
			seal_sha256: verify.seal_sha256,
			receipt_sha256: sha(readFileSync(receipt)),
			summary: scored.summary,
		});
		console.log(
			mode,
			"sealed + scored",
			scored.summary.correct,
			scored.summary.valid,
			seal.intent_count,
		);
	}
	assert.deepEqual(bothSeeds[0], bothSeeds[1]);
	report.matched_seeds = 10000;
	await invoke("text-cli-entry.mjs", [
		"compare-predictions",
		"--base",
		join(out, "scores", "Predictions_fixture_paired-off.json"),
		"--target",
		join(out, "scores", "Predictions_fixture_paired-high.json"),
		"--blind",
		blind,
		"--out",
		join(out, "compare.json"),
	]);
	report.common_valid = load(join(out, "compare.json")).common_size;
	assert.equal(report.common_valid, 9999);
	save("paired-result.json", report);
	console.log("Passed", report.matched_seeds, report.common_valid);
} finally {
	server.closeAllConnections();
	server.close();
}
