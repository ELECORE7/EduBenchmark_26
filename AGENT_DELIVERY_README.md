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
3. 默认 `text-collect-v2`、`text-run-v3`、`text-free-v3`、`text-recover-v21`、`text-stream-v1`，Phase B 为 `active`。历史 v10 至 v20 封卷按原规则读取。旧任务续跑使用创建它的包和原计划。显式选 `--collection-protocol text-collect-v1` 才使用旧协议，不能与本轮混跑。

新机器依次完成验包、合成自检、模型预检、盲 Dev 选档。先用所选档位跑一小份盲 Dev，确认能封卷、复核收据、估算磁盘和工时，再接受负责人发放的正式盲题及其独立哈希。不要把模型答错、主动放弃或生成到达上限当成重新作答的理由。

## 1. 安装与自检

需要 Node.js 22.19 以上、npm、Git 和 tar。用本机磁盘上的短路径，在只放本次分发包和对应校验文件的目录中验包。不要用会丢掉隐藏文件的解压或同步工具。

```bash
set -euo pipefail
pkg=$(echo edubench-qwen35-eval-kit-*.tar.gz)
shasum -a 256 -c "$pkg.sha256"   # Linux 也可用 sha256sum -c
tar --no-same-owner -xzf "$pkg"
cd "${pkg%.tar.gz}"
```

```powershell
$ErrorActionPreference = 'Stop'
$Pkg = (Get-Item .\edubench-qwen35-eval-kit-*.tar.gz).Name
$Expected = ((Get-Content "$Pkg.sha256" -Raw) -split '\s+')[0]
if ((Get-FileHash $Pkg -Algorithm SHA256).Hash -ne $Expected) { throw '包哈希不符' }
tar -xzf $Pkg
if ($LASTEXITCODE) { throw '解包失败' }
Set-Location ($Pkg -replace '\.tar\.gz$','')
```

以下命令均从含 `pi-1.6.0` 和 `qwen35-eval-kit` 的包根目录执行。`git rev-parse HEAD` 应与 `MANIFEST.json` 的 `git_snapshot.commit` 相同，`source.commit` 是对应的 GitHub 提交。发布快照只含白名单文件，两种提交号会不同。

```sh
node --version
git rev-parse HEAD
node -p "const m=require('./MANIFEST.json'); [m.source.commit,m.git_snapshot.commit,m.versions.recovery_version]"
git status --short
npm ci --prefix pi-1.6.0 --ignore-scripts
node --input-type=module -e 'await import("./pi-1.6.0/packages/edubench/src/text-eval/storage.ts")'
node qwen35-eval-kit/scripts/selftest.mjs
node qwen35-eval-kit/scripts/verify-pipeline.mjs --out-dir ../check-synthetic --interrupt
```

每一步都要检查返回码。Node 22 下可能看到与本入口无关的 Pi p3 引擎警告，仍需确认安装成功。存储模块导入应正常退出，工具自检应为零失败。若缺少 `proper-lockfile`，先核对 Node 版本与安装目录，重新执行本节的 `npm ci`。单独的模型预检无法确认存储依赖已安装。无需下载 Pi 在线模型目录。最后一条用回环服务跑 16 道合成题，强制终止一次子进程，校验续跑、转录、封卷、盲审与离线评分。输出目录须全新，`git status --short` 应无输出。维护者可在干净的包上做万题演练，全程使用脚本合成的数据和模拟服务。

```sh
node qwen35-eval-kit/scripts/verify-pipeline.mjs --out-dir ../check-10k --formal-size --interrupt --outages
```

期望 `killed=true`、两次暂停依次为 401 与 503、`max_attempts<=3`、`repeated_after_completion=0`。合成卷 10,000 题中应有 9,998 条有效、9,996 条正确。两条异常是预设的上下文拒绝和冲突，不能据此估计真实模型成绩。

仅数据管理人员在受控机器执行拆分。已有课程发放的配套文件时直接核对哈希。

```sh
node qwen35-eval-kit/scripts/split-dataset.mjs --source ../private/test.json --split test --blind-out ../blind/test_blind.json --gold-out ../private/test_gold.json
node qwen35-eval-kit/scripts/split-dataset.mjs --source ../private/dev.json --split dev --blind-out ../blind/dev_blind.json --gold-out ../private/dev_gold.json
```

盲题必须是 UTF-8 JSON 数组，只含 `id, school_stage, grade, subject, question_type, question, choices`。单选和多选使用大写单字母选项键，填空的 `choices` 为空对象。正式 Test 固定 10,000 题，三类分别 9,587、147、266。不要把原始题库、评分键或访问凭据放进运行目录。不要把 Test 改名为 Dev。

## 2. 先做合成预检，再选并发

下面以 Qwen3.5-2B Q4_K_M 为例。把路径换成本机实际值。托管模式使用纯文本服务、Jinja、分离推理通道、q8_0 KV 和 Flash Attention。运行器管理它自己启动的服务。若服务端已有实例，请看第 5 节。

### Linux / Bash

准备与驱动匹配的 CUDA 版 `llama-server` 和本机 GGUF。模型与同版本动态库必须可读，二进制需可执行。复现实验用 Qwen3.5-2B Q4_K_M，模型 SHA-256 为 `aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223`，llama.cpp 为 `b11669-620d2225c`。其他模型使用各自批准的版本。托管入口负责拉起和停止服务，端口默认 19301。

```bash
set -euo pipefail
S=qwen35-eval-kit/scripts
MODEL=/models/Qwen3.5-2B-Q4_K_M.gguf
SERVER=/opt/llama.cpp/build/bin/llama-server
RUNS="$PWD/../exam-runs"
DEV="$PWD/../blind/dev_blind.json"
TEST="$PWD/../blind/test_blind.json"
mkdir -p "$RUNS"
nvidia-smi
export LD_LIBRARY_PATH="$(dirname "$SERVER"):${LD_LIBRARY_PATH:-}"
"$SERVER" --version
sha256sum "$MODEL" "$SERVER"
BASE=(--model-file "$MODEL" --llama-server "$SERVER" --preset qwen3.5-2b --thinking-control enable_thinking --sampling frozen-b --ctx-per-slot 16384 --max-tokens 12288 --batch-size 512 --ubatch-size 128 --threads 16 --timeout-ms 900000 --phase-b-mode active)

for mode in off high; do
  node "$S/run-qwen35-eval.mjs" preflight "${BASE[@]}" --thinking "$mode" --parallel 1 --runs-dir "$RUNS"
done
node "$S/explore-concurrency.mjs" "${BASE[@]}" --blind "$DEV" --out-dir "$RUNS/dev-sweep-01" --modes off,high --levels 1,2,4 --per-type 4 --repeats 2
```

### Windows / PowerShell

将匹配显卡驱动的 Windows 版 `llama-server.exe` 和随附 DLL 放在同一目录。选定空闲端口，合盖休眠或系统更新会打断长任务。

```powershell
$S = 'qwen35-eval-kit/scripts'
$Model = 'D:\models\Qwen3.5-2B-Q4_K_M.gguf'
$Server = 'D:\llama\llama-server.exe'
$Runs = 'D:\exam-runs'
$Dev = 'D:\blind\dev_blind.json'
$Test = 'D:\blind\test_blind.json'
New-Item -ItemType Directory -Force $Runs | Out-Null
nvidia-smi
& $Server --version
Get-FileHash $Model,$Server -Algorithm SHA256
$Base = @('--model-file',$Model,'--llama-server',$Server,'--preset','qwen3.5-2b',
  '--thinking-control','enable_thinking','--sampling','frozen-b','--ctx-per-slot','16384',
  '--max-tokens','12288','--batch-size','512','--ubatch-size','128','--threads','16',
  '--timeout-ms','900000','--phase-b-mode','active')
foreach ($Mode in 'off','high') {
  node "$S/run-qwen35-eval.mjs" preflight @Base --thinking $Mode --parallel 1 --runs-dir $Runs
  if ($LASTEXITCODE) { throw "预检失败 $Mode" }
}
node "$S/explore-concurrency.mjs" @Base --blind $Dev --out-dir "$Runs/dev-sweep-01" --modes 'off,high' --levels '1,2,4' --per-type 4 --repeats 2
if ($LASTEXITCODE) { throw "Dev 测速失败" }
```

### Apple Silicon、CPU 和小显存设备

Apple Silicon 使用支持当前模型的原生 arm64、Metal 版 llama.cpp，终端先进入 `bash`，再使用上述 Bash 变量和数组写法。跳过 `nvidia-smi` 和 `LD_LIBRARY_PATH`，改用 `shasum -a 256 "$MODEL" "$SERVER"`。根据实际核心数替换 `--threads`。从 `--parallel 1 --concurrency 1` 试起，CPU 运行时在 `BASE` 中加入 `--gpu-layers 0`。小显存 CUDA 设备先关掉其他占用显存的任务，再测试单槽，必要时在 Dev 重新确定分层卸载参数并冻结。更换量化文件等同于更换模型配置。

在没有 NVIDIA 遥测的机器上，`sweep.json` 可以给出速度和答案稳定性，可能因缺少显存数据返回 `selected=null`。需人工核对内存压力、交换空间、温度和延迟，并保留依据。CPU、Metal、Windows 和其他后端都须在目标机先做小规模试跑。本轮 macOS 用于开发和模拟，实机模型验收只覆盖 4090 D 上的 llama.cpp。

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

给每个模型和模式选定并记录参数。托管 v2 正式任务和预检省略并发时从单并发起步，Dev 保留设备预设。以下用 1 演示，执行前按 Dev 实验结论填写。若研究目标是只比较 Thinking 开关，应尽量取两种模式都满足要求的相同档位。若并发不同，在结果中注明差异。

用同一设备、同一档位的 Dev 记录估算每轮时间与空间。取 `seconds / expected × 10000` 作为秒数参考，取 `stream_bytes / expected × 10000` 估计原始流大小，再为事件文件、服务日志、临时文件及备份留空间。分层样本的题型比例与正式卷不同，长推理尾部尤其影响 High。检查租期、可用磁盘和断线后进程能否持续运行。Linux 可在独立 tmux 会话中启动，保留会话名和命令。

正式执行前用 `shasum -a 256 "$TEST"` 或 `Get-FileHash $Test -Algorithm SHA256` 核对课程负责人独立提供的摘要。以下示例沿用上节变量。首轮先在 `run` 后加上 `--dry-run`，核对 `blind.count=10000`、模型与盲题哈希、思考开关、并发、超时、`phase_b_mode=active` 和 `client_args` 内的 `--no-shuffle`，确认后去掉该参数。每位组员使用唯一的机器或成员前缀，实际使用的 ID 必须同步替换到后续命令。

```bash
OFF_N=1
HIGH_N=1
set -euo pipefail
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

Qwen3.5 示例的冻结采样为 `temperature=1, top_p=0.95, top_k=20, min_p=0, presence_penalty=1.5`。其他模型在 Dev 确认自身配置，保留相同评分口径。运行器计算模型与盲题哈希。使用 `--model-version-prefix` 补充实际版本标识。端点凭据只通过进程环境变量 `LLAMA_API_KEY` 提供。

### 恢复与评分边界

1. A 使用自然语言提示独立作答。D 只读取盲题、原始回答和状态，处理明确更正、重复声明、选项键、Markdown 和配对展示包装。“横线上应填”“空白处的值为”等声明同样参与冲突检查。标题后的步骤编号、作答要求和空位数量不能代替提交值。不能按出现次数、先后顺序或逐项推演猜答案。多选以完整集合为准。填空不计算、不补符号、不化简、不改内部空格。
2. 有原文证据且 D 无法定稿时，B 只让同一模型在关闭思考、贪心解码、最多 64 个输出 Token 下转录候选片段，不发送原问题、选项正文或评分信号。V 独立核验原文范围、答案边界、集合完整性和空位顺序。只有 `active` 且核验通过才进入正式结果。`shadow` 只记录，`off` 不调用。无可靠结论、放弃、冲突、部分响应均不送 B。
3. 收到合法的 `finish_reason=stop` 且正常读到 EOF，即使没有 `[DONE]`，仍按完整响应处理，记录 `finish_eof` 和 `done_seen=false`。`length` 始终保留生成截断状态。超时、连接重置或缺少完成原因仍按中断处理。只有闭合且无冲突的可见终答有机会恢复。只剩未完推理、半个多选或数字、撤回未完成、损坏帧都不猜补。`usage` 和 `timings` 可缺，缺失保持未知。
4. 每题最多 3 次物理模型请求。A 只独立作答一次，B 只转录同一份证据。未得到可消费响应的传输重试也计费、计次，日志用 `t_retry` 与 `retry_of` 关联。HTTP 408、429、5xx 等按原参数与种子退避。单题上下文错误留痕，只有可信计数表明放得下输入时才按剩余空间缩小本题输出上限。题干不截短。知识错误、拒答、推理到上限、已产生实质内容的断流都不再独立作答。
5. 出现鉴权或配置拒绝立即暂停。连续两次请求或流异常、无响应且只剩最后一次重试时，也会停止分发。已在途请求继续落盘，所以并发时可见同一批多个错误。孤立上下文拒绝和完整的模型作答不计入连续服务故障。暂停没有封卷，`events.jsonl` 中的 `service_paused` 会保留 HTTP 状态与剩余请求数。

## 4. 中断、封卷、盲审和评分

**断点续跑**先读 `logs/client.stderr.log` 与 `server/stderr.log`（托管模式）。修好服务、鉴权、空间或网络后，用同一组 `BASE` 参数另做合成预检。不要把循环重启当作健康检查，连续错误会用完三次预算。存储故障导致原始响应无法证明完整时，保留现场交负责人复核。不要手改历史事件、终态、收据、锁或协议。

确认客户端已退出。进程被强制结束时等约 10 秒让旧锁过期。原样重跑整条命令或使用 `resume`。保留原 ID、代码、权重、题库、端点、目录、模板、参数与并发。下例只恢复 Off；High 替换模式、ID 和对应并发。

```bash
node "$S/run-qwen35-eval.mjs" preflight "${BASE[@]}" --thinking off --parallel "$OFF_N" --runs-dir "$RUNS"
node "$S/run-qwen35-eval.mjs" resume "${BASE[@]}" --split test --blind "$TEST" --thinking off --parallel "$OFF_N" --concurrency "$OFF_N" --runs-dir "$RUNS" --run-id q35-2b-off-01
```

```powershell
node "$S/run-qwen35-eval.mjs" preflight @Base --thinking off --parallel $Levels.off --runs-dir $Runs
if ($LASTEXITCODE) { throw '先恢复服务' }
node "$S/run-qwen35-eval.mjs" resume @Base --split test --blind $Test --thinking off --parallel $Levels.off --concurrency $Levels.off --runs-dir $Runs --run-id q35-2b-off-01
if ($LASTEXITCODE) { throw '保留现场并检查错误日志' }
```

程序跳过全部已有终态。已保存响应先从磁盘重放；无响应的请求意图同样占预算。若 B 遭拒，续跑只重试原转录，不重做 A。历史服务拒绝继续留档，只有符合预算的重试链或明确的预算耗尽异常可解除该阻断。每次请求结束时先同步原始流再提交结果。突然掉电可能丢失尚未同步的尾部，不能保证与进程中断相同的恢复效果。

```bash
node "$S/run-qwen35-eval.mjs" status --runs-dir "$RUNS" --run-id q35-2b-off-01
node "$S/verify-seal-receipt.mjs" --run-dir "$RUNS/q35-2b-off-01/client/run-q35-2b-off-01" --receipt "$RUNS/q35-2b-off-01/receipt/seal-receipt.json"
node "$S/export-review.mjs" --run-dir "$RUNS/q35-2b-off-01/client/run-q35-2b-off-01" --out-dir "$RUNS/review-off-01"
```

- 完成后自动封卷并验证外置收据。若只缺封卷步骤，使用 `run-qwen35-eval.mjs seal --runs-dir ... --run-id ...`。已封卷的原命令只复核，不重新作答。保存 `orchestrator/plan.json`、`server/`、`analysis/`、`client/run-<id>/` 和 `receipt/`。将收据独立保存。缺文件或哈希不符先排查，切勿改写日志。
- `protocol.json` 保存模型身份、实际请求配置、并发及协议指纹。`events.jsonl` 记录意图、原响应、恢复证据与终态，`streams/` 保存 SSE 原始增量，`terminals.json` 为终态索引，`timing.json` 记录最近一次调用。完整服务指令见计划和启动记录。推理日志和盲审包均按受控数据保管。
- 盲审导出默认包括异常、更正、截断恢复及 V 接纳项，`--all` 可检查全部题。只给转录复核人 `review.jsonl`。`private-index.jsonl` 保留给负责人对账。可见回答可能自行复述题面。盲审不自动改卷，争议交课程组统一处理。
- 向负责人交付每个模式完整的 `$RUNS/<run-id>` 目录和独立保存的收据。附上包 SHA-256、两个提交号、模型文件哈希、硬件和后端版本、选档报告、实际启动命令与中断情况。按受控方式传输，另行保管凭据。不要把题目、响应、日志、评分键或权重提交到公开仓库。接收端在离线评分机复核两个收据，核对 `terminal_count=expected=10000`、两轮盲题和模型哈希一致，再执行下列命令。`GOLD` 只在这里使用。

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

若服务要求鉴权，推理请求从环境读取 `LLAMA_API_KEY`。自动读取 `/props` 不带该请求头。若此接口也受保护，请向部署人员索取当前实例的真实 `/props` 快照，以 `--server-props 文件名` 传入，勿将密钥写进命令行或 URL。外部服务测速时在 `explore-concurrency.mjs` 中传 `--fixed-slots 实际槽数`，去掉 `--parallel`、`--concurrency` 和 `--runs-dir`，用新的 `--out-dir`。

对于没有 `/props` 的 vLLM、SGLang 或其他兼容端点，用现场真实构建、模板、模型文件或平铺权重目录生成服务身份文件。下例的版本、量化、容量和控制键均为示例，需换成部署实际值。身份文件由执行者声明，无法单靠客户端证明远程权重。请同时保留服务的实际启动命令和版本输出，去掉凭据。

```bash
WEIGHTS=/models/local-instruct
PROPS="$RUNS/local-backend.json"
node "$S/prepare-deployment.mjs" --backend vllm --backend-build "$BUILD" --model-id local-instruct --model-file "$WEIGHTS" --quantization BF16 --template-file "$TEMPLATE" --slots 4 --context-window 16384 --out "$PROPS"
EXT=(--backend vllm --base-url http://127.0.0.1:8000/v1 --server-props "$PROPS" --model-file "$WEIGHTS" --model-id local-instruct --model-version-prefix "$REVISION" --quantization BF16 --thinking-control none --sampling non-thinking --ctx-per-slot 16384 --max-tokens 4096)
node "$S/run-qwen35-eval.mjs" preflight "${EXT[@]}" --parallel 4 --concurrency 1 --runs-dir "$RUNS" --thinking off
node "$S/explore-concurrency.mjs" "${EXT[@]}" --fixed-slots 4 --levels 1,2,4 --modes off --per-type 4 --repeats 2 --blind "$DEV" --out-dir "$RUNS/ext-sweep-01"
node "$S/run-qwen35-eval.mjs" run "${EXT[@]}" --parallel 4 --concurrency 1 --runs-dir "$RUNS" --thinking off --blind "$DEV" --split dev --run-id local-dev-01
```

目录指纹按文件名排序，覆盖顶层权重、索引、常用配置、词表与模板。嵌套权重、动态适配器和服务端内部默认值需另行核对。`--backend openai-compatible` 仅发送通用采样字段，指定 `--top-k 0 --min-p 0`。需要支持 SSE Chat Completions，启用转录还需要支持 JSON Schema 与关闭思考。若 B 能力缺失，正式冻结前显式选 `--phase-b-mode off` 并披露，与其他模型对照时统一协议。

## 6. 故障定位与交付

| 现象 | 处理 |
| --- | --- |
| `queue_timeout` | 等响应头超时，可能含连接、排队和预填充。检查服务槽位及 `--queue-timeout-ms`。客户端不能精确分离服务端排队时间。 |
| `first_token_timeout` | 收到响应头后未见有效增量。检查模板和服务负载，设置 `--first-token-timeout-ms`。以上两项缺省各为 120 秒，均受总时限约束。 |
| `idle_timeout` 或 `total_timeout` | 开始生成后默认 15 秒无有效增量即停滞。心跳不续期。`--timeout-ms` 始终限制整个单请求。先在 Dev 校准，再正式冻结。 |
| `v2_context_limit` | 核对每槽上下文和模型上限。托管服务总上下文为槽数乘每槽值，扩大并发时保持每槽值。 |
| `Evaluation paused`、401 / 403、429 / 5xx | 检查服务权限、负载和日志，修复后先做合成预检，再用原 ID 续跑。HTTP 400 若缺少明确的上下文证据，先检查模板、接口与服务配置。 |
| `budget_exhausted` 或三次请求均失败 | 不再自动重发。保留原异常并单列数量，若基础设施失败影响评测有效性，报告负责人决定整轮是否可用。 |
| 旧锁、端口占用 | 先运行 `status`。确认客户端已退出，才使用 `stop-server --runs-dir ... --run-id ...` 停止该轮自有进程。 |
| Git 报 `dubious ownership` | 用实际运行账户在新的本机目录执行 `tar --no-same-owner -xzf 包名.tar.gz`，核对包哈希和快照提交号。不要放宽全局信任设置，已有运行目录保持原样。 |
| 模型、模板、计划或封卷校验失败 | 对比原始部署、哈希与 Git 快照。恢复原配置，缺证据或配置已改变则另开新轮。不要篡改旧答卷。 |

长期任务须同时记录三类题的有效数、达到生成上限的数量和无可见正文的数量。若 High 在盲 Dev 长题上频繁耗尽生成预算，先向负责人报告并核实冻结条件。不得根据正式卷结果临时加长预算、换并发重答、把异常当作错答或跳过零有效题型计算宏平均。

维护者从干净的开发分支执行 `node qwen35-eval-kit/scripts/package-env-kit.mjs --out-dir ../dist`。分发生成的归档、校验文件和本指南。归档内 `MANIFEST.json` 分别列出源提交和最小 Git 快照提交。正式日志、评分键和模型权重单独受控保管。
