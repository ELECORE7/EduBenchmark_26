// Blind Dev-only sweep. All arms go through the same launcher, warm-up, storage and seal checks.
import { spawn, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadBlindDataset } from "../../pi-1.6.0/packages/edubench/src/text-eval/blind.ts";
import { buildAPromptMessages } from "../../pi-1.6.0/packages/edubench/src/text-eval/prompts-v2.ts";

const runner = fileURLToPath(new URL("./run-qwen35-eval.mjs", import.meta.url));
const digest = (text) => createHash("sha256").update(text).digest("hex");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
const gpuQuery = promisify(execFile);
const quantile = (values, fraction) =>
	values.length === 0 ? null : [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];

function integer(text, name, limit = 1024) {
	if (!/^[1-9]\d*$/u.test(text) || Number(text) > limit) throw new Error("Invalid " + name);
	return Number(text);
}

function parse(argv) {
	const options = new Map();
	const pass = [];
	const allowed = new Set([
		"model-file",
		"llama-server",
		"model-id",
		"model-version-prefix",
		"preset",
		"gpu",
		"port",
		"threads",
		"ctx-per-slot",
		"batch-size",
		"ubatch-size",
		"gpu-layers",
		"max-tokens",
		"sampling",
		"temperature",
		"top-p",
		"top-k",
		"min-p",
		"presence-penalty",
		"thinking-control",
		"phase-b-mode",
		"timeout-ms",
		"idle-timeout-ms",
		"first-token-timeout-ms",
		"queue-timeout-ms",
		"retry-backoff-ms",
		"server-start-timeout-ms",
		"backend",
		"base-url",
		"server-props",
		"backend-build",
		"quantization",
	]);
	const local = new Set([
		"blind",
		"out-dir",
		"levels",
		"modes",
		"per-type",
		"repeats",
		"fixed-slots",
		"min-agreement",
		"max-p95-ms",
		"max-vram-mib",
	]);
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const key = flag.slice(2);
		if (!flag.startsWith("--") || (!allowed.has(key) && !local.has(key)))
			throw new Error("Unsupported sweep flag " + flag);
		const val = argv[++i];
		if (!val || val.startsWith("--") || options.has(key)) throw new Error("Missing value or duplicate " + flag);
		options.set(key, val);
		if (allowed.has(key)) pass.push(flag, val);
	}
	for (const key of ["blind", "out-dir", "model-file"]) if (!options.has(key)) throw new Error("Missing --" + key);
	const levels = [
		...new Set([1, ...(options.get("levels") ?? "1,2,4").split(",").map((x) => integer(x, "levels"))]),
	].sort((a, b) => a - b);
	const modes = [...new Set((options.get("modes") ?? "off,high").split(","))];
	if (modes.some((m) => !["off", "high"].includes(m))) throw new Error("Use --modes off, high or off,high");
	const slots = options.has("fixed-slots") ? integer(options.get("fixed-slots"), "fixed-slots") : null;
	if (options.has("base-url") && !slots)
		throw new Error("External servers require --fixed-slots matching reported capacity");
	if (slots && slots < levels.at(-1)) throw new Error("Concurrency must fit fixed server slots");
	const criteria = {
		min_agreement: Number(options.get("min-agreement") ?? "0.95"),
		max_p95_ms: options.has("max-p95-ms") ? integer(options.get("max-p95-ms"), "max-p95-ms", 2147483647) : null,
		max_vram_mib: options.has("max-vram-mib") ? integer(options.get("max-vram-mib"), "max-vram-mib", 1000000) : null,
	};
	if (!(criteria.min_agreement >= 0 && criteria.min_agreement <= 1)) throw new Error("Invalid --min-agreement");
	return {
		pass,
		levels,
		modes,
		slots,
		criteria,
		blind: options.get("blind"),
		out: resolve(options.get("out-dir")),
		perType: integer(options.get("per-type") ?? "3", "per-type", 1000),
		repeats: integer(options.get("repeats") ?? "1", "repeats", 20),
	};
}

/** Select length quantiles within each type. Restore the original order and never shuffle choices. */
export function devSample(questions, perType) {
	if (questions.length >= 10000) throw new Error("Use an independent blind Dev file, never the formal split");
	const selected = new Set();
	for (const type of ["single_choice", "multiple_choice", "fill_blank"]) {
		const group = questions
			.filter((q) => q.question_type === type)
			.map((q) => ({ id: q.id, size: buildAPromptMessages(q)[1].content.length }));
		if (!group.length) throw new Error("Dev sweep needs examples of " + type);
		group.sort((a, b) => a.size - b.size);
		const n = Math.min(perType, group.length);
		for (let i = 0; i < n; i++) selected.add(group[Math.floor(((i + 0.5) * group.length) / n)].id);
	}
	return questions.filter((q) => selected.has(q.id));
}

async function sampleGpu(samples) {
	try {
		const { stdout } = await gpuQuery(
			"nvidia-smi",
			["--query-gpu=index,name,memory.used,memory.total,utilization.gpu", "--format=csv,noheader,nounits"],
			{ timeout: 3000, windowsHide: true },
		);
		for (const line of stdout.trim().split(/\r?\n/u)) {
			const [index, name, used, total, util] = line.split(/,\s*/u);
			if (!Number.isFinite(Number(used)) || !Number.isFinite(Number(total))) continue;
			const item = (samples[index] ??= { name, total_mib: Number(total), peak_mib: 0, util_sum: 0, count: 0 });
			item.peak_mib = Math.max(item.peak_mib, Number(used));
			item.util_sum += Number(util) || 0;
			item.count++;
		}
	} catch {
		/* Unavailable telemetry is reported as null, never as zero memory use. */
	}
}

async function runArm(args, logPath) {
	const gpu = {};
	let polling = null;
	const poll = () => {
		if (!polling)
			polling = sampleGpu(gpu).finally(() => {
				polling = null;
			});
	};
	poll();
	const timer = setInterval(poll, 1000);
	const child = spawn(process.execPath, [runner, "run", ...args], {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	const onSignal = () => child.kill("SIGTERM");
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	const log = [];
	for (const pipe of [child.stdout, child.stderr]) pipe.on("data", (chunk) => log.push(chunk));
	try {
		const status = await new Promise((ok, reject) => {
			child.once("error", reject);
			child.once("close", (code) => ok(code));
		});
		writeFileSync(logPath, Buffer.concat(log), { mode: 0o600 });
		if (status !== 0) throw new Error("Arm failed. Inspect " + logPath);
	} finally {
		clearInterval(timer);
		await polling;
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
	return Object.values(gpu).map((g) => ({
		name: g.name,
		capacity_mib: g.total_mib,
		peak_mib: g.peak_mib,
		mean_util_percent: g.util_sum / g.count,
		samples: g.count,
	}));
}

/** Pair on ID and include changes of validity. Two missing answers never count as agreement. */
export function agreement(reference, current) {
	let common = 0,
		matched = 0,
		lost = 0,
		gained = 0;
	if (current.size !== reference.size) throw new Error("Mismatched blind IDs");
	for (const [id, left] of reference) {
		if (!current.has(id)) throw new Error("Mismatched blind IDs");
		const right = current.get(id);
		if (left && right) {
			common++;
			if (JSON.stringify(left) === JSON.stringify(right)) matched++;
		} else if (left) lost++;
		else if (right) gained++;
	}
	return { common, matched, lost, gained, agreement: common ? matched / common : null };
}

async function metrics(root, runId, gpu, baseline) {
	const dir = join(root, runId, "client", "run-" + runId);
	const protocol = read(join(dir, "protocol.json"));
	const time = read(join(dir, "timing.json"));
	const seal = read(join(dir, "seal.json"));
	if (time.invocation !== "new" || time.pending || !time.wall_ms || time.physical_requests !== seal.intent_count)
		throw new Error("An interrupted arm cannot supply comparable timing. Use a new --out-dir.");
	const answers = new Map(),
		starts = new Map(),
		ttft = [],
		latency = [];
	let failures = 0,
		partials = 0,
		truncated = 0,
		bCalls = 0,
		retries = 0,
		bAccepted = 0,
		tokenLimits = 0,
		reasoning = 0;
	for await (const line of createInterface({
		input: createReadStream(join(dir, "events.jsonl")),
		crlfDelay: Infinity,
	})) {
		if (!line.trim()) continue;
		const e = JSON.parse(line);
		if (e.type === "request_intent") {
			if (!starts.has(e.question_id)) starts.set(e.question_id, Date.parse(e.ts));
			if (e.base_phase === "b_submit") bCalls++;
			if (e.phase === "t_retry") retries++;
			if (e.base_phase === "a_solve" && e.request.max_tokens < protocol.decoding.max_tokens) tokenLimits++;
		} else if (e.type === "request_result") {
			if (e.status !== "response") failures++;
			if (e.partial) partials++;
			if (e.response?.finishReason === "length") truncated++;
			if (e.base_phase === "a_solve") {
				if (e.thinking_observation === "reasoning") reasoning++;
				if (Number.isFinite(e.stream_meta?.ttft_ms)) ttft.push(e.stream_meta.ttft_ms);
			}
		} else if (e.type === "terminal") {
			if (e.terminal.stage === "V" && e.terminal.outcome === "valid") bAccepted++;
			answers.set(e.question_id, e.terminal.prediction);
			if (starts.has(e.question_id)) latency.push(Date.parse(e.ts) - starts.get(e.question_id));
		}
	}
	const peak = gpu.length ? Math.max(...gpu.map((g) => g.peak_mib)) : null;
	const streams = join(dir, "streams");
	const streamBytes = existsSync(streams)
		? readdirSync(streams)
				.filter((name) => name.endsWith(".jsonl"))
				.reduce((sum, name) => sum + statSync(join(streams, name)).size, 0)
		: 0;
	const stats = {
		stream_bytes: streamBytes,
		run_id: runId,
		thinking: protocol.thinking,
		concurrency: protocol.concurrency,
		slots: protocol.inference.server_slots,
		model_id: protocol.model_id,
		model_sha256: protocol.model_sha256,
		backend_build: protocol.backend_build,
		settings_sha256: digest(
			JSON.stringify([
				protocol.model_version,
				protocol.prompt_sha256,
				protocol.chat_template_sha256,
				protocol.recovery_version,
				protocol.phase_b_mode,
				protocol.decoding,
				protocol.inference.backend,
				protocol.inference.quantization,
				protocol.inference.thinking_control,
				protocol.inference.context_window,
				protocol.code_commit,
				protocol.timeout_ms,
				protocol.idle_timeout_ms,
				protocol.inference.first_token_timeout_ms,
				protocol.inference.queue_timeout_ms,
			]),
		),
		dataset_sha256: protocol.dataset_sha256,
		protocol_hash: protocol.protocol_hash,
		expected: time.planned,
		valid: time.valid,
		anomaly_rate: time.anomalies / time.planned,
		seconds: time.wall_ms / 1000,
		valid_per_second: (time.valid * 1000) / time.wall_ms,
		physical_requests: time.physical_requests,
		latency_p50_ms: quantile(latency, 0.5),
		latency_p95_ms: quantile(latency, 0.95),
		ttft_p95_ms: quantile(ttft, 0.95),
		failures,
		partials,
		truncated,
		clipped_requests: tokenLimits,
		reasoning_responses: reasoning,
		phase_b_calls: bCalls,
		phase_b_accepted: bAccepted,
		retries,
		peak_mib: peak,
		gpu,
		vs_serial: agreement(baseline ?? answers, answers),
	};
	return { stats, answers };
}

/** Selection is deliberately conservative. Expose all rejection reasons and keep every raw arm. */
export function rankArms(arms, criteria) {
	const rows = [];
	for (const mode of new Set(arms.map((a) => a.thinking))) {
		const subset = arms.filter((a) => a.thinking === mode);
		const base = subset.filter((a) => a.concurrency === 1);
		for (const concurrency of new Set(subset.map((a) => a.concurrency))) {
			const reps = subset.filter((a) => a.concurrency === concurrency);
			const reasons = [];
			const value = (key, op) => (reps.every((a) => a[key] !== null) ? op(...reps.map((a) => a[key])) : null);
			const latency = value("latency_p95_ms", Math.max);
			const peak = value("peak_mib", Math.max);
			const worstConsistency = Math.min(...reps.map((a) => a.vs_serial.agreement ?? 0));
			const repeated = reps.filter((a) => a.vs_first_repeat);
			const repeatAgreement = repeated.length
				? Math.min(...repeated.map((a) => a.vs_first_repeat.agreement ?? 0))
				: null;
			if (repeatAgreement !== null && repeatAgreement < criteria.min_agreement) reasons.push("repeat_agreement");
			if (reps.some((a, i) => a.clipped_requests !== base[i].clipped_requests)) reasons.push("budget_drift");
			if (reps.some((a) => a.failures || a.partials || !a.valid)) reasons.push("request_failure_or_no_valid_answer");
			if (reps.some((a) => (a.thinking === "high" ? !a.reasoning_responses : a.reasoning_responses > 0)))
				reasons.push("thinking_mismatch");
			if (reps.some((a, i) => a.anomaly_rate > base[i].anomaly_rate || a.truncated > base[i].truncated))
				reasons.push("more_anomalies_or_truncation");
			if (worstConsistency < criteria.min_agreement) reasons.push("agreement");
			if (!latency || latency > (criteria.max_p95_ms ?? Math.max(...base.map((a) => a.latency_p95_ms)) * concurrency))
				reasons.push("latency");
			if (
				peak === null ||
				(criteria.max_vram_mib !== null && peak > criteria.max_vram_mib) ||
				reps.some((a) => a.gpu.some((g) => g.peak_mib / g.capacity_mib > 0.95))
			)
				reasons.push("vram_or_missing_telemetry");
			const valid = reps.reduce((sum, a) => sum + a.valid, 0);
			const seconds = reps.reduce((sum, a) => sum + a.seconds, 0);
			rows.push({
				thinking: mode,
				concurrency,
				repeats: reps.length,
				valid_per_second: valid / seconds,
				worst_agreement: worstConsistency,
				repeat_agreement: repeatAgreement,
				worst_p95_ms: latency,
				peak_mib: peak,
				exclusions: reasons,
			});
		}
	}
	const selected = {};
	for (const mode of new Set(rows.map((r) => r.thinking))) {
		const candidates = rows.filter((r) => r.thinking === mode && !r.exclusions.length);
		selected[mode] = candidates.sort((a, b) => b.valid_per_second - a.valid_per_second)[0]?.concurrency ?? null;
	}
	return { rows, selected };
}

async function main() {
	const argv = process.argv.slice(2);
	if (argv.includes("--help")) {
		console.log(
			"node explore-concurrency.mjs --blind dev_blind.json --out-dir NEW_DIR --model-file MODEL --llama-server SERVER [--levels 1,2,4] [--modes off,high] [--per-type 3] [--repeats 2] [--fixed-slots 4] [--min-agreement 0.95] [--max-p95-ms N] [--max-vram-mib N]",
		);
		return;
	}
	const opts = parse(argv);
	const dev = await loadBlindDataset(opts.blind, { split: "dev" });
	const sample = devSample(dev.questions, opts.perType);
	if (opts.levels.at(-1) > sample.length) throw new Error("Choose at least as many Dev rows as client workers");
	if (existsSync(opts.out)) throw new Error("--out-dir must be new to avoid mixing runs");
	mkdirSync(opts.out, { recursive: true, mode: 0o700 });
	const samplePath = join(opts.out, "sample-blind.json"),
		root = join(opts.out, "runs");
	write(samplePath, sample);
	const report = {
		schema: "edubench-dev-sweep-v1",
		session_id: randomUUID().slice(0, 12),
		repeats: opts.repeats,
		modes: opts.modes,
		levels: opts.levels,
		fixed_slots: opts.slots,
		source_sha256: dev.sha256,
		sample_sha256: digest(readFileSync(samplePath)),
		count: sample.length,
		criteria: opts.criteria,
		arms: [],
		complete: false,
		selected: null,
	};
	const output = join(opts.out, "sweep.json");
	write(output, report);
	let identity = null;
	for (const thinking of opts.modes) {
		const firstRun = new Map();
		for (let repeat = 1; repeat <= opts.repeats; repeat++) {
			let baseline = null;
			for (const level of opts.levels) {
				const runId = `dev-${report.session_id}-${thinking}-r${repeat}-c${level}`;
				console.log(new Date().toISOString(), runId);
				const gpu = await runArm(
					[
						"--runs-dir",
						root,
						"--run-id",
						runId,
						"--blind",
						samplePath,
						"--split",
						"dev",
						"--warmup",
						"--thinking",
						thinking,
						"--parallel",
						String(opts.slots ?? level),
						"--concurrency",
						String(level),
						...opts.pass,
					],
					join(opts.out, runId + ".log"),
				);
				const { stats, answers } = await metrics(root, runId, gpu, baseline);
				const key = [
					stats.model_id,
					stats.model_sha256,
					stats.backend_build,
					stats.dataset_sha256,
					stats.settings_sha256,
				].join("|");
				identity ??= key;
				if (identity !== key || stats.dataset_sha256 !== report.sample_sha256)
					throw new Error("Model/backend or Dev input changed during sweep");
				baseline ??= answers;
				stats.vs_first_repeat = firstRun.has(level) ? agreement(firstRun.get(level), answers) : null;
				if (!firstRun.has(level)) firstRun.set(level, answers);
				report.arms.push(stats);
				write(output, report);
				console.log(JSON.stringify(stats));
				if (
					gpu.some(
						(g) =>
							g.peak_mib / g.capacity_mib > 0.95 ||
							(opts.criteria.max_vram_mib !== null && g.peak_mib > opts.criteria.max_vram_mib),
					) &&
					level !== opts.levels.at(-1)
				)
					throw new Error("Insufficient memory headroom. Review saved arms before expanding.");
			}
		}
	}
	Object.assign(report, rankArms(report.arms, opts.criteria), { complete: true });
	write(output, report);
	console.log(JSON.stringify({ report: output, selected: report.selected }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
