/** Standalone text-only CLI entry: text-run, seal-run, score, compare-predictions. */

import { runTextCommand } from "./cli.ts";

const help = `EduBench text-only evaluation CLI (standalone entry).

Usage
  edubench text-run --blind <path> --no-shuffle --split <train|dev|test>
    --model <id> --model-version <version> --base-url <url> --thinking <off|high>
    --max-tokens <count> [--expected-dataset-sha256 <sha256>]
    [--model-file <gguf> --expected-model-sha256 <sha256>]
    [--server-props <props.json> --backend-build <build>]
    [--backend <llama.cpp|vllm|sglang|openai-compatible>] [--quantization <format>]
    [--thinking-control <enable_thinking|thinking|reasoning_effort|none>] [--context-window <tokens>]
    [--collection-protocol text-collect-v2] [--phase-b-mode <active|shadow|off>]
    [--timeout-ms <n>] [--queue-timeout-ms <n>] [--first-token-timeout-ms <n>] [--idle-timeout-ms <n>]
    [--preflight-only]
    [--output-dir <dir>] [--run-id <id>] [--concurrency <count>] [--resume <runDir>]
  edubench seal-run --run-dir <dir> [--receipt-out <receipt.json>]
  edubench score --run-dir <dir> --gold <path> [--out-dir <dir>] [--scoring-config <json>]
    [--allow-incomplete-draft]
  edubench compare-predictions --base <Predictions.json> --target <Predictions.json>
    --blind <blind.json> [--base-audit <ScoringAudit.json>] [--target-audit <ScoringAudit.json>]
    [--out <comparison.json>] [--scoring-config <json>]

Legacy commands (available through packages/edubench/bin/edubench in the full Pi monorepo)
  edubench validate --dataset <path> [--variant-pairs] [--out <dir>]
  edubench run --dataset <path> --provider <name> --model <id>
  edubench report --run-dir <dir>
  edubench compare --base <runDir> --target <runDir>

text-run is the text-only blind evaluation entry; it never accepts gold answers or shuffling.
`;

const [command, ...args] = process.argv.slice(2);
if (command === undefined || command === "--help" || command === "-h" || args.includes("--help")) {
	process.stdout.write(help);
	process.exitCode = 0;
} else if (
	command === "text-run" ||
	command === "seal-run" ||
	command === "score" ||
	command === "compare-predictions"
) {
	process.exitCode = await runTextCommand(command, args);
} else {
	console.error(`Unknown command ${command}. Run with --help for the text-only commands.`);
	process.exitCode = 1;
}
