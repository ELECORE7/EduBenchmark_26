# Qwen3.5 全家族评测环境交付说明（给其他组员 / AI Agent）

面向接手评测 **Qwen3.5 家族（0.8B / 2B / 4B / 9B / 27B）** 的组员及其 AI Agent。环境内置本项目的**纯文本盲测隔离评测链路**（`text-run` / `seal-run` / `score` / `compare-predictions`）与多尺寸预设脚本，Windows / Linux 通用，Node.js >= 22.19。默认保持 **v1 协议**兼容；显式传入 `--collection-protocol text-collect-v2` 可启用 **v2 流式采集协议**（`text-run-v3` / `text-free-v3` / `text-recover-v11` / `text-stream-v1`），v1 与 v2 的版本标识、封卷格式和续跑计划严格隔离。

> **先记住三条红线**
> 1. **严格盲测**：`text-run` 只读取 7 字段盲题，不读、不接受 gold；`gold` 只用于跑完后的离线 `score`，绝不传给模型、推理器、恢复器或调参流程。
> 2. **不要用正式 Test 题做测速/调参/选档**：测速和格式摸底用 `preflight` 合成题或独立的 dev 小样本；正式 Test 只跑正式评测。
> 3. **不要提交模型权重、gold、运行日志或 `node_modules` 到 Git**；正式 `--split test` 运行要求 `pi-1.6.0` 所在 Git 仓库工作树干净。

---

## 0. 交付物与目录结构

**获取方式与适用范围（不要混用）**

- **严格盲测环境 / 正式评测机：只使用独立离线包** `edubench-qwen35-eval-kit-<shortsha>.tar.gz` + 同名 `.sha256` sidecar。包内只含严格白名单核心源码、`qwen35-eval-kit/` 与一个**本地单提交 git 快照**（使 `--split test` 的代码提交绑定与 clean-worktree 检查开箱可用），**不含题库、gold、权重或运行日志**。解包后即为可直接运行的 `<KIT>`：
  ```bash
  sha256sum -c edubench-qwen35-eval-kit-<shortsha>.tar.gz.sha256
  tar -xzf edubench-qwen35-eval-kit-<shortsha>.tar.gz
  ```
  这个快照 commit 是“交付包指纹”，不是上游完整历史。
- **完整 GitHub 仓库克隆：仅限开发 / 维护用途**（改代码、提 PR、维护脚本与重新打包 `package-env-kit.mjs`）。仓库 `https://github.com/ELECORE7/EduBenchmark_26` 的上游历史与其它分支包含旧题库/答案库（如 `EduBench_Math.zip`、旧训练数据等），**严禁把完整克隆作为盲测机交付物或带入严格盲测环境**。开发机克隆：
  ```bash
  git clone -b feat/text-eval-v2 https://github.com/ELECORE7/EduBenchmark_26.git edubench-qwen35
  ```
  正式盲测机只接收独立交付包；需要开发排查时在开发机另开副本，不要把开发仓库同步进盲测环境。

下文把独立包解压目录或开发机仓库克隆根目录统一记作 `$KIT`（该目录下直接包含 `pi-1.6.0/` 和 `qwen35-eval-kit/`；盲测机应当只有独立包）：

```text
<KIT>/
  README.md                                  # 本说明（独立包内的镜像）
  pi-1.6.0/                                  # 严格白名单的评测框架核心源码 + 依赖清单
    packages/edubench/                       # text-eval 核心、测试、文档、bin
    package.json, package-lock.json, ...
  qwen35-eval-kit/
    AGENT_DELIVERY_README.md                 # 本文件
    configs/qwen35_family_presets.json       # 0.8B/2B/4B/9B/27B 预设 + 非思考模型兼容预设
    scripts/split-dataset.mjs                # 官方题库 -> 严格 7 字段 blind + 离线 gold
    scripts/check-props.mjs                  # /props 允许清单/合同校验并导出 server-props.json
    scripts/run-qwen35-eval.mjs              # 通用启动器：preflight/run/resume/seal/status/stop-server
    scripts/verify-seal-receipt.mjs          # 独立校验封卷与外部收据
    scripts/text-cli-entry.mjs               # 轻量 CLI 入口（text-run/seal-run/score/compare-predictions）
    scripts/selftest.mjs                     # 纯合成自测（不读任何真实题库/gold）
    scripts/package-env-kit.mjs              # 维护者用：重新打独立包
  .git/                                      # 独立包内的本地单提交快照；请勿删除
```

**框架版本（包内 `MANIFEST.json` 会记录实际值；v1 与 v2 严格区分，不得混跑或混比）**

| 项目 | v1（默认；省略 `--collection-protocol` 或传 `text-collect-v1`） | v2（显式 opt-in：`--collection-protocol text-collect-v2`） |
|---|---|---|
| 采集协议 | 旧版流程（协议不含 `collection_protocol` 字段） | `text-collect-v2` |
| Predictions 协议 | `text-predictions-v1` | `text-predictions-v1`（对外结构保持） |
| 运行协议 | `text-run-v2` | `text-run-v3` |
| 提示词版本 | `text-prompt-v3` | `text-free-v3` |
| 恢复版本 | `text-recover-v7` | `text-recover-v11`（历史 E2/E3 实机 `text-recover-v10` 只读兼容） |
| 事件/流式协议 | 旧事件 | `text-stream-v1`（SSE 增量落盘 + per-request/空闲双超时） |
| Phase B | 无 | 默认 `--phase-b-mode shadow`（可选 `off`；本 kit 拒绝 `active`）；转录上限 64 token，V 独立核验 |
| 填空规范化规则 | `fill-width-trim-v1`（数学扩展默认 `math.mode="off"`） | 同左；提取层 `text-recover-v11` 额外处理结论标记/展示包装/边界，不改评分口径 |
| 采样配置 B（对照默认） | `temperature=1.0, top_p=0.95, top_k=20, min_p=0.0, presence_penalty=1.5` | 同左 |
| 输出预算默认 | Qwen3.5：`max_tokens=12288`；每槽上下文 `n_ctx >= max_tokens + 4096` | 同左 |

---

## 1. 环境准备

### 1.1 Node.js 与依赖

- Node.js **>= 22.19**（实测 v24.12.0；脚本直接加载 `.ts` 源码依赖 Node 的类型剥离能力）。
- 在 `<KIT>/pi-1.6.0` 安装依赖（`--ignore-scripts`，不改写 lockfile）：
  ```bash
  cd "$KIT/pi-1.6.0"
  npm ci --ignore-scripts
  ```
  PowerShell：
  ```powershell
  Set-Location "$Kit\pi-1.6.0"
  npm ci --ignore-scripts
  ```
  `node_modules/` 已被 `pi-1.6.0/.gitignore` 忽略；不要执行 `npm install`，不要提交 `node_modules`。
  说明：`split-dataset.mjs`、`check-props.mjs`、`run-qwen35-eval.mjs preflight --dry-run` 无需第三方依赖即可运行；`run`（调用 `text-run`/`seal-run`）、`seal`、`verify-seal-receipt.mjs`、`text-cli-entry.mjs` 需要完成 `npm ci --ignore-scripts`。

### 1.2 模型权重（GGUF）

- 将 Qwen3.5 对应尺寸的 GGUF 放在**仓库之外**的目录，例如 `$RUNS/models/`。
- 推荐量化：`Q4_K_M`；运行器会**自动流式计算真实 SHA-256**，无需手抄哈希，也**没有任何 2B 硬编码 SHA**。
- 模型文件名只要求以 `.gguf` 结尾；`/props` 的 `model_path` 基名必须与 `--model-file` 基名一致（别名 `--alias` 只作服务记录名）。
- 若模型文件是软链，在 Linux 下用 `stat -Lc '%s' "$MODEL"` 获取目标文件大小（`-L` 解引用）；`sha256sum`/运行器读文件时会自动跟随软链。

### 1.3 `llama-server`

- 使用支持 Qwen3.5 架构与 `--jinja` 的 llama.cpp 构建（项目冻结参考为 `b11669`，其他模型/主机上的构建会被真实 `/props build_info` 绑定，不要求同一字符串）。
- **严禁传 `--mmproj`**（纯文本评测；`modalities.vision` 必须为 `false`）；不要用 `--kv-unified`。
- 启动参数模板（`run-qwen35-eval.mjs` 会自动按预设生成，无需手工启动；手工启动用于 external 模式或核对）：

  ```bash
  "$LLAMA_SERVER" \
    --model "$MODEL" --alias qwen3.5-2b \
    --host 127.0.0.1 --port 19301 \
    --ctx-size 262144 --parallel 16 --threads 16 \
    --n-gpu-layers 99 --batch-size 512 --ubatch-size 128 \
    --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn on \
    --jinja --reasoning-format deepseek --no-webui --metrics
  ```
  - **`--ctx-size` 是总上下文** = `parallel × ctx_per_slot`。上例 `parallel=16, ctx_per_slot=16384 → 262144`。
  - `/props` 中 `default_generation_settings.n_ctx` 是**每槽**上下文，必须 `>= max_tokens + 4096`。
  - `total_slots` 必须等于你启动时的 `--parallel`，且 `>= 客户端 --concurrency`。
  - **RTX 4090 D 24GB 默认档（Qwen3.5-2B Q4_K_M，b11669，Sampling B；E3 实测冻结形状，非已证最优档）**：`--parallel 16 --ctx-size 262144 --threads 16`，配 `512/128`、`q8_0/q8_0` KV、`--flash-attn on`（其余同上）。`--threads 16` 对齐容器 16 核 CPU 配额；预设 `defaults.threads_default=16`，`qwen3.5-2b` 的 24GB profile 默认解析为该形状，可用 `--threads` 显式覆盖（对比轮次必须一致）。
  - **默认 CPU 采样链的 E3 实测（`e3-20261219T075728Z`，100 题盲 Dev、每臂单次对照）**：`np=16` 相对 `np=1` 有效 QPS 仅 Off 0.094→0.115（**1.22×**）/ High 0.024→0.040（**1.66×**），单题 p95 分别由 57.1 s / 58.0 s 恶化到 **478.9 s / 549.5 s**，GPU 平均利用率 25.4% / 19.6%、平均功耗 101.7 W / 92.3 W、峰值显存约 4.1 GiB。High 保持 **95.31%** 原样一致率与 88.31% 准确率；Off 覆盖 88/100、准确率 82.95%、原样一致率 84.34%。因此 `np=16` 是实测冻结形状而非已证最优档；对延迟敏感或单卡独占场景优先 `np=1`。**禁止默认 CPU 采样链下使用 `np=64`**：per-token 采样在 64 个活跃槽下被串行放大，实测单槽仅 **6.40 tok/s**（聚合约 412 tok/s），12,288 token 最坏约 32 分钟，必撞 30 分钟请求超时。
  - **`--backend-sampling` 仅为显式可选实验项（不设为正式默认）**：E3 实测（`e3-20261219T075728Z`，单次 100 题）在 `np=16` 下把有效 QPS 提升到 Off **0.407**（相对 `np=1` **4.33×**、相对 `np=16` **3.55×**）/ High **0.150**（**6.17×** / **3.72×**），墙钟 216.1 s / 514.1 s，GPU 平均利用率 74.9% / 77.7%，平均功耗 208.2 W / 220.6 W，峰值显存 4,297 / 4,183 MiB；单题 p95 仍高于 `np=1`（139.3 s / 200.5 s）。一致性代价：相对 `np=1` 原样一致率 Off **79.27%**（共同准确率 **-3.66pp**，准确率 82.95%）、High **91.18%**（共同准确率 +1.47pp，准确率 89.61%）；单次对照无法完全分离后端采样与 Sampling B 随机波动。预设 `status` 保持 `experimental_not_approved`、`e3_measured` 已回填实测；未经重复配对验证与终审不得设为默认，也不得与默认档混比。
  - PowerShell 等价写法：
    ```powershell
    & $LlamaServer `
      --model $Model --alias qwen3.5-2b `
      --host 127.0.0.1 --port 19301 `
      --ctx-size 262144 --parallel 16 --threads 16 `
      --n-gpu-layers 99 --batch-size 512 --ubatch-size 128 `
      --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn on `
      --jinja --reasoning-format deepseek --no-webui --metrics
    ```

---

## 2. 评测框架核心能力与合同摘要

- **盲测推理**：`text-run` 只吃 7 字段盲题（`id, school_stage, grade, subject, question_type, question, choices`）；出现 `answers`、`answer_text`、未知字段、重复/缺失 ID、非法选项键或非法题型会直接报错退出。`--no-shuffle` 为必填；不支持 `--gold`、子集或洗牌参数。
- **正式 `test` 硬门槛**：
  - 必须恰好 10,000 题，题型分布单选 9,587 / 多选 147 / 填空 266；
  - 必须传入真实盲题文件指纹 `--expected-dataset-sha256`（运行器自动计算并传入）；
  - 必须实际重算 `--model-file` 的 SHA-256 并与 `--expected-model-sha256` 一致；
  - 必须先通过 `--server-props`（`build_info` 非空且等于 `--backend-build`、`model_path` 基名与 `--model-file` 一致、`model_alias` 非空、`modalities.vision === false`、`total_slots >= concurrency`、`n_ctx >= max_tokens + 4096`、包含 `chat_template`）；
  - 必须位于 Git 仓库内、`HEAD` 为 40 位提交、工作树干净（`git status --porcelain` 为空）。
- **每题最多 3 次物理请求预算**（R0 作答 / R2 格式修复 / R3 截断重推 / T 传输退避共用），续跑不重置预算；`seed` 按 `sha256("sha256-id-v1:" + id)` 确定性生成；`enable_thinking` 每个请求显式携带（Off=`false`，High=`true`）。
- **分层恢复 `text-recover-v7`（v1 默认）**：R1 确定性可见终态恢复（跨行标题、粗体标记、围栏、`最后一行输出` 复述前缀、TeX 词素填空等）；R2 最多 1 次极短格式修复；R3 最多 1 次截断重推（同预算、同 seed）；T 仅传输/5xx 错误退避重试。恢复器只读本次响应，不碰 gold。v2 改用 `text-recover-v11`（见下条）。
- **v2 流式采集协议（显式 opt-in）**：传入 `--collection-protocol text-collect-v2` 后，运行器向 `text-run` 追加 `--collection-protocol text-collect-v2`、`--phase-b-mode shadow|off`、`--idle-timeout-ms <ms>`，启用 `text-run-v3` + `text-free-v3` + `text-recover-v11` + `text-stream-v1`。SSE 原始增量逐块持久化，per-request 总超时与空闲超时（默认 15,000 ms）分离；封卷/收据为 `text-seal-v2` / `text-seal-receipt-v2`；Phase B 默认 `shadow`（只记录影子转录与 V 核验，不改变 D-only 终态；本 kit 拒绝 `active`），转录上限 64 token，V 对开放选择候选核验集合完整一致、对开放填空候选使用完整值边界匹配。截断/冲突/弃答/撤销继续前置拒收且不送 B。
- **版本隔离**：v1 与 v2 的 `run_protocol_version` / `prompt_version` / `recovery_version`、计划指纹与封卷格式不同；续跑/重复执行已封卷时计划必须与保存值一致（包括 `--collection-protocol`、`--phase-b-mode`、`--idle-timeout-ms` 与 `--threads`）；`compare-predictions` 要求同一盲题、同序、同 split、同评分配置与同金标指纹，跨协议差异仅在显式 `--experiment E2` 下按各自封卷/审计分别验证。**不要把 v1 与 v2 放进同一续跑、同一答卷或未声明的混合比较。**
- **五类互斥终态**：`valid`（有效提交，离线判对错）、`missing_prediction`、`invalid_format`、`parse_error`、`request_failed`、`not_attempted`（后五类计入异常并按原因统计）。
- **封卷与收据**：`seal-run` 生成 `seal.json` + `seal.sha256`，可选 `--receipt-out` 在 run 外写不可覆盖收据；`verify-seal-receipt.mjs` 只读复核。**正式 `test` 评分必须已封卷**。
- **离线评分**：`score` 无模型、无网络，读取本地 gold，校验封卷与盲题/协议绑定，导出 `Predictions_<model>_<run_id>.json` 和 `ScoringAudit_<model>_<run_id>.json`。
- **共同有效样本比较**：`compare-predictions` 先分别核验两份 `ScoringAudit`（版本、协议哈希、封卷哈希、同一 gold/盲题指纹），再比较 Off/High。**必须使用精确的 Predictions 文件路径，不要递归取第一条。**

---

## 3. Qwen3.5 家族适配矩阵

预设文件：`qwen35-eval-kit/configs/qwen35_family_presets.json`。下表为 **Q4_K_M + 每槽 16,384 上下文 + `max_tokens=12288` + q8_0 KV + Flash Attention on + 非 unified KV** 下的起步建议，不是性能承诺；**任何档位都必须先看 `nvidia-smi`、真实 `/props` 与首轮 preflight/dev 实测**。

> **实测提示（Qwen3.5-2B，llama.cpp b11669，本地 Off 选档）**：同配置 100 题主测块中，`--parallel 2` 的有效率由 `np=1` 的 98/100 降至 89–91/100。Qwen3.5 混合架构在提高并发前，请先用 100 题做有效率核验，不要只按吞吐外推。

> **RTX 4090 D 24GB 默认档（Qwen3.5-2B，Sampling B；E3 实测冻结形状，非已证最优档）**：`--parallel 16 --ctx-size 262144 --threads 16`（`512/128`、`q8_0/q8_0`、FA on）。E3 实测（100 题盲 Dev、每臂单次）默认 CPU 采样链下 `np=16` 相对 `np=1` 有效 QPS 仅 Off 1.22× / High 1.66×，单题 p95 延迟 **478.9 s / 549.5 s**，GPU 平均利用率 25.4% / 19.6%；High 保持 95.31% 原样一致率与 88.31% 准确率，Off 原样一致率 84.34%、准确率 82.95%。默认 CPU 采样链下 **`np=64` 被禁止用于正式评测**（单槽 6.40 tok/s，12,288 token 最坏约 32 分钟，必撞 30 分钟请求超时）。`--backend-sampling` 为显式可选实验项（Off 4.33× / High 6.17× 有效 QPS，但 Off 原样一致率 79.27%、共同准确率 -3.66pp），`experimental_not_approved`，不设为正式默认。

| 模型 | Q4_K_M 权重估算 | 8GB | 16GB | 24GB | 48GB | 80GB | 请求超时建议 |
|---|---:|---|---|---|---|---|---:|
| Qwen3.5 0.8B | ~0.55 GiB | np=8 推荐 | np=8 推荐 | np=16 推荐 | np=16 推荐 | np=16 推荐 | 180 s |
| Qwen3.5 2B | ~1.22 GiB | np=4 推荐（np=8 条件） | np=8 推荐 | np=16 推荐 | np=16 推荐 | np=32 推荐 | 600 s |
| Qwen3.5 4B | ~2.5 GiB | np=1 可用 | np=4 推荐 | np=8 推荐 | np=12 推荐 | np=16 推荐 | 600 s |
| Qwen3.5 9B | ~5.6 GiB | **不推荐** | np=2 推荐 | np=4 推荐 | np=8 推荐 | np=12 推荐 | 600 s |
| Qwen3.5 27B | ~16.2 GiB | **不推荐** | **不推荐** | np=1 可用（np=2 需实测） | np=4 推荐 | np=8 推荐 | 900 s |

- **估算口径**：`estimated_peak_vram_gib` 仅估算 llama-server 进程占用（权重 + KV + 计算缓冲），非整卡总占用；桌面环境还需加系统/桌面空闲占用。实际值以 `nvidia-smi` 与启动日志中的 KV 行（如 `KV self size = ... MiB`）/ `props` 为准。
- **2B 实测参考**（RTX 4060 Laptop 8GB，含桌面空闲 ~2.4 GiB）：`np=1, ctx_total=32768` 峰值总占用约 3.9 GiB；`np=4, 16K/槽` 可用；`np=8` 需实测（预估总占用 4.7–5.0 GiB 左右）并留足余量。24GB 卡对应项目云端 2B 形状：`np=12–16, ctx_per_slot=16384`。
- **并发扩展**：小模型（0.8B/2B）常受 CPU/调度/显存带宽限制，`np=16` 不一定比 `np=8` 快；请用 dev 小样本或 `preflight` 做一次小规模对照后再确定正式档位，并**在所有对比档位保持 `ctx_per_slot`、`max_tokens`、采样与提示词一致**。
- **batch/ubatch**：默认 `512/128` 是安全基线。`1024/256`（或 24GB+ 的 `2048/512`）只有在同模型、同上下文、同采样的一次受控对照显示吞吐提升且无显存/异常回归后才采用；不要在对比的两轮之间更换。
- **27B / 大模型在 24GB**：优先保留 `ctx_per_slot=16384` 与 `max_tokens=12288`（两者共同满足 `n_ctx >= max_tokens + 4096`），先降 `parallel`（`np=1`），必要时才考虑更低量化；不要把 `ctx_per_slot` 压到 16384 以下。
- **请求超时**：`--timeout-ms` 按上表起步；High 模式长推导可能需要更久。`--server-start-timeout-ms` 用于等待 `/props`（9B/27B 建议 300–480 s）。超时不要用“重发同题”硬顶，先确认是服务慢、显存换页还是真卡死。
- **采样策略**：
  - **严格 Off vs High 单变量对照**：使用默认冻结 **Config B**（`temperature=1.0, top_p=0.95, top_k=20, min_p=0.0, presence_penalty=1.5`；`frequency_penalty=0, repeat_penalty=1, repeat_last_n=64` 为服务默认）。Off/High 只差 `enable_thinking`，其余参数与预算完全相同。**不要沿用旧的 baseline A（`temperature=0.2, presence_penalty=0`）跑 Qwen3.5**，它在 2B 实战中出现过填空复读。
  - **仅做 Off 单测**：可选 `--sampling official-off`（配置候选 O：`temperature=1.0, top_p=1.0, top_k=20, min_p=0, presence_penalty=2.0`），但**不要**把其结果与 Config B 的结果合并比较；开跑前定死并披露。
  - **调参只能在 dev/自建样本上做**，不得读 Test gold 或根据 Test 集表现改评分口径/恢复规则。

---

## 4. 兼容非思考模型（如 Qwen2.5-7B-Instruct）的适配注意事项

本框架的 `text-run` 每个请求都会显式发送 `chat_template_kwargs.enable_thinking`（Off=`false`）。非思考模型没有原生 ` thinking` 输出，适配时请遵守：

1. **只用 `--thinking off`，绝不传 `--thinking high`**。`run-qwen35-eval.mjs` 对 `qwen2.5-7b-instruct` 预设会强制只允许 `off`。
   开跑前先做 **2 题合成 preflight**（不读盲题/gold），确认当前 `llama-server` 在 `--jinja` 下能容忍（忽略）多余的 `chat_template_kwargs.enable_thinking=false` 字段，并且正文/工具调用正常返回：
   ```bash
   node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" preflight \
     --preset qwen2.5-7b-instruct --gpu 24 --thinking off --preflight-count 2 --preflight-max-tokens 512 \
     --model-file "$MODEL" --llama-server "$LLAMA_SERVER" --runs-dir "$RUNS"
   ```
   如果服务对该字段报 400/模板错误，或正文/工具输出异常：换用兼容的 llama.cpp 构建或模板后重跑 preflight，不要绕过校验。
2. **采样参数不要照搬 Qwen3.5 的强防复读配置**。建议用 `temperature=0.2~0.7`、`top_p=0.8~0.95`、`presence_penalty=0`（预设 `non_thinking` 示例为 `temperature=0.7, top_p=0.8, top_k=20, min_p=0, presence_penalty=0`；`top_k=20, min_p=0`）。以模型官方卡为准，一旦选定就在所有对比轮次保持一致，且不要与 Qwen3.5 的 Config B 数值直接比较。
3. **预算与显存**：Qwen2.5-7B-Instruct `Q4_K_M` 权重约 **4.7 GB**；建议 `max_tokens=4096`、`n_ctx_slot=8192`（恰好满足 `n_ctx >= max_tokens + 4096 = 8192`）。8GB 显卡建议 `np=1~2`；24GB 显卡可提高并发（预设起点 `np=4`，实测后调整）。
4. **上下文窗口要求**：**仅推荐 32K+ 上下文的通用版 `Qwen2.5-7B-Instruct`**。**不推荐仅 4K 上下文的 `Qwen2.5-Math-7B-Instruct`**：即使 `max_tokens=1` 也要求 `n_ctx >= 1 + 4096 = 4097`，4K 上下文必然触发客户端硬校验失败；预设中已将其标记为 `supported: false`。

非思考模型命令示例（Managed 模式，运行器自动起停自有 `llama-server`）：
```bash
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" run \
  --preset qwen2.5-7b-instruct --gpu 24 --thinking off --split test \
  --blind "$RUNS/data/blind/test_blind.json" \
  --model-file "$RUNS/models/Qwen2.5-7B-Instruct-Q4_K_M.gguf" \
  --llama-server "$LLAMA_SERVER" \
  --runs-dir "$RUNS" --run-id qwen25-7b-off-test10k
```

---

## 5. 从官方题库安全拆盲 / 金标

`split-dataset.mjs` 输入 JSON 数组（UTF-8），每题至少包含：
`id, school_stage, grade, subject, question_type, question, choices, answers`，可选 `answer_text`（字符串、字符串数组或 `null`，只原样写入离线 gold，绝不进入 blind）。
- `question_type` 只允许 `single_choice` / `multiple_choice` / `fill_blank`；
- 选择题 `choices` 键必须是单个大写 ASCII 字母（至少 2 个选项）；`answers` 必须是选项键（单选恰好 1 个，多选 ≥1 且不重复）；
- 填空题 `choices` 必须为 `{}`；`answers` 为按空位顺序的非空字符串数组；
- 输出 **blind 严格只含 7 个字段**（不会复制任何其他字段），**gold** 单独落盘；工具**不会向 stdout/stderr 打印任何答案值**；
- `--split test` 强制校验 10,000 题与 9,587/147/266 分布（与框架合同一致）；其他规模数据请用 `--split dev` 或 `--split train` 做小样本/调试。

```bash
node "$KIT/qwen35-eval-kit/scripts/split-dataset.mjs" \
  --source "$RUNS/source/official_test_with_answers.json" \
  --split test \
  --blind-out "$RUNS/data/blind/test_blind.json" \
  --gold-out "$RUNS/data/gold/test_gold.json"
```
PowerShell：
```powershell
node "$Kit\qwen35-eval-kit\scripts\split-dataset.mjs" `
  --source "$Runs\source\official_test_with_answers.json" `
  --split test `
  --blind-out "$Runs\data\blind\test_blind.json" `
  --gold-out "$Runs\data\gold\test_gold.json"
```
- 先加 `--dry-run` 可只校验并打印 blind/gold 的 SHA-256、字节数、题型分布（不写文件、不打印答案）。
- gold 只放在本地 `$RUNS/data/gold/`，**不要**放进 `$KIT`、不要提交 Git、不要传给 `run`/`preflight`/`llama-server`。
- `blind-out` 在 `--split test` 下可以直接交给正式评测；`gold` 只用于最后一步离线 `score`。

---

## 6. `/props` 校验（`check-props.mjs`）

`run-qwen35-eval.mjs` 会自动校验并生成 `server-props.json`；手工启动外部服务或单独排查时使用：

```bash
node "$KIT/qwen35-eval-kit/scripts/check-props.mjs" \
  --url http://127.0.0.1:19301 \
  --model-file "$MODEL" \
  --parallel 16 --max-tokens 12288 --ctx-per-slot 16384 \
  --out "$RUNS/server-props.json"
```
PowerShell：
```powershell
node "$Kit\qwen35-eval-kit\scripts\check-props.mjs" `
  --url http://127.0.0.1:19301 `
  --model-file $Model `
  --parallel 16 --max-tokens 12288 --ctx-per-slot 16384 `
  --out "$Runs\server-props.json"
```
校验项包括：
- 用框架自身的严格允许清单净化器校验 `/props`（未知字段/答案型字段/畸形嵌套一律拒绝）；
- `model_path` 基名与 `--model-file` 一致、`model_alias` 非空、`build_info` 非空（若传 `--backend-build` 则必须一致）；
- `modalities.vision === false`；
- `total_slots` 为正整数，且等于 `--parallel`（传入时）；
- `default_generation_settings.n_ctx >= max_tokens + 4096`，且等于 `--ctx-per-slot`（传入时）；
- `chat_template` 非空，输出 `chat_template_sha256` 与 `stable_identity_sha256`（后者排除动态 `media_marker` 等不稳定字段）；
- 成功时把校验通过的 `/props` 写入 `--out`（默认 `server-props.json`，Windows 当前目录），供 `text-run --server-props` / external 模式使用；失败退出码 1 且不写文件。

输出 JSON 中可读到 `observed.model_file`、`observed.build_info`、`observed.total_slots`、`observed.n_ctx`、`observed.chat_template_sha256`、`observed.stable_identity_sha256`、`observed.default_sampling` 等。

---

## 7. 小样本摸底（合成 preflight / dev 样张）

### 7.1 合成 `preflight`（不读 blind / gold）

启动自有 `llama-server`（或 external 模式）并发 2 条**内置合成数学提示**，自动校验 `/props`，确认 HTTP 200、合法 usage、非 `length` 截断、可见正文/合法 `submit_answer` 工具调用（High 模式还要求出现非空 `reasoning_content`）。随后停服并把报告写到 `$RUNS/<run-id>/analysis/preflight.json`。**注意：当前 preflight 仍是非流式 + 工具探针，不是 v2 SSE 端到端验证**；v2 流式采集、双超时和 Phase B shadow 由正式 `text-run` 验证，最终选档请结合 E3 六卷实机对照（`e3-20261219T075728Z`，实测摘要见 §1.3 与 `configs/qwen35_family_presets.json` 的 `e3_measured`）。

```bash
# Qwen3.5 2B Thinking Off
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" preflight \
  --preset qwen3.5-2b --gpu 24 --thinking off --preflight-count 2 \
  --model-file "$MODEL" --llama-server "$LLAMA_SERVER" --runs-dir "$RUNS" --run-id preflight-2b-off

# Qwen3.5 2B Thinking High（要求至少一条响应有分离思考证据）
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" preflight \
  --preset qwen3.5-2b --gpu 24 --thinking high --preflight-count 2 \
  --model-file "$MODEL" --llama-server "$LLAMA_SERVER" --runs-dir "$RUNS" --run-id preflight-2b-high
```
`--gpu` 省略时运行器用 `nvidia-smi` 自动选最接近的预设档（8/16/24/48/80）；仍建议显式指定并核对输出中的 `gpu.vram_profile`、`gpu.estimated_peak_vram_gib`、`server.parallel`。

### 7.2 dev 小样本摸底

若需观察真实题型的输出长度/吞吐/格式恢复，请使用独立 dev 数据（`split-dataset.mjs --split dev` 或 `--split train`），用 `run` 的 `--split dev` 跑，不要用正式 Test 题测速或调参：
```bash
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" run \
  --preset qwen3.5-2b --gpu 24 --thinking off --split dev \
  --blind "$RUNS/data/blind/dev_blind.json" \
  --model-file "$MODEL" --llama-server "$LLAMA_SERVER" \
  --runs-dir "$RUNS" --run-id dev-smoke-2b-off
```
dev 样本跑完后可离线 `score --gold <dev_gold.json>` 看格式/异常分布（仍不得据此改评分口径）。用每一题平均耗时估算全量时间时，请按“单题平均 × 10,000 ÷ 有效并发 + 开销”给区间，不要当作保证。

---

## 8. 正式 `text-run`（Off & High）

### 8.1 推荐：用 `run-qwen35-eval.mjs`（自动起停服务 + 校验 + 封卷）

```bash
# Qwen3.5 2B Thinking Off（Linux）
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" run \
  --preset qwen3.5-2b --gpu 24 --thinking off --split test \
  --blind "$RUNS/data/blind/test_blind.json" \
  --model-file "$RUNS/models/Qwen3.5-2B-Q4_K_M.gguf" \
  --llama-server "$LLAMA_SERVER" \
  --runs-dir "$RUNS" --run-id qwen35-2b-off-test10k

# Qwen3.5 2B Thinking High（其余参数、盲题、预算与 Off 完全相同，仅 --thinking high）
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" run \
  --preset qwen3.5-2b --gpu 24 --thinking high --split test \
  --blind "$RUNS/data/blind/test_blind.json" \
  --model-file "$RUNS/models/Qwen3.5-2B-Q4_K_M.gguf" \
  --llama-server "$LLAMA_SERVER" \
  --runs-dir "$RUNS" --run-id qwen35-2b-high-test10k
```
PowerShell（以 `off` 为例，把 `$Kit`/`$Runs`/`$Model`/`$LlamaServer` 设为你的实际路径）：
```powershell
node "$Kit\qwen35-eval-kit\scripts\run-qwen35-eval.mjs" run `
  --preset qwen3.5-2b --gpu 24 --thinking off --split test `
  --blind "$Runs\data\blind\test_blind.json" `
  --model-file $Model `
  --llama-server $LlamaServer `
  --runs-dir $Runs --run-id qwen35-2b-off-test10k
```
运行器自动完成：
1. 计算 `--model-file` 的真实 SHA-256 与字节数；校验 blind 文件结构与指纹；
2. 按预设/`--gpu` 解析 `parallel / ctx_per_slot / ctx_total / batch / ubatch / timeout / sampling`，生成 `llama-server` 参数（永远不带 `--mmproj`）；
3. 独占端口启动自有 `llama-server`，轮询 `/props` 并用 `check-props` 同源校验，写入 `server/props.json` 与 `server/server-props.json`；
4. 启动 `text-run`（自动附加 `--no-shuffle --split ... --expected-dataset-sha256 ... --model-file/--expected-model-sha256 ... --server-props ... --backend-build <真实 build_info>`）；所有输出写入 `$RUNS/<run-id>/`；
5. 正常结束后停服（写 `server/stop.json` 并等待端口释放），自动 `seal-run --receipt-out $RUNS/<run-id>/receipt/seal-receipt.json`，并用 `verify-seal-receipt.mjs` 独立复核；
6. 最后打印 JSON 摘要：`run_dir`、`seal_sha256`、`receipt_path`、`receipt_sha256`、`server_stopped:true`。

**目录布局**：
```text
$RUNS/<run-id>/
  orchestrator/plan.json
  server/{launch.json,owner.json,props.json,server-props.json,stdout.log,stderr.log,stop.json}
  client/run-<run-id>/{protocol.json,blind-source.json,snapshot.json,events.jsonl,terminals.json,timing.json,seal.json,seal.sha256}
  logs/{client.stdout.log,client.stderr.log}
  analysis/{props-validation.json,preflight.json?}
  receipt/seal-receipt.json
```
`--runs-dir` 默认是 `<KIT>/../qwen35-runs`（在仓库/独立包之外），避免污染 Git 工作树。**不要把 `$RUNS` 放进 `$KIT` 的 Git 仓库里。**

### 8.1b v2 流式协议（显式 opt-in；v1 默认不变）

```bash
# Qwen3.5 2B Thinking Off，v2 流式采集协议（B 保持 shadow）
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" run \
  --preset qwen3.5-2b --gpu 24 --thinking off --split test \
  --collection-protocol text-collect-v2 --phase-b-mode shadow --idle-timeout-ms 15000 \
  --blind "$RUNS/data/blind/test_blind.json" \
  --model-file "$RUNS/models/Qwen3.5-2B-Q4_K_M.gguf" \
  --llama-server "$LLAMA_SERVER" \
  --runs-dir "$RUNS" --run-id qwen35-2b-off-v2-test10k
```
PowerShell 示例（High，把 v2 选项与 `--thinking` 一起显式写出）：
```powershell
node "$Kit\qwen35-eval-kit\scripts\run-qwen35-eval.mjs" run `
  --preset qwen3.5-2b --gpu 24 --thinking high --split test `
  --collection-protocol text-collect-v2 --phase-b-mode shadow --idle-timeout-ms 15000 `
  --blind "$Runs\data\blind\test_blind.json" `
  --model-file $Model --llama-server $LlamaServer `
  --runs-dir $Runs --run-id qwen35-2b-high-v2-test10k
```
- `--collection-protocol text-collect-v2` 显式选择 v2（`text-run-v3` / `text-free-v3` / `text-recover-v11` / `text-stream-v1`；历史 E2/E3 实机锁定 `text-recover-v10` 仍只读兼容）；省略或 `text-collect-v1` 保持 v1 默认，v1 下传入 `--phase-b-mode` / `--idle-timeout-ms` 会被拒绝。运行器始终显式向 `text-run` 传 `--collection-protocol`，因此已有 v2 封卷无法被 v1 计划误续跑。
- `--phase-b-mode shadow|off`（默认 `shadow`，本 kit 拒绝 `active`）；`--idle-timeout-ms` 默认 15000，且不得大于 `--timeout-ms`。
- 4090 D 24GB 下 `qwen3.5-2b` 的 24GB profile 自动解析为 `--parallel 16 --ctx-size 262144 --threads 16 --batch-size 512 --ubatch-size 128 --cache-type-k q8_0 --cache-type-v q8_0 --flash-attn on`；如需调整线程仅用 `--threads` 显式覆盖，并在对比轮次保持一致。
- v2 会生成 `text-seal-v2` 与 `text-seal-receipt-v2`，`verify-seal-receipt.mjs` / `score` / `compare-predictions` 自动识别封卷版本；续跑时协议族、`--phase-b-mode`、`--idle-timeout-ms`、`--threads` 与保存计划不一致会直接拒绝；已有客户端目录但缺失保存计划时，运行器在启动服务前直接拒绝续跑，绝不重建新计划。
- `--backend-sampling` 仅为显式可选实验项（E3 实测已回填 `e3_measured`，状态仍为 `experimental_not_approved`）：不是默认启动参数，未经重复配对验证与终审判定不要加入正式运行命令，也不要与默认档结果混比。

### 8.2 断点续跑

- 中断（Ctrl+C、SSH 断开、进程被杀、服务异常）后：**重新执行完全相同的命令**（相同 `--run-id`、`--runs-dir`、模型、盲题、`--parallel`、`--ctx-per-slot`、采样、`--max-tokens`、超时等）。运行器检测到已有 `client/run-<run-id>` 会自动附加 `--resume`，只调度未终结题；已终态题（含异常）不重发，每题 3 次请求预算不重置。
- 续跑时 `llama-server` 可以冷重启：`/props` 的 `media_marker` 变化不影响稳定身份哈希；但模型/别名/槽位/上下文/模板/采样默认或 `backend_build` 改变会被拒绝。种子与协议严格绑定。
- 已封卷的 run 再次执行相同 `run` 命令时，运行器会核对当前计划（模型、模式、数据集、采样与并发等参数）与保存的计划及 `seal.json` 一致，并执行 `verify-seal-receipt.mjs` 且检查退出码：只有完全一致且验签通过才报告 `already_sealed` 并退出 0；计划不符、收据/封卷损坏或缺失一律非零失败，不会重复推理也不会返回假成功。
- 查看状态：`run-qwen35-eval.mjs status --runs-dir "$RUNS" --run-id <id>`。
- 手工停自有服务：`run-qwen35-eval.mjs stop-server --runs-dir "$RUNS" --run-id <id>`（会核对 `owner.json` 的 PID、命令行与端口，拒绝误杀；只有确认原客户端已退出且自有服务仍占端口时才停）。**SSH 断线时不要直接杀服务**：先确认客户端是否仍在运行。

### 8.3 直接调用 CLI（不走运行器时）

等价的长命令（Linux；需已完成 `npm ci --ignore-scripts`；`check-props` 已生成 `$RUNS/server-props.json`）：
```bash
MODEL_SHA=$(sha256sum "$MODEL" | cut -d' ' -f1)
BLIND_SHA=$(sha256sum "$RUNS/data/blind/test_blind.json" | cut -d' ' -f1)
BUILD_INFO=$(node -e "const p=require(process.argv[1]); console.log(p.build_info)" "$RUNS/server-props.json")

node "$KIT/qwen35-eval-kit/scripts/text-cli-entry.mjs" text-run \
  --blind "$RUNS/data/blind/test_blind.json" --no-shuffle --split test \
  --expected-dataset-sha256 "$BLIND_SHA" \
  --model qwen3.5-2b --model-version "Qwen3.5-2B-Q4_K_M:$MODEL_SHA" \
  --model-file "$MODEL" --expected-model-sha256 "$MODEL_SHA" \
  --base-url http://127.0.0.1:19301/v1 --thinking off \
  --max-tokens 12288 --temperature 1.0 --top-p 0.95 --top-k 20 --min-p 0 --presence-penalty 1.5 \
  --output-dir "$RUNS/my-run/client" --run-id my-run --concurrency 16 \
  --timeout-ms 600000 --retry-backoff-ms 200 \
  --backend-build "$BUILD_INFO" --server-props "$RUNS/server-props.json"
```
续跑：在同一条命令末尾加 `--resume "$RUNS/my-run/client/run-my-run"`（所有参数必须与首轮一致）。封卷：`node "$KIT/qwen35-eval-kit/scripts/text-cli-entry.mjs" seal-run --run-dir "$RUNS/my-run/client/run-my-run" --receipt-out "$RUNS/my-run/receipt/seal-receipt.json"`。
若直接调用 CLI 且使用 v2，在上述 `text-run` 新跑/续跑命令中显式加 `--collection-protocol text-collect-v2 --phase-b-mode shadow --idle-timeout-ms 15000`（`--phase-b-mode` 只能是 `shadow` 或 `off`）；v1 不要传这三个参数。运行器在 v2 下会自动追加，无需手工加。
Windows 下不要依赖 bash 版 `packages/edubench/bin/edubench`；统一用 `node qwen35-eval-kit/scripts/text-cli-entry.mjs ...` 或运行器。

### 8.4 External 模式（你已自行启动 `llama-server`）

```bash
node "$KIT/qwen35-eval-kit/scripts/check-props.mjs" --url http://127.0.0.1:19301 \
  --model-file "$MODEL" --parallel 16 --max-tokens 12288 --ctx-per-slot 16384 \
  --out "$RUNS/server-props.json"

node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" run \
  --preset qwen3.5-2b --gpu 24 --thinking off --split test \
  --blind "$RUNS/data/blind/test_blind.json" \
  --model-file "$MODEL" \
  --base-url http://127.0.0.1:19301 --server-props "$RUNS/server-props.json" \
  --parallel 16 --runs-dir "$RUNS" --run-id qwen35-2b-off-external
```
External 模式下运行器不会启动/停止你的服务；它仍会校验 props 并自动封卷。

---

## 9. 封卷、收据与验证

- `run` 成功后会自动封卷并生成 `receipt/seal-receipt.json`。
- 手工封卷/复核已有 run：
  ```bash
  node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" seal --runs-dir "$RUNS" --run-id <run-id>
  node "$KIT/qwen35-eval-kit/scripts/verify-seal-receipt.mjs" \
    --run-dir "$RUNS/<run-id>/client/run-<run-id>" \
    --receipt "$RUNS/<run-id>/receipt/seal-receipt.json"
  ```
- `verify-seal-receipt.mjs` 只读校验 `seal.json` / `seal.sha256` 与外部收据，输出 `ok:true`、`seal_sha256`、`receipt_sha256`、`expected`/`terminal_count` 等；任何不一致退出 1。
- 封卷绑定盲题快照、协议/快照/事件/终态文件哈希、原始响应摘要、模型/模板/服务参数/后端构建与代码 commit。封卷后事件/终态文件不可再改；`score` 正式 `test` 必须已封卷。
- 传输或回传归档时同时带 `.sha256` sidecar；Windows 可用 `Get-FileHash -Algorithm SHA256 <file>`（不要把 `<...>` 当字面量，用你的实际路径）。

---

## 10. 离线评分与共同有效样本比较

`score` 只读本地 run 目录、本地 gold 与盲题，不联网、不启动模型、不修改证据。

```bash
# Linux：离线评分（gold 只在本地；Off/High 各评一次，再比较）
node "$KIT/qwen35-eval-kit/scripts/text-cli-entry.mjs" score \
  --run-dir "$RUNS/qwen35-2b-off-test10k/client/run-qwen35-2b-off-test10k" \
  --gold "$RUNS/data/gold/test_gold.json" \
  --out-dir "$RUNS/predictions"
node "$KIT/qwen35-eval-kit/scripts/text-cli-entry.mjs" score \
  --run-dir "$RUNS/qwen35-2b-high-test10k/client/run-qwen35-2b-high-test10k" \
  --gold "$RUNS/data/gold/test_gold.json" \
  --out-dir "$RUNS/predictions"

# 共同有效样本比较：使用精确的 Predictions 文件名，不要递归取第一条
node "$KIT/qwen35-eval-kit/scripts/text-cli-entry.mjs" compare-predictions \
  --base "$RUNS/predictions/Predictions_qwen3.5-2b_qwen35-2b-off-test10k.json" \
  --target "$RUNS/predictions/Predictions_qwen3.5-2b_qwen35-2b-high-test10k.json" \
  --blind "$RUNS/data/blind/test_blind.json" \
  --out "$RUNS/predictions/comparison.json"
```
PowerShell：
```powershell
node "$Kit\qwen35-eval-kit\scripts\text-cli-entry.mjs" score `
  --run-dir "$Runs\qwen35-2b-off-test10k\client\run-qwen35-2b-off-test10k" `
  --gold "$Runs\data\gold\test_gold.json" `
  --out-dir "$Runs\predictions"
node "$Kit\qwen35-eval-kit\scripts\text-cli-entry.mjs" score `
  --run-dir "$Runs\qwen35-2b-high-test10k\client\run-qwen35-2b-high-test10k" `
  --gold "$Runs\data\gold\test_gold.json" `
  --out-dir "$Runs\predictions"

node "$Kit\qwen35-eval-kit\scripts\text-cli-entry.mjs" compare-predictions `
  --base "$Runs\predictions\Predictions_qwen3.5-2b_qwen35-2b-off-test10k.json" `
  --target "$Runs\predictions\Predictions_qwen3.5-2b_qwen35-2b-high-test10k.json" `
  --blind "$Runs\data\blind\test_blind.json" `
  --out "$Runs\predictions\comparison.json"
```
- `score` 会生成 `Predictions_<model_id>_<run_id>.json` 与同目录 `ScoringAudit_<model_id>_<run_id>.json`（精确文件名以命令输出为准；`model_id` 取自运行时 `--model`）。`compare-predictions` 默认从 Predictions 同目录发现对应 ScoringAudit；如改名请用 `--base-audit` / `--target-audit` 显式指定。
- 正式 `test` 每份审计必须带非空 `seal_sha256`；比较要求两份审计同一 gold 指纹、同一盲题指纹、同一评分配置与协议版本。不同采样/不同提示/不同盲题的结果**不能**直接比较。
- `compare-predictions` 输出 Markdown 到 stdout，并可用 `--out` 写 JSON；比较的是“双方共同有效”的样本，同时给出共同样本量与各轮缺失数。
- 离线评分口径：单选准确率、多选集合完全匹配、填空规范化完全匹配（`fill-width-trim-v1`，`math.mode="off"`）；题型宏平均与总成绩按 `Predictions` 约定。

---

## 11. 2B 实战踩过的坑（已固化在框架/脚本中）

- **`enable_thinking` 必须逐请求透传**：框架通过 `chat_template_kwargs.enable_thinking` 控制 Off（`false`）/High（`true`），不依赖服务端默认。High 模式必须有分离的 `reasoning_content` 证据；不要只靠提示词里写“请思考”。
- **防复读要靠冻结采样 B + 恢复器**：Qwen3.5 用 `temperature=1.0, top_p=0.95, top_k=20, min_p=0, presence_penalty=1.5`；旧的 `temperature=0.2/presence_penalty=0` 在 2B 填空出现过大段复读。不要把 `presence_penalty` 改为负值或随意调大；一次运行内不要改采样。
- **动态 `media_marker`**：每次重启 `llama-server` 会变，但它已从稳定身份哈希中排除；仅 `media_marker` 变化可续跑，模板/别名/槽位/上下文/采样默认变化会被拒绝。不要让服务在重启后换了模板或 `--jinja` 状态。
- **`--mmproj` 与视觉字段**：纯文本评测必须 `modalities.vision=false`；传了 `--mmproj` 或视觉投影会直接触发校验失败/协议漂移。不要传。
- **软链文件大小**：Linux 下 `stat -Lc '%s' "$MODEL"`（`-L` 解引用）才能得到真实字节数；`sha256sum` 与运行器会自动跟随软链。Windows 请用真实文件路径或 `Get-FileHash`/`(Get-Item $Model).Length` 核对。
- **`--ctx-size` 与 `n_ctx`**：服务端 `--ctx-size` 是总上下文（`parallel × 每槽`），`/props` 的 `n_ctx` 是每槽；因此 `parallel` 增大时 `--ctx-size` 同比例增大。`n_ctx >= max_tokens + 4096` 是硬校验，不要把 16384 压小来塞并行。
- **越界/格式异常不是“模型不会答”**：基础提示词刻意不强制死板格式。v1 使用 `text-recover-v7` 先做 R1 确定性恢复（跨行标题、`最终答案：`/`FINAL_ANSWER:`、粗体、围栏、复述前缀、TeX 词素填空），必要时 R2 极短修复、R3 截断重推。v2 显式启用后使用 `text-free-v3` + `text-recover-v11`，恢复器只对模型原文中的完整结论做格式/包装提取与核验，不计算、不换算、不按 gold 改口径；冲突/弃答/撤销/截断前置拒收。不要手工“帮模型改答案”。
- **v1/v2 不得混用**：`--collection-protocol` 默认 `text-collect-v1`；v2 必须显式传 `text-collect-v2`。v2 的 `--phase-b-mode` 仅允许 `shadow|off`（默认 `shadow`），不要尝试 `active`；`--idle-timeout-ms` 默认 15000 且 ≤ `--timeout-ms`。续跑或重复已封卷计划的 run-id 时协议参数必须与保存计划一致，已封卷只做只读验签。
- **4090 D 24GB 并发与线程**：`--parallel 16 --ctx-size 262144 --threads 16` 为 E3 实测的**默认冻结形状**（非已证最优档）；默认 CPU 采样链下 `np=16` 相对 `np=1` 仅 Off 1.22× / High 1.66× 有效 QPS，p95 单题延迟 478.9 s / 549.5 s，GPU 平均利用率 25.4% / 19.6%；High 保持 95.31% 原样一致率与 88.31% 准确率，Off 原样一致率 84.34%、准确率 82.95%。`np=64` 实测单槽 6.40 tok/s、必撞 30 分钟超时，禁止用于正式默认。`--backend-sampling` 是显式可选实验项（E3：Off 4.33× / High 6.17× 有效 QPS、GPU 平均利用率 74.9% / 77.7%，但 Off 原样一致率 79.27%、共同准确率 -3.66pp），不设为默认，也不要私自开启后与默认档混比。
- **空输出/截断**：`finish_reason=length` 计入异常/diagnose，不会静默翻倍预算或重发第四次；正式预算 `max_tokens=12288` 保持不变。High 的思考会耗预算，请预留足够上下文与超时。
- **Windows 环境**：`packages/edubench/bin/edubench` 是 bash 启动器，Windows 请统一用 `node qwen35-eval-kit/scripts/text-cli-entry.mjs` 或 `run-qwen35-eval.mjs`；Windows 可能没有 `sha256sum`，用 `Get-FileHash -Algorithm SHA256`，PowerShell 示例不要使用尖括号占位。
- **Git 卫生**：正式 `test` 要求代码 commit + clean worktree；`node_modules` 已由 `pi-1.6.0/.gitignore` 忽略；`runs` 必须放在仓库外（默认 `../qwen35-runs`）。独立包内 `.git` 是快照，**不要删除**。不要提交模型、gold、日志或任何运行产物。**完整仓库克隆只在开发机使用；盲测机只放独立包**（上游历史含旧题库/答案数据）。
- **盲测/评分隔离**：`split-dataset.mjs` 只输出 7 字段 blind；`text-run`/`run`/`preflight` 不接受 `--gold`；评分只在最后离线进行。永远不要用 Test gold 调提示词、恢复规则或评分口径。
- **构建指纹**：`--backend-build` 必须等于 `/props build_info`；不同服务器/平台构建可能不同，由 `check-props`/运行器自动读取当前真实 `build_info`，不要照抄另一台主机的构建串。

---

## 12. 常见错误排查

| 现象/报错 | 原因 | 处理 |
|---|---|---|
| `test split must contain exactly 10000 questions` / `type count mismatch` | 数据不是正式 10,000 题分布，或用了 `--split test` 跑小样本 | 用正确官方 Test 切分；调试用 `--split dev` 或 `--split train` |
| `Formal test text-run requires a git code commit` / `requires a clean git worktree` | 删了 `.git`，或 `$KIT` 内有未提交修改/未跟踪文件（如 runs、logs） | 保留独立包 `.git`；把 runs 放 `--runs-dir` 仓库外；提交/还原跟踪文件改动 |
| `--ctx-per-slot ... is smaller than --max-tokens ... + reserve 4096` 或 `n_ctx ... must be >= --max-tokens + 4096` | 每槽上下文不足 | 提高 `--ctx-per-slot`/服务端 `--ctx-size`，或在所有对比轮次统一降低 `--max-tokens` |
| `modalities.vision` 不是 `false` / `--mmproj` | 传了视觉投影或视觉模型 | 去掉 `--mmproj`，用纯文本服务重启，重新 `check-props` |
| `total_slots_match: total_slots=... expected=...` | 服务端 `--parallel` 与客户端 `--parallel` 不一致 | 用同一 `--parallel` 重启服务，或让运行器托管启动 |
| `model_file_match: props model_file=... expected=...` | `/props model_path` 基名与 `--model-file` 不同 | 使用同名 GGUF 文件，或修正 `--model-file` 指向实际服务加载的文件（alias 不影响） |
| `chat_template` 缺失 / `chat_template_present` 失败 | 服务未启用 `--jinja` 或使用了非 llama.cpp 端点 | 确认 `--jinja` 与真实 llama.cpp `/props` |
| `backend build changed (saved=... current=...)` | 续跑时换了 llama-server 构建 | 用原构建续跑；确需更换则新开 run-id，不要混续 |
| `--phase-b-mode and --idle-timeout-ms require --collection-protocol text-collect-v2` | 在默认 v1 下传了 v2 专属参数 | 显式加 `--collection-protocol text-collect-v2`，或去掉 v2 参数保持 v1 |
| `--phase-b-mode must be shadow or off` | 传了 `active` 或其他值 | 本 kit 只允许 `shadow`（默认）或 `off` |
| `--idle-timeout-ms ... cannot exceed --timeout-ms` | 空闲超时大于单请求总超时 | 调低 `--idle-timeout-ms` 或提高 `--timeout-ms`（按预设与实测） |
| `cannot ... with a different plan: collection_protocol / protocol.* / server.threads` | 续跑或重复运行改变了协议族、Phase B 模式、空闲超时或线程数 | 使用原参数；v1/v2 不跨版续跑，确需变更则新开 run-id |
| `port ... is already in use` | 旧的自有服务未停/端口冲突 | 确认客户端已退出后 `stop-server --run-id <id>`，或换 `--port`；不要杀无关进程 |
| `Cannot find module 'proper-lockfile'` / 导入失败 | 未安装依赖 | 在 `<KIT>/pi-1.6.0` 执行 `npm ci --ignore-scripts` |
| `preset ... only supports --thinking off` | 对非思考模型传了 `--thinking high` | 改 `--thinking off`；重跑 2 题 preflight 验证兼容 |
| `seal-run failed` / `TextRunFatalError` | 服务报错、4xx、损坏日志或未完成题 | 查看 `logs/` 与 `client/.../events.jsonl`；修复服务后用相同命令/run-id 续跑；不要篡改证据 |

---

## 13. 独立包构建与自检（维护者）

- 维护者在 `EduBenchmark_26` 仓库的 `feat/text-eval-v2` 分支上修改并提交后，在仓库根目录执行：
  ```bash
  node qwen35-eval-kit/scripts/package-env-kit.mjs --out-dir "$OUT_DIR" --force
  ```
  输出 `edubench-qwen35-eval-kit-<source-commit-12>.tar.gz`、同名 `.sha256` 与一份 `AGENT_DELIVERY_README.md`。
- 打包脚本只取**严格白名单**：
  - `pi-1.6.0/packages/edubench/**`（旧文档 `pi-1.6.0/packages/edubench/docs/text-blind-evaluation.md` 因含本机绝对路径和旧版采样/完整 CLI 示例，已从独立包白名单排除，仅保留在开发仓库）、workspace `package.json`/`package-lock.json`、构建/检查配置与必要 `.gitignore`/`.gitattributes`；
  - `qwen35-eval-kit/**`；
  - 必须排除 `EduBench_Math.zip*`、`smoke-16*`、`data/gold`、`data/blind/test_blind.json`、`*.gguf`、`node_modules/`、`logs/`、`runs/`、`export/`、`dist/`、`evidence/`、`edubench-env/`、`HISTORY-RECONSTRUCTION.md`、`*.tar.gz`/`*.zip`、`.git/`（源仓库的）等；
  - 所有文本统一 LF；超过 5 MiB 或非 UTF-8/二进制直接拒绝；
  - 打包前仓库工作树必须干净；打包后在临时 staging 内自建单提交 git 快照、写 `MANIFEST.json`（含文件清单/SHA-256/版本/模型列表/排除规则/白名单统计）、跑 `node --check` 与 `selftest.mjs`。
- 解包验证建议：
  ```bash
  sha256sum -c edubench-qwen35-eval-kit-<shortsha>.tar.gz.sha256
  tar -xzf edubench-qwen35-eval-kit-<shortsha>.tar.gz
  cd edubench-qwen35-eval-kit-<shortsha>
  node qwen35-eval-kit/scripts/selftest.mjs
  cd pi-1.6.0 && npm ci --ignore-scripts
  node node_modules/vitest/dist/cli.js --run packages/edubench/test/domain.test.ts packages/edubench/test/metrics.test.ts packages/edubench/test/text-blind.test.ts packages/edubench/test/text-recovery.test.ts packages/edubench/test/text-scoring.test.ts packages/edubench/test/text-run.test.ts packages/edubench/test/text-cli.test.ts packages/edubench/test/text-phase2e.test.ts packages/edubench/test/text-phase2f.test.ts packages/edubench/test/text-phase2g.test.ts packages/edubench/test/text-phase2g2.test.ts packages/edubench/test/text-phase3a.test.ts packages/edubench/test/text-phase3b.test.ts packages/edubench/test/text-v2.test.ts
  ```
  （vitest 命令在解包目录的 `pi-1.6.0/` 内运行；如只验证脚本，可先跑 `selftest.mjs`，它不读真实数据、gold 或模型。）

---

## 14. 快速命令速查

```bash
# 变量（Linux）
KIT=/path/to/EduBenchmark_26          # 或解包后的 edubench-qwen35-eval-kit-<sha>
RUNS=/path/to/qwen35-runs             # 必须在仓库之外
MODEL="$RUNS/models/Qwen3.5-2B-Q4_K_M.gguf"
LLAMA_SERVER=/path/to/llama-server
GOLD="$RUNS/data/gold/test_gold.json"

# 0) 安装依赖（只需一次）
(cd "$KIT/pi-1.6.0" && npm ci --ignore-scripts)

# 1) 自测（合成，无 gold）
node "$KIT/qwen35-eval-kit/scripts/selftest.mjs"

# 2) 拆盲/金标
node "$KIT/qwen35-eval-kit/scripts/split-dataset.mjs" --source "$RUNS/source/official_test_with_answers.json" \
  --split test --blind-out "$RUNS/data/blind/test_blind.json" --gold-out "$GOLD"

# 3) 合成预检（不读 blind/gold）
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" preflight --preset qwen3.5-2b --gpu 24 --thinking off \
  --model-file "$MODEL" --llama-server "$LLAMA_SERVER" --runs-dir "$RUNS" --run-id preflight-2b-off

# 4) 正式 Off / High（同盲题、同参数，仅 --thinking 不同）
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" run --preset qwen3.5-2b --gpu 24 --thinking off --split test \
  --blind "$RUNS/data/blind/test_blind.json" --model-file "$MODEL" --llama-server "$LLAMA_SERVER" \
  --runs-dir "$RUNS" --run-id qwen35-2b-off-test10k
node "$KIT/qwen35-eval-kit/scripts/run-qwen35-eval.mjs" run --preset qwen3.5-2b --gpu 24 --thinking high --split test \
  --blind "$RUNS/data/blind/test_blind.json" --model-file "$MODEL" --llama-server "$LLAMA_SERVER" \
  --runs-dir "$RUNS" --run-id qwen35-2b-high-test10k

# 5) 封卷收据复核（Off / High 各一次）
node "$KIT/qwen35-eval-kit/scripts/verify-seal-receipt.mjs" \
  --run-dir "$RUNS/qwen35-2b-off-test10k/client/run-qwen35-2b-off-test10k" \
  --receipt "$RUNS/qwen35-2b-off-test10k/receipt/seal-receipt.json"
node "$KIT/qwen35-eval-kit/scripts/verify-seal-receipt.mjs" \
  --run-dir "$RUNS/qwen35-2b-high-test10k/client/run-qwen35-2b-high-test10k" \
  --receipt "$RUNS/qwen35-2b-high-test10k/receipt/seal-receipt.json"

# 6) 离线评分（Off / High 各一次，gold 只在本地）+ 共同有效样本比较
node "$KIT/qwen35-eval-kit/scripts/text-cli-entry.mjs" score \
  --run-dir "$RUNS/qwen35-2b-off-test10k/client/run-qwen35-2b-off-test10k" --gold "$GOLD" --out-dir "$RUNS/predictions"
node "$KIT/qwen35-eval-kit/scripts/text-cli-entry.mjs" score \
  --run-dir "$RUNS/qwen35-2b-high-test10k/client/run-qwen35-2b-high-test10k" --gold "$GOLD" --out-dir "$RUNS/predictions"
node "$KIT/qwen35-eval-kit/scripts/text-cli-entry.mjs" compare-predictions \
  --base "$RUNS/predictions/Predictions_qwen3.5-2b_qwen35-2b-off-test10k.json" \
  --target "$RUNS/predictions/Predictions_qwen3.5-2b_qwen35-2b-high-test10k.json" \
  --blind "$RUNS/data/blind/test_blind.json" --out "$RUNS/predictions/comparison.json"
```

PowerShell 对应只需把 `node "$KIT/..."` 换成 `node "$Kit\..."` 并把路径用反引号 `\`` 续行；预检、运行、封卷、评分子命令与参数完全一致。运行前先执行一次 `selftest.mjs` 确认环境与脚本完整。
