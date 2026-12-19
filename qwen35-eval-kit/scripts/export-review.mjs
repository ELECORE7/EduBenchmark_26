// Offline blind transcription packet. Only the separate index contains machine predictions and run identity.
import { createReadStream } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { blankCount } from "../../pi-1.6.0/packages/edubench/src/text-eval/answer-display.ts";
import { sha256Hex } from "../../pi-1.6.0/packages/edubench/src/text-eval/normalization.ts";
import {
	RunStore,
	verifySealWithStore,
	withTextRunLock,
} from "../../pi-1.6.0/packages/edubench/src/text-eval/storage.ts";

/** Export only visible original submissions. Never re-score or modify an existing seal. */
export async function exportReview(runDir, outDir, all = false) {
	const root = await realpath(runDir);
	const target = resolve(outDir);
	const parent = await realpath(dirname(target));
	const rel = relative(root, join(parent, target.split(sep).at(-1)));
	if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
		throw new Error("Choose a new directory outside the sealed run");
	return withTextRunLock(root, async () => {
		const store = await RunStore.open(root, { readOnly: true, repairTail: false });
		const { sealSha256 } = await verifySealWithStore(root, store);
		const questions = new Map(store.blind.questions.map((q) => [q.id, q]));
		const openCases = new Map();
		await mkdir(target, { mode: 0o700 });
		const packet = await open(join(target, "review.jsonl"), "wx", 0o600);
		const index = await open(join(target, "private-index.jsonl"), "wx", 0o600);
		let count = 0;
		try {
			for await (const line of createInterface({ input: createReadStream(store.eventsPath), crlfDelay: Infinity })) {
				if (!line.trim()) continue;
				const event = JSON.parse(line);
				const id = event.question_id;
				const terminal = store.terminals.get(id);
				if (
					!all &&
					terminal.outcome === "valid" &&
					terminal.stage !== "V" &&
					!/^v12_(?:closed_interrupted|corrected)$/u.test(terminal.source)
				)
					continue;
				if (event.type === "request_result" && ["a_solve", "r0"].includes(event.base_phase) && event.response) {
					const r = event.response;
					openCases.set(id, {
						content: r.content,
						tool_calls: r.toolCalls,
						finish_reason: r.finishReason,
						partial: event.partial ?? false,
					});
				}
				if (event.type !== "terminal") continue;
				const q = questions.get(id);
				const case_id = sha256Hex(JSON.stringify([sealSha256, id])).slice(0, 24);
				const row = {
					case_id,
					question_type: q.question_type,
					keys: Object.keys(q.choices),
					blanks: q.question_type === "fill_blank" ? blankCount(q) : null,
					submission: openCases.get(id) ?? null,
				};
				const text = JSON.stringify(row);
				await packet.writeFile(text + "\n");
				await index.writeFile(
					JSON.stringify({ case_id, seal_sha256: sealSha256, row_sha256: sha256Hex(text), terminal }) + "\n",
				);
				openCases.delete(id);
				count++;
			}
		} finally {
			await Promise.all([packet.close(), index.close()]);
		}
		return { count, seal_sha256: sealSha256, review: join(target, "review.jsonl") };
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const { values } = parseArgs({
		options: { "run-dir": { type: "string" }, "out-dir": { type: "string" }, all: { type: "boolean" } },
	});
	if (!values["run-dir"] || !values["out-dir"])
		throw new Error("Usage: export-review.mjs --run-dir SEALED --out-dir NEW_DIR [--all]");
	console.log(JSON.stringify(await exportReview(values["run-dir"], values["out-dir"], values.all)));
}
