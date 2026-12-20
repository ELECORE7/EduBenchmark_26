// Freeze two disjoint external checks without examining responses, predictions or scoring keys.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const [d, trainPath, out] = process.argv.slice(2);
if (!out)
	throw new Error(
		"Usage: node select-validation.mjs DIR_WITH_DEV_BLIND TRAIN_BLIND.json NEW_OUTPUT_DIR",
	);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const read = (name) =>
	JSON.parse(readFileSync(join(d, name + ".json"), "utf8"));
assert.equal(
	sha(readFileSync(join(d, "dev_blind.json"))),
	"aeb1570844ec1ecf0c0dcab8a7f5767f8f1cf395854b9d7041a65da5969925d1",
);
assert.equal(
	sha(readFileSync(trainPath)),
	"e42c7575004671f594f65b71d443d04d5b2f3dcfe6e656c101b69eeb55522c0d",
);
const dev = read("dev_blind"),
	train = JSON.parse(readFileSync(trainPath, "utf8"));
const fields = [
	"choices",
	"grade",
	"id",
	"question",
	"question_type",
	"school_stage",
	"subject",
];
for (const q of [...dev, ...train])
	assert.deepEqual(Object.keys(q).sort(), fields);
mkdirSync(out, { mode: 0o700 });
const priorIndices = [
	357, 587, 600, 678, 691, 945, 74, 129, 432, 526, 637, 689, 715, 748, 890, 911,
	924, 933, 2, 116, 146, 197, 279, 359, 617, 667, 811, 884, 952, 957,
];
const before = dev.filter((_, i) => !priorIndices.includes(i));
const previous = priorIndices.map((i) => dev[i]);
for (const [t, n] of [
	["single_choice", 18],
	["multiple_choice", 3],
	["fill_blank", 12],
]) {
	const priorHash = (q) => sha("EduBenchmark-26-final-9919485-v1/" + q.id);
	previous.push(
		...before
			.filter((q) => q.question_type === t)
			.sort((a, b) => priorHash(a).localeCompare(priorHash(b)))
			.slice(0, n),
	);
}
const known = new Set(previous.map((r) => r.id));
assert.equal(known.size, 63);
const scrub = (q) => q.question.replace(/\s+/gu, "").normalize("NFC");
const seenStems = new Set(previous.map(scrub)),
	devIds = new Set(dev.map((q) => q.id)),
	devText = new Set(dev.map(scrub));
let rank = (q) => sha("EduBenchmark-26-post-v17-independent/" + q.id);
const fresh = new Set();
function take(pool, kind, n, ids) {
	const ordered = pool
		.filter((r) => r.question_type === kind)
		.map((q) => [rank(q), q])
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	let i = 0;
	for (const [, q] of ordered) {
		const stem = scrub(q);
		if (fresh.has(stem)) continue;
		ids.add(q.id);
		fresh.add(stem);
		if (++i === n) break;
	}
	assert.equal(i, n);
}
const devSet = new Set(),
	multiSet = new Set(),
	pool = dev.filter((q) => !known.has(q.id) && !seenStems.has(scrub(q)));
take(pool, "single_choice", 18, devSet);
take(pool, "fill_blank", 12, devSet);
take(
	train.filter((q) => !devIds.has(q.id) && !devText.has(scrub(q))),
	"multiple_choice",
	6,
	multiSet,
);
// The previous external audit has been seen. Keep it completely outside the new validation.
const scrubbed = (rows, ids) => rows.filter((q) => ids.has(q.id));
for (const [rows, ids, digest] of [
	[
		dev,
		devSet,
		"ede3952181b999623b09024ea9dd7cca3e80dc1bd2a2b4a2b87fea8e78ca5c74",
	],
	[
		train,
		multiSet,
		"781b9e5a6740bb79d52bd6d4ebeee4e03603a657b3d8b2a5e7a15a075037392e",
	],
]) {
	const chosen = scrubbed(rows, ids);
	assert.equal(sha(JSON.stringify(chosen, null, 2) + "\n"), digest);
	for (const q of chosen) {
		seenStems.add(scrub(q));
		known.add(q.id);
	}
}
assert.equal(known.size, 99);
devSet.clear();
multiSet.clear();
rank = (q) => sha("EduBenchmark-26-check-20261219-unseen-v2/" + q.id);
const unseen = (q) => !known.has(q.id) && !seenStems.has(scrub(q));
const filtered = pool.filter(unseen);
take(filtered, "single_choice", 18, devSet);
take(filtered, "fill_blank", 12, devSet);
take(
	train.filter((q) => !devIds.has(q.id) && !devText.has(scrub(q)) && unseen(q)),
	"multiple_choice",
	6,
	multiSet,
);
for (const [rows, ids, digest] of [
	[
		dev,
		devSet,
		"92dc92432dac067fabd061e0890ecab5bf4e20d8eead1f8a93d73fc0c1a45ed9",
	],
	[
		train,
		multiSet,
		"cea312a8ff690418aa8bf7e796d32023f89332d9449884f1281370e54d3e4f2f",
	],
]) {
	const chosen = scrubbed(rows, ids);
	assert.equal(sha(JSON.stringify(chosen, null, 2) + "\n"), digest);
	for (const q of chosen) {
		seenStems.add(scrub(q));
		known.add(q.id);
	}
}
assert.equal(known.size, 135);
devSet.clear();
multiSet.clear();
rank = (q) => sha("EduBenchmark-26-check-20261219-unseen-v3/" + q.id);
take(filtered.filter(unseen), "single_choice", 18, devSet);
assert(
	!filtered.filter(unseen).some((q) => q.question_type !== "single_choice"),
);
take(
	train.filter((q) => !devIds.has(q.id) && !devText.has(scrub(q)) && unseen(q)),
	"fill_blank",
	12,
	multiSet,
);
take(
	train.filter((q) => !devIds.has(q.id) && !devText.has(scrub(q)) && unseen(q)),
	"multiple_choice",
	6,
	multiSet,
);
for (const [rows, ids, digest] of [
	[
		dev,
		devSet,
		"75af6fee01837e35467f329e058357bdaef0b71be981fc104da5cc59a30c13ba",
	],
	[
		train,
		multiSet,
		"386f477a8e91e117c394902b85f480e57d62373c262ac4e9c3c41a1ee97b83b5",
	],
]) {
	const chosen = scrubbed(rows, ids);
	assert.equal(sha(JSON.stringify(chosen, null, 2) + "\n"), digest);
	for (const q of chosen) {
		seenStems.add(scrub(q));
		known.add(q.id);
	}
}
assert.equal(known.size, 171);
devSet.clear();
multiSet.clear();
rank = (q) => sha("EduBenchmark-26-check-20261219-unseen-v4/" + q.id);
take(filtered.filter(unseen), "single_choice", 18, devSet);
assert(
	!filtered.filter(unseen).some((q) => q.question_type !== "single_choice"),
);
take(
	train.filter((q) => !devIds.has(q.id) && !devText.has(scrub(q)) && unseen(q)),
	"fill_blank",
	12,
	multiSet,
);
take(
	train.filter((q) => !devIds.has(q.id) && !devText.has(scrub(q)) && unseen(q)),
	"multiple_choice",
	6,
	multiSet,
);
const save = (name, subset) => {
	const text = JSON.stringify(subset, null, 2) + "\n";
	const path = join(out, name + ".json");
	const expected =
		name === "fresh-dev"
			? "3390331ad648e11234b5b19b80ea4a79ffbe3d674f5ab4f69311019e97c031c9"
			: "8c4da11e1db5505bc661b0dc363e5832e75ade1472503f3abfd337290bf39174";
	assert.equal(sha(text), expected);
	if (existsSync(path)) assert.equal(readFileSync(path, "utf8"), text);
	else writeFileSync(path, text, { flag: "wx", mode: 0o600 });
	return { name, n: subset.length, sha256: sha(text) };
};
console.log(
	JSON.stringify(
		{
			created_at: new Date().toISOString(),
			prior_dev_ids: 141,
			prior_train_ids: 30,
			disjoint: true,
			sets: [
				save(
					"fresh-dev",
					dev.filter((q) => devSet.has(q.id)),
				),
				save(
					"fresh-train",
					train.filter((q) => multiSet.has(q.id)),
				),
			],
		},
		null,
		2,
	),
);
