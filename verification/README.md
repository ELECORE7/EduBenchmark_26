# 验收复现

组员做常规部署与评测请读 [组员运行指南](../AGENT_DELIVERY_README.md)。本目录用于复核发布证据。脚本不依赖正式 Test，也不包含课程数据或评分键。所有示例使用新输出目录，避免覆盖旧卷。

## 1. 检查独立包

下载交付目录到本机，保留 `verification/` 结构。在交付目录中用 Bash 执行以下命令。需要 Git、tar、npm 和 Node.js 22.19 或以上版本。

```bash
set -euo pipefail
D="$PWD"
NAME=edubench-qwen35-eval-kit-aba797b7b6c1
KIT="$D/$NAME"
shasum -a 256 -c "$NAME.tar.gz.sha256"
tar --no-same-owner -xzf "$NAME.tar.gz"
test "$(git -C "$KIT" rev-parse HEAD)" = 05aff2256fa5beb42d1618451b4e63f3aceb9c12
test -z "$(git -C "$KIT" status --porcelain)"
npm ci --prefix "$KIT/pi-1.6.0" --ignore-scripts
(cd "$KIT/pi-1.6.0" && node --input-type=module -e 'await import("./packages/edubench/src/text-eval/storage.ts")')
node "$KIT/qwen35-eval-kit/scripts/selftest.mjs"
(
  cd "$KIT/pi-1.6.0/packages/edubench"
  node ../../node_modules/vitest/dist/cli.js --run test/text- test/domain.test.ts test/metrics.test.ts --maxWorkers=2
)
node "$D/verification/probe-fuzz.mjs" "$KIT"
node "$D/verification/probe-stress.mjs" "$KIT"
node "$D/verification/probe-stream.mjs" "$KIT"
node "$D/verification/probe-layout.mjs" "$KIT"
```

合成模型预检可以在未安装存储依赖时通过。首次部署 v19 的干净目录曾在加载 `proper-lockfile` 时中止，尚无题目请求。上面安装后的导入检查可以提前发现此问题。每个全新目录都需要安装锁定的依赖。

前两组额外探针检查声明、撤回、分隔符和展示包装的组合。组合中含重复语义，不能视为独立统计样本。219 条逐项标注样本的对照计数在包内 `test/text-final-acceptance.test.ts`，可单独用 Vitest 的 `--reporter=verbose` 查看。

`probe-stream.mjs` 在独立 Node 进程中用合成字节流替换网络响应。15 种流分别整段传递、逐字节传递并遍历每个切分位置，共 2,053 次。每次都经过实时解码、临时 JSONL 文件、正式读盘函数和重放，再与预期值比较。包括中文字符边界、CRLF、尾部用量、损坏的 UTF-8、帧内中断以及收到 stop 后的非正常断连。预期 `mismatches=0`。

`probe-layout.mjs` 组合五种标题、53 种编号或作答说明及三类终答状态。对 795 个合成回答分别核对漏提、无依据接受、提错及提交值的原文区间。步骤号与提交值刻意不同，帮助发现预测值碰巧相同造成的假通过。另外，v20 在源码测试中新增 119 项，首批 66 项有 54 项在 v19 上失败。旧版回答的原有提取依据按原协议保留。

### 最初的 17 个失败用例

在 PR #3 的 `9919485` 上运行第一组回归，43 项中 17 项失败。下表按 `text-final-acceptance.test.ts` 开头的样本顺序列出 9 条合成回答。使用解压包内保留的 v15 与当前 v21 分别检查，见 [macOS 记录](../evidence/macos.json) 的 `blocker_examples`。这些值表示模型提交了什么，不表示答对与否。

| 行为 | v15 | v21 |
| --- | --- | --- |
| 单选先选 A，随后明确更正为 B | A | B |
| 更正为 B 后又明确选择 C | B | 冲突 |
| 填空先写 42，随后声明填写 43 | 42 | 冲突 |
| 填空先写 42，另起一行框出 43 | 42 | 冲突 |
| 个人判断、肯定选项、先选后解释、英语肯定句四种单选 | 均解析失败，均无 B 候选 | 均提取 A |
| 多选明确表示两项都正确 | 格式无效，无 B 候选 | 提取 A、C |

这 9 条均无需调用 Phase B。三个未解冲突不能交给模型二次决定。其余 8 个用例分别是 401、503 后原 ID 续跑两项，以及 `A`、`42`、`最终答案：42` 在 stop 后正常 EOF 且无 `[DONE]` 时的实时与重放各三项。v21 全部通过。超时、套接字异常、损坏帧和长度截断另有反例。

另有 57 项针对 v19 的回归用例。在 v18 上复现“答案：13。空白处应填 12。”仍被采信后，把空位名称、填入动词、标注位置、更正用语和展示包装组合检查。只有明确更正可替代前次声明。恢复器区分格式要求、举例与实际填入值，也检查重复展示的全部原文区间。历史封卷按创建时的语法核对，见[候选版本回放](../evidence/previous-pilots.json)。

v21 新增 68 项覆盖复合声明、撤回和占位表达的回归测试。首轮复现时，“答案：A。结论：我选 C。”仍可能得到 A。当前版本在正文中识别同一提交的多层标签，同时比对早先表态。这组无更正的冲突不采信任何一个选项。转录核验从原文重新构造候选，并核对全部选项或逐空值。对旧版已经封卷的决定保留对应版本解释。

## 2. 复现万题级故障与评分

```bash
node "$KIT/qwen35-eval-kit/scripts/verify-pipeline.mjs" --out-dir "$D/check-10k" --formal-size --interrupt --outages
node "$D/verification/paired-launcher.mjs" "$KIT" "$D/check-10k" "$D/paired-10k"
```

前一个脚本使用本机回环端点和自行生成的 10,000 题，强制中断后注入 401 和连续 503。后一个脚本只接受前者的合成材料，调用正式启动器、收据校验、评分和对比入口，逐轮检查暂停前的事件前缀和零重发。预期如下。

| 项目 | 有效 | 正确 | 异常 |
| --- | ---: | ---: | ---: |
| 首份故障演练 | 9,998 | 9,996 | 2 |
| 配对 Off | 9,999 | 9,997 | 1 |
| 配对 High | 9,999 | 9,997 | 1 |

两组预设的故障不同。配对应有 10,000 个同题种子一致、9,999 个共同有效样本。每题物理请求最多 3 次。在途请求数量、触发暂停时进度和封卷摘要含运行时信息，不要求与公开记录逐字节一致。模拟服务输出固定，不能推导模型成绩。

## 3. 重建固定组、回归组和独立验证组

仅供有相应课程数据权限的人员使用。在数据管理机按运行指南拆出 1,000 行、只含七字段的 `dev_blind.json`。同一拆分命令使用 `--split train` 可生成 `train_blind.json`。脚本先校验完整盲文件的哈希，再解析内容。输出中不含评分键。只将所需盲子集传到推理机，评分机独立保存对应的评分键。

| 文件 | 来源和用途 |
| --- | --- |
| `fixed.json` | PR #3 使用过的 6 道 Dev，分题型各 2 道，用于相同条件的归因对照和并发检查。 |
| `holdout.json` | 历史对照，含 18 道单选、3 道多选、12 道填空。该组用于修复 v17 的漏提，沿用原文件名。仅用于重建抽样排除范围，未计入最终版新采集的题量。 |
| `fresh-dev.json` | 排除先前用过的 141 个 Dev ID 和重复题干后，用新的固定种子取 18 道单选。 |
| `fresh-train.json` | Dev 的 46 道填空和 13 道多选此前已全部出现。从盲 Train 中排除全部 Dev ID、此前 30 个 Train ID 及重复题干，另取 6 道多选和 12 道填空。只作独立验证。 |

两组新样本于 2026-12-20 01:07:02 UTC 固定。比较题干时去掉空白并规范为 NFC，不能保证排除所有语义近似题。脚本按原始顺序输出并校验每个文件的 SHA-256。以下示例将脚本放在数据管理机和推理机各自的交付目录，使用相同的相对路径。

```bash
BLIND=/path/to/blind
node "$D/verification/select-dev.mjs" "$BLIND/dev_blind.json" "$D/dev-check"
node "$D/verification/select-validation.mjs" "$BLIND" "$BLIND/train_blind.json" "$D/new-check"
```

用组员指南第 2 节的模型、服务程序和 `BASE` 参数。在独立的 4090 D 上执行，启动参数另加 `--gpu 24 --port 19992`。对照的 `--per-type 2` 仅用于固定的 6 题，正式选档建议更大的盲 Dev 与重复实验。

本轮还在原始 Git 提交上独立跑了两轮固定组。维护者在受控开发机做深度为 1 的部分克隆，使用 `--filter=blob:none --no-checkout`。按归档里的 `MANIFEST.json` 仅检出源树对应路径和必要的 Git 控制文件，排除归档生成的顶层 README。用 `git cat-file --batch-all-objects` 对照允许的文件对象后移除可用的远端地址。只传输经核对的稀疏目录，不能用完整仓库直接替代。结果在 [逐卷摘要](../evidence/gpu-4090d.json) 的 `release` 和 `source-fixed-*` 中。

下列可选命令只供有此受控源码副本的维护者使用。常规组员直接跳到下一段的分发包命令。

```bash
SOURCE=/path/to/verified-sparse-tree
test "$(git -C "$SOURCE" rev-parse HEAD)" = aba797b7b6c1b3f913c40d83c862fd9f32557390
test -z "$(git -C "$SOURCE" status --porcelain)"
npm ci --prefix "$SOURCE/pi-1.6.0" --ignore-scripts
(cd "$SOURCE/pi-1.6.0" && node --input-type=module -e 'await import("./packages/edubench/src/text-eval/storage.ts")')
for mode in off high; do
  node "$SOURCE/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" run "${BASE[@]}" --gpu 24 --port 19992 \
    --split dev --blind "$D/dev-check/fixed.json" --warmup --thinking "$mode" \
    --parallel 1 --concurrency 1 --runs-dir "$D/source-runs" --run-id "source-fixed-$mode"
done
```

以下命令用于分发包的 1、4 并发对照和两个独立子集。v20 完成了 1、2、4 并发比较。v21 沿用并发控制，复测了两端档位。前序成绩和本次新运行分别记录。

```bash
S="$KIT/qwen35-eval-kit/scripts"
node "$S/explore-concurrency.mjs" "${BASE[@]}" --gpu 24 --port 19992 \
  --blind "$D/dev-check/fixed.json" --out-dir "$D/paired-sweep" \
  --modes off,high --levels 1,4 --per-type 2 --repeats 1
for group in fresh-dev fresh-train; do
  split=dev
  if [ "$group" = fresh-train ]; then split=train; fi
  for mode in off high; do
    node "$S/run-qwen35-eval.mjs" run "${BASE[@]}" --gpu 24 --port 19992 \
      --split "$split" --blind "$D/new-check/$group.json" --warmup --thinking "$mode" \
      --parallel 1 --concurrency 1 --runs-dir "$D/independent" --run-id "$group-$mode"
  done
done
```

按指南复核收据。先用 `export-review.mjs --all` 导出盲审文件，按可见回答记录原始选择集合或逐空文字、无终答及存疑项，再比对私有索引。最后在评分机按子集 ID 及顺序选取对应的 Dev 或 Train 评分键，只在离线评分时使用。不要将评分键、课程题面、推理记录或含答案的文件上传至公开仓库。

## 4. 在独立 GPU 上复核转录、截断与恢复

这项可选验证会启动真实模型并占用 GPU。只在独占的测试机器上运行，先确保本机 19992、19993、19995 端口未被使用。需要与本轮相同的 Linux llama.cpp 和 Qwen3.5-2B 权重。资产目录下应有 `Qwen3.5-2B-Q4_K_M.gguf`、`llama_bin/llama-server` 和相配套的动态库。

四个输入文件都是自建题，`--split dev` 仅选择运行方式。题号沿用实验设计时的名称以保证相同请求种子。两组 Off 用于触发转录，High 人为缩至 32 token 检查截断。以下命令应从第 1 节的新目录运行，不依赖课程盲题。

```bash
ASSETS=/path/to/assets
export LD_LIBRARY_PATH="$ASSETS/llama_bin:${LD_LIBRARY_PATH:-}"
S="$KIT/qwen35-eval-kit/scripts"
PROBE=(--model-file "$ASSETS/Qwen3.5-2B-Q4_K_M.gguf" --llama-server "$ASSETS/llama_bin/llama-server"
  --gpu 24 --port 19992 --ctx-per-slot 16384 --batch-size 512 --ubatch-size 128
  --threads 16 --sampling frozen-b --phase-b-mode active --timeout-ms 900000
  --split dev --parallel 1 --concurrency 1 --runs-dir "$D/probe-runs")
for group in pr3-transcription extra; do
  node "$S/run-qwen35-eval.mjs" run "${PROBE[@]}" --thinking off --max-tokens 12288 \
    --blind "$D/verification/synthetic/$group.json" --run-id "$group-off"
done
node "$S/run-qwen35-eval.mjs" run "${PROBE[@]}" --thinking high --max-tokens 32 \
  --blind "$D/verification/synthetic/limit.json" --run-id length-high

mkdir -m 700 "$D/inputs" "$D/result"
cp "$D/verification/synthetic/interrupt.json" "$D/inputs/interrupt.json"
cp "$D/verification/gpu-interrupt.mjs" "$D/gpu-interrupt.mjs"
node "$D/gpu-interrupt.mjs" "$ASSETS"
node "$D/verification/controlled-service.mjs" "$KIT" "$ASSETS" "$D/check-service"
```

`gpu-interrupt.mjs` 与本轮实机脚本相同。只向自己拉起的启动器发送 SIGINT，等待锁过期后续跑，断言已经完成和有部分流的题都没有重新求解。查看 `result/interruption-result.json`。复跑应使用全新目录。

`controlled-service.mjs` 只在回环地址上监听。它生成 5 道自建题，在第 2 题前模拟一次 401，在第 3 题前模拟两次 503。被拒请求不会到达模型。它使用同一 run ID 恢复，断言 8 次 A 请求中只有 5 次被转发，且每题只转发一次。核验收据、保留历史前缀并再次执行已封卷命令后，脚本停止自有服务。该检查不能替代对真实服务商故障或令牌轮换的演练。

## 5. 复核完整仓库

独立包运行不需要这一步。开发机使用 [源提交](https://github.com/ELECORE7/EduBenchmark_26/tree/aba797b7b6c1b3f913c40d83c862fd9f32557390)，在 `pi-1.6.0` 目录执行。初次使用实时模型目录时，原版与修复版出现了相同的 139 条 TypeScript 错误。以下步骤沿用源码 `nix/package.nix` 指定的校验目录，不修改版本锁或模型封装源码。

```bash
set -euo pipefail
npm ci --ignore-scripts
REV=$(node -p "require('./nix/model-catalog.json').revision")
CATALOG=$(mktemp)
curl -fsSL "https://pi.dev/api/models/revisions/$REV?types=chat,image,classifier" -o "$CATALOG"
test "$(shasum -a 256 "$CATALOG" | cut -d' ' -f1)" = "${REV#sha256-}"
node packages/ai/scripts/hydrate-model-catalog.ts "$CATALOG"
npm run check
(cd packages/edubench && node ../../node_modules/vitest/dist/cli.js --run test/ --maxWorkers=2)
```

上游 Pi 的完整隔离测试另需 Rust、Cargo 和相应依赖缓存。本次用 Node 26.13.1，在独立的源码副本运行 `npm run build:offline` 和 `./test.sh`。Pi 总脚本不会代替 EduBench 的独立测试。

在干净的开发仓库根目录执行 `node qwen35-eval-kit/scripts/package-env-kit.mjs --out-dir ../rebuild` 可重建独立包。macOS 与 Linux 复建的 123 个清单文件和 Git 快照均与本次运行包一致。复建会写入新的创建时间，归档元数据也会变化，压缩包 SHA-256 可不同。正式分发使用交付目录中的原包和对应校验文件。
