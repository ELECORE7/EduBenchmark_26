/** Strict, value-safe sanitizers for optional external configuration snapshots. */

import { canonicalJson, isPlainObject, sha256Hex } from "./normalization.ts";

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

const TOP_LEVEL_KEYS = new Set([
	"default_generation_settings",
	"total_slots",
	"model_alias",
	"model_ftype",
	"model_path",
	"modalities",
	"media_marker",
	"endpoint_slots",
	"endpoint_props",
	"endpoint_metrics",
	"ui",
	"ui_settings",
	"chat_template",
	"chat_template_caps",
	"bos_token",
	"eos_token",
	"build_info",
	"is_sleeping",
	"cors_proxy_enabled",
]);

const GENERATION_PARAM_KEYS = new Set([
	"seed",
	"temperature",
	"dynatemp_range",
	"dynatemp_exponent",
	"top_k",
	"top_p",
	"min_p",
	"top_n_sigma",
	"xtc_probability",
	"xtc_threshold",
	"typical_p",
	"repeat_last_n",
	"repeat_penalty",
	"presence_penalty",
	"frequency_penalty",
	"dry_multiplier",
	"dry_base",
	"dry_allowed_length",
	"dry_penalty_last_n",
	"mirostat",
	"mirostat_tau",
	"mirostat_eta",
	"adaptive_target",
	"adaptive_decay",
	"max_tokens",
	"n_predict",
	"n_keep",
	"n_discard",
	"ignore_eos",
	"stream",
	"n_probs",
	"min_keep",
	"chat_format",
	"reasoning_format",
	"reasoning_in_content",
	"generation_prompt",
	"samplers",
	"speculative.types",
	"timings_per_token",
	"post_sampling_probs",
	"backend_sampling",
	"lora",
]);

const STORED_GENERATION_PARAMS = [
	"seed",
	"temperature",
	"top_p",
	"top_k",
	"min_p",
	"max_tokens",
	"n_predict",
	"chat_format",
	"reasoning_format",
	"reasoning_in_content",
	"ignore_eos",
	"stream",
	"samplers",
	"presence_penalty",
	"frequency_penalty",
	"repeat_penalty",
	"repeat_last_n",
] as const;

const STORED_GENERATION_PARAM_KEYS = new Set<string>(STORED_GENERATION_PARAMS);

const MODALITY_KEYS = new Set(["vision", "video", "audio"]);
const TEMPLATE_CAP_KEYS = new Set([
	"supports_object_arguments",
	"supports_parallel_tool_calls",
	"supports_preserve_reasoning",
	"supports_reasoning_effort",
	"supports_string_content",
	"supports_system_role",
	"supports_tool_calls",
	"supports_tools",
	"supports_typed_content",
]);

function boundedString(value: unknown, label: string, maxLength = 256): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > maxLength ||
		/[\u0000-\u001f\u007f]/.test(value)
	) {
		throw new ConfigError(`${label} must be a bounded non-empty single-line string`);
	}
	return value;
}

function finiteNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new ConfigError(`${label} must be a finite number`);
	return value;
}

function nonnegativeInteger(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new ConfigError(`${label} must be a non-negative integer`);
	}
	return value;
}

function booleanValue(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") throw new ConfigError(`${label} must be a boolean`);
	return value;
}

function plainObject(value: unknown, label: string): Record<string, unknown> {
	if (!isPlainObject(value)) throw new ConfigError(`${label} must be a JSON object`);
	return value;
}

function assertKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) throw new ConfigError(`${label} contains an undeclared or forbidden field`);
	}
}

function sanitizeGenerationSettings(value: unknown): Record<string, unknown> {
	const settings = plainObject(value, "server_props.default_generation_settings");
	assertKeys(settings, new Set(["n_ctx", "params"]), "server_props.default_generation_settings");
	const result: Record<string, unknown> = {};
	if ("n_ctx" in settings)
		result.n_ctx = nonnegativeInteger(settings.n_ctx, "server_props.default_generation_settings.n_ctx");
	if ("params" in settings) {
		const params = plainObject(settings.params, "server_props.default_generation_settings.params");
		assertKeys(params, GENERATION_PARAM_KEYS, "server_props.default_generation_settings.params");
		const stored: Record<string, unknown> = {};
		for (const key of Object.keys(params)) {
			const raw = params[key];
			if (Array.isArray(raw)) {
				if (!raw.every((entry): entry is string => typeof entry === "string")) {
					throw new ConfigError("server_props.default_generation_settings.params array values must be strings");
				}
			} else if (typeof raw === "number") {
				finiteNumber(raw, "server_props.default_generation_settings.params");
			} else if (typeof raw !== "string" && typeof raw !== "boolean") {
				throw new ConfigError(
					"server_props.default_generation_settings.params values must be scalar or string arrays",
				);
			} else if (typeof raw === "string" && raw.length > 512) {
				throw new ConfigError("server_props.default_generation_settings.params string is too long");
			}
		}
		for (const key of STORED_GENERATION_PARAMS) {
			if (key in params) stored[key] = params[key];
		}
		result.params = stored;
	}
	return result;
}

function sanitizeModalities(value: unknown): Record<string, boolean> {
	const input = plainObject(value, "server_props.modalities");
	assertKeys(input, MODALITY_KEYS, "server_props.modalities");
	const result: Record<string, boolean> = {};
	for (const [key, raw] of Object.entries(input)) result[key] = booleanValue(raw, `server_props.modalities.${key}`);
	return result;
}

function sanitizeTemplateCaps(value: unknown): Record<string, boolean> {
	const input = plainObject(value, "server_props.chat_template_caps");
	assertKeys(input, TEMPLATE_CAP_KEYS, "server_props.chat_template_caps");
	const result: Record<string, boolean> = {};
	for (const [key, raw] of Object.entries(input)) {
		result[key] = booleanValue(raw, `server_props.chat_template_caps.${key}`);
	}
	return result;
}

/**
 * Accepts a llama.cpp /props JSON object and emits a redacted summary with only
 * typed, allowlisted modeling fields. Unknown fields, answer-shaped keys, arrays
 * posing as props, credentials, raw prompt/path/template text and nested sentinels
 * are rejected before any request or run directory is created.
 */
export function sanitizeServerProps(value: unknown): Record<string, unknown> {
	const input = plainObject(value, "server_props");
	if (Object.keys(input).length === 0) throw new ConfigError("server_props must not be empty");
	assertKeys(input, TOP_LEVEL_KEYS, "server_props");
	const output: Record<string, unknown> = {};
	if ("default_generation_settings" in input) {
		output.default_generation_settings = sanitizeGenerationSettings(input.default_generation_settings);
	}
	if ("total_slots" in input) output.total_slots = nonnegativeInteger(input.total_slots, "server_props.total_slots");
	if ("model_alias" in input) output.model_alias = boundedString(input.model_alias, "server_props.model_alias", 128);
	if ("model_ftype" in input) output.model_ftype = boundedString(input.model_ftype, "server_props.model_ftype", 64);
	if ("model_path" in input) {
		const path = boundedString(input.model_path, "server_props.model_path", 1024);
		output.model_path_sha256 = sha256Hex(path);
		const basename = path.split(/[\\/]/u).pop() ?? "";
		output.model_file = basename.length > 0 && basename.length <= 128 ? basename : null;
	}
	if ("modalities" in input) output.modalities = sanitizeModalities(input.modalities);
	if ("media_marker" in input)
		output.media_marker = boundedString(input.media_marker, "server_props.media_marker", 64);
	for (const flag of [
		"endpoint_slots",
		"endpoint_props",
		"endpoint_metrics",
		"ui",
		"is_sleeping",
		"cors_proxy_enabled",
	] as const) {
		if (flag in input) output[flag] = booleanValue(input[flag], `server_props.${flag}`);
	}
	if ("ui_settings" in input) {
		const uiSettings = plainObject(input.ui_settings, "server_props.ui_settings");
		if (Object.keys(uiSettings).length > 0)
			throw new ConfigError("server_props.ui_settings contains undeclared fields");
		output.ui_settings = {};
	}
	if ("chat_template" in input) {
		const template = input.chat_template;
		if (typeof template !== "string" || template.length > 1_000_000) {
			throw new ConfigError("server_props.chat_template must be a bounded string");
		}
		output.chat_template_sha256 = sha256Hex(template);
		output.chat_template_chars = template.length;
	}
	if ("chat_template_caps" in input) output.chat_template_caps = sanitizeTemplateCaps(input.chat_template_caps);
	if ("bos_token" in input) boundedString(input.bos_token, "server_props.bos_token", 64);
	if ("eos_token" in input) boundedString(input.eos_token, "server_props.eos_token", 64);
	if ("build_info" in input) output.build_info = boundedString(input.build_info, "server_props.build_info", 128);
	return output;
}

// Stable text-inference identity: excludes runtime/media/UI state such as random media_marker, endpoint flags,
// sleep state, UI settings and CORS settings. Raw sanitized evidence (including media_marker) stays in snapshot.json.
const STABLE_SERVER_PROPS_KEYS = [
	"default_generation_settings",
	"total_slots",
	"model_alias",
	"model_ftype",
	"model_path_sha256",
	"model_file",
	"modalities",
	"chat_template_sha256",
	"chat_template_chars",
	"chat_template_caps",
	"build_info",
] as const;

const SANITIZED_SERVER_PROPS_KEYS = new Set<string>([
	"default_generation_settings",
	"total_slots",
	"model_alias",
	"model_ftype",
	"model_path_sha256",
	"model_file",
	"modalities",
	"media_marker",
	"endpoint_slots",
	"endpoint_props",
	"endpoint_metrics",
	"ui",
	"is_sleeping",
	"cors_proxy_enabled",
	"ui_settings",
	"chat_template_sha256",
	"chat_template_chars",
	"chat_template_caps",
	"build_info",
]);

/** Projects a sanitized /props summary to the deterministic text-inference identity fields. */
export function stableServerPropsSummary(sanitized: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const stable: Record<string, unknown> = {};
	for (const key of STABLE_SERVER_PROPS_KEYS) {
		if (key in sanitized) stable[key] = sanitized[key];
	}
	return stable;
}

/** Computes the stable server-props identity digest; dynamic media_marker never enters this hash. */
export function serverPropsIdentitySha256(sanitized: Readonly<Record<string, unknown>>): string {
	return sha256Hex(canonicalJson(stableServerPropsSummary(sanitized)));
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function validateStoredGenerationSettings(value: unknown): void {
	const settings = plainObject(value, "server_props.default_generation_settings");
	assertKeys(settings, new Set(["n_ctx", "params"]), "server_props.default_generation_settings");
	if ("n_ctx" in settings) nonnegativeInteger(settings.n_ctx, "server_props.default_generation_settings.n_ctx");
	if ("params" in settings) {
		const params = plainObject(settings.params, "server_props.default_generation_settings.params");
		assertKeys(params, STORED_GENERATION_PARAM_KEYS, "server_props.default_generation_settings.params");
		for (const [key, raw] of Object.entries(params)) {
			if (Array.isArray(raw)) {
				if (!raw.every((entry) => typeof entry === "string")) {
					throw new ConfigError("server_props.default_generation_settings.params array values must be strings");
				}
			} else if (typeof raw === "number") {
				finiteNumber(raw, `server_props.default_generation_settings.params.${key}`);
			} else if (typeof raw !== "string" && typeof raw !== "boolean") {
				throw new ConfigError(
					"server_props.default_generation_settings.params values must be scalar or string arrays",
				);
			} else if (typeof raw === "string" && raw.length > 512) {
				throw new ConfigError("server_props.default_generation_settings.params string is too long");
			}
		}
	}
}

/**
 * Re-validates a server_props summary read back from snapshot.json. Every key and nested shape must be one the
 * sanitizer can emit; unknown/answer-shaped keys and prototype keys are rejected before any run/evidence is trusted.
 */
export function validateSanitizedServerPropsSummary(value: unknown): Record<string, unknown> {
	const input = plainObject(value, "snapshot.server_props");
	for (const key of Object.keys(input)) {
		if (!SANITIZED_SERVER_PROPS_KEYS.has(key)) {
			throw new ConfigError("snapshot.server_props contains an undeclared or forbidden field");
		}
	}
	if ("default_generation_settings" in input) validateStoredGenerationSettings(input.default_generation_settings);
	if ("total_slots" in input) nonnegativeInteger(input.total_slots, "snapshot.server_props.total_slots");
	if ("model_alias" in input) boundedString(input.model_alias, "snapshot.server_props.model_alias", 128);
	if ("model_ftype" in input) boundedString(input.model_ftype, "snapshot.server_props.model_ftype", 64);
	if ("model_path_sha256" in input) {
		const digest = input.model_path_sha256;
		if (typeof digest !== "string" || !SHA256_PATTERN.test(digest)) {
			throw new ConfigError("snapshot.server_props.model_path_sha256 must be a sha256 hex digest");
		}
	}
	if ("model_file" in input) {
		if (input.model_file !== null) boundedString(input.model_file, "snapshot.server_props.model_file", 128);
	}
	if ("modalities" in input) {
		const modalities = plainObject(input.modalities, "snapshot.server_props.modalities");
		assertKeys(modalities, MODALITY_KEYS, "snapshot.server_props.modalities");
		for (const [key, raw] of Object.entries(modalities)) {
			booleanValue(raw, `snapshot.server_props.modalities.${key}`);
		}
	}
	if ("media_marker" in input) boundedString(input.media_marker, "snapshot.server_props.media_marker", 64);
	for (const flag of [
		"endpoint_slots",
		"endpoint_props",
		"endpoint_metrics",
		"ui",
		"is_sleeping",
		"cors_proxy_enabled",
	] as const) {
		if (flag in input) booleanValue(input[flag], `snapshot.server_props.${flag}`);
	}
	if ("ui_settings" in input) {
		const uiSettings = plainObject(input.ui_settings, "snapshot.server_props.ui_settings");
		if (Object.keys(uiSettings).length > 0) {
			throw new ConfigError("snapshot.server_props.ui_settings contains undeclared fields");
		}
	}
	if ("chat_template_sha256" in input) {
		const digest = input.chat_template_sha256;
		if (typeof digest !== "string" || !SHA256_PATTERN.test(digest)) {
			throw new ConfigError("snapshot.server_props.chat_template_sha256 must be a sha256 hex digest");
		}
	}
	if ("chat_template_chars" in input) {
		nonnegativeInteger(input.chat_template_chars, "snapshot.server_props.chat_template_chars");
	}
	if ("chat_template_caps" in input) {
		const caps = plainObject(input.chat_template_caps, "snapshot.server_props.chat_template_caps");
		assertKeys(caps, TEMPLATE_CAP_KEYS, "snapshot.server_props.chat_template_caps");
		for (const [key, raw] of Object.entries(caps)) {
			booleanValue(raw, `snapshot.server_props.chat_template_caps.${key}`);
		}
	}
	if ("build_info" in input) boundedString(input.build_info, "snapshot.server_props.build_info", 128);
	return input;
}
