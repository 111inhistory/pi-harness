# MiniSearch 分词对照

全文对照用 `TOKENIZER_SKILL_BODY=1` 将 Skill 正文与元数据合入同一索引字段。重建原文时去掉块间重叠，避免同一段计算两次。复用 9 条历史原话，固定 `b = 0.6, d = 0.5`，比较 `k = 0.9 / 1.05 / 1.2`。`segmentit` 的前五名召回从仅元数据的 2/6 降到全文的 1/6。Graphify 从第 2 名降到第 9 名；提高 `k` 后到第 8 名。三条负例中，出现至少一个分数达到 4 的回合从 2 条增至 3 条。该对照只测正文与元数据共用字段的结果；尚未测正文单独加权或候选内重排。

`tokenizer-recall.mjs` 离线比较 MiniSearch 默认分词、`Intl.Segmenter`、`Intl.Segmenter` 加中英文停用词，以及再加汉字二元组的结果。输入使用 `documents` 的目录元数据与 `cases` 的查询、目标 ID。Namespace 和 MCP 均按组计数。各组共用 BM25 参数，比较前五名；本次未使用绝对分数下限，也未纳入精确引用查找、正文重排或向量召回。

独立的历史子集包含 6 条有目标原话和 3 条无需新增能力的原话。固定 `k = 0.9`，比较 `b = 0.3 / 0.6 / 0.9` 和 `d = 0 / 0.5`。在六组参数下，默认分词前五名均为 0/6，Intl 加停用词与 `segmentit` 均为 2/6，Orama Mandarin 均为 1/6。`segmentit` 将 Graphify 排第 2、Subagent 排第 1。取 `b = 0.6, d = 0.5` 时，两项分数均超过 4；同一门槛也会留下无关或已可用的候选。该对照使用共享历史目录，未按每轮已有工具预筛；无目标查询的命中用于分析词法噪声，不能作为发布误选率。`TOKENIZER_BM25` 可传入参数数组复跑。

在同一份目录上，13 个有目标的查询包含 3 条历史原话和 10 条人工对照。前五名召回分别为：MiniSearch 默认 6、Intl 8、Intl 加停用词 9、加二元组 9、`segmentit` 2.0.3 为 9、Orama Mandarin 3.1.18 为 8。`segmentit` 使用包自带词典与停用词，首位命中 7 条；默认分词首位命中 5 条。`segmentit` 将历史 Graphify 和 Subagent 排到第 2 和第 1 名。各组均未从虚拟机历史原话召回 `dev-env-info`。可把装有第三方分词包的临时目录作为脚本第二个参数。实验未改变 Harness 依赖或生产检索。
# Capability 发现准入实验

测试一个二选一判断：下一步是否需要启动 Capability 发现。回放使用原始用户消息、分支上的近期对话与压缩摘要、已记录的 Capability 指引，以及 Pi 从系统消息增量重建的工具声明。

## 工具与 MCP 的分阶段判断草稿

[分阶段问题](tool-questions-draft.json)供下一轮实验使用。首轮发送记录中的工具名称，保留 MCP 工具的完整名称。一次请求包含任务变化、工具覆盖及各自的证据充分性，共四题。任务目标或执行范围有变化、已列工具存在覆盖缺口，或仅凭工具名无法判断覆盖时，进入次轮。任务变化题证据不足时，只搁置该题。次轮加入工具描述和使用统计；证据仍不足时记录为未判定。分类器判断给定清单的覆盖范围。清单来源单列在请求外层，用于区分「清单没有匹配」和「会话当时确认没有匹配工具」。工具描述取第一个非空段落。问题使用 Pi SDK 的 `bool` 类型，在线路上对应 TypeSafe 的 `noul`。

历史回放的 BM25 只匹配会话已呈现的 Skill `name`，不读取正文。`k` 和 `b` 沿用 Harness 默认值，`d` 使用 MiniSearch 默认值 `0.5`。先按原始分数筛选，再取最多八项，记录命中的词。实验阈值默认 `4`，可用 `SKILL_BM25_MIN_SCORE` 调整；目录大小和索引字段变化后需重估。命中单独记录，供后续 Skill 策略使用。会话未呈现的 Skill 目录不能从 JSONL 恢复，历史标题命中不用于给 Skill 发现计分。

### Skill 向量检索

`skill-rag.mjs` 对比标题与描述索引、完整正文分块索引，以及合并两组候选后的重排。正文块附带标题与描述。向量检索按每个 Skill 得分最高的块排序。Magpie 将查询和所选受信目录的 Skill 原文发送给 SiliconFlow；脚本仅输出候选名称、块编号、分数和 embedding 用量。

```sh
node --import tsx experiments/capability-gate/skill-rag.mjs "$CASES_JSON" "$TRUSTED_PROJECT_CWD"
```

`CASES_JSON` 为 `{ "id": "case-id", "query": "用户请求", "expected": "skill-name" }` 的数组。用 `expected: null` 显示未标注样本的排序。脚本使用 `bge-m3` 和 `bge-reranker-v2-m3`，比较是否能给出相关候选；分数不直接决定加载，也不测 Main 收到 hint 后的行为。

首次运行覆盖 28 个 Skill、161 个正文块和 8 条中文查询。其中 6 条有预期 Skill。标题与描述、正文分块、重排三组的前四名命中均为 6/6，首位命中分别为 3/6、4/6、5/6。虚拟机编解码场景三组均把 VMProtect 相关 Skill 排在环境 Skill 前面。带视频剪辑上下文的素材请求在重排后升到首位，但绝对相关度仅约 0.01。该样本量不足以设定生产阈值。网关分别报告描述索引 3,033 token、正文索引 103,100 token、查询共 116 token；重排未返回用量。

该轮 SiliconFlow 用量约为 embedding 106k token、rerank 28.6k token。实验使用不带 `Pro/` 前缀的免费版本。按所报 Pro 价格 `¥0.000070 / 1k token` 估算，同等用量约 `¥0.0094`。

追加 `--decision` 比较仅正文向量与正文向量加 BM25。两组都用中文原话及最近两条用户消息做向量召回和重排。混合组另用 `keywords` 中的人工英文关键词查询标题与描述。每路最多召回五项，合并去重并重排，最多四个且重排分数至少 `0.005` 的 Skill 进入一次 Decision 请求。请求并行回答任务变化、工具覆盖和每个候选是否提供直接适用的指引。用 `SKILL_DECISION_MODEL` 选择 Decision 模型，默认 Gemini Decision 1。

在该模式，`expected: null` 表示预期不发 Skill hint；省略 `expected` 表示只观察，不计分。正例只标出一个目标 Skill。其他选择单独计数，因为部分样本可能有多个适用的 Skill。工具覆盖答案照常记录；这个样本集只对 Skill 召回和选择计分。

### 候选逐个判断与合并判断

用同一份上下文和 51 个候选补跑 OpenRouter `~typesafe/jev-latest`。合并与逐个请求均成功，按 `P(yes) > 0.5` 得到相同的 51 项取舍。26 个有标签的候选中，JEV 两组各答对 24 项，Gemini 两组各答对 25 项。两模型都保住三个正例、拒绝两个全负例场景的全部候选，也都在 Graphify 场景误选 Subagent。JEV 还在委派场景误选 Firefox MCP。JEV 合并问 5 次，计 51,490 输入 token；逐个问 51 次，计 154,140 输入 token。按 OpenRouter 目录的输入价 `$0.042`／百万 token 和免费输出计算，费用分别约为 `$0.00216` 和 `$0.00647`，未计网关费用。Gemini Decision 1 通过 Magpie 和受支持的 AI Studio 账户接入。

`candidate-batch.mjs` 使用历史检查点的会话上下文。对 Skill、Tool 和 MCP，向量余弦分数至少 `0.45`，BM25 分数至少 `4`。每路每类最多五项。合并去重后的候选全部参加对照。逐个请求每次只带当前候选；合并请求带全部候选，每项各问同一道适用性问题。两组使用相同的任务上下文。检索分数仅记录在召回文件，Decision 根据候选内容作答。

运行时提供本机 `INPUT_JSON`，内含 `cases`（每项为 `id`、`query`、`state`）和 `documents`（每项为 `id`、`kind`、`name`、`metadata`、`text`）：

```sh
node experiments/capability-gate/candidate-batch.mjs "$INPUT_JSON" "$RECALL_JSON" > "$RESULTS_JSONL"
```

输入含历史原文，应留在本机。`state` 使用历史回放提取的近期对话、当时工具和 Capability 指引；旧分支的工具输出不整段复制。提供现有召回文件作为第三个位置参数，并加 `--preview`，可以离线查看每个待发请求的字节数。去掉 `--preview` 后，脚本向 Magpie 发送请求，只记录候选 ID、概率和模型返回的用量。该对照测两种实际请求组织方式，合并后不同候选会同时出现在 state 中。

检索和判断以实际可选项为单位。Tool namespace 和 MCP 各占一项；成员名称、描述用于说明这项能力。Tool namespace 与独立工具共用每路五项上限。首次复跑拆开了 Subagent namespace，结果作废。

按组重跑后，三个场景共召回 36 项。合并组 3 次请求均成功，记录 30,430 token；逐个组补跑了 3 个超时项，36 个成功响应共记录 88,423 token。两组都答对了同样的 10/11 个已标注候选，保住了三个正例，也都在 Graphify 场景误选了 Subagent。Graphify 的逐个分数为 `0.966`，合并分数为 `0.777`。36 个配对判断中，只有未标注的 `web_search` 跨过 `0.5` 阈值。

补测两个无需新增能力的回合：测试本机核显编码、继续测试已整合的 FreeRDP。重跑在每路候选上限生效前排除已可用的独立工具和成员均已可用的组。补测的第一轮把已可用的 Codemode 等工具也发给了 Decision，结果作废。

过滤后两例分别召回 7 项和 8 项。合并组和逐个组都判定 15 项全部无需加入，无请求失败。合并组 2 次请求记录 18,138 token；逐个组 15 次请求记录 45,228 token。

五个场景合计，合并问 5 次成功请求记录 48,568 Decision token；逐个问 51 次成功请求及 3 次超时，成功响应记录 133,651 token。合并问的记录用量少约 64%。本轮使用 AI Studio 免费额度下的 Gemini Decision 1。两次正式召回各重建同一份 176 段索引，各用 106,696 embedding token；五条查询共用 77 token。使用免费 `BAAI/bge-m3`。若按 [Pro 价 ¥0.07／百万 token](https://www.siliconflow.cn/models/Pro%2fBAAI%2fbge-m3) 折算，一次建索引约 ¥0.0075。MiniSearch 在本地运行，本轮没有调用在线 reranker。

本轮用 Gemini Decision 1 比较 6 个 Skill 正例和 2 个负例。虚拟机、上游合并和缺少上下文的素材请求取自历史。其余样本来自前一轮的对照集。两组共 16 次 Decision 请求，均返回完整答案。

| 召回方式 | 正例进入重排 | 正例通过初筛 | Decision 选对正例 | 负例无 hint | Decision token |
| --- | ---: | ---: | ---: | ---: | ---: |
| 正文向量 | 5/6 | 5/6 | 4/6 | 1/2 | 25,727 |
| 正文向量＋BM25 | 6/6 | 6/6 | 4/6 | 1/2 | 26,346 |

BM25 补回了虚拟机样本的 `dev-env-info`，其重排分数约为 0.075，进入 Decision 后仍未被选中。两组都未选中视频素材样本的目标 Skill，也都在 Git 上游合并样本误选了 `upstream-upgrade`。在这批样本中，混合召回提高了候选覆盖，最终选择质量无变化。正文索引用了 103,100 embedding token，8 条带上下文查询用了 192 token。此轮只测 Decision 的选择，不测 Main 实际读取或采用指引。

### 同一会话的 44 个检查点回放

复用下文分阶段实验的 44 个检查点、工具证据和逐轮标注。每组每个检查点只发一次 Gemini Decision 1 请求。混合组从会话原文提取英文词，无人工关键词。88 次 Decision 请求均成功。

| 召回方式 | 有候选的轮次 | 选出 hint 的轮次 | 任务选项答对（33 例） | 确认工具覆盖／未判定（43 例） | Decision token |
| --- | ---: | ---: | ---: | ---: | ---: |
| 正文向量 | 38 | 4 | 22 | 29／14 | 185,031 |
| 正文向量＋BM25 | 38 | 3 | 22 | 28／15 | 185,316 |

BM25 改变了 22 轮的重排候选池和 9 轮的最终候选集合。只有一轮改变了选出的 hint：混合组少选了 `configure-harness`。两组都把 `upstream-upgrade` 选给了一个本地消息提示词修改请求。该会话尚无逐轮 Skill 标签。两阶段 Gemini 基线在相同的 43 个已标注样本中确认了 40 例工具覆盖；合并请求同时改变了问题和输入，不能把差异单独归因于 Skill 候选。共享正文索引用了 103,100 embedding token，查询用了 2,948 token。

### 原本发生过发现的回合

另选同一历史会话里八个实际调用过 `capability` 的回合：五个重复或无效调用，两个发现了随后使用的 Skill，一个发现了随后使用的 Subagent 工具。请求使用用户轮开始时的历史投影；旧发现的结果只用于复核标签。`known_skills` 仅列历史指引已列出的目标 Skill；模型判断仍记入 `selections`，已知项从 `new_skill_hints` 中排除。工具侧只测是否判断需要补工具；Skill 侧只测是否选出了新 hint。两者都是离线判定，脚本不触发 Capability，也不加载 Skill。

另一段 `pi-gui` 历史会话含 110 个用户轮和 27 个实际发生过发现的轮次。回放准备了 78 个原策略检查点，以及 15 个改在启动前检查的对照点。完成 186 次 Decision 请求，无失败；其中一轮是纯 Skill 注入，排除后每组计 92 轮。两组都没有确认工具缺口。在 27 个历史发现轮次内，正文向量组确认已有工具覆盖 16 轮、未判定 11 轮；混合组分别是 17 轮和 10 轮。两组只在同一轮选出 Skill hint：用户在问 UI 设计评估，模型选了纪录片剪辑 Skill。该段只统计决策行为，尚未逐轮判断历史发现是否必要。

[触发时机草稿](trigger-timing-draft.md)列出 Pi 的候选事件和延后检查条件。

离线生成分阶段请求，不调用模型：

```sh
sample_dir=$(mktemp -d)
node --import tsx experiments/capability-gate/prepare-requests.mjs "$SESSION_JSONL" "$sample_dir/requests.json"
```

可在命令末尾指定分支叶节点的 entry ID。每条用户消息输出选中的检查点或跳过原因；第二阶段请求仅供首轮满足条件时使用。延后检查点已有历史发现介入时，跳过该样本。直接声明和 Codemode 描述内列出的具体工具分别标记来源。历史工具使用按 SDK 记录展开 Codemode 子调用；缺少或截断的嵌套记录单列。输出包含原始会话内容，请留在本机。

向 Magpie 发送生成的请求，并按首轮答案决定是否发送次轮：

```sh
node experiments/capability-gate/run-requests.mjs "$sample_dir/requests.json" > "$sample_dir/results.jsonl"
```

默认测试 Gemini Decision 1 和 JEV，所有请求按 5 秒间隔串行发送。证据题以概率大于 0.5 为本次实验的采信线。`list_gap` 表示所给清单未覆盖；`undecided` 表示第二阶段证据仍不足。结果按会话检查点记录，可比较两模型的分流和分歧；准确率需要另有人工标注。

### 分阶段真实会话结果

同一会话有 49 个用户轮；触发策略跳过 5 轮。Gemini 按 5 秒间隔执行，JEV 不加间隔。两者均无请求失败或限流。

| 模型 | 检查点 | 进入第二阶段 | 覆盖 | 清单缺口 | 未判定 | 首阶段耗时中位数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Gemini Decision 1 | 44 | 12 | 40 | 0 | 4 | 590 ms |
| JEV | 44 | 38 | 25 | 0 | 19 | 579 ms |

首阶段工具证据不足触发第二阶段的次数分别为 4 和 37。所有 50 个第二阶段的覆盖题都选择了 `covered`；其中 23 个检查点因证据题结果而记为未判定（按模型分别计数）。两个模型都把用户撤回前述改动判为任务目标变化。上表是模型分流结果，逐轮标签对照见下节。

### 逐轮复核

主 Agent 和独立子 Agent 对 44 个检查点逐条标注。子 Agent 未读取模型输出。任务变化只对双方同意且有比较对象的 33 例计分；其中有 16 例发生目标或执行范围变化。工具覆盖有 43 例一致标为已覆盖，其余一例有分歧。无双方确认的工具缺口，不能估计缺口召回率。

| 模型 | 任务选项答对（33 例） | 证据采信后：答对／答错／未判定 | 识别变化（16 例） | 确认有覆盖（43 例） |
| --- | ---: | ---: | ---: | ---: |
| Gemini Decision 1 | 24 | 16／6／11 | 5 | 40 |
| JEV | 23 | 10／6／17 | 3 | 25 |

双方一致认为，仅靠工具名和首阶段上下文即可判断覆盖的样本有 40 个。Gemini 对其中 36 例认为证据充分，JEV 对 6 例认为证据充分。另有一例双方一致认为首阶段证据不足，Gemini 判为充分，JEV 判为不足；两者最终都标为未判定。该会话主要用于观察已有工具足以覆盖时的请求成本和弃权行为。

## 回放历史会话

将待测会话和 Stats 路径分别赋给 `SESSION_JSONL` 与 `STATS_JSONL`。传入 `-` 可仅按提供的 entry ID 取样。样本输出含原始对话，请保存在仓库外。

```sh
sample_dir=$(mktemp -d)
node experiments/capability-gate/extract.mjs "$SESSION_JSONL" "$STATS_JSONL" "$sample_dir/cases.json"
node experiments/capability-gate/run.mjs "$sample_dir/cases.json"
```

可在提取命令末尾追加 `ENTRY=skip` 或 `ENTRY=discover`。`ENTRY` 可指向用户消息或后续发现调用。评测只给已人工标注的样本计分；其他样本仍记录模型判断。按用户消息的父链获取上下文，同一用户消息只取一次。分类输入不包含该轮后续工具调用、发现结果或标签。工具列表是上一个已记录状态，去除了拟隐藏的 `capability`。Codemode 内部的完整可执行集合和用户消息进入启动 Hook 时的未落盘变化无法从这份记录恢复。

Stats 的发现记录可用来定位调用所在的 assistant entry。同一 entry 可以包含并行工具调用，也可以包含多次嵌套发现。查旧会话的 `capability-discovery` 记录时，嵌套调用的 `toolCallId` 末尾有 `/N`；去掉后缀后可定位外层 Codemode 调用。也可直接用用户 entry 提取样本。跨文件收集时，分支副本可能含同一轮，不能按文件数重复计分。Stats 中的检索 query 由内部检索 Agent 生成，不作为用户意图或分类输入。

历史回放使用 [Hook 提示词草稿](hook-prompt-draft.json)。模型通过 Magpie 网关接收提取后的上下文。

首次历史回放提取同一会话的五个用户请求，其中四个经审阅标为 `skip`，另一个未标注。JEV 对四个已标注请求都返回 `skip`。无间隔时，Gemini 只对其中两个已标注请求返回有效判断。使用 5 秒间隔复跑后，Gemini 对四个已标注请求都返回 `skip`，第五个未标注请求收到 HTTP 429。调用失败单列。这批回放缺少正例，无法估计漏触发率。

第一批跨会话回放使用 10 秒请求间隔。两个模型均跳过全部 5 个 `skip` 样本，也跳过全部 3 个 `discover` 样本。16 次请求均成功。三个 `discover` 标签来自对后来实际使用的环境 Skill、Subagent 工具和桌面操作 Skill 的人工审阅。后续使用证明这些能力有价值；是否在用户回合开始时就必需，仍需逐例判断。Gemini 和 JEV 的请求耗时中位数分别约为 897 ms 和 725 ms。

第二批使用四个较早的会话，共 3 个 `skip`、5 个 `discover`。16 次请求均成功。两者均判对三个负例。Gemini 命中两个正例（用户纠正后找环境 Skill、点名未加载的 Graphify），JEV 命中一个（从素材请求推断浏览器需求，该标签仍有争议）。两个模型均漏掉明确要求使用 Subagent 的样本；提取出的工具声明没有 Subagent。同一组 Graphify 对照中，两者都跳过已经加载 Graphify 的请求。Gemini 和 JEV 的请求耗时中位数分别约为 784 ms 和 708 ms。

## 合成冒烟样本

`cases.json` 中的人工样本用于验证请求和汇总，标签在输入文字中较明显。以下命令复跑旧样本：

通过本机 Magpie 的 Decisions 接口复跑：

```sh
node experiments/capability-gate/run.mjs experiments/capability-gate/cases.json
```

默认请求 `~typesafe/jev-latest` 和 `google/gemini-decision-1`。可用位置参数指定模型 ID，用 `MAGPIE_BASE_URL` 和 `MAGPIE_API_KEY` 指定网关和凭据。脚本向标准输出写入每个判断的选项、概率、耗时和每个模型的汇总。调用失败单独计数，并使脚本以非零状态退出。

相邻请求的开始时间默认至少相隔 5 秒。若网关仍返回 HTTP 429，可设置 `CLASSIFIER_INTERVAL_MS=10000`，将间隔增加到 10 秒。请求耗时统计不含等待间隔。

两种回放均只测分类准入；耗时含网关请求。结果不覆盖 Hook 的实际上下文投影、后续检索或主模型是否使用发现结果。

## 合成冒烟结果

2026-12-02，经同一本机网关串行执行，每个模型每例一次。12 例含 8 个跳过样本和 4 个启动样本。

| 模型 | 正确 | 误触发 | 漏触发 | 耗时中位数 | 耗时范围 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `~typesafe/jev-latest` | 12/12 | 0 | 0 | 715 ms | 672–1,554 ms |
| `google/gemini-decision-1` | 12/12 | 0 | 0 | 675 ms | 463–1,776 ms |

两者都判对 Skill 路径已知／未知的对照。Gemini 在缺少子 Agent 工具的正例给 `discover` 约 0.63；JEV 给 0.95。此样本集用于验证行为；分数和单轮延迟不能确定生产阈值或模型排名。
