/** Run directory, protocol hash, lock, streaming event log, incremental terminal index and sealing. */

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	createReadStream,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	writeSync,
} from "node:fs";
import { mkdir, readdir, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import lockfile from "proper-lockfile";
import { parseBlindDataset } from "./blind.ts";
import { sanitizeServerProps, serverPropsIdentitySha256, validateSanitizedServerPropsSummary } from "./config.ts";
import { inferenceRuntime, thinkingObservation, validateInference } from "./inference.ts";
import { sha256File } from "./model-identity.ts";
import { canonicalJson, isPlainObject, sanitizeUrlForLog, sha256Hex } from "./normalization.ts";
import {
	buildInitialMessages,
	buildReinferenceMessages,
	buildRepairMessages,
	buildRequestBody,
	deriveSeed,
	MAX_REQUESTS_PER_QUESTION,
	PREDICTIONS_PROTOCOL_VERSION,
	PROMPT_VERSION,
	protocolPromptFields,
	QUESTION_USER_TEMPLATE,
	RECOVERY_VERSION,
	REINFERENCE_USER_SUFFIX,
	REPAIR_SYSTEM_PROMPT,
	REPAIR_USER_TEMPLATE,
	RUN_PROTOCOL_VERSION,
	requestSha256,
	SEED_MODE,
	SUBMIT_ANSWER_TOOLS,
	SYSTEM_PROMPTS_INITIAL,
	SYSTEM_PROMPTS_REINFERENCE,
} from "./prompts.ts";
import {
	buildAPromptMessages,
	buildPhaseBMessages,
	buildV2ARequestBody,
	buildV2BRequestBody,
	COLLECTION_PROTOCOL_V2,
	EVENT_VERSION_V2,
	IDLE_TIMEOUT_DEFAULT_MS,
	isV2Protocol,
	PHASE_B_MAX_TOKENS_CAP,
	PHASE_B_SYSTEM,
	PROMPT_VERSION_V2,
	phaseBBudget,
	phaseBModeOf,
	promptFingerprintV2,
	protocolPromptFieldsV2,
	RECOVERY_VERSION_V2,
	RUN_PROTOCOL_VERSION_V2,
	typeLabelV2,
} from "./prompts-v2.ts";
import { parsePhaseBSubmission, phaseBCandidateOf, RECOVERY_VERSION_V10, RECOVERY_VERSION_V11 } from "./recovery-v8.ts";
import {
	collectorFor,
	RECOVERY_VERSION_V12,
	RECOVERY_VERSION_V13,
	RECOVERY_VERSION_V14,
	verifyTranscription,
} from "./recovery-v12.ts";
import { contextRefusal, outputBudget, retryPlan } from "./request-policy.ts";
import {
	ANOMALY_REASONS,
	type AnomalyReason,
	type BasePhase,
	type BlindDataset,
	type BlindQuestion,
	type CompletionRequestBody,
	type DecodingConfig,
	type EventBase,
	type ImmutableProtocolFields,
	type InferenceRuntime,
	type ParsedCompletion,
	type PhaseBMode,
	type PredictionSplit,
	type RecoveryDecisionEvent,
	type RequestIntentEvent,
	type RequestResultEvent,
	type RunEvent,
	type TerminalState,
	type TextProtocol,
	type ThinkingMode,
} from "./types.ts";

export class StorageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StorageError";
	}
}

const SHA_PATTERN = /^[a-f0-9]{64}$/;
const COMMIT_PATTERN = /^[a-f0-9]{40}$/;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_RETAINED_EVENT_CHARS = 8_000_000;
const TERMINAL_SNAPSHOT_INTERVAL = 500;

export type BuildProtocolInput = {
	readonly runId: string;
	readonly split: PredictionSplit;
	readonly modelId: string;
	readonly modelVersion: string;
	readonly datasetVersion: string;
	readonly datasetSha256: string;
	readonly datasetCount: number;
	readonly thinking: ThinkingMode;
	readonly decoding: DecodingConfig;
	readonly concurrency: number;
	readonly backendBuild: string | null;
	readonly baseUrl: string;
	readonly retryBackoffMs: number;
	readonly timeoutMs: number;
	readonly codeCommit?: string | null;
	readonly modelSha256?: string | null;
	readonly chatTemplateSha256?: string | null;
	readonly serverPropsSha256?: string | null;
	readonly collectionProtocol?: "text-collect-v2";
	readonly phaseBEnabled?: boolean;
	readonly phaseBMode?: PhaseBMode;
	readonly phaseBMaxTokens?: number;
	readonly idleTimeoutMs?: number;
	readonly inference?: Partial<InferenceRuntime>;
	readonly noReinference?: boolean;
};

export function generateRunId(now: Date = new Date()): string {
	const stamp = now
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}Z$/, "Z");
	return `${stamp}-${randomUUID().slice(0, 8)}`;
}

export function buildProtocol(input: BuildProtocolInput): TextProtocol {
	if (!RUN_ID_PATTERN.test(input.runId)) {
		throw new StorageError("run_id must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}");
	}
	// Runtime JS callers from older build scripts may omit presence_penalty; defaults to 0 here while
	// validateProtocol always requires the explicit numeric field in persisted protocol.json files.
	const decoding: DecodingConfig = { ...input.decoding, presence_penalty: input.decoding.presence_penalty ?? 0 };
	const v2 = input.collectionProtocol === COLLECTION_PROTOCOL_V2;
	const promptFields = v2 ? protocolPromptFieldsV2() : protocolPromptFields();
	const phaseBMode: PhaseBMode | undefined = v2
		? (input.phaseBMode ?? (input.phaseBEnabled === false ? "off" : "active"))
		: undefined;
	const v2Extra = v2
		? {
				phase_b_enabled: phaseBMode !== "off",
				phase_b_mode: phaseBMode,
				phase_b_max_tokens: input.phaseBMaxTokens ?? PHASE_B_MAX_TOKENS_CAP,
				idle_timeout_ms: input.idleTimeoutMs ?? Math.min(input.timeoutMs, IDLE_TIMEOUT_DEFAULT_MS),
				inference: inferenceRuntime(input.timeoutMs, input.inference),
			}
		: {};
	const noReinferenceExtra = !v2 && input.noReinference === true ? { no_reinference: true } : {};
	const immutable: ImmutableProtocolFields = {
		...promptFields,
		...v2Extra,
		...noReinferenceExtra,
		run_id: input.runId,
		split: input.split,
		model_id: input.modelId,
		model_version: input.modelVersion,
		dataset_version: input.datasetVersion,
		dataset_sha256: input.datasetSha256,
		dataset_count: input.datasetCount,
		thinking: input.thinking,
		max_requests_per_question: MAX_REQUESTS_PER_QUESTION,
		retry_backoff_ms: input.retryBackoffMs,
		timeout_ms: input.timeoutMs,
		decoding,
		backend_build: input.backendBuild,
		concurrency: input.concurrency,
		base_url: sanitizeUrlForLog(input.baseUrl),
		code_commit: input.codeCommit === undefined ? codeCommit() : input.codeCommit,
		model_sha256: input.modelSha256 ?? null,
		chat_template_sha256: input.chatTemplateSha256 ?? null,
		server_props_sha256: input.serverPropsSha256 ?? null,
	};
	const protocolHash = hashProtocolFields(immutable);
	return {
		...immutable,
		protocol_hash: protocolHash,
	};
}

function immutableFields(protocol: TextProtocol): ImmutableProtocolFields {
	const base: ImmutableProtocolFields = {
		protocol_version: protocol.protocol_version,
		run_protocol_version: protocol.run_protocol_version,
		run_id: protocol.run_id,
		split: protocol.split,
		model_id: protocol.model_id,
		model_version: protocol.model_version,
		dataset_version: protocol.dataset_version,
		dataset_sha256: protocol.dataset_sha256,
		dataset_count: protocol.dataset_count,
		thinking: protocol.thinking,
		prompt_version: protocol.prompt_version,
		prompt_sha256: protocol.prompt_sha256,
		tool_schema_sha256: protocol.tool_schema_sha256,
		recovery_version: protocol.recovery_version,
		...(protocol.no_reinference === true ? { no_reinference: true } : {}),
		max_requests_per_question: protocol.max_requests_per_question,
		retry_backoff_ms: protocol.retry_backoff_ms,
		timeout_ms: protocol.timeout_ms,
		decoding: protocol.decoding,
		backend_build: protocol.backend_build,
		concurrency: protocol.concurrency,
		base_url: protocol.base_url,
		code_commit: protocol.code_commit,
		model_sha256: protocol.model_sha256,
		chat_template_sha256: protocol.chat_template_sha256,
		server_props_sha256: protocol.server_props_sha256,
	};
	if (!isV2Protocol(protocol)) return base;
	return {
		...base,
		collection_protocol: protocol.collection_protocol,
		event_version: protocol.event_version,
		phase_b_enabled: protocol.phase_b_enabled,
		phase_b_mode: protocol.phase_b_mode,
		phase_b_max_tokens: protocol.phase_b_max_tokens,
		idle_timeout_ms: protocol.idle_timeout_ms,
		...(protocol.inference ? { inference: protocol.inference } : {}),
	};
}

function hashProtocolFields(fields: ImmutableProtocolFields): string {
	return sha256Hex(canonicalJson(fields));
}

export function protocolHashFor(protocol: TextProtocol): string {
	return hashProtocolFields(immutableFields(protocol));
}

function requireShaOrNull(value: unknown, label: string): void {
	if (value === null) return;
	if (typeof value !== "string" || !SHA_PATTERN.test(value)) throw new StorageError(`Invalid ${label}`);
}

export function validateProtocol(value: unknown): TextProtocol {
	if (!isPlainObject(value)) throw new StorageError("protocol.json must be a JSON object");
	const required = [
		"protocol_version",
		"run_protocol_version",
		"run_id",
		"split",
		"model_id",
		"model_version",
		"dataset_version",
		"dataset_sha256",
		"dataset_count",
		"thinking",
		"prompt_version",
		"prompt_sha256",
		"tool_schema_sha256",
		"recovery_version",
		"max_requests_per_question",
		"retry_backoff_ms",
		"timeout_ms",
		"decoding",
		"concurrency",
		"backend_build",
		"base_url",
		"code_commit",
		"model_sha256",
		"chat_template_sha256",
		"server_props_sha256",
		"protocol_hash",
	] as const;
	for (const key of required) {
		if (!(key in value)) throw new StorageError(`protocol.json missing field "${key}"`);
	}
	if (value.protocol_version !== PREDICTIONS_PROTOCOL_VERSION) throw new StorageError("Unsupported protocol_version");
	if (value.run_protocol_version !== RUN_PROTOCOL_VERSION && value.run_protocol_version !== RUN_PROTOCOL_VERSION_V2) {
		throw new StorageError("Unsupported run_protocol_version");
	}
	const protocolIsV2 = value.run_protocol_version === RUN_PROTOCOL_VERSION_V2;
	if (protocolIsV2) {
		for (const key of [
			"collection_protocol",
			"event_version",
			"phase_b_enabled",
			"phase_b_mode",
			"phase_b_max_tokens",
			"idle_timeout_ms",
		] as const) {
			if (!(key in value)) throw new StorageError(`protocol.json missing field "${key}"`);
		}
	}
	if (typeof value.run_id !== "string" || !RUN_ID_PATTERN.test(value.run_id)) throw new StorageError("Invalid run_id");
	if (value.split !== "train" && value.split !== "dev" && value.split !== "test")
		throw new StorageError("Invalid split");
	if (typeof value.model_id !== "string" || value.model_id.trim().length === 0)
		throw new StorageError("Invalid model_id");
	if (typeof value.model_version !== "string" || value.model_version.trim().length === 0) {
		throw new StorageError("Invalid model_version");
	}
	if (typeof value.dataset_version !== "string" || value.dataset_version.trim().length === 0) {
		throw new StorageError("Invalid dataset_version");
	}
	if (typeof value.dataset_sha256 !== "string" || !SHA_PATTERN.test(value.dataset_sha256)) {
		throw new StorageError("Invalid dataset_sha256");
	}
	if (!Number.isInteger(value.dataset_count) || (value.dataset_count as number) <= 0) {
		throw new StorageError("Invalid dataset_count");
	}
	if (value.thinking !== "off" && value.thinking !== "high") throw new StorageError("Invalid thinking mode");
	if (protocolIsV2) {
		if (value.prompt_version !== PROMPT_VERSION_V2) throw new StorageError("Unsupported prompt_version");
		if (typeof value.prompt_sha256 !== "string" || !SHA_PATTERN.test(value.prompt_sha256)) {
			throw new StorageError("Invalid prompt_sha256");
		}
		if (typeof value.tool_schema_sha256 !== "string" || !SHA_PATTERN.test(value.tool_schema_sha256)) {
			throw new StorageError("Invalid tool_schema_sha256");
		}
		const currentV2 = promptFingerprintV2();
		if (value.prompt_sha256 !== currentV2.promptSha256 || value.tool_schema_sha256 !== currentV2.toolSchemaSha256) {
			throw new StorageError("Saved prompt or tool schema fingerprint does not match this build");
		}
		if (
			value.recovery_version !== RECOVERY_VERSION_V2 &&
			value.recovery_version !== RECOVERY_VERSION_V12 &&
			value.recovery_version !== RECOVERY_VERSION_V13 &&
			value.recovery_version !== RECOVERY_VERSION_V14 &&
			value.recovery_version !== RECOVERY_VERSION_V10 &&
			value.recovery_version !== RECOVERY_VERSION_V11
		) {
			throw new StorageError("Unsupported recovery_version");
		}
		if (value.collection_protocol !== COLLECTION_PROTOCOL_V2)
			throw new StorageError("Unsupported collection_protocol");
		if (value.event_version !== EVENT_VERSION_V2) throw new StorageError("Unsupported event_version");
		if (typeof value.phase_b_enabled !== "boolean") throw new StorageError("Invalid phase_b_enabled");
		if (value.phase_b_mode !== "off" && value.phase_b_mode !== "shadow" && value.phase_b_mode !== "active") {
			throw new StorageError("Invalid phase_b_mode");
		}
		if (value.phase_b_enabled !== (value.phase_b_mode !== "off")) {
			throw new StorageError("phase_b_enabled must match phase_b_mode");
		}
		if (
			!Number.isInteger(value.phase_b_max_tokens) ||
			(value.phase_b_max_tokens as number) < 1 ||
			(value.phase_b_max_tokens as number) > PHASE_B_MAX_TOKENS_CAP
		) {
			throw new StorageError("Invalid phase_b_max_tokens");
		}
		if (!Number.isInteger(value.idle_timeout_ms) || (value.idle_timeout_ms as number) <= 0) {
			throw new StorageError("Invalid idle_timeout_ms");
		}
	} else {
		if (value.prompt_version !== PROMPT_VERSION) throw new StorageError("Unsupported prompt_version");
		if (typeof value.prompt_sha256 !== "string" || !SHA_PATTERN.test(value.prompt_sha256)) {
			throw new StorageError("Invalid prompt_sha256");
		}
		if (typeof value.tool_schema_sha256 !== "string" || !SHA_PATTERN.test(value.tool_schema_sha256)) {
			throw new StorageError("Invalid tool_schema_sha256");
		}
		const currentFingerprints = protocolPromptFields();
		if (
			value.prompt_sha256 !== currentFingerprints.prompt_sha256 ||
			value.tool_schema_sha256 !== currentFingerprints.tool_schema_sha256
		) {
			throw new StorageError("Saved prompt or tool schema fingerprint does not match this build");
		}
		if (value.recovery_version !== RECOVERY_VERSION) throw new StorageError("Unsupported recovery_version");
	}
	if ("no_reinference" in value && typeof value.no_reinference !== "boolean") {
		throw new StorageError("Invalid no_reinference");
	}
	if (value.max_requests_per_question !== MAX_REQUESTS_PER_QUESTION) {
		throw new StorageError("Unsupported max_requests_per_question");
	}
	if (!Number.isInteger(value.retry_backoff_ms) || (value.retry_backoff_ms as number) < 0) {
		throw new StorageError("Invalid retry_backoff_ms");
	}
	if (!Number.isInteger(value.timeout_ms) || (value.timeout_ms as number) <= 0)
		throw new StorageError("Invalid timeout_ms");
	if (protocolIsV2 && (value.idle_timeout_ms as number) > (value.timeout_ms as number)) {
		throw new StorageError("idle_timeout_ms cannot exceed timeout_ms");
	}
	if (!Number.isInteger(value.concurrency) || (value.concurrency as number) <= 0) {
		throw new StorageError("Invalid concurrency");
	}
	if (value.backend_build !== null && (typeof value.backend_build !== "string" || value.backend_build.trim() === "")) {
		throw new StorageError("Invalid backend_build");
	}
	if (typeof value.base_url !== "string") throw new StorageError("Invalid base_url");
	if (
		value.code_commit !== null &&
		(typeof value.code_commit !== "string" || !COMMIT_PATTERN.test(value.code_commit))
	) {
		throw new StorageError("Invalid code_commit");
	}
	requireShaOrNull(value.model_sha256, "model_sha256");
	requireShaOrNull(value.chat_template_sha256, "chat_template_sha256");
	requireShaOrNull(value.server_props_sha256, "server_props_sha256");
	if (value.split === "test") {
		// Formal test runs must bind code commit, model weights, server template/build and server props.
		if (value.code_commit === null || value.model_sha256 === null || value.chat_template_sha256 === null) {
			throw new StorageError("Formal test protocol requires code_commit, model_sha256 and chat_template_sha256");
		}
		if (value.server_props_sha256 === null || value.backend_build === null) {
			throw new StorageError("Formal test protocol requires server_props_sha256 and backend_build");
		}
	}
	const decoding = value.decoding;
	if (!isPlainObject(decoding)) throw new StorageError("Invalid decoding");
	for (const key of ["temperature", "top_p", "top_k", "min_p"]) {
		if (typeof decoding[key] !== "number" || !Number.isFinite(decoding[key])) {
			throw new StorageError(`Invalid decoding.${key}`);
		}
	}
	if (
		typeof decoding.presence_penalty !== "number" ||
		!Number.isFinite(decoding.presence_penalty) ||
		decoding.presence_penalty < 0 ||
		decoding.presence_penalty > 2
	) {
		throw new StorageError("Invalid decoding.presence_penalty");
	}
	if (!Number.isInteger(decoding.max_tokens) || (decoding.max_tokens as number) <= 0) {
		throw new StorageError("Invalid decoding.max_tokens");
	}
	if (decoding.seed_mode !== SEED_MODE) throw new StorageError("Invalid decoding.seed_mode");
	if (typeof value.protocol_hash !== "string" || !SHA_PATTERN.test(value.protocol_hash)) {
		throw new StorageError("Invalid protocol_hash");
	}
	const protocol = value as unknown as TextProtocol;
	if (
		protocol.recovery_version === RECOVERY_VERSION_V2 ||
		protocol.recovery_version === RECOVERY_VERSION_V14 ||
		protocol.recovery_version === RECOVERY_VERSION_V13 ||
		protocol.recovery_version === RECOVERY_VERSION_V12
	) {
		if (protocol.inference?.backend === "openai-compatible" && (decoding.top_k !== 0 || decoding.min_p !== 0))
			throw new StorageError("Portable OpenAI protocol cannot claim top_k or min_p controls");
		if (protocol.timeout_ms > 2147483647 || protocol.retry_backoff_ms > 2147483647)
			throw new StorageError("Timeout outside timer range");
		validateInference(protocol.inference, protocol.thinking, protocol.timeout_ms, protocol.concurrency);
	} else if ("inference" in value) throw new StorageError("Inference runtime requires the current recovery version");
	const expected = protocolHashFor(protocol);
	if (expected !== protocol.protocol_hash) throw new StorageError("Saved protocol hash mismatch");
	return protocol;
}

async function atomicWrite(path: string, content: string | Uint8Array): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { flag: "wx", flush: true, mode: 0o600 });
		await rename(temporary, path);
	} finally {
		if (existsSync(temporary)) await rm(temporary, { force: true });
	}
}

async function readJsonFile(path: string): Promise<unknown> {
	return JSON.parse(await readFile(path, "utf8")) as unknown;
}

export async function withTextRunLock<T>(directory: string, action: () => Promise<T>): Promise<T> {
	const release = await lockfile.lock(directory, {
		stale: 10_000,
		retries: { retries: 3, minTimeout: 200, maxTimeout: 200 },
	});
	try {
		return await action();
	} finally {
		await release();
	}
}

function runRepoGit(args: readonly string[]): string {
	const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
	const candidates = new Set<string>(["git"]);
	if (process.platform === "win32") {
		for (const base of [
			process.env.ProgramFiles,
			process.env["ProgramFiles(x86)"],
			process.env.LOCALAPPDATA,
			"C:\\Program Files",
			"C:\\Program Files (x86)",
		]) {
			if (!base) continue;
			for (const suffix of ["Git\\cmd\\git.exe", "Git\\bin\\git.exe", "Programs\\Git\\cmd\\git.exe"]) {
				candidates.add(`${base}\\${suffix}`);
			}
		}
	}
	let lastError: unknown;
	for (const executable of candidates) {
		if (executable !== "git" && !existsSync(executable)) continue;
		try {
			return execFileSync(executable, args, {
				cwd: repoRoot,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
		} catch (error) {
			lastError = error;
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	throw lastError instanceof Error ? lastError : new Error("git executable not found");
}

export function codeCommit(): string | null {
	try {
		return runRepoGit(["rev-parse", "HEAD"]);
	} catch {
		return null;
	}
}

export function isGitWorktreeClean(): boolean {
	try {
		return runRepoGit(["status", "--porcelain=v1"]).length === 0;
	} catch {
		return false;
	}
}

export { sha256File } from "./model-identity.ts";

/** Timing record written after the final store.flush() for same-process monotonic timing. */
export type RunTimingRecord = {
	readonly schema: "text-run-timing-v1";
	readonly run_id: string;
	readonly invocation: "new" | "resume";
	readonly started_at: string;
	readonly ended_at: string;
	readonly started_mono_ms: number;
	readonly ended_mono_ms: number;
	readonly wall_ms: number;
	readonly first_request_started_mono_ms: number | null;
	readonly last_request_finished_mono_ms: number | null;
	readonly first_request_offset_ms: number | null;
	readonly last_request_finished_offset_ms: number | null;
	readonly last_request_to_flush_ms: number | null;
	readonly physical_requests: number;
	readonly flushed: true;
	readonly planned: number;
	readonly completed: number;
	readonly pending: number;
	readonly valid: number;
	readonly anomalies: number;
};

export async function writeRunTiming(runDirInput: string, record: RunTimingRecord): Promise<string> {
	const runDir = resolve(runDirInput);
	const path = join(runDir, "timing.json");
	await atomicWrite(path, `${JSON.stringify(record, null, 2)}\n`);
	return path;
}

export function buildSnapshotFields(
	protocol: TextProtocol,
	extra?: { readonly sanitizedServerProps?: Record<string, unknown> },
): Record<string, unknown> {
	const v2 = isV2Protocol(protocol);
	return {
		protocol,
		prompts: v2
			? {
					version: protocol.prompt_version,
					implementation: "literal-interpolation-v2",
					aSystemPrompt: `${protocol.prompt_version}:solve-then-state-final`,
					phaseBSystemPrompt: `${protocol.prompt_version}:strict-transcription`,
					phaseBEnabled: protocol.phase_b_enabled,
					phaseBMaxTokens: protocol.phase_b_max_tokens,
					collectionProtocol: protocol.collection_protocol,
					eventVersion: protocol.event_version,
				}
			: {
					version: protocol.prompt_version,
					implementation: "literal-interpolation-v1",
					initialSystem: SYSTEM_PROMPTS_INITIAL,
					questionUserTemplate: QUESTION_USER_TEMPLATE,
					repairSystem: REPAIR_SYSTEM_PROMPT,
					repairUserTemplate: REPAIR_USER_TEMPLATE,
					reinfrenceSystem: SYSTEM_PROMPTS_REINFERENCE,
					reinfrenceUserSuffix: REINFERENCE_USER_SUFFIX,
				},
		toolSchema: v2 ? null : SUBMIT_ANSWER_TOOLS,
		runtime: {
			node: process.version,
			platform: process.platform,
			arch: process.arch,
		},
		code: { commit: protocol.code_commit ?? codeCommit() },
		endpoint: { base_url: sanitizeUrlForLog(protocol.base_url) },
		backend_build: protocol.backend_build,
		...(extra?.sanitizedServerProps === undefined ? {} : { server_props: extra.sanitizedServerProps }),
	};
}

export async function createTextRun(input: {
	readonly outputRoot: string;
	readonly protocol: TextProtocol;
	readonly blind: BlindDataset;
	readonly serverProps?: unknown;
}): Promise<string> {
	if ("sanitizedServerProps" in (input as unknown as Record<string, unknown>)) {
		throw new StorageError("sanitizedServerProps is not accepted; pass raw serverProps for sanitization");
	}
	// Single checked entry: raw server props are sanitized here and must match the protocol's stable bindings.
	let sanitizedServerProps: Record<string, unknown> | undefined;
	if (input.serverProps !== undefined) {
		sanitizedServerProps = sanitizeServerProps(input.serverProps);
		const identity = serverPropsIdentitySha256(sanitizedServerProps);
		if (input.protocol.server_props_sha256 === null) {
			throw new StorageError("Protocol must bind server_props_sha256 when server props are provided");
		}
		if (input.protocol.server_props_sha256 !== identity) {
			throw new StorageError("Protocol server_props_sha256 does not match supplied server props");
		}
		const templateSha =
			typeof sanitizedServerProps.chat_template_sha256 === "string"
				? sanitizedServerProps.chat_template_sha256
				: null;
		if (input.protocol.chat_template_sha256 !== templateSha) {
			throw new StorageError("Protocol chat_template_sha256 does not match supplied server props");
		}
	} else if (input.protocol.server_props_sha256 !== null || input.protocol.chat_template_sha256 !== null) {
		throw new StorageError("Protocol binds server props fingerprints but no serverProps were provided");
	}
	const root = resolve(input.outputRoot);
	await mkdir(root, { recursive: true });
	const runDir = join(root, `run-${input.protocol.run_id}`);
	try {
		await mkdir(runDir, { recursive: false });
	} catch {
		throw new StorageError(`Run directory already exists: ${runDir}`);
	}
	try {
		await atomicWrite(join(runDir, "protocol.json"), `${JSON.stringify(input.protocol, null, 2)}\n`);
		await atomicWrite(join(runDir, "blind-source.json"), input.blind.text);
		await atomicWrite(join(runDir, "events.jsonl"), "");
		await atomicWrite(join(runDir, "terminals.json"), "{}\n");
		await atomicWrite(
			join(runDir, "snapshot.json"),
			`${JSON.stringify(buildSnapshotFields(input.protocol, { sanitizedServerProps }), null, 2)}\n`,
		);
		return runDir;
	} catch (error) {
		await rm(runDir, { recursive: true, force: true });
		throw error;
	}
}

export async function loadRunFiles(runDirInput: string): Promise<{
	readonly runDir: string;
	readonly protocol: TextProtocol;
	readonly blind: BlindDataset;
	readonly snapshot: unknown;
}> {
	const runDir = resolve(runDirInput);
	let protocolRaw: unknown;
	try {
		protocolRaw = await readJsonFile(join(runDir, "protocol.json"));
	} catch {
		throw new StorageError("Cannot read protocol.json from run directory");
	}
	const protocol = validateProtocol(protocolRaw);
	const blindBytes = await readFile(join(runDir, "blind-source.json"));
	const blindSha = sha256Hex(blindBytes);
	if (blindSha !== protocol.dataset_sha256)
		throw new StorageError("Saved blind snapshot hash does not match protocol");
	let blindText: string;
	try {
		blindText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(blindBytes);
	} catch {
		throw new StorageError("Saved blind snapshot is not valid UTF-8");
	}
	const blind = parseBlindDataset(blindText, { split: protocol.split });
	if (blind.questions.length !== protocol.dataset_count) {
		throw new StorageError("Saved blind snapshot count does not match protocol");
	}
	if (blind.sha256 !== protocol.dataset_sha256) throw new StorageError("Blind snapshot fingerprint mismatch");
	let snapshot: unknown;
	try {
		snapshot = await readJsonFile(join(runDir, "snapshot.json"));
	} catch {
		throw new StorageError("Cannot read or parse snapshot.json from run directory");
	}
	if (!isPlainObject(snapshot)) throw new StorageError("snapshot.json must be a JSON object");
	if (!isPlainObject(snapshot.protocol) || canonicalJson(snapshot.protocol) !== canonicalJson(protocol)) {
		throw new StorageError("snapshot.json protocol does not match protocol.json");
	}
	if ("server_props" in snapshot) {
		let validatedProps: Record<string, unknown>;
		try {
			validatedProps = validateSanitizedServerPropsSummary(snapshot.server_props);
		} catch (error) {
			throw new StorageError(
				`snapshot.json server_props is invalid: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const identity = serverPropsIdentitySha256(validatedProps);
		if (protocol.server_props_sha256 === null || protocol.server_props_sha256 !== identity) {
			throw new StorageError("snapshot.json server_props fingerprint does not match protocol");
		}
		const templateSha =
			typeof validatedProps.chat_template_sha256 === "string" ? validatedProps.chat_template_sha256 : null;
		if (protocol.chat_template_sha256 !== templateSha) {
			throw new StorageError("snapshot.json chat template fingerprint does not match protocol");
		}
	} else if (protocol.server_props_sha256 !== null || protocol.chat_template_sha256 !== null) {
		throw new StorageError("snapshot.json is missing bound server_props");
	}
	return { runDir, protocol, blind, snapshot };
}

export type QuestionAttemptMeta = {
	readonly intentCount: number;
	readonly resultCount: number;
	readonly responseCount: number;
	readonly openIntentCount: number;
	readonly fatalError: boolean;
	readonly terminated: boolean;
	readonly terminal: TerminalState | null;
};

const EMPTY_QUESTION_META: QuestionAttemptMeta = {
	intentCount: 0,
	resultCount: 0,
	responseCount: 0,
	openIntentCount: 0,
	fatalError: false,
	terminated: false,
	terminal: null,
};

type MutableQuestionMeta = {
	intentCount: number;
	resultCount: number;
	responseCount: number;
	completeResponseCount: number;
	openIntentCount: number;
	fatalError: boolean;
	terminated: boolean;
	terminal: TerminalState | null;
	lastAttemptId: string | null;
	lastBasePhase: BasePhase | null;
};

type EventStats = {
	readonly eventCount: number;
	readonly intentCount: number;
	readonly resultCount: number;
	readonly responseCount: number;
	readonly rawResponsesSha256: string;
};

function summarizeEvent(event: RunEvent): RunEvent {
	if (event.type === "request_intent") {
		const { request: _request, ...rest } = event;
		return rest as unknown as RunEvent;
	}
	if (event.type === "request_result") {
		const { response: _response, raw_text: _rawText, ...rest } = event;
		return rest as unknown as RunEvent;
	}
	return event;
}

export class RunStore {
	readonly runDir: string;
	readonly protocol: TextProtocol;
	readonly blind: BlindDataset;
	readonly snapshot: unknown;
	readonly terminals: Map<string, TerminalState>;
	readonly eventsPath: string;
	readonly terminalsPath: string;
	readonly eventStats: EventStats;
	events: RunEvent[];
	private readonly eventsByQuestion: Map<string, RunEvent[]>;
	private readonly questionMeta: Map<string, MutableQuestionMeta>;
	private nextSeq: number;
	private terminalWriteChain: Promise<void>;
	private terminalsDirty: boolean;
	private retainedHeavyChars: number;
	private readonly blindIds: Set<string>;
	private readonly streamDescriptors = new Map<string, number>();

	private constructor(input: {
		runDir: string;
		protocol: TextProtocol;
		blind: BlindDataset;
		snapshot: unknown;
		events: RunEvent[];
		eventsByQuestion: Map<string, RunEvent[]>;
		questionMeta: Map<string, MutableQuestionMeta>;
		terminals: Map<string, TerminalState>;
		eventStats: EventStats;
	}) {
		this.runDir = input.runDir;
		this.protocol = input.protocol;
		this.blind = input.blind;
		this.blindIds = new Set(input.blind.questions.map((q) => q.id));
		this.snapshot = input.snapshot;
		this.events = input.events;
		this.eventsByQuestion = input.eventsByQuestion;
		this.questionMeta = input.questionMeta;
		this.terminals = input.terminals;
		this.eventStats = input.eventStats;
		this.eventsPath = join(input.runDir, "events.jsonl");
		this.terminalsPath = join(input.runDir, "terminals.json");
		this.nextSeq = input.eventStats.eventCount === 0 ? 1 : input.eventStats.eventCount + 1;
		this.terminalWriteChain = Promise.resolve();
		this.terminalsDirty = false;
		this.retainedHeavyChars = 0;
	}

	static async open(
		runDirInput: string,
		options: { readonly repairTail: boolean; readonly readOnly?: boolean },
	): Promise<RunStore> {
		const files = await loadRunFiles(runDirInput);
		if (options.readOnly !== true && existsSync(join(files.runDir, "seal.json"))) {
			throw new StorageError("Run is sealed and cannot be modified; use read-only scoring or compare");
		}
		const eventsPath = join(files.runDir, "events.jsonl");
		const streamed = await readEventsStreaming(eventsPath, files.protocol, files.blind, options.repairTail);
		if (streamed.needsRewrite) {
			if (options.readOnly === true) {
				throw new StorageError("events.jsonl requires tail repair; resume or reopen in write mode first");
			}
			if (streamed.truncateToBytes !== null) {
				await truncate(eventsPath, streamed.truncateToBytes);
			} else {
				appendFileSync(eventsPath, "\n", { encoding: "utf8", flush: true });
			}
		}
		const terminals = await loadTerminals(files.runDir, files.blind, streamed.terminals, options.readOnly === true);
		return new RunStore({
			runDir: files.runDir,
			protocol: files.protocol,
			blind: files.blind,
			snapshot: files.snapshot,
			events: streamed.events,
			eventsByQuestion: streamed.activeByQuestion,
			questionMeta: streamed.questionMeta,
			terminals,
			eventStats: {
				eventCount: streamed.eventStats.eventCount,
				intentCount: streamed.eventStats.intentCount,
				resultCount: streamed.eventStats.resultCount,
				responseCount: streamed.eventStats.responseCount,
				rawResponsesSha256: streamed.eventStats.rawResponsesSha256,
			},
		});
	}

	appendIntent(input: Omit<Omit<RequestIntentEvent, "type">, "seq" | "run_id" | "ts">): RequestIntentEvent {
		return this.append({ ...input, type: "request_intent" } as unknown as RunEvent) as RequestIntentEvent;
	}

	appendResult(input: Omit<Omit<RequestResultEvent, "type">, "seq" | "run_id" | "ts">): RequestResultEvent {
		return this.append({ ...input, type: "request_result" } as unknown as RunEvent) as RequestResultEvent;
	}

	appendDecision(input: Omit<Omit<RecoveryDecisionEvent, "type">, "seq" | "run_id" | "ts">): RecoveryDecisionEvent {
		return this.append({
			...input,
			type: "recovery_decision",
		} as unknown as RunEvent) as RecoveryDecisionEvent;
	}

	/** Write through to the OS for process-crash recovery. Sync the descriptor before committing its result. */
	appendStreamRecord(attemptId: string, record: unknown): void {
		if (!RUN_ID_PATTERN.test(attemptId)) throw new StorageError("Invalid stream attempt_id");
		let fd = this.streamDescriptors.get(attemptId);
		if (fd === undefined) {
			const dir = join(this.runDir, "streams");
			mkdirSync(dir, { recursive: true });
			fd = openSync(join(dir, `${attemptId}.jsonl`), "a", 0o600);
			this.streamDescriptors.set(attemptId, fd);
		}
		const bytes = Buffer.from(`${JSON.stringify({ attempt_id: attemptId, ts: new Date().toISOString(), record })}\n`);
		for (let offset = 0; offset < bytes.length; ) {
			const written = writeSync(fd, bytes, offset, bytes.length - offset);
			if (!written) throw new StorageError("Short stream write");
			offset += written;
		}
	}
	finishStream(attemptId: string): void {
		const fd = this.streamDescriptors.get(attemptId);
		if (fd === undefined) return;
		this.streamDescriptors.delete(attemptId);
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}

	private append(input: RunEvent): RunEvent {
		const { question_id: questionId, ...rest } = input as RunEvent & { readonly type: string };
		const base: EventBase = {
			seq: this.nextSeq++,
			run_id: this.protocol.run_id,
			ts: new Date().toISOString(),
			question_id: questionId,
		};
		const event = { ...base, ...rest } as RunEvent;
		const line = JSON.stringify(event);
		appendFileSync(this.eventsPath, `${line}\n`, { encoding: "utf8", flush: true });
		this.events.push(event);
		this.retainedHeavyChars += line.length;
		if (event.type !== "terminal") {
			const list = this.eventsByQuestion.get(event.question_id);
			if (list) list.push(event);
			else this.eventsByQuestion.set(event.question_id, [event]);
		}
		if (this.retainedHeavyChars > MAX_RETAINED_EVENT_CHARS) this.compactRetainedEvents();
		return event;
	}

	private compactRetainedEvents(): void {
		const activeIds = new Set(this.eventsByQuestion.keys());
		let retainedHeavy = 0;
		for (let index = 0; index < this.events.length; index++) {
			const event = this.events[index];
			if (activeIds.has(event.question_id) && event.type !== "terminal") {
				retainedHeavy += JSON.stringify(event).length;
				continue;
			}
			this.events[index] = summarizeEvent(event);
		}
		this.retainedHeavyChars = retainedHeavy;
	}

	attemptInfo(questionId: string): QuestionAttemptMeta {
		const meta = this.questionMeta.get(questionId);
		if (!meta) return EMPTY_QUESTION_META;
		return {
			intentCount: meta.intentCount,
			resultCount: meta.resultCount,
			responseCount: meta.responseCount,
			openIntentCount: meta.openIntentCount,
			fatalError: meta.fatalError,
			terminated: meta.terminated,
			terminal: meta.terminal,
		};
	}

	private persistTerminals(): Promise<void> {
		if (!this.terminalsDirty) return this.terminalWriteChain;
		const content = `${JSON.stringify(Object.fromEntries(this.terminals), null, 2)}\n`;
		this.terminalsDirty = false;
		this.terminalWriteChain = this.terminalWriteChain.then(() => atomicWrite(this.terminalsPath, content));
		return this.terminalWriteChain;
	}

	async writeTerminal(terminal: TerminalState): Promise<void> {
		validateTerminal(terminal, this.blindIds);
		const existing = this.terminals.get(terminal.question_id);
		if (existing) {
			if (canonicalJson(existing) === canonicalJson(terminal)) return;
			throw new StorageError(`Conflicting terminal state for question ${terminal.question_id}`);
		}
		this.append({
			type: "terminal",
			question_id: terminal.question_id,
			terminal,
			...(isV2Protocol(this.protocol)
				? {
						collection_stage: terminal.collection_stage ?? "FINAL",
						recovery_kind: terminal.recovery_kind ?? "none",
					}
				: {}),
		} as unknown as RunEvent);
		this.terminals.set(terminal.question_id, terminal);
		this.terminalsDirty = true;
		this.eventsByQuestion.delete(terminal.question_id);
		if (this.terminals.size % TERMINAL_SNAPSHOT_INTERVAL === 0) {
			await this.persistTerminals();
		}
	}

	async flush(): Promise<void> {
		for (const id of this.streamDescriptors.keys()) this.finishStream(id);
		if (this.terminalsDirty) {
			await this.persistTerminals();
		} else {
			await this.terminalWriteChain;
		}
	}

	eventsFor(questionId: string): readonly RunEvent[] {
		return this.eventsByQuestion.get(questionId) ?? [];
	}
}

function validateTerminal(terminal: TerminalState, ids: { has(id: string): boolean }): void {
	if (typeof terminal.question_id !== "string" || !ids.has(terminal.question_id)) {
		throw new StorageError("Terminal references unknown question id");
	}
	if (terminal.outcome !== "valid" && terminal.outcome !== "anomaly")
		throw new StorageError("Invalid terminal outcome");
	if (terminal.outcome === "valid") {
		if (
			!Array.isArray(terminal.prediction) ||
			terminal.prediction.length === 0 ||
			!terminal.prediction.every((v) => typeof v === "string")
		) {
			throw new StorageError("Valid terminal must have a non-empty string prediction");
		}
		if (terminal.anomaly_reason !== null) throw new StorageError("Valid terminal must not have an anomaly reason");
	} else {
		if (terminal.prediction !== null) throw new StorageError("Anomaly terminal must have prediction null");
		if (!ANOMALY_REASONS.includes(terminal.anomaly_reason as AnomalyReason)) {
			throw new StorageError("Invalid anomaly reason");
		}
	}
	if (typeof terminal.attempted !== "boolean") throw new StorageError("Invalid terminal attempted flag");
	if (typeof terminal.source !== "string" || typeof terminal.stage !== "string")
		throw new StorageError("Invalid terminal provenance");
	if (!Number.isInteger(terminal.attempts_used) || terminal.attempts_used < 0 || terminal.attempts_used > 3) {
		throw new StorageError("Invalid terminal attempts_used");
	}
}

const EVENT_TYPES = new Set(["request_intent", "request_result", "recovery_decision", "terminal"]);
const BASE_PHASES = new Set(["r0", "r2_repair", "r3_reinference"]);
const ATTEMPT_PHASES = new Set(["r0", "r2_repair", "r3_reinference", "t_retry"]);
const V2_BASE_PHASES = new Set(["a_solve", "b_submit", "c_continue"]);
const V2_ATTEMPT_PHASES = new Set(["a_solve", "b_submit", "c_continue", "t_retry"]);
const RESULT_STATUSES = new Set([
	"response",
	"transport_error",
	"http_error",
	"bad_response",
	"interrupted",
	"fatal_error",
]);
const DECISION_STAGES = new Set(["R0", "R1", "R2", "R3", "FINAL"]);
const V2_DECISION_STAGES = new Set(["A", "D", "B", "V", "C", "FINAL"]);
const V2_RECOVERY_KINDS = new Set([
	"none",
	"deterministic",
	"format_only",
	"constrained_submit",
	"continuation",
	"transport_retry",
]);

function parseEvent(raw: unknown, lineNumber: number, protocol: TextProtocol, blindIds: Set<string>): RunEvent {
	const location = `events.jsonl line ${lineNumber}`;
	if (!isPlainObject(raw)) throw new StorageError(`${location}: event must be an object`);
	if (raw.run_id !== protocol.run_id) throw new StorageError(`${location}: event belongs to a different run_id`);
	if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq) || raw.seq <= 0) {
		throw new StorageError(`${location}: invalid seq`);
	}
	if (typeof raw.question_id !== "string" || !blindIds.has(raw.question_id)) {
		throw new StorageError(`${location}: unknown question id or foreign record`);
	}
	if (typeof raw.type !== "string" || !EVENT_TYPES.has(raw.type)) {
		throw new StorageError(`${location}: unknown event type`);
	}
	if (typeof raw.ts !== "string") throw new StorageError(`${location}: missing timestamp`);
	if (isV2Protocol(protocol)) {
		if (typeof raw.collection_stage !== "string" || !V2_DECISION_STAGES.has(raw.collection_stage)) {
			throw new StorageError(`${location}: v2 event missing valid collection_stage`);
		}
		if (typeof raw.recovery_kind !== "string" || !V2_RECOVERY_KINDS.has(raw.recovery_kind)) {
			throw new StorageError(`${location}: v2 event missing valid recovery_kind`);
		}
	}
	return raw as unknown as RunEvent;
}

function validateIntentRequest(
	event: RequestIntentEvent,
	protocol: TextProtocol,
	question: BlindQuestion,
	priorEvents?: readonly RunEvent[],
): void {
	if (
		typeof event.attempt_id !== "string" ||
		event.attempt_id.length === 0 ||
		(isV2Protocol(protocol) && !RUN_ID_PATTERN.test(event.attempt_id))
	) {
		throw new StorageError("Invalid attempt_id in request intent");
	}
	if (typeof event.request_sha256 !== "string" || !SHA_PATTERN.test(event.request_sha256)) {
		throw new StorageError("Invalid request_sha256 in request intent");
	}
	if (!isPlainObject(event.request)) throw new StorageError("Invalid request body in intent");
	if (requestSha256(event.request as unknown as CompletionRequestBody) !== event.request_sha256) {
		throw new StorageError("Request body hash does not match request_sha256");
	}
	if (isV2Protocol(protocol)) {
		validateV2IntentRequest(event, protocol, question, priorEvents);
		return;
	}
	const seed = deriveSeed(question.id);
	const enableThinking = protocol.thinking === "high";
	let expectedBody: CompletionRequestBody;
	if (event.base_phase === "r2_repair") {
		const request = event.request as unknown as CompletionRequestBody;
		const messages = request.messages;
		if (!Array.isArray(messages) || messages.length !== 2) {
			throw new StorageError("Repair request must contain exactly system and user messages");
		}
		const systemMessage = messages[0];
		const userMessage = messages[1];
		if (
			!isPlainObject(systemMessage) ||
			!isPlainObject(userMessage) ||
			systemMessage.role !== "system" ||
			userMessage.role !== "user" ||
			typeof systemMessage.content !== "string" ||
			typeof userMessage.content !== "string"
		) {
			throw new StorageError("Repair request messages are malformed");
		}
		const prefix = "答案片段：\n";
		const suffix = "\n\n目标格式：FINAL_ANSWER: [JSON 字符串数组]。保持片段中的值和顺序完全不变，只补全格式。";
		if (!userMessage.content.startsWith(prefix) || !userMessage.content.endsWith(suffix)) {
			throw new StorageError("Repair request does not follow the frozen repair template");
		}
		const fragment = userMessage.content.slice(prefix.length, userMessage.content.length - suffix.length);
		expectedBody = buildRequestBody({
			model_id: protocol.model_id,
			thinking: protocol.thinking,
			decoding: protocol.decoding,
			messages: buildRepairMessages(fragment),
			seed,
			includeTools: false,
			questionType: question.question_type,
		});
	} else {
		const messages = event.base_phase === "r0" ? buildInitialMessages(question) : buildReinferenceMessages(question);
		expectedBody = buildRequestBody({
			model_id: protocol.model_id,
			thinking: protocol.thinking,
			decoding: protocol.decoding,
			messages,
			seed,
			includeTools: true,
			questionType: question.question_type,
		});
	}
	if (canonicalJson(event.request) !== canonicalJson(expectedBody)) {
		throw new StorageError("Request body does not match the frozen protocol, prompt or decoding settings");
	}
	if (event.seed !== seed || event.enable_thinking !== enableThinking) {
		throw new StorageError("Request intent seed or enable_thinking does not match the frozen protocol");
	}
}

function validateV2IntentRequest(
	event: RequestIntentEvent,
	protocol: TextProtocol,
	question: BlindQuestion,
	priorEvents?: readonly RunEvent[],
): void {
	const seed = deriveSeed(question.id);
	const request = event.request as unknown as CompletionRequestBody;
	const basePhase = event.base_phase;
	if (event.phase === "t_retry") {
		const previous = priorEvents?.findLast((e) => e.type === "request_intent");
		const result = priorEvents?.findLast((e) => e.type === "request_result");
		const plan =
			previous && result && result.attempt_id === previous.attempt_id ? retryPlan(protocol, previous, result) : null;
		if (!plan || canonicalJson(plan.budget ?? null) !== canonicalJson(event.context_budget ?? null))
			throw new StorageError("v2 retry requires a prior retryable non-answer with the same budget");
	} else if (event.context_budget !== undefined) {
		const budget = event.context_budget;
		if (
			!isPlainObject(budget) ||
			!protocol.inference ||
			budget.source !== "tokenizer" ||
			budget.context_window !== protocol.inference.context_window ||
			!Number.isSafeInteger(budget.prompt_tokens) ||
			budget.prompt_tokens < 1 ||
			budget.prompt_tokens >= budget.context_window
		)
			throw new StorageError("Invalid tokenizer context budget");
	}
	if (basePhase === "c_continue") {
		throw new StorageError("c_continue is disabled in text-run-v3; no unproven prefix continuation");
	}
	if (basePhase === "a_solve") {
		const expected = buildV2ARequestBody({
			control: protocol.inference?.thinking_control,
			backend: protocol.inference?.backend,
			model_id: protocol.model_id,
			thinking: protocol.thinking,
			decoding: {
				...protocol.decoding,
				max_tokens: outputBudget(protocol.decoding.max_tokens, event.context_budget),
			},
			messages: buildAPromptMessages(question),
			seed,
		});
		if (canonicalJson(request) !== canonicalJson(expected)) {
			throw new StorageError("v2 A request does not match the frozen text-free-v3 prompt or decoding settings");
		}
		if (event.seed !== seed || event.enable_thinking !== (protocol.thinking === "high")) {
			throw new StorageError("v2 A intent seed or enable_thinking does not match the frozen protocol");
		}
		return;
	}
	if (basePhase === "b_submit") {
		if (phaseBModeOf(protocol) === "off") {
			throw new StorageError("v2 B request is forbidden when phase_b_mode is off");
		}
		if (event.phase !== "b_submit") {
			throw new StorageError("v2 B request must use phase b_submit (t_retry disabled)");
		}
		const aResult = (priorEvents ?? []).find(
			(candidate): candidate is Extract<RunEvent, { type: "request_result" }> =>
				candidate.type === "request_result" &&
				candidate.base_phase === "a_solve" &&
				candidate.status === "response" &&
				candidate.response !== undefined,
		);
		if (!aResult || !aResult.response) {
			throw new StorageError("v2 B request requires a complete saved Phase A response");
		}
		const aCompletion = aResult.response as ParsedCompletion;
		if (aResult.partial === true || aCompletion.finishReason !== "stop") {
			throw new StorageError("v2 B request requires a complete normal-stop Phase A response");
		}
		const analyzeFill = collectorFor(protocol);
		const dOutcome = analyzeFill(question, aCompletion);
		const candidate = phaseBCandidateOf(dOutcome);
		if (!candidate || candidate.channel !== "content") {
			throw new StorageError(
				"v2 B request requires a D needs_reformat/parse_error candidate from the saved Phase A response",
			);
		}
		const messages = request.messages;
		if (!Array.isArray(messages) || messages.length !== 2) {
			throw new StorageError("v2 B request must contain exactly system and user messages");
		}
		const systemMessage = messages[0];
		const userMessage = messages[1];
		if (
			!isPlainObject(systemMessage) ||
			!isPlainObject(userMessage) ||
			systemMessage.role !== "system" ||
			userMessage.role !== "user" ||
			typeof systemMessage.content !== "string" ||
			typeof userMessage.content !== "string" ||
			systemMessage.content !== PHASE_B_SYSTEM
		) {
			throw new StorageError("v2 B request messages are malformed or use the wrong system prompt");
		}
		const expectedMessages = buildPhaseBMessages({
			question,
			phaseA: aCompletion,
			candidate,
		});
		if (canonicalJson(request.messages) !== canonicalJson(expectedMessages)) {
			throw new StorageError("v2 B request does not match the anchored candidate evidence excerpt");
		}
		if (!String(userMessage.content).startsWith(`题型：${typeLabelV2(question.question_type)}`)) {
			throw new StorageError("v2 B request is missing the frozen user_summary structure");
		}
		const expected = buildV2BRequestBody({
			control: protocol.inference?.thinking_control,
			backend: protocol.inference?.backend,
			model_id: protocol.model_id,
			question,
			messages: expectedMessages,
			seed,
			maxTokens: outputBudget(
				phaseBBudget(question, protocol.phase_b_max_tokens ?? PHASE_B_MAX_TOKENS_CAP),
				event.context_budget,
			),
		});
		if (canonicalJson(request) !== canonicalJson(expected)) {
			throw new StorageError("v2 B request does not match the frozen greedy/schema settings");
		}
		if (event.seed !== seed || event.enable_thinking !== false) {
			throw new StorageError("v2 B intent seed or enable_thinking does not match the frozen protocol");
		}
		return;
	}
	throw new StorageError("Invalid v2 base_phase");
}

type StreamingValidator = {
	readonly intents: Map<string, { readonly question_id: string; readonly phase: string; readonly base_phase: string }>;
	readonly results: Set<string>;
	readonly terminals: Map<string, TerminalState>;
	readonly questionMeta: Map<string, MutableQuestionMeta>;
	readonly terminatedQuestions: Set<string>;
	readonly questionById: Map<string, BlindQuestion>;
	readonly blind: BlindDataset;
	readonly activeByQuestion: Map<string, RunEvent[]>;
	readonly events: RunEvent[];
	readonly rawResponsesHash: ReturnType<typeof createHash>;
	intentCount: number;
	resultCount: number;
	responseCount: number;
	eventCount: number;
};

function mutableMeta(validator: StreamingValidator, questionId: string): MutableQuestionMeta {
	let meta = validator.questionMeta.get(questionId);
	if (!meta) {
		meta = {
			intentCount: 0,
			resultCount: 0,
			responseCount: 0,
			openIntentCount: 0,
			fatalError: false,
			terminated: false,
			terminal: null,
			lastAttemptId: null,
			lastBasePhase: null,
			completeResponseCount: 0,
		};
		validator.questionMeta.set(questionId, meta);
	}
	return meta;
}

/** Re-establish the exceptional routes into the valid denominator before sealing or scoring. */
function verifyRecoveredTerminal(
	protocol: TextProtocol,
	question: BlindQuestion,
	terminal: TerminalState,
	events: readonly RunEvent[],
): void {
	const results = events.filter(
		(e): e is RequestResultEvent => e.type === "request_result" && e.status === "response",
	);
	const a = results.find((event) => event.base_phase === "a_solve");
	if (!a?.response) throw new StorageError("Valid v2 terminal lacks an A response");
	const b = results.find((event) => event.base_phase === "b_submit");
	const errors = isPlainObject(a.stream_meta) ? Number(a.stream_meta.protocol_errors ?? 0) : 0;
	const outcome = collectorFor(protocol)(question, a.response, { partial: a.partial, protocolErrors: errors });
	if (
		terminal.stage === "D" &&
		outcome.status === "valid" &&
		!b &&
		outcome.source === terminal.source &&
		canonicalJson(outcome.prediction) === canonicalJson(terminal.prediction)
	)
		return;
	if (
		terminal.stage === "V" &&
		protocol.phase_b_mode === "active" &&
		b?.response &&
		!b.partial &&
		!b.response.toolCalls.length &&
		thinkingObservation(b.response) === "no_visible_reasoning" &&
		terminal.source === "v2_phase_b_verified" &&
		!a.partial &&
		a.response.finishReason === "stop"
	) {
		const verified = verifyTranscription({
			question,
			phaseA: a.response,
			dOutcome: outcome,
			submission: parsePhaseBSubmission(question, b.response.content),
			phaseB: b.response,
		});
		if (verified.status === "accepted" && canonicalJson(verified.prediction) === canonicalJson(terminal.prediction))
			return;
	}
	throw new StorageError("Valid terminal does not match deterministic recovery or verified transcription");
}

function consumeEvent(validator: StreamingValidator, event: RunEvent, protocol: TextProtocol): void {
	const question = validator.questionById.get(event.question_id);
	if (!question) throw new StorageError("Event references unknown question");
	if (validator.terminatedQuestions.has(event.question_id) && event.type !== "terminal") {
		throw new StorageError("Event appears after the question already reached a terminal state");
	}
	const meta = mutableMeta(validator, event.question_id);
	if (event.type === "request_intent") {
		if (validator.intents.has(event.attempt_id)) throw new StorageError("Duplicate request intent attempt_id");
		if (typeof event.attempt_id !== "string" || typeof event.request_sha256 !== "string") {
			throw new StorageError("Invalid request intent event");
		}
		if (isV2Protocol(protocol)) {
			if (!V2_BASE_PHASES.has(event.base_phase) || !V2_ATTEMPT_PHASES.has(event.phase)) {
				throw new StorageError("Invalid v2 phase in request intent");
			}
			const prior = (validator.activeByQuestion.get(event.question_id) ?? []).filter(
				(e) => e.type === "request_intent",
			);
			const counts = { a_solve: 0, b_submit: 0, c_continue: 0 };
			for (const intent of prior) {
				if (intent.base_phase === "a_solve") counts.a_solve++;
				else if (intent.base_phase === "b_submit") counts.b_submit++;
				else if (intent.base_phase === "c_continue") counts.c_continue++;
			}
			if (event.base_phase === "c_continue") {
				throw new StorageError("c_continue is disabled in text-run-v3");
			}
			if (event.base_phase === "a_solve" && counts.a_solve > 0 && event.phase !== "t_retry") {
				throw new StorageError("v2 allows only one independent a_solve attempt per question");
			}
			if (event.base_phase === "b_submit" && counts.a_solve === 0) {
				throw new StorageError("v2 b_submit requires a prior a_solve attempt");
			}
			if (event.base_phase === "b_submit" && counts.b_submit > 0) {
				throw new StorageError("v2 allows at most one b_submit attempt per question");
			}
			if (event.base_phase === "b_submit") {
				const priorEvents = validator.activeByQuestion.get(event.question_id) ?? [];
				const hasSavedAResponse = priorEvents.some(
					(priorEvent) =>
						priorEvent.type === "request_result" &&
						priorEvent.base_phase === "a_solve" &&
						priorEvent.status === "response" &&
						priorEvent.partial !== true,
				);
				if (!hasSavedAResponse) {
					throw new StorageError("v2 b_submit requires a saved Phase A response");
				}
			}
		} else if (!BASE_PHASES.has(event.base_phase) || !ATTEMPT_PHASES.has(event.phase)) {
			throw new StorageError("Invalid phase in request intent");
		}
		if (typeof event.attempt_no !== "number" || !Number.isInteger(event.attempt_no)) {
			throw new StorageError("Invalid attempt_no in request intent");
		}
		if (meta.intentCount >= protocol.max_requests_per_question) {
			throw new StorageError("Request budget exceeded in event log");
		}
		if (event.attempt_no !== meta.intentCount + 1) {
			throw new StorageError("Request attempt_no is not sequential for this question");
		}
		if (event.phase === "t_retry") {
			if (event.retry_of !== meta.lastAttemptId || event.base_phase !== meta.lastBasePhase) {
				throw new StorageError("Transport retry must repeat the immediately previous attempt of the same phase");
			}
		} else if (event.phase !== event.base_phase || event.retry_of !== null) {
			throw new StorageError("Non-retry request phase must equal base_phase and have retry_of null");
		}
		validateIntentRequest(event, protocol, question, validator.activeByQuestion.get(event.question_id));
		meta.intentCount++;
		meta.openIntentCount++;
		meta.lastAttemptId = event.attempt_id;
		meta.lastBasePhase = event.base_phase;
		validator.intentCount++;
		validator.intents.set(event.attempt_id, {
			question_id: event.question_id,
			phase: event.phase,
			base_phase: event.base_phase,
		});
	} else if (event.type === "request_result") {
		if (validator.results.has(event.attempt_id)) throw new StorageError("Duplicate request result attempt_id");
		const intent = validator.intents.get(event.attempt_id);
		if (!intent) throw new StorageError("Request result without prior intent");
		if (intent.question_id !== event.question_id) throw new StorageError("Request result question mismatch");
		if (intent.phase !== event.phase || intent.base_phase !== event.base_phase) {
			throw new StorageError("Request result phase mismatch");
		}
		if (!RESULT_STATUSES.has(event.status)) throw new StorageError("Invalid request result status");
		if (typeof event.duration_ms !== "number" || !Number.isFinite(event.duration_ms) || event.duration_ms < 0) {
			throw new StorageError("Invalid request result duration");
		}
		if (event.status === "response") {
			const response = event.response;
			if (
				!isPlainObject(response) ||
				typeof response.finishReason !== "string" ||
				typeof response.content !== "string" ||
				!Array.isArray(response.toolCalls)
			) {
				throw new StorageError("Response result is missing saved completion fields");
			}
			if (isV2Protocol(protocol)) {
				if (
					protocol.inference &&
					event.thinking_observation !== undefined &&
					event.thinking_observation !== thinkingObservation(response)
				)
					throw new StorageError("Thinking observation disagrees with saved response");
				if (response.finishReason.trim().length === 0) {
					throw new StorageError("v2 response finishReason must not be empty");
				}
				if (event.partial !== undefined && typeof event.partial !== "boolean") {
					throw new StorageError("v2 partial flag must be a boolean");
				}
				if (event.stream_meta !== undefined && !isPlainObject(event.stream_meta)) {
					throw new StorageError("v2 stream_meta must be an object");
				}
			}
			validator.responseCount++;
			meta.responseCount++;
			if (!(isV2Protocol(protocol) && event.partial === true)) meta.completeResponseCount++;
			const rawResponse = response.raw ?? null;
			validator.rawResponsesHash.update(`${canonicalJson(rawResponse)}\n`);
		} else if (event.status === "fatal_error") {
			if (!isV2Protocol(protocol) || !contextRefusal(event.http_status, event.raw_text)) meta.fatalError = true;
		}
		meta.resultCount++;
		meta.openIntentCount--;
		validator.resultCount++;
		validator.results.add(event.attempt_id);
	} else if (event.type === "terminal") {
		validateTerminal(event.terminal, validator.questionById);
		if (event.terminal.question_id !== event.question_id) {
			throw new StorageError("Terminal event question_id does not match its payload");
		}
		const existing = validator.terminals.get(event.question_id);
		if (existing) {
			if (canonicalJson(existing) !== canonicalJson(event.terminal)) {
				throw new StorageError(`Conflicting terminal events for question ${event.question_id}`);
			}
		} else {
			validator.terminals.set(event.question_id, event.terminal);
		}
		if (event.terminal.attempts_used !== meta.intentCount) {
			throw new StorageError("Terminal attempts_used does not match the request intent count");
		}
		if (event.terminal.attempted !== meta.intentCount > 0) {
			throw new StorageError("Terminal attempted flag does not match the request intent count");
		}
		if (meta.resultCount !== meta.intentCount || meta.openIntentCount !== 0) {
			throw new StorageError("Terminal reached while saved request intents lack results");
		}
		if (event.terminal.outcome === "valid") {
			if (meta.responseCount === 0) throw new StorageError("Valid terminal has no response result");
			if (protocol.inference && !existing)
				verifyRecoveredTerminal(
					protocol,
					question,
					event.terminal,
					validator.activeByQuestion.get(event.question_id) ?? [],
				);
		} else if (event.terminal.anomaly_reason === "request_failed") {
			if (meta.responseCount !== 0) {
				// v2 may persist a stalled/timed-out partial response prefix under a response result;
				// request_failed remains valid only when no complete (non-partial) response exists.
				if (!(isV2Protocol(protocol) && meta.completeResponseCount === 0)) {
					throw new StorageError("request_failed terminal has a consumable response");
				}
			}
		} else if (event.terminal.anomaly_reason === "not_attempted") {
			if (meta.intentCount !== 0) throw new StorageError("not_attempted terminal has saved request intents");
		} else if (meta.responseCount === 0) {
			throw new StorageError("Response-based anomaly terminal has no response result");
		}
		meta.terminated = true;
		meta.terminal = event.terminal;
		validator.terminatedQuestions.add(event.question_id);
		validator.activeByQuestion.delete(event.question_id);
	} else {
		if (isV2Protocol(protocol)) {
			if (!V2_DECISION_STAGES.has(event.stage)) throw new StorageError("Invalid recovery decision stage");
		} else if (!DECISION_STAGES.has(event.stage)) {
			throw new StorageError("Invalid recovery decision stage");
		}
		if (typeof event.action !== "string") throw new StorageError("Invalid recovery decision action");
		if (event.outcome !== null && typeof event.outcome !== "string") {
			throw new StorageError("Invalid recovery decision outcome");
		}
		if (event.source !== null && typeof event.source !== "string") {
			throw new StorageError("Invalid recovery decision source");
		}
		if (event.attempt_id !== null) {
			if (typeof event.attempt_id !== "string" || !validator.intents.has(event.attempt_id)) {
				throw new StorageError("Recovery decision references an unknown attempt");
			}
			if (validator.intents.get(event.attempt_id)?.question_id !== event.question_id) {
				throw new StorageError("Recovery decision question mismatch");
			}
		}
	}
	validator.eventCount++;
	if (event.type !== "terminal") {
		const list = validator.activeByQuestion.get(event.question_id);
		if (list) list.push(event);
		else validator.activeByQuestion.set(event.question_id, [event]);
	}
	validator.events.push(summarizeEvent(event));
}

type StreamedEvents = {
	readonly events: RunEvent[];
	readonly activeByQuestion: Map<string, RunEvent[]>;
	readonly questionMeta: Map<string, MutableQuestionMeta>;
	readonly terminals: Map<string, TerminalState>;
	readonly eventStats: EventStats;
	readonly needsRewrite: boolean;
	readonly truncateToBytes: number | null;
};

async function readEventsStreaming(
	path: string,
	protocol: TextProtocol,
	blind: BlindDataset,
	repairTail: boolean,
): Promise<StreamedEvents> {
	const blindIds = new Set(blind.questions.map((q) => q.id));
	const rawResponsesHash = createHash("sha256");
	const validator: StreamingValidator = {
		intents: new Map(),
		results: new Set(),
		terminals: new Map(),
		questionMeta: new Map(),
		terminatedQuestions: new Set(),
		questionById: new Map(blind.questions.map((question) => [question.id, question])),
		blind,
		activeByQuestion: new Map(),
		events: [],
		rawResponsesHash,
		intentCount: 0,
		resultCount: 0,
		responseCount: 0,
		eventCount: 0,
	};
	let pending: Buffer = Buffer.alloc(0);
	let consumedBytes = 0;
	let lineNumber = 0;
	let truncatedTail = false;
	let truncateToBytes: number | null = null;
	let needsNewline = false;

	const processParsedEvent = (parsed: unknown, atLine: number): void => {
		const event = parseEvent(parsed, atLine, protocol, blindIds);
		if (event.seq !== validator.eventCount + 1) {
			throw new StorageError("Non-contiguous event sequence in events.jsonl");
		}
		consumeEvent(validator, event, protocol);
	};
	const processLineBuffer = (lineBuf: Buffer, atLine: number): void => {
		const line = lineBuf.toString("utf8");
		if (line.trim() === "") return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw new StorageError(`Corrupt events.jsonl at line ${atLine}`);
		}
		processParsedEvent(parsed, atLine);
	};

	try {
		const stream = createReadStream(path, { highWaterMark: 1024 * 1024 });
		for await (const chunk of stream) {
			const piece = chunk as Buffer;
			pending = pending.length === 0 ? piece : Buffer.concat([pending, piece]);
			let newlineIndex = pending.indexOf(0x0a);
			while (newlineIndex !== -1) {
				const lineBuf = pending.subarray(0, newlineIndex);
				const rest = pending.subarray(newlineIndex + 1);
				lineNumber++;
				processLineBuffer(lineBuf, lineNumber);
				consumedBytes += newlineIndex + 1;
				pending = rest;
				newlineIndex = pending.indexOf(0x0a);
			}
		}
	} catch (error) {
		if (error instanceof StorageError) throw error;
		throw new StorageError("Cannot read events.jsonl");
	}
	if (pending.length > 0) {
		const raw = pending.toString("utf8");
		if (raw.trim() === "") {
			if (repairTail) {
				truncateToBytes = consumedBytes;
			}
		} else {
			let parsed: unknown;
			let parsedOk = true;
			try {
				parsed = JSON.parse(raw);
			} catch {
				parsedOk = false;
			}
			if (!parsedOk) {
				if (!repairTail) throw new StorageError(`Corrupt events.jsonl at line ${lineNumber + 1}`);
				truncatedTail = true;
				truncateToBytes = consumedBytes;
			} else {
				lineNumber++;
				processParsedEvent(parsed, lineNumber);
				needsNewline = true;
			}
		}
	}
	return {
		events: validator.events,
		activeByQuestion: validator.activeByQuestion,
		questionMeta: validator.questionMeta,
		terminals: validator.terminals,
		eventStats: {
			eventCount: validator.eventCount,
			intentCount: validator.intentCount,
			resultCount: validator.resultCount,
			responseCount: validator.responseCount,
			rawResponsesSha256: validator.rawResponsesHash.digest("hex"),
		},
		needsRewrite: truncatedTail || needsNewline || truncateToBytes !== null,
		truncateToBytes: truncatedTail || truncateToBytes !== null ? truncateToBytes : null,
	};
}

async function loadTerminals(
	runDir: string,
	blind: BlindDataset,
	eventTerminals: ReadonlyMap<string, TerminalState>,
	readOnly: boolean,
): Promise<Map<string, TerminalState>> {
	const path = join(runDir, "terminals.json");
	const fileExists = existsSync(path);
	if (!fileExists && readOnly) throw new StorageError("terminals.json is missing in read-only mode");
	let raw: unknown = {};
	if (fileExists) {
		try {
			raw = await readJsonFile(path);
		} catch {
			throw new StorageError("terminals.json is not valid JSON");
		}
	}
	if (!isPlainObject(raw)) throw new StorageError("terminals.json must be an object");
	const index = new Map<string, TerminalState>();
	const blindIds = new Set(blind.questions.map((q) => q.id));
	for (const [id, value] of Object.entries(raw)) {
		if (!blindIds.has(id)) throw new StorageError("terminals.json contains unknown question id");
		if (!isPlainObject(value)) throw new StorageError("Invalid terminal entry in terminals.json");
		const terminal = value as unknown as TerminalState;
		if (terminal.question_id !== id) throw new StorageError("terminals.json key/question mismatch");
		validateTerminal(terminal, blindIds);
		index.set(id, terminal);
	}
	for (const [id, terminal] of index) {
		const fromEvents = eventTerminals.get(id);
		if (!fromEvents) throw new StorageError("terminals.json has a terminal with no event log record");
		if (canonicalJson(fromEvents) !== canonicalJson(terminal)) {
			throw new StorageError("terminals.json disagrees with event log terminal");
		}
	}
	let dirty = false;
	for (const [id, terminal] of eventTerminals) {
		if (!index.has(id)) {
			index.set(id, terminal);
			dirty = true;
		}
	}
	if (dirty || !fileExists) {
		if (readOnly) throw new StorageError("Terminals index requires recovery; resume or reopen in write mode first");
		await mkdir(dirname(path), { recursive: true });
		await atomicWrite(path, `${JSON.stringify(Object.fromEntries(index), null, 2)}\n`);
	}
	return index;
}

export type SealRecordBase = {
	readonly run_id: string;
	readonly split: PredictionSplit;
	readonly protocol_hash: string;
	readonly dataset_sha256: string;
	readonly id_order_sha256: string;
	readonly blind_source_sha256: string;
	readonly protocol_json_sha256: string;
	readonly snapshot_sha256: string;
	readonly events_sha256: string;
	readonly terminals_sha256: string;
	readonly raw_responses_sha256: string;
	readonly expected: number;
	readonly terminal_count: number;
	readonly intent_count: number;
	readonly result_count: number;
	readonly response_count: number;
	readonly valid_count: number;
	readonly anomaly_count: number;
	readonly code_commit: string | null;
	readonly model_sha256: string | null;
	readonly chat_template_sha256: string | null;
	readonly server_props_sha256: string | null;
	readonly backend_build: string | null;
	readonly sealed_at: string;
};

export type SealRecordV1 = SealRecordBase & {
	readonly seal_version: "text-seal-v1";
};

export type SealRecordV2 = SealRecordBase & {
	readonly seal_version: "text-seal-v2";
	readonly collection_protocol: "text-collect-v2";
	readonly event_version: "text-stream-v1";
	readonly phase_b_enabled: boolean;
	readonly phase_b_mode: PhaseBMode;
	readonly idle_timeout_ms: number;
	readonly streams_sha256: string;
	readonly preflight_sha256?: string;
};

export type SealRecord = SealRecordV1 | SealRecordV2;

export type SealVerification = {
	readonly seal: SealRecord;
	readonly sealSha256: string;
};

async function verifiedPreflightHash(store: RunStore): Promise<string> {
	const names = (await readdir(store.runDir)).filter((name) => /^preflight-\d+\.json$/u.test(name)).sort();
	if (!names.length) throw new StorageError("Formal streaming run lacks preflight evidence");
	const hash = createHash("sha256");
	for (const name of names) {
		const raw = await readFile(join(store.runDir, name));
		const report: unknown = JSON.parse(raw.toString("utf8"));
		if (
			!isPlainObject(report) ||
			report.protocol !== store.protocol.collection_protocol ||
			report.thinking !== store.protocol.thinking ||
			report.control !== store.protocol.inference?.thinking_control ||
			report.thinking_observed !== (store.protocol.thinking === "high") ||
			!Array.isArray(report.attempts) ||
			report.attempts.length < 3 ||
			report.attempts.some((p) => !isPlainObject(p) || p.requested_model !== store.protocol.model_id) ||
			(store.protocol.phase_b_enabled && !isPlainObject(report.phase_b))
		)
			throw new StorageError("Preflight evidence does not match run");
		hash.update(name).update(raw);
	}
	const observed = store.events.filter(
		(e): e is RequestResultEvent =>
			e.type === "request_result" && e.base_phase === "a_solve" && e.status === "response",
	);
	if (
		observed.length &&
		(store.protocol.thinking === "high") !== observed.some((e) => e.thinking_observation === "reasoning")
	)
		throw new StorageError("Thinking evidence contradicts the requested mode");
	return hash.digest("hex");
}

async function computeStreamsSha256(runDir: string): Promise<string> {
	const streamsDir = join(runDir, "streams");
	let entries: string[];
	try {
		entries = await readdir(streamsDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return sha256Hex("");
	}
	const hash = createHash("sha256");
	let count = 0;
	for (const name of entries.filter((entry) => entry.endsWith(".jsonl")).sort()) {
		const bytes = await readFile(join(streamsDir, name));
		hash.update(name);
		hash.update("\0");
		hash.update(bytes);
		hash.update("\n");
		count++;
	}
	if (count === 0) return sha256Hex("");
	return hash.digest("hex");
}

async function computeSealRecord(runDir: string, store: RunStore, sealedAt: string): Promise<SealRecord> {
	const protocol = store.protocol;
	const blindSourceSha = await sha256File(join(runDir, "blind-source.json"));
	if (blindSourceSha !== protocol.dataset_sha256) {
		throw new StorageError("Cannot seal: blind-source hash does not match protocol");
	}
	let validCount = 0;
	let anomalyCount = 0;
	for (const terminal of store.terminals.values()) {
		if (terminal.outcome === "valid") validCount++;
		else anomalyCount++;
	}
	const idOrderSha = sha256Hex(store.blind.questions.map((question) => question.id).join("\n"));
	const base: SealRecordBase = {
		run_id: protocol.run_id,
		split: protocol.split,
		protocol_hash: protocol.protocol_hash,
		dataset_sha256: protocol.dataset_sha256,
		id_order_sha256: idOrderSha,
		blind_source_sha256: blindSourceSha,
		protocol_json_sha256: await sha256File(join(runDir, "protocol.json")),
		snapshot_sha256: await sha256File(join(runDir, "snapshot.json")),
		events_sha256: await sha256File(join(runDir, "events.jsonl")),
		terminals_sha256: await sha256File(join(runDir, "terminals.json")),
		raw_responses_sha256: store.eventStats.rawResponsesSha256,
		expected: store.blind.questions.length,
		terminal_count: store.terminals.size,
		intent_count: store.eventStats.intentCount,
		result_count: store.eventStats.resultCount,
		response_count: store.eventStats.responseCount,
		valid_count: validCount,
		anomaly_count: anomalyCount,
		code_commit: protocol.code_commit,
		model_sha256: protocol.model_sha256,
		chat_template_sha256: protocol.chat_template_sha256,
		server_props_sha256: protocol.server_props_sha256,
		backend_build: protocol.backend_build,
		sealed_at: sealedAt,
	};
	if (isV2Protocol(protocol)) {
		return {
			...base,
			seal_version: "text-seal-v2",
			collection_protocol: COLLECTION_PROTOCOL_V2,
			event_version: EVENT_VERSION_V2,
			phase_b_enabled: protocol.phase_b_enabled === true,
			phase_b_mode: phaseBModeOf(protocol),
			idle_timeout_ms: protocol.idle_timeout_ms ?? IDLE_TIMEOUT_DEFAULT_MS,
			streams_sha256: await computeStreamsSha256(runDir),
			...(protocol.split === "test" && protocol.inference
				? { preflight_sha256: await verifiedPreflightHash(store) }
				: {}),
		};
	}
	return { ...base, seal_version: "text-seal-v1" };
}

async function validateSealForStore(
	runDir: string,
	store: RunStore,
): Promise<{ readonly seal: SealRecord; readonly sealSha256: string }> {
	const sealPath = join(runDir, "seal.json");
	const sidecarPath = join(runDir, "seal.sha256");
	let rawText: string;
	try {
		rawText = await readFile(sealPath, "utf8");
	} catch {
		throw new StorageError("seal.json is missing");
	}
	let sidecarRaw: string;
	try {
		sidecarRaw = await readFile(sidecarPath, "utf8");
	} catch {
		throw new StorageError("seal.sha256 is missing");
	}
	const sidecarSha = sidecarRaw.trim();
	if (!SHA_PATTERN.test(sidecarSha)) throw new StorageError("seal.sha256 is malformed");
	const actualSealSha = sha256Hex(rawText);
	if (sidecarSha !== actualSealSha) throw new StorageError("seal.sha256 does not match seal.json");
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		throw new StorageError("seal.json is not valid JSON");
	}
	const expectedSealVersion = isV2Protocol(store.protocol) ? "text-seal-v2" : "text-seal-v1";
	if (!isPlainObject(parsed) || parsed.seal_version !== expectedSealVersion) {
		throw new StorageError("seal.json has unsupported format");
	}
	const expected = await computeSealRecord(runDir, store, String(parsed.sealed_at ?? ""));
	const sealRecord = parsed as Record<string, unknown>;
	const expectedRecord = expected as unknown as Record<string, unknown>;
	for (const key of Object.keys(expectedRecord)) {
		if (key === "sealed_at") continue;
		if (canonicalJson(sealRecord[key] ?? null) !== canonicalJson(expectedRecord[key] ?? null)) {
			throw new StorageError(`seal.json ${key} does not match current sealed run files`);
		}
	}
	if (typeof parsed.sealed_at !== "string" || parsed.sealed_at.trim() === "") {
		throw new StorageError("seal.json missing sealed_at");
	}
	return { seal: parsed as unknown as SealRecord, sealSha256: actualSealSha };
}

export type SealReceiptRecordV1 = {
	readonly receipt_version: "text-seal-receipt-v1";
	readonly run_id: string;
	readonly split: PredictionSplit;
	readonly protocol_hash: string;
	readonly dataset_sha256: string;
	readonly id_order_sha256: string;
	readonly seal_sha256: string;
	readonly events_sha256: string;
	readonly terminals_sha256: string;
	readonly raw_responses_sha256: string;
	readonly expected: number;
	readonly terminal_count: number;
	readonly valid_count: number;
	readonly anomaly_count: number;
	readonly code_commit: string | null;
	readonly model_sha256: string | null;
	readonly chat_template_sha256: string | null;
	readonly server_props_sha256: string | null;
	readonly backend_build: string | null;
	readonly sealed_at: string;
	readonly receipt_created_at: string;
};

export type SealReceiptRecordV2 = Omit<SealReceiptRecordV1, "receipt_version"> & {
	readonly receipt_version: "text-seal-receipt-v2";
	readonly collection_protocol: "text-collect-v2";
	readonly event_version: "text-stream-v1";
	readonly phase_b_mode: PhaseBMode;
	readonly streams_sha256: string;
};

export type SealReceiptRecord = SealReceiptRecordV1 | SealReceiptRecordV2;

function buildReceiptRecord(seal: SealRecord, sealSha256: string, now: Date = new Date()): SealReceiptRecord {
	const base = {
		run_id: seal.run_id,
		split: seal.split,
		protocol_hash: seal.protocol_hash,
		dataset_sha256: seal.dataset_sha256,
		id_order_sha256: seal.id_order_sha256,
		seal_sha256: sealSha256,
		events_sha256: seal.events_sha256,
		terminals_sha256: seal.terminals_sha256,
		raw_responses_sha256: seal.raw_responses_sha256,
		expected: seal.expected,
		terminal_count: seal.terminal_count,
		valid_count: seal.valid_count,
		anomaly_count: seal.anomaly_count,
		code_commit: seal.code_commit,
		model_sha256: seal.model_sha256,
		chat_template_sha256: seal.chat_template_sha256,
		server_props_sha256: seal.server_props_sha256,
		backend_build: seal.backend_build,
		sealed_at: seal.sealed_at,
		receipt_created_at: now.toISOString(),
	};
	if (seal.seal_version === "text-seal-v2") {
		return {
			...base,
			receipt_version: "text-seal-receipt-v2",
			collection_protocol: seal.collection_protocol,
			event_version: seal.event_version,
			phase_b_mode: seal.phase_b_mode,
			streams_sha256: seal.streams_sha256,
		};
	}
	return { ...base, receipt_version: "text-seal-receipt-v1" };
}

async function writeExternalSealReceipt(
	runDir: string,
	seal: SealRecord,
	sealSha256: string,
	receiptPathInput: string,
): Promise<{ readonly receiptPath: string; readonly receipt: SealReceiptRecord; readonly receiptSha256: string }> {
	const receiptPath = resolve(receiptPathInput);
	const relativeToRun = relative(runDir, receiptPath);
	if (relativeToRun === "" || (!relativeToRun.startsWith("..") && !isAbsolute(relativeToRun))) {
		throw new StorageError("Seal receipt must be written outside the run directory");
	}
	const receipt = buildReceiptRecord(seal, sealSha256);
	const json = `${JSON.stringify(receipt, null, 2)}\n`;
	await mkdir(dirname(receiptPath), { recursive: true });
	try {
		await writeFile(receiptPath, json, { flag: "wx", flush: true, mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new StorageError("Seal receipt already exists and cannot be overwritten");
		}
		throw error;
	}
	return { receiptPath, receipt, receiptSha256: sha256Hex(json) };
}

export async function verifyTextRunSeal(runDirInput: string): Promise<SealVerification> {
	const runDir = resolve(runDirInput);
	return withTextRunLock(runDir, async () => {
		const store = await RunStore.open(runDir, { repairTail: false, readOnly: true });
		return validateSealForStore(runDir, store);
	});
}

export async function verifySealReceipt(
	receiptPathInput: string,
	runDirInput: string,
): Promise<SealVerification & { readonly receipt: SealReceiptRecord; readonly receiptSha256: string }> {
	const runDir = resolve(runDirInput);
	const receiptPath = resolve(receiptPathInput);
	return withTextRunLock(runDir, async () => {
		const store = await RunStore.open(runDir, { repairTail: false, readOnly: true });
		const verified = await validateSealForStore(runDir, store);
		let rawText: string;
		try {
			rawText = await readFile(receiptPath, "utf8");
		} catch {
			throw new StorageError("Seal receipt is missing");
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawText);
		} catch {
			throw new StorageError("Seal receipt is not valid JSON");
		}
		const expectedVersion =
			verified.seal.seal_version === "text-seal-v2" ? "text-seal-receipt-v2" : "text-seal-receipt-v1";
		if (!isPlainObject(parsed) || parsed.receipt_version !== expectedVersion) {
			throw new StorageError("Seal receipt has unsupported format");
		}
		const receipt = parsed as unknown as SealReceiptRecord;
		const expected = buildReceiptRecord(verified.seal, verified.sealSha256, new Date(0));
		const receiptRecord = receipt as unknown as Record<string, unknown>;
		const expectedRecord = expected as unknown as Record<string, unknown>;
		for (const key of Object.keys(expectedRecord)) {
			if (key === "receipt_created_at") continue;
			if (canonicalJson(receiptRecord[key] ?? null) !== canonicalJson(expectedRecord[key] ?? null)) {
				throw new StorageError(`Seal receipt ${key} does not match the verified run seal`);
			}
		}
		if (typeof receipt.receipt_created_at !== "string" || Number.isNaN(Date.parse(receipt.receipt_created_at))) {
			throw new StorageError("Seal receipt missing valid receipt_created_at");
		}
		return { ...verified, receipt, receiptSha256: sha256Hex(rawText) };
	});
}

export async function sealTextRun(
	runDirInput: string,
	options?: { readonly receiptPath?: string },
): Promise<{
	readonly sealPath: string;
	readonly seal: SealRecord;
	readonly sealSha256: string;
	readonly receiptPath: string | null;
	readonly receiptSha256: string | null;
}> {
	const runDir = resolve(runDirInput);
	return withTextRunLock(runDir, async () => {
		const store = await RunStore.open(runDir, { repairTail: false, readOnly: true });
		const protocol = store.protocol;
		if (store.terminals.size !== store.blind.questions.length) {
			throw new StorageError(
				`Cannot seal incomplete run: ${store.blind.questions.length - store.terminals.size} question(s) have no terminal state`,
			);
		}
		for (const question of store.blind.questions) {
			const meta = store.attemptInfo(question.id);
			if (!meta.terminated) throw new StorageError(`Cannot seal: question ${question.id} has no terminal event`);
			if (meta.openIntentCount !== 0 || meta.fatalError) {
				throw new StorageError(`Cannot seal: question ${question.id} has unresolved or fatal attempts`);
			}
		}
		if (protocol.split === "test") {
			if (
				protocol.code_commit === null ||
				protocol.model_sha256 === null ||
				protocol.chat_template_sha256 === null ||
				protocol.server_props_sha256 === null ||
				protocol.backend_build === null
			) {
				throw new StorageError("Formal test run lacks required identity bindings and cannot be sealed");
			}
		}
		const sealPath = join(runDir, "seal.json");
		const sealShaPath = join(runDir, "seal.sha256");
		let seal: SealRecord;
		let sealSha256: string;
		if (existsSync(sealPath)) {
			const existing = await validateSealForStore(runDir, store);
			seal = existing.seal;
			sealSha256 = existing.sealSha256;
		} else {
			seal = await computeSealRecord(runDir, store, new Date().toISOString());
			const json = `${JSON.stringify(seal, null, 2)}\n`;
			sealSha256 = sha256Hex(json);
			await atomicWrite(sealPath, json);
			await atomicWrite(sealShaPath, `${sealSha256}\n`);
			const verified = await validateSealForStore(runDir, store);
			seal = verified.seal;
			sealSha256 = verified.sealSha256;
		}
		if (options?.receiptPath !== undefined) {
			const written = await writeExternalSealReceipt(runDir, seal, sealSha256, options.receiptPath);
			return {
				sealPath,
				seal,
				sealSha256,
				receiptPath: written.receiptPath,
				receiptSha256: written.receiptSha256,
			};
		}
		return { sealPath, seal, sealSha256, receiptPath: null, receiptSha256: null };
	});
}

export async function verifySealWithStore(runDirInput: string, store: RunStore): Promise<SealVerification> {
	return validateSealForStore(resolve(runDirInput), store);
}

export function eventsPath(runDir: string): string {
	return join(resolve(runDir), "events.jsonl");
}

export async function readStreamRecords(runDir: string, attemptId: string): Promise<readonly unknown[]> {
	if (!RUN_ID_PATTERN.test(attemptId)) throw new StorageError("Invalid stream attempt_id");
	let raw: string;
	try {
		raw = await readFile(join(resolve(runDir), "streams", `${attemptId}.jsonl`), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const records: unknown[] = [];
	const lines = raw.split("\n");
	let done = false;
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			if (index === lines.length - 1) break;
			throw new StorageError("Corrupt stream record before EOF");
		}
		if (
			!isPlainObject(entry) ||
			entry.attempt_id !== attemptId ||
			!isPlainObject(entry.record) ||
			!["sse_chunk", "token", "finish", "usage", "done"].includes(String(entry.record.kind))
		)
			throw new StorageError("Invalid stream record or attempt id");
		const event = entry.record;
		if (
			done ||
			(event.kind === "sse_chunk" && typeof event.text !== "string") ||
			(event.kind === "finish" && typeof event.finish_reason !== "string") ||
			(event.kind === "token" &&
				(typeof event.delta !== "string" ||
					!["content", "reasoning_content", "tool_calls"].includes(String(event.channel))))
		)
			throw new StorageError("Invalid stream payload or event after DONE");
		if (event.kind === "done") done = true;
		records.push(entry);
	}
	return records;
}
