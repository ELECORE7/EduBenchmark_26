// Build a standalone, strictly whitelisted Qwen3.5 evaluation kit tarball from the repository.
// Packages only: pi-1.6.0 core sources needed for the text evaluation framework + qwen35-eval-kit/.
// Never packages: EduBench_Math.zip, smoke-16*, data/gold, test_blind.json, .gguf, node_modules,
// large logs, run artifacts or local history. Text files are normalized to LF; a minimal local git
// snapshot commit is created inside the staging directory so formal `--split test` runs can bind a
// code commit and pass the clean-worktree checks after extraction.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const KIT_LAYOUT_ROOT = resolve(SCRIPT_DIR, "..", "..");
const DEFAULT_OUT_DIR = resolve(KIT_LAYOUT_ROOT, "..", "qwen35-eval-kit-dist");
const MAX_FILE_BYTES = 5 * 1024 * 1024;

// Legacy documentation stays in the source repository only: it contains a machine-specific
// absolute path and stale pre-v7 sampling/CLI instructions that do not apply to this kit.
const EXCLUDED_PI_PATHS = new Set(["pi-1.6.0/packages/edubench/docs/text-blind-evaluation.md"]);

const ALLOWED_PI_PATTERNS = [
	/^pi-1\.6\.0\/(?:.+\/)?\.gitignore$/u,
	/^pi-1\.6\.0\/\.gitattributes$/u,
	/^pi-1\.6\.0\/package\.json$/u,
	/^pi-1\.6\.0\/package-lock\.json$/u,
	/^pi-1\.6\.0\/\.npmrc$/u,
	/^pi-1\.6\.0\/tsconfig\.json$/u,
	/^pi-1\.6\.0\/tsconfig\.base\.json$/u,
	/^pi-1\.6\.0\/vitest\.base\.ts$/u,
	/^pi-1\.6\.0\/biome\.json$/u,
	/^pi-1\.6\.0\/packages\/edubench\//u,
	/^pi-1\.6\.0\/packages\/[^/]+\/package\.json$/u,
	/^pi-1\.6\.0\/apps\/[^/]+\/package\.json$/u,
	/^pi-1\.6\.0\/packages\/chord\/test\/examples\/61-tutorial\/package\.json$/u,
	/^pi-1\.6\.0\/packages\/coding-agent\/examples\/extensions\/(?:with-deps|custom-provider-anthropic|gondolin)\/package\.json$/u,
];

// Anything matching this pattern is rejected even if it somehow matched the whitelist.
export const FORBIDDEN_PATH_PATTERN =
	/EduBench_Math|smoke-16|answer_key|(^|\/)gold([^/]*)$|(^|\/)data\/gold(\/|$)|(^|\/)data\/blind(\/|$)|test_blind\.json|\.gguf$|(^|\/)node_modules(\/|$)|(^|\/)\.git(\/|$)|(^|\/)logs?(\/|$)|\.log$|(^|\/)runs(\/|$)|(^|\/)export(\/|$)|(^|\/)evidence(\/|$)|(^|\/)dist(\/|$)|\.tar\.gz$|\.tgz$|\.zip$|HISTORY-RECONSTRUCTION|(^|\/)edubench-env(\/|$)|(^|\/)\.artifacts(\/|$)|(^|\/)coverage(\/|$)|(^|\/)\.DS_Store$/iu;

const FORBIDDEN_PATTERN_TEXT = [
	"EduBench_Math.zip / EduBench_Math.zip.sha256",
	"smoke-16*",
	"data/gold/** and data/blind/test_blind.json",
	"*.gguf / model weights",
	"node_modules/**",
	"*.log and logs/**, runs/**, export/**, dist/**",
	"evidence/**, edubench-env/**, HISTORY-RECONSTRUCTION.md",
	"*.tar.gz, *.tgz, *.zip, coverage/**, .artifacts/**, .git/**",
];

export function isAllowedPiPath(relPath) {
	if (EXCLUDED_PI_PATHS.has(relPath)) return false;
	return ALLOWED_PI_PATTERNS.some((pattern) => pattern.test(relPath));
}

export function isAllowedKitPath(relPath) {
	if (!relPath.startsWith("qwen35-eval-kit/") || relPath === "qwen35-eval-kit/") return false;
	if (FORBIDDEN_PATH_PATTERN.test(relPath)) return false;
	if (!/^qwen35-eval-kit\/(?:[A-Za-z0-9_.-]+\.md|scripts\/[a-z0-9-]+\.mjs|configs\/qwen35_family_presets\.json)$/u.test(relPath)) return false;
	const base = relPath.split("/").at(-1) ?? "";
	if (base.length === 0 || base === ".DS_Store" || base === "Thumbs.db") return false;
	if (base.endsWith(".tmp") || base.endsWith(".bak") || base.endsWith(".swp")) return false;
	return true;
}

export function isSelectedPath(relPath) {
	if (FORBIDDEN_PATH_PATTERN.test(relPath)) return false;
	return isAllowedPiPath(relPath) || isAllowedKitPath(relPath);
}

export function normalizeTextBytes(buffer) {
	const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	if (text.includes("\0")) throw new Error("binary NUL byte found in whitelisted text file");
	const normalized = text.replace(/\r\n?/gu, "\n");
	return { bytes: Buffer.from(normalized, "utf8"), normalized: normalized !== text };
}

function sha256Hex(input) {
	return createHash("sha256").update(input).digest("hex");
}

function hashFileSync(path) {
	const hash = createHash("sha256");
	const buffer = Buffer.allocUnsafe(1024 * 1024);
	const handle = openSync(path, "r");
	try {
		while (true) {
			const read = readSync(handle, buffer, 0, buffer.length, null);
			if (read <= 0) break;
			hash.update(buffer.subarray(0, read));
		}
	} finally {
		closeSync(handle);
	}
	return hash.digest("hex");
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
		...options,
	});
	if (!options.allowFailure && result.status !== 0) {
		const detail = options.inherit ? "" : `\n${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
		throw new Error(`${command} ${args.join(" ")} failed (status ${String(result.status)}): ${detail}`);
	}
	return result;
}

function git(repo, args, options = {}) {
	return run("git", ["-c", "core.longpaths=true", "-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "core.safecrlf=false", "-C", repo, ...args], options);
}

function parseArgs(argv) {
	const values = new Map();
	const flags = new Set();
	const valueFlags = new Set(["out-dir", "name"]);
	const booleanFlags = new Set(["dry-run", "keep-stage", "force", "help", "skip-selftest"]);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (!arg.startsWith("--")) throw new Error(`unexpected positional argument: ${arg}`);
		const key = arg.slice(2);
		if (booleanFlags.has(key)) {
			flags.add(key);
			continue;
		}
		if (!valueFlags.has(key)) throw new Error(`unknown option --${key}`);
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) throw new Error(`--${key} requires a value`);
		values.set(key, value);
		index++;
	}
	return { values, flags };
}

function printHelp() {
	console.log(`Usage: node qwen35-eval-kit/scripts/package-env-kit.mjs [options]

Builds a standalone kit tarball containing only the strict pi-1.6.0 core sources and qwen35-eval-kit/.
Text files are normalized to LF. A minimal single-commit local git snapshot is created at the
staging root so --split test runs pass the code-commit and clean-worktree checks after extraction.
No gold, no blind datasets, no model weights, no node_modules, no logs or run artifacts are included.

Options:
  --out-dir <dir>   Output directory (default: ${DEFAULT_OUT_DIR})
  --name <name>     Tar/dir name (default: edubench-qwen35-eval-kit-<12-char source commit>)
  --dry-run         Stage, self-test and verify, then remove the staging directory
  --keep-stage      Keep the staging directory after a dry run (prints its path)
  --skip-selftest   Skip the synthetic selftest inside the staging directory (not recommended)
  --force           Overwrite an existing output tarball/sidecar
`);
}

async function main() {
	const { values, flags } = parseArgs(process.argv.slice(2));
	if (flags.has("help")) {
		printHelp();
		return;
	}
	const repoRoot = KIT_LAYOUT_ROOT;
	const piRoot = join(repoRoot, "pi-1.6.0");
	const kitDir = join(repoRoot, "qwen35-eval-kit");
	if (!existsSync(join(piRoot, "packages", "edubench", "src", "text-eval", "cli.ts")) || !existsSync(kitDir)) {
		throw new Error("package-env-kit.mjs must run inside the EduBenchmark_26 repository checkout");
	}
	const head = git(repoRoot, ["rev-parse", "HEAD"]).stdout.trim();
	if (!/^[a-f0-9]{40,64}$/u.test(head)) throw new Error("cannot resolve git HEAD");
	const branch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
	const status = git(repoRoot, ["status", "--porcelain=v1"]).stdout.trim();
	if (status.length > 0) {
		throw new Error(`source repository worktree is not clean; commit the kit first:\n${status}`);
	}
	const tracked = git(repoRoot, ["ls-files", "-z"]).stdout.split("\0").filter(Boolean);
	const selected = [];
	const rejected = [];
	for (const relPath of tracked) {
		if (isSelectedPath(relPath)) selected.push(relPath);
		else if (/^(pi-1\.6\.0\/|qwen35-eval-kit\/)/u.test(relPath)) rejected.push(relPath);
	}
	selected.sort();
	const piFiles = selected.filter((relPath) => relPath.startsWith("pi-1.6.0/"));
	const kitFiles = selected.filter((relPath) => relPath.startsWith("qwen35-eval-kit/"));
	if (piFiles.length < 50) throw new Error(`pi-1.6.0 whitelist resolved too few files (${piFiles.length})`);
	if (!kitFiles.includes("qwen35-eval-kit/AGENT_DELIVERY_README.md")) {
		throw new Error("qwen35-eval-kit/AGENT_DELIVERY_README.md is missing from the tracked kit files");
	}
	for (const relPath of selected) {
		if (FORBIDDEN_PATH_PATTERN.test(relPath)) throw new Error(`forbidden path selected: ${relPath}`);
	}
	const outDir = values.get("out-dir") ? resolve(values.get("out-dir")) : DEFAULT_OUT_DIR;
	const name = values.get("name") ?? `edubench-qwen35-eval-kit-${head.slice(0, 12)}`;
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name)) throw new Error("--name may only contain letters, digits, dot, underscore and dash");
	const dryRun = flags.has("dry-run");
	const keepStage = flags.has("keep-stage");
	const stageParent = mkdtempSync(join(tmpdir(), "edubench-qwen35-kit-"));
	const bundleRoot = join(stageParent, name);
	try {
		mkdirSync(bundleRoot, { recursive: true });
		const sources = [];
		let normalizedCount = 0;
		let totalBytes = 0;
		for (const relPath of selected) {
			const sourcePath = join(repoRoot, relPath);
			if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
				throw new Error(`tracked whitelisted file is missing from worktree: ${relPath}`);
			}
			const stat = statSync(sourcePath);
			if (stat.size > MAX_FILE_BYTES) throw new Error(`whitelisted file exceeds ${MAX_FILE_BYTES} bytes: ${relPath}`);
			let normalized;
			try {
				normalized = normalizeTextBytes(readFileSync(sourcePath));
			} catch (error) {
				throw new Error(`whitelisted file is not valid UTF-8 text (${relPath}): ${error.message}`);
			}
			if (normalized.normalized) normalizedCount++;
			const targetPath = join(bundleRoot, relPath);
			mkdirSync(dirname(targetPath), { recursive: true });
			writeFileSync(targetPath, normalized.bytes);
			if (relPath.endsWith(".sh") || relPath === "pi-1.6.0/packages/edubench/bin/edubench") {
				try {
					chmodSync(targetPath, 0o755);
				} catch {
					// chmod is best-effort on Windows
				}
			}
			totalBytes += normalized.bytes.length;
			sources.push({ path: relPath, bytes: normalized.bytes.length, sha256: sha256Hex(normalized.bytes) });
		}
		// Top-level README.md in the package mirrors the agent delivery README for immediate discovery.
		const readmeRel = "qwen35-eval-kit/AGENT_DELIVERY_README.md";
		const readmeBytes = readFileSync(join(bundleRoot, readmeRel));
		writeFileSync(join(bundleRoot, "README.md"), readmeBytes);

		// Version metadata is read from the staged frozen framework sources.
		const promptsModule = await import(pathToFileURL(join(bundleRoot, "pi-1.6.0", "packages", "edubench", "src", "text-eval", "prompts.ts")).href);
		const promptsV2Module = await import(pathToFileURL(join(bundleRoot, "pi-1.6.0", "packages", "edubench", "src", "text-eval", "prompts-v2.ts")).href);
		const fingerprint = promptsV2Module.promptFingerprintV2();
		const presets = JSON.parse(readFileSync(join(bundleRoot, "qwen35-eval-kit", "configs", "qwen35_family_presets.json"), "utf8"));

		// Create a minimal local single-commit git snapshot at the kit root. Formal test runs bind this
		// commit and require a clean worktree; node_modules/logs are ignored by pi-1.6.0/.gitignore and
		// the runner writes runs outside the kit directory by default.
		const snapshotDate = git(repoRoot, ["show", "-s", "--format=%cI", "HEAD"]).stdout.trim() || "2026-01-01T00:00:00Z";
		git(bundleRoot, ["init", "-q"]);
		git(bundleRoot, ["config", "user.name", "EduBenchmark Kit"]);
		git(bundleRoot, ["config", "user.email", "edubench-kit@local"]);
		git(bundleRoot, ["config", "core.autocrlf", "false"]);
		git(bundleRoot, ["config", "core.eol", "lf"]);
		git(bundleRoot, ["config", "core.safecrlf", "false"]);
		git(bundleRoot, ["config", "core.logAllRefUpdates", "false"]);
		git(bundleRoot, ["config", "commit.gpgsign", "false"]);
		git(bundleRoot, ["add", "--", "README.md", ...selected]);
		git(bundleRoot, ["commit", "-q", "-m", `edubench qwen35 eval kit snapshot (source ${head.slice(0, 12)})`], {
			env: {
				...process.env,
				GIT_AUTHOR_DATE: snapshotDate,
				GIT_COMMITTER_DATE: snapshotDate,
			},
		});
		const snapshotCommit = git(bundleRoot, ["rev-parse", "HEAD"]).stdout.trim();
		// MANIFEST.json is generated after the commit and excluded locally so git status stays clean.
		appendFileSync(join(bundleRoot, ".git", "info", "exclude"), "\n/MANIFEST.json\n", "utf8");
		rmSync(join(bundleRoot, ".git", "logs"), { recursive: true, force: true });
		rmSync(join(bundleRoot, ".git", "hooks"), { recursive: true, force: true });
		rmSync(join(bundleRoot, ".git", "COMMIT_EDITMSG"), { force: true });

		const inventory = walkFiles(bundleRoot)
			.filter((relPath) => relPath !== "MANIFEST.json")
			.sort()
			.map((relPath) => {
				const fullPath = join(bundleRoot, relPath);
				return { path: relPath, bytes: statSync(fullPath).size, sha256: hashFileSync(fullPath) };
			});
		for (const item of inventory) {
			if (FORBIDDEN_PATH_PATTERN.test(item.path)) throw new Error(`forbidden path would enter the kit: ${item.path}`);
			if (item.path !== "README.md" && !isSelectedPath(item.path)) {
				throw new Error(`non-whitelisted path would enter the kit: ${item.path}`);
			}
		}
		const manifest = {
			schemaVersion: "1.0.0",
			kind: "edubench-qwen35-eval-kit-v1",
			created_at: new Date().toISOString(),
			name,
			purpose:
				"Standalone Qwen3.5 family (0.8B/2B/4B/9B/27B) text-only blind evaluation kit with strict pi-1.6.0 core sources and agent delivery tooling. No blind dataset, no gold, no model weights, no logs.",
			source: {
				repository: "https://github.com/ELECORE7/EduBenchmark_26",
				branch,
				commit: head,
				clean_worktree_verified: true,
			},
			layout: {
				readme: "qwen35-eval-kit/AGENT_DELIVERY_README.md",
				root_readme_mirror: "README.md",
				presets: "qwen35-eval-kit/configs/qwen35_family_presets.json",
				scripts: kitFiles.filter((relPath) => relPath.startsWith("qwen35-eval-kit/scripts/")).map((relPath) => relPath),
				pi_root: "pi-1.6.0",
			},
			versions: {
				protocol_version: promptsModule.PREDICTIONS_PROTOCOL_VERSION,
				collection_protocol: promptsV2Module.COLLECTION_PROTOCOL_V2,
				run_protocol_version: promptsV2Module.RUN_PROTOCOL_VERSION_V2,
				prompt_version: promptsV2Module.PROMPT_VERSION_V2,
				recovery_version: promptsV2Module.RECOVERY_VERSION_V2,
				phase_b_default_mode: presets.frozen_reference.v2_default.phase_b_default_mode,
				v1_legacy: {
					run_protocol_version: promptsModule.RUN_PROTOCOL_VERSION,
					prompt_version: promptsModule.PROMPT_VERSION,
					recovery_version: promptsModule.RECOVERY_VERSION,
				},
				prompt_sha256: fingerprint.promptSha256,
				tool_schema_sha256: fingerprint.toolSchemaSha256,
				v2: {
					collection_protocol: promptsV2Module.COLLECTION_PROTOCOL_V2,
					run_protocol_version: promptsV2Module.RUN_PROTOCOL_VERSION_V2,
					prompt_version: promptsV2Module.PROMPT_VERSION_V2,
					recovery_version: promptsV2Module.RECOVERY_VERSION_V2,
					event_version: promptsV2Module.EVENT_VERSION_V2,
					phase_b_max_tokens: promptsV2Module.PHASE_B_MAX_TOKENS_CAP,
					idle_timeout_default_ms: promptsV2Module.IDLE_TIMEOUT_DEFAULT_MS,
				},
			},
			models: Object.keys(presets.models),
			non_thinking_models: Object.keys(presets.non_thinking_models),
			safety: {
				blind_input_included: false,
				gold_included: false,
				model_weights_included: false,
				excluded_patterns: FORBIDDEN_PATTERN_TEXT,
				source_repo_rejected_files_not_packaged: rejected.length,
			},
			whitelist: {
				pi_source_files: piFiles.length,
				kit_files: kitFiles.length,
				total_inventory_files: inventory.length,
				total_bytes: inventory.reduce((sum, item) => sum + item.bytes, 0),
				lf_normalized_source_files: normalizedCount,
			},
			git_snapshot: {
				commit: snapshotCommit,
				root: ".",
				note: "Single-commit local snapshot created at packaging time so text-run --split test can bind a code commit and pass clean-worktree checks after extraction. It is a kit snapshot fingerprint, not the upstream EduBenchmark_26 history.",
				manifest_excluded_via_git_info_exclude: true,
			},
			files: inventory,
		};
		writeFileSync(join(bundleRoot, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		const cleanStatus = git(join(bundleRoot, "pi-1.6.0"), ["status", "--porcelain=v1"]).stdout.trim();
		if (cleanStatus.length > 0) {
			throw new Error(`staged kit git snapshot is not clean:\n${cleanStatus}`);
		}

		// Syntax checks and synthetic selftest inside the isolated staging directory.
		const scriptDir = join(bundleRoot, "qwen35-eval-kit", "scripts");
		for (const entry of readdirSync(scriptDir)
			.filter((file) => file.endsWith(".mjs"))
			.sort()) {
			const check = run(process.execPath, ["--check", join(scriptDir, entry)], { allowFailure: true });
			if (check.status !== 0) throw new Error(`syntax check failed for staged script ${entry}:\n${check.stderr}`);
		}
		if (!flags.has("skip-selftest")) {
			const selftest = run(process.execPath, [join(scriptDir, "selftest.mjs")], {
				cwd: bundleRoot,
				allowFailure: true,
			});
			if (selftest.status !== 0) {
				throw new Error(`staged selftest failed:\n${selftest.stdout}\n${selftest.stderr}`);
			}
		}

		const summary = {
			ok: true,
			dry_run: dryRun,
			name,
			source_commit: head,
			source_branch: branch,
			kit_snapshot_commit: snapshotCommit,
			inventory_files: inventory.length,
			pi_source_files: piFiles.length,
			kit_files: kitFiles.length,
			total_bytes: inventory.reduce((sum, item) => sum + item.bytes, 0),
			lf_normalized_source_files: normalizedCount,
			rejected_non_whitelisted_files: rejected.length,
			stage_dir: keepStage || dryRun ? bundleRoot : null,
		};
		if (dryRun) {
			console.log(JSON.stringify(summary, null, 2));
			if (!keepStage) rmSync(stageParent, { recursive: true, force: true });
			return;
		}
		mkdirSync(outDir, { recursive: true });
		const tarPath = join(outDir, `${name}.tar.gz`);
		if (existsSync(tarPath) && !flags.has("force")) {
			throw new Error(`output exists: ${tarPath} (pass --force to overwrite)`);
		}
		run("tar", ["-czf", tarPath, "-C", stageParent, name]);
		const tarSha = hashFileSync(tarPath);
		const sidecarPath = `${tarPath}.sha256`;
		writeFileSync(sidecarPath, `${tarSha}  ${basename(tarPath)}\n`, "utf8");
		const readmeOut = join(outDir, "AGENT_DELIVERY_README.md");
		copyFileSync(join(bundleRoot, readmeRel), readmeOut);
		console.log(
			JSON.stringify(
				{
					...summary,
					bundle_tar: tarPath,
					bundle_tar_bytes: statSync(tarPath).size,
					bundle_tar_sha256: tarSha,
					bundle_sha256_file: sidecarPath,
					readme_copy: readmeOut,
				},
				null,
				2,
			),
		);
	} finally {
		if (!(dryRun && keepStage)) rmSync(stageParent, { recursive: true, force: true });
	}
}

function walkFiles(root, base = root, out = []) {
	for (const entry of readdirSync(base, { withFileTypes: true })) {
		const fullPath = join(base, entry.name);
		const relPath = relative(root, fullPath).split(sep).join("/");
		if (relPath === ".git" || relPath.startsWith(".git/") || relPath.includes("/.git/") || relPath.endsWith("/.git")) continue;
		if (entry.isDirectory()) walkFiles(root, fullPath, out);
		else if (entry.isFile()) out.push(relPath);
	}
	return out;
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
	main().catch((error) => {
		console.error(`package-env-kit: ${error?.stack ?? String(error)}`);
		process.exit(1);
	});
}
