// Generic evaluation / resume / seal launcher for the Qwen3.5 family and compatible models.
// Strictly blind for inference: run/resume/preflight never accept or read gold. Offline scoring is a
// separate CLI step (`text-cli-entry.mjs score --gold ...`). Works on Windows and Linux with Node >= 22.19.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inferenceRuntime, parseBackend, parseThinkingControl } from "../../pi-1.6.0/packages/edubench/src/text-eval/inference.ts";
import { modelIdentity } from "../../pi-1.6.0/packages/edubench/src/text-eval/model-identity.ts";
import { preflight as probeStreaming } from "../../pi-1.6.0/packages/edubench/src/text-eval/preflight.ts";
import { RECOVERY_VERSION_V2 } from "../../pi-1.6.0/packages/edubench/src/text-eval/prompts-v2.ts";
import { fetchProps, validateProps } from "./check-props.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const KIT_PARENT = resolve(SCRIPT_DIR, "..", "..");
const PI_ROOT = join(KIT_PARENT, "pi-1.6.0");
const PRESETS_PATH = join(SCRIPT_DIR, "..", "configs", "qwen35_family_presets.json");
const TEXT_CLI_ENTRY = join(SCRIPT_DIR, "text-cli-entry.mjs");
const VERIFY_RECEIPT_SCRIPT = join(SCRIPT_DIR, "verify-seal-receipt.mjs");
const DEFAULT_RUNS_DIR = resolve(KIT_PARENT, "..", "qwen35-runs");
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

// Synthetic prompts only. Preflight never reads the blind file or gold.
const PREFLIGHT_PROMPTS = [
	"请只输出一个数字：2 + 2 等于多少？",
	"请只输出一个数字：3 的平方是多少？",
	"请只输出一个数字：一周有几天？",
	"请只输出一个数字：12 的一半是多少？",
	"请只输出一个数字：10 减 7 等于多少？",
	"请只输出一个数字：若 x + 1 = 5，x 是多少？",
	"请只输出一个数字：100 除以 4 等于多少？",
	"请只输出一个小数：把 1/2 写成小数。",
];

const SUBMIT_ANSWER_TOOL = {
	type: "function",
	function: {
		name: "submit_answer",
		description:
			'提交单项选择题最终答案；prediction 必须是恰好包含一个选项字母的字符串数组，字母必须来自题目给出的选项，例如 ["B"]。与最后一行 FINAL_ANSWER 二选一，不要重复提交。',
		parameters: {
			type: "object",
			properties: { prediction: { type: "array", items: { type: "string" } } },
			required: ["prediction"],
			additionalProperties: false,
		},
	},
};

const VALUE_OPTIONS = new Set([
	"model-file",
	"llama-server",
	"preset",
	"gpu",
	"model-id",
	"model-version-prefix",
	"alias",
	"thinking",
	"split",
	"blind",
	"run-id",
	"runs-dir",
	"host",
	"port",
	"parallel",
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
	"timeout-ms",
	"idle-timeout-ms",
	"queue-timeout-ms",
	"first-token-timeout-ms",
	"backend",
	"quantization",
	"thinking-control",
	"concurrency",
	"retry-backoff-ms",
	"server-start-timeout-ms",
	"collection-protocol",
	"phase-b-mode",
	"base-url",
	"server-props",
	"backend-build",
	"preflight-count",
	"preflight-max-tokens",
]);
const BOOLEAN_OPTIONS = new Set(["dry-run", "no-seal", "help", "warmup"]);
const COMMANDS = new Set(["run", "resume", "preflight", "seal", "status", "stop-server"]);

function fail(message) {
	console.error(`run-qwen35-eval: ${message}`);
	process.exit(1);
}

function parseCli(argv) {
	let command = null;
	const values = new Map();
	const flags = new Set();
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (!arg.startsWith("--")) {
			if (command !== null) throw new Error(`unexpected positional argument: ${arg}`);
			command = arg;
			continue;
		}
		const key = arg.slice(2);
		if (BOOLEAN_OPTIONS.has(key)) {
			flags.add(key);
			continue;
		}
		if (!VALUE_OPTIONS.has(key)) throw new Error(`unknown option --${key}`);
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) throw new Error(`--${key} requires a value`);
		values.set(key, value);
		index++;
	}
	if (command === null && flags.has("help")) return { command: "help", values, flags };
	if (command === null) throw new Error(`missing command; expected one of: ${[...COMMANDS].join(", ")}`);
	if (!COMMANDS.has(command)) throw new Error(`unknown command: ${command}`);
	return { command, values, flags };
}

function printHelp() {
	console.log(`Usage: node qwen35-eval-kit/scripts/run-qwen35-eval.mjs <command> [options]

Commands:
  run           Start an owned llama-server, run text-run (blind only), stop the server, then seal + receipt.
                If the same --run-id already exists it automatically resumes the saved run directory.
  resume        Alias of run.
  preflight     Synthetic streaming A and schema-constrained B using real request builders, no blind or gold files.
  seal          Create seal.json + external receipt for an existing complete run, then verify the receipt.
  status        Print run/seal/receipt/server status for --run-id.
  stop-server   Stop an owned llama-server recorded in <runs>/<run-id>/server/owner.json after PID/cmdline/port checks.

Common options:
  --model-file <path>       Weight file or external checkpoint directory (SHA-256 computed automatically)
  --llama-server <file>     llama-server binary (required in managed mode; omit with --base-url for an external server)
  --preset <name>           qwen3.5-0.8b|2b|4b|9b|27b or qwen2.5-7b-instruct (auto-detected from basename if omitted)
  --gpu <8|16|24|48|80>     GPU VRAM profile (auto-detected via nvidia-smi when omitted; falls back to preset default)
  --thinking <off|high>     Required for run/resume; non-thinking presets allow only off. Default for preflight: off
  --split <test|dev|train>  Default: test. test enforces 10,000 rows and 9587/147/266 distribution.
  --blind <file>            Strict 7-field blind input (required for run/resume)
  --run-id <id>             Required for run/resume/seal/status/stop-server; generated for preflight
  --runs-dir <dir>          Output runs directory (default: sibling qwen35-runs next to the kit/repository root)
  --base-url <url>          Use an already-running external server instead of managing one (needs --server-props or live /props)
  --server-props <file>     server-props JSON for external mode (optional; fetched from /props if omitted)
  --backend-build <text>    Expected build_info (defaults to the live /props build_info)
  --parallel <n>            Server slots (managed v2 test defaults to 1, Dev uses the device profile)
  --concurrency <n>         Client concurrency (1..parallel, default matches slots)
  --thinking-control <key>  enable_thinking | thinking | reasoning_effort | none (off only)
  --backend <name>          llama.cpp | vllm | sglang | openai-compatible (external)
  --quantization <name>     Weight format, defaults to observed model_ftype
  --warmup                  Run synthetic streaming probes before a dev run (excluded from client timing)
  --threads <n>             llama-server --threads (default 16; frozen 4090 D setting)
  --collection-protocol <text-collect-v1|text-collect-v2>
                            Default text-collect-v2, streaming and text-recover-v15. Select legacy v1 explicitly.
  --phase-b-mode <mode>     active (default), shadow or off. Only verified transcription can change a result.
  --queue-timeout-ms <n>    Wait for HTTP headers, including transport and possible queueing
  --first-token-timeout-ms <n> Wait for first content or reasoning after headers
  --idle-timeout-ms <n>     Inter-token idle limit (default 15000)
  --ctx-per-slot <n>        Per-slot context. v2 consults the tokenizer near the limit.
  --batch-size <n>          llama-server --batch-size (default 512)
  --ubatch-size <n>         llama-server --ubatch-size (default 128)
  --gpu-layers <n>          llama-server --n-gpu-layers (default 99)
  --max-tokens <n>          Output budget (default from preset; 12288 for Qwen3.5, 4096 for non-thinking preset)
  --sampling <name>         frozen-b | official-off | non-thinking (default: frozen-b; non-thinking preset: non-thinking)
  --temperature/--top-p/--top-k/--min-p/--presence-penalty <v>  Per-run sampling overrides (fixed across compared runs)
  --timeout-ms <n>          Per-request HTTP timeout (default from preset)
  --retry-backoff-ms <n>    Transport retry backoff (default 200)
  --server-start-timeout-ms <n>  /props wait timeout (default from preset)
  --preflight-count <n>     Synthetic A requests (v2 default 3, allowed 1..32)
  --preflight-max-tokens <n>  max_tokens for synthetic preflight (v2 default matches the run)
  --dry-run                 Resolve and print the plan/commands without starting anything or writing files
  --no-seal                 With run: skip automatic seal after a successful client run

Examples:
  node qwen35-eval-kit/scripts/run-qwen35-eval.mjs preflight --preset qwen3.5-2b --gpu 24 --thinking high \\
    --model-file /models/Qwen3.5-2B-Q4_K_M.gguf --llama-server /opt/llama.cpp/build/bin/llama-server
  node qwen35-eval-kit/scripts/run-qwen35-eval.mjs run --preset qwen3.5-2b --gpu 24 --thinking off --split test \\
    --blind /data/blind/test_blind.json --model-file /models/Qwen3.5-2B-Q4_K_M.gguf \\
    --llama-server /opt/llama.cpp/build/bin/llama-server --run-id qwen35-2b-off-test10k
  node qwen35-eval-kit/scripts/run-qwen35-eval.mjs run --preset qwen3.5-2b --gpu 24 --thinking high --split dev \\
    --blind /data/blind/dev_blind.json --model-file /models/Qwen3.5-2B-Q4_K_M.gguf \\
    --llama-server /opt/llama.cpp/build/bin/llama-server --collection-protocol text-collect-v2 \\
    --phase-b-mode active --idle-timeout-ms 15000 --run-id qwen35-2b-high-v2-dev
`);
}

function sha256Hex(input) {
	return createHash("sha256").update(input).digest("hex");
}

function loadPresets() {
	let presets;
	try {
		presets = JSON.parse(readFileSync(PRESETS_PATH, "utf8"));
	} catch (error) {
		throw new Error(`cannot read presets ${PRESETS_PATH}: ${error.message}`);
	}
	if (presets?.kind !== "qwen35-family-presets-v1") throw new Error("unsupported presets kind");
	return presets;
}

function intOption(values, name, fallback, min, max) {
	const raw = values.get(name);
	if (raw === undefined) return fallback;
	if (!/^\d+$/.test(raw)) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
		throw new Error(`--${name} must be an integer from ${min} to ${max}`);
	}
	return parsed;
}

function numOption(values, name, fallback, min, max) {
	const raw = values.get(name);
	if (raw === undefined) return fallback;
	if (raw.trim() === "") throw new Error(`--${name} must be a finite number from ${min} to ${max}`);
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
		throw new Error(`--${name} must be a finite number from ${min} to ${max}`);
	}
	return parsed;
}

function parseGpuGib(raw) {
	if (raw === undefined) return null;
	const match = /^(\d+)(?:g|gb|gib)?$/iu.exec(String(raw).trim());
	if (!match) throw new Error("--gpu must look like 8, 16, 24, 48 or 80 (GB)");
	const gib = Number(match[1]);
	if (!Number.isSafeInteger(gib) || gib < 1 || gib > 1024) throw new Error("--gpu must be an integer from 1 to 1024 (GB)");
	return gib;
}

function detectGpuName() {
	const probe = spawnSync("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], { encoding: "utf8" });
	if (probe.status !== 0) return null;
	const line = (probe.stdout || "")
		.split(/\r?\n/)
		.map((item) => item.trim())
		.find((item) => item.length > 0);
	return line ?? null;
}

function detectGpuMemoryGiB() {
	const probe = spawnSync("nvidia-smi", ["--query-gpu=memory.total", "--format=csv,noheader,nounits"], { encoding: "utf8" });
	if (probe.status !== 0) return null;
	const line = (probe.stdout || "")
		.split(/\r?\n/)
		.map((item) => item.trim())
		.find((item) => item.length > 0);
	const mib = Number(line);
	if (!Number.isFinite(mib) || mib <= 0) return null;
	return Math.floor(mib / 1024);
}

function detectPresetKey(presets, modelBasename) {
	const lower = modelBasename.toLowerCase();
	const qwen35 = /qwen3\.5[-_ ]?(0\.8|2|4|9|27)b/iu.exec(lower);
	if (qwen35) return `qwen3.5-${qwen35[1].toLowerCase()}b`;
	const qwen25 = /qwen2\.5[-_ ]?7b/iu.exec(lower);
	if (qwen25) return "qwen2.5-7b-instruct";
	return null;
}

function pickProfileKey(preset, requestedGib, detectedGib) {
	const keys = Object.keys(preset.profiles ?? {})
		.map((key) => Number(key))
		.filter((key) => Number.isFinite(key))
		.sort((a, b) => a - b);
	if (keys.length === 0) return null;
	const target = requestedGib ?? detectedGib;
	if (target !== null && target !== undefined) {
		const smallerOrEqual = keys.filter((key) => key <= target);
		return String(smallerOrEqual.length > 0 ? smallerOrEqual.at(-1) : keys[0]);
	}
	if (preset.default_profile && preset.profiles[preset.default_profile]) return String(preset.default_profile);
	return String(keys.includes(24) ? 24 : keys.at(-1));
}

async function resolveModelContext(values, presets) {
	const modelFileRaw = values.get("model-file");
	if (!modelFileRaw) throw new Error("Missing --model-file");
	const modelFile = resolve(modelFileRaw);
	if (!existsSync(modelFile)) throw new Error("model file not found");
	if (!values.has("base-url") && !statSync(modelFile).isFile()) throw new Error("Managed llama-server needs a model file");
	const { bytes, sha256, format, files } = await modelIdentity(modelFile);
	const modelBasename = basename(modelFile);
	const explicitPreset = values.get("preset");
	const presetKey = explicitPreset ?? detectPresetKey(presets, modelBasename);
	let presetKind = null;
	let preset = null;
	if (presetKey) {
		if (Object.hasOwn(presets.models, presetKey)) {
			preset = presets.models[presetKey];
			presetKind = "thinking";
		} else if (Object.hasOwn(presets.non_thinking_models, presetKey)) {
			preset = presets.non_thinking_models[presetKey];
			presetKind = "non_thinking";
		} else {
			throw new Error(
				`unknown --preset ${presetKey}; available: ${Object.keys(presets.models).join(", ")}, ${Object.keys(presets.non_thinking_models).join(", ")}`,
			);
		}
		if (preset.supported === false) {
			throw new Error(`preset ${presetKey} is not supported for formal evaluation: ${preset.reason ?? "unsupported"}`);
		}
	}
	const stem = modelBasename.replace(/\.gguf$/iu, "");
	if (stem.length === 0) throw new Error("model file basename is invalid");
	const versionPrefix = values.get("model-version-prefix") ?? stem;
	const modelId =
		values.get("model-id") ??
		values.get("alias") ??
		preset?.model_id ??
		stem
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/gu, "-")
			.replace(/^-+|-+$/gu, "") ??
		"model";
	if (!modelId) throw new Error("cannot derive --model-id; pass --model-id");
	return {
		file: modelFile,
		basename: modelBasename,
		bytes,
		identity_format: format,
		files,
		sha256,
		id: values.get("model-id") ?? modelId,
		versionPrefix,
		version: `${versionPrefix}:${sha256}`,
		alias: values.get("alias") ?? modelId,
		presetKey: presetKey ?? null,
		presetKind,
		preset,
	};
}

function resolveThinking(values, modelCtx, required) {
	let raw = values.get("thinking");
	if (raw === undefined) {
		if (required) throw new Error("Missing --thinking (off|high)");
		raw = "off";
	}
	if (raw !== "off" && raw !== "high") throw new Error("--thinking must be off or high");
	const allowed = modelCtx.preset?.allowed_thinking_modes;
	if (Array.isArray(allowed) && !allowed.includes(raw)) {
		throw new Error(`preset ${modelCtx.presetKey} only supports --thinking ${allowed.join("|")}`);
	}
	if (modelCtx.preset?.thinking_supported === false && raw === "high") {
		throw new Error(`preset ${modelCtx.presetKey} is a non-thinking model; pass --thinking off`);
	}
	return raw;
}

function resolveSampling(presets, values, modelCtx) {
	const aliasMap = {
		"frozen-b": "frozen_b",
		frozen_b: "frozen_b",
		"official-off": "official_off",
		official_off: "official_off",
		official: "official_off",
		"non-thinking": "non_thinking",
		non_thinking: "non_thinking",
	};
	const raw = values.get("sampling");
	const key = raw !== undefined ? (aliasMap[raw] ?? raw) : (modelCtx.preset?.sampling_preset ?? presets.defaults.sampling_default);
	if (!Object.hasOwn(presets.sampling_presets, key)) {
		throw new Error(`unknown --sampling ${raw ?? key}; available: frozen-b, official-off, non-thinking`);
	}
	const base = presets.sampling_presets[key];
	return {
		id: key,
		label: base.label ?? null,
		temperature: numOption(values, "temperature", base.temperature, 0, 2),
		top_p: numOption(values, "top-p", base.top_p, 0, 1),
		top_k: intOption(values, "top-k", base.top_k, 0, 100000),
		min_p: numOption(values, "min-p", base.min_p, 0, 1),
		presence_penalty: numOption(values, "presence-penalty", base.presence_penalty, 0, 2),
	};
}

function sanitizeBaseUrl(value) {
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("--base-url must be a valid URL");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--base-url must use http or https");
	url.username = "";
	url.password = "";
	url.search = "";
	url.hash = "";
	let href = url.href.replace(/\/+$/u, "");
	if (!href.endsWith("/v1")) href = `${href}/v1`;
	return href;
}

function resolveServerConfig(values, presets, modelCtx, command) {
	const defs = presets.defaults;
	const preset = modelCtx.preset;
	const requestedGib = parseGpuGib(values.get("gpu"));
	const detectedGib = requestedGib === null ? detectGpuMemoryGiB() : null;
	const detectedGpuName = requestedGib === null ? detectGpuName() : null;
	let vramKey = null;
	let profile = null;
	let profileSource = "defaults";
	if (preset?.profiles) {
		vramKey = pickProfileKey(preset, requestedGib, detectedGib);
		profile = vramKey ? preset.profiles[vramKey] : null;
		profileSource = requestedGib !== null ? "explicit --gpu" : detectedGib !== null ? "nvidia-smi" : "preset default";
	}
	// A memory profile alone cannot establish answer stability. Scale a managed production run only by request.
	const streaming = values.get("collection-protocol") !== "text-collect-v1";
	const serialDefault = streaming && !values.has("base-url") && (command === "preflight" || (values.get("split") ?? "test") === "test");
	const defaultSlots = serialDefault ? intOption(values, "concurrency", 1, 1, 1024) : (profile?.parallel ?? defs.parallel_default);
	const parallel = intOption(values, "parallel", defaultSlots, 1, 1024);
	const concurrency = intOption(values, "concurrency", parallel, 1, parallel);
	const threads = intOption(values, "threads", profile?.threads ?? defs.threads_default, 1, 1024);
	const ctxPerSlot = intOption(
		values,
		"ctx-per-slot",
		profile?.ctx_per_slot ?? preset?.ctx_per_slot_default ?? defs.ctx_per_slot_default,
		streaming ? 2 : 4096,
		8000000,
	);
	const maxTokens = intOption(values, "max-tokens", preset?.max_tokens_default ?? defs.max_tokens_default, 1, 1000000);
	const batchSize = intOption(values, "batch-size", profile?.batch_size ?? defs.batch_size_default, 1, 65536);
	const ubatchSize = intOption(values, "ubatch-size", profile?.ubatch_size ?? defs.ubatch_size_default, 1, 65536);
	const nGpuLayers = intOption(values, "gpu-layers", defs.backend.n_gpu_layers, 0, 100000);
	const timeoutMs = intOption(values, "timeout-ms", preset?.timeout_ms ?? defs.timeout_ms_default, 1);
	const retryBackoffMs = intOption(values, "retry-backoff-ms", defs.retry_backoff_ms, 0);
	const serverStartTimeoutMs = intOption(values, "server-start-timeout-ms", preset?.server_start_timeout_ms ?? defs.server_start_timeout_ms_default, 1);
	const host = values.get("host") ?? defs.host;
	const port = intOption(values, "port", defs.port, 1, 65535);
	const reserve = preset?.prompt_reserve_tokens ?? defs.prompt_reserve_tokens;
	if (values.get("collection-protocol") === "text-collect-v1" && ctxPerSlot < maxTokens + reserve) {
		throw new Error(`--ctx-per-slot ${ctxPerSlot} is smaller than --max-tokens ${maxTokens} + reserve ${reserve}; use at least ${maxTokens + reserve}`);
	}
	if (ubatchSize > batchSize) throw new Error("--ubatch-size must not exceed --batch-size");
	const managed = !values.has("base-url");
	let baseUrl;
	if (managed) {
		baseUrl = `http://${host}:${port}/v1`;
	} else {
		baseUrl = sanitizeBaseUrl(values.get("base-url"));
	}
	const llmServerRaw = values.get("llama-server");
	const llamaServer = llmServerRaw ? resolve(llmServerRaw) : managed ? join(KIT_PARENT, "llama-server") : null;
	return {
		managed,
		llama_server: llamaServer,
		host,
		port,
		base_url: baseUrl,
		parallel,
		concurrency,
		threads,
		ctx_per_slot: ctxPerSlot,
		ctx_total: ctxPerSlot * parallel,
		batch_size: batchSize,
		ubatch_size: ubatchSize,
		n_gpu_layers: nGpuLayers,
		max_tokens: maxTokens,
		reserve_tokens: streaming ? null : reserve,
		context_policy: streaming ? "measure-near-limit" : "legacy-reserve",
		timeout_ms: timeoutMs,
		retry_backoff_ms: retryBackoffMs,
		server_start_timeout_ms: serverStartTimeoutMs,
		backend_build_override: values.get("backend-build") ?? null,
		backend_build: values.get("backend-build") ?? null,
		gpu: {
			requested_gib: requestedGib,
			detected_gib: detectedGib,
			detected_name: detectedGpuName,
			vram_profile: vramKey,
			profile_source: profileSource,
			estimated_peak_vram_gib: profile?.estimated_peak_vram_gib ?? null,
			feasibility: profile?.feasibility ?? null,
			note: profile?.note ?? null,
		},
	};
}

async function resolveBlind(values, split) {
	const blindRaw = values.get("blind");
	if (!blindRaw) throw new Error("Missing --blind");
	const blindPath = resolve(blindRaw);
	if (!existsSync(blindPath)) throw new Error(`blind file not found: ${blindPath}`);
	const { loadBlindDataset } = await import(pathToFileURL(join(PI_ROOT, "packages", "edubench", "src", "text-eval", "blind.ts")).href);
	let blind;
	try {
		blind = await loadBlindDataset(blindPath, { split });
	} catch (error) {
		throw new Error(`blind validation failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	return { path: blindPath, sha256: blind.sha256, count: blind.questions.length };
}

function buildServerArgs(plan) {
	const s = plan.server;
	return [
		"--model",
		plan.model.file,
		"--alias",
		plan.model.alias,
		"--host",
		s.host,
		"--port",
		String(s.port),
		"--ctx-size",
		String(s.ctx_total),
		"--parallel",
		String(s.parallel),
		"--threads",
		String(s.threads),
		"--n-gpu-layers",
		String(s.n_gpu_layers),
		"--batch-size",
		String(s.batch_size),
		"--ubatch-size",
		String(s.ubatch_size),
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
}

function buildClientArgs(plan, propsPath, includeResume) {
	const s = plan.server;
	const sampling = plan.sampling;
	const args = [
		"--blind",
		plan.blind.path,
		"--no-shuffle",
		"--split",
		plan.split,
		"--expected-dataset-sha256",
		plan.blind.sha256,
		"--model",
		plan.model.id,
		"--model-version",
		plan.model.version,
		"--model-file",
		plan.model.file,
		"--expected-model-sha256",
		plan.model.sha256,
		"--base-url",
		s.base_url,
		"--thinking",
		plan.thinking,
		"--max-tokens",
		String(s.max_tokens),
		"--temperature",
		String(sampling.temperature),
		"--top-p",
		String(sampling.top_p),
		"--top-k",
		String(sampling.top_k),
		"--min-p",
		String(sampling.min_p),
		"--presence-penalty",
		String(sampling.presence_penalty),
		"--output-dir",
		join(plan.run_root, "client"),
		"--run-id",
		plan.run_id,
		"--concurrency",
		String(s.concurrency),
		"--timeout-ms",
		String(s.timeout_ms),
		"--retry-backoff-ms",
		String(s.retry_backoff_ms),
		"--backend-build",
		s.backend_build ?? "<resolved from live /props>",
		"--server-props",
		propsPath,
	];
	args.push("--collection-protocol", plan.collection_protocol);
	if (plan.collection_protocol === "text-collect-v2") {
		args.push(
			"--thinking-control",
			plan.protocol.thinking_control,
			"--backend",
			plan.protocol.backend,
			...(plan.protocol.quantization ? ["--quantization", plan.protocol.quantization] : []),
			...(s.managed ? ["--server-args-sha256", sha256Hex(JSON.stringify(plan.server_args))] : []),
			"--queue-timeout-ms",
			String(plan.protocol.queue_timeout_ms),
			"--first-token-timeout-ms",
			String(plan.protocol.first_token_timeout_ms),
			"--idle-timeout-ms",
			String(plan.protocol.idle_timeout_ms),
			"--phase-b-mode",
			plan.protocol.phase_b_mode,
		);
	}
	if (includeResume) args.push("--resume", plan.run_dir);
	return args;
}

function ensureRepoLayout() {
	const cliPath = join(PI_ROOT, "packages", "edubench", "src", "text-eval", "cli.ts");
	if (!existsSync(cliPath)) {
		throw new Error(`cannot find framework CLI at ${cliPath}; run this script from the EduBenchmark_26 checkout or extracted kit`);
	}
}

async function buildPlan(command, values, presets) {
	ensureRepoLayout();
	const modelCtx = await resolveModelContext(values, presets);
	const thinking = resolveThinking(values, modelCtx, command === "run" || command === "resume");
	const sampling = resolveSampling(presets, values, modelCtx);
	const server = resolveServerConfig(values, presets, modelCtx, command);
	if (values.has("backend") && values.get("backend") !== "llama.cpp" && !values.has("server-props"))
		throw new Error("External deployments without /props need --server-props from prepare-deployment.mjs");
	const collectionProtocol = values.get("collection-protocol") ?? "text-collect-v2";
	if (collectionProtocol !== "text-collect-v1" && collectionProtocol !== "text-collect-v2") {
		throw new Error("--collection-protocol must be text-collect-v1 or text-collect-v2");
	}
	const isV2 = collectionProtocol === "text-collect-v2";
	const phaseBRequested = values.get("phase-b-mode");
	const idleTimeoutRequested = values.get("idle-timeout-ms");
	if (!isV2 && (phaseBRequested !== undefined || idleTimeoutRequested !== undefined)) {
		throw new Error("--phase-b-mode and --idle-timeout-ms require --collection-protocol text-collect-v2");
	}
	if (!isV2 && ["queue-timeout-ms", "first-token-timeout-ms", "backend", "thinking-control", "quantization"].some((key) => values.has(key)))
		throw new Error("Deployment controls require text-collect-v2");
	const control = isV2
		? parseThinkingControl(
				values.get("thinking-control") ??
					(modelCtx.presetKind === "non_thinking" || values.get("backend") === "openai-compatible" ? "none" : "enable_thinking"),
			)
		: null;
	if (control === "none" && thinking !== "off") throw new Error("Thinking high needs a supported control");
	const backend = isV2 ? parseBackend(values.get("backend") ?? "llama.cpp") : null;
	if (backend === "openai-compatible" && (sampling.top_k !== 0 || sampling.min_p !== 0)) throw new Error("Portable backend requires --top-k 0 --min-p 0");
	if (isV2 && server.managed && backend !== "llama.cpp") throw new Error("Use --base-url to evaluate an external backend");
	if (isV2 && modelCtx.alias !== modelCtx.id) throw new Error("--alias and --model-id must match the served model");
	let phaseBMode = null;
	let idleTimeoutMs = null;
	if (isV2) {
		phaseBMode = phaseBRequested ?? "active";
		if (!["active", "shadow", "off"].includes(phaseBMode)) {
			throw new Error("--phase-b-mode must be active, shadow or off");
		}
		idleTimeoutMs = intOption(values, "idle-timeout-ms", Math.min(15000, server.timeout_ms), 1);
		if (idleTimeoutMs > server.timeout_ms) {
			throw new Error(`--idle-timeout-ms ${idleTimeoutMs} cannot exceed --timeout-ms ${server.timeout_ms}`);
		}
	}
	const runsDir = values.get("runs-dir") ? resolve(values.get("runs-dir")) : DEFAULT_RUNS_DIR;
	let runId = values.get("run-id") ?? null;
	let split = null;
	let blind = null;
	let preflight = null;
	if (command === "run" || command === "resume") {
		if (!runId) throw new Error("Missing --run-id (required for run/resume so an interrupted run can resume)");
		split = values.get("split") ?? "test";
		if (split !== "test" && split !== "dev" && split !== "train") throw new Error("--split must be test, dev or train");
		if (runId.startsWith("preflight-")) throw new Error("formal run-id must not start with preflight-");
		blind = await resolveBlind(values, split);
	} else if (command === "preflight") {
		if (!runId) {
			const shortId = (modelCtx.presetKey ?? modelCtx.id).replace(/[^A-Za-z0-9._-]+/gu, "-");
			runId = `preflight-${shortId}-${thinking}-${Date.now()}`;
		}
		if (values.has("blind") || values.has("split")) throw new Error("Preflight is synthetic only. Omit --blind and --split.");
		const count = intOption(values, "preflight-count", isV2 ? 3 : 2, 1, 32);
		const maxTokens = intOption(values, "preflight-max-tokens", isV2 ? server.max_tokens : 2048, 1, 1000000);
		if (!isV2 && maxTokens + 1024 > server.ctx_per_slot) {
			throw new Error(`--preflight-max-tokens ${maxTokens} is too large for ctx_per_slot ${server.ctx_per_slot}`);
		}
		preflight = {
			count,
			max_tokens: maxTokens,
			prompts: isV2
				? Array.from({ length: count }, (_, i) => ["single_choice", "multiple_choice", "fill_blank"][i % 3])
				: Array.from({ length: count }, (_, i) => PREFLIGHT_PROMPTS[i % PREFLIGHT_PROMPTS.length]),
			synthetic_only: true,
			official_questions_used: false,
			gold_read: false,
		};
	}
	if (!RUN_ID.test(runId)) throw new Error("--run-id may only contain letters, digits, dot, underscore and dash");
	const runRoot = join(runsDir, runId);
	const runDir = join(runRoot, "client", `run-${runId}`);
	if (command === "preflight" && existsSync(runRoot)) throw new Error("Preflight needs an unused run-id");
	const plan = {
		schema: "qwen35-eval-kit-plan-v1",
		created_at: new Date().toISOString(),
		command,
		kit_parent: KIT_PARENT,
		pi_root: PI_ROOT,
		runs_dir: runsDir,
		run_id: runId,
		run_root: runRoot,
		run_dir: runDir,
		split,
		thinking,
		collection_protocol: collectionProtocol,
		protocol: {
			family: isV2 ? "v2" : "v1",
			run_protocol_version: isV2 ? "text-run-v3" : "text-run-v2",
			prompt_version: isV2 ? "text-free-v3" : "text-prompt-v3",
			recovery_version: isV2 ? RECOVERY_VERSION_V2 : "text-recover-v7",
			thinking_control: control,
			backend,
			quantization: values.get("quantization") ?? null,
			queue_timeout_ms: isV2 ? intOption(values, "queue-timeout-ms", Math.min(120000, server.timeout_ms), 1, server.timeout_ms) : null,
			first_token_timeout_ms: isV2 ? intOption(values, "first-token-timeout-ms", Math.min(120000, server.timeout_ms), 1, server.timeout_ms) : null,
			event_version: isV2 ? "text-stream-v1" : null,
			phase_b_mode: phaseBMode,
			idle_timeout_ms: idleTimeoutMs,
		},
		model: modelCtx,
		preset: modelCtx.preset
			? {
					key: modelCtx.presetKey,
					kind: modelCtx.presetKind,
					display_name: modelCtx.preset.display_name ?? null,
				}
			: null,
		sampling,
		blind,
		server,
		preflight,
		paths: {
			orchestrator_plan: join(runRoot, "orchestrator", "plan.json"),
			props_raw: join(runRoot, "server", "props.json"),
			props_validated: join(runRoot, "server", "server-props.json"),
			props_validation: join(runRoot, "analysis", "props-validation.json"),
			preflight_report: join(runRoot, "analysis", "preflight.json"),
			receipt: join(runRoot, "receipt", "seal-receipt.json"),
		},
	};
	if (!plan.server.managed) {
		plan.server.external_base_url = plan.server.base_url;
		plan.server.base_url = sanitizeBaseUrl(values.get("base-url"));
	}
	plan.server_args = buildServerArgs(plan);
	if (command === "run" || command === "resume") {
		plan.client_args = buildClientArgs(plan, plan.paths.props_validated, false);
	}
	return plan;
}

function sleep(ms) {
	return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function isProcessAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function isPortFree(host, port) {
	return new Promise((resolvePromise) => {
		const server = createServer();
		server.once("error", () => resolvePromise(false));
		server.once("listening", () => {
			server.close(() => resolvePromise(true));
		});
		server.listen({ host, port, exclusive: true });
	});
}

function logTail(path, lines = 20) {
	if (!existsSync(path)) return "";
	const text = readFileSync(path, "utf8");
	return text.split(/\r?\n/u).slice(-lines).join("\n");
}

function writeJson(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

async function stopServer(plan, state, reason) {
	if (!state || state.stopped) return;
	state.stopped = true;
	const pid = state.pid;
	if (!state.exited && isProcessAlive(pid)) {
		try {
			if (state.child && typeof state.child.kill === "function") state.child.kill("SIGTERM");
			else process.kill(pid, "SIGTERM");
		} catch {
			// already exited
		}
		const deadline = Date.now() + 20000;
		while (!state.exited && Date.now() < deadline) await sleep(200);
		if (!state.exited && isProcessAlive(pid)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already exited
			}
			await sleep(1000);
		}
	}
	let portClosed = false;
	for (let attempt = 0; attempt < 20; attempt++) {
		if (await isPortFree(plan.server.host, plan.server.port)) {
			portClosed = true;
			break;
		}
		await sleep(250);
	}
	writeJson(join(plan.run_root, "server", "stop.json"), {
		schemaVersion: "1.0.0",
		action: "stop",
		run_id: plan.run_id,
		pid,
		reason,
		stopped_at: new Date().toISOString(),
		process_exit: state.exitInfo ?? null,
		port_closed: portClosed,
	});
	if (!portClosed) console.error(`run-qwen35-eval: warning: port ${plan.server.port} is not free after stop`);
}

async function startManagedServer(plan, values) {
	const s = plan.server;
	const serverDir = join(plan.run_root, "server");
	mkdirSync(serverDir, { recursive: true });
	mkdirSync(join(plan.run_root, "analysis"), { recursive: true });
	mkdirSync(join(plan.run_root, "logs"), { recursive: true });
	if (!s.llama_server || !existsSync(s.llama_server) || !statSync(s.llama_server).isFile()) {
		throw new Error(`llama-server binary not found: ${s.llama_server ?? "(missing --llama-server)"}`);
	}
	if (!(await isPortFree(s.host, s.port))) {
		throw new Error(`port ${s.port} is already in use; stop your stale owned server or choose --port for this run`);
	}
	const stdoutPath = join(serverDir, "stdout.log");
	const stderrPath = join(serverDir, "stderr.log");
	const outFd = openSync(stdoutPath, "a");
	const errFd = openSync(stderrPath, "a");
	const startedAt = new Date().toISOString();
	let child;
	try {
		child = spawn(s.llama_server, plan.server_args, {
			cwd: plan.run_root,
			stdio: ["ignore", outFd, errFd],
			env: process.env,
			windowsHide: true,
		});
	} catch (error) {
		closeSync(outFd);
		closeSync(errFd);
		throw error;
	}
	closeSync(outFd);
	closeSync(errFd);
	const state = { child, pid: child.pid, exited: false, exitInfo: null, stopped: false };
	child.on("error", (error) => {
		state.exited = true;
		state.exitInfo = { error: error.message };
	});
	child.on("exit", (code, signal) => {
		state.exited = true;
		state.exitInfo = { code, signal };
	});
	await new Promise((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => rejectPromise(new Error("llama-server spawn timed out")), 10000);
		child.once("spawn", () => {
			clearTimeout(timer);
			resolvePromise();
		});
		child.once("error", (error) => {
			clearTimeout(timer);
			rejectPromise(error);
		});
	});
	const owner = {
		schemaVersion: "1.0.0",
		run_id: plan.run_id,
		run_root: plan.run_root,
		pid: state.pid,
		port: s.port,
		host: s.host,
		executable: s.llama_server,
		args: plan.server_args,
		model_path: plan.model.file,
		model_sha256: plan.model.sha256,
		started_at: startedAt,
		ctx_per_slot: s.ctx_per_slot,
		ctx_total: s.ctx_total,
		parallel: s.parallel,
		threads: s.threads,
	};
	writeJson(join(serverDir, "owner.json"), owner);
	writeJson(join(serverDir, "launch.json"), {
		schemaVersion: "1.0.0",
		action: "start",
		ok: true,
		...owner,
		command_line: [s.llama_server, ...plan.server_args].join(" "),
	});
	const deadline = Date.now() + s.server_start_timeout_ms;
	let propsText = null;
	while (Date.now() < deadline) {
		if (state.exited) {
			await stopServer(plan, state, "startup-failed");
			throw new Error(`llama-server exited during startup (${JSON.stringify(state.exitInfo)}):\n${logTail(stderrPath)}`);
		}
		try {
			const response = await fetch(`http://${s.host}:${s.port}/props`, { signal: AbortSignal.timeout(5000) });
			if (response.ok) {
				const text = await response.text();
				JSON.parse(text);
				propsText = text;
				break;
			}
		} catch {
			// server still loading; keep polling
		}
		await sleep(1000);
	}
	if (propsText === null) {
		await stopServer(plan, state, "props-timeout");
		throw new Error(`timed out waiting for /props after ${s.server_start_timeout_ms} ms:\n${logTail(stderrPath)}`);
	}
	return { state, propsText };
}

async function validateAndPersistProps(plan, propsText) {
	const props = typeof propsText === "string" ? JSON.parse(propsText) : propsText;
	const result = await validateProps({
		props,
		modelFile: plan.model.file,
		parallel: plan.server.parallel,
		maxTokens: plan.server.max_tokens,
		adaptiveBudget: plan.protocol.family === "v2",
		ctxPerSlot: plan.server.ctx_per_slot,
		backendBuild: plan.server.backend_build_override ?? undefined,
	});
	const summary = {
		ok: result.ok,
		checked_at: new Date().toISOString(),
		checks: result.checks,
		errors: result.errors,
		observed: result.observed,
	};
	writeJson(plan.paths.props_validation, summary);
	if (!result.ok) {
		throw new Error(`live /props validation failed:\n${result.errors.join("\n")}`);
	}
	if (plan.protocol.family === "v2" && result.observed.model_alias !== plan.model.id) throw new Error("server model_alias does not match model-id");
	writeFileSync(plan.paths.props_raw, `${JSON.stringify(props, null, 2)}\n`, "utf8");
	writeFileSync(plan.paths.props_validated, `${JSON.stringify(props, null, 2)}\n`, "utf8");
	plan.server.backend_build = plan.server.backend_build_override ?? result.observed.build_info;
	return { props, observed: result.observed };
}

async function prepareExternalProps(plan, opts) {
	mkdirSync(join(plan.run_root, "server"), { recursive: true });
	mkdirSync(join(plan.run_root, "analysis"), { recursive: true });
	const source = opts.values.get("server-props");
	let props;
	let rawText;
	if (source) {
		const propsPath = resolve(source);
		if (!existsSync(propsPath)) throw new Error(`server-props file not found: ${propsPath}`);
		rawText = readFileSync(propsPath, "utf8");
		props = JSON.parse(rawText);
	} else {
		props = await fetchProps(plan.server.base_url, 15000);
		rawText = `${JSON.stringify(props, null, 2)}\n`;
	}
	return validateAndPersistProps(plan, rawText);
}

function compareSavedPlan(saved, current) {
	const mismatches = [];
	const pairs = [
		["run_id", saved.run_id, current.run_id],
		["model.file", saved.model?.file, current.model.file],
		["model.sha256", saved.model?.sha256, current.model.sha256],
		["model.id", saved.model?.id, current.model.id],
		["model.version", saved.model?.version, current.model.version],
		["model.alias", saved.model?.alias, current.model.alias],
		["preset.key", saved.preset?.key ?? null, current.preset?.key ?? null],
		["blind.sha256", saved.blind?.sha256, current.blind.sha256],
		["split", saved.split, current.split],
		["thinking", saved.thinking, current.thinking],
		["collection_protocol", saved.collection_protocol ?? "text-collect-v1", current.collection_protocol],
		["protocol.family", saved.protocol?.family ?? "v1", current.protocol.family],
		["protocol.run_protocol_version", saved.protocol?.run_protocol_version ?? "text-run-v2", current.protocol.run_protocol_version],
		["protocol.prompt_version", saved.protocol?.prompt_version ?? "text-prompt-v3", current.protocol.prompt_version],
		["protocol.recovery_version", saved.protocol?.recovery_version ?? "text-recover-v7", current.protocol.recovery_version],
		["protocol.phase_b_mode", saved.protocol?.phase_b_mode ?? null, current.protocol.phase_b_mode],
		["protocol.idle_timeout_ms", saved.protocol?.idle_timeout_ms ?? null, current.protocol.idle_timeout_ms],
		...["backend", "quantization", "thinking_control", "queue_timeout_ms", "first_token_timeout_ms"].map((key) => [
			"protocol." + key,
			saved.protocol?.[key] ?? null,
			current.protocol[key],
		]),
		["server.managed", saved.server?.managed, current.server.managed],
		["server.concurrency", saved.server?.concurrency ?? saved.server?.parallel, current.server.concurrency],
		["server.parallel", saved.server?.parallel, current.server.parallel],
		["server.threads", saved.server?.threads ?? 16, current.server.threads],
		["server.ctx_per_slot", saved.server?.ctx_per_slot, current.server.ctx_per_slot],
		["server.max_tokens", saved.server?.max_tokens, current.server.max_tokens],
		["server.batch_size", saved.server?.batch_size, current.server.batch_size],
		["server.ubatch_size", saved.server?.ubatch_size, current.server.ubatch_size],
		["server.n_gpu_layers", saved.server?.n_gpu_layers, current.server.n_gpu_layers],
		["server.base_url", saved.server?.base_url, current.server.base_url],
		["server.timeout_ms", saved.server?.timeout_ms, current.server.timeout_ms],
		["server.retry_backoff_ms", saved.server?.retry_backoff_ms, current.server.retry_backoff_ms],
		["sampling.id", saved.sampling?.id, current.sampling.id],
		["sampling.temperature", saved.sampling?.temperature, current.sampling.temperature],
		["sampling.top_p", saved.sampling?.top_p, current.sampling.top_p],
		["sampling.top_k", saved.sampling?.top_k, current.sampling.top_k],
		["sampling.min_p", saved.sampling?.min_p, current.sampling.min_p],
		["sampling.presence_penalty", saved.sampling?.presence_penalty, current.sampling.presence_penalty],
	];
	for (const [name, left, right] of pairs) {
		if (left !== right) mismatches.push(`${name}: saved=${String(left)} current=${String(right)}`);
	}
	return mismatches;
}

async function runClient(plan) {
	mkdirSync(join(plan.run_root, "logs"), { recursive: true });
	const resume = existsSync(plan.run_dir);
	const args = [TEXT_CLI_ENTRY, "text-run", ...buildClientArgs(plan, plan.paths.props_validated, resume)];
	const stdoutLog = join(plan.run_root, "logs", "client.stdout.log");
	const stderrLog = join(plan.run_root, "logs", "client.stderr.log");
	appendFileSync(stdoutLog, `\n[${new Date().toISOString()}] text-run ${resume ? "resume" : "new"} run_id=${plan.run_id}\n`, "utf8");
	const child = spawn(process.execPath, args, { cwd: PI_ROOT, stdio: ["ignore", "pipe", "pipe"], env: process.env });
	let interrupted = false;
	const forward = (stream, logPath, target) => {
		stream.on("data", (chunk) => {
			appendFileSync(logPath, chunk);
			target.write(chunk);
		});
	};
	forward(child.stdout, stdoutLog, process.stdout);
	forward(child.stderr, stderrLog, process.stderr);
	const signalHandler = (signal) => {
		if (interrupted) return;
		interrupted = true;
		console.error(`run-qwen35-eval: received ${signal}; stopping client and owned server; rerun the same command/run-id to resume`);
		try {
			child.kill("SIGTERM");
		} catch {
			// already exited
		}
	};
	const onSigint = () => signalHandler("SIGINT");
	const onSigterm = () => signalHandler("SIGTERM");
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);
	const exit = await new Promise((resolvePromise) => {
		child.on("error", (error) => resolvePromise({ code: 1, signal: null, error: error.message }));
		child.on("close", (code, signal) => resolvePromise({ code: code ?? 1, signal: signal ?? null, error: null }));
	});
	process.off("SIGINT", onSigint);
	process.off("SIGTERM", onSigterm);
	return { ...exit, interrupted, resumed: resume };
}

function sealAndVerify(plan) {
	mkdirSync(dirname(plan.paths.receipt), { recursive: true });
	const sealPath = join(plan.run_dir, "seal.json");
	const needCreate = !existsSync(sealPath) || !existsSync(plan.paths.receipt);
	if (needCreate) {
		const args = [TEXT_CLI_ENTRY, "seal-run", "--run-dir", plan.run_dir];
		if (!existsSync(plan.paths.receipt)) args.push("--receipt-out", plan.paths.receipt);
		const result = spawnSync(process.execPath, args, { cwd: PI_ROOT, encoding: "utf8" });
		if (result.status !== 0) {
			throw new Error(`seal-run failed: ${(result.stdout ?? "").trim()}\n${(result.stderr ?? "").trim()}`);
		}
		if (result.stdout) process.stdout.write(result.stdout);
	}
	const verify = spawnSync(process.execPath, [VERIFY_RECEIPT_SCRIPT, "--run-dir", plan.run_dir, "--receipt", plan.paths.receipt], {
		cwd: PI_ROOT,
		encoding: "utf8",
	});
	if (verify.status !== 0) {
		throw new Error(`seal verification failed: ${(verify.stdout ?? "").trim()}\n${(verify.stderr ?? "").trim()}`);
	}
	const verification = JSON.parse((verify.stdout ?? "").trim());
	return {
		seal_path: sealPath,
		seal_sha256: sha256Hex(readFileSync(sealPath)),
		receipt_path: plan.paths.receipt,
		receipt_sha256: sha256Hex(readFileSync(plan.paths.receipt)),
		verification,
	};
}

function verifySealedRun(plan) {
	const result = spawnSync(process.execPath, [VERIFY_RECEIPT_SCRIPT, "--run-dir", plan.run_dir, "--receipt", plan.paths.receipt], {
		cwd: PI_ROOT,
		encoding: "utf8",
	});
	if (result.error) throw new Error(`seal receipt verification failed to start: ${result.error.message}`);
	const stdout = (result.stdout ?? "").trim();
	const stderr = (result.stderr ?? "").trim();
	if (result.status !== 0) {
		throw new Error(`seal receipt verification failed (exit ${String(result.status)}): ${stderr || stdout || "no output"}`);
	}
	let verification;
	try {
		verification = JSON.parse(stdout);
	} catch {
		throw new Error(`seal receipt verification returned invalid JSON: ${stdout.slice(0, 200)}`);
	}
	if (verification === null || typeof verification !== "object" || verification.ok !== true) {
		throw new Error(`seal receipt verification did not return ok:true: ${stdout.slice(0, 300)}`);
	}
	return verification;
}

async function commandRun(plan, values, command) {
	if (values.flags.has("dry-run")) {
		const output = JSON.parse(JSON.stringify(plan));
		output.dry_run = true;
		console.log(JSON.stringify(output, null, 2));
		return;
	}
	const planPath = plan.paths.orchestrator_plan;
	const sealPath = join(plan.run_dir, "seal.json");
	const receiptExists = existsSync(plan.paths.receipt);
	const sealExists = existsSync(sealPath);
	if (sealExists || receiptExists) {
		if (!sealExists) {
			throw new Error(`cannot repeat sealed run ${plan.run_id}: seal.json is missing while receipt exists: ${plan.paths.receipt}`);
		}
		if (!receiptExists) {
			throw new Error(`cannot repeat sealed run ${plan.run_id}: receipt is missing: ${plan.paths.receipt}`);
		}
		if (!existsSync(planPath)) {
			throw new Error(`cannot repeat sealed run ${plan.run_id}: saved plan is missing: ${planPath}`);
		}
		const prior = readJson(planPath);
		const mismatches = compareSavedPlan(prior, plan);
		if (mismatches.length > 0) {
			throw new Error(`cannot repeat sealed run ${plan.run_id} with a different plan:\n${mismatches.join("\n")}`);
		}
		const verification = verifySealedRun(plan);
		let sealed;
		try {
			sealed = readJson(sealPath);
		} catch (error) {
			throw new Error(`cannot read sealed run ${plan.run_id} seal.json: ${error.message}`);
		}
		const sealedMismatches = [];
		const identityPairs = [
			["seal.run_id", sealed.run_id, plan.run_id],
			["seal.split", sealed.split, plan.split],
			["seal.model_sha256", sealed.model_sha256, plan.model.sha256],
			["seal.dataset_sha256", sealed.dataset_sha256, plan.blind.sha256],
			["verification.run_id", verification.run_id, plan.run_id],
			["verification.split", verification.split, plan.split],
			["verification.model_sha256", verification.model_sha256, plan.model.sha256],
			["verification.seal_sha256", verification.seal_sha256, sha256Hex(readFileSync(sealPath))],
		];
		for (const [name, left, right] of identityPairs) {
			if (left !== right) sealedMismatches.push(`${name}: sealed=${String(left)} current=${String(right)}`);
		}
		if (sealedMismatches.length > 0) {
			throw new Error(`sealed run ${plan.run_id} does not match the current plan:\n${sealedMismatches.join("\n")}`);
		}
		console.log(
			JSON.stringify(
				{
					ok: true,
					already_sealed: true,
					run_id: plan.run_id,
					run_dir: plan.run_dir,
					split: plan.split,
					thinking: plan.thinking,
					collection_protocol: plan.collection_protocol,
					phase_b_mode: plan.protocol.phase_b_mode,
					model_sha256: plan.model.sha256,
					blind_sha256: plan.blind.sha256,
					verification,
				},
				null,
				2,
			),
		);
		return;
	}
	const prior = existsSync(planPath) ? readJson(planPath) : null;
	const clientDirExists = existsSync(plan.run_dir);
	if (prior === null && (command === "resume" || clientDirExists)) {
		throw new Error(
			`cannot resume run ${plan.run_id}: saved plan is missing: ${planPath}; refusing to rebuild a plan${
				clientDirExists ? ` for existing client directory ${plan.run_dir}` : ""
			}`,
		);
	}
	if (prior) {
		const mismatches = compareSavedPlan(prior, plan);
		if (mismatches.length > 0) {
			throw new Error(`cannot resume run ${plan.run_id} with a different plan:\n${mismatches.join("\n")}`);
		}
	}
	mkdirSync(join(plan.run_root, "server"), { recursive: true });
	mkdirSync(join(plan.run_root, "logs"), { recursive: true });
	mkdirSync(join(plan.run_root, "analysis"), { recursive: true });
	mkdirSync(join(plan.run_root, "receipt"), { recursive: true });
	mkdirSync(join(plan.run_root, "orchestrator"), { recursive: true });
	let serverState = null;
	try {
		if (plan.server.managed) {
			const started = await startManagedServer(plan, values);
			serverState = started.state;
			await validateAndPersistProps(plan, started.propsText);
		} else {
			await prepareExternalProps(plan, values);
		}
		if (prior && prior.server?.backend_build && plan.server.backend_build && prior.server.backend_build !== plan.server.backend_build) {
			throw new Error(`cannot resume run ${plan.run_id}: backend build changed (saved=${prior.server.backend_build} current=${plan.server.backend_build})`);
		}
		plan.client_args = buildClientArgs(plan, plan.paths.props_validated, clientDirExists);
		if (values.flags.has("warmup") && plan.protocol.family === "v2" && plan.split !== "test" && !clientDirExists) {
			const report = await streamingPreflight(plan);
			writeJson(plan.paths.preflight_report, report);
		}
		const planToWrite = { ...plan, created_at: prior?.created_at ?? plan.created_at, updated_at: new Date().toISOString(), command };
		writeJson(planPath, planToWrite);
		const clientResult = await runClient(plan);
		if (serverState) {
			await stopServer(plan, serverState, clientResult.interrupted ? "run-interrupted" : clientResult.code === 0 ? "run-finished" : "run-failed");
			serverState = null;
		}
		if (clientResult.interrupted) {
			console.error(`run interrupted; run directory preserved for resume: ${plan.run_id}`);
			process.exitCode = 130;
			return;
		}
		if (clientResult.code !== 0) {
			throw new Error(
				`text-run failed with exit ${clientResult.code}${clientResult.signal ? ` signal ${clientResult.signal}` : ""}; logs: ${join(plan.run_root, "logs")}; rerun the same command to resume`,
			);
		}
		let sealed = null;
		if (!values.flags.has("no-seal")) sealed = sealAndVerify(plan);
		console.log(
			JSON.stringify(
				{
					ok: true,
					run_id: plan.run_id,
					run_dir: plan.run_dir,
					split: plan.split,
					thinking: plan.thinking,
					collection_protocol: plan.collection_protocol,
					phase_b_mode: plan.protocol.phase_b_mode,
					threads: plan.server.threads,
					model_sha256: plan.model.sha256,
					blind_sha256: plan.blind.sha256,
					server_stopped: plan.server.managed,
					sealed: sealed !== null,
					seal_sha256: sealed?.seal_sha256 ?? null,
					receipt_path: sealed?.receipt_path ?? null,
					receipt_sha256: sealed?.receipt_sha256 ?? null,
					next_step:
						"Offline only: run text-cli-entry.mjs score --run-dir <run_dir> --gold <local-gold.json> --out-dir <predictions-dir>. Never pass gold to inference.",
				},
				null,
				2,
			),
		);
	} catch (error) {
		if (serverState) {
			await stopServer(plan, serverState, "run-failed").catch(() => {});
		}
		throw error;
	}
}

function percentile(sortedValues, fraction) {
	if (sortedValues.length === 0) return null;
	const index = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(sortedValues.length * fraction) - 1));
	return sortedValues[index];
}

async function postSyntheticRequest(plan, prompt, index, maxTokens) {
	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), plan.server.timeout_ms);
	const s = plan.server;
	const sampling = plan.sampling;
	const body = {
		model: plan.model.alias,
		messages: [
			{ role: "system", content: "你是测试助手。只输出简短答案，不要解释。" },
			{ role: "user", content: prompt },
		],
		temperature: sampling.temperature,
		top_p: sampling.top_p,
		top_k: sampling.top_k,
		min_p: sampling.min_p,
		presence_penalty: sampling.presence_penalty,
		max_tokens: maxTokens,
		seed: (0x9e3779b9 ^ Math.imul(index + 1, 2654435761)) >>> 0,
		stream: false,
		chat_template_kwargs: { enable_thinking: plan.thinking === "high" },
		tools: [SUBMIT_ANSWER_TOOL],
		tool_choice: "auto",
	};
	try {
		const response = await fetch(`${s.base_url}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: controller.signal,
		});
		const text = await response.text();
		let json = null;
		try {
			json = JSON.parse(text);
		} catch {
			json = null;
		}
		if (!response.ok || json === null || typeof json !== "object") {
			return { ok: false, index, status: response.status, latency_ms: Date.now() - started, error: `HTTP ${response.status} or non-completion JSON` };
		}
		const choice = Array.isArray(json.choices) ? json.choices[0] : null;
		const message = choice !== null && typeof choice === "object" ? choice.message : null;
		if (message === null || typeof message !== "object") {
			return { ok: false, index, status: response.status, latency_ms: Date.now() - started, error: "missing choices[0].message" };
		}
		const finishReason = typeof choice.finish_reason === "string" ? choice.finish_reason : null;
		const usage = json.usage ?? null;
		const promptTokens = usage !== null && typeof usage === "object" ? usage.prompt_tokens : undefined;
		const completionTokens = usage !== null && typeof usage === "object" ? usage.completion_tokens : undefined;
		const totalTokens = usage !== null && typeof usage === "object" ? usage.total_tokens : undefined;
		const usageValid =
			Number.isInteger(promptTokens) &&
			promptTokens >= 0 &&
			Number.isInteger(completionTokens) &&
			completionTokens > 0 &&
			(totalTokens === undefined || (Number.isInteger(totalTokens) && totalTokens >= 0));
		const content = typeof message.content === "string" ? message.content : "";
		const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : "";
		let validToolCall = false;
		if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
			for (const call of message.tool_calls) {
				const fn = call !== null && typeof call === "object" ? call.function : null;
				if (fn === null || typeof fn !== "object" || fn.name !== "submit_answer" || typeof fn.arguments !== "string") continue;
				try {
					const args = JSON.parse(fn.arguments);
					if (
						args !== null &&
						typeof args === "object" &&
						Array.isArray(args.prediction) &&
						args.prediction.length > 0 &&
						args.prediction.every((item) => typeof item === "string" && item.trim().length > 0)
					) {
						validToolCall = true;
						break;
					}
				} catch {
					// malformed tool arguments are not valid evidence
				}
			}
		}
		const contentOk = content.trim().length > 0;
		const reasoningOk = reasoning.trim().length > 0;
		const finishOk = finishReason === "stop" || (finishReason === "tool_calls" && validToolCall);
		const evidence = contentOk
			? "visible_content"
			: validToolCall
				? "submit_answer_tool_call"
				: reasoningOk && plan.thinking === "high"
					? "controlled_reasoning"
					: null;
		const errors = [];
		if (!finishOk) errors.push(`finish_reason=${String(finishReason)} (must be stop or valid tool_calls; length is rejected)`);
		if (!usageValid) errors.push("missing or invalid usage");
		if (evidence === null) errors.push("no non-empty visible content, valid submit_answer tool call or controlled reasoning evidence");
		return {
			ok: errors.length === 0,
			index,
			status: response.status,
			latency_ms: Date.now() - started,
			finish_reason: finishReason,
			content_chars: content.length,
			reasoning_chars: reasoning.length,
			valid_tool_call: validToolCall,
			evidence,
			usage_valid: usageValid,
			error: errors.length > 0 ? errors.join("; ") : null,
		};
	} catch (error) {
		return {
			ok: false,
			index,
			status: null,
			latency_ms: Date.now() - started,
			error: error?.name === "AbortError" ? "timeout" : String(error?.message ?? error),
		};
	} finally {
		clearTimeout(timer);
	}
}

async function runPool(items, limit, worker) {
	const results = new Array(items.length);
	let next = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const current = next++;
			results[current] = await worker(items[current], current);
		}
	});
	await Promise.all(runners);
	return results;
}

async function streamingPreflight(plan) {
	const { server: s, protocol: p } = plan;
	const inference = inferenceRuntime(s.timeout_ms, {
		backend: p.backend,
		quantization: p.quantization,
		context_window: s.ctx_per_slot,
		server_slots: s.parallel,
		thinking_control: p.thinking_control,
		queue_timeout_ms: p.queue_timeout_ms,
		first_token_timeout_ms: p.first_token_timeout_ms,
	});
	const report = await probeStreaming({
		model_id: plan.model.id,
		thinking: plan.thinking,
		inference,
		baseUrl: s.base_url,
		apiKey: process.env.LLAMA_API_KEY?.trim() || null,
		phaseBMode: p.phase_b_mode,
		idleTimeoutMs: p.idle_timeout_ms,
		timeoutMs: s.timeout_ms,
		count: plan.preflight?.count ?? 1,
		decoding: { ...plan.sampling, max_tokens: plan.preflight?.max_tokens ?? s.max_tokens, seed_mode: "sha256-id-v1" },
	});
	return {
		schema: "edubench-stream-preflight-v2",
		ok: true,
		synthetic_only: true,
		run_id: plan.run_id,
		model_sha256: plan.model.sha256,
		backend_build: s.backend_build,
		...report,
	};
}

async function commandPreflight(plan, values) {
	if (values.flags.has("dry-run")) {
		const output = JSON.parse(JSON.stringify(plan));
		output.dry_run = true;
		console.log(JSON.stringify(output, null, 2));
		return;
	}
	mkdirSync(join(plan.run_root, "server"), { recursive: true });
	mkdirSync(join(plan.run_root, "logs"), { recursive: true });
	mkdirSync(join(plan.run_root, "analysis"), { recursive: true });
	mkdirSync(join(plan.run_root, "orchestrator"), { recursive: true });
	let serverState = null;
	const external = !plan.server.managed;
	try {
		if (plan.server.managed) {
			const started = await startManagedServer(plan, values);
			serverState = started.state;
			await validateAndPersistProps(plan, started.propsText);
		} else {
			await prepareExternalProps(plan, values);
		}
		writeJson(plan.paths.orchestrator_plan, { ...plan, updated_at: new Date().toISOString() });
		if (plan.protocol.family === "v2") {
			const report = await streamingPreflight(plan);
			if (serverState) {
				await stopServer(plan, serverState, "preflight-finished");
				serverState = null;
			}
			report.server_stopped = plan.server.managed;
			report.port_closed = plan.server.managed ? await isPortFree(plan.server.host, plan.server.port) : null;
			writeJson(plan.paths.preflight_report, report);
			console.log(JSON.stringify(report, null, 2));
			return;
		}
		const count = plan.preflight.count;
		const prompts = plan.preflight.prompts;
		const concurrency = Math.min(plan.server.parallel, count);
		const started = Date.now();
		const results = await runPool(prompts, concurrency, (prompt, index) => postSyntheticRequest(plan, prompt, index, plan.preflight.max_tokens));
		const finishedAt = Date.now();
		const successes = results.filter((item) => item.ok);
		const failures = results.filter((item) => !item.ok);
		const latencies = successes.map((item) => item.latency_ms).sort((a, b) => a - b);
		const finishCounts = {};
		for (const item of successes) {
			const key = item.finish_reason ?? "unknown";
			finishCounts[key] = (finishCounts[key] ?? 0) + 1;
		}
		const contentNonempty = successes.filter((item) => item.content_chars > 0).length;
		const reasoningNonempty = successes.filter((item) => item.reasoning_chars > 0).length;
		const validToolCalls = successes.filter((item) => item.valid_tool_call).length;
		const highReasoningOk = plan.thinking !== "high" || reasoningNonempty > 0;
		const ok = failures.length === 0 && successes.length === count && highReasoningOk;
		if (serverState) {
			await stopServer(plan, serverState, "preflight-finished");
			serverState = null;
		}
		const portClosed = plan.server.managed ? await isPortFree(plan.server.host, plan.server.port) : null;
		const report = {
			schema: "qwen35-eval-preflight-v1",
			ok,
			synthetic_only: true,
			official_questions_used: false,
			gold_read: false,
			run_id: plan.run_id,
			created_at: new Date().toISOString(),
			preset: plan.preset,
			thinking: plan.thinking,
			sent_enable_thinking: plan.thinking === "high",
			model: {
				id: plan.model.id,
				alias: plan.model.alias,
				basename: plan.model.basename,
				sha256: plan.model.sha256,
				bytes: plan.model.bytes,
			},
			server: {
				managed: plan.server.managed,
				host: plan.server.host,
				port: plan.server.port,
				base_url: plan.server.base_url,
				parallel: plan.server.parallel,
				ctx_per_slot: plan.server.ctx_per_slot,
				ctx_total: plan.server.ctx_total,
				max_tokens_budget: plan.server.max_tokens,
				backend_build: plan.server.backend_build,
			},
			sampling: plan.sampling,
			preflight: {
				count,
				max_tokens_per_request: plan.preflight.max_tokens,
				concurrency,
				prompts_sent: count,
			},
			requests: results.length,
			successes: successes.length,
			failures: failures.length,
			content_nonempty_responses: contentNonempty,
			reasoning_nonempty_responses: reasoningNonempty,
			valid_tool_call_responses: validToolCalls,
			high_requires_reasoning_evidence: plan.thinking === "high",
			finish_reason_counts: finishCounts,
			latency_ms: {
				p50: percentile(latencies, 0.5),
				p95: percentile(latencies, 0.95),
				max: latencies.at(-1) ?? null,
			},
			elapsed_seconds: Number(((finishedAt - started) / 1000).toFixed(3)),
			server_stopped: plan.server.managed,
			port_closed: portClosed,
			external_server: external,
			errors: failures.map((item) => ({ index: item.index, error: item.error ?? "unknown" })),
			results: results.map((item) => ({ ...item, evidence: item.evidence ?? null })),
			note:
				plan.thinking === "high"
					? "Synthetic High preflight: every response must finish normally with non-empty evidence and at least one response must carry separated reasoning_content."
					: "Synthetic non-thinking/Off preflight: confirms the server accepts the request (including the extra chat_template_kwargs.enable_thinking=false field), returns visible content/tool-call evidence with valid usage and does not truncate.",
		};
		writeJson(plan.paths.preflight_report, report);
		console.log(JSON.stringify(report, null, 2));
		if (!ok) {
			throw new Error(
				`preflight failed: successes=${successes.length}/${count} failures=${failures.length} reasoning_nonempty=${reasoningNonempty} high_requires_reasoning=${plan.thinking === "high"}`,
			);
		}
		console.log(`preflight_ok=true report=${plan.paths.preflight_report}`);
	} catch (error) {
		if (serverState) await stopServer(plan, serverState, "preflight-failed").catch(() => {});
		if (plan.protocol.family === "v2") writeJson(plan.paths.preflight_report, { ok: false, synthetic_only: true, error: error.message });
		throw error;
	}
}

function commandSeal(values) {
	const runId = values.get("run-id");
	if (!runId) throw new Error("Missing --run-id");
	if (!RUN_ID.test(runId)) throw new Error("--run-id may only contain letters, digits, dot, underscore and dash");
	const runsDir = values.get("runs-dir") ? resolve(values.get("runs-dir")) : DEFAULT_RUNS_DIR;
	const runRoot = join(runsDir, runId);
	const runDir = join(runRoot, "client", `run-${runId}`);
	if (!existsSync(join(runDir, "protocol.json"))) throw new Error(`run directory not found: ${runDir}`);
	const plan = {
		run_id: runId,
		run_root: runRoot,
		run_dir: runDir,
		paths: { receipt: join(runRoot, "receipt", "seal-receipt.json") },
	};
	const sealed = sealAndVerify(plan);
	console.log(
		JSON.stringify(
			{
				ok: true,
				run_id: runId,
				run_dir: runDir,
				seal_sha256: sealed.seal_sha256,
				receipt_path: sealed.receipt_path,
				receipt_sha256: sealed.receipt_sha256,
				verification: sealed.verification,
			},
			null,
			2,
		),
	);
}

function commandStatus(values) {
	const runId = values.get("run-id");
	if (!runId) throw new Error("Missing --run-id");
	const runsDir = values.get("runs-dir") ? resolve(values.get("runs-dir")) : DEFAULT_RUNS_DIR;
	const runRoot = join(runsDir, runId);
	const runDir = join(runRoot, "client", `run-${runId}`);
	const ownerPath = join(runRoot, "server", "owner.json");
	const owner = existsSync(ownerPath) ? readJson(ownerPath) : null;
	console.log(
		JSON.stringify(
			{
				run_id: runId,
				run_root: runRoot,
				run_dir: runDir,
				run_dir_exists: existsSync(runDir),
				sealed: existsSync(join(runDir, "seal.json")),
				receipt_exists: existsSync(join(runRoot, "receipt", "seal-receipt.json")),
				preflight_report_exists: existsSync(join(runRoot, "analysis", "preflight.json")),
				server_pid: owner?.pid ?? null,
				server_pid_alive: owner?.pid ? isProcessAlive(owner.pid) : false,
			},
			null,
			2,
		),
	);
}

function readProcessCmdline(pid) {
	if (process.platform === "linux") {
		try {
			return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
		} catch {
			return null;
		}
	}
	if (process.platform === "win32") {
		const probe = spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], {
			encoding: "utf8",
		});
		return probe.status === 0 ? probe.stdout.trim() : null;
	}
	const probe = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
	return probe.status === 0 ? probe.stdout.trim() : null;
}

async function commandStopServer(values) {
	const runId = values.get("run-id");
	if (!runId) throw new Error("Missing --run-id");
	const runsDir = values.get("runs-dir") ? resolve(values.get("runs-dir")) : DEFAULT_RUNS_DIR;
	const runRoot = join(runsDir, runId);
	const ownerPath = join(runRoot, "server", "owner.json");
	if (!existsSync(ownerPath)) {
		console.log(JSON.stringify({ ok: true, stopped: false, reason: "no owner.json for run (nothing to stop)", run_id: runId }, null, 2));
		return;
	}
	const owner = readJson(ownerPath);
	const pid = owner.pid;
	if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("owner.json has invalid pid");
	if (!isProcessAlive(pid)) {
		const portFree = await isPortFree(owner.host, owner.port);
		console.log(JSON.stringify({ ok: true, stopped: false, reason: "owned pid is not running", pid, port_free: portFree }, null, 2));
		return;
	}
	const cmdline = readProcessCmdline(pid);
	const executableBase = basename(owner.executable ?? "llama-server");
	if (!cmdline || (!cmdline.includes("llama-server") && !cmdline.includes(executableBase)) || !cmdline.includes(String(owner.port))) {
		throw new Error(`refusing to stop pid ${pid}: command line does not match owned llama-server on port ${owner.port}`);
	}
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		// already exited
	}
	const deadline = Date.now() + 20000;
	while (isProcessAlive(pid) && Date.now() < deadline) await sleep(200);
	if (isProcessAlive(pid)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already exited
		}
		await sleep(1000);
	}
	let portClosed = false;
	for (let attempt = 0; attempt < 20; attempt++) {
		if (await isPortFree(owner.host, owner.port)) {
			portClosed = true;
			break;
		}
		await sleep(250);
	}
	writeJson(join(runRoot, "server", "stop.json"), {
		schemaVersion: "1.0.0",
		action: "stop-from-disk",
		run_id: runId,
		pid,
		reason: "stop-server command",
		stopped_at: new Date().toISOString(),
		port_closed: portClosed,
	});
	console.log(JSON.stringify({ ok: true, stopped: true, pid, port_closed: portClosed }, null, 2));
}

async function main() {
	const opts = parseCli(process.argv.slice(2));
	const { command, values, flags } = opts;
	if (values.has("run-id") && !RUN_ID.test(values.get("run-id"))) throw new Error("Invalid --run-id");
	if (flags.has("help") || command === "help") {
		printHelp();
		return;
	}
	if (command === "status") {
		commandStatus(values);
		return;
	}
	if (command === "stop-server") {
		await commandStopServer(values);
		return;
	}
	if (command === "seal") {
		commandSeal(values);
		return;
	}
	const presets = loadPresets();
	const plan = await buildPlan(command, values, presets);
	if (command === "preflight") {
		await commandPreflight(plan, opts);
		return;
	}
	await commandRun(plan, opts, command);
}

main().catch((error) => {
	fail(error?.stack ?? String(error));
});
