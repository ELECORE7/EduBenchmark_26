# EduBenchmark_26

> **Qwen3.5 全家族（0.8B / 2B / 4B / 9B / 27B）评测环境交付入口（给其他组员 / AI Agent）**：请先阅读 [`qwen35-eval-kit/AGENT_DELIVERY_README.md`](qwen35-eval-kit/AGENT_DELIVERY_README.md)，其中包含多尺寸预设、非思考模型兼容说明（如 Qwen2.5-7B-Instruct）、盲题/金标拆分、`/props` 校验、preflight、正式 Off/High 评测、断点续跑、封卷与离线评分完整命令。脚本与配置位于 [`qwen35-eval-kit/`](qwen35-eval-kit/)，对应开发与交付分支为 `feat/text-eval-v2`。kit 默认保持 v1 协议（`text-run-v2` / `text-prompt-v3` / `text-recover-v7`）；显式传 `--collection-protocol text-collect-v2` 可启用 v2 流式协议（`text-run-v3` / `text-free-v3` / `text-recover-v11` / `text-stream-v1`，Phase B 默认 `shadow`，本 kit 不开放 `active`；历史 E2/E3 实机锁定 `text-recover-v10`，其只读兼容函数保留用于复现）。RTX 4090 D 24GB 的 Qwen3.5-2B `--parallel 16 --ctx-size 262144 --threads 16`（512/128、q8_0/q8_0、FA on）是 **E3 实测的默认冻结形状**（100 题盲 Dev、每臂单次，会话 `e3-20261219T075728Z`），不是已证最优档：默认 CPU 采样链下 `np=16` 相对 `np=1` 有效 QPS 仅 Off 1.22× / High 1.66×，单题 p95 延迟 478.9 s / 549.5 s，GPU 平均利用率 25.4% / 19.6%（High 保持 95.31% 原样一致率与 88.31% 准确率，Off 原样一致率 84.34%、准确率 82.95%）。默认 CPU 采样链下禁止 `np=64`（实测 6.40 tok/s，必撞 30 分钟超时）；`--backend-sampling` 为显式可选实验项（E3：Off 4.33× / High 6.17× 有效 QPS、GPU 平均利用率 74.9% / 77.7%，但 Off 原样一致率 79.27%、共同准确率 -3.66pp），不设为正式默认，预设 `e3_measured` 已回填。preflight 为内置合成提示的非流式 + 工具探针，不是 v2 SSE 端到端验证。

高考数学选择题评测环境的完整快照：题库、定制版 Pi 执行框架、以及在 Colab L4 上跑完的三组评测的配置与记录。

## 仓库内容

| 路径 | 内容 |
| --- | --- |
| `EduBench_Math.zip` | 高考数学题库（1993 题）与评分键，附 `.sha256` |
| `pi-1.6.0/` | 定制版 Pi 源码（monorepo `pi-monorepo`，全部包版本 1.6.0），含自研 `packages/edubench` |
| `edubench-env/` | 评测环境：模型配置、适配补丁、监控与续跑脚本、部署记录、指标汇总；含 2026-11-27 smoke-16 本地循环的配置、脚本与报告 |

`pi-1.6.0/` 是上游 `earendil-works/pi` 1.6.0 的功能裁剪快照，**不做升级**：`packages/edubench` 与 `packages/ai` 的模型数据都是针对本项目的定制，跟随上游升级会破坏评测基线。

这个 checkout 的开发历史按证据时间重建后记录在 `main` 的提交里（2026-11-20 起），重建方法与局限见 [`HISTORY-RECONSTRUCTION.md`](HISTORY-RECONSTRUCTION.md)，旁证见 [`evidence/`](evidence/README.md)。

## 已完成的批次

题库固定为第一批 1993 题（`01_full`），两个模型各跑 thinking off，另加一组 thinking high。

| 批次 | 覆盖 | 总体准确率 | 格式遵循率 | 备注 |
| --- | --- | --- | --- | --- |
| SenseNova-Loop-9B, thinking off | 1993/1993 | 35.42% | 78.88% | SGLang + AWQ 4bit |
| Gemma 4 12B, thinking off | 1993/1993 | 52.58% | 52.89% | vLLM；合规样本内准确率 96.3% |
| SenseNova-Loop-9B, thinking high | 1993/1993 | 77.92% | 78.98% | 同一 1993 题 |

三组 run 的 `coverage.complete` 均为 `true`，无 error 试次。明细见 [`edubench-env/reports/`](edubench-env/reports/)。

## smoke-16 本地循环（2026-11-27）

`pi-1.6.0/packages/edubench` 已升级为「单试次最多三轮推理（一轮作答 + 两轮修复）」，并输出双轨合规指标（`formatComplianceRate`、`firstTurnComplianceRate`、`effectiveSubmissionRate`、`repairedCount`、`repairKinds`）。配套的 16 题探针集、四个模型的本地 llama.cpp 配置、运行脚本与结果见 [`edubench-env/reports/SMOKE_LOOP_REPORT.md`](edubench-env/reports/SMOKE_LOOP_REPORT.md)，脚本用法见 [`edubench-env/scripts/smoke/README.md`](edubench-env/scripts/smoke/README.md)。

| 模型 | 模式 | 覆盖 | 有效提交率 | 首轮合规率 | 准确率 | 门禁 |
| --- | --- | --- | ---: | ---: | ---: | --- |
| Qwen3.5-4B | off | 16/16 | 100% | 0% | 87.5% | PASS |
| Qwen3.5-4B | high | 16/16 | 100% | 6.3% | 100% | PASS |
| LFM3-VL-2B | off | 16/16 | 100% | 93.8% | 56.3% | PASS |
| LFM3-VL-2B | high | 16/16 | 100% | 31.3% | 81.3% | PASS |
| Qwen3.5-2B | off | 16/16 | 75.0% | 0% | 50.0% | FAIL |
| Qwen3.5-2B | high | 16/16 | 75.0% | 0% | 62.5% | FAIL |
| MiniCPM-V 4.7 1B | off | 16/16 | 81.3% | 0% | 18.8% | FAIL |
| MiniCPM-V 4.7 1B | high | 16/16 | 87.5% | 0% | 12.5% | FAIL |

四组失败的丢失试次做了补充判分（只接受模型自写的 `FINAL_ANSWER` 行，失败重测计 0）：2B off 50%→68.8%、2B high 62.5%→75.0%、MiniCPM off 18.8%→31.3%、MiniCPM high 12.5%→25.0%。明细见 [`edubench-env/reports/rescue-scoring.md`](edubench-env/reports/rescue-scoring.md)。

## 复现

前提：Node.js >= 22.19（实测 v22.23.2），Python 3.12+（校验脚本），一个支持 tool call 的 OpenAI 兼容推理端点。

```sh
cd pi-1.6.0
npm ci --ignore-scripts
npm run hydrate:model-data

unzip ../EduBench_Math.zip -d ../data

packages/edubench/bin/edubench validate \
  --dataset ../data/高考数学题库/questions.jsonl --out ../results/validation

packages/edubench/bin/edubench run \
  --dataset ../data/高考数学题库/questions.jsonl \
  --provider <provider> --model <model-id> --thinking off \
  --concurrency 4 --agent-dir ../edubench-env/config/agent-dirs/... \
  --out ../results
```

模型端点、采样参数和启动命令见 [`edubench-env/reports/deployment-manifest.json`](edubench-env/reports/deployment-manifest.json) 与 [`edubench-env/README.md`](edubench-env/README.md)。

## 已知偏差（已在报告中披露）

- Gemma 4 12B 在原始系统提示下会用纯文本写 `submit_answer(...)` 而不触发原生 `<|tool_call>` 协议，因此注入了仅允许工具调用的模板约束（`edubench-env/config/make_template.py`）。
- vLLM `gemma4` 解析器会把选项解析成 `"\"D\""`，用 `edubench-env/config/patch_parser2.py` 剥离多余引号。
- 两个模型的 `maxTokens` 不同（SenseNova 2048，Gemma 12288），跨模型比较的是各自最优配置下的结果，不是等预算对比。
- llama.cpp b11669 与 b12088 在 message `content` 为数组的请求（含图片，甚至纯文本数组）上忽略 `tool_choice: "required"`，图片题只能依赖模型自愿调用工具；这是 2B 与 MiniCPM 部分图片题没有提交的直接原因。
- LFM3-VL-2B 需要 b12088 运行时（b11669 报 `unknown model architecture: 'lfm3'`）；小模型上下文用 49152，Qwen3.5-4B 保持 32768。
- MiniCPM-V 4.7 1B 的工具调用能被解析，但参数常填选项原文；high 模式 `cotCharLength` 全为 0（思考通道未分离）。
