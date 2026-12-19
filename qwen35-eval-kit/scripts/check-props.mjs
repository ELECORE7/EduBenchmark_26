// Validate a live (or dumped) llama.cpp /props payload and export a checked server-props JSON file.
// Uses the repository's own strict allowlist sanitizer so the exported file is accepted verbatim by
// `text-run --server-props`. Works on Windows and Linux with Node.js >= 22.19 (TypeScript type stripping).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
const PROPS_CONFIG_PATH = resolve(SCRIPT_DIR, "..", "..", "pi-1.6.0", "packages", "edubench", "src", "text-eval", "config.ts");
const SHA256_HEX = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_TOKENS = 12288;
const DEFAULT_RESERVE_TOKENS = 4096;

export async function loadPropsSanitizer() {
	if (!existsSync(PROPS_CONFIG_PATH)) {
		throw new Error(`cannot find framework config.ts at ${PROPS_CONFIG_PATH}; run this script inside the EduBenchmark_26 repository or extracted kit`);
	}
	return import(pathToFileURL(PROPS_CONFIG_PATH).href);
}

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function basenameBoth(value) {
	return (
		String(value ?? "")
			.split(/[\\/]/u)
			.at(-1) ?? ""
	);
}

function safeString(value, max = 80) {
	return typeof value === "string" && value.length <= max ? value : null;
}

/**
 * Validates a raw /props object against the framework allowlist and formal-test rules.
 * Returns a summary with checks/errors; never echoes chat templates or answer-like values.
 */
export async function validateProps(input) {
	const {
		props,
		modelFile,
		parallel,
		maxTokens = DEFAULT_MAX_TOKENS,
		ctxPerSlot,
		backendBuild,
		chatTemplateSha256,
		reserveTokens = DEFAULT_RESERVE_TOKENS,
		adaptiveBudget = false,
	} = input;
	if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error("maxTokens must be a positive integer");
	if (!Number.isSafeInteger(reserveTokens) || reserveTokens < 1) throw new Error("reserveTokens must be a positive integer");
	if (parallel !== undefined && parallel !== null && (!Number.isSafeInteger(parallel) || parallel < 1)) {
		throw new Error("parallel must be a positive integer");
	}
	if (ctxPerSlot !== undefined && ctxPerSlot !== null && (!Number.isSafeInteger(ctxPerSlot) || ctxPerSlot < 1)) {
		throw new Error("ctxPerSlot must be a positive integer");
	}
	const checks = {};
	const errors = [];
	const check = (name, ok, detail, optional = false) => {
		checks[name] = { ok: optional ? null : Boolean(ok), detail: detail ?? null };
		if (!optional && !ok) errors.push(`${name}: ${detail ?? "failed"}`);
	};

	const { sanitizeServerProps, serverPropsIdentitySha256 } = await loadPropsSanitizer();
	let sanitized = null;
	let schemaError = null;
	try {
		sanitized = sanitizeServerProps(props);
	} catch (error) {
		schemaError = error instanceof Error ? error.message : String(error);
	}
	check("props_schema_valid", sanitized !== null, schemaError ?? "strict allowlist sanitizer accepted /props");
	if (sanitized === null) {
		return { ok: false, checks, errors, observed: null, sanitized: null, stable_identity_sha256: null };
	}

	const generation = isPlainObject(sanitized.default_generation_settings) ? sanitized.default_generation_settings : null;
	const nCtx = generation?.n_ctx;
	const params = isPlainObject(generation?.params) ? generation.params : {};
	const modelFileFromProps = typeof sanitized.model_file === "string" ? sanitized.model_file : null;
	const modelAlias = safeString(sanitized.model_alias, 128);
	const buildInfo = safeString(sanitized.build_info, 128);
	const totalSlots = sanitized.total_slots;
	const modalities = isPlainObject(sanitized.modalities) ? sanitized.modalities : null;
	const templateSha =
		typeof sanitized.chat_template_sha256 === "string" && SHA256_HEX.test(sanitized.chat_template_sha256) ? sanitized.chat_template_sha256 : null;
	const templateChars = sanitized.chat_template_chars;

	check("model_path_present", modelFileFromProps !== null, modelFileFromProps ?? "model_path missing or basename invalid");
	if (modelFile) {
		const expected = basename(resolve(modelFile));
		const matches = process.platform === "win32" ? (modelFileFromProps ?? "").toLowerCase() === expected.toLowerCase() : modelFileFromProps === expected;
		check("model_file_match", matches, `props model_file=${modelFileFromProps ?? "null"} expected=${expected}`);
	} else {
		checks.model_file_match = { ok: null, detail: "not checked (no --model-file)" };
	}
	check("model_alias_present", modelAlias !== null && modelAlias.length > 0, modelAlias ?? "model_alias missing");
	check("build_info_present", buildInfo !== null && buildInfo.length > 0, buildInfo ?? "build_info missing");
	if (backendBuild !== undefined && backendBuild !== null && backendBuild !== "") {
		check("build_info_match", buildInfo === backendBuild, `props build_info=${buildInfo ?? "null"} expected=${backendBuild}`);
	} else {
		checks.build_info_match = { ok: null, detail: "not checked (no --backend-build)" };
	}
	check("modalities_vision_false", modalities?.vision === false, `modalities.vision=${String(modalities?.vision)} (must be false; never pass --mmproj)`);
	check("total_slots_present", Number.isSafeInteger(totalSlots) && totalSlots > 0, `total_slots=${String(totalSlots)}`);
	if (parallel !== undefined && parallel !== null) {
		check("total_slots_match", totalSlots === parallel, `total_slots=${String(totalSlots)} expected=${parallel}`);
	} else {
		checks.total_slots_match = { ok: null, detail: "not checked (no --parallel)" };
	}
	check("n_ctx_present", Number.isSafeInteger(nCtx) && nCtx > 0, `n_ctx=${String(nCtx)}`);
	check(
		"n_ctx_min_reserve",
		Number.isSafeInteger(nCtx) && (adaptiveBudget ? nCtx >= 2 : nCtx >= maxTokens + reserveTokens),
		adaptiveBudget
			? "v2 measures prompt cost per request"
			: `n_ctx=${String(nCtx)} must be >= max_tokens(${maxTokens}) + reserve(${reserveTokens}) = ${maxTokens + reserveTokens}`,
	);
	if (ctxPerSlot !== undefined && ctxPerSlot !== null) {
		check("n_ctx_match", nCtx === ctxPerSlot, `n_ctx=${String(nCtx)} expected=${ctxPerSlot}`);
	} else {
		checks.n_ctx_match = { ok: null, detail: "not checked (no --ctx-per-slot)" };
	}
	check(
		"chat_template_present",
		templateSha !== null && Number.isSafeInteger(templateChars) && templateChars > 0,
		templateSha ? `chat_template_sha256=${templateSha} chars=${String(templateChars)}` : "chat_template missing",
	);
	if (chatTemplateSha256 !== undefined && chatTemplateSha256 !== null && chatTemplateSha256 !== "") {
		check("chat_template_sha256_match", templateSha === chatTemplateSha256, `props=${templateSha ?? "null"} expected=${chatTemplateSha256}`);
	} else {
		checks.chat_template_sha256_match = { ok: null, detail: "not checked (no --chat-template-sha256)" };
	}

	let stableIdentity = null;
	try {
		stableIdentity = serverPropsIdentitySha256(sanitized);
	} catch (error) {
		errors.push(`stable_identity_failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	const observed = {
		model_file: modelFileFromProps,
		model_alias: modelAlias,
		model_ftype: safeString(sanitized.model_ftype, 64),
		build_info: buildInfo,
		total_slots: Number.isSafeInteger(totalSlots) ? totalSlots : null,
		n_ctx: Number.isSafeInteger(nCtx) ? nCtx : null,
		vision: typeof modalities?.vision === "boolean" ? modalities.vision : null,
		chat_template_sha256: templateSha,
		chat_template_chars: Number.isSafeInteger(templateChars) ? templateChars : null,
		stable_identity_sha256: stableIdentity,
		default_sampling: {
			temperature: typeof params.temperature === "number" ? params.temperature : null,
			top_p: typeof params.top_p === "number" ? params.top_p : null,
			top_k: typeof params.top_k === "number" ? params.top_k : null,
			min_p: typeof params.min_p === "number" ? params.min_p : null,
			presence_penalty: typeof params.presence_penalty === "number" ? params.presence_penalty : null,
			frequency_penalty: typeof params.frequency_penalty === "number" ? params.frequency_penalty : null,
			repeat_penalty: typeof params.repeat_penalty === "number" ? params.repeat_penalty : null,
			repeat_last_n: typeof params.repeat_last_n === "number" ? params.repeat_last_n : null,
			samplers: Array.isArray(params.samplers) && params.samplers.length <= 32 ? params.samplers : null,
		},
	};
	return { ok: errors.length === 0, checks, errors, observed, sanitized, stable_identity_sha256: stableIdentity };
}

export async function fetchProps(urlInput, timeoutMs = 10000) {
	const raw = String(urlInput ?? "").trim();
	if (!raw) throw new Error("Missing --url");
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error("--url must be a valid http(s) URL such as http://127.0.0.1:19301");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("--url must use http or https");
	parsed.username = "";
	parsed.password = "";
	parsed.search = "";
	parsed.hash = "";
	let base = parsed.href.replace(/\/+$/u, "");
	if (base.endsWith("/v1")) base = base.slice(0, -3);
	const propsUrl = `${base}/props`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(propsUrl, { method: "GET", signal: controller.signal, redirect: "error" });
		const text = await response.text();
		if (!response.ok) throw new Error(`GET ${propsUrl} failed with HTTP ${response.status}`);
		let value;
		try {
			value = JSON.parse(text);
		} catch {
			throw new Error("GET /props did not return valid JSON");
		}
		if (!isPlainObject(value)) throw new Error("GET /props did not return a JSON object");
		return value;
	} catch (error) {
		if (error?.name === "AbortError") throw new Error(`GET ${propsUrl} timed out after ${timeoutMs} ms`);
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

function parseCli(argv) {
	const values = new Map();
	const flags = new Set();
	const valueFlags = new Set([
		"url",
		"props",
		"out",
		"model-file",
		"parallel",
		"max-tokens",
		"reserve-tokens",
		"ctx-per-slot",
		"backend-build",
		"chat-template-sha256",
		"timeout-ms",
	]);
	const booleanFlags = new Set(["help"]);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (!arg.startsWith("--")) throw new Error(`unexpected positional argument: ${arg}`);
		const key = arg.slice(2);
		if (booleanFlags.has(key)) {
			flags.add(key);
			continue;
		}
		if (!valueFlags.has(key)) throw new Error(`unknown option --${key}`);
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) throw new Error(`--${key} requires a value`);
		values.set(key, value);
		index++;
	}
	return { values, flags };
}

function parseIntegerOption(value, name, min = 1, max = Number.MAX_SAFE_INTEGER) {
	if (value === undefined) return undefined;
	if (!/^\d+$/.test(value)) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
	return parsed;
}

function printHelp() {
	console.log(`Usage: node qwen35-eval-kit/scripts/check-props.mjs (--url <http://127.0.0.1:19301> | --props <props.json>) [options]

Validates a llama.cpp /props payload with the framework's strict allowlist and exports the
validated file for text-run --server-props (default out: server-props.json).

Options:
  --url <url>                     Fetch /props from a live llama-server (http://host:port or .../v1)
  --props <file>                  Read a previously dumped /props JSON instead of fetching
  --out <file>                    Output validated server-props JSON (default: server-props.json)
  --model-file <gguf>             Expected model basename (must equal model_path basename in /props)
  --parallel <n>                  Expected total_slots (must equal /props total_slots)
  --max-tokens <n>                Budget used for n_ctx >= max_tokens + 4096 (default: 12288)
  --reserve-tokens <n>            Prompt reserve tokens (default: 4096; keep the framework value)
  --ctx-per-slot <n>              Expected per-slot n_ctx (must equal /props default_generation_settings.n_ctx)
  --backend-build <text>          Expected build_info (must equal /props build_info)
  --chat-template-sha256 <hex>    Expected chat template SHA-256
  --timeout-ms <n>                /props fetch timeout (default: 10000)
`);
}

async function main() {
	const { values, flags } = parseCli(process.argv.slice(2));
	if (flags.has("help")) {
		printHelp();
		return;
	}
	const hasUrl = values.has("url");
	const hasProps = values.has("props");
	if (hasUrl === hasProps) throw new Error("provide exactly one of --url or --props");
	const maxTokens = parseIntegerOption(values.get("max-tokens"), "max-tokens", 1) ?? DEFAULT_MAX_TOKENS;
	const reserveTokens = parseIntegerOption(values.get("reserve-tokens"), "reserve-tokens", 1) ?? DEFAULT_RESERVE_TOKENS;
	const parallel = parseIntegerOption(values.get("parallel"), "parallel", 1);
	const ctxPerSlot = parseIntegerOption(values.get("ctx-per-slot"), "ctx-per-slot", 1);
	const timeoutMs = parseIntegerOption(values.get("timeout-ms"), "timeout-ms", 100) ?? 10000;
	const props = hasUrl ? await fetchProps(values.get("url"), timeoutMs) : JSON.parse(readFileSync(resolve(values.get("props")), "utf8"));
	const result = await validateProps({
		props,
		modelFile: values.get("model-file"),
		parallel,
		maxTokens,
		ctxPerSlot,
		backendBuild: values.get("backend-build"),
		chatTemplateSha256: values.get("chat-template-sha256"),
		reserveTokens,
	});
	const outPath = resolve(values.get("out") ?? "server-props.json");
	const summary = {
		ok: result.ok,
		source: hasUrl ? { mode: "url", url: values.get("url") } : { mode: "file", path: resolve(values.get("props")) },
		checks: result.checks,
		errors: result.errors,
		observed: result.observed,
		exported_props_path: result.ok ? outPath : null,
	};
	if (result.ok) {
		writeFileSync(outPath, `${JSON.stringify(props, null, 2)}\n`, "utf8");
		summary.exported_props_sha256 = createHash("sha256").update(readFileSync(outPath)).digest("hex");
	}
	console.log(JSON.stringify(summary, null, 2));
	if (!result.ok) process.exitCode = 1;
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
	main().catch((error) => {
		console.error(`check-props: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	});
}
