# Run the EduBench mathematics benchmark

EduBench runs Gaokao single-choice and multiple-choice questions through at most three Pi inferences per trial: one answer attempt and up to two repair rounds. It compares original answers, shuffled options, and variants linked by `metadata.extensions.variant_of`.

[中文用户手册](docs/user-guide.md) · [Agent 执行与验证指南](docs/agent-guide.md)

## Text-only blind evaluation (formal path)

The legacy Pi commands above are kept unchanged for regression. The formal text-question bank workflow lives in a separate, blind-only entry point that reads only the 7-field blind manifest, never accepts gold answers or shuffling, records real `chat_template_kwargs.enable_thinking` on every request, applies the layered `text-recover-v7` recovery protocol (with literal `text-prompt-v3` per-question-type prompts/tools, `text-run-v2` protocol including top-level `presence_penalty`, and stable server-props binding that excludes dynamic `media_marker`; v4 adds verified visible aliases, bold markers, choice punctuation, numeric-lexeme fill arrays and terminal fence variants without weakening conflict checks; v5 rejects example/retracted/abandoned declarations and trailing empty markers, merges JSON object fields before span deduplication, scans terminal fences/markers/bare JSON together independent of order, keeps reasoning fallback on the frozen grammar with alias veto only, and rejects conflicting extra fused fences in R2; v6 adds terminal cross-line headings, echo prefixes, `text` fences and single-line fences, TeX-aware visible fill lexemes preserving `\neq`/`\infty` and numeric spellings, normalized bold/choice punctuation, multi-choice inclusive connectors, scalar brackets, prose suffix recovery, and stricter wrapper/prose/untrusted guards; v7 fixes the remaining boundary probes (single-hash comments, example/retraction across wrapper headings, all-line suffix conflict, non-terminal fill-header conflict, single-line-fence/last-key untrusted guards, unambiguous plain `Final Decision`, and shadow duplicate/non-terminal line rejection) while keeping R1 conflict-first and request/prompt/sampling/score unchanged; `extract-pointer-v1` is an offline, default-disabled shadow module only), streams event logs with a bounded-memory terminal index and persists full request/response evidence. Formal test runs require a clean git worktree, verified model/SHA, live server props/template/build/model/slot/context-reserve bindings, a complete sealed run with matching `seal.sha256` sidecar and no incomplete-draft scoring. Scoring and Predictions export are offline and gold-independent from the runner:

- `edubench text-run` — blind execution with `--no-shuffle`, per-type prompts/tools, deterministic per-ID seeds, hard 3-request budget, `--presence-penalty`, streaming validation, incremental terminal index, same-process `timing.json` and idempotent resume.
- `edubench seal-run` — seals a completed run over protocol, blind snapshot, event log, terminal index, raw-response digest and code/model/template/server fingerprints; verifies/requires the `seal.sha256` sidecar and can write an immutable external `--receipt-out` receipt.
- `edubench score` — offline `fill-width-trim-v1` grading, five-reason anomaly taxonomy, `Predictions_<model_id>_<run_id>.json` export (config binds `protocol_hash`/`seal_sha256`), self-verification and `ScoringAudit_*` (`scoring-audit-v2`, including `seal_sha256` when sealed).
- `edubench compare-predictions` — verifies both ScoringAudit files against Predictions bytes, audit v2, protocol version/hash, per-run seal binding and same gold/blind/scoring before common-valid-sample comparison with per-type metrics, percentage-point deltas and `audit_binding`.

See [文字题库盲评链路](docs/text-blind-evaluation.md) for the contract, command examples, file layout and tests.

### v2 streaming collection protocol (explicit opt-in)

`text-run --collection-protocol text-collect-v2` selects the isolated v2 protocol (`text-run-v3`, `text-free-v3`, `text-recover-v11`, `text-stream-v1`; `--phase-b-mode shadow|off` with default `shadow`, and `--idle-timeout-ms` with default 15000). `text-recover-v10` remains read-only compatible for historical v2 runs/sealed evidence; new v2 runs use `text-recover-v11` (adds generic display-layer fill cleaning without changing scoring semantics). SSE deltas persist incrementally, per-request and idle timeouts are separate, and Phase B transcription is capped at 64 tokens and independently verified by V (complete option-key sets for open choice candidates, complete value boundaries for open fill candidates). v1 remains the default; v1 and v2 protocol hashes, event streams, and seals (`text-seal-v1` vs `text-seal-v2`) are never mixed or resumed across versions; resuming without a saved protocol/plan is rejected. The `qwen35-eval-kit` runner exposes these flags and resolves the Qwen3.5-2B 24GB profile to `--parallel 16 --ctx-size 262144 --threads 16` (512/128, q8_0 KV, Flash Attention on), the RTX 4090 D shape measured in E3 (`e3-20261219T075728Z`): under the default CPU sampling chain np=16 delivered only modest effective-QPS gains vs np=1 (Off 1.22x, High 1.66x) with p95 per-question latency 478.9 s / 549.5 s, so it is a frozen measured shape rather than a proven optimal tier; `--backend-sampling` remains an explicit opt-in experiment (`experimental_not_approved`, E3 measurements recorded in the kit presets' `e3_measured`), and np=64 stays forbidden under the default chain.

## Prepare a dataset and model

From the Pi checkout root, use Node 22.19 or newer. Install dependencies and hydrate provider data if the checkout is new.

```sh
npm ci --ignore-scripts
npm run hydrate:model-data
```

Use a UTF-8 dataset ending in `.json` or `.jsonl`. Keep image paths relative to the dataset directory. PNG, JPEG, WebP, and GIF are supported. EduBench attaches the main image and question or choice images in the initial turn. It checks explanation image references without sending those images to the model.

Validate before running. The quarantine file records the source row and reason for each discarded record. Validation exits with status 1 when no valid choice questions remain.

```sh
packages/edubench/bin/edubench validate --dataset /path/to/questions.jsonl --out ./results/validation
```

To check a combined dataset for linked originals and variants, add `--variant-pairs` to `validate`.

Choose a Pi provider and an exact model ID that supports tool calls. Use a vision model for questions with images. EduBench uses Pi's provider environment variables and the Pi agent directory's `auth.json` and `models.json`. Pass `--agent-dir` to select a different Pi profile. For an OpenAI-compatible deployment, set its URL and models in that profile's `models.json`. Keep credential files outside the results directory.

For a llama.cpp router, set `LLAMA_BASE_URL` to its server URL and pass `--provider llama.cpp` with the model ID. Set `LLAMA_API_KEY` if the server requires it. EduBench discovers the model before it starts any trials.

## Run and resume

```sh
packages/edubench/bin/edubench run --dataset /path/to/questions.jsonl \
	--provider <provider> --model <model-id> --thinking off \
	--shuffle-seeds 101,202 --concurrency 4 --out ./results
```

On Windows, invoke `node --import ./packages/coding-agent/src/experimental/source-resolver.ts ./packages/edubench/src/cli.ts` followed by the same arguments.

To measure wording robustness, run a combined dataset with `--variant-pairs`. EduBench runs each linked original and each variant once in the original option order. This mode rejects missing original links and cannot be combined with `--shuffle-seeds`. Read the two paired accuracies and the original-minus-variant score delta in `layer3.variantRobustness`.

The command prints a run directory under `--out`. It saves the run protocol, a dataset snapshot and image copies, quarantined records, the incremental `trials.jsonl` log, and Pi session files under `sessions/`. It writes `report.json` and `report.md` when the run finishes. A run exits with status 1 when trials fail or coverage is incomplete.

Each trial allows up to three inferences (`protocol.json` records `maxTurns: 3`). When a response writes no submission, submits invalid labels, is cut off at the output limit, or the provider returns a transient error, EduBench sends a repair message in the same session. A `length` stop also doubles the next request's output budget and drops the truncated turn from the request context; the third inference is sent with `tool_choice: "required"`, and after repeated `length` stops that request also disables the reasoning channel. A trial that still has no valid submission after three inferences is recorded as completed with `formatCompliant: false` and scores 0. Visible answer text no longer zeroes a trial; it clears `firstTurnCompliant` instead.

Pass the run directory to `--resume`. Supply the same dataset and model. Omitted thinking, seed, and variant-pair flags use the saved values. You can change the concurrency.

```sh
packages/edubench/bin/edubench run --dataset /path/to/questions.jsonl \
	--provider <provider> --model <model-id> --resume ./results/run-ABC123
```

Resume skips completed trials and retries errored or missing trials. It checks the protocol hash against the dataset, image contents, and the effective model configuration. It saves a digest of the endpoint configuration and omits query values from the displayed URL. After an abrupt termination, it may wait for the previous writer's lock to expire.

## Watch a running batch

Add `--tui` to `run` or `run --resume` in a terminal.

```sh
packages/edubench/bin/edubench run --dataset /path/to/questions.jsonl \
	--provider <provider> --model <model-id> --concurrency 4 --tui
```

The live view shows progress, active trials, and recent persisted results. Use **↑/↓** to inspect a trial and **e** to toggle the recent error filter. Use **q** to close the view while the batch continues. Press **Ctrl+C** to interrupt the batch. Completed trials remain available for resume.

The view closes automatically at the end of the batch. If standard input or output is redirected, the command uses plain output.

## Rebuild or compare reports

```sh
packages/edubench/bin/edubench report --run-dir ./results/run-ABC123
packages/edubench/bin/edubench compare \
	--base ./results/run-ABC123 --target ./results/run-XYZ456
```

The comparison prints Markdown with candidate-minus-baseline deltas. It rejects protocol differences that could change the benchmark. Use `--allow-protocol-mismatch` only when you intend to show the reported differences alongside the deltas.

Read the coverage rows before interpreting scores. Accuracy excludes errored and missing trials. Paired accuracy uses pairs for which both trials completed. Reasoning token averages use only values explicitly reported by the provider, including zero. Layer 3 reports `formatComplianceRate` (valid final submission over completed trials), `firstTurnComplianceRate` (one inference, no visible text, one submission), `effectiveSubmissionRate` (valid submission over planned trials), `repairedCount`, and `repairKinds`. Each trial row records `turns`, `firstTurnCompliant`, `repaired`, and `repairKind`, and usage sums every inference in the trial.

To inspect a trial in Pi's HTML viewer, export its native session with `./pi-test.sh --offline --export <session.jsonl> <output.html>`. To exercise the CLI without real model credentials, follow the [project verification skill](../../.agents/skills/verify-edubench/SKILL.md).
