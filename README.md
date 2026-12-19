# EduBenchmark_26

## 期末文字题库评测

[组员运行指南](qwen35-eval-kit/AGENT_DELIVERY_README.md) · [变更与验证记录](qwen35-eval-kit/CHANGE_REPORT.md)

统一入口为 `node qwen35-eval-kit/scripts/run-qwen35-eval.mjs`。它支持托管 llama.cpp 和外部兼容服务，固定 no-shuffle，默认使用 `text-collect-v2`、`text-recover-v15` 和经原文核验的 Active 转录。先在盲 Dev 上选择并发，再为每个支持的模式使用独立 run ID。评分在封卷后离线进行。

完整仓库包含历史题库和评分键。盲评机使用白名单独立包，权重、运行产物和离线评分键放在包外。

## 历史数学评测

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
