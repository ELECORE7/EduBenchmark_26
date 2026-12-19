# 历史文字题库盲评协议（text-collect-v1）

> 期末统一入口、流式预检、并发选档、续跑和评分请见[新版运行指南](../../../../qwen35-eval-kit/AGENT_DELIVERY_README.md)。此页保留旧版设计及历史验证记录。新建任务默认 v2，复现本页所有旧版 `text-run` 示例须显式加入 `--collection-protocol text-collect-v1`。

本包保留原有 Pi 选项题评测命令（`validate` / `run` / `report` / `compare`）作为旧功能回归路径；正式文字题库盲评使用新增的独立入口：

- `edubench text-run`：盲推理执行器（只读盲题，不读取 gold，不评分，不显示正确率）
- `edubench seal-run`：完成态封卷（绑定协议、盲题、事件日志、终态索引、原始响应摘要与代码/模型/模板/服务指纹）
- `edubench score`：无模型、无网络的独立离线评分与 Predictions 导出
- `edubench compare-predictions`：两份 Predictions 的共同有效样本比较（先核对两份 ScoringAudit）

合同冻结依据见工作区 `docs/phase1_spec_review.md` 与 `docs/phase1_predictions.schema.json`（`text-predictions-v1`、`fill-width-trim-v1`）。当前实现版本为 `text-run-v2`、`text-prompt-v3` 与 `text-recover-v7`：Phase 2F 将 `presence_penalty` 加入冻结解码协议，按题型生成 R0/R3 系统提示与 `submit_answer` 工具 schema（填空提示不含选项/字母指令），并从稳定服务身份哈希剔除动态 `media_marker`；Phase 2G 的 `text-recover-v4` 扩展可见 R1 格式恢复（成对粗体标记、`Final Answer:` 别名、清晰选择键句末标点、独立选择句、填空数字原词素数组、完整终答围栏）；Phase 2G-2 的 `text-recover-v5` 只收紧可见声明的可信性、冲突完整性与通道隔离（示例/撤回/弃答/跟尾空终答不再采信，裸 JSON 对象字段先合并再判冲突，连续终答区共同扫描标记/裸 JSON/围栏且与顺序无关，思考兜底保持旧冻结载荷语法并仅用别名否决冲突，R2 拒绝额外融合围栏冲突）；Phase 3A 的 `text-recover-v6` 在保持请求、提示、工具、预算、seed 与评分冻结不变的前提下，只扩展确定性 R1：支持末尾跨行标题、`最后一行输出` 复述前缀、`text`/单行围栏、粗体键与句末标点归一化、多选并列连接词、TeX 词素填空数组、标量方括号、散文选择/数组后缀、复述 JSON 句号，并拒绝非末尾标题、半成品 `$$`、内嵌句号散文行、非标准围栏、模糊连接词与示例/撤回/空标题；`extract-pointer-v1` 仅作为默认关闭的离线影子模块（不进入正式运行协议）。Phase 3B 的 `text-recover-v7` 只修复确定性 R1 的可信边界与冲突完整性：单 `#` 带载荷行不再当作 Markdown 标题（`# 最终答案：B` 注释行不采信），纯 `Final Decision`/`Correct Answer` 仅作清晰选择键声明，示例/撤回线索可跨过空包装标题，完整后缀声明扫描全部非围栏行并参与冲突，非末尾跨行标题的填空紧邻紧凑词元也参与冲突，单行围栏/独立末行键增加示例、撤回、未闭合围栏守卫；`extract-pointer-v1` 同时拒绝重复 `line` 键和非最后非空行的定位。请求、提示、工具、预算、seed、R2/R3/T 与评分口径均未改变。旧的 `text-run-v1`、`text-prompt-v1/v2`、`text-recover-v1/v2/v3/v4/v5/v6` 运行记录会被 `validateProtocol` 明确拒绝，不能以新逻辑续跑。

## 1. 盲测输入与 Gold 隔离

盲题输入严格只允许 7 个字段：`id, school_stage, grade, subject, question_type, question, choices`。选项键必须是单个大写 ASCII 字母（不写死 A–D，支持 E、Z 等），`answers`/`answer_text`/`__proto__`/`constructor`/`prototype` 等保留或原型键以及任何多字符/嵌套键直接拒绝；任何 `answers`、`answer_text`、未知字段、重复/缺失 ID、非法题型或选项结构都会直接报错退出，报错不回显题目/答案原文。`--split test` 额外强制：

- 恰好 10,000 条；单选 9,587、多选 147、填空 266；
- 必须通过 `--expected-dataset-sha256 <sha256>` 绑定正式盲题文件指纹（当前正式盲题字节 SHA-256 为 `3a2ff50eb1b8de82c2a52da4b919bbf0009293a3c77ba8e06ea15c7d198221a8`）；
- 开跑与续跑都必须提供 `--model-file <gguf> --expected-model-sha256 <sha256>`、`--server-props <props.json>` 与 `--backend-build <build>`，实际重算模型文件 SHA-256、模板/服务参数哈希并核对保存协议；
- 要求 Git 工作树干净且 `code_commit` 为 40 位提交号；服务 props 必须满足 `build_info === --backend-build`、`model_alias` 非空、`model_file` 与 `--model-file` 基名一致、`modalities.vision === false`、`total_slots >= --concurrency`、`default_generation_settings.n_ctx >= --max-tokens + 4096`，且包含 `model_path` 与 `chat_template`；任一项缺失/不符在创建 run 或发请求前拒绝。续跑额外核对当前代码提交与保存提交一致。
- `server_props_sha256` 是**稳定文本推理身份哈希**：只包含模型文件/别名/构建、模板、槽位、模态与完整生成默认参数（含 `presence_penalty`、`frequency_penalty`、`repeat_penalty`、`repeat_last_n` 等），明确排除随机 `media_marker` 及端点/UI/休眠/CORS 状态；`snapshot.json` 仍保留完整净化摘要作为原始证据，并在读回时按白名单与稳定哈希重新核对。同配置冷重启（仅 `media_marker` 变化）可续跑；模板/模型/采样默认/别名/槽位变化会被拒绝。
- 为兼容 Dev 压测编排器，非 `test` 运行未传 `--model-file/--expected-model-sha256` 时，可从 `--model-version` 末尾 `:<64位sha256>` 记录主机已核验的权重指纹（续跑时同样要求保存指纹与版本号内嵌指纹一致）；正式 `test` 永不使用该捷径，必须实际重算模型文件 SHA-256。

`text-run` 没有任何 gold 参数或路径；不计算 gold 哈希、不在线判分、不输出正确率，也不存在实时正确率界面。`score` 与 `compare-predictions` 只离线读取 scoring 配置、gold 与 Predictions JSON，不发起网络请求。

## 2. 命令示例

以下示例在 `pi-1.6.0/` 下执行（Windows 使用 `node --import ./packages/coding-agent/src/experimental/source-resolver.ts ./packages/edubench/src/cli.ts ...`，或直接使用 POSIX 启动器 `packages/edubench/bin/edubench`）：

```sh
# Thinking Off 正式盲评（先冻结模型、提示词、预算、评分规则；不得缩小范围）
# 模型路径通过环境变量 MODEL 传入（放在仓库外；不要把本机绝对路径写进脚本/文档）
packages/edubench/bin/edubench text-run \
  --blind ../data/blind/test_blind.json --no-shuffle --split test \
  --expected-dataset-sha256 3a2ff50eb1b8de82c2a52da4b919bbf0009293a3c77ba8e06ea15c7d198221a8 \
  --model qwen3.5-2b --model-version "Qwen3.5-2B-Q4_K_M:<gguf-sha256>" \
  --model-file "$MODEL" \
  --expected-model-sha256 <gguf-sha256> \
  --base-url http://127.0.0.1:19101/v1 --thinking off \
  --max-tokens 12288 --temperature 1.0 --top-p 0.95 --top-k 20 --min-p 0 \
  --presence-penalty 1.5 \
  --output-dir ../runs --concurrency 1 --timeout-ms 600000 --retry-backoff-ms 200 \
  --server-props ../runs/server-props.json --backend-build b11669-620d2225c
# 上例采样为冻结 Sampling B（防复读）：--temperature 1.0 --top-p 0.95 --top-k 20 --min-p 0 --presence-penalty 1.5。
# 历史采样 A（--temperature 0.2 --top-p 0.95 --top-k 40 --min-p 0.05 --presence-penalty 0）仅作历史示例保留，不得与冻结采样 B 的结果混比。

# Thinking High（仅 thinking 切换；其余冻结参数与 Off 一致）
packages/edubench/bin/edubench text-run ... --thinking high --output-dir ../runs

# 中断续跑（不重置每题 3 次物理请求预算，只调度未终结任务；身份与服务参数必须与保存协议一致）
packages/edubench/bin/edubench text-run --no-shuffle \
  --resume ../runs/run-<run_id> \
  --expected-dataset-sha256 3a2ff50eb1b8de82c2a52da4b919bbf0009293a3c77ba8e06ea15c7d198221a8 \
  --model-file <gguf> --expected-model-sha256 <gguf-sha256> \
  --server-props ../runs/server-props.json --backend-build b11669-620d2225c

# 终态封卷（必须在所有题项已终结并 flush 后执行；写入 seal.json 与 seal.sha256，并可在 run 外不可覆盖地保存签收收据）
packages/edubench/bin/edubench seal-run --run-dir ../runs/run-<run_id> \
  --receipt-out ../receipts/run-<run_id>.seal-receipt.json

# 独立离线评分与 Predictions 导出（无模型、无网络；正式 test 必须已封卷）
packages/edubench/bin/edubench score \
  --run-dir ../runs/run-<run_id> \
  --gold ../data/gold/test_gold.json \
  --out-dir ../predictions

# 共同有效样本比较（High − Off，输出 JSON 与 Markdown；自动发现同目录 ScoringAudit）
packages/edubench/bin/edubench compare-predictions \
  --base ../predictions/Predictions_<model>_<off_run_id>.json \
  --target ../predictions/Predictions_<model>_<high_run_id>.json \
  --blind ../data/blind/test_blind.json --out ../predictions/comparison.json
# 若文件名不是 Predictions_*.json，用 --base-audit / --target-audit 显式指定两份 ScoringAudit。
```

`text-run` 显式要求 `--no-shuffle`；未知选项（`--shuffle-seeds`、`--variant-pairs`、`--limit`、`--gold` 等）直接拒绝。`--presence-penalty` 为有限数且限定 `[0, 2]`，缺省 0，拒绝空串、NaN、越界，显式作为顶层 HTTP 数值写入 R0/R2/R3/T 每个请求并进入协议/请求哈希/Predictions 配置/续跑校验。`--api-key-env` 默认读取 `LLAMA_API_KEY`；密钥不进入日志、事件、快照或输出。`--server-props <json>` 只接受 llama.cpp `/props` 数组/字段白名单内的类型化结构：拒绝数组伪 props、未知/答案型/凭据字段、嵌套哨兵和非法类型，错误不回显值；在创建 run 目录或发送任何请求之前拒绝。`createTextRun` 只接受原始 `serverProps` 并统一净化，不接受绕过净化的预净化参数；写盘前核对协议中的稳定指纹与模板指纹，读回时重新校验快照白名单与稳定指纹。通过后只把净化摘要（如 `chat_template_sha256`、模型文件名、采样默认参数子集）写入 `snapshot.json`，不保存原始路径、原始模板、bos/eos 或 `generation_prompt`。

## 3. 运行时行为

### 3.1 请求与 Thinking 开关

- 直接 HTTP `POST {base_url}/chat/completions`，`stream: false`，禁用任何 SDK 隐式重试；
- 每个请求显式携带 `chat_template_kwargs.enable_thinking`：`off → false`，`high → true`；R0、R2、R3、T 重试全部保持同一模式；
- `max_tokens` 冻结，不因截断翻倍、不缩减、不关闭思考；`temperature/top_p/top_k/min_p/presence_penalty` 冻结并进入协议哈希；`presence_penalty` 始终作为顶层数值显式发送；
- 提示词与 `submit_answer` 工具 schema 按题型构造并分别进入 `prompt_sha256`/`tool_schema_sha256`：单选仅给单选项字母规则、多选给多选项字母规则、填空给按空位顺序的答案字符串规则；填空的 R0/R3 系统提示、工具描述与修复提示均不出现“选项/字母/选择”指令；
- `seed` 按 `sha256("sha256-id-v1:" + id)` 取前 4 字节无符号整数，同一题在 Off/High、修复、重推、传输重试中保持一致；
- 请求体（不含鉴权头）与完整响应对象（`content`、`reasoning_content`、`tool_calls`、`finish_reason`、`usage`、原始字段）逐次写入 `events.jsonl`。

### 3.2 分层恢复与兜底（`text-recover-v7`）

| 阶段 | 行为 |
|---|---|
| R0/R1 | 接受冻结提示词末行 `FINAL_ANSWER: [...]`、合法 JSON 数组/包装对象、`submit_answer({prediction:[...]})`（兼容 `selected_choices` 仅限选择题）。Phase 2G 的 v4 在可见正文新增严格行锚定的 `Final Answer:` 大小写/空格变体与成对 Markdown 粗体标记（`**最终答案：** 值`、`**最终答案**：值`，不支持嵌套/不成对/引用）；只在载荷恰为真实选择键或合法键列时剥离一个外部句末 `。`/`.`/`．`（绝不对填空去句号）；仅对独立整行选择句 `本题选 <键>`、`[因此[，]]正确答案是/为 <键>` 作声明并参与冲突检查，普通选项分析不当作提交；填空的明确标记/围栏/工具中 JSON 数组的数字元素按严格词法扫描保留原始拼写（`[18]→["18"]`、`[-0,1.00,2e-3,9007199254740993]` 不改写、不浮点化，布尔/null/对象/嵌套/混空拒绝；裸 `[18]` 与正文计算数组不扩收；R2 仍只接受字符串）；支持末尾完整两行融合围栏 ```` ```["A"]\n``` ```` 及标准无语言/`json` 终答围栏，拒绝伪语言、未闭合、跨块拼接、额外垃圾、示例/引用/撤回，多个终答块全部核对、互斥冲突。收集正文内全部显式声明（旧/新可见标记、粗体、选择句、完整 JSON、工具）并等价合并，有效＋坏声明/冲突/弃答拒绝，禁止只取最后声明；每个候选保留 `channel/line/span/wrapper/rules` 证据，JSON 对象先合并 `prediction`/`selected_choices` 字段再按跨度去重（冲突字段不再被同跨度吞掉）。连续终答区从末尾向前共同扫描可见标记、裸 JSON 与完整围栏块，围栏在标记前后或裸 JSON 混排均不影响冲突结论；带“示例/样例/引述/格式示例/草稿”等线索的前文不采信，推导中的计算数组在存在答题型 JSON 时忽略；确认语（`OK`/`已提交`）不当作单选答案；相邻的互斥裸 JSON 仍按冲突拒绝。可见声明若紧随“以下只是格式示例/例如：”等示例引导行，或后面出现撤回/否定/明确弃答独立句，则整体转为不可用的 `parse_error`（不进入 R2/R3，不与有效声明混合产出有效预测），正文中偶发的“例如”不会封杀正常终答。单选无歧义伪数组 `FINAL_ANSWER: [B]` 直接按 R1 接受；多选伪数组仍需 R2。正文/工具无声明时才允许 `reasoning_content` 兜底：必须最后一条非空行是唯一完整的原冻结标记、所有标记等价且无冲突、且整段推理不含示例/引用/撤回/更正/忽略等线索；兜底只按旧冻结载荷语法求值（不接受 v4/v5 的数字词素或句末标点扩展）；`Final Answer:`/粗体等新可见别名若在思考中出现且与冻结标记不一致会否决冲突，但绝不扩展为隐藏通道正向证据，且不得覆盖可见弃答或可见终答。定向宽窄+ASCII 大小写选项键匹配、compact 多键分词、唯一选项全文/`A. 文本` 匹配；显式单选字母标签优先于选项全文映射。填空在标记、JSON 或工具包装中给出 `["无法确定"]`（整值锚定弃答）统一判 `missing_prediction`，且不误伤 `不确定度` 等普通值。空标记：孤立空标记判 `missing_prediction`；伴随其他畸形可见内容（如占位符 `[答案]`）保留 `parse_error`；仅在后面存在真实提交时空标题行作为包装忽略（保留 2F 原有效终态），合法答案之后再追加空终答标记会判 `parse_error`/冲突而不再被吞掉。 |
| R2 | 可选、最多 1 次格式修复。R1 已可直接确定的完整值（如 `答案：A、C`、`答案：1/2`、`FINAL_ANSWER: ["A","C"]`、单选 `FINAL_ANSWER: [B]`）直接按 R1 接受，不再为“补格式”额外消耗请求；仅剩明确但缺合法包装的片段（如多选题伪数组 `FINAL_ANSWER: [A, C]`）进入 R2。先做基数/合法键检查：单选多键、未知键直接 `invalid_format`，不会进入 R2。只发送片段与目标格式，不带题目、选项或评分反馈；响应必须是工具调用或标记声明，并扫描所有标记/工具、额外裸 JSON 及额外融合围栏声明：全部必须等价且与原值、原顺序机械一致，多处互相矛盾、裸 JSON/围栏与标记冲突、无标记/工具的裸 JSON 或改值/增删/改序一律拒绝。 |
| R3 | 最多 1 次重推理。仅在先收全候选并排除实质作答、明确弃答、歧义、冲突和格式错误后，确认输出技术截断（未闭合声明/无完整终答的 `length`）或 `finish_reason=tool_calls` 且缺失调用、无任何可提交内容时触发；发送原盲题与冻结兜底提示，保持同模式、同预算、同采样与同 seed；R3 后只再走 R1，不递归。答错、明确弃答、冲突、单选多键、越界键、截断前已有完整终答绝不触发 R3。填空裸值先排除弃答、工具确认语、推导提示和截断散文，不把任意短单行当答案。 |
| T | 仅传输/限流/5xx/408/(200 坏响应包) 触发同参数同 seed 退避重试；3xx 不跟随重定向，按配置故障处理；4xx 即使读取错误体失败也保持致命错误并中止整批，不记为模型异常。全题硬上限 3 次物理请求（R0、R2、R3、T 共用）；续跑不重置预算。 |

`text-recover-v6/v7` 的增量全部位于可见 R1 的确定性解析，且不改变上述 R2/R3/T 触发条件或任何请求体：

- 末尾跨行标题（`**最终答案：**`、`**答案：**`、`### 最终答案`、`## 答案` 等）仅在跳空后的唯一载荷行是最后非空行时合并；非末尾标题只接受紧邻的明确选择键行或填空的紧凑数字/符号词元（用于冲突检测），后文仍有真实提交时标题按包装忽略。尾随空标题仍判 `parse_error`。v7 使两个非末尾填空标题（如先后 `5` 和 `6`）产生冲突，同值仍合并。
- 可见标记支持 `##`–`######` 标题前缀、整行成对粗体、`\textbf{FINAL_ANSWER}` 壳、一层嵌套标记、`最后一行输出/最后一行答案` 等复述前缀（后接 `FINAL_ANSWER`/`最终答案` 等完整声明）、完整 `text` 围栏或“三反引号+完整数组”单行围栏；同一围栏内多条同值声明等价合并。非标准语言围栏（如 `python`）仍拒绝。v7 中带载荷的单 `#` 行按代码/Shell 注释处理，不再当作 Markdown 标题。
- 选择载荷先最多剥一层成对粗体与一个句末 `.`/`。`/`．`，再按严格键/唯一公开选项全文匹配；多选允许 `和/与/及/and` 连接全部真实键，`或/或者/or` 保持歧义拒绝。`正确选项为/是` 等独立结论句、`就选 X` 句同完整散文后缀均参与冲突检查；`最终答案为 X。...` 这种带内嵌句号的散文行不当作提交（选择题首句若为完整选项键则仅用于冲突否决），`最终答案为` 后若只有一个完整值仍按旧规则处理。纯 `Final Decision`/`Correct Answer` 仅作清晰选择键声明，散文型标签跳过。
- 填空可见 JSON 数组由 TeX 感知的词素解析器处理：合法 JSON 语义与数字原词素保留，TeX 白名单命令（`\neq`、`\infty`、`\cup`、`\frac`、`\text` 等）保留原始反斜线，未知转义/控制字符/布尔/null/嵌套/混空仍拒绝；明确标记的单一表达式方括号（如 `[a>9]`、`[1/4]`）与 JSON 闭括号外一个句号按对应规则接受；正文散文仅在末行包含“空位顺序/按空位”且句尾是完整 `答案为：[...]` 时按确定词素恢复。
- 冲突优先：所有可见声明、工具调用、终答围栏与裸 JSON 仍全部收集并做等价合并；双截断多选里先后出现不同集合时保持 `conflict`/`parse_error`，不按次数或位置裁决。示例、引用、撤回、弃答、`?` 反问、未闭合/破损围栏、`$$` 半成品、代码围栏内标记等仍拒收；v7 对示例/撤回前文会跨越空包装标题识别，拒绝单行围栏、独立末行键与散文后缀在不可信上下文中生效；非标准 `Final Answer:`/`**最终答案：**` 包裹的散文不会污染有效声明。
- `extract-pointer-v1`（`src/text-eval/extract-pointer.ts`）是 Phase 3A 的影子验证模块，默认 `disabled`，不接入 `text-run`/协议/CLI/计时。若未来启用，仅输入当前可见回答的机械编号行（不含题目、选项、隐藏思考、ID 或 gold），同模型、`temperature=0`、固定采样、`max_tokens=64`、非流式、无工具、`enable_thinking=false`、严格 JSON Schema `{"line": integer>=0}`；解析器拒绝额外字段、重复 `line` 键、非整数、越界、`length`、工具或推理内容。验证器对完整原文重跑 R1，再对所选行做 R1 复核或严格等式右侧数值+`\text{单位}` 去字体壳后与公开选项全文唯一精确匹配；所选行必须是最后非空可见行；冲突、`invalid_format`、示例/撤回/否定/问句/围栏/空白/多义映射一律拒收，模型永远不生成新值。M064 在 R1 下仍是 `parse_error`，不因影子定位器计入有效。

### 3.3 五类互斥终态

有合法唯一提交即有效（`valid`，正确/错误离线判分）；否则：

- `not_attempted`：应测但从未发出任何请求；
- `request_failed`：发出请求但从未获得任何可消费响应；
- `invalid_format`：可消费响应中存在明确违例候选（单选多键、未知键、嵌套数组、空白与实值混合等）；
- `parse_error`：非空作答无法定位唯一可信提交（冲突、破损声明、仅推导无结论、修复改值被拒等）；
- `missing_prediction`：空白、空数组或明确弃答。

多种失败证据优先级：`invalid_format > parse_error > missing_prediction`。已有可消费响应时，后续网络错误不会覆盖原响应证据。异常按五类原因分别计数；`attempted = N − not_attempted`。

## 4. 运行目录与增量存储

每个 run 独占创建 `<output-dir>/run-<run_id>/`（`run_id` 默认 UTC 时间戳+随机短码，可由 `--run-id` 指定）：

| 文件 | 内容 |
|---|---|
| `protocol.json` | 不可变协议字段 + `protocol_hash`；运行协议版本 `text-run-v2`、提示词版本 `text-prompt-v3`，包含脱敏 `base_url`、`concurrency`、按题型的系统提示/工具 schema/恢复版本指纹、完整解码参数（含 `presence_penalty`）与稳定服务身份指纹；续跑不得静默更换端点、并发、采样或身份。 |
| `blind-source.json` | 盲题原始字节快照，哈希等于 `dataset_sha256`。 |
| `snapshot.json` | 脱敏配置、按题型冻结提示词/工具 schema、当前代码 commit、Node/平台、后端构建、数据指纹；`server_props` 保留净化后的原始证据（含 `media_marker`），读回按白名单与稳定哈希复核。 |
| `events.jsonl` | 追加式事件日志：`request_intent`（先落意图再发请求）→ `request_result`（完整响应或错误）→ `recovery_decision` → `terminal`。读取端按 1 MiB 块流式逐行解析校验，不整文件读入/不整文件重写。 |
| `terminals.json` | 增量终态索引：`writeTerminal` 只追加事件并更新内存索引，每 500 个终态与最终 `flush()` 原子落盘快照；事件日志是权威来源，崩溃/缺索引时写模式打开会流式重建，只读评分/封卷要求索引完整一致。 |
| `timing.json` | CLI 执行时序记录（`text-run-timing-v1`）：同一进程 `performance.now()` 从批处理开始前到最终 `store.flush()` 后的 `wall_ms`、首请求开始/末请求结束时间与偏移、`last_request_to_flush_ms`、物理请求数、`flushed: true` 与汇总计数；续跑无物理请求时首末请求时间为 `null`。 |
| `seal.json` / `seal.sha256` | `seal-run` 生成的完成态封卷（`text-seal-v1`）：绑定 run_id、协议哈希、盲题字节指纹、盲题 ID 顺序哈希、原始协议/快照/盲题/事件/终态文件 SHA-256、原始响应摘要、计数与代码提交/模型/模板/服务参数/后端构建指纹；`seal.sha256` 为 `seal.json` 字节哈希，校验时两文件必须同时存在且一致（缺失/不匹配/全零均拒绝）。可选 `--receipt-out` 在 run 目录外以独占方式写入不可覆盖的签收收据（`text-seal-receipt-v1`，含 `seal_sha256` 与关键封卷哈希，`verifySealReceipt` 可核对）。封卷后写入模式打开被拒绝；对 dev 运行也支持可选的封卷校验。 |

内存与长日志：读取/续跑时只为“未终结问题”保留完整事件，已终结问题的完整 `response`/`request` 负载从内存丢弃，公开 `events` 仅保留轻量摘要；运行中追加超过 8M 字符重负载阈值会压缩已终结事件；10,000 题长输出场景不会把整份日志或全部原始响应常驻内存。终态索引不再每题重写整个 `terminals.json`，避免 O(N²) 磁盘写。

目录锁使用 `proper-lockfile`，防止同目录并发写入。续跑：

- 校验 protocol 哈希、提示词/工具/恢复版本指纹、盲题快照哈希、CLI 传入的模型/模式/解码（含 `presence_penalty`）/预算/超时/退避/后端构建/`base_url`/并发是否一致；旧 `text-run-v1`、`text-prompt-v1/v2`、`text-recover-v1/v2/v3/v4` 日志拒绝续跑；正式 test 续跑还要求工作树干净、代码提交未变、模型文件/服务 props 稳定身份与模板/后端构建/盲题指纹实核一致；
- 尾行修复：完整 JSON 但缺 LF 时只追加 LF；最后一段无 LF 且 JSON 不完整时只截断该尾段（`truncate`），不重写整份日志；以 LF 结尾的非法/损坏记录不会被当作尾部忽略；中段损坏、冲突终态、异轮 run_id、未知 ID、未知事件类型、哈希不符均立即停止；
- 每个已保存意图校验 `request_sha256` 与请求体一致，并按冻结协议/提示词/seed/模式/预算重建请求体比对；拒绝终态后追加请求、终态内外题号不一致、attempt_no 不连续、终态次数/attempted 与意图数不符、所有意图必须有结果、valid 必须有响应、request_failed 不得有可消费响应、not_attempted 不得有意图；
- 已终态（包括失败异常）直接跳过，不反复续跑刷异常；
- 已落请求结果但未写终态：离线重放确定性状态机补写终态，不重发请求；状态机分开“持久化意图总数”和“本次重放已消费次数”，第三次 R0/R2/R3/T 响应或仅留意图都可离线收敛且不发第四次请求；
- 已落请求意图但无结果：记录 `interrupted` 结果并消耗一次预算，再按剩余预算决定是否 T 重试（不会无痕重发或重置预算）。

## 5. 离线评分与 Predictions

- 填空题规则 `fill-width-trim-v1`：仅对双方做 `U+FF01..U+FF5E → ASCII`、`U+3000 → 空格`，再 `trim()`；保留内部空白、大小写、标点、上标、圈号、度数与 LaTeX；禁止全串 NFKC。按 `answers[]` 顺序逐空比较，多空全对才 1 分；`answer_text` 不参与评分。
- 数学扩展配置接口：默认 `math.mode="off"`；传入 `exact_rational`/`tolerance` 等未实现模式直接拒绝，不会静默降级。规则配置、实现与适用范围联合哈希写入 `config.scoring_config_sha256` 与 `ScoringAudit_*.json`。
- `score` 先核对 gold 与盲题 ID 全集、重复、题型和选项键合法性；gold 缺失/冲突/非法键属于评测故障，不写 Predictions。默认只接受所有题项已终结的完整 run；dev 合规中间稿必须显式传 `--allow-incomplete-draft` 才将未调度项记为 `not_attempted`。**正式 `test` 运行禁止 `--allow-incomplete-draft`，且必须通过 `seal-run` 封卷、校验封卷哈希并确认 10,000 个终态后才可评分；缺少封卷或封卷被篡改直接拒绝。** dev 运行若已封卷也强制校验；未封卷运行正常评分。评分在 run 锁内以只读方式打开事件日志/终态索引，不修改证据；同一输出路径下拒绝覆盖内容不同的既有 Predictions 或不同批次的 ScoringAudit。
- 导出前执行结构校验（严格四键行、ID 原序一一对应、按盲题无 gold 校验真实选项键/基数/去重与填空非空文本、严格整数计数与有限 0..1 比率拒绝字符串/NaN/越界值、类型/组计数、宏平均）与独立逐题重算；任何不一致不落盘。`compare-predictions` 复用同一结构检查，拒收畸形选项/文本或字符串比率。
- `Predictions_<model_id>_<run_id>.json` 严格符合 `docs/phase1_predictions.schema.json`；JSON 内比率不人为舍入（命令行展示保留 6 位）。行结构仍为固定四键 `id/prediction/score/loss_reason`，不新增字段；`config` 额外绑定 `protocol_hash`、`seal_sha256`（未封卷 dev 为 `null`）与完整 `decoding`（含 `presence_penalty`）。
- `ScoringAudit_<model_id>_<run_id>.json`（`scoring-audit-v2`）记录 Predictions 文件字节哈希、gold 指纹、盲题指纹、评分规则/哈希、协议版本/哈希、提示词/工具/恢复版本、代码提交、模型/模板/服务参数/后端构建指纹、`seal_sha256`（未封卷 dev 为 `null`）与评分时间。
- `compare-predictions` 比较前必须加载并校验两份 `ScoringAudit`：默认由 `Predictions_*.json` 推导同目录 `ScoringAudit_*.json`，也可用 `--base-audit`/`--target-audit` 显式指定；逐份强制要求 `audit_version === "scoring-audit-v2"`、`protocol_version` 与各自 Predictions config 一致、`protocol_hash` 与 config 一致、`seal_sha256` 字段存在且与 config 一致；正式 test 每份审计必须带非空 `seal_sha256`（不要求两轮 seal 相同），且核对 Predictions 字节哈希/文件名/模型/run/split、同一 gold 指纹、同一盲题指纹、同一评分版本/配置哈希与协议版本。任一缺失或不匹配即拒绝比较；通过后比较结果 JSON 与 Markdown 追加 `audit_binding`（两份审计、Predictions、协议哈希、封卷哈希、gold 与盲题的 SHA-256），不改变 Predictions 四键结构。

## 6. 测试与验证命令

```sh
cd pi-1.6.0/packages/edubench
node ../../node_modules/vitest/dist/cli.js --run \
  test/text-blind.test.ts test/text-recovery.test.ts test/text-scoring.test.ts \
  test/text-run.test.ts test/text-cli.test.ts test/text-phase2e.test.ts test/text-phase2f.test.ts test/text-phase2g.test.ts \
  test/domain.test.ts test/metrics.test.ts test/runner.test.ts test/cli.test.ts
```

当前测试规模：**12 个文件、177 passed / 1 skipped**（跳过为原有 Windows 符号链接测试）。Phase 2G 新增 `text-phase2g.test.ts` 11 tests：成对粗体/`Final Answer` 别名/冲突、未闭合/嵌套/引用不回退、选择句末句号与独立选择句、填空数字原词素数组与非法类型、标准/融合终答围栏与拒绝伪语言/未闭合/多块冲突、畸形空提交与孤立空标记、reasoning 原冻结标记隔离、R2 严格保值保序与新别名仅检测冲突、run 阶段 R1/R3 映射与证据；保留 Phase 2F 的 `presence_penalty`/题型提示/稳定 props/封卷收据/双审计及 Phase 2E 的 M1/10,000 题容量测试。

补充验证（在 `pi-1.6.0/` 下）：

```sh
node node_modules/typescript/bin/tsc --noEmit -p packages/edubench/tsconfig.json
node scripts/check-ts-relative-imports.mjs
node scripts/biome-check.mjs
# 工作区探针
node ../docs/phase2_reviewer_probes.mjs
node ../docs/phase2d_cpu.mjs
node ../perf/bench/verify-dev-blind.mjs
```
