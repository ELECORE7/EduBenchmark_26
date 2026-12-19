import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { parseBlindDataset } from "../src/text-eval/blind.ts";
import { runTextCommand } from "../src/text-eval/cli.ts";
import { comparePredictionFiles } from "../src/text-eval/compare.ts";
import { sanitizeServerProps, serverPropsIdentitySha256, stableServerPropsSummary } from "../src/text-eval/config.ts";
import { canonicalJson, sha256Hex } from "../src/text-eval/normalization.ts";
import {
	buildInitialMessages,
	buildReinferenceMessages,
	buildRequestBody,
	deriveSeed,
	PROMPT_VERSION,
	promptFingerprint,
	RUN_PROTOCOL_VERSION,
	requestSha256,
	SUBMIT_ANSWER_TOOLS,
} from "../src/text-eval/prompts.ts";
import { runTextBatch } from "../src/text-eval/run.ts";
import { scoreTextRun } from "../src/text-eval/score.ts";
import {
	buildProtocol,
	createTextRun,
	RunStore,
	sealTextRun,
	validateProtocol,
	verifySealReceipt,
	verifyTextRunSeal,
} from "../src/text-eval/storage.ts";
import type { DecodingConfig, TextProtocol } from "../src/text-eval/types.ts";
import {
	completionOf,
	fillQuestion,
	goldRecord,
	goldText,
	multipleQuestion,
	singleQuestion,
	startMockServer,
} from "./text-fixtures.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	roots.push(root);
	return root;
}

const DECODING: DecodingConfig = {
	temperature: 0.2,
	top_p: 0.95,
	top_k: 40,
	min_p: 0.05,
	presence_penalty: 0,
	max_tokens: 512,
	seed_mode: "sha256-id-v1",
};

function rawServerProps(
	input: {
		readonly mediaMarker?: string;
		readonly template?: string;
		readonly presencePenalty?: number;
		readonly repeatLastN?: number;
		readonly repeatPenalty?: number;
		readonly frequencyPenalty?: number;
	} = {},
): Record<string, unknown> {
	return {
		default_generation_settings: {
			params: {
				temperature: 0.2,
				top_p: 0.95,
				top_k: 40,
				min_p: 0.05,
				max_tokens: 12288,
				presence_penalty: input.presencePenalty ?? 0,
				frequency_penalty: input.frequencyPenalty ?? 0,
				repeat_penalty: input.repeatPenalty ?? 1,
				repeat_last_n: input.repeatLastN ?? 64,
				stream: false,
				samplers: ["penalties", "top_k", "top_p"],
			},
			n_ctx: 16384,
		},
		total_slots: 2,
		model_alias: "qwen3.5-2b",
		model_ftype: "Q4_K - Medium",
		model_path: "C:\\models\\Qwen3.5-2B-Q4_K_M.gguf",
		modalities: { vision: false, video: false, audio: false },
		media_marker: input.mediaMarker ?? "[img]A",
		chat_template: input.template ?? "TEMPLATE_A {{ messages }}",
		chat_template_caps: { supports_tools: true, supports_tool_calls: true, supports_system_role: true },
		build_info: "b11669-fixture",
		is_sleeping: false,
	};
}

function protocolWithBindings(input: {
	readonly blind: ReturnType<typeof parseBlindDataset>;
	readonly runId: string;
	readonly thinking?: "off" | "high";
	readonly decoding?: DecodingConfig;
	readonly chatTemplateSha256?: string | null;
	readonly serverPropsSha256?: string | null;
	readonly split?: "dev" | "test";
}): TextProtocol {
	return buildProtocol({
		runId: input.runId,
		split: input.split ?? input.blind.split,
		modelId: "qwen3.5-2b",
		modelVersion: "fixture",
		datasetVersion: "phase2f-fixture",
		datasetSha256: input.blind.sha256,
		datasetCount: input.blind.questions.length,
		thinking: input.thinking ?? "off",
		decoding: input.decoding ?? DECODING,
		concurrency: 2,
		backendBuild: "b11669-fixture",
		baseUrl: "http://127.0.0.1:1/v1",
		retryBackoffMs: 0,
		timeoutMs: 5000,
		codeCommit: "a".repeat(40),
		modelSha256: "b".repeat(64),
		chatTemplateSha256: input.chatTemplateSha256 ?? null,
		serverPropsSha256: input.serverPropsSha256 ?? null,
	});
}

describe("Phase 2F presence_penalty, protocol v2 and type-specific prompts", () => {
	test("builds type-specific prompts with no option/letter wording in fill-blank prompts or tool schema", () => {
		expect(PROMPT_VERSION).toBe("text-prompt-v3");
		expect(RUN_PROTOCOL_VERSION).toBe("text-run-v2");
		const single = singleQuestion("ps");
		const multi = multipleQuestion("pm");
		const fill = fillQuestion("pf");
		const singleInitial = buildInitialMessages(single)[0].content;
		const singleReinference = buildReinferenceMessages(single)[0].content;
		const multiInitial = buildInitialMessages(multi)[0].content;
		const fillInitial = buildInitialMessages(fill)[0].content;
		const fillReinference = buildReinferenceMessages(fill)[0].content;
		expect(singleInitial).toContain("单项选择题");
		expect(singleInitial).toContain('FINAL_ANSWER: ["B"]');
		expect(singleInitial).not.toContain("填空");
		expect(multiInitial).toContain("多项选择题");
		expect(multiInitial).not.toContain("填空");
		expect(singleReinference).toContain("单项选择题");
		for (const prompt of [fillInitial, fillReinference]) {
			expect(prompt).toContain("填空题");
			expect(prompt).toContain('FINAL_ANSWER: ["1/2"]');
			expect(prompt).toContain("submit_answer");
			for (const forbidden of ["选项", "字母", "选择"]) {
				expect(prompt).not.toContain(forbidden);
			}
		}
		for (const tool of [
			SUBMIT_ANSWER_TOOLS.fill_blank,
			SUBMIT_ANSWER_TOOLS.single_choice,
			SUBMIT_ANSWER_TOOLS.multiple_choice,
		]) {
			expect(tool.function.name).toBe("submit_answer");
			expect(tool.function.parameters.required).toEqual(["prediction"]);
		}
		for (const forbidden of ["选项", "字母", "选择"]) {
			expect(SUBMIT_ANSWER_TOOLS.fill_blank.function.description).not.toContain(forbidden);
		}
		expect(SUBMIT_ANSWER_TOOLS.single_choice.function.description).toContain("单项选择");
		expect(SUBMIT_ANSWER_TOOLS.single_choice.function.description).toContain("选项字母");
		expect(SUBMIT_ANSWER_TOOLS.multiple_choice.function.description).toContain("多项选择题");
		expect(SUBMIT_ANSWER_TOOLS.single_choice.function.description).not.toContain("填空");
		expect(SUBMIT_ANSWER_TOOLS.multiple_choice.function.description).not.toContain("填空");
		const fingerprints = promptFingerprint();
		expect(fingerprints.promptSha256).toMatch(/^[a-f0-9]{64}$/);
		expect(fingerprints.toolSchemaSha256).toMatch(/^[a-f0-9]{64}$/);
	});

	test("sends presence_penalty in every request shape and includes it in request hashes", () => {
		const fill = fillQuestion("presence-fill");
		const decoding = { ...DECODING, presence_penalty: 1.5 };
		const r0 = buildRequestBody({
			model_id: "qwen3.5-2b",
			thinking: "high",
			decoding,
			messages: buildInitialMessages(fill),
			seed: deriveSeed(fill.id),
			includeTools: true,
			questionType: fill.question_type,
		});
		expect(r0.presence_penalty).toBe(1.5);
		expect(r0.tools?.[0].function.description).not.toContain("选项字母");
		expect(r0.chat_template_kwargs.enable_thinking).toBe(true);
		const r2 = buildRequestBody({
			model_id: "qwen3.5-2b",
			thinking: "high",
			decoding,
			messages: buildInitialMessages(fill),
			seed: deriveSeed(fill.id),
			includeTools: false,
			questionType: fill.question_type,
		});
		expect(r2.presence_penalty).toBe(1.5);
		expect(r2.tools).toBeUndefined();
		const zeroPenalty = buildRequestBody({
			model_id: "qwen3.5-2b",
			thinking: "high",
			decoding: { ...decoding, presence_penalty: 0 },
			messages: buildInitialMessages(fill),
			seed: deriveSeed(fill.id),
			includeTools: true,
			questionType: fill.question_type,
		});
		expect(requestSha256(r0)).not.toBe(requestSha256(zeroPenalty));
		expect(requestSha256(r0)).not.toBe(requestSha256(r2));
	});

	test("validates presence_penalty bounds and rejects old protocol/prompt versions", () => {
		const blind = parseBlindDataset(JSON.stringify([singleQuestion("proto")]), { split: "dev" });
		const protocol = protocolWithBindings({
			blind,
			runId: "proto-v2",
			decoding: { ...DECODING, presence_penalty: 0.8 },
		});
		expect(validateProtocol(protocol).decoding.presence_penalty).toBe(0.8);
		for (const bad of [-0.1, 2.1, Number.NaN]) {
			const badProtocol = {
				...protocol,
				decoding: { ...protocol.decoding, presence_penalty: bad },
			};
			expect(() => validateProtocol(badProtocol)).toThrow(/Invalid decoding\.presence_penalty/);
		}
		expect(() => validateProtocol({ ...protocol, run_protocol_version: "text-run-v1" })).toThrow(
			/Unsupported run_protocol_version/,
		);
		expect(() => validateProtocol({ ...protocol, prompt_version: "text-prompt-v2" })).toThrow(
			/Unsupported prompt_version/,
		);
	});

	test("CLI supports --presence-penalty, validates bad values, persists it and rejects resume drift", async () => {
		const root = await tempRoot("edubench-phase2f-penalty-");
		const blind = parseBlindDataset(JSON.stringify([multipleQuestion("cli-m1"), fillQuestion("cli-f1")]), {
			split: "dev",
		});
		const blindPath = join(root, "blind.json");
		await writeFile(blindPath, blind.text, "utf8");
		const mock = await startMockServer((request) => {
			const body = request.body as { messages?: { content?: string }[] };
			const system = body.messages?.[0]?.content ?? "";
			const user = body.messages?.[1]?.content ?? "";
			if (user.includes("答案片段")) return { body: completionOf({ content: 'FINAL_ANSWER: ["A", "C"]' }) };
			if (user.includes("计算 1/2")) {
				if (system.includes("上一次作答")) return { body: completionOf({ content: 'FINAL_ANSWER: ["1/2"]' }) };
				return {
					status: 200,
					body: completionOf({ content: "推导未完成", finish_reason: "length" }),
				};
			}
			return { status: 200, body: completionOf({ content: "FINAL_ANSWER: [A, C]" }) };
		});
		try {
			const baseArgs = [
				"--collection-protocol",
				"text-collect-v1",
				"--split",
				"dev",
				"--blind",
				blindPath,
				"--no-shuffle",
				"--model",
				"qwen3.5-2b",
				"--model-version",
				"fixture",
				"--base-url",
				mock.baseUrl,
				"--thinking",
				"high",
				"--max-tokens",
				"512",
				"--output-dir",
				root,
			];
			expect(
				await runTextCommand("text-run", [...baseArgs, "--presence-penalty", "1.5", "--run-id", "phase2f-penalty"]),
			).toBe(0);
			const runDir = join(root, "run-phase2f-penalty");
			const protocol = JSON.parse(await readFile(join(runDir, "protocol.json"), "utf8")) as TextProtocol;
			expect(protocol.run_protocol_version).toBe("text-run-v2");
			expect(protocol.prompt_version).toBe("text-prompt-v3");
			expect(protocol.decoding.presence_penalty).toBe(1.5);
			const requests = mock.requests.map((item) => item.body as Record<string, unknown>);
			expect(requests.length).toBeGreaterThanOrEqual(4);
			expect(requests.every((body) => body.presence_penalty === 1.5)).toBe(true);
			const events = (await readFile(join(runDir, "events.jsonl"), "utf8"))
				.trim()
				.split("\n")
				.map(
					(line) =>
						JSON.parse(line) as { type: string; request?: { presence_penalty?: number }; base_phase?: string },
				);
			const intentRequests = events.filter((event) => event.type === "request_intent").map((event) => event.request);
			expect(intentRequests.length).toBe(requests.length);
			expect(intentRequests.every((body) => body?.presence_penalty === 1.5)).toBe(true);
			expect(events.some((event) => event.base_phase === "r2_repair")).toBe(true);
			expect(events.some((event) => event.base_phase === "r3_reinference")).toBe(true);
			const fillInitial = requests.find((body) => JSON.stringify(body.messages).includes("计算 1/2")) as {
				messages?: { content?: string }[];
				tools?: { function?: { description?: string } }[];
			};
			expect(JSON.stringify(fillInitial)).not.toContain("选项字母");
			expect(JSON.stringify(fillInitial.tools)).not.toContain("选项");

			const goldPath = join(root, "gold.json");
			await writeFile(
				goldPath,
				goldText([goldRecord(blind.questions[0], ["A", "C"]), goldRecord(blind.questions[1], ["1/2"])]),
				"utf8",
			);
			const scored = await scoreTextRun({
				runDir,
				goldPath,
				outDir: join(root, "preds"),
			});
			expect(scored.document.config.decoding).toMatchObject({ presence_penalty: 1.5 });
			expect(scored.document.config.protocol_hash).toBe(protocol.protocol_hash);
			expect(scored.document.config.seal_sha256).toBeNull();

			const requestCount = mock.requests.length;
			expect(
				await runTextCommand("text-run", ["--no-shuffle", "--resume", runDir, "--presence-penalty", "1.5"]),
			).toBe(0);
			expect(mock.requests.length).toBe(requestCount);
			expect(
				await runTextCommand("text-run", ["--no-shuffle", "--resume", runDir, "--presence-penalty", "0.2"]),
			).toBe(1);
			expect(mock.requests.length).toBe(requestCount);

			const beforeBad = mock.requests.length;
			for (const bad of ["", "NaN", "-0.1", "2.1"]) {
				expect(
					await runTextCommand("text-run", [
						...baseArgs,
						"--presence-penalty",
						bad,
						"--run-id",
						`bad-${bad || "empty"}`,
					]),
				).toBe(1);
			}
			expect(mock.requests.length).toBe(beforeBad);
		} finally {
			await mock.close();
		}
	});
});

describe("Phase 2F stable server props identity and snapshot readback", () => {
	test("ignores dynamic media_marker in the stable hash, includes sampler defaults, and keeps full evidence in snapshot", async () => {
		const propsA = rawServerProps({ mediaMarker: "[img]A", presencePenalty: 1.5, repeatLastN: 64 });
		const propsB = rawServerProps({ mediaMarker: "[img]B", presencePenalty: 1.5, repeatLastN: 64 });
		const sanitizedA = sanitizeServerProps(propsA);
		const sanitizedB = sanitizeServerProps(propsB);
		expect(canonicalJson(sanitizedA)).not.toBe(canonicalJson(sanitizedB));
		expect(sanitizedA.media_marker).toBe("[img]A");
		expect(sanitizedA.default_generation_settings).toMatchObject({
			params: {
				presence_penalty: 1.5,
				frequency_penalty: 0,
				repeat_penalty: 1,
				repeat_last_n: 64,
			},
		});
		expect(serverPropsIdentitySha256(sanitizedA)).toBe(serverPropsIdentitySha256(sanitizedB));
		expect(stableServerPropsSummary(sanitizedA)).not.toHaveProperty("media_marker");
		expect(
			(
				stableServerPropsSummary(sanitizedA).default_generation_settings as {
					params?: { repeat_last_n?: number };
				}
			).params?.repeat_last_n,
		).toBe(64);
		const propsRepeatChanged = sanitizeServerProps(rawServerProps({ mediaMarker: "[img]A", repeatLastN: 32 }));
		expect(serverPropsIdentitySha256(propsRepeatChanged)).not.toBe(serverPropsIdentitySha256(sanitizedA));
		const propsTemplateChanged = sanitizeServerProps(rawServerProps({ template: "TEMPLATE_B {{ messages }}" }));
		expect(serverPropsIdentitySha256(propsTemplateChanged)).not.toBe(serverPropsIdentitySha256(sanitizedA));
		const propsPenaltyChanged = sanitizeServerProps(rawServerProps({ presencePenalty: 0 }));
		expect(serverPropsIdentitySha256(propsPenaltyChanged)).not.toBe(serverPropsIdentitySha256(sanitizedA));

		const root = await tempRoot("edubench-phase2f-props-");
		const blind = parseBlindDataset(JSON.stringify([singleQuestion("props-q")]), { split: "dev" });
		const protocol = protocolWithBindings({
			blind,
			runId: "props-stable-001",
			chatTemplateSha256: sanitizedA.chat_template_sha256 as string,
			serverPropsSha256: serverPropsIdentitySha256(sanitizedA),
		});
		const runDir = await createTextRun({ outputRoot: root, protocol, blind, serverProps: propsB });
		const snapshot = JSON.parse(await readFile(join(runDir, "snapshot.json"), "utf8")) as {
			server_props: Record<string, unknown>;
		};
		expect(snapshot.server_props.media_marker).toBe("[img]B");
		const store = await RunStore.open(runDir, { repairTail: true });
		expect(store.protocol.server_props_sha256).toBe(serverPropsIdentitySha256(sanitizedA));
		await store.flush();

		const badProtocol = protocolWithBindings({
			blind,
			runId: "props-bad-hash",
			chatTemplateSha256: sanitizedA.chat_template_sha256 as string,
			serverPropsSha256: "0".repeat(64),
		});
		await expect(
			createTextRun({ outputRoot: root, protocol: badProtocol, blind, serverProps: propsA }),
		).rejects.toThrow(/Protocol server_props_sha256 does not match/);
		const nullProtocol = protocolWithBindings({ blind, runId: "props-null-hash" });
		await expect(
			createTextRun({ outputRoot: root, protocol: nullProtocol, blind, serverProps: propsA }),
		).rejects.toThrow(/Protocol must bind server_props_sha256/);
		await expect(
			createTextRun({
				outputRoot: root,
				protocol: nullProtocol,
				blind,
				sanitizedServerProps: { answers: ["FAKE_PROPS_SENTINEL"] },
			} as unknown as Parameters<typeof createTextRun>[0]),
		).rejects.toThrow(/sanitizedServerProps is not accepted/);
		await expect(
			createTextRun({
				outputRoot: root,
				protocol,
				blind,
				serverProps: { ...propsA, answers: ["FAKE_PROPS_SENTINEL"] },
			}),
		).rejects.toThrow(/undeclared or forbidden field/);

		const tampered = structuredClone(snapshot) as { server_props: Record<string, unknown> };
		tampered.server_props.answers = ["FAKE_PROPS_SENTINEL"];
		await writeFile(join(runDir, "snapshot.json"), `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
		await expect(RunStore.open(runDir, { repairTail: true })).rejects.toThrow(
			/snapshot\.json server_props is invalid/,
		);
	});

	test("resume matches a same-config restart that differs only by media_marker and rejects changed sampling or template", async () => {
		const root = await tempRoot("edubench-phase2f-resume-");
		const blind = parseBlindDataset(JSON.stringify([singleQuestion("resume-q")]), { split: "dev" });
		const blindPath = join(root, "blind.json");
		await writeFile(blindPath, blind.text, "utf8");
		const propsAPath = join(root, "props-a.json");
		const propsBPath = join(root, "props-b.json");
		const propsCPath = join(root, "props-c.json");
		const propsDPath = join(root, "props-d.json");
		await writeFile(propsAPath, JSON.stringify(rawServerProps({ mediaMarker: "[img]A" })), "utf8");
		await writeFile(propsBPath, JSON.stringify(rawServerProps({ mediaMarker: "[img]B" })), "utf8");
		await writeFile(propsCPath, JSON.stringify(rawServerProps({ repeatLastN: 32 })), "utf8");
		await writeFile(propsDPath, JSON.stringify(rawServerProps({ template: "TEMPLATE_D {{ messages }}" })), "utf8");
		const mock = await startMockServer(() => ({ body: completionOf({ content: 'FINAL_ANSWER: ["C"]' }) }));
		try {
			const commonArgs = [
				"--collection-protocol",
				"text-collect-v1",
				"--blind",
				blindPath,
				"--no-shuffle",
				"--split",
				"dev",
				"--model",
				"qwen3.5-2b",
				"--model-version",
				"fixture",
				"--base-url",
				mock.baseUrl,
				"--thinking",
				"off",
				"--max-tokens",
				"512",
				"--backend-build",
				"b11669-fixture",
				"--output-dir",
				root,
				"--run-id",
				"phase2f-resume-props",
			];
			expect(await runTextCommand("text-run", [...commonArgs, "--server-props", propsAPath])).toBe(0);
			const runDir = join(root, "run-phase2f-resume-props");
			const requestsAfterRun = mock.requests.length;
			expect(
				await runTextCommand("text-run", [
					"--no-shuffle",
					"--resume",
					runDir,
					"--server-props",
					propsBPath,
					"--backend-build",
					"b11669-fixture",
				]),
			).toBe(0);
			expect(mock.requests.length).toBe(requestsAfterRun);
			expect(
				await runTextCommand("text-run", [
					"--no-shuffle",
					"--resume",
					runDir,
					"--server-props",
					propsCPath,
					"--backend-build",
					"b11669-fixture",
				]),
			).toBe(1);
			expect(
				await runTextCommand("text-run", [
					"--no-shuffle",
					"--resume",
					runDir,
					"--server-props",
					propsDPath,
					"--backend-build",
					"b11669-fixture",
				]),
			).toBe(1);
			expect(mock.requests.length).toBe(requestsAfterRun);
		} finally {
			await mock.close();
		}
	});
});

describe("Phase 2F seal sidecar, external receipt and strict audit binding", () => {
	test("requires a matching seal.sha256 sidecar and writes an immutable external receipt", async () => {
		const root = await tempRoot("edubench-phase2f-seal-");
		const blind = parseBlindDataset(JSON.stringify([singleQuestion("seal-q")]), { split: "dev" });
		const protocol = protocolWithBindings({ blind, runId: "phase2f-seal-001" });
		const runDir = await createTextRun({ outputRoot: join(root, "runs"), protocol, blind });
		const mock = await startMockServer(() => ({ body: completionOf({ content: 'FINAL_ANSWER: ["C"]' }) }));
		try {
			const store = await RunStore.open(runDir, { repairTail: true });
			const summary = await runTextBatch(store, { baseUrl: mock.baseUrl, apiKey: null, concurrency: 1 });
			expect(summary.pending).toBe(0);
			await store.flush();
		} finally {
			await mock.close();
		}
		const receiptPath = join(root, "receipts", "seal-receipt.json");
		const sealed = await sealTextRun(runDir, { receiptPath });
		expect(sealed.receiptPath).toBe(receiptPath);
		expect(sealed.receiptSha256).toBe(sha256Hex(await readFile(receiptPath, "utf8")));
		expect(await readFile(join(runDir, "seal.sha256"), "utf8")).toBe(`${sealed.sealSha256}\n`);
		const verifiedReceipt = await verifySealReceipt(receiptPath, runDir);
		expect(verifiedReceipt.sealSha256).toBe(sealed.sealSha256);
		expect(verifiedReceipt.receipt.seal_sha256).toBe(sealed.sealSha256);
		await expect(sealTextRun(runDir, { receiptPath })).rejects.toThrow(/already exists and cannot be overwritten/);
		await expect(sealTextRun(runDir, { receiptPath: join(runDir, "receipt.json") })).rejects.toThrow(
			/outside the run directory/,
		);

		const sidecarPath = join(runDir, "seal.sha256");
		const sidecarBefore = await readFile(sidecarPath, "utf8");
		await writeFile(sidecarPath, `${"0".repeat(64)}\n`, "utf8");
		await expect(verifyTextRunSeal(runDir)).rejects.toThrow(/seal\.sha256 does not match seal\.json/);
		const goldPath = join(root, "gold.json");
		await writeFile(goldPath, goldText([goldRecord(blind.questions[0], ["C"])]), "utf8");
		await expect(scoreTextRun({ runDir, goldPath, outDir: join(root, "preds") })).rejects.toThrow(
			/seal verification failed/,
		);
		await rm(sidecarPath);
		await expect(verifyTextRunSeal(runDir)).rejects.toThrow(/seal\.sha256 is missing/);
		await writeFile(sidecarPath, sidecarBefore, "utf8");
		await expect(verifyTextRunSeal(runDir)).resolves.toMatchObject({ sealSha256: sealed.sealSha256 });

		const receiptOriginal = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;
		await writeFile(receiptPath, JSON.stringify({ ...receiptOriginal, seal_sha256: "f".repeat(64) }), "utf8");
		await expect(verifySealReceipt(receiptPath, runDir)).rejects.toThrow(/does not match the verified run seal/);
	});

	test("rejects audits missing version, protocol version/hash, or seal binding and mismatched protocol hash", async () => {
		const root = await tempRoot("edubench-phase2f-audit-");
		const questions = [singleQuestion("audit-s1")];
		const blind = parseBlindDataset(JSON.stringify(questions), { split: "dev" });
		const blindPath = join(root, "blind.json");
		await writeFile(blindPath, blind.text, "utf8");
		const goldPath = join(root, "gold.json");
		await writeFile(goldPath, goldText([goldRecord(questions[0], ["C"])]), "utf8");
		const mock = await startMockServer(() => ({ body: completionOf({ content: 'FINAL_ANSWER: ["C"]' }) }));
		const outputs: { predictionsPath: string; auditPath: string }[] = [];
		try {
			for (const thinking of ["off", "high"] as const) {
				const protocol = protocolWithBindings({ blind, runId: `phase2f-audit-${thinking}`, thinking });
				const runDir = await createTextRun({ outputRoot: join(root, "runs"), protocol, blind });
				const store = await RunStore.open(runDir, { repairTail: true });
				expect((await runTextBatch(store, { baseUrl: mock.baseUrl, apiKey: null, concurrency: 1 })).pending).toBe(
					0,
				);
				await store.flush();
				const scored = await scoreTextRun({
					runDir,
					goldPath,
					outDir: join(root, "preds", thinking),
				});
				outputs.push({ predictionsPath: scored.predictionsPath, auditPath: scored.auditPath });
			}
		} finally {
			await mock.close();
		}
		const [base, target] = outputs;
		const targetAudit = JSON.parse(await readFile(target.auditPath, "utf8")) as Record<string, unknown>;
		const writeAudit = async (name: string, mutate: (audit: Record<string, unknown>) => void): Promise<string> => {
			const copy = structuredClone(targetAudit);
			mutate(copy);
			const path = join(root, name);
			await writeFile(path, `${JSON.stringify(copy, null, 2)}\n`, "utf8");
			return path;
		};
		const baseArgs = {
			basePath: base.predictionsPath,
			targetPath: target.predictionsPath,
			blindPath,
		};
		await expect(
			comparePredictionFiles({
				...baseArgs,
				targetAuditPath: await writeAudit("no-version.json", (a) => delete a.audit_version),
			}),
		).rejects.toThrow(/audit_version must be scoring-audit-v2/);
		await expect(
			comparePredictionFiles({
				...baseArgs,
				targetAuditPath: await writeAudit("no-protocol-version.json", (a) => delete a.protocol_version),
			}),
		).rejects.toThrow(/audit protocol_version/);
		await expect(
			comparePredictionFiles({
				...baseArgs,
				targetAuditPath: await writeAudit("no-protocol-hash.json", (a) => delete a.protocol_hash),
			}),
		).rejects.toThrow(/audit protocol_hash/);
		await expect(
			comparePredictionFiles({
				...baseArgs,
				targetAuditPath: await writeAudit("no-seal.json", (a) => delete a.seal_sha256),
			}),
		).rejects.toThrow(/seal_sha256 is missing/);
		await expect(
			comparePredictionFiles({
				...baseArgs,
				targetAuditPath: await writeAudit("wrong-protocol-hash.json", (a) => {
					a.protocol_hash = "f".repeat(64);
				}),
			}),
		).rejects.toThrow(/protocol_hash does not match Predictions config/);
		await expect(
			comparePredictionFiles({
				...baseArgs,
				targetAuditPath: await writeAudit("wrong-seal.json", (a) => {
					a.seal_sha256 = "e".repeat(64);
				}),
			}),
		).rejects.toThrow(/seal_sha256 does not match Predictions config/);
	});
});
