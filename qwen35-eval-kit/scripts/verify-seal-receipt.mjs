// Independently verify a sealed run directory and its external seal receipt.
// Uses the framework's own verifySealReceipt (read-only; no network, no gold).
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const storagePath = join(here, "..", "..", "pi-1.6.0", "packages", "edubench", "src", "text-eval", "storage.ts");

function parseArgs(argv) {
	const values = new Map();
	const valueFlags = new Set(["run-dir", "receipt"]);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--help") return { help: true, values };
		if (!arg.startsWith("--")) throw new Error(`unexpected positional argument: ${arg}`);
		const key = arg.slice(2);
		if (!valueFlags.has(key)) throw new Error(`unknown option --${key}`);
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) throw new Error(`--${key} requires a value`);
		values.set(key, value);
		index++;
	}
	return { help: false, values };
}

async function main() {
	const { help, values } = parseArgs(process.argv.slice(2));
	if (help) {
		console.log(`Usage: node qwen35-eval-kit/scripts/verify-seal-receipt.mjs --run-dir <run-...> --receipt <seal-receipt.json>

Read-only check: verifies seal.json + seal.sha256 and the external receipt against the frozen framework rules.
Prints a JSON summary and exits 1 on any mismatch. No model, no network, no gold.`);
		return;
	}
	const runDir = resolve(values.get("run-dir") ?? "");
	const receipt = resolve(values.get("receipt") ?? "");
	if (!values.get("run-dir")) throw new Error("Missing --run-dir");
	if (!values.get("receipt")) throw new Error("Missing --receipt");
	if (!existsSync(runDir)) throw new Error(`run directory not found: ${runDir}`);
	if (!existsSync(receipt)) throw new Error(`receipt not found: ${receipt}`);
	const { verifySealReceipt } = await import(pathToFileURL(storagePath).href);
	const result = await verifySealReceipt(receipt, runDir);
	console.log(
		JSON.stringify(
			{
				ok: true,
				run_dir: runDir,
				receipt,
				run_id: result.seal.run_id,
				split: result.seal.split,
				seal_version: result.seal.seal_version,
				seal_sha256: result.sealSha256,
				receipt_sha256: result.receiptSha256,
				expected: result.seal.expected,
				terminal_count: result.seal.terminal_count,
				valid_count: result.seal.valid_count,
				anomaly_count: result.seal.anomaly_count,
				code_commit: result.seal.code_commit,
				model_sha256: result.seal.model_sha256,
				sealed_at: result.seal.sealed_at,
			},
			null,
			2,
		),
	);
}

main().catch((error) => {
	console.error(`verify-seal-receipt: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
