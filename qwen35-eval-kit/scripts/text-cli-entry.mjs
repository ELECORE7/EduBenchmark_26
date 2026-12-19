// Lightweight text-only CLI entry for the Qwen3.5 evaluation kit.
// Loads only the standalone text-eval CLI (text-run, seal-run, score, compare-predictions) so it
// does not require legacy Pi commands or generated provider model data. Works both in the repository
// checkout and in the extracted standalone kit.
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entryPath = join(here, "..", "..", "pi-1.6.0", "packages", "edubench", "src", "text-eval", "standalone-cli.ts");
await import(pathToFileURL(entryPath).href);
