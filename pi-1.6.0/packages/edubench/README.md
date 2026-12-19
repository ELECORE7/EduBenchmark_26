# Run the EduBench mathematics benchmark

EduBench runs Gaokao single-choice and multiple-choice questions through at most three Pi inferences per trial: one answer attempt and up to two repair rounds. It compares original answers, shuffled options, and variants linked by `metadata.extensions.variant_of`.

[中文用户手册](docs/user-guide.md) · [Agent 执行与验证指南](docs/agent-guide.md)

## Final text-only blind evaluation

Follow the [team runbook](../../../qwen35-eval-kit/AGENT_DELIVERY_README.md) from the root of the repository or standalone kit. The launcher runs a managed llama.cpp server or connects to an external deployment, pins the deployment identity and passes `--no-shuffle` to `text-run`. New text runs use `text-collect-v2`, `text-free-v3`, `text-recover-v15` and `--phase-b-mode active`. Use a separate run ID for each thinking mode.

- `text-run` accepts a seven-field blind input and persists request intents, raw stream frames, decisions and terminal states. It never takes an answer key.
- `seal-run` checks the completed run, including recorded evidence for recovered answers. Keep its receipt outside the run.
- `score` is offline. It applies `fill-width-trim-v1` with math equivalence disabled, exports Predictions and an audit, and retains the five anomaly categories.
- `compare-predictions` verifies both audits and reports the common valid sample and missing counts.

Use the historical [v1 contract](docs/text-blind-evaluation.md) only with explicit `--collection-protocol text-collect-v1`. The commands below apply to the separate legacy mathematics benchmark.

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
