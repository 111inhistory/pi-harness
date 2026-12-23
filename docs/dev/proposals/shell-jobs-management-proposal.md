# 提案：后台 Shell Job 管理（查看与停止）

状态：草案，不构成当前接口契约或实现授权。本文记录后台 Shell Job 的人工查看与停止设计；待交互细节和通知取舍确认后再实施。当前已实现的异步 Shell 运行时与 RPC 观察边界见 [Async Shell](../async-shell.md) 与 [Harness RPC 接口](../interface-contract.md#shell-job-观察)。

## 目标与范围边界

当前 Harness 已经支持将长耗时 Shell 命令转入后台（`pi-job`）、通过 `pi-job notify` 在运行中通知所属 Agent，并通过 `shell.jobs.subscribe` 向外接客户端推送 `backgrounded`／`finished` 事件。但在 TUI 和外接控制面上，用户仍缺少直接查看和停止后台 Shell Job 的入口（中断 Main 只停止当前模型轮次，不停止后台 `pi-job`）。

本提案只覆盖两项能力：

1. **查看**：列出当前根会话（含 Main 与子会话）后台运行中的 Shell Job，以及必要元数据与输出日志路径。
2. **停止**：按 Job ID 终止指定后台 Shell Job，复用现有 `AsyncShellHost` 的归属校验与原生取消路径。

明确排除以下范围：

- **不支持 PTY 输入或按键发送**：向运行中终端写入字符／控制键继续仅通过受审批链保护的模型工具执行，不开放人工或 RPC 透传输入。
- **不跨根会话扫描全机任务**：只管理当前 Root 会话下 `AsyncShellHost` 实际拥有的任务，不枚举其他 Pi 进程或脱离 Harness 的 `pi-job`。
- **不新增独立状态机或持久任务表**：活跃任务、停止互斥与终态结算继续由 `AsyncShellHost` 单一拥有；已落盘的恢复证据仍沿用现有机制。
- **不消费模型输出游标**：查看日志或状态不得推进所属 Agent 的 `pi-job read` 游标。

## 参与方与决策信息

| 参与方 | 需要的信息 | 据此作出的决定 |
| --- | --- | --- |
| TUI 用户（`/jobs`） | 当前根会话下运行中的后台 Job 列表（`jobId`、所属 Agent 逻辑地址、`pty`、`shell`、`cwd`、命令预览、启动时间、`logPath`、是否正在停止、最近通知摘要） | 判断哪些后台任务仍在运行、是否失控或不再需要，决定直接查看日志还是立即停止 |
| 领域层（`AsyncShellHost`） | 当前根会话代次、任务归属（`actorId` + `jobId`）、停止互斥状态 | 校验归属并串行化取消；根据原生 `pi-job cancel` 实际结果决定释放 lease 还是保留故障围栏 |
| 所属 Agent（Main 或 Subagent） | 后台任务被人工停止后的真实终态（`cancelled` 或恰好抢先结束的 `completed`/`failed`） | 避免继续等待已停止的任务，或在恢复时误判任务仍在运行 |
| 外接 RPC 客户端（后续适配） | 实时快照、运行中通知增量与显式取消入口 | 渲染独立 Shell 任务栏，并在不依赖模型轮次的情况下停止指定后台 Job |

## 领域管理端口（所有权边界）

所有查看与停止操作均应先在 `AsyncShellHost`（经 `RootService.shell` 暴露）形成窄的领域端口，再由 TUI 命令和 RPC 端口共用：

1. **列表查询**：返回当前根会话内处于运行态（或正在停止中）的后台任务快照，按 `startedAt` 与 `jobId` 稳定排序。字段复用 `BackgroundShellJob`，可按需补充：
   - `stopping: boolean`：已发起取消但原生释放尚未返回。
   - `lastNotification?: { key?: string; message: string; sentAt: number } | null`：最近一次被接纳的 `pi-job notify` 摘要（仅内存态，不额外持久化）。
2. **按 ID 停止**：根据 `jobId` 在当前根会话的 `owners` 中解析唯一所属 `actorId`，复用 `AsyncShellHost.stop(actorId, jobId, cwd)` 执行原生 `pi-job cancel <jobId>`：
   - 保持现有并发保护：同一 Job 正在停止时拒绝重复请求。
   - 保持现有真实终态语义：若任务在取消落地前已自然完成、失败或超时，返回并广播实际终态，不改写成 `cancelled`。
   - 保持现有资源围栏：只有原生取消证实终止后才释放 owner lease 并结算恢复证据；取消失败或返回 `internal_error` 时保留任务条目与恢复证据。
   - 跨根／不存在的 `jobId` 一律按未找到或归属拒绝返回，不按路径或 PID 盲目终止外部进程。

## TUI 入口：`/jobs`

在根宿主注册 `/jobs` 命令（仅管理当前根会话）：

- `/jobs`（无参数）：展示当前根会话的后台 Shell Job 列表；无运行中任务时给出简短提示。可选在交互式终端提供轻量选择器用于查看详情（含完整 `logPath`）或触发停止确认。
- `/jobs stop <jobId>`：停止指定后台 Job，并报告实际终态（例如 `cancelled` 或已自然结束的 `completed`/`failed`）或失败原因。
- 不提供 `/jobs send`、`/jobs key`、`/jobs create` 或跨会话查看子命令。

## 后续 RPC 适配（待领域端口定稿后实施）

在领域管理端口和 `/jobs` 行为稳定后，再通过薄适配接入 Harness RPC，不预先暴露独立状态模型：

- `shell.jobs.list`（可选参数 `{ agentId? }`）：返回当前后台 Job 快照，便于无需建立订阅的客户端做一次性查询。
- `shell.jobs.cancel`（必填参数 `{ jobId }`）：调用领域停止操作，返回真实终态结果或标准领域错误（`not_found`、`execution_rejected`、`runtime_transitioning`）；属于控制类请求，允许绕过普通长请求排队（与 `subagent.signal`、`main.interrupt` 一致）。
- `ShellJobEvent` 扩展：在现有 `backgrounded` 与 `finished` 之外，视需要补充 `phase: "notified"`（携带 `key`、`message`、`sentAt`），复用现有 `shell.jobs.subscribe` 通道，不新增通知写入方法。

## 实施前待拍板的问题

1. **人工停止后是否向所属 Agent 投递终态消息**：当前 `AsyncShellHost.stop()` 面向模型自调用 `pi-job cancel`，默认由工具返回值告知调用方，不再补发后台完成通知。人工通过 `/jobs stop` 或 `shell.jobs.cancel` 停止时，模型并不在执行取消工具；需要确认是向所属 Actor 投递一条取消终态（若空闲可按需决定是否唤醒），还是仅在结算恢复证据后静默结束。
2. **是否只列出已转入后台的任务**：当前 `observe()` 仅暴露已进入后台（`observed === true`）的 Job，不暴露正在前台同步等待中的命令。`/jobs` 默认沿用这一边界，还是同时展示前台运行中的 Shell Job（仅只读展示或允许提前停止），需在实现前明确。
3. **只读日志预览**：`/jobs` 详情是否只给 `logPath` 让用户自行查看，还是同时附带固定字节上限的尾部只读预览（严格不推进模型游标）。

## 实施顺序

1. 明确上述三个边界并实现 `AsyncShellHost` 领域列表／停止接口与单元测试。
2. 接入根宿主 `/jobs` TUI 命令与真实 SDK 回归测试。
3. 补齐 Harness RPC 适配、`src/harness-rpc/contract.ts` 定义、`schemas/SHA256SUMS` 与协议测试。
4. 同步更新 [Async Shell](../async-shell.md)、[接口契约](../interface-contract.md) 与 [Harness RPC Schema](../harness-rpc-schema.md)，并删除本提案。
