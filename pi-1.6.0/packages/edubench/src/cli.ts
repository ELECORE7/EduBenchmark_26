import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { computeBenchmarkReport, selectTrialQuestions } from "./domain/metrics.ts";
import { compareReports, formatMarkdownComparison, formatMarkdownReport } from "./domain/report.ts";
import type { RunProtocol } from "./domain/types.ts";
import { startLiveView } from "./live-view.ts";
import { createRunProtocol } from "./pi-adapter/protocol.ts";
import { loadBenchmarkModel, runBenchmarkTrial } from "./pi-adapter/runner.ts";
import {
	createRun,
	loadRun,
	prepareDataset,
	recordTrial,
	recoverRun,
	saveReport,
	withRunLock,
	writeQuarantine,
} from "./store.ts";
import { runTextCommand } from "./text-eval/cli.ts";

const help = `EduBench evaluates Gaokao choice questions through Pi.

Usage
  edubench validate --dataset <path> [--variant-pairs] [--out <dir>]
  edubench run --dataset <path> --provider <name> --model <id>
    [--thinking <level>] [--agent-dir <dir>] [--out <dir>]
    [--shuffle-seeds <seed,seed> | --no-shuffle] [--variant-pairs]
    [--concurrency <count>] [--resume <runDir>] [--tui]
  edubench report --run-dir <dir>
  edubench compare --base <runDir> --target <runDir> [--allow-protocol-mismatch]
  edubench text-run --blind <path> --no-shuffle --split <train|dev|test>
    --model <id> --model-version <version> --base-url <url>
    --thinking <off|high> --max-tokens <count>
    [--temperature <x>] [--top-p <x>] [--top-k <n>] [--min-p <x>]
    [--presence-penalty <0..2>]
    [--expected-dataset-sha256 <sha256>] [--output-dir <dir>]
    [--concurrency <count>] [--resume <runDir>]
    [--model-file <gguf> --expected-model-sha256 <sha256>]
    [--server-props <props.json> --backend-build <build>]
  edubench seal-run --run-dir <dir> [--receipt-out <receipt.json>]
  edubench score --run-dir <dir> --gold <path> [--out-dir <dir>]
    [--scoring-config <json>] [--allow-incomplete-draft]
  edubench compare-predictions --base <Predictions.json> --target <Predictions.json>
    --blind <blind.json> [--base-audit <ScoringAudit.json>] [--target-audit <ScoringAudit.json>]
    [--out <comparison.json>] [--scoring-config <json>]

--variant-pairs validates links or runs only linked originals and variants, without shuffling.
text-run is the text-only blind evaluation entry; it never accepts gold answers or shuffling.
`;

const outputDefault = "edubench-results";
const seedsDefault = [101, 202];
const stringOption = { type: "string" } as const;
const thinkingLevels = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ModelThinkingLevel[];

async function main(args: string[]): Promise<number> {
	const [command, ...commandArgs] = args;
	if (command === undefined || command === "--help" || command === "-h" || commandArgs.includes("--help")) {
		process.stdout.write(help);
		return 0;
	}
	switch (command) {
		case "validate":
			return validate(commandArgs);
		case "run":
			return run(commandArgs);
		case "report":
			return report(commandArgs);
		case "compare":
			return compare(commandArgs);
		case "text-run":
		case "seal-run":
		case "score":
		case "compare-predictions":
			return runTextCommand(command, commandArgs);
		default:
			throw new Error(`Unknown command ${JSON.stringify(command)}. Run edubench --help for usage.`);
	}
}

async function validate(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: { dataset: stringOption, out: stringOption, "variant-pairs": { type: "boolean" } },
	});
	const dataset = await prepareDataset(required(values.dataset, "dataset"));
	const output = resolve(values.out ?? join(outputDefault, "validation"));
	const path = await writeQuarantine(output, dataset.quarantined);
	console.log(`Valid choice questions ${dataset.questions.length}`);
	console.log(`Quarantined records ${dataset.quarantined.length}`);
	console.log(`Quarantine file ${path}`);
	if (values["variant-pairs"]) {
		const selected = selectTrialQuestions(dataset.questions, "variant-pairs");
		console.log(`Linked variant pairs ${selected.filter(({ variantOf }) => variantOf !== null).length}`);
	}
	return dataset.questions.length > 0 ? 0 : 1;
}

async function run(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			dataset: stringOption,
			provider: stringOption,
			model: stringOption,
			thinking: stringOption,
			"agent-dir": stringOption,
			out: stringOption,
			"shuffle-seeds": stringOption,
			"no-shuffle": { type: "boolean" },
			"variant-pairs": { type: "boolean" },
			concurrency: stringOption,
			resume: stringOption,
			tui: { type: "boolean" },
		},
	});
	const path = required(values.dataset, "dataset");
	const provider = required(values.provider, "provider");
	const modelId = required(values.model, "model");
	const concurrency = integer(values.concurrency ?? "1", "concurrency", 1, Number.MAX_SAFE_INTEGER);
	const requestedThinking = values.thinking === undefined ? undefined : parseThinking(values.thinking);
	if (values["no-shuffle"] && values["shuffle-seeds"] !== undefined) {
		throw new Error("--no-shuffle and --shuffle-seeds are mutually exclusive");
	}
	if (values["variant-pairs"] && values["shuffle-seeds"] !== undefined) {
		throw new Error("--variant-pairs and --shuffle-seeds are mutually exclusive");
	}
	const requestedSelection = values["variant-pairs"] ? "variant-pairs" : undefined;
	const requestedSeeds = values["no-shuffle"]
		? []
		: values["shuffle-seeds"] === undefined
			? undefined
			: parseSeeds(values["shuffle-seeds"]);
	const dataset = await prepareDataset(path);
	if (dataset.questions.length === 0)
		throw new Error("Dataset has no valid choice questions. Run edubench validate to inspect quarantine.");
	if (values.resume === undefined && requestedSelection) selectTrialQuestions(dataset.questions, requestedSelection);
	const { modelRuntime, model } = await loadBenchmarkModel(
		resolve(values["agent-dir"] ?? getAgentDir()),
		provider,
		modelId,
	);
	try {
		const auth = await modelRuntime.getAuth(model);
		if (!auth) throw new Error(`Provider is not configured: ${provider}`);
		const buildProtocol = (
			thinkingLevel: ModelThinkingLevel,
			shuffleSeeds: readonly number[],
			trialSelection: RunProtocol["trialSelection"],
		) =>
			createRunProtocol({
				datasetSha256: dataset.datasetSha256,
				provider,
				modelId,
				api: model.api,
				model,
				baseUrl: auth.auth.baseUrl ?? model.baseUrl,
				effectiveHeaders: auth.auth.headers,
				thinkingLevel: clampThinkingLevel(model, thinkingLevel),
				shuffleSeeds,
				trialSelection,
			});
		const runDirectory =
			values.resume === undefined
				? await createRun(
						resolve(values.out ?? outputDefault),
						dataset,
						buildProtocol(
							requestedThinking ?? "off",
							requestedSeeds ?? (requestedSelection ? [] : seedsDefault),
							requestedSelection,
						),
					)
				: resolve(values.resume);
		return await withRunLock(runDirectory, async () => {
			const saved = await loadRun(runDirectory);
			const protocol = buildProtocol(
				requestedThinking ?? parseThinking(saved.protocol.thinkingLevel),
				requestedSeeds ?? saved.protocol.shuffleSeeds,
				requestedSelection ?? saved.protocol.trialSelection,
			);
			const thinkingLevel = parseThinking(protocol.thinkingLevel);
			if (saved.protocol.protocolHash !== protocol.protocolHash)
				throw new Error("Run protocol hash mismatch. Start a new run or restore the original inputs.");
			if (values.resume !== undefined) {
				await recoverRun(runDirectory, saved, dataset);
			}
			console.log(`Run directory ${runDirectory}`);
			const questions = new Map(saved.questions.map((question) => [question.id, question]));
			const pending = saved.plan.filter(({ trialKey }) => saved.trials.get(trialKey)?.status !== "completed");
			console.log(
				"Planned trials " +
					saved.plan.length +
					", pending " +
					pending.length +
					", already complete " +
					(saved.plan.length - pending.length),
			);
			const interactiveTerminal = process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== "dumb";
			if (values.tui && !interactiveTerminal) {
				console.error("Live view requires an interactive terminal. Using plain output.");
			}
			const live =
				values.tui && interactiveTerminal && pending.length > 0
					? startLiveView({
							runDirectory,
							protocol,
							planned: saved.plan.length,
							concurrency,
							quarantined: saved.quarantined.length,
							previous: saved.trials,
						})
					: undefined;
			let cursor = 0;
			let writer = Promise.resolve();
			let failed = false;
			const runWorker = async () => {
				try {
					while (!failed && cursor < pending.length) {
						const identity = pending[cursor++];
						const question = questions.get(identity.questionId);
						if (!question)
							throw new Error(`Trial question missing from dataset snapshot: ${identity.questionId}`);
						live?.started(identity);
						const trial = await runBenchmarkTrial({
							identity,
							question,
							datasetRoot: join(runDirectory, "dataset-assets"),
							sessionsDir: join(runDirectory, "sessions"),
							modelRuntime,
							model,
							thinkingLevel,
						});
						writer = writer.then(() => recordTrial(runDirectory, saved, trial));
						await writer;
						live?.recorded(trial);
					}
				} catch (error) {
					failed = true;
					throw error;
				}
			};
			try {
				const outcomes = await Promise.allSettled(
					Array.from({ length: Math.min(concurrency, pending.length) }, runWorker),
				);
				const failure = outcomes.find((outcome) => outcome.status === "rejected");
				if (failure) throw failure.reason;
			} finally {
				live?.close();
			}
			const stats = computeBenchmarkReport(protocol, saved.questions, saved.quarantined, [...saved.trials.values()]);
			await saveReport(runDirectory, stats, formatMarkdownReport(stats));
			console.log(
				"Completed " +
					stats.coverage.completed +
					", errored " +
					stats.coverage.errored +
					", missing " +
					stats.coverage.missing,
			);
			console.log(`Report ${join(runDirectory, "report.md")}`);
			return stats.coverage.complete ? 0 : 1;
		});
	} finally {
		await modelRuntime.settleCredentialWrites();
	}
}

async function report(args: string[]): Promise<number> {
	const { values } = parseArgs({ args, options: { "run-dir": stringOption } });
	const directory = resolve(required(values["run-dir"], "run-dir"));
	await withRunLock(directory, async () => {
		const stats = await readReport(directory);
		await saveReport(directory, stats, formatMarkdownReport(stats));
		console.log(`Report ${join(directory, "report.md")}`);
	});
	return 0;
}

async function compare(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: { base: stringOption, target: stringOption, "allow-protocol-mismatch": { type: "boolean" } },
	});
	const paths = [resolve(required(values.base, "base")), resolve(required(values.target, "target"))];
	const [base, target] = await Promise.all(paths.map(readReport));
	process.stdout.write(
		formatMarkdownComparison(
			compareReports(base, target, { allowProtocolMismatch: values["allow-protocol-mismatch"] }),
		),
	);
	return 0;
}

async function readReport(directory: string) {
	const run = await loadRun(directory);
	return computeBenchmarkReport(run.protocol, run.questions, run.quarantined, [...run.trials.values()]);
}

function required(value: string | undefined, name: string): string {
	if (!value?.trim()) throw new Error(`Missing --${name}`);
	return value;
}

function integer(value: string, option: string, minimum: number, maximum: number): number {
	const result = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(result) || result < minimum || result > maximum) {
		throw new Error(`--${option} must be an integer from ${minimum} to ${maximum}`);
	}
	return result;
}

function parseSeeds(value: string): number[] {
	const seeds = value.split(",").map((seed) => integer(seed.trim(), "shuffle-seeds", 0, 0xffffffff));
	if (new Set(seeds).size !== seeds.length) throw new Error("--shuffle-seeds must contain distinct seeds");
	return seeds;
}

function parseThinking(input: string): ModelThinkingLevel {
	const level = thinkingLevels.find((thinking) => thinking === input);
	if (!level) throw new Error(`--thinking must be one of ${thinkingLevels.join(", ")}`);
	return level;
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`edubench: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
}
