# 提案：Subagent 失败通知与原因分类

状态：待审阅。

本文定义 Subagent 运行期失败（`failed`）时面向直接父级的宿主通知机制、基于打分制的失败原因分类、原文降噪规则，以及与现有 shutdown 恢复通知的合并边界。

## 背景与问题

当前 Subagent 终态（`completed`、`failed`、`cancelled`）只产生内部 `job-end` 事件与内部唤醒，不向父级模型发送模型可见消息（见 [接口契约](../interface-contract.md) 与 `src/subagent/delivery.ts`）：

- `completed` 时子 Agent 应通过 `msg_write` 主动向创建者汇报，宿主不另发完成通知，避免重复消息与多余回合；
- `cancelled` 通常由父级、用户或根服务退役主动发起，无需反过来唤醒父级；
- **`failed` 存在真实盲区**：当子 Agent 因上游 provider 报错、预算或存活期限耗尽、启动／持久化异常终止时，它已无机会发送 `msg_write`。空闲的 Main 会一直等待回报而无任何提示，并行批次中单个子 Agent 提前失败也无法及时被父级感知。

同时，仓库中已存在停机与重启恢复链路（`src/session/recovery-notice.ts` 与 `src/async-shell/recovery.ts`），能够把停机时中断的子 Agent 与未确认的 Shell Job 按父级合并为一条被动 `harness-recovery-notice`。新增的失败通知应与该链路统一，而不是另造平行的恢复机制。

## 目标

1. 仅为运行期 `failed` 终态新增面向直接父级（Main 或父 Subagent）的宿主通知，保持 `completed` 与 `cancelled` 静默。
2. 将停机／退役引发的失败与运行期实时失败清晰分流：停机类失败不触发实时唤醒，在用户下次唤醒前合并为一条被动恢复通知。
3. 建立「结构化主类 + 打分制 `provider` 细分子类」的两层分类器，按父级下一步决策归因，避免硬编码优先级在复合错误串上误判。
4. 高置信度归因时省略原始 `error.message`，减少大段报错与网关杂讯污染父级上下文；低置信度或归因冲突时才附带截断后的原始摘要。
5. 对同一波并发失败进行短窗／边界聚合，避免上游整体故障时连续唤醒父级产生风暴。

## 非目标

- 不为 `completed` 或 `cancelled` 新增宿主通知。
- 不伪装成 collaborator 的 `agent-delivery` 消息，也不代发子 Agent 的最后一条助手正文。
- 不由宿主自动替父级重试失败的 Subagent；重试、切换模型、改写任务或上报用户仍由父级决定。
- 不把特定本地网关或私有供应商名称硬编码进仓库规则。
- 不新增独立于会话分支记录之外的外部状态库。

## 通知分流与生命周期边界

### 1. 停机与重启恢复路径（被动合并）

当失败源于停机、进程中断或根会话退役（`error.code` 为 `job_interrupted`、`runtime_closed`，或根服务已进入 `quiescing` 阶段）时：

- **禁止**发出实时失败通知或触发新回合；
- 统一交由现有的 `src/session/recovery-notice.ts` 在下次会话打开、用户唤醒前，与未确认的 Shell Job 一起按父级合并成一条被动 `harness-recovery-notice`（`triggerTurn: false`）。

此外，参考 `ShellJobLedger` 的未送达回执模型：若某个子 Agent 在运行期真实 `failed`，但实时失败通知尚未写入父级分支进程即退出，恢复阶段应对照父级分支上的通知回执（`failedJobs`）识别该缺口，将其以带分类标签的条目一并合并进同一条 `harness-recovery-notice`。已送达并留有分支回执的失败 Job 不重复报告，`fork` 与 `tree` 导航遵循分支可见性。

### 2. 运行期实时失败路径

仅在会话存活且当前代次可准入时，针对 `status === 'failed'` 的直系子 Agent 向其直接父级投递宿主失败通知：

- **父级为 Main**：复用 `src/subagent/root-service.ts` 现有的 `#acceptMainDelivery` 与 `continueForMainDelivery` 通道：
  - compaction 进行中先排队，结束后顺次交付；
  - Main 运行中以 passive 写入并在 turn settle 边界继续，避免被中途打断清空；
  - Main 空闲时以 `triggerTurn: true` 唤醒，使其决定重试、降级或汇报用户。
- **父级为 Subagent**：仅在父级仍存活（未进入 `stopping` 或终态）时投递并唤醒父级；父级已终止时直接抑制。
- **代次与退役围栏**：根会话已切换、分离或进入 `quiescing` 时一律抑制投递与唤醒，绝不向旧代次或新根跨界写入。
- **收尾阶段失败**：即使子 Agent 在失败前已通过 `msg_write` 发过消息，只要其终态裁定为 `failed`（例如 `history_write_failed`），仍发出失败通知并明确标示为持久化／收尾失败，避免父级误判状态完整。

### 3. 同波并发失败聚合

并行批次遇到上游整体故障（如网关断连、账号停用、配额耗尽）时，多个子 Agent 往往在数百毫秒内同时进入 `failed`：

- **父级忙时**：尚未交付到父级历史的同批失败条目合并为一条宿主通知，在一次交付边界汇总写入；
- **Main 空闲时**：引入极短聚合窗口（例如 200ms），收集同波落入 `failed` 的直系子 Agent 后合并成一条通知，只触发一次回合唤醒；窗口定时器和代次围栏绑定，根服务退役或窗口内 Main 自行开始运行即按当前状态收敛释放。

## 两层失败分类与打分制

分类器作为纯函数模块实现（例如 `src/subagent/failure-classify.ts`），不持有运行态，不修改底层 `job-end` 事实。

### 第一层：结构化强事实主类

优先依据 Harness 自身产生的结构化 `error.code` 判定，零猜测：

| 主类 | 对应 `error.code` | 通知路由 |
| --- | --- | --- |
| `shutdown` | `job_interrupted`、`runtime_closed`、退役停机 | 抑制实时通知，走被动 `harness-recovery-notice` 合并 |
| `budget` | `budget_exceeded`（含维度 `model_calls`／`active_time`）、`lifetime_expired` | 实时失败通知（高置信度） |
| `provider` | `provider_error` | 进入第二层打分细分后发送实时失败通知 |
| `runtime` | `start_failed`、`empty_response`、`history_write_failed`、`inherited_snapshot_failed`、`delivery_uncertain`、`run_aborted`、`job_failed` 等 | 实时失败通知 |

### 第二层：`provider` 细分子类（打分制）

仅对 `provider_error` 的错误文本执行规则打分。分类维度严格按**父级下一步能做什么决定**划分，而不是穷举供应商文案：

| 子类 | 覆盖典型场景 | 父级动作含义 |
| --- | --- | --- |
| `policy_refusal` | 安全／风控／cyber 策略拒绝、content filter、moderation block | 禁止原样重发同一请求；需调整边界、换模型或告知用户 |
| `account_or_quota` | 配额或余额耗尽、账单受限、401／403 鉴权失败、账号停用／封禁、套餐不含模型 | 原地重试同一路由无效；应切备用路由／模型或上报用户 |
| `context_limit` | 上下文长度超限、prompt too long | 不能原样续跑同一子会话；应新开 `fresh` 子 Agent 或缩减输入 |
| `rate_limit` | 429、限流、服务过载／繁忙、capacity 不足 | 可退避重试或切备选路由 |
| `transient` | 连接断开、流中断／停滞、502／503／504、请求超时 | 大概率可直接重试 |
| `other` | 未命中足够证据的其他上游错误 | 不做强归因，交由父级读取截断后的原始错误 |

打分与置信度门控规则：

1. 每类配置两档显式规则权重：`strong = 3`（明确状态码或强特征短语，如 `429`、`account suspended`、`insufficient_quota`、`content_filter`、`context_length_exceeded`、`502/503/504`）与 `weak = 1`（泛化词汇，如单独出现的 `quota`、`limit`、`try again`、`timeout`）。
2. 对每个子类分别累加命中权重（同一规则不重复计分），取最高分 `topScore` 与次高分 `secondScore`。
3. 判定门控：
   - **高置信度**：`topScore >= 3` 且 `topScore - secondScore >= 2`，采用最高分类别；
   - **低置信度（冲突）**：`topScore >= 3` 但 `topScore - secondScore < 2`（例如同时命中两个强特征），保留候选类别并标记 `confident: false`；
   - **未归因**：`topScore < 3`，归为 `other` 且 `confident: false`。

这种打分方式可以避免诸如 `"HTTP 429 Too Many Requests: quota window resets in 30s"` 仅因出现弱词 `quota` 就被硬优先级误判成永久欠费。

### 原始 `error.message` 降噪规则

- **高置信度归因**（结构化 `budget`、`shutdown`，明确语义的 `runtime` 码如 `empty_response`，以及 `confident: true` 的 `provider` 子类）：模型可见正文**不附带原始 `error.message`**，只输出紧凑结构化信息，避免大段 JSON、HTML 报错页或网关内部噪音进入父级上下文。
- **低置信度、冲突、`provider/other` 或未细化 `runtime` 错误**：正文附带单行清洗并截断后的原始 `error.message`（例如上限 240 字符，压缩空白并剥离 HTML 标签／噪声栈帧），由父模型自行判断。
- 无论正文是否省略，完整 `error.code`、分类结果、置信度、得分与截断原文都保留在消息 `details` 与底层 `job-end` 事件中，供排查与 UI 展开读取。

## 消息契约与文案边界

- 使用独立 `customType`（例如 `subagent-failure-notice`），与 `agent-delivery` 及 `harness-recovery-notice` 明确分离，绝不伪装成子 Agent 发来的正文结果。
- 模型可见正文保持简洁一致，每条失败项包含：逻辑地址、名称（若有）、轮次 `round`、所用 `model`（当为 `provider` 失败时尤为关键，便于父级识别故障路由）、主类／子类标签，以及低置信度时的截断原文；末尾仅附一行固定指引（查 `subagent_list` 获取状态与历史路径，或通过 `msg_write` 唤醒续跑）。
- `details` 至少包含：`sessionId`、`parent`、`failedJobs`（Job ID 列表，供恢复对账去重）及逐条结构化诊断字段。
- 所有模型可见模板字符串集中定义在 `prompts/subagent-tools.json`，不在业务代码中硬编码重复文案。

## 验收与测试范围

1. **纯函数分类与打分单测**：
   - 验证强事实主类映射（`shutdown`、`budget`、`provider`、`runtime`）；
   - 验证典型复合串抗干扰（含弱词 `quota` 的 `429` 判为高置信度 `rate_limit`；账号停用／封禁与余额不足判为 `account_or_quota`；cyber／安全风控拒答判为 `policy_refusal`；上下文超限判为 `context_limit`）；
   - 验证双强信号冲突降级为低置信度并触发原文透传；
   - 验证高置信度正文省略原始 `error.message`，`details` 仍保留完整诊断。
2. **运行期通知与边界测试**：
   - 验证 `completed` 与 `cancelled` 不产生任何宿主失败通知；
   - 验证空闲 Main 在子 Agent `failed` 后被自动唤醒，忙时合入当前 turn 边界不丢唤醒；
   - 验证并行多子 Agent 同波失败在聚合窗内合并为一条通知、只唤醒一次；
   - 验证父 Subagent 存活时收到通知、已终止或根会话切代次／退役时彻底抑制且无晚到写入。
3. **Shutdown 与恢复对账测试**：
   - 验证停机期间 `job_interrupted`／`runtime_closed` 不发实时唤醒，重启后合并进单条被动 `harness-recovery-notice`；
   - 验证运行期真实 `failed` 且通知未落盘便崩溃的 Job，在重启恢复时并入同一条 `harness-recovery-notice` 并带分类标签；
   - 验证已送达失败通知的 Job 在恢复、`fork` 与 `tree` 导航中不重复报告。

## 待确认项

1. 空闲 Main 同波失败聚合窗口默认值（建议 200ms），以及是否需要暴露进 `harness.json` 配置。
2. 父级为中间层 Subagent 时，同波失败是否使用同一短窗聚合，还是在父级下次唤醒交付时直接合并当前队列中的多条失败记录。
3. 低置信度原文透传的截断字符上限（建议 240 字符）与 TUI 展示是否直接复用 `src/result-rendering.ts` 的通用折叠样式。
