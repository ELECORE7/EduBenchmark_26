# 期末文字题库评测运行指南

组员统一使用 `qwen35-eval-kit/scripts/run-qwen35-eval.mjs`。脚本沿用原名，既可托管本机 llama.cpp，也可连接已部署的兼容服务。正式评测固定原题顺序与原选项顺序。支持思考开关的模型分别运行 Off 和 High，两轮使用不同的 `run_id`。

| 所在环境 | 工作 | 允许使用的数据 |
| --- | --- | --- |
| 数据管理机 | 拆盲、保存版本与哈希 | 课程原始文件 |
| 推理机 | 合成预检、盲 Dev 测速、正式采集、封卷 | 七字段盲题，不放评分键 |
| 离线评分机 | 校验收据、评分、比较 | 原封卷、独立收据、同版盲题及评分键 |

**先读这三点。**

1. 盲评机使用分发的 `.tar.gz` 独立包。完整开发仓库含旧题库和历史评分键。保留解包后的 `.git`，将模型、数据和输出放在解包目录之外。
2. 预检成功只说明服务可按协议工作。用盲 Dev 选并发，正式 Test 不用于调参、筛题或调整等价规则。切换模型、量化、模板、解码、协议或硬件配置后新开一轮。
3. 默认 `text-collect-v2`、`text-run-v3`、`text-free-v3`、`text-recover-v15`、`text-stream-v1`，Phase B 为 `active`。旧协议须显式选 `--collection-protocol text-collect-v1`。历史 v10/v11/v12/v13/v14 封卷按旧规则读取，续跑使用原代码与原计划。

## 1. 安装与自检

需要 Node.js 22.19 以上、npm、Git。使用支持所选模型和聊天模板的推理服务。检查分发包的 SHA-256 与同名 `.sha256`，再解压。Windows 可用 `Get-FileHash -Algorithm SHA256`，Linux 可用 `sha256sum -c 包名.tar.gz.sha256`。以下命令从含 `pi-1.6.0` 和 `qwen35-eval-kit` 的目录执行。

```sh
node --version
git status --short
npm ci --prefix pi-1.6.0 --ignore-scripts
node qwen35-eval-kit/scripts/selftest.mjs
node qwen35-eval-kit/scripts/verify-pipeline.mjs --out-dir ../check-synthetic --interrupt
```

最后一条用环回模拟服务跑 16 道合成题，强制终止一次子进程，校验续跑、转录、封卷、盲审与离线评分。输出目录须全新。加 `--formal-size` 可在干净的包中按 9,587 / 147 / 266 的题型分布模拟 10,000 题，不调用真实模型。正式命令需要干净的 Git 工作树，`git status --short` 应无输出。

仅数据管理人员在受控机器执行拆分。已有课程发放的配套文件时直接核对哈希。

```sh
node qwen35-eval-kit/scripts/split-dataset.mjs --source ../private/test.json --split test --blind-out ../blind/test_blind.json --gold-out ../private/test_gold.json
node qwen35-eval-kit/scripts/split-dataset.mjs --source ../private/dev.json --split dev --blind-out ../blind/dev_blind.json --gold-out ../private/dev_gold.json
```

盲题必须是 UTF-8 JSON 数组，只含 `id, school_stage, grade, subject, question_type, question, choices`。单选和多选使用大写单字母选项键，填空的 `choices` 为空对象。正式 Test 固定 10,000 题，三类分别 9,587、147、266。不要把原始题库、评分键或访问凭据放进运行目录。不要把 Test 改名为 Dev。

## 2. 先做合成预检，再选并发

下面以 Qwen3.5-2B Q4_K_M 为例。把路径换成本机实际值。托管模式使用纯文本服务、Jinja、分离推理通道、q8_0 KV 和 Flash Attention。运行器管理它自己启动的服务。若服务端已有实例，请看第 5 节。

### Linux / Bash

```bash
set -euo pipefail
S=qwen35-eval-kit/scripts
MODEL=/models/Qwen3.5-2B-Q4_K_M.gguf
SERVER=/opt/llama.cpp/build/bin/llama-server
RUNS="$PWD/../exam-runs"
DEV="$PWD/../blind/dev_blind.json"
TEST="$PWD/../blind/test_blind.json"
BASE=(--model-file "$MODEL" --llama-server "$SERVER" --preset qwen3.5-2b --thinking-control enable_thinking --sampling frozen-b --ctx-per-slot 16384 --max-tokens 12288 --batch-size 512 --ubatch-size 128 --threads 16 --timeout-ms 900000 --phase-b-mode active)

for mode in off high; do
  node "$S/run-qwen35-eval.mjs" preflight "${BASE[@]}" --thinking "$mode" --parallel 1 --runs-dir "$RUNS"
done
node "$S/explore-concurrency.mjs" "${BASE[@]}" --blind "$DEV" --out-dir "$RUNS/dev-sweep-01" --modes off,high --levels 1,2,4 --per-type 4 --repeats 2
```

### Windows / PowerShell

```powershell
$S = 'qwen35-eval-kit/scripts'
$Model = 'D:\models\Qwen3.5-2B-Q4_K_M.gguf'
$Server = 'D:\llama\llama-server.exe'
$Runs = 'D:\exam-runs'
$Dev = 'D:\blind\dev_blind.json'
$Test = 'D:\blind\test_blind.json'
$Base = @('--model-file',$Model,'--llama-server',$Server,'--preset','qwen3.5-2b',
  '--thinking-control','enable_thinking','--sampling','frozen-b','--ctx-per-slot','16384',
  '--max-tokens','12288','--batch-size','512','--ubatch-size','128','--threads','16',
  '--timeout-ms','900000','--phase-b-mode','active')
foreach ($Mode in 'off','high') {
  node "$S/run-qwen35-eval.mjs" preflight @Base --thinking $Mode --parallel 1 --runs-dir $Runs
  if ($LASTEXITCODE) { throw "预检失败 $Mode" }
}
node "$S/explore-concurrency.mjs" @Base --blind $Dev --out-dir "$Runs/dev-sweep-01" --modes 'off,high' --levels '1,2,4' --per-type 4 --repeats 2
```

预检不读题库。v2 默认分别探测单选、多选、填空的流式 A 请求，启用 B 时还会探测关闭思考的 JSON Schema 转录。查看 `analysis/preflight.json` 中的 `attempts`、`thinking_observed`、`phase_b.transcription`。High 至少需要一条可观察的推理证据，Off 应没有该证据。空输出、协议损坏、全程截断或模式冲突均需排查。未通过转录核验的结果保留原异常。正式 Test 创建或有未完成项的续跑会在客户端再次预检，记录随封卷校验。

### 如何看 `sweep.json`

- 按题型和请求文本长度分层选择盲 Dev 样本，保留原顺序。先用 `--per-type 4` 摸底，关键选档扩大样本并重复。每个档位按同样的提示词、逐题种子、解码和输出预算运行。启动、合成预热、封卷时间不计入 `seconds`，推理、恢复和终态落盘计入。
- `--levels` 总含单并发。每次测速带独立会话标识，便于多机汇总。默认同档调整服务器槽位与客户端并发，每槽上下文保持不变。已启动的服务使用 `--fixed-slots N` 指明实际容量，仅改变客户端并发。`--parallel` 表示服务器槽位，`--concurrency` 表示客户端工作数，后者不能超过前者。批大小对照可用新目录单独跑 `--batch-size 1024 --ubatch-size 256`，一次只变一组参数。
- 先看 `arms` 中的 `valid_per_second`、`latency_p95_ms`、`ttft_p95_ms`、`peak_mib`、`anomaly_rate`、`truncated`、`phase_b_calls`、`retries` 和 `clipped_requests`。显存约每秒由运行器所在机的 `nvidia-smi` 采样，为整卡用量，可能漏掉短峰。远程服务请在 GPU 主机运行工具。
- `vs_serial` 按同轮同题比较共同有效的原样预测，另报 `common / matched / lost / gained`。`vs_first_repeat` 比较同档重复运行。缺失不能算一致。默认最低一致率 0.95，既看跨档也看重复。默认延迟阈值为单并发最差 p95 乘并发数。可预先传 `--min-agreement`、`--max-p95-ms` 和 `--max-vram-mib`。这些是工程筛选参数，与课程得分无关。
- `stream_bytes` 记录本轮原始流文件字节数。结合三种题型的实际比例、长推理尾部、并发产生的长度变化和备份需求预留空间。不同档位分别保留文件，勿删除 `streams/` 以免封卷失效。
- `rows[].exclusions` 列出淘汰原因。显存不可测、超过约 95% 容量、超出显存上限、异常或截断增加、预算变化、请求异常、模式不符及一致率或延迟未达标，都不推荐。`selected` 分模式在合格档中按有效吞吐量选择，`null` 表示本次没有可靠建议。只使用 `complete=true` 的实验。中断的实验目录保留作诊断，测速重做须换目录。
- 预设覆盖 Qwen3.5 0.8B、2B、4B、9B、27B。`configs/qwen35_family_presets.json` 中的显存估计与历史 E3 形状只供规划。小显存或新模型先用 `--levels 1` 检查余量，再扩大范围。不要用缩短预算、禁用转录或改采样换吞吐。当前脚本未启用实验性 `--backend-sampling`。

## 3. 正式采集

给每个模型和模式选定并记录参数。托管 v2 正式任务和预检省略并发参数时从单并发起步，Dev 保留设备预设。以下用保守起点 1 演示，执行前按 Dev 实验结论填写。若研究目标是只比较 Thinking 开关，应尽量取两种模式都满足要求的相同档位。若并发不同，在结果中注明差异。

```bash
OFF_N=1
HIGH_N=1
for mode in off high; do
  n=$OFF_N
  if [ "$mode" = high ]; then n=$HIGH_N; fi
  node "$S/run-qwen35-eval.mjs" run "${BASE[@]}" --split test --blind "$TEST" --thinking "$mode" --parallel "$n" --concurrency "$n" --runs-dir "$RUNS" --run-id "q35-2b-$mode-01"
done
```

```powershell
$Levels = @{ off = 1; high = 1 }
foreach ($Mode in 'off','high') {
  $N = $Levels[$Mode]
  node "$S/run-qwen35-eval.mjs" run @Base --split test --blind $Test --thinking $Mode --parallel $N --concurrency $N --runs-dir $Runs --run-id "q35-2b-$Mode-01"
  if ($LASTEXITCODE) { throw "评测中断 $Mode" }
}
```

首次执行可在 `run` 后加 `--dry-run` 核对计划。运行器给底层 `text-run` 自动加 `--no-shuffle`。Qwen3.5 示例的冻结采样为 `temperature=1, top_p=0.95, top_k=20, min_p=0, presence_penalty=1.5`。其他模型在 Dev 确认自身配置，保留相同评分口径。运行器计算模型与盲题哈希。使用 `--model-version-prefix` 补充实际版本标识。端点凭据只通过进程环境变量 `LLAMA_API_KEY` 提供。

### 恢复与评分边界

1. A 使用自然语言提示独立作答。D 只读取盲题、原始回答和状态，处理明确更正、重复声明、选项键、Markdown 和配对展示包装。不能按出现次数、先后顺序或逐项推演猜答案。多选以完整集合为准。填空不计算、不补符号、不化简、不改内部空格。
2. 有原文证据且 D 无法定稿时，B 只让同一模型在关闭思考、贪心解码、最多 64 个输出 Token 下转录候选片段，不发送原问题、选项正文或评分信号。V 独立核验原文范围、答案边界、集合完整性和空位顺序。只有 `active` 且核验通过才进入正式结果。`shadow` 只记录，`off` 不调用。无可靠结论、放弃、冲突、部分响应均不送 B。
3. `length` 或断流保留原始状态。仅闭合且无冲突的可见终答有机会恢复。只剩推理、半个多选或数字、撤回未完成、损坏帧都不猜补。`usage` 和 `timings` 可缺，缺失保持未知。
4. 每题最多 3 次模型请求，含答题、无可消费回答的传输重试和至多一次转录。HTTP 408、429、5xx 等按原参数与种子退避。单题上下文错误留痕，只有可信计数表明放得下输入时才按剩余空间缩小输出上限，不截题。推理超限、知识错误或已有实质响应都不独立重做。鉴权、请求配置或持久化错误会中止，防止整批假失败。

## 4. 中断、封卷、盲审和评分

**断点续跑**沿用原始完整 `run` 命令或把子命令换为 `resume`，不要改 run ID、代码、权重、服务器别名、模板、参数、题库或并发。进程被强制结束后先等约 10 秒让旧锁过期。已终态问题跳过，有完整记录的请求从磁盘重放。空意图计入物理预算，无可用字节时允许留痕重试。执行中的原始流由系统接管写入，每次模型请求结束时同步到磁盘，再提交结果。进程退出与突然断电的保证不同。

```bash
node "$S/run-qwen35-eval.mjs" status --runs-dir "$RUNS" --run-id q35-2b-off-01
node "$S/verify-seal-receipt.mjs" --run-dir "$RUNS/q35-2b-off-01/client/run-q35-2b-off-01" --receipt "$RUNS/q35-2b-off-01/receipt/seal-receipt.json"
node "$S/export-review.mjs" --run-dir "$RUNS/q35-2b-off-01/client/run-q35-2b-off-01" --out-dir "$RUNS/review-off-01"
```

- 完成后自动封卷并验证外置收据。若只缺封卷步骤，使用 `run-qwen35-eval.mjs seal --runs-dir ... --run-id ...`。已封卷的原命令只复核，不重新作答。保存 `orchestrator/plan.json`、`server/`、`analysis/`、`client/run-<id>/` 和 `receipt/`。将收据独立保存。缺文件或哈希不符先排查，切勿改写日志。
- `protocol.json` 保存模型身份、实际请求配置、并发及协议指纹。`events.jsonl` 记录意图、原响应、恢复证据与终态，`streams/` 保存 SSE 原始增量，`terminals.json` 为终态索引，`timing.json` 记录最近一次调用。完整服务指令见计划和启动记录。推理日志和盲审包均按受控数据保管。
- 盲审导出默认包括异常、更正、截断恢复及 V 接纳项，`--all` 可检查全部题。只给转录复核人 `review.jsonl`。`private-index.jsonl` 保留给负责人对账。可见回答可能自行复述题面。盲审不自动改卷，争议交课程组统一处理。
- 将完整封卷目录与收据原样复制到离线评分机，核验两个模式各自的收据后执行下列命令。`GOLD` 只在这里使用。

```bash
GOLD="$PWD/../private/test_gold.json"
PRED="$RUNS/scored"
for mode in off high; do
  id="q35-2b-$mode-01"
  dir="$RUNS/$id/client/run-$id"
  node "$S/verify-seal-receipt.mjs" --run-dir "$dir" --receipt "$RUNS/$id/receipt/seal-receipt.json"
  node "$S/text-cli-entry.mjs" score --run-dir "$dir" --gold "$GOLD" --out-dir "$PRED"
done
node "$S/text-cli-entry.mjs" compare-predictions --base "$PRED/Predictions_qwen3.5-2b_q35-2b-off-01.json" --target "$PRED/Predictions_qwen3.5-2b_q35-2b-high-01.json" --blind "$TEST" --out "$PRED/high-vs-off.json"
```

```powershell
$Gold = 'D:\private\test_gold.json'
$Pred = "$Runs\scored"
foreach ($Mode in 'off','high') {
  $RunId = "q35-2b-$Mode-01"
  $Dir = "$Runs\$RunId\client\run-$RunId"
  node "$S/verify-seal-receipt.mjs" --run-dir $Dir --receipt "$Runs\$RunId\receipt\seal-receipt.json"
  if ($LASTEXITCODE) { throw "收据无效 $RunId" }
  node "$S/text-cli-entry.mjs" score --run-dir $Dir --gold $Gold --out-dir $Pred
  if ($LASTEXITCODE) { throw "评分失败 $RunId" }
}
node "$S/text-cli-entry.mjs" compare-predictions --base "$Pred\Predictions_qwen3.5-2b_q35-2b-off-01.json" --target "$Pred\Predictions_qwen3.5-2b_q35-2b-high-01.json" --blind $Test --out "$Pred\high-vs-off.json"
```

每份 `Predictions` 均包含所有原题 ID，另存 `ScoringAudit`。单选比较一个键，多选完全匹配集合，填空按原顺序逐空比较。`fill-width-trim-v1` 仅处理首尾空白和规定的全半角字符，数学等价开关为 `off`。当前 `1/2` 与 `0.5` 不等价。主成绩取三题型得分率的算术平均，分母为该题型有效作答数。任一题型有效数为零，宏平均为 `null`。同时报告有效覆盖率、异常率、分题型结果和共同有效样本量。

## 5. 其他模型和外部服务

| 实际接口 | `--thinking-control` | Off / High 的请求 |
| --- | --- | --- |
| Qwen 等支持 enable_thinking 的模板 | `enable_thinking` | `chat_template_kwargs.enable_thinking=false / true` |
| 支持 thinking 键的模板 | `thinking` | `chat_template_kwargs.thinking=false / true` |
| 支持 reasoning_effort 的端点 | `reasoning_effort` | `reasoning_effort=none / high` |
| 无思考开关的普通模型 | `none` | 只跑 Off，省略思考字段 |

布尔开关的 High 表示启用推理，无法保证数值型思考强度一致。没有可靠的模式证据时不要把结果标为已验证 High。Qwen2.5-7B-Instruct 预设只支持 Off，使用 `--sampling non-thinking`。无预设的模型用 `--model-id`、`--model-version-prefix` 和明确的解码参数。不要把 Qwen 采样照搬给其他系列。

外部 llama.cpp 使用 `--base-url http://127.0.0.1:19301/v1` 替代 `--llama-server`，运行器读取 `/props`。`--parallel` 和 `--ctx-per-slot` 必须匹配服务容量。外部服务由部署人员负责起停。

对于没有 `/props` 的 vLLM、SGLang 或其他兼容端点，用现场真实构建、模板、模型文件或平铺权重目录生成服务身份文件。下例的版本、量化、容量和控制键均为示例，需换成部署实际值。身份文件由执行者声明，无法单靠客户端证明远程权重。请同时保留服务的实际启动命令和版本输出，去掉凭据。

```bash
WEIGHTS=/models/local-instruct
PROPS="$RUNS/local-backend.json"
node "$S/prepare-deployment.mjs" --backend vllm --backend-build "$BUILD" --model-id local-instruct --model-file "$WEIGHTS" --quantization BF16 --template-file "$TEMPLATE" --slots 4 --context-window 16384 --out "$PROPS"
EXT=(--backend vllm --base-url http://127.0.0.1:8000/v1 --server-props "$PROPS" --model-file "$WEIGHTS" --model-id local-instruct --model-version-prefix "$REVISION" --thinking-control none --sampling non-thinking --ctx-per-slot 16384 --max-tokens 4096 --parallel 4 --concurrency 1 --runs-dir "$RUNS")
node "$S/run-qwen35-eval.mjs" preflight "${EXT[@]}" --thinking off
node "$S/run-qwen35-eval.mjs" run "${EXT[@]}" --thinking off --blind "$DEV" --split dev --run-id local-dev-01
```

目录指纹按文件名排序，覆盖顶层权重、索引、常用配置、词表与模板。嵌套权重、动态适配器和服务端内部默认值需另行核对。`--backend openai-compatible` 仅发送通用采样字段，指定 `--top-k 0 --min-p 0`。需要支持 SSE Chat Completions，启用转录还需要支持 JSON Schema 与关闭思考。若 B 能力缺失，正式冻结前显式选 `--phase-b-mode off` 并披露，与其他模型对照时统一协议。

## 6. 故障定位与交付

| 现象 | 处理 |
| --- | --- |
| `queue_timeout` | 等响应头超时，可能含连接、排队和预填充。检查服务槽位及 `--queue-timeout-ms`。客户端不能精确分离服务端排队时间。 |
| `first_token_timeout` | 收到响应头后未见有效增量。检查模板和服务负载，设置 `--first-token-timeout-ms`。以上两项缺省各为 120 秒，均受总时限约束。 |
| `idle_timeout` 或 `total_timeout` | 开始生成后默认 15 秒无有效增量即停滞。心跳不续期。`--timeout-ms` 始终限制整个单请求。先在 Dev 校准，再正式冻结。 |
| `v2_context_limit` | 核对每槽上下文和模型上限。托管服务总上下文为槽数乘每槽值，扩大并发时保持每槽值。 |
| 旧锁、端口占用 | 先运行 `status`。确认客户端已退出，才使用 `stop-server --runs-dir ... --run-id ...` 停止该轮自有进程。 |
| 模型、模板、计划或封卷校验失败 | 对比原始部署、哈希与 Git 快照。恢复原配置，缺证据或配置已改变则另开新轮。不要篡改旧答卷。 |

维护者从干净的开发分支执行 `node qwen35-eval-kit/scripts/package-env-kit.mjs --out-dir ../dist`。分发生成的归档、校验文件和本指南。归档内 `MANIFEST.json` 分别列出源提交和最小 Git 快照提交。正式日志、评分键和模型权重单独受控保管。
