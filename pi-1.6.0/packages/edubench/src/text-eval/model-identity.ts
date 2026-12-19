/** Hash one weight file or a flat, local multi-shard checkpoint. Do not persist machine paths. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

export async function modelIdentity(path: string) {
	const info = await stat(path);
	if (info.isFile()) {
		if (!info.size) throw new Error("Model file is empty");
		return { sha256: await sha256File(path), bytes: info.size, format: "file" as const, files: 1 };
	}
	if (!info.isDirectory()) throw new Error("Expected a model file or checkpoint directory");
	const weight = /\.(?:safetensors|bin|gguf|pt|pth)$/iu;
	const names = (await readdir(path))
		.filter(
			(name) =>
				weight.test(name) ||
				/(?:\.index\.json|\.jinja|\.model|^(?:config|generation_config|tokenizer|tokenizer_config|special_tokens_map|added_tokens|vocab|adapter_config)\.json|^merges\.txt)$/iu.test(
					name,
				),
		)
		.sort();
	if (!names.some((name) => weight.test(name))) throw new Error("No weight shards found in model directory");
	const hash = createHash("sha256").update("edubench-checkpoint-v1\n");
	let bytes = 0;
	for (const name of names) {
		const file = join(path, name);
		const entry = await stat(file);
		if (!entry.isFile() || (weight.test(name) && !entry.size)) throw new Error("Invalid checkpoint shard");
		bytes += entry.size;
		hash.update(`${JSON.stringify([name, entry.size, await sha256File(file)])}\n`);
	}
	return { sha256: hash.digest("hex"), bytes, format: "edubench-checkpoint-v1" as const, files: names.length };
}
