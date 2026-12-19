// Build an operator-declared identity snapshot for a local text backend without llama.cpp /props.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseBackend } from "../../pi-1.6.0/packages/edubench/src/text-eval/inference.ts";
import { modelIdentity } from "../../pi-1.6.0/packages/edubench/src/text-eval/model-identity.ts";
import { validateProps } from "./check-props.mjs";

const keys = [
	"backend",
	"backend-build",
	"model-id",
	"model-file",
	"quantization",
	"template-file",
	"slots",
	"context-window",
	"out",
];
const { values } = parseArgs({ options: Object.fromEntries(keys.map((key) => [key, { type: "string" }])) });
for (const key of keys) if (!values[key]?.trim()) throw new Error("Missing --" + key);
const backend = parseBackend(values.backend);
if (backend === "llama.cpp") throw new Error("Use check-props.mjs --url with a live llama.cpp endpoint");
const file = resolve(values["model-file"]);
const template = await readFile(resolve(values["template-file"]), "utf8");
if (!template.trim()) throw new Error("Empty deployed chat template");
const data = {
	model_path: file,
	model_alias: values["model-id"],
	model_ftype: values.quantization,
	build_info: values["backend-build"],
	chat_template: template,
	total_slots: Number(values.slots),
	default_generation_settings: { n_ctx: Number(values["context-window"]) },
	modalities: { vision: false },
};
const checked = await validateProps({ props: data, modelFile: file, adaptiveBudget: true });
if (!checked.ok) throw new Error(checked.errors.join(", "));
const model = await modelIdentity(file);
await writeFile(resolve(values.out), JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(
	JSON.stringify({ source: "operator-declared-text-deployment", backend, model, observed: checked.observed }, null, 2),
);
