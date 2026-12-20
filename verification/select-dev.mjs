// Reconstruct only the two blind validation cohorts. The input digest pins the Dev split before parsing.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [input, out] = process.argv.slice(2);
if (!input || !out)
	throw new Error("Usage: node select-dev.mjs DEV_BLIND.json NEW_OUTPUT_DIR");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const source = readFileSync(input);
assert.equal(
	sha(source),
	"aeb1570844ec1ecf0c0dcab8a7f5767f8f1cf395854b9d7041a65da5969925d1",
	"Requires the original 1,000-row blind Dev export",
);
const rows = JSON.parse(source);
assert.equal(rows.length, 1000);
for (const row of rows)
	assert.deepEqual(Object.keys(row).sort(), [
		"choices",
		"grade",
		"id",
		"question",
		"question_type",
		"school_stage",
		"subject",
	]);
// Zero-based offsets in the immutable Dev export. No answer or question data is bundled.
const fixed = [357, 587, 600, 678, 691, 945];
const prior = new Set([
	...fixed,
	74,
	129,
	432,
	526,
	637,
	689,
	715,
	748,
	890,
	911,
	924,
	933,
	2,
	116,
	146,
	197,
	279,
	359,
	617,
	667,
	811,
	884,
	952,
	957,
]);
assert.equal(prior.size, 30);
const pool = rows.filter((_, i) => !prior.has(i));
const selected = new Set();
for (const [type, n] of [
	["single_choice", 18],
	["multiple_choice", 3],
	["fill_blank", 12],
]) {
	const group = pool
		.filter((row) => row.question_type === type)
		.map((row) => ({
			id: row.id,
			key: sha("EduBenchmark-26-final-9919485-v1/" + row.id),
		}))
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	for (const item of group.slice(0, n)) selected.add(item.id);
}
assert.equal(selected.size, 33);
mkdirSync(out, { mode: 0o700 });
for (const [file, subset, digest] of [
	[
		"fixed.json",
		rows.filter((_, i) => fixed.includes(i)),
		"5ddf9b7ceb81892c26460636c37d6e69754f9d2a05cd34b440c5912e96394839",
	],
	[
		"holdout.json",
		rows.filter((row) => selected.has(row.id)),
		"ea1a9d5e3ec0be56ed1b531b09c2ee99eaa14135628279fb0d914bacc24f1c2e",
	],
]) {
	const text = JSON.stringify(subset, null, 2) + "\n";
	assert.equal(sha(text), digest);
	writeFileSync(join(out, file), text, { flag: "wx", mode: 0o600 });
	console.log(file, subset.length, digest);
}
