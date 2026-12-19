/** CLI handlers for the text-only blind evaluation path: text-run, score, compare-predictions. */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadBlindDataset } from "./blind.ts";
import { comparePredictionFiles, formatComparisonMarkdown } from "./compare.ts";
import { sanitizeServerProps, serverPropsIdentitySha256 } from "./config.ts";
import { DEFAULT_SCORING_CONFIG, resolveScoringConfig } from "./fill-blank.ts";
import { inferenceRuntime, parseBackend, parseThinkingControl, validateInference } from "./inference.ts";
import { modelIdentity } from "./model-identity.ts";
import { isPlainObject } from "./normalization.ts";
import { preflight } from "./preflight.ts";
import { runTextBatch, TextRunFatalError } from "./run.ts";
import { formatSummaryDisplay, scoreTextRun } from "./score.ts";
import {
	buildProtocol,
	codeCommit,
	createTextRun,
	generateRunId,
	isGitWorktreeClean,
	loadRunFiles,
	RunStore,
	sealTextRun,
	verifySealWithStore,
	withTextRunLock,
	writeRunTiming,
} from "./storage.ts";
import type { DecodingConfig, InferenceRuntime, PredictionSplit, ThinkingMode } from "./types.ts";

const stringOption = { type: "string" } as const;
const booleanOption = { type: "boolean" } as const;

function required(value: string | undefined, name: string): string {
	if (!value?.trim()) throw new Error(`Missing --${name}`);
	return value;
}

function parseIntegerOption(value: string, name: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
	if (!/^\d+$/.test(value)) throw new Error(`--${name} must be an integer from ${minimum} to ${maximum}`);
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
		throw new Error(`--${name} must be an integer from ${minimum} to ${maximum}`);
	}
	return parsed;
}

function parseNumberOption(value: string, name: string, minimum: number, maximum: number): number {
	if (value.trim() === "") {
		throw new Error(`--${name} must be a finite number from ${minimum} to ${maximum}`);
	}
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
		throw new Error(`--${name} must be a finite number from ${minimum} to ${maximum}`);
	}
	return parsed;
}

function parseThinking(value: string): ThinkingMode {
	if (value !== "off" && value !== "high") throw new Error("--thinking must be off or high");
	return value;
}

function parseSplit(value: string): PredictionSplit {
	if (value !== "train" && value !== "dev" && value !== "test") throw new Error("--split must be train, dev or test");
	return value;
}

function sanitizeBaseUrl(value: string): string {
	let url: URL;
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
	return url.href.replace(/\/+$/u, "");
}

async function readJsonInput(path: string, label: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(resolve(path), "utf8")) as unknown;
	} catch {
		throw new Error(`Cannot read ${label} JSON: ${path}`);
	}
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

function embeddedModelSha(modelVersion: string): string | null {
	const match = /:([a-f0-9]{64})$/u.exec(modelVersion);
	return match ? match[1] : null;
}

async function resolveModelFingerprint(values: Record<string, string | boolean | undefined>): Promise<{
	readonly provided: boolean;
	readonly sha256: string | null;
	readonly modelFilePath: string | null;
	readonly modelFileBasename: string | null;
}> {
	const modelFile = values["model-file"] as string | undefined;
	const expected = values["expected-model-sha256"] as string | undefined;
	if (modelFile === undefined && expected === undefined) {
		return { provided: false, sha256: null, modelFilePath: null, modelFileBasename: null };
	}
	if (!modelFile?.trim()) throw new Error("Missing --model-file");
	if (!expected?.trim()) throw new Error("Missing --expected-model-sha256");
	if (!SHA256_HEX.test(expected)) throw new Error("--expected-model-sha256 must be a sha256 hex digest");
	const modelFilePath = resolve(modelFile);
	const { sha256: actual } = await modelIdentity(modelFilePath);
	if (actual !== expected) throw new Error("Model file SHA-256 does not match --expected-model-sha256");
	return { provided: true, sha256: actual, modelFilePath, modelFileBasename: basename(modelFilePath) };
}

async function resolveServerPropsFingerprint(values: Record<string, string | boolean | undefined>): Promise<{
	readonly provided: boolean;
	readonly raw: unknown;
	readonly sanitized: Record<string, unknown> | undefined;
	readonly serverPropsSha256: string | null;
	readonly chatTemplateSha256: string | null;
}> {
	const serverPropsPath = values["server-props"] as string | undefined;
	if (serverPropsPath === undefined) {
		return {
			provided: false,
			raw: undefined,
			sanitized: undefined,
			serverPropsSha256: null,
			chatTemplateSha256: null,
		};
	}
	const raw = await readJsonInput(serverPropsPath, "server-props");
	const sanitized = sanitizeServerProps(raw);
	const serverPropsSha256 = serverPropsIdentitySha256(sanitized);
	const chatTemplate = sanitized.chat_template_sha256;
	const chatTemplateSha256 = typeof chatTemplate === "string" && SHA256_HEX.test(chatTemplate) ? chatTemplate : null;
	return { provided: true, raw, sanitized, serverPropsSha256, chatTemplateSha256 };
}

const RUNTIME_FLAGS = [
	"backend",
	"thinking-control",
	"quantization",
	"queue-timeout-ms",
	"first-token-timeout-ms",
	"context-window",
	"server-args-sha256",
] as const;

function resolveRuntime(
	values: Record<string, string | boolean | undefined>,
	props: Record<string, unknown> | undefined,
	timeoutMs: number,
	thinking: ThinkingMode,
	concurrency: number,
): InferenceRuntime {
	const generation = props?.default_generation_settings;
	const context = isPlainObject(generation) && typeof generation.n_ctx === "number" ? generation.n_ctx : null;
	const window =
		values["context-window"] === undefined
			? context
			: parseIntegerOption(String(values["context-window"]), "context-window", 1);
	if (context && window !== context) throw new Error("--context-window does not match the deployment");
	const quantization = values.quantization ?? props?.model_ftype;
	const result = inferenceRuntime(timeoutMs, {
		backend: parseBackend(String(values.backend ?? "llama.cpp")),
		thinking_control: parseThinkingControl(
			String(values["thinking-control"] ?? (values.backend === "openai-compatible" ? "none" : "enable_thinking")),
		),
		quantization: typeof quantization === "string" ? quantization : null,
		context_window: window,
		server_slots: typeof props?.total_slots === "number" ? props.total_slots : null,
		server_args_sha256: values["server-args-sha256"] ? String(values["server-args-sha256"]) : null,
		queue_timeout_ms:
			values["queue-timeout-ms"] === undefined
				? undefined
				: parseIntegerOption(String(values["queue-timeout-ms"]), "queue-timeout-ms", 1, timeoutMs),
		first_token_timeout_ms:
			values["first-token-timeout-ms"] === undefined
				? undefined
				: parseIntegerOption(String(values["first-token-timeout-ms"]), "first-token-timeout-ms", 1, timeoutMs),
	});
	validateInference(result, thinking, timeoutMs, concurrency);
	return result;
}

function validateFormalServerProps(
	sanitized: Record<string, unknown>,
	input: {
		readonly backendBuild: string | null;
		readonly concurrency: number;
		readonly modelId: string;
		readonly legacy: boolean;
		readonly maxTokens: number;
		readonly modelFileBasename: string | null;
	},
): void {
	const buildInfo = sanitized.build_info;
	if (typeof buildInfo !== "string" || buildInfo.trim() === "") {
		throw new Error("Formal test server-props must include build_info");
	}
	if (input.backendBuild !== buildInfo) {
		throw new Error("--backend-build must equal server-props build_info for formal test runs");
	}
	const modelFile = sanitized.model_file;
	if (typeof modelFile !== "string" || modelFile.length === 0) {
		throw new Error("Formal test server-props must include model_path to bind the model file");
	}
	if (
		input.modelFileBasename !== null &&
		(process.platform === "win32"
			? modelFile.toLowerCase() !== input.modelFileBasename.toLowerCase()
			: modelFile !== input.modelFileBasename)
	) {
		throw new Error("Formal test server-props model_file does not match --model-file");
	}
	const modelAlias = sanitized.model_alias;
	if (typeof modelAlias !== "string" || modelAlias.trim() === "") {
		throw new Error("Formal test server-props must include model_alias");
	}
	if (typeof sanitized.chat_template_sha256 !== "string" || !SHA256_HEX.test(sanitized.chat_template_sha256)) {
		throw new Error("Formal test server-props must include chat_template to bind chat_template_sha256");
	}
	if (!input.legacy && modelAlias !== input.modelId)
		throw new Error("Formal test server-props model_alias does not match --model");
	const modalities = sanitized.modalities;
	if (!isPlainObject(modalities) || modalities.vision !== false) {
		throw new Error("Formal test server-props must declare modalities.vision === false");
	}
	const totalSlots = sanitized.total_slots;
	if (typeof totalSlots !== "number" || !Number.isSafeInteger(totalSlots) || totalSlots < input.concurrency) {
		throw new Error("Formal test server-props total_slots must be >= --concurrency");
	}
	const generation = sanitized.default_generation_settings;
	const nCtx = isPlainObject(generation) ? generation.n_ctx : undefined;
	if (typeof nCtx !== "number" || !Number.isSafeInteger(nCtx) || nCtx < (input.legacy ? input.maxTokens + 4096 : 2))
		throw new Error("Formal test server-props n_ctx is too small for this protocol");
}

async function runBatchWithTiming(
	store: RunStore,
	input: {
		readonly invocation: "new" | "resume";
		readonly baseUrl: string;
		readonly apiKey: string | null;
		readonly concurrency: number;
	},
) {
	const protocol = store.protocol;
	if (protocol.split === "test" && protocol.inference && store.terminals.size < store.blind.questions.length) {
		const report = await preflight({
			model_id: protocol.model_id,
			thinking: protocol.thinking,
			inference: protocol.inference,
			decoding: protocol.decoding,
			baseUrl: input.baseUrl,
			apiKey: input.apiKey,
			phaseBMode: protocol.phase_b_mode ?? "off",
			idleTimeoutMs: protocol.idle_timeout_ms ?? 15000,
			timeoutMs: protocol.timeout_ms,
		});
		await writeFile(join(store.runDir, `preflight-${Date.now()}.json`), `${JSON.stringify(report, null, 2)}\n`, {
			flag: "wx",
			mode: 0o600,
		});
	}
	const startedMonoMs = performance.now();
	const startedAt = new Date().toISOString();
	let firstRequestStartedMonoMs: number | null = null;
	let lastRequestFinishedMonoMs: number | null = null;
	let physicalRequests = 0;
	const summary = await runTextBatch(store, {
		baseUrl: input.baseUrl,
		apiKey: input.apiKey,
		concurrency: input.concurrency,
		onProgress: ({ completed }) => {
			if (completed % 100 === 0) console.log(`Progress ${completed}/${store.blind.questions.length}`);
		},
		onRequestStart: ({ monoMs }) => {
			physicalRequests++;
			if (firstRequestStartedMonoMs === null) firstRequestStartedMonoMs = monoMs;
		},
		onRequestFinished: ({ monoMs }) => {
			lastRequestFinishedMonoMs = monoMs;
		},
	});
	await store.flush();
	const endedMonoMs = performance.now();
	const endedAt = new Date().toISOString();
	await writeRunTiming(store.runDir, {
		schema: "text-run-timing-v1",
		run_id: store.protocol.run_id,
		invocation: input.invocation,
		started_at: startedAt,
		ended_at: endedAt,
		started_mono_ms: startedMonoMs,
		ended_mono_ms: endedMonoMs,
		wall_ms: endedMonoMs - startedMonoMs,
		first_request_started_mono_ms: firstRequestStartedMonoMs,
		last_request_finished_mono_ms: lastRequestFinishedMonoMs,
		first_request_offset_ms: firstRequestStartedMonoMs === null ? null : firstRequestStartedMonoMs - startedMonoMs,
		last_request_finished_offset_ms:
			lastRequestFinishedMonoMs === null ? null : lastRequestFinishedMonoMs - startedMonoMs,
		last_request_to_flush_ms: lastRequestFinishedMonoMs === null ? null : endedMonoMs - lastRequestFinishedMonoMs,
		physical_requests: physicalRequests,
		flushed: true,
		planned: summary.planned,
		completed: summary.completed,
		pending: summary.pending,
		valid: summary.valid,
		anomalies: summary.anomalies,
	});
	return summary;
}

function buildDecoding(values: Record<string, string | boolean | undefined>): DecodingConfig {
	const maxTokens = parseIntegerOption(
		required(values["max-tokens"] as string | undefined, "max-tokens"),
		"max-tokens",
		1,
	);
	const temperature = parseNumberOption((values.temperature as string | undefined) ?? "0.2", "temperature", 0, 2);
	const topP = parseNumberOption((values["top-p"] as string | undefined) ?? "0.95", "top-p", 0, 1);
	const topK = parseIntegerOption((values["top-k"] as string | undefined) ?? "40", "top-k", 0);
	const minP = parseNumberOption((values["min-p"] as string | undefined) ?? "0.05", "min-p", 0, 1);
	const presencePenalty = parseNumberOption(
		(values["presence-penalty"] as string | undefined) ?? "0",
		"presence-penalty",
		0,
		2,
	);
	return {
		temperature,
		top_p: topP,
		top_k: topK,
		min_p: minP,
		presence_penalty: presencePenalty,
		max_tokens: maxTokens,
		seed_mode: "sha256-id-v1",
	};
}

async function textRun(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			blind: stringOption,
			split: stringOption,
			model: stringOption,
			"model-version": stringOption,
			"dataset-version": stringOption,
			"base-url": stringOption,
			thinking: stringOption,
			"output-dir": stringOption,
			"run-id": stringOption,
			concurrency: stringOption,
			"max-tokens": stringOption,
			temperature: stringOption,
			"top-p": stringOption,
			"top-k": stringOption,
			"min-p": stringOption,
			"presence-penalty": stringOption,
			"timeout-ms": stringOption,
			"idle-timeout-ms": stringOption,
			"queue-timeout-ms": stringOption,
			"first-token-timeout-ms": stringOption,
			"thinking-control": stringOption,
			"context-window": stringOption,
			"server-args-sha256": stringOption,
			backend: stringOption,
			quantization: stringOption,
			"preflight-only": booleanOption,
			"collection-protocol": stringOption,
			"disable-phase-b": booleanOption,
			"phase-b-mode": stringOption,
			"no-reinference": booleanOption,
			"retry-backoff-ms": stringOption,
			"backend-build": stringOption,
			"api-key-env": stringOption,
			"server-props": stringOption,
			"expected-dataset-sha256": stringOption,
			"model-file": stringOption,
			"expected-model-sha256": stringOption,
			"no-shuffle": booleanOption,
			resume: stringOption,
			"output-root": stringOption,
		},
	});
	if (values["no-shuffle"] !== true) {
		throw new Error(
			"text-run requires explicit --no-shuffle; shuffling, seeds, variants and subsets are not supported",
		);
	}
	const apiKeyEnv = (values["api-key-env"] as string | undefined) ?? "LLAMA_API_KEY";
	const apiKey = process.env[apiKeyEnv]?.trim() ? (process.env[apiKeyEnv] as string).trim() : null;
	const concurrencyRaw = values.concurrency as string | undefined;

	if (values.resume !== undefined) {
		if (values["preflight-only"]) throw new Error("Preflight is independent of resume");
		const saved = await loadRunFiles(values.resume);
		if (values["run-id"] !== undefined && values["run-id"] !== saved.protocol.run_id)
			throw new Error("--run-id does not match the saved run protocol");
		for (const key of RUNTIME_FLAGS) {
			const name = key.replaceAll("-", "_") as keyof InferenceRuntime;
			if (
				values[key] !== undefined &&
				(!saved.protocol.inference || String(values[key]) !== String(saved.protocol.inference[name]))
			)
				throw new Error(`--${key} does not match the saved run protocol`);
		}
		if (values.split !== undefined && parseSplit(values.split) !== saved.protocol.split) {
			throw new Error("--split does not match the saved run protocol");
		}
		if (values.model !== undefined && values.model !== saved.protocol.model_id) {
			throw new Error("--model does not match the saved run protocol");
		}
		if (values["model-version"] !== undefined && values["model-version"] !== saved.protocol.model_version) {
			throw new Error("--model-version does not match the saved run protocol");
		}
		if (values["dataset-version"] !== undefined && values["dataset-version"] !== saved.protocol.dataset_version) {
			throw new Error("--dataset-version does not match the saved run protocol");
		}
		if (values.thinking !== undefined && parseThinking(values.thinking) !== saved.protocol.thinking) {
			throw new Error("--thinking does not match the saved run protocol");
		}
		if (values.blind !== undefined) {
			const blind = await loadBlindDataset(resolve(values.blind), { split: saved.protocol.split });
			if (blind.sha256 !== saved.protocol.dataset_sha256) {
				throw new Error("--blind fingerprint does not match the saved run protocol");
			}
		}
		if (
			values["expected-dataset-sha256"] !== undefined &&
			values["expected-dataset-sha256"] !== saved.protocol.dataset_sha256
		) {
			throw new Error("--expected-dataset-sha256 does not match the saved run protocol");
		}
		const decoding = buildDecoding({
			...values,
			"max-tokens": (values["max-tokens"] as string | undefined) ?? String(saved.protocol.decoding.max_tokens),
			temperature: (values.temperature as string | undefined) ?? String(saved.protocol.decoding.temperature),
			"top-p": (values["top-p"] as string | undefined) ?? String(saved.protocol.decoding.top_p),
			"top-k": (values["top-k"] as string | undefined) ?? String(saved.protocol.decoding.top_k),
			"min-p": (values["min-p"] as string | undefined) ?? String(saved.protocol.decoding.min_p),
			"presence-penalty":
				(values["presence-penalty"] as string | undefined) ?? String(saved.protocol.decoding.presence_penalty),
		});
		if (JSON.stringify(decoding) !== JSON.stringify(saved.protocol.decoding)) {
			throw new Error("Decoding parameters do not match the saved run protocol");
		}
		const timeoutMs =
			values["timeout-ms"] !== undefined
				? parseIntegerOption(values["timeout-ms"] as string, "timeout-ms", 1)
				: saved.protocol.timeout_ms;
		if (timeoutMs !== saved.protocol.timeout_ms)
			throw new Error("--timeout-ms does not match the saved run protocol");
		const savedV2 = saved.protocol.run_protocol_version === "text-run-v3";
		const requestedCollectionProtocol =
			(values["collection-protocol"] as string | undefined) ?? (savedV2 ? "text-collect-v2" : "text-collect-v1");
		if (requestedCollectionProtocol !== "text-collect-v2" && requestedCollectionProtocol !== "text-collect-v1") {
			throw new Error("--collection-protocol must be text-collect-v2 (or text-collect-v1 for legacy runs)");
		}
		if ((requestedCollectionProtocol === "text-collect-v2") !== savedV2) {
			throw new Error(
				`--collection-protocol does not match the saved run protocol (saved=${
					savedV2 ? "text-collect-v2" : "text-collect-v1"
				}, requested=${requestedCollectionProtocol})`,
			);
		}
		if (values["disable-phase-b"] === true || values["phase-b-mode"] !== undefined) {
			if (!savedV2) {
				throw new Error("--disable-phase-b and --phase-b-mode require a text-collect-v2 run");
			}
			if (values["disable-phase-b"] === true && values["phase-b-mode"] !== undefined) {
				throw new Error("--disable-phase-b cannot be combined with --phase-b-mode");
			}
			const requestedMode = values["disable-phase-b"] === true ? "off" : (values["phase-b-mode"] as string);
			if (requestedMode !== "off" && requestedMode !== "shadow" && requestedMode !== "active") {
				throw new Error("--phase-b-mode must be off, shadow or active");
			}
			const savedMode = saved.protocol.phase_b_mode;
			if (requestedMode !== savedMode) {
				throw new Error("--phase-b-mode does not match the saved run protocol");
			}
		}
		if (values["no-reinference"] === true) {
			if (savedV2) throw new Error("--no-reinference is only supported for legacy v1 runs");
			if (saved.protocol.no_reinference !== true) {
				throw new Error("--no-reinference does not match the saved run protocol");
			}
		}
		if (values["idle-timeout-ms"] !== undefined) {
			if (!savedV2) throw new Error("--idle-timeout-ms requires a text-collect-v2 run");
			const requestedIdle = parseIntegerOption(values["idle-timeout-ms"] as string, "idle-timeout-ms", 1);
			if (requestedIdle !== saved.protocol.idle_timeout_ms) {
				throw new Error("--idle-timeout-ms does not match the saved run protocol");
			}
		}
		const backoffMs =
			values["retry-backoff-ms"] !== undefined
				? parseIntegerOption(values["retry-backoff-ms"] as string, "retry-backoff-ms", 0)
				: saved.protocol.retry_backoff_ms;
		if (backoffMs !== saved.protocol.retry_backoff_ms) {
			throw new Error("--retry-backoff-ms does not match the saved run protocol");
		}
		if (values["backend-build"] !== undefined && values["backend-build"] !== saved.protocol.backend_build) {
			throw new Error("--backend-build does not match the saved run protocol");
		}
		if (saved.protocol.backend_build !== null && values["backend-build"] === undefined) {
			throw new Error("Saved run has a backend build binding; pass the same --backend-build to resume");
		}
		const baseUrl = sanitizeBaseUrl((values["base-url"] as string | undefined) ?? saved.protocol.base_url);
		if (baseUrl !== saved.protocol.base_url) {
			throw new Error("--base-url does not match the saved run protocol");
		}
		const concurrency =
			concurrencyRaw !== undefined
				? parseIntegerOption(concurrencyRaw, "concurrency", 1)
				: saved.protocol.concurrency;
		if (concurrency !== saved.protocol.concurrency) {
			throw new Error("--concurrency does not match the saved run protocol");
		}
		const currentCommit = codeCommit();
		if (
			saved.protocol.code_commit !== null &&
			currentCommit !== null &&
			currentCommit !== saved.protocol.code_commit
		) {
			throw new Error("Code commit has changed since this run was created; resume with the original commit");
		}
		const modelFp = await resolveModelFingerprint(values);
		if (saved.protocol.model_sha256 !== null) {
			if (modelFp.provided) {
				if (modelFp.sha256 !== saved.protocol.model_sha256) {
					throw new Error("Model file hash does not match the saved run protocol");
				}
			} else if (saved.protocol.split === "test") {
				throw new Error(
					"Saved run has a model hash binding; pass --model-file and --expected-model-sha256 to resume",
				);
			} else if (embeddedModelSha(saved.protocol.model_version) !== saved.protocol.model_sha256) {
				throw new Error(
					"Saved run has a model hash binding; pass --model-file and --expected-model-sha256 to resume",
				);
			}
		} else if (modelFp.provided) {
			throw new Error("Saved run has no model hash binding; start a new run to record model identity");
		}
		const propsFp = await resolveServerPropsFingerprint(values);
		if (saved.protocol.server_props_sha256 !== null || saved.protocol.chat_template_sha256 !== null) {
			if (!propsFp.provided || !propsFp.sanitized) {
				throw new Error("Saved run has server props bindings; pass --server-props to resume");
			}
			if (
				saved.protocol.server_props_sha256 !== null &&
				propsFp.serverPropsSha256 !== saved.protocol.server_props_sha256
			) {
				throw new Error("Server props hash does not match the saved run protocol");
			}
			if (
				saved.protocol.chat_template_sha256 !== null &&
				propsFp.chatTemplateSha256 !== saved.protocol.chat_template_sha256
			) {
				throw new Error("Server chat template hash does not match the saved run protocol");
			}
		} else if (propsFp.provided) {
			throw new Error("Saved run has no server props binding; start a new run to record server identity");
		}
		if (saved.protocol.split === "test") {
			if (!isGitWorktreeClean()) {
				throw new Error("Formal test resume requires a clean git worktree");
			}
			if (!currentCommit) throw new Error("Formal test resume requires a git code commit");
			if (values["expected-dataset-sha256"] === undefined) {
				throw new Error("Formal test resume requires --expected-dataset-sha256");
			}
			if (saved.protocol.backend_build === null || !propsFp.sanitized) {
				throw new Error("Formal test resume requires server props and backend build bindings");
			}
			validateFormalServerProps(propsFp.sanitized, {
				legacy: !savedV2,
				modelId: saved.protocol.model_id,
				backendBuild: saved.protocol.backend_build,
				concurrency: saved.protocol.concurrency,
				maxTokens: saved.protocol.decoding.max_tokens,
				modelFileBasename: modelFp.modelFileBasename,
			});
		}
		return withTextRunLock(saved.runDir, async () => {
			if (existsSync(join(saved.runDir, "seal.json"))) {
				const sealedStore = await RunStore.open(saved.runDir, { repairTail: false, readOnly: true });
				const verified = await verifySealWithStore(saved.runDir, sealedStore);
				console.log(
					`Run ${saved.protocol.run_id} is already sealed at ${saved.runDir}; seal sha256 ${verified.sealSha256}`,
				);
				return 0;
			}
			const store = await RunStore.open(saved.runDir, { repairTail: true });
			console.log(`Resuming run ${saved.protocol.run_id} at ${saved.runDir}`);
			const summary = await runBatchWithTiming(store, {
				invocation: "resume",
				baseUrl,
				apiKey,
				concurrency,
			});
			console.log(
				`Planned ${summary.planned}, terminal ${summary.completed}, pending ${summary.pending}, valid submissions ${summary.valid}, anomalies ${summary.anomalies}`,
			);
			return summary.pending === 0 ? 0 : 1;
		});
	}

	const probeOnly = values["preflight-only"] === true;
	if (probeOnly && (values.blind !== undefined || values.split !== undefined))
		throw new Error("Synthetic preflight does not accept a dataset");
	const split = probeOnly ? "dev" : parseSplit(required(values.split as string | undefined, "split"));
	const modelId = required(values.model as string | undefined, "model");
	const modelVersion = required(values["model-version"] as string | undefined, "model-version");
	const baseUrl = sanitizeBaseUrl(required(values["base-url"] as string | undefined, "base-url"));
	const thinking = parseThinking(required(values.thinking as string | undefined, "thinking"));
	const portable = values.backend === "openai-compatible";
	const decoding = buildDecoding(
		portable ? { ...values, "top-k": values["top-k"] ?? "0", "min-p": values["min-p"] ?? "0" } : values,
	);
	if (portable && (decoding.top_k !== 0 || decoding.min_p !== 0))
		throw new Error("openai-compatible omits top_k and min_p. Specify --top-k 0 --min-p 0.");
	const timeoutMs =
		values["timeout-ms"] !== undefined
			? parseIntegerOption(values["timeout-ms"] as string, "timeout-ms", 1)
			: 600_000;
	const retryBackoffMs =
		values["retry-backoff-ms"] !== undefined
			? parseIntegerOption(values["retry-backoff-ms"] as string, "retry-backoff-ms", 0)
			: 200;
	const concurrency = parseIntegerOption((concurrencyRaw as string | undefined) ?? "1", "concurrency", 1);
	const backendBuild = (values["backend-build"] as string | undefined) ?? null;
	const collectionProtocolRaw = values["collection-protocol"] as string | undefined;
	if (
		collectionProtocolRaw !== undefined &&
		collectionProtocolRaw !== "text-collect-v2" &&
		collectionProtocolRaw !== "text-collect-v1"
	) {
		throw new Error("--collection-protocol must be text-collect-v2 (or text-collect-v1 for legacy runs)");
	}
	const useV2 = collectionProtocolRaw !== "text-collect-v1";
	if (!useV2 && (probeOnly || RUNTIME_FLAGS.some((k) => values[k] !== undefined)))
		throw new Error("Inference controls require text-collect-v2");
	if (
		!useV2 &&
		(values["disable-phase-b"] === true ||
			values["phase-b-mode"] !== undefined ||
			values["idle-timeout-ms"] !== undefined)
	) {
		throw new Error(
			"--disable-phase-b, --phase-b-mode and --idle-timeout-ms require --collection-protocol text-collect-v2",
		);
	}
	if (useV2 && values["no-reinference"] === true) {
		throw new Error("--no-reinference is only supported for legacy v1 runs");
	}
	if (useV2 && values["disable-phase-b"] === true && values["phase-b-mode"] !== undefined) {
		throw new Error("--disable-phase-b cannot be combined with --phase-b-mode");
	}
	const requestedPhaseBMode = values["phase-b-mode"] as string | undefined;
	if (requestedPhaseBMode !== undefined && !["off", "shadow", "active"].includes(requestedPhaseBMode)) {
		throw new Error("--phase-b-mode must be off, shadow or active");
	}
	const phaseBMode = useV2
		? values["disable-phase-b"] === true
			? "off"
			: ((requestedPhaseBMode as "off" | "shadow" | "active" | undefined) ?? "active")
		: undefined;
	const idleTimeoutMs = useV2
		? values["idle-timeout-ms"] !== undefined
			? parseIntegerOption(values["idle-timeout-ms"] as string, "idle-timeout-ms", 1)
			: Math.min(15_000, timeoutMs)
		: undefined;
	if (useV2 && idleTimeoutMs !== undefined && idleTimeoutMs > timeoutMs) {
		throw new Error("--idle-timeout-ms cannot exceed --timeout-ms");
	}
	const phaseBEnabled = useV2 && phaseBMode !== "off";
	if (probeOnly) {
		const props = await resolveServerPropsFingerprint(values);
		const inference = resolveRuntime(values, props.sanitized, timeoutMs, thinking, concurrency);
		const report = await preflight({
			model_id: modelId,
			thinking,
			inference,
			decoding,
			baseUrl,
			apiKey,
			phaseBMode: phaseBMode ?? "off",
			idleTimeoutMs: idleTimeoutMs ?? 15000,
			timeoutMs,
		});
		console.log(JSON.stringify(report, null, 2));
		return 0;
	}
	const blind = await loadBlindDataset(resolve(required(values.blind, "blind")), { split });
	const expectedSha = values["expected-dataset-sha256"] as string | undefined;
	if (expectedSha !== undefined) {
		if (!SHA256_HEX.test(expectedSha)) throw new Error("--expected-dataset-sha256 must be a sha256 hex digest");
		if (expectedSha !== blind.sha256)
			throw new Error("Blind input fingerprint does not match --expected-dataset-sha256");
	}
	if (split === "test" && expectedSha === undefined) {
		throw new Error("Formal test text-run requires --expected-dataset-sha256");
	}
	const currentCommit = codeCommit();
	const modelFp = await resolveModelFingerprint(values);
	const propsFp = await resolveServerPropsFingerprint(values);
	const inference = useV2 ? resolveRuntime(values, propsFp.sanitized, timeoutMs, thinking, concurrency) : undefined;
	if (split === "test") {
		if (!currentCommit) throw new Error("Formal test text-run requires a git code commit");
		if (!isGitWorktreeClean()) throw new Error("Formal test text-run requires a clean git worktree");
		if (!modelFp.provided) {
			throw new Error("Formal test text-run requires --model-file and --expected-model-sha256");
		}
		if (!propsFp.provided || !propsFp.sanitized) {
			throw new Error("Formal test text-run requires --server-props");
		}
		if (!backendBuild) throw new Error("Formal test text-run requires --backend-build");
		if (propsFp.chatTemplateSha256 === null) {
			throw new Error("Formal test server-props must include chat_template");
		}
		if (useV2 && !inference?.quantization) throw new Error("Formal test requires --quantization or model_ftype");
		validateFormalServerProps(propsFp.sanitized, {
			legacy: !useV2,
			modelId,
			backendBuild,
			concurrency,
			maxTokens: decoding.max_tokens,
			modelFileBasename: modelFp.modelFileBasename,
		});
	}
	const datasetVersion =
		(values["dataset-version"] as string | undefined)?.trim() || `blind-${blind.sha256.slice(0, 12)}`;
	const runId = (values["run-id"] as string | undefined) ?? generateRunId();
	// Dev benchmark configs may embed the already host-verified weights SHA-256 in --model-version.
	// Formal test runs never take this shortcut: they must pass and verify --model-file.
	const modelSha256 = modelFp.sha256 ?? (split === "test" ? null : embeddedModelSha(modelVersion));
	const protocol = buildProtocol({
		runId,
		split,
		modelId,
		modelVersion,
		datasetVersion,
		datasetSha256: blind.sha256,
		datasetCount: blind.questions.length,
		thinking,
		decoding,
		concurrency,
		backendBuild,
		baseUrl,
		retryBackoffMs,
		timeoutMs,
		codeCommit: currentCommit,
		modelSha256,
		chatTemplateSha256: propsFp.chatTemplateSha256,
		serverPropsSha256: propsFp.serverPropsSha256,
		...(useV2
			? {
					collectionProtocol: "text-collect-v2" as const,
					phaseBEnabled,
					phaseBMode,
					phaseBMaxTokens: 64,
					inference,
					idleTimeoutMs: idleTimeoutMs ?? 15_000,
				}
			: values["no-reinference"] === true
				? { noReinference: true }
				: {}),
	});
	const outputRoot = resolve(
		(values["output-dir"] as string | undefined) ?? (values["output-root"] as string | undefined) ?? "text-runs",
	);
	const runDir = await createTextRun({ outputRoot, protocol, blind, serverProps: propsFp.raw });
	return withTextRunLock(runDir, async () => {
		const store = await RunStore.open(runDir, { repairTail: true });
		console.log(`Run ${protocol.run_id} directory ${runDir}`);
		console.log(
			`Planned ${store.blind.questions.length}, pending ${store.blind.questions.filter((q) => !store.terminals.has(q.id)).length}, thinking ${protocol.thinking}, control ${protocol.inference?.thinking_control ?? "enable_thinking"}, protocol ${protocol.collection_protocol ?? "text-collect-v1"}`,
		);
		const summary = await runBatchWithTiming(store, {
			invocation: "new",
			baseUrl,
			apiKey,
			concurrency,
		});
		console.log(
			`Planned ${summary.planned}, terminal ${summary.completed}, pending ${summary.pending}, valid submissions ${summary.valid}, anomalies ${summary.anomalies}`,
		);
		return summary.pending === 0 ? 0 : 1;
	});
}

async function score(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			"run-dir": stringOption,
			gold: stringOption,
			"out-dir": stringOption,
			"scoring-config": stringOption,
			"allow-incomplete-draft": booleanOption,
		},
	});
	const scoringConfig =
		values["scoring-config"] !== undefined
			? await readJsonInput(values["scoring-config"] as string, "scoring-config")
			: DEFAULT_SCORING_CONFIG;
	// Validate the scoring config before touching the run or gold files.
	resolveScoringConfig(scoringConfig);
	const result = await scoreTextRun({
		runDir: resolve(required(values["run-dir"] as string | undefined, "run-dir")),
		goldPath: resolve(required(values.gold as string | undefined, "gold")),
		outDir: resolve((values["out-dir"] as string | undefined) ?? "predictions"),
		scoringConfig,
		allowIncomplete: values["allow-incomplete-draft"] === true,
	});
	console.log(formatSummaryDisplay(result.document));
	console.log(`Predictions ${result.predictionsPath}`);
	console.log(`Scoring audit ${result.auditPath}`);
	return 0;
}

async function comparePredictions(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			base: stringOption,
			target: stringOption,
			blind: stringOption,
			"base-audit": stringOption,
			"target-audit": stringOption,
			out: stringOption,
			"scoring-config": stringOption,
			experiment: stringOption,
		},
	});
	const scoringConfig =
		values["scoring-config"] !== undefined
			? await readJsonInput(values["scoring-config"] as string, "scoring-config")
			: DEFAULT_SCORING_CONFIG;
	resolveScoringConfig(scoringConfig);
	const experiment = values.experiment as string | undefined;
	if (experiment !== undefined && experiment !== "E2") {
		throw new Error("--experiment must be E2 (cross-protocol comparison)");
	}
	const comparison = await comparePredictionFiles({
		basePath: resolve(required(values.base as string | undefined, "base")),
		targetPath: resolve(required(values.target as string | undefined, "target")),
		blindPath: resolve(required(values.blind as string | undefined, "blind")),
		baseAuditPath: values["base-audit"] !== undefined ? resolve(values["base-audit"] as string) : undefined,
		targetAuditPath: values["target-audit"] !== undefined ? resolve(values["target-audit"] as string) : undefined,
		scoringConfig,
		experiment,
	});
	process.stdout.write(`${formatComparisonMarkdown(comparison)}\n`);
	if (values.out !== undefined) {
		const outPath = resolve(values.out);
		await mkdir(dirname(outPath), { recursive: true });
		await writeFile(outPath, `${JSON.stringify(comparison, null, 2)}\n`, "utf8");
	}
	return 0;
}

async function sealRun(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: { "run-dir": stringOption, "receipt-out": stringOption },
	});
	const runDir = resolve(required(values["run-dir"] as string | undefined, "run-dir"));
	const receiptPath = values["receipt-out"] !== undefined ? resolve(values["receipt-out"] as string) : undefined;
	const result = await sealTextRun(runDir, receiptPath === undefined ? undefined : { receiptPath });
	console.log(`Sealed run ${result.seal.run_id} (${result.seal.terminal_count}/${result.seal.expected})`);
	console.log(`Seal ${result.sealPath}`);
	console.log(`Seal sha256 ${result.sealSha256}`);
	if (result.receiptPath !== null) {
		console.log(`Seal receipt ${result.receiptPath}`);
		console.log(`Seal receipt sha256 ${result.receiptSha256}`);
	}
	return 0;
}

export async function runTextCommand(command: string, args: string[]): Promise<number> {
	try {
		switch (command) {
			case "text-run":
				return await textRun(args);
			case "score":
				return await score(args);
			case "compare-predictions":
				return await comparePredictions(args);
			case "seal-run":
				return await sealRun(args);
			default:
				throw new Error(`Unknown text command ${command}`);
		}
	} catch (error) {
		if (error instanceof TextRunFatalError) {
			console.error(`edubench: fatal provider error: ${error.message}`);
		} else {
			console.error(`edubench: ${error instanceof Error ? error.message : String(error)}`);
		}
		return 1;
	}
}
