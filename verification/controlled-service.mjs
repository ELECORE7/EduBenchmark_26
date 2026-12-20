// Local, synthetic acceptance test for an operator-owned llama.cpp executable.
// Only /props and chat completions for this test may reach the loopback backend. Never run on Test.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	readFileSync,
	writeFileSync,
	mkdirSync,
	existsSync,
	openSync,
	closeSync,
	appendFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
if (process.argv.length !== 5)
	throw Error("Usage: node controlled-service.mjs KIT ASSETS NEW_OUTPUT_DIR");
const [kit, assets, out] = process.argv.slice(2).map((x) => resolve(x));
const manifest = JSON.parse(readFileSync(join(kit, "MANIFEST.json"), "utf8"));
assert.equal(manifest.versions.recovery_version, "text-recover-v21");
const src = join(kit, "pi-1.6.0/packages/edubench/src/text-eval");
const { deriveSeed } = await import(pathToFileURL(join(src, "prompts.ts")));
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const model = join(assets, "Qwen3.5-2B-Q4_K_M.gguf"),
	binary = join(assets, "llama_bin", "llama-server");
const host = "127.0.0.1",
	port = 19995,
	modelId = "qwen3.5-2b";
const env = {
	...process.env,
	LD_LIBRARY_PATH:
		join(assets, "llama_bin") + ":" + (process.env.LD_LIBRARY_PATH ?? ""),
};
delete env.LLAMA_API_KEY;
mkdirSync(out, { mode: 0o700 });
const q = (index, question, choices = {}, question_type = "single_choice") => ({
	id: "controlled-service-" + index,
	school_stage: "synthetic",
	grade: null,
	subject: "合成",
	question_type,
	question,
	choices,
});
const rows = [
	q(1, "选出唯一一种颜色。", { A: "蓝色", B: "冬天", C: "树木", D: "冷" }),
	q(2, "选择最长的长度。", { A: "3厘米", B: "2厘米", C: "5厘米", D: "1厘米" }),
	q(3, "下列自然数中哪个最大？", { A: "7", B: "9", C: "2", D: "4" }),
	q(4, "把十进制六写成阿拉伯数字 ____。", {}, "fill_blank"),
	q(
		5,
		"选出所有大于 3 的数。",
		{ A: "4", B: "1", C: "2", D: "5" },
		"multiple_choice",
	),
];
const blind = join(out, "synthetic-service.json"),
	id = "live-service-off",
	run = join(out, id),
	dir = join(run, "client", "run-" + id),
	path = join(dir, "events.jsonl");
writeFileSync(blind, JSON.stringify(rows, null, 2) + "\n", {
	mode: 0o600,
	flag: "wx",
});
const place = new Map(rows.map((row, i) => [deriveSeed(row.id), i]));
assert.equal(place.size, 5);
const socketTest = createServer();
socketTest.listen(port, host);
await once(socketTest, "listening");
await new Promise((ok) => socketTest.close(ok));
const argv = [
	"--model",
	model,
	"--alias",
	modelId,
	"--host",
	host,
	"--port",
	String(port),
	"--ctx-size",
	"16384",
	"--parallel",
	"1",
	"--threads",
	"16",
	"--n-gpu-layers",
	"99",
	"--batch-size",
	"512",
	"--ubatch-size",
	"128",
	"--cache-type-k",
	"q8_0",
	"--cache-type-v",
	"q8_0",
	"--flash-attn",
	"on",
	"--jinja",
	"--reasoning-format",
	"deepseek",
	"--no-webui",
	"--metrics",
];
const fd = openSync(join(out, "backend.log"), "wx", 0o600);
const backend = spawn(binary, argv, {
	cwd: out,
	env,
	stdio: ["ignore", fd, fd],
});
closeSync(fd);
const exited = once(backend, "close");
const forwarded = new Set(),
	injections = [],
	requestHashes = new Map(),
	pauses = [];
let phase = 0,
	fatal,
	tokenCalls = 0,
	forwardedB = 0;
const relay = createServer(async (req, res) => {
	try {
		assert(backend.exitCode === null);
		assert(
			(req.url === "/props" && req.method === "GET") ||
				(req.url === "/v1/chat/completions" && req.method === "POST"),
		);
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const bytes = Buffer.concat(chunks);
		if (req.method === "POST") {
			const body = JSON.parse(bytes);
			assert.equal(body.model, modelId);
			assert.equal(body.stream, true);
			const at = place.get(body.seed);
			assert.notEqual(at, undefined);
			if (body.response_format) forwardedB++;
			else {
				assert(body.messages[1].content.includes(rows[at].question));
				assert(!forwarded.has(at), "repeated a forwarded solve");
				assert.equal(
					requestHashes.get(at) ?? sha(bytes),
					sha(bytes),
					"rejection changed the request",
				);
				requestHashes.set(at, sha(bytes));
				tokenCalls++;
				const status =
					phase === 0 && at === 1 ? 401 : phase === 1 && at === 2 ? 503 : null;
				if (status) {
					injections.push(status);
					res.writeHead(status, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							error: { message: "controlled synthetic outage" },
						}),
					);
					return;
				}
				forwarded.add(at);
			}
		}
		const other = request(
			{
				host,
				port,
				path: req.url,
				method: req.method,
				headers: {
					"content-type": "application/json",
					accept: req.headers.accept ?? "*/*",
					...(bytes.length ? { "content-length": String(bytes.length) } : {}),
				},
			},
			(reply) => {
				res.writeHead(reply.statusCode, {
					"content-type": reply.headers["content-type"] ?? "application/json",
				});
				reply.pipe(res);
				reply.on("error", (e) => {
					fatal = e;
					res.destroy();
				});
			},
		);
		other.on("error", (e) => {
			fatal = e;
			res.destroy();
		});
		other.end(bytes);
	} catch (e) {
		fatal = e;
		res.writeHead(500);
		res.end();
	}
});
const begin = new Date().toISOString();
try {
	await once(backend, "spawn");
	for (let attempt = 0; ; attempt++) {
		if (attempt > 240 || backend.exitCode !== null)
			throw Error("Server did not start on its isolated port");
		try {
			const resp = await fetch("http://" + host + ":" + port + "/props", {
				redirect: "error",
				signal: AbortSignal.timeout(2000),
			});
			if (resp.ok) {
				const p = await resp.json();
				assert.equal(p.model_alias, modelId);
				assert.equal(basename(p.model_path), basename(model));
				break;
			}
			await resp.body?.cancel();
		} catch (e) {
			if (e.name === "AssertionError") throw e;
		}
		await delay(500);
	}
	relay.listen(0, host);
	await once(relay, "listening");
	const endpoint = "http://" + host + ":" + relay.address().port + "/v1";
	const args = [
		"--base-url",
		endpoint,
		"--model-file",
		model,
		"--blind",
		blind,
		"--split",
		"dev",
		"--thinking",
		"off",
		"--gpu",
		"24",
		"--runs-dir",
		out,
		"--run-id",
		id,
		"--parallel",
		"1",
		"--concurrency",
		"1",
		"--ctx-per-slot",
		"16384",
		"--threads",
		"16",
		"--batch-size",
		"512",
		"--ubatch-size",
		"128",
		"--max-tokens",
		"12288",
		"--sampling",
		"frozen-b",
		"--phase-b-mode",
		"active",
		"--timeout-ms",
		"900000",
	];
	let prefix = Buffer.alloc(0);
	for (phase = 0; phase < 4; phase++) {
		const child = spawn(
			process.execPath,
			[
				"qwen35-eval-kit/scripts/run-qwen35-eval.mjs",
				phase === 0 || phase === 3 ? "run" : "resume",
				...args,
			],
			{ cwd: kit, env },
		);
		let text = "";
		for (const pipe of [child.stdout, child.stderr])
			pipe.on("data", (c) => {
				text += c;
				appendFileSync(join(out, "client.log"), c, { mode: 0o600 });
			});
		const [code] = await once(child, "close");
		if (fatal) throw fatal;
		assert.equal(code, phase < 2 ? 1 : 0, text.slice(-400));
		const wire = readFileSync(path);
		assert(wire.subarray(0, prefix.length).equals(prefix));
		const terminals = JSON.parse(
			readFileSync(join(dir, "terminals.json"), "utf8"),
		);
		if (phase < 2) {
			assert.match(text, /Evaluation paused/);
			assert(!existsSync(join(dir, "seal.json")));
			assert.equal(Object.keys(terminals).length, phase + 1);
			const pause = wire
				.toString()
				.trim()
				.split("\n")
				.map((x) => JSON.parse(x))
				.findLast((e) => e.action === "service_paused");
			assert.equal(pause.detail.http_status, phase ? 503 : 401);
			pauses.push({
				http: pause.detail.http_status,
				completed: Object.keys(terminals).length,
				remaining_requests: pause.detail.remaining_requests,
				events_prefix_sha256: sha(wire),
			});
		} else {
			assert.equal(Object.keys(terminals).length, rows.length);
			if (phase === 3) {
				assert.equal(JSON.parse(text).already_sealed, true);
				assert(prefix.equals(wire));
			}
		}
		prefix = wire;
	}
	assert.deepEqual(injections, [401, 503, 503]);
	assert.equal(tokenCalls, 8);
	assert.equal(forwarded.size, 5);
	const seal = JSON.parse(readFileSync(join(dir, "seal.json"), "utf8"));
	assert.equal(seal.code_commit, manifest.git_snapshot.commit);
	const terminal = JSON.parse(
		readFileSync(join(dir, "terminals.json"), "utf8"),
	);
	assert.equal(terminal[rows[1].id].attempts_used, 2);
	assert.equal(terminal[rows[2].id].attempts_used, 3);
	const summary = {
		source: "controlled-http-injection",
		backend_build: seal.backend_build,
		model_sha256: seal.model_sha256,
		executable_sha256: sha(readFileSync(binary)),
		start_utc: begin,
		end_utc: new Date().toISOString(),
		kit: manifest.git_snapshot.commit,
		expected: rows.length,
		injections,
		pauses,
		attempted_A: tokenCalls,
		forwarded_A: forwarded.size,
		forwarded_B: forwardedB,
		attempts: seal.intent_count,
		valid: seal.valid_count,
		anomaly: seal.anomaly_count,
		repeated_A: 0,
		unchanged_prefix: true,
		repeat_sealed: true,
		events_sha256: sha(prefix),
		seal_sha256: sha(readFileSync(join(dir, "seal.json"))),
	};
	writeFileSync(
		join(out, "controlled-result.json"),
		JSON.stringify(summary, null, 2) + "\n",
		{ mode: 0o600, flag: "wx" },
	);
	console.log(JSON.stringify(summary));
} finally {
	relay.closeAllConnections();
	relay.close();
	if (backend.exitCode === null && !backend.signalCode) backend.kill("SIGTERM");
	const timer = setTimeout(() => {
		if (backend.exitCode === null && !backend.signalCode)
			backend.kill("SIGKILL");
	}, 20000);
	await exited.finally(() => clearTimeout(timer));
}
