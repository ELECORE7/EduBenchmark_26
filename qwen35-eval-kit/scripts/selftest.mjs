// Synthetic selftest for the Qwen3.5 evaluation kit. Uses only made-up fixtures.
// It never reads real question banks, gold answers, model weights or logs.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agreement, devSample, rankArms } from "./explore-concurrency.mjs";
import { validateProps } from "./check-props.mjs";
import { isSelectedPath, normalizeTextBytes } from "./package-env-kit.mjs";
import { BLIND_FIELDS, splitDataset } from "./split-dataset.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const KIT_DIR = resolve(SCRIPT_DIR, "..");
const KIT_PARENT = resolve(KIT_DIR, "..");
const PRESETS_PATH = join(KIT_DIR, "configs", "qwen35_family_presets.json");
const SPLIT_SCRIPT = join(SCRIPT_DIR, "split-dataset.mjs");
const CHECK_PROPS_SCRIPT = join(SCRIPT_DIR, "check-props.mjs");
const RUNNER_SCRIPT = join(SCRIPT_DIR, "run-qwen35-eval.mjs");

let passed = 0;
const failures = [];

function check(name, condition, detail) {
	if (condition) {
		passed++;
		console.log(`PASS ${name}`);
	} else {
		failures.push(`${name}${detail ? `: ${detail}` : ""}`);
		console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
	}
}

function sha256(input) {
	return createHash("sha256").update(input).digest("hex");
}

function node(args, options = {}) {
	return spawnSync(process.execPath, args, { encoding: "utf8", ...options });
}

function startMockServer(scriptPath, mode) {
	const child = spawn(process.execPath, [scriptPath], {
		env: { ...process.env, MOCK_MODE: mode },
		stdio: ["ignore", "pipe", "pipe"],
	});
	return new Promise((resolvePromise, rejectPromise) => {
		let buffer = "";
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				// ignore
			}
			rejectPromise(new Error("mock server start timeout"));
		}, 10000);
		child.stdout.on("data", (chunk) => {
			buffer += chunk.toString();
			const match = /LISTENING (\d+)/u.exec(buffer);
			if (match) {
				clearTimeout(timer);
				resolvePromise({ child, port: Number(match[1]) });
			}
		});
		child.once("error", (error) => {
			clearTimeout(timer);
			rejectPromise(error);
		});
		child.once("exit", (code) => {
			if (!/LISTENING/u.test(buffer)) {
				clearTimeout(timer);
				rejectPromise(new Error(`mock server exited early (${String(code)})`));
			}
		});
	});
}

function stopMockServer(child) {
	return new Promise((resolvePromise) => {
		if (!child || child.exitCode !== null) {
			resolvePromise();
			return;
		}
		child.once("exit", () => resolvePromise());
		try {
			child.kill();
		} catch {
			resolvePromise();
			return;
		}
		setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
			resolvePromise();
		}, 3000);
	});
}

function rowsByTypeForTest() {
	const rows = [];
	const make = (index, questionType) => {
		const base = {
			id: `syn_${questionType}_${index}`,
			school_stage: "高中",
			grade: 10,
			subject: "数学",
			question_type: questionType,
			question: `合成题 ${index}`,
			choices: {},
			answers: [],
			answer_text: "SYNTHETIC_ANSWER_TEXT_DO_NOT_PRINT",
		};
		if (questionType === "fill_blank") {
			base.answers = [`SYNTHETIC_FILL_${index}_A`, `SYNTHETIC_FILL_${index}_B`];
		} else {
			base.choices = { A: "选项甲", B: "选项乙", C: "选项丙" };
			base.answers = questionType === "single_choice" ? ["B"] : ["A", "C"];
		}
		return base;
	};
	for (let i = 0; i < 9587; i++) rows.push(make(i, "single_choice"));
	for (let i = 0; i < 147; i++) rows.push(make(i, "multiple_choice"));
	for (let i = 0; i < 266; i++) rows.push(make(i, "fill_blank"));
	return rows;
}

async function main() {
	const tmp = mkdtempSync(join(tmpdir(), "qwen35-selftest-"));
	try {
		// ---- 1. Presets ----
		const presets = JSON.parse(readFileSync(PRESETS_PATH, "utf8"));
		check("presets.kind", presets.kind === "qwen35-family-presets-v1");
		const expectedModels = ["qwen3.5-0.8b", "qwen3.5-2b", "qwen3.5-4b", "qwen3.5-9b", "qwen3.5-27b"];
		check(
			"presets.has_qwen35_family",
			expectedModels.every((key) => Object.hasOwn(presets.models, key)),
		);
		for (const [key, model] of Object.entries(presets.models)) {
			for (const gpu of ["8", "16", "24", "48", "80"]) {
				const profile = model.profiles?.[gpu];
				check(`presets.${key}.${gpu}.exists`, profile !== undefined);
				if (!profile) continue;
				check(
					`presets.${key}.${gpu}.ctx_rule`,
					profile.ctx_per_slot >= model.max_tokens_default + 4096,
					`ctx=${profile.ctx_per_slot} max_tokens=${model.max_tokens_default}`,
				);
				check(`presets.${key}.${gpu}.ctx_total`, profile.ctx_total === profile.ctx_per_slot * profile.parallel);
				check(`presets.${key}.${gpu}.ubatch_le_batch`, profile.ubatch_size <= profile.batch_size);
				check(`presets.${key}.${gpu}.parallel`, Number.isSafeInteger(profile.parallel) && profile.parallel >= 1);
				check(`presets.${key}.${gpu}.feasibility`, ["recommended", "workable", "not_recommended"].includes(profile.feasibility));
				check(`presets.${key}.${gpu}.vram_estimate`, Number.isFinite(profile.estimated_peak_vram_gib) && profile.estimated_peak_vram_gib > 0);
			}
			check(
				`presets.${key}.thinking_modes`,
				Array.isArray(model.allowed_thinking_modes) && model.allowed_thinking_modes.includes("off") && model.allowed_thinking_modes.includes("high"),
			);
			check(`presets.${key}.timeout`, Number.isSafeInteger(model.timeout_ms) && model.timeout_ms > 0);
		}
		const frozenB = presets.sampling_presets.frozen_b;
		check(
			"presets.frozen_b",
			frozenB.temperature === 1 && frozenB.top_p === 0.95 && frozenB.top_k === 20 && frozenB.min_p === 0 && frozenB.presence_penalty === 1.5,
		);
		const v1Ref = presets.frozen_reference?.v1_legacy;
		const v2Ref = presets.frozen_reference?.v2_default;
		check(
			"presets.frozen_reference_v1",
			v1Ref?.run_protocol_version === "text-run-v2" && v1Ref?.prompt_version === "text-prompt-v3" && v1Ref?.recovery_version === "text-recover-v7",
		);
		check(
			"presets.frozen_reference_v2",
			v2Ref?.collection_protocol === "text-collect-v2" &&
				v2Ref?.run_protocol_version === "text-run-v3" &&
				v2Ref?.prompt_version === "text-free-v3" &&
				v2Ref?.recovery_version === "text-recover-v15" &&
				v2Ref?.event_version === "text-stream-v1" &&
				v2Ref?.phase_b_default_mode === "active" &&
				JSON.stringify(v2Ref?.phase_b_allowed_modes) === JSON.stringify(["active", "shadow", "off"]),
		);
		check("presets.threads_default", presets.defaults?.threads_default === 16);
		const rec4090 = presets.deployment_recommendations?.rtx_4090_d_24gb;
		check(
			"presets.rtx_4090_d_24gb_recommendation",
			rec4090?.model === "qwen3.5-2b" &&
				JSON.stringify(rec4090?.server_args) ===
					JSON.stringify([
						"--parallel",
						"16",
						"--ctx-size",
						"262144",
						"--threads",
						"16",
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
					]) &&
				typeof rec4090?.forbidden?.np_64 === "string" &&
				/6\.40? tok\/s/u.test(rec4090.forbidden.np_64) &&
				/30-minute/u.test(rec4090.forbidden.np_64) &&
				rec4090?.experimental?.["--backend-sampling"]?.status === "experimental_not_approved" &&
				rec4090?.experimental?.["--backend-sampling"]?.e3_measured?.session === "e3-20261219T075728Z" &&
				rec4090?.experimental?.["--backend-sampling"]?.e3_measured?.sample_rows === 100 &&
				rec4090?.experimental?.["--backend-sampling"]?.e3_measured?.default_chain_np16?.off?.valid_qps === 0.115 &&
				rec4090?.experimental?.["--backend-sampling"]?.e3_measured?.default_chain_np16?.high?.raw_agreement_vs_np1 === 0.9531 &&
				rec4090?.experimental?.["--backend-sampling"]?.e3_measured?.backend_sampling_np16?.off?.speedup_valid_qps_vs_np1 === 4.33 &&
				rec4090?.experimental?.["--backend-sampling"]?.e3_measured?.backend_sampling_np16?.high?.speedup_valid_qps_vs_np1 === 6.17 &&
				rec4090?.experimental?.["--backend-sampling"]?.e3_measured?.backend_sampling_np16?.off?.common_accuracy_delta_pp_vs_np1 === -3.66 &&
				!rec4090.server_args.includes("--backend-sampling"),
		);
		const twoB24 = presets.models["qwen3.5-2b"].profiles["24"];
		check(
			"presets.2b_24_frozen_4090_shape",
			twoB24.parallel === 16 && twoB24.ctx_total === 262144 && twoB24.threads === 16 && twoB24.batch_size === 512 && twoB24.ubatch_size === 128,
		);
		const nonThinking = presets.non_thinking_models["qwen2.5-7b-instruct"];
		check("presets.non_thinking.supported", nonThinking.supported === true && nonThinking.thinking_supported === false);
		check("presets.non_thinking.off_only", nonThinking.allowed_thinking_modes.length === 1 && nonThinking.allowed_thinking_modes[0] === "off");
		check(
			"presets.non_thinking.budget",
			nonThinking.max_tokens_default === 4096 && nonThinking.ctx_per_slot_default === 8192 && nonThinking.min_ctx_per_slot === 8192,
		);
		const nonThinkingSampling = presets.sampling_presets.non_thinking;
		check(
			"presets.non_thinking.sampling",
			nonThinkingSampling.temperature >= 0.2 &&
				nonThinkingSampling.temperature <= 0.7 &&
				nonThinkingSampling.top_p >= 0.8 &&
				nonThinkingSampling.top_p <= 0.95 &&
				nonThinkingSampling.presence_penalty === 0,
		);
		const math7b = presets.non_thinking_models["qwen2.5-math-7b-instruct"];
		check("presets.qwen2.5_math_unsupported", math7b.supported === false && /4,?096|4K/u.test(math7b.reason));

		// ---- 2. split-dataset ----
		const blindFieldsSet = new Set(BLIND_FIELDS);
		check("blind.fields_count", blindFieldsSet.size === 7);
		const source = rowsByTypeForTest();
		const sourceRows = source.slice(0, 3).map((row, index) => ({
			...row,
			id: `tiny_${index}`,
			question_type: ["single_choice", "multiple_choice", "fill_blank"][index],
			choices: index === 2 ? {} : { A: "甲", B: "乙", C: "丙" },
			answers: index === 0 ? ["B"] : index === 1 ? ["A", "C"] : ["SYNTHETIC_FILL_SECRET_A", "SYNTHETIC_FILL_SECRET_B"],
			answer_text: index === 1 ? [`SYNTHETIC_ANSWER_TEXT_${index}_A`, `SYNTHETIC_ANSWER_TEXT_${index}_B`] : `SYNTHETIC_ANSWER_TEXT_${index}`,
			extra_note: "ignored extra field",
		}));
		const tinyBlind = splitDataset(sourceRows, "dev").blind;
		check("sweep.preserves_id_order", JSON.stringify(devSample(tinyBlind, 1)) === JSON.stringify(tinyBlind));
		const reference = new Map([
			["a", ["B"]],
			["b", ["A", "C"]],
			["c", null],
		]);
		const target = new Map([
			["c", ["D"]],
			["a", ["C"]],
			["b", null],
		]);
		const equal = agreement(reference, target);
		check("sweep.agreement_counts", equal.common === 1 && equal.lost === 1 && equal.gained === 1 && equal.agreement === 0);
		const baseline = {
			thinking: "off",
			concurrency: 1,
			valid: 6,
			seconds: 20,
			anomaly_rate: 0,
			failures: 0,
			partials: 0,
			truncated: 0,
			latency_p95_ms: 3000,
			peak_mib: 1000,
			gpu: [{ peak_mib: 1000, capacity_mib: 8192 }],
			vs_serial: { agreement: 1 },
		};
		const criteria = { min_agreement: 0.95, max_vram_mib: 6000, max_p95_ms: 6000 };
		const faster = { ...baseline, concurrency: 2, seconds: 12 };
		check("sweep.selects_reliable", rankArms([baseline, faster], criteria).selected.off === 2);
		for (const [name, override] of Object.entries({
			repeats: { vs_first_repeat: { agreement: 0.75 } },
			missing_telemetry: { peak_mib: null },
			unstable: { vs_serial: { agreement: 0.6 } },
			memory: { peak_mib: 7000 },
			latency: { latency_p95_ms: 9000 },
			failure: { failures: 1 },
			anomaly: { anomaly_rate: 0.1 },
			shorter_budget: { clipped_requests: 1 },
			thinking: { reasoning_responses: 1 },
		})) {
			check("sweep.excludes_" + name, rankArms([baseline, { ...faster, ...override }], criteria).selected.off === 1);
		}
		const tinySource = join(tmp, "tiny_source.json");
		writeFileSync(tinySource, `${JSON.stringify(sourceRows, null, 2)}\n`, "utf8");
		const blindOut = join(tmp, "out", "blind.json");
		const goldOut = join(tmp, "out", "gold.json");
		const dry = node([SPLIT_SCRIPT, "--source", tinySource, "--split", "dev", "--blind-out", blindOut, "--gold-out", goldOut, "--dry-run"]);
		check("split.dry_run_exit", dry.status === 0, dry.stderr);
		check("split.dry_run_no_files", !existsSync(blindOut) && !existsSync(goldOut));
		check("split.dry_run_no_answer_print", !`${dry.stdout}${dry.stderr}`.includes("SYNTHETIC_"));
		const realSplit = node([SPLIT_SCRIPT, "--source", tinySource, "--split", "dev", "--blind-out", blindOut, "--gold-out", goldOut]);
		check("split.real_exit", realSplit.status === 0, realSplit.stderr);
		check("split.no_answer_print", !`${realSplit.stdout}${realSplit.stderr}`.includes("SYNTHETIC_"));
		if (realSplit.status === 0) {
			const summary = JSON.parse(realSplit.stdout);
			const blindBytes = readFileSync(blindOut);
			const goldBytes = readFileSync(goldOut);
			const blindRows = JSON.parse(blindBytes.toString("utf8"));
			const goldRows = JSON.parse(goldBytes.toString("utf8"));
			check("split.summary_ok", summary.ok === true && summary.split === "dev" && summary.answers_printed === false);
			check("split.blind_hash", summary.blind.sha256 === sha256(blindBytes));
			check("split.gold_hash", summary.gold.sha256 === sha256(goldBytes));
			check("split.blind_count", blindRows.length === 3 && goldRows.length === 3);
			check(
				"split.blind_strict_7_fields",
				blindRows.every((row) => {
					const keys = Object.keys(row);
					return keys.length === 7 && keys.every((key) => blindFieldsSet.has(key));
				}),
			);
			check("split.blind_no_answer_text", !blindBytes.toString("utf8").includes("SYNTHETIC_"));
			check("split.gold_has_answers", goldRows[0].answers[0] === "B" && goldRows[1].answers.length === 2 && goldRows[2].answers.length === 2);
			check("split.gold_answer_text_string", goldRows[0].answer_text === "SYNTHETIC_ANSWER_TEXT_0" && goldRows[2].answer_text === "SYNTHETIC_ANSWER_TEXT_2");
			check(
				"split.gold_answer_text_array",
				Array.isArray(goldRows[1].answer_text) &&
					goldRows[1].answer_text.length === 2 &&
					goldRows[1].answer_text[0] === "SYNTHETIC_ANSWER_TEXT_1_A" &&
					goldRows[1].answer_text[1] === "SYNTHETIC_ANSWER_TEXT_1_B",
			);
			check(
				"split.blind_omits_answer_text_array",
				blindRows.every((row) => !Object.hasOwn(row, "answer_text")),
			);
			check("split.gold_answer_text_null", splitDataset([{ ...sourceRows[0], answer_text: null }], "dev").gold[0].answer_text === null);
			check(
				"split.summary_distribution",
				summary.blind.distribution.single_choice === 1 && summary.blind.distribution.multiple_choice === 1 && summary.blind.distribution.fill_blank === 1,
			);
		}
		const badSplit = node([
			SPLIT_SCRIPT,
			"--source",
			tinySource,
			"--split",
			"test",
			"--blind-out",
			join(tmp, "bad_blind.json"),
			"--gold-out",
			join(tmp, "bad_gold.json"),
		]);
		check("split.test_shape_rejects_small", badSplit.status !== 0 && /10000/u.test(`${badSplit.stdout}${badSplit.stderr}`));
		check("split.test_shape_no_answer_print", !`${badSplit.stdout}${badSplit.stderr}`.includes("SYNTHETIC_"));
		const shape = splitDataset(source, "test");
		check(
			"split.test_shape_accepts_10k",
			shape.count === 10000 &&
				shape.distribution.single_choice === 9587 &&
				shape.distribution.multiple_choice === 147 &&
				shape.distribution.fill_blank === 266 &&
				shape.blind.every((row) => Object.keys(row).length === 7),
		);
		const wrongDistribution = [...source];
		wrongDistribution[0] = { ...wrongDistribution[0], id: "syn_flip", question_type: "multiple_choice", answers: ["A", "C"] };
		let wrongRejected = false;
		try {
			splitDataset(wrongDistribution, "test");
		} catch (error) {
			wrongRejected = /type count mismatch/u.test(String(error.message));
		}
		check("split.test_shape_rejects_distribution", wrongRejected);
		let duplicateRejected = false;
		try {
			splitDataset([sourceRows[0], sourceRows[0]], "dev");
		} catch (error) {
			duplicateRejected = /duplicate id/u.test(String(error.message));
		}
		check("split.rejects_duplicate_id", duplicateRejected);
		let fillChoicesRejected = false;
		try {
			splitDataset([{ ...sourceRows[2], choices: { A: "x" } }], "dev");
		} catch (error) {
			fillChoicesRejected = /fill_blank/u.test(String(error.message));
		}
		check("split.rejects_fill_blank_choices", fillChoicesRejected);
		const badAnswerTextCases = [
			["scalar", 123],
			["object", { value: "x" }],
			["array_mixed", ["ok", 1]],
			["array_nested", [["A"]]],
		];
		for (const [name, badValue] of badAnswerTextCases) {
			let rejected = false;
			try {
				splitDataset([{ ...sourceRows[0], answer_text: badValue }], "dev");
			} catch (error) {
				rejected = /answer_text/u.test(String(error.message));
			}
			check(`split.rejects_answer_text_${name}`, rejected);
		}

		// ---- 3. check-props ----
		const fakeModelName = "Fake-Qwen3.5-4B-Q4_K_M.gguf";
		const templateText = "{% for m in messages %}{{ m.content }}{% endfor %}";
		const baseProps = {
			default_generation_settings: {
				n_ctx: 16384,
				params: {
					seed: 4294967295,
					temperature: 1,
					top_p: 0.95,
					top_k: 20,
					min_p: 0,
					presence_penalty: 1.5,
					frequency_penalty: 0,
					repeat_penalty: 1,
					repeat_last_n: 64,
					samplers: ["temperature"],
				},
			},
			total_slots: 4,
			model_alias: "qwen3.5-4b",
			model_ftype: "Q4_K_M",
			model_path: `/models/${fakeModelName}`,
			modalities: { vision: false },
			media_marker: "selftest-marker",
			chat_template: templateText,
			chat_template_caps: { supports_tools: true },
			bos_token: "<s>",
			eos_token: "</s>",
			build_info: "selftest-build-1",
		};
		const positiveProps = await validateProps({
			props: baseProps,
			modelFile: `/models/${fakeModelName}`,
			parallel: 4,
			maxTokens: 12288,
			ctxPerSlot: 16384,
			backendBuild: "selftest-build-1",
		});
		check("props.positive_ok", positiveProps.ok === true, positiveProps.errors.join("; "));
		check("props.observed_slots_ctx", positiveProps.observed.total_slots === 4 && positiveProps.observed.n_ctx === 16384);
		check("props.observed_vision_false", positiveProps.observed.vision === false);
		check(
			"props.observed_template_sha",
			positiveProps.observed.chat_template_sha256 === sha256(templateText) && typeof positiveProps.observed.stable_identity_sha256 === "string",
		);
		const negativeCases = [
			["vision_true", { ...baseProps, modalities: { vision: true } }, {}, "modalities_vision_false"],
			["ctx_too_small", { ...baseProps, default_generation_settings: { ...baseProps.default_generation_settings, n_ctx: 12288 } }, {}, "n_ctx_min_reserve"],
			["slots_mismatch", { ...baseProps, total_slots: 2 }, {}, "total_slots_match"],
			["template_missing", (({ chat_template, ...rest }) => rest)(baseProps), {}, "chat_template_present"],
			["unknown_field", { ...baseProps, evil_answer_field: "x" }, {}, "props_schema_valid"],
			["model_basename_mismatch", baseProps, { modelFile: "/models/Other-Qwen3.5-4B-Q4_K_M.gguf" }, "model_file_match"],
			["build_mismatch", baseProps, { backendBuild: "other-build" }, "build_info_match"],
		];
		for (const [name, props, overrides, expectedCheck] of negativeCases) {
			const result = await validateProps({
				props,
				modelFile: overrides.modelFile ?? `/models/${fakeModelName}`,
				parallel: 4,
				maxTokens: 12288,
				ctxPerSlot: 16384,
				backendBuild: overrides.backendBuild ?? "selftest-build-1",
			});
			const hit = result.errors.some((item) => item.startsWith(expectedCheck)) || result.checks[expectedCheck]?.ok === false;
			check(`props.negative_${name}`, result.ok === false && hit, result.errors.join("; "));
		}
		const propsPath = join(tmp, "props.json");
		const propsOut = join(tmp, "server-props.json");
		writeFileSync(propsPath, `${JSON.stringify(baseProps, null, 2)}\n`, "utf8");
		const propsCliOk = node([
			CHECK_PROPS_SCRIPT,
			"--props",
			propsPath,
			"--out",
			propsOut,
			"--model-file",
			`/models/${fakeModelName}`,
			"--parallel",
			"4",
			"--max-tokens",
			"12288",
			"--ctx-per-slot",
			"16384",
			"--backend-build",
			"selftest-build-1",
		]);
		check("props.cli_positive_exit", propsCliOk.status === 0, propsCliOk.stderr);
		check("props.cli_exports_validated", existsSync(propsOut) && JSON.parse(readFileSync(propsOut, "utf8")).build_info === "selftest-build-1");
		const badPropsPath = join(tmp, "bad-props.json");
		writeFileSync(badPropsPath, `${JSON.stringify({ ...baseProps, modalities: { vision: true } }, null, 2)}\n`, "utf8");
		const propsCliBad = node([CHECK_PROPS_SCRIPT, "--props", badPropsPath, "--out", join(tmp, "unused.json"), "--model-file", `/models/${fakeModelName}`]);
		check("props.cli_negative_exit", propsCliBad.status !== 0 && /modalities_vision_false/u.test(propsCliBad.stdout));

		// ---- 4. runner dry-run ----
		const fakeModel = join(tmp, "Fake-Qwen3.5-4B-Q4_K_M.gguf");
		const fakeModelBytes = Buffer.from("FAKE-GGUF-SYNTHETIC-MODEL-BYTES".repeat(64), "utf8");
		writeFileSync(fakeModel, fakeModelBytes);
		const fakeServer = join(tmp, process.platform === "win32" ? "llama-server.exe" : "llama-server");
		writeFileSync(fakeServer, "synthetic placeholder binary", "utf8");
		const devBlindRows = [
			{
				id: "dev_single_1",
				school_stage: "高中",
				grade: 10,
				subject: "数学",
				question_type: "single_choice",
				question: "合成开发题一",
				choices: { A: "甲", B: "乙" },
			},
			{
				id: "dev_fill_1",
				school_stage: "高中",
				grade: 10,
				subject: "数学",
				question_type: "fill_blank",
				question: "合成开发题二",
				choices: {},
			},
		];
		const devBlindPath = join(tmp, "dev_blind.json");
		writeFileSync(devBlindPath, `${JSON.stringify(devBlindRows, null, 2)}\n`, "utf8");
		const runsDir = join(tmp, "runs");
		const classBlind = join(tmp, "synthetic-class.json");
		writeFileSync(classBlind, JSON.stringify(shape.blind));
		const formalArgs = [
			RUNNER_SCRIPT,
			"run",
			"--dry-run",
			"--preset",
			"qwen3.5-2b",
			"--gpu",
			"24",
			"--thinking",
			"high",
			"--split",
			"test",
			"--blind",
			classBlind,
			"--model-file",
			fakeModel,
			"--llama-server",
			fakeServer,
			"--runs-dir",
			runsDir,
			"--run-id",
			"test-plan",
		];
		const formal = node(formalArgs);
		const planFormal = formal.status === 0 ? JSON.parse(formal.stdout) : null;
		check(
			"runner.formal_default_serial",
			planFormal?.server.parallel === 1 &&
				planFormal.server.concurrency === 1 &&
				planFormal.protocol.phase_b_mode === "active" &&
				planFormal.client_args.includes("--no-shuffle"),
			formal.stderr,
		);
		const measured = node([...formalArgs, "--parallel", "4", "--concurrency", "2"]);
		const measuredPlan = measured.status === 0 ? JSON.parse(measured.stdout) : null;
		check("runner.formal_measured_concurrency", measuredPlan?.server.parallel === 4 && measuredPlan.server.concurrency === 2, measured.stderr);
		const small = node([...formalArgs, "--ctx-per-slot", "2048", "--max-tokens", "1536"]);
		check("runner.v2_small_context", small.status === 0 && JSON.parse(small.stdout).server.context_policy === "measure-near-limit", small.stderr);
		const dryRun = node([
			RUNNER_SCRIPT,
			"run",
			"--dry-run",
			"--preset",
			"qwen3.5-4b",
			"--gpu",
			"24",
			"--thinking",
			"high",
			"--split",
			"dev",
			"--blind",
			devBlindPath,
			"--model-file",
			fakeModel,
			"--llama-server",
			fakeServer,
			"--runs-dir",
			runsDir,
			"--run-id",
			"selftest-dry-run-4b",
		]);
		check("runner.dry_run_exit", dryRun.status === 0, dryRun.stderr);
		check("runner.dry_run_no_writes", !existsSync(runsDir));
		if (dryRun.status === 0) {
			const plan = JSON.parse(dryRun.stdout);
			const modelSha = sha256(fakeModelBytes);
			check("runner.plan_dry_run_flag", plan.dry_run === true && plan.run_id === "selftest-dry-run-4b");
			check(
				"runner.plan_model_sha",
				plan.model.sha256 === modelSha && plan.model.bytes === fakeModelBytes.length && plan.model.version.endsWith(`:${modelSha}`),
			);
			check("runner.plan_blind_binding", plan.blind.count === 2 && plan.blind.sha256 === sha256(readFileSync(devBlindPath)));
			check(
				"runner.plan_profile_4b_24g",
				plan.server.parallel === 8 &&
					plan.server.threads === 16 &&
					plan.server.ctx_per_slot === 16384 &&
					plan.server.ctx_total === 131072 &&
					plan.server.max_tokens === 12288,
			);
			check(
				"runner.plan_v2_protocol_defaults",
				plan.collection_protocol === "text-collect-v2" &&
					plan.protocol?.family === "v2" &&
					plan.protocol?.run_protocol_version === "text-run-v3" &&
					plan.protocol?.prompt_version === "text-free-v3" &&
					plan.protocol?.recovery_version === "text-recover-v15" &&
					plan.protocol?.phase_b_mode === "active" &&
					plan.protocol?.idle_timeout_ms === 15000 &&
					plan.protocol?.queue_timeout_ms === 120000 &&
					plan.protocol?.first_token_timeout_ms === 120000,
			);
			check("runner.plan_sampling_frozen_b", plan.sampling.id === "frozen_b" && plan.sampling.temperature === 1 && plan.sampling.presence_penalty === 1.5);
			const serverArgs = plan.server_args;
			check(
				"runner.plan_server_args",
				serverArgs.includes("--ctx-size") &&
					serverArgs[serverArgs.indexOf("--ctx-size") + 1] === "131072" &&
					serverArgs.includes("--parallel") &&
					serverArgs[serverArgs.indexOf("--parallel") + 1] === "8" &&
					serverArgs.includes("--threads") &&
					serverArgs[serverArgs.indexOf("--threads") + 1] === "16" &&
					serverArgs.includes("--cache-type-k") &&
					serverArgs.includes("q8_0") &&
					serverArgs.includes("--flash-attn") &&
					serverArgs.includes("--jinja") &&
					serverArgs.includes("--reasoning-format") &&
					!serverArgs.includes("--mmproj"),
			);
			const clientArgs = plan.client_args;
			check(
				"runner.plan_client_args",
				clientArgs.includes("--no-shuffle") &&
					clientArgs.includes("--split") &&
					clientArgs[clientArgs.indexOf("--split") + 1] === "dev" &&
					clientArgs.includes("--expected-dataset-sha256") &&
					clientArgs[clientArgs.indexOf("--expected-dataset-sha256") + 1] === plan.blind.sha256 &&
					clientArgs.includes("--thinking") &&
					clientArgs[clientArgs.indexOf("--thinking") + 1] === "high" &&
					clientArgs.includes("--concurrency") &&
					clientArgs[clientArgs.indexOf("--concurrency") + 1] === "8" &&
					!clientArgs.includes("--gold") &&
					clientArgs.includes("--collection-protocol") &&
					clientArgs[clientArgs.indexOf("--collection-protocol") + 1] === "text-collect-v2" &&
					clientArgs[clientArgs.indexOf("--phase-b-mode") + 1] === "active" &&
					clientArgs[clientArgs.indexOf("--thinking-control") + 1] === "enable_thinking" &&
					clientArgs.includes("--idle-timeout-ms"),
			);
		}
		const dryRun2b = node([
			RUNNER_SCRIPT,
			"run",
			"--dry-run",
			"--preset",
			"qwen3.5-2b",
			"--gpu",
			"8",
			"--thinking",
			"off",
			"--split",
			"dev",
			"--blind",
			devBlindPath,
			"--model-file",
			fakeModel,
			"--llama-server",
			fakeServer,
			"--runs-dir",
			runsDir,
			"--run-id",
			"selftest-dry-run-2b",
		]);
		check("runner.2b_dry_run_exit", dryRun2b.status === 0, dryRun2b.stderr);
		if (dryRun2b.status === 0) {
			const plan = JSON.parse(dryRun2b.stdout);
			check("runner.2b_8g_profile", plan.server.parallel === 4 && plan.server.ctx_total === 65536 && plan.server.gpu.vram_profile === "8");
		}
		const v2Args = [
			RUNNER_SCRIPT,
			"run",
			"--dry-run",
			"--preset",
			"qwen3.5-2b",
			"--gpu",
			"24",
			"--thinking",
			"off",
			"--split",
			"dev",
			"--blind",
			devBlindPath,
			"--model-file",
			fakeModel,
			"--llama-server",
			fakeServer,
			"--collection-protocol",
			"text-collect-v2",
			"--phase-b-mode",
			"shadow",
			"--idle-timeout-ms",
			"15000",
			"--runs-dir",
			runsDir,
			"--run-id",
			"selftest-dry-run-v2",
		];
		const v2Dry = node(v2Args);
		check("runner.v2_dry_run_exit", v2Dry.status === 0, v2Dry.stderr);
		if (v2Dry.status === 0) {
			const plan = JSON.parse(v2Dry.stdout);
			check(
				"runner.v2_plan_protocol",
				plan.collection_protocol === "text-collect-v2" &&
					plan.protocol?.family === "v2" &&
					plan.protocol?.run_protocol_version === "text-run-v3" &&
					plan.protocol?.prompt_version === "text-free-v3" &&
					plan.protocol?.recovery_version === "text-recover-v15" &&
					plan.protocol?.event_version === "text-stream-v1" &&
					plan.protocol?.phase_b_mode === "shadow" &&
					plan.protocol?.idle_timeout_ms === 15000,
			);
			check(
				"runner.v2_2b_24_frozen_server_shape",
				plan.server.parallel === 16 &&
					plan.server.threads === 16 &&
					plan.server.ctx_per_slot === 16384 &&
					plan.server.ctx_total === 262144 &&
					plan.server.batch_size === 512 &&
					plan.server.ubatch_size === 128 &&
					plan.server_args[plan.server_args.indexOf("--ctx-size") + 1] === "262144" &&
					plan.server_args[plan.server_args.indexOf("--threads") + 1] === "16" &&
					plan.server_args[plan.server_args.indexOf("--parallel") + 1] === "16",
			);
			const clientArgs = plan.client_args;
			check(
				"runner.v2_client_args",
				clientArgs[clientArgs.indexOf("--collection-protocol") + 1] === "text-collect-v2" &&
					clientArgs[clientArgs.indexOf("--phase-b-mode") + 1] === "shadow" &&
					clientArgs[clientArgs.indexOf("--idle-timeout-ms") + 1] === "15000" &&
					!clientArgs.includes("--gold"),
			);
		}
		const v2OffArgs = [...v2Args];
		v2OffArgs[v2OffArgs.indexOf("--phase-b-mode") + 1] = "off";
		v2OffArgs[v2OffArgs.indexOf("selftest-dry-run-v2")] = "selftest-dry-run-v2-off";
		const v2OffDry = node(v2OffArgs);
		check("runner.v2_phase_b_off_exit", v2OffDry.status === 0, v2OffDry.stderr);
		if (v2OffDry.status === 0) {
			const plan = JSON.parse(v2OffDry.stdout);
			check("runner.v2_phase_b_off", plan.protocol?.phase_b_mode === "off" && plan.client_args[plan.client_args.indexOf("--phase-b-mode") + 1] === "off");
		}
		const v2ActiveDry = node([...v2Args, "--phase-b-mode", "active", "--concurrency", "2", "--thinking-control", "reasoning_effort"]);
		check(
			"runner.explicit_active_and_client_concurrency",
			v2ActiveDry.status === 0 && JSON.parse(v2ActiveDry.stdout).protocol.phase_b_mode === "active" && JSON.parse(v2ActiveDry.stdout).server.concurrency === 2,
			v2ActiveDry.stderr,
		);
		const negativeDryRuns = [
			["v2_no_fictitious_high", ["--thinking", "high", "--thinking-control", "none"], /supported control/u],
			["v2_excess_concurrency", ["--parallel", "1", "--concurrency", "2"], /concurrency/u],
			["v2_queue_timeout", ["--timeout-ms", "1000", "--queue-timeout-ms", "1500"], /queue-timeout-ms/u],
			["v1_rejects_phase_b", ["--collection-protocol", "text-collect-v1", "--phase-b-mode", "shadow"], /require --collection-protocol text-collect-v2/u],
			["v1_rejects_idle_timeout", ["--collection-protocol", "text-collect-v1", "--idle-timeout-ms", "15000"], /require --collection-protocol text-collect-v2/u],
			["v2_rejects_unknown_phase_b", ["--collection-protocol", "text-collect-v2", "--phase-b-mode", "guess"], /must be active, shadow or off/u],
			[
				"v2_rejects_idle_over_timeout",
				["--collection-protocol", "text-collect-v2", "--timeout-ms", "1000", "--idle-timeout-ms", "2000"],
				/cannot exceed --timeout-ms/u,
			],
			["rejects_unknown_collection_protocol", ["--collection-protocol", "text-collect-v3"], /must be text-collect-v1 or text-collect-v2/u],
		];
		for (const [name, extraArgs, expected] of negativeDryRuns) {
			const result = node([
				RUNNER_SCRIPT,
				"run",
				"--dry-run",
				"--preset",
				"qwen3.5-2b",
				"--gpu",
				"24",
				"--thinking",
				"off",
				"--split",
				"dev",
				"--blind",
				devBlindPath,
				"--model-file",
				fakeModel,
				"--llama-server",
				fakeServer,
				...extraArgs,
				"--runs-dir",
				runsDir,
				"--run-id",
				`selftest-neg-${name}`,
			]);
			check(`runner.${name}_rejected`, result.status !== 0 && expected.test(result.stderr), result.stderr);
		}
		const missingPlanId = "selftest-missing-plan-resume";
		mkdirSync(join(runsDir, missingPlanId, "client", `run-${missingPlanId}`), { recursive: true });
		const missingPlanResume = node([
			RUNNER_SCRIPT,
			"resume",
			"--preset",
			"qwen3.5-2b",
			"--gpu",
			"24",
			"--thinking",
			"off",
			"--split",
			"dev",
			"--blind",
			devBlindPath,
			"--model-file",
			fakeModel,
			"--llama-server",
			fakeServer,
			"--runs-dir",
			runsDir,
			"--run-id",
			missingPlanId,
		]);
		check(
			"runner.missing_plan_resume_rejected",
			missingPlanResume.status !== 0 &&
				/saved plan is missing/u.test(missingPlanResume.stderr) &&
				!`${missingPlanResume.stdout}${missingPlanResume.stderr}`.includes('"ok": true'),
			missingPlanResume.stderr,
		);
		check(
			"runner.missing_plan_resume_not_rebuilt",
			!existsSync(join(runsDir, missingPlanId, "orchestrator", "plan.json")) && !existsSync(join(runsDir, missingPlanId, "server")),
		);
		const missingPlanRunExistingClient = node([
			RUNNER_SCRIPT,
			"run",
			"--preset",
			"qwen3.5-2b",
			"--gpu",
			"24",
			"--thinking",
			"off",
			"--split",
			"dev",
			"--blind",
			devBlindPath,
			"--model-file",
			fakeModel,
			"--llama-server",
			fakeServer,
			"--runs-dir",
			runsDir,
			"--run-id",
			missingPlanId,
		]);
		check(
			"runner.missing_plan_run_existing_client_rejected",
			missingPlanRunExistingClient.status !== 0 &&
				/saved plan is missing/u.test(missingPlanRunExistingClient.stderr) &&
				!`${missingPlanRunExistingClient.stdout}${missingPlanRunExistingClient.stderr}`.includes('"ok": true'),
			missingPlanRunExistingClient.stderr,
		);
		const crossRunId = "selftest-cross-protocol";
		const crossV2Args = v2Args.map((arg) => (arg === "selftest-dry-run-v2" ? crossRunId : arg));
		const crossV2Dry = node(crossV2Args);
		check("runner.cross_protocol_fixture_dry_run", crossV2Dry.status === 0, crossV2Dry.stderr);
		if (crossV2Dry.status === 0) {
			const crossPlan = JSON.parse(crossV2Dry.stdout);
			const crossPlanPath = join(runsDir, crossRunId, "orchestrator", "plan.json");
			mkdirSync(dirname(crossPlanPath), { recursive: true });
			mkdirSync(join(runsDir, crossRunId, "client", `run-${crossRunId}`), { recursive: true });
			writeFileSync(crossPlanPath, `${JSON.stringify(crossPlan, null, 2)}\n`, "utf8");
			const crossResume = node([
				RUNNER_SCRIPT,
				"run",
				"--collection-protocol",
				"text-collect-v1",
				"--preset",
				"qwen3.5-2b",
				"--gpu",
				"24",
				"--thinking",
				"off",
				"--split",
				"dev",
				"--blind",
				devBlindPath,
				"--model-file",
				fakeModel,
				"--llama-server",
				fakeServer,
				"--runs-dir",
				runsDir,
				"--run-id",
				crossRunId,
			]);
			check(
				"runner.cross_protocol_resume_rejected",
				crossResume.status !== 0 &&
					/different plan/u.test(crossResume.stderr) &&
					/collection_protocol/u.test(crossResume.stderr) &&
					!`${crossResume.stdout}${crossResume.stderr}`.includes('"ok": true'),
				crossResume.stderr,
			);
			check("runner.cross_protocol_no_server_started", !existsSync(join(runsDir, crossRunId, "server")));
		}
		const ntModel = join(tmp, "Fake-Qwen2.5-7B-Instruct-Q4_K_M.gguf");
		writeFileSync(ntModel, "FAKE-NON-THINKING-MODEL".repeat(16), "utf8");
		const ntRun = node([
			RUNNER_SCRIPT,
			"run",
			"--dry-run",
			"--preset",
			"qwen2.5-7b-instruct",
			"--gpu",
			"24",
			"--thinking",
			"off",
			"--split",
			"dev",
			"--blind",
			devBlindPath,
			"--model-file",
			ntModel,
			"--llama-server",
			fakeServer,
			"--runs-dir",
			runsDir,
			"--run-id",
			"selftest-dry-run-nt",
		]);
		check("runner.non_thinking_dry_run_exit", ntRun.status === 0, ntRun.stderr);
		if (ntRun.status === 0) {
			const plan = JSON.parse(ntRun.stdout);
			check(
				"runner.non_thinking_preset",
				plan.server.parallel === 4 &&
					plan.server.ctx_per_slot === 8192 &&
					plan.server.ctx_total === 32768 &&
					plan.server.max_tokens === 4096 &&
					plan.sampling.id === "non_thinking" &&
					plan.sampling.presence_penalty === 0,
			);
			check("runner.non_thinking_server_args", plan.server_args[plan.server_args.indexOf("--ctx-size") + 1] === "32768");
		}
		const ntHigh = node([
			RUNNER_SCRIPT,
			"run",
			"--dry-run",
			"--preset",
			"qwen2.5-7b-instruct",
			"--gpu",
			"24",
			"--thinking",
			"high",
			"--split",
			"dev",
			"--blind",
			devBlindPath,
			"--model-file",
			ntModel,
			"--llama-server",
			fakeServer,
			"--runs-dir",
			runsDir,
			"--run-id",
			"selftest-dry-run-nt-high",
		]);
		check("runner.non_thinking_high_rejected", ntHigh.status !== 0);
		const badCtx = node([
			RUNNER_SCRIPT,
			"run",
			"--dry-run",
			"--preset",
			"qwen3.5-2b",
			"--thinking",
			"off",
			"--split",
			"dev",
			"--blind",
			devBlindPath,
			"--model-file",
			fakeModel,
			"--llama-server",
			fakeServer,
			"--ctx-per-slot",
			"8192",
			"--runs-dir",
			runsDir,
			"--run-id",
			"selftest-dry-run-bad-ctx",
		]);
		check("runner.v2_adaptive_context", badCtx.status === 0 && JSON.parse(badCtx.stdout).server.ctx_per_slot === 8192, badCtx.stderr);
		const preflightDry = node([
			RUNNER_SCRIPT,
			"preflight",
			"--dry-run",
			"--preset",
			"qwen3.5-2b",
			"--gpu",
			"24",
			"--thinking",
			"high",
			"--model-file",
			fakeModel,
			"--llama-server",
			fakeServer,
			"--runs-dir",
			runsDir,
			"--run-id",
			"preflight-selftest",
		]);
		check("runner.preflight_dry_run_exit", preflightDry.status === 0, preflightDry.stderr);
		if (preflightDry.status === 0) {
			const plan = JSON.parse(preflightDry.stdout);
			check(
				"runner.preflight_plan_synthetic",
				plan.dry_run === true &&
					plan.preflight.synthetic_only === true &&
					plan.preflight.official_questions_used === false &&
					plan.preflight.gold_read === false &&
					plan.preflight.count === 3 &&
					plan.preflight.prompts.length === 3 &&
					plan.blind === null,
			);
		}

		// ---- 4b. preflight against a synthetic mock HTTP server ----
		const mockScript = join(tmp, "mock-llama-server.mjs");
		const mockSource = [
			'import { createServer } from "node:http";',
			'const mode = process.env.MOCK_MODE ?? "ok";',
			'const modelName = "Fake-Qwen3.5-4B-Q4_K_M.gguf";',
			"const props = {",
			"  default_generation_settings: { n_ctx: 16384, params: { seed: 4294967295, temperature: 1, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 1.5, frequency_penalty: 0, repeat_penalty: 1, repeat_last_n: 64, samplers: ['temperature'] } },",
			"  total_slots: 2, model_alias: 'qwen3.5-4b', model_ftype: 'Q4_K_M',",
			"  model_path: '/models/' + modelName,",
			"  modalities: { vision: false }, media_marker: 'mock-marker',",
			"  chat_template: 'MOCK_TEMPLATE_CONTENT', chat_template_caps: { supports_tools: true },",
			"  bos_token: '<s>', eos_token: '</s>', build_info: 'mock-build-1',",
			"};",
			"const server = createServer((req, res) => {",
			"  if (req.method === 'GET' && req.url === '/props') {",
			"    res.writeHead(200, { 'content-type': 'application/json' });",
			"    res.end(JSON.stringify(props));",
			"    return;",
			"  }",
			"  if (req.method === 'POST' && req.url === '/v1/chat/completions') {",
			"    let reqData=''; req.setEncoding('utf8');req.on('data', part => reqData+=part);",
			"    req.on('end', () => {",
			"      const input=JSON.parse(reqData);",
			"      if(input.stream!==true||input.tools||input.chat_template_kwargs?.enable_thinking!==false){res.writeHead(400);res.end();return;}",
			"      const content=mode==='empty'?'':input.response_format?.type==='json_schema'?JSON.stringify({status:'answered',answers:['30','42']}):'答案：A。';",
			"      res.writeHead(200,{'content-type':'text/event-stream'});",
			"      res.end('data: '+JSON.stringify({choices:[{index:0,delta:{content},finish_reason:'stop'}]})+'\\n\\ndata: [DONE]\\n\\n');",
			"    });",
			"    return;",
			"  }",
			"  res.writeHead(404); res.end('not found');",
			"});",
			"server.listen(0, '127.0.0.1', () => console.log('LISTENING ' + server.address().port));",
			"process.on('SIGTERM', () => server.close(() => process.exit(0)));",
		].join("\n");
		writeFileSync(mockScript, `${mockSource}\n`, "utf8");
		const mockRunsDir = join(tmp, "mock-runs");
		const mockOk = await startMockServer(mockScript, "ok");
		try {
			const pOk = node([
				RUNNER_SCRIPT,
				"preflight",
				"--preset",
				"qwen3.5-4b",
				"--gpu",
				"24",
				"--thinking",
				"off",
				"--parallel",
				"2",
				"--model-file",
				fakeModel,
				"--base-url",
				`http://127.0.0.1:${mockOk.port}`,
				"--runs-dir",
				mockRunsDir,
				"--run-id",
				"preflight-mock-ok",
				"--preflight-count",
				"2",
				"--preflight-max-tokens",
				"256",
			]);
			check("runner.preflight_mock_ok_exit", pOk.status === 0, (pOk.stderr || pOk.stdout).slice(-600));
			const reportPath = join(mockRunsDir, "preflight-mock-ok", "analysis", "preflight.json");
			check("runner.preflight_mock_ok_report", existsSync(reportPath));
			if (existsSync(reportPath)) {
				const report = JSON.parse(readFileSync(reportPath, "utf8"));
				check(
					"runner.preflight_mock_ok_fields",
					report.ok === true &&
						report.synthetic_only === true &&
						report.protocol === "text-collect-v2" &&
						report.phase_b.transcription === "accepted" &&
						report.attempts.length === 2 &&
						report.attempts.every((a) => a.stream.done_seen && !a.stream.usage_present) &&
						report.server_stopped === false &&
						report.backend_build === "mock-build-1",
				);
			}
		} finally {
			await stopMockServer(mockOk.child);
		}
		const mockEmpty = await startMockServer(mockScript, "empty");
		try {
			const pEmpty = node([
				RUNNER_SCRIPT,
				"preflight",
				"--preset",
				"qwen3.5-4b",
				"--gpu",
				"24",
				"--thinking",
				"off",
				"--parallel",
				"2",
				"--model-file",
				fakeModel,
				"--base-url",
				`http://127.0.0.1:${mockEmpty.port}`,
				"--runs-dir",
				mockRunsDir,
				"--run-id",
				"preflight-mock-empty",
				"--preflight-count",
				"2",
				"--preflight-max-tokens",
				"256",
			]);
			check("runner.preflight_mock_empty_rejected", pEmpty.status !== 0);
			const reportPath = join(mockRunsDir, "preflight-mock-empty", "analysis", "preflight.json");
			check("runner.preflight_mock_empty_report", existsSync(reportPath));
			if (existsSync(reportPath)) {
				const report = JSON.parse(readFileSync(reportPath, "utf8"));
				check("runner.preflight_mock_empty_fields", report.ok === false && /usable text stream/u.test(report.error));
			}
		} finally {
			await stopMockServer(mockEmpty.child);
		}

		// ---- 4a. sealed-run repeat: plan consistency and receipt verification failures ----
		const sealedRunsDir = join(tmp, "sealed-runs");
		const sealedRunId = "selftest-sealed-repeat";
		const sealedBaseArgs = [
			RUNNER_SCRIPT,
			"run",
			"--preset",
			"qwen3.5-2b",
			"--gpu",
			"24",
			"--thinking",
			"off",
			"--split",
			"dev",
			"--blind",
			devBlindPath,
			"--model-file",
			fakeModel,
			"--llama-server",
			fakeServer,
			"--runs-dir",
			sealedRunsDir,
			"--run-id",
			sealedRunId,
		];
		const sealedDry = node([...sealedBaseArgs, "--dry-run"]);
		check("runner.sealed_fixture_dry_run_exit", sealedDry.status === 0, sealedDry.stderr);
		if (sealedDry.status === 0) {
			const sealedPlan = JSON.parse(sealedDry.stdout);
			const savedPlanPath = join(sealedRunsDir, sealedRunId, "orchestrator", "plan.json");
			const sealedClientDir = join(sealedRunsDir, sealedRunId, "client", `run-${sealedRunId}`);
			const sealedReceiptPath = join(sealedRunsDir, sealedRunId, "receipt", "seal-receipt.json");
			mkdirSync(dirname(savedPlanPath), { recursive: true });
			mkdirSync(sealedClientDir, { recursive: true });
			mkdirSync(dirname(sealedReceiptPath), { recursive: true });
			writeFileSync(savedPlanPath, `${JSON.stringify(sealedPlan, null, 2)}\n`, "utf8");
			writeFileSync(join(sealedClientDir, "seal.json"), '{"seal_version":"text-seal-v1","corrupt":true}\n', "utf8");
			writeFileSync(sealedReceiptPath, '{"receipt_version":"text-seal-receipt-v1","corrupt":true}\n', "utf8");
			const modeMismatch = node([...sealedBaseArgs, "--thinking", "high"]);
			check(
				"runner.sealed_rejects_thinking_mismatch",
				modeMismatch.status !== 0 &&
					/different plan/u.test(modeMismatch.stderr) &&
					/thinking/u.test(modeMismatch.stderr) &&
					!`${modeMismatch.stdout}${modeMismatch.stderr}`.includes('"ok": true'),
				modeMismatch.stderr,
			);
			const otherModel = join(tmp, "other-model", "Fake-Qwen3.5-2B-Q4_K_M.gguf");
			mkdirSync(dirname(otherModel), { recursive: true });
			writeFileSync(otherModel, "OTHER-SYNTHETIC-MODEL-BYTES".repeat(16), "utf8");
			const modelMismatchArgs = [...sealedBaseArgs];
			modelMismatchArgs[modelMismatchArgs.indexOf("--model-file") + 1] = otherModel;
			const modelMismatch = node(modelMismatchArgs);
			check(
				"runner.sealed_rejects_model_mismatch",
				modelMismatch.status !== 0 &&
					/model\.(?:file|sha256)/u.test(modelMismatch.stderr) &&
					!`${modelMismatch.stdout}${modelMismatch.stderr}`.includes('"ok": true'),
				modelMismatch.stderr,
			);
			const corruptReceipt = node(sealedBaseArgs);
			check(
				"runner.sealed_corrupt_receipt_rejected",
				corruptReceipt.status !== 0 &&
					/seal receipt verification failed/u.test(corruptReceipt.stderr) &&
					!`${corruptReceipt.stdout}${corruptReceipt.stderr}`.includes('"ok": true'),
				`stdout=${corruptReceipt.stdout}\nstderr=${corruptReceipt.stderr}`,
			);
			rmSync(sealedReceiptPath, { force: true });
			const missingReceipt = node(sealedBaseArgs);
			check(
				"runner.sealed_missing_receipt_rejected",
				missingReceipt.status !== 0 &&
					/receipt is missing/u.test(missingReceipt.stderr) &&
					!`${missingReceipt.stdout}${missingReceipt.stderr}`.includes('"ok": true'),
				missingReceipt.stderr,
			);
			rmSync(savedPlanPath, { force: true });
			writeFileSync(sealedReceiptPath, "{}\n", "utf8");
			const missingPlan = node(sealedBaseArgs);
			check(
				"runner.sealed_missing_plan_rejected",
				missingPlan.status !== 0 && /saved plan is missing/u.test(missingPlan.stderr) && !`${missingPlan.stdout}${missingPlan.stderr}`.includes('"ok": true'),
				missingPlan.stderr,
			);
		}

		// ---- 5. package whitelist predicates ----
		const allowedPaths = [
			"pi-1.6.0/packages/edubench/src/text-eval/cli.ts",
			"pi-1.6.0/package.json",
			"pi-1.6.0/package-lock.json",
			"pi-1.6.0/packages/edubench/test/text-phase3b.test.ts",
			"qwen35-eval-kit/scripts/selftest.mjs",
			"qwen35-eval-kit/scripts/explore-concurrency.mjs",
			"qwen35-eval-kit/scripts/verify-pipeline.mjs",
			"qwen35-eval-kit/scripts/prepare-deployment.mjs",
			"qwen35-eval-kit/scripts/export-review.mjs",
			"qwen35-eval-kit/configs/qwen35_family_presets.json",
			"qwen35-eval-kit/AGENT_DELIVERY_README.md",
		];
		check(
			"package.allows_whitelist",
			allowedPaths.every((relPath) => isSelectedPath(relPath)),
		);
		check("package.rejects_legacy_doc", !isSelectedPath("pi-1.6.0/packages/edubench/docs/text-blind-evaluation.md"));
		const forbiddenPaths = [
			"EduBench_Math.zip",
			"EduBench_Math.zip.sha256",
			"edubench-env/config/smoke-16.jsonl",
			"edubench-env/config/smoke-16.manifest.json",
			"HISTORY-RECONSTRUCTION.md",
			"data/gold/test_gold.json",
			"data/blind/test_blind.json",
			"models/Qwen3.5-2B-Q4_K_M.gguf",
			"pi-1.6.0/node_modules/proper-lockfile/package.json",
			"pi-1.6.0/packages/edubench/src/text-eval/cli.ts.log",
			"qwen35-eval-kit/scripts/foo.log",
			"qwen35-eval-kit/ssh.txt",
			"qwen35-eval-kit/scripts/.env",
			"qwen35-eval-kit/configs/user-local.json",
			"qwen35-eval-kit/dist/out.tar.gz",
			"qwen35-eval-kit/.DS_Store",
			"evidence/anything.json",
			"qwen35-eval-kit/runs/run-1/events.jsonl",
		];
		for (const relPath of forbiddenPaths) check(`package.rejects_${relPath}`, !isSelectedPath(relPath));
		check("package.rejects_unlisted_pi_file", !isSelectedPath("pi-1.6.0/README.md"));
		const lf = normalizeTextBytes(Buffer.from("a\r\nb\rc\n", "utf8"));
		check("package.normalizes_lf", lf.normalized === true && lf.bytes.toString("utf8") === "a\nb\nc\n");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	const total = passed + failures.length;
	console.log(JSON.stringify({ ok: failures.length === 0, passed, failed: failures.length, total, failures }));
	if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
	console.error(`selftest: ${error?.stack ?? String(error)}`);
	process.exit(1);
});
