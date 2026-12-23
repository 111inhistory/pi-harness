# 当前架构

公开行为以[接口契约](interface-contract.md)为准。本文描述代码中的职责和边界。存储字段见[存储说明](subagent-storage.md)，配置参数见[Harness 参数配置](harness-configuration.md)，验收缺口见[已知问题](known-issues.md)。

## 插件注册

`extensions/` 只保留公开注册入口：`harness.ts`、`capability.ts`、`btw.ts`、`result-rendering.ts`、`preset.ts` 和可选的 `shell-preflight.ts`。`harness.ts` 组合会话宿主、Subagent 工具表面、Hooks 与 `/config reload` 命令；Capability 与 Preset 分别装配各自领域。子会话复用领域装配，不重复安装根宿主。

入口分开，底层仍共享。Pi 给每个扩展不同的 API 对象；`config-lifecycle.ts`、`harness-config.ts` 与 `capability/scope.ts` 通过同一 ResourceLoader 的原生事件总线共享配置生命周期、配置提供者与资格状态，保留各自 API 的局部引用，不建立进程全局会话注册表。不同 ResourceLoader 的总线隔离；子会话通过显式父资格链和配置快照继承。异步 Shell 依附 Subagent 的资源生命周期。

## 所有权

| 所有者 | 负责 | 不负责 |
| --- | --- | --- |
| `harness-tools.ts` | 共享 Harness 工具身份；权限模块与子任务策略共同读取 | 子任务深度、工具继承与授权决定 |
| `config-storage.ts`、`config-lifecycle.ts` | 顶层配置文件路径解析、版本校验、按会话／工作目录／信任状态隔离的配置槽缓存与 `/config reload` 叶子刷新 | 业务配置语义、子任务状态或 UI 提示 |
| `harness-config.ts` | `harness.json` 外部配置读取、全局／项目作用域校验、合成与根配置快照 | 路由角色、Pi 原生设置、运行中 Job 变更 |
| `classifier-client.ts` | `classifier.models` 有序候选调用、结构化回答解析与单次尝试记账，供 Fresh 路由与 Hook 分类共用 | 角色策略、Hook 动作执行或凭据存储 |
| `tool-observation.ts` | 为 Hooks 提取顶层和嵌套工具的执行状态、截断和错误类型 | 权限裁定、消息注入或工具声明 |
| `hooks/*` | `hooks.toml` 与 Preset Hook 三层合并、`when` 表达式求值、repeat 记账、后台分类调度、分支静音与只读检查接口 | 工具注册与权限决定、模型轮次控制 |
| `runtime.ts` | Actor 拓扑（持久目标、共享批次上下文、启动名册）、逻辑地址与选择器展开、Job 状态机、三个父节点直接子节点名额（批次／全部子节点／Inherited 子集）、`interrupt`／`stop` 语义、续跑准入、中断恢复、终态事件、精简列表投影与单一 Budget 监控（监控 lifetime 与 active hard 截止时间，`startActive` 时重置，`stop`/`finalize`/`end` 时清理） | SDK Session、Socket、原生文件解析 |
| `native-runner.ts` | Session 执行句柄生命周期、输入准入、在途 steer 协调、原生输入缓冲与排空、本地就绪（local readiness）判定、资源清理、原生事件观察与实时阶段、`interrupt` 的原生中止与续跑、收尾前的单次 `msg_write` 自提醒 | 裁定 Job 状态、决定空闲唤醒、写根终态 |
| `actor-sessions.ts` | Actor 角色／模型身份记录、原生 manager 引用与已记录锚点、身份补丁 | Job 状态和停止排序 |
| `native-session.ts` | Settings、ResourceLoader、子扩展装配及 SDK 会话创建（Fresh／Inherited 均独立加载扩展与 MCP 后端，Inherited 恢复捕获白名单并对异步 MCP 提供有界等待，默认 10 秒） | 路由、任务结果裁决 |
| `root-service.ts` | 组装上述模块，根事件写入、历史视图、`main.sock` 生命周期与归属、单一 `signal` 入口的调用方绑定、列表投影的 role 补全、故障锁存，以及把当前根有效黑名单过滤后的作用域交给子会话 | 第二套 Job 状态机 |
| `session/execution.ts`、`session/model-runtime.ts` | 跨领域 SDK 执行句柄、取消与清理，父模型运行时桥及物理模型解析 | Actor／Job 状态、路由、权限决定 |
| `session/application.ts`、`session/host.ts`、`session/service-lifecycle.ts` | SDK 根生命周期、领域组合、RPC 连接与代次、退役期限及资源隔离；显式绑定借用的 SDK runtime | 领域状态、伪造物理退出、重跑已结束任务 |
| `surface.ts`、`message-write.ts`、`managed-send.ts` | 目标导向的批次工具、`signal` 工具、调用方绑定与输入捕获；模型工具与 RPC 共用受管消息发送，逻辑地址原样交给领域解析 | 全局注册表、第二套广播、自过滤算法或交接状态 |
| `command.ts`、`status-view.ts` | `/subagent` 命令注册、参数解析、`signal` 目标选择、错误呈现与同一列表投影的文本渲染 | Job 状态、准入或消息投递 |
| `capability/command.ts`、`capability/catalog.ts`、`capability/activation.ts` | 五组用户命令、实时目录与 SDK 激活／调用路径判定 | 检索会话、路由、Subagent 状态 |
| `capability/admission.ts` | 单次操作的工具准入视图，分别判断声明、执行和 MCP 资源读取；组合当前工具管理事实与作用域 | 跨请求缓存、第二套集合状态 |
| `capability/tool-access-replay.ts` | 基线、按需激活、黑名单记录解析与顺序重放 | 注册表读取、SDK 效果或第二份持久状态 |
| `capability/tool-access-view.ts`、`capability/targets.ts` | 单次操作的集合视图、目录查询与目标匹配 | 跨请求缓存、写入或 SDK 激活 |
| `capability/tool-access.ts` | 基线捕获、集合操作持久化与效果应用、SDK 实际状态同步和收尾 | SDK 隐藏限制的推测、模型指令授予权限；历史转换由 scripts 独立执行 |
| `harness-rpc/*` | 协议契约、校验、传输、发现与领域适配；Root 与宿主订阅寿命 | Main 执行状态、审批决定、第二套 Job 或权限状态机 |
| `capability/lazy-schemas.ts`、`capability/codemode-mode.ts` | 前者根据配置、分支偏好与脚本可用性投影 schema；后者按分支顺序读取 Preset 与手动模式，回退到 Pi 设置，决定调用路径 | 改变启用集合、授权或工具 exposure；写入 Pi 原生设置 |
| `src/preset/*`、`extensions/preset.ts` | 模型 Preset 配置加载与合并、解析、模型／thinking／工具应用、分支快照与 instructions 段落、`/preset` 与 `--preset` | Capability 检索、Subagent 路由、Pi 原生设置写入 |
| `listeners.ts`、`ipc/` | 每个根唯一的 Agent IPC `main.sock` 绑定、NDJSON 分帧、`agentId`／`token` 异步回调路由、端点 dev／ino 与有效 UID 校验，以及只在最后一个端点释放后清理本根创建且已空的目录 | 用显示窗口决定可达性、另写广播状态机、按文件路径推断 Actor 归属 |
| `session-peers.ts`、`session-directory.ts` | 根持有的跨 session 操作对象、连接与目录名称同步；目录发布、存活校验与归属删除，逻辑 `:main` 寻址与单帧写入 | 根代次、压缩闸门、Runtime、认证协议或跨主机调度 |
| `native-delivery.ts`、`delivery.ts` | 显式消息封装与原生交接结果检查；只有 peer 消息进入模型可见历史，明确拒收后才追加保留会话 | 模型已读回执、自动重发或消息合并；Job 终态结果消息 |
| `btw/command.ts`、`btw/session.ts` | `/btw` 命令、内存继承会话、工具阻断；关闭与根生命周期清理 | UI 布局、Actor／Job、持久化问答或主会话消息写入 |
| `tui/btw-panel.ts`、`tui/btw-transcript.ts`、`tui/capability-picker.ts`、`tui/terminal-layout.ts` | 问答面板、树形多选器、终端尺寸和可用高度预算；显示数据与输入状态 | 会话运行、工具准入与持久化；不构造通用 UI 框架 |
| `inherited-context.ts` | 共享分支捕获，在清理未决工具前锁定物理模型，并捕获独立的出站缓存标识 | 伪造身份或跨分支泄漏 |
| `provider-session.ts`、`session-transcript.ts` | 按明确模型能力判断原生追加路径并投影工具声明；请求编码交给 Pi | 路由、执行授权、手写协议请求 |
| `session-cache.ts`、`session-cache-runtime.ts` | Main 最终 payload 缓存标识观察、Responses 继承适配、原生分支记录与生命周期围栏 | 改写本地 Session ID、账号路由或保证缓存命中 |
| `go/internal/asyncshell/{cli,tmux,output,window,notify}.go` | 异步命令接口、每任务终端资源、完整过滤日志、限额输出窗口、运行中通知和完成回调 | Agent 拓扑、模型轮次或执行授权 |
| `go/internal/asyncshell/{backend,ipc,proc,private}/*` | POSIX tmux Socket／Windows psmux label、终端启动与输入、进程归属查询、Windows batch 参数传输、命名管道与私有目录校验 | 任务状态、输出游标或通知路由 |
| `async-shell/{host,surface,presentation}.ts`、`async-shell/{task-path,executable,cancel,create-args}.ts` | 每次 Shell 的调用者环境、执行代次归属、未完成任务登记与取消；TS 侧保留路径/可执行文件/取消/审批参数桥，并按结果字段装配模型正文、`structuredContent` 与 TUI `details` | tmux 状态机、消息工具授予、跨主机调度或重新裁剪已发送结果 |
| `request-instructions.ts`、`tool-guidance.ts`、`capability/tool-instructions.ts` | 向 SDK 原生 sections 写入当前动态指令，格式化必要边界的 user 状态同步 | 历史放置重放、改写既有 SDK 历史、执行授权 |

`subagent_create` 在本批 Runner 本地就绪后返回。本地就绪包括路由完成、会话创建、扩展与工具配置完成、初始输入就绪和 IPC 监听就绪。返回项包含批次 `address`、启动 `roster` 与各成员的 `id`、`address`、`role` 与 `model`。它不等待首次模型流分发，也不以 `running` 代替启动就绪。注册后的启动失败不会撤销同批其他成员，也不自动重试。运行时 Job 注册和执行状态仍由 Runtime 独立管理。

Runtime 的 `job.status` 是领域事实。Runner 的输入准入栅栏表示原生句柄是否还能接收消息，不表示 Job 已停止。取消后，Job 仍占用 Actor 与名额，直到原生执行退出并完成收尾。

配置由 `harness-config.ts` 统一解析，按默认、全局、受信项目顺序合成。Root 使用配置快照并传给子会话；Subagent 深度、三个相互独立的父节点直接子节点名额（活跃批次、全部子节点、Inherited 子集）、各层 Budget、重试和提示词段落，以及 Capability 检索与 Codemode 参数均从该快照读取。已有 Job 保留原 Budget。边界和字段见[Harness 参数配置](harness-configuration.md)。

## 创建、执行与恢复

Fresh 在自己的 Job Budget 内选择角色及其候选 Preset。候选引用已有 Preset 或使用同格式的临时定义；角色只持有职责 instructions。子会话复用 Preset 的解析、应用和分支指引，工具修饰以自己的默认工具与已配置扩展为基线；显式最终减项作为 Actor 执行排除，不另设角色工具配置。Fresh 与 Inherited 均独立加载已配置的扩展与 MCP 后端（`noExtensions: false`），并运行扩展的启动与关闭钩子，排除 `harness.ts`、`capability.ts`、`btw.ts`、`shell-preflight.ts` 与 `preset.ts` 根注册入口，由子会话自己的 surface 与 Capability 装配替代；结果渲染入口可继续加载。子会话的资源过滤保留用户与项目设置各自的路径作用域，不写回配置文件。

Inherited 在捕获时通过父会话生成该调用的 assistant 消息锁定底层物理模型（`physicalModelForCall`），避免虚拟模型在子会话中重路由。Inherited 独立加载配置的扩展与 MCP 后端。它恢复捕获的工具白名单、系统提示词与思考强度。白名单仅限可重新创建的文件型扩展工具与 MCP 工具，父会话专属诊断工具不传递。若继承的 MCP 工具尚未完成异步注册，按 `subagent.inheritedToolWaitMs` 有界等待，默认最多 10 秒，超时则抛出 `inherited_tool_unavailable`。路由完成的 Actor 在续跑时沿用已记录身份，不重新选择角色。

Inherited 捕获每个批次只读取一次父分支，Fresh-only 批次不捕获。每个子会话持有自己的条目数组、session header、分支索引与叶指针；历史 entry 与消息正文按不可变数据共享，运行时不为整份历史做深拷贝，也不预先物化压缩后的有效上下文。只有 SDK 明确原地写入的对象才需要复制。

Runner 通过 `openSessionExecution` 获得 SDK Session。共享执行句柄负责 abort 和 cleanup；Root 不用超时竞争强制 dispose 一个仍在执行的 Session。

父 Subagent 回复结束后，若直接子节点仍处于 `running`、`stopping` 或 `finalizing`，或当前执行仍持有未完成的异步 Shell 任务，Runner 保留会话并等待事件，不结束当前 Job。Runtime 暂停活跃时间并重排到 lifetime 截止时间；消息、子节点终结或最后一项工作结束会唤醒原循环，恢复活跃时间后重排 deadline。队列和所属工作均为空才进入正常收尾：先排空在途交接与停放输入，再检查最近工具轮次是否有 `msg_write`，必要时在同一 Job／Budget 内追加一次自提醒并再次排空。期间不分配新 Job 或 Budget。取消会释放等待；失败或取消后的晚到子节点状态只追加保留历史。

异步 Shell 的注册、运行中通知和完成回调共用会话的 Agent IPC 端点 `main.sock`，由根按 `agentId`、执行租约 `token` 和任务 `id` 路由。`AsyncShellHost` 在执行租约下按任务持有 `ShellNotifications` 批次，允许前台任务移出活跃表后仍在工具批次末尾交接。运行中通知只唤醒原 Actor；完成结果先进入原生输入队列，再撤销未完成登记并唤醒 Runner。子会话关闭与 Root 退役取消所持任务，底层资源未退出时不释放归属围栏。命令接口见[异步 Shell](async-shell.md)。

最后一个直接子节点终结时，Runtime 只发出内部唤醒，不向创建者模型投递结果消息。该唤醒不创建执行轮次，模型不需要轮询或调用等待工具。显式消息仍可将停止节点唤醒为新 Job。

恢复分两部分：Actor 层读取原生文件、解析身份和历史区间；Runtime 校验完整拓扑、批次身份与 Job 关系，再统一裁定未结束 Job 为 `job_interrupted`。适配层不预先改写终态或另算停止排序。恢复不会自动重跑、重发消息或推断旧版本存储。

持久化 Actor 在结束后解除 manager 引用，下次按需打开。纯内存 Actor 保留唯一的原生对话，不能套用文件型 Actor 的释放规则。

## 消息与回执

### 宿主工具

```text
msg_write
  → 完整逻辑地址校验与本地/跨 session 分类
  → Runtime 展开 Actor、批次组或子节点选择，并排除发送者
  → 检查单点交接或广播结果
  → 成功返回纯文本提示，或抛出工具错误
```

`write` 是 SDK 原生文件工具，完全保持原生行为，不被 harness 拦截或覆写；IPC 消息发送由专用工具 `msg_write` 承担。

Main 默认不激活 `msg_write`（`defaultActive: false`）。收到跨 session 消息时，宿主在触发模型轮次前自动激活 `msg_write`，让 Main 能直接回复；这只加载回复工具，不写能力记录，其余 `subagent` 工具仍由 Capability 选中命名空间后激活。所有子会话依据深度分配工具集，显式保持激活 `msg_write`。非叶子深度子节点拥有 `subagent_create`、`subagent_list`、`subagent_signal`、`capability` 与 `msg_write`；叶子深度子节点仅保留 `subagent_list` 与 `msg_write`。

`msg_write` 只接受完整逻辑地址（`<sessionHex>:main`、`sub_<batch>[-<member>]`、`batch_<batch>` 或 `<segment>/children`），不接受 Socket 路径或裸 Actor key。同根目标直接进入领域路由，不再绕本进程 Socket 回环；Runtime 交接结果只在内部检查，不作为工具回执返回。消息成功返回纯文本（`Successfully sent message to ...`），`details: undefined`，不增加 ACK、`to` 或 `jobId`。拒收、超时或广播部分失败使工具抛错，不自动重发；失败不保证消息尚未送达。

广播面向批次组或某个 Actor 的直接子节点，排除发送者自身；过滤后没有接收者时返回空接收者列表而不是错误。每个接收者沿用普通发送的准入和续跑规则。任一接收者失败，工具即报错并指出失败接收者，不返回只含成功项的结果，也不重发已成功的接收者。

### 外部 Socket

```text
外部进程 → 自有端点 → NDJSON 结构检查 → Runtime.sendMessage
```

报文应显式提供完整逻辑 `from`、`to` 与字符串 `content`，不回退为 Main；`to` 只能指向本 session。异步 Shell 回调是同一端点上 `kind: "async-shell"` 的独立帧，必须携带 `agentId` 与执行租约 `token`。本项目信任同用户本机进程，不另建认证协议。

每个 NDJSON 请求处理结束后，成功返回空行，失败只返回错误的 `code`（如有）和 `message`；外部 IPC 广播失败在响应中保留失败接收者列表及原因，普通 IPC 错误不向调用方泄漏内部任意状态细节。`writeSocket` 等待结果再返回；超时或断连表示结果未知，不自动重发。正常返回只表示请求已处理。

跨 session 消息走同一条接收路径，且只做 Main 之间的交互。发送侧由 `session-directory.ts` 定位目标 session 的 `main.sock`，写入一帧 `{from: "<sender-uid>:main", to: "<target-uid>:main", content}`；接收侧 `listeners.ts` 只在该根的 `main.sock` 接受此类帧，在 IPC 边界要求两端都是完整逻辑地址，用共享目录核对发送者 uid 是否为存活 session，按该记录推导回复地址后交给 Runtime。Runtime 只接受宿主解析出的外部发送者描述，不自行读目录；外部发送者只能是 Main，接收者也只能是 Main。

发现由同一目录提供：`RootService.initialize` 在监听就绪后发布记录（含原生 session name），`retire` 按记录归属删除。跨 session 没有独立地址协议：目标是对方 `:main` 逻辑地址，`socketDir` 只用于定位 `<socketDir>/main.sock`（Unix Socket 或 Windows Named Pipe）。`ipc/` 平台适配层负责端点归属与单帧写入；`RootService` 只保留 Main-to-Main 的业务准入，分类不构成授权。目录缺失视为空目录，其他目录读取错误向调用方如实抛出并在命令与寻址中报错，不伪装为无 session。

`subagent_list` 与 `/subagent` 共用同一份筛选拓扑：`children` 树省去 `parentId` 和外层 `items`，节点携带逻辑地址、名称、单一状态字符串、角色与 `kind`，不携带目标、模型或活动对象；`/subagent` 的文本视图另外从 Actor 身份显示模型名。窗口和展开规则见[接口契约](interface-contract.md#subagent-调用形态)。列表不保留独立端点；持久化 Actor/Job 历史保留。

### 原生交接

运行中的输入交给原生 steer。SDK 尚未就绪或暂时空闲时，输入由该 Job 的 Runner 持有；缓冲不代表模型已经读取。事件交给 SDK 后，插件不因用户清队列而重放。

Main 压缩期间，Root 持有待投递队列，入队后应答，摘要生成不占用 Socket 应答窗口。闸门放行后顺序尝试 SDK 交接，退役等待生产者结束和队列排空；交接失败报告一次且不重放。丢失代次所有权后不再向 SDK 写入。

直接交接和向子会话的消息路径检查实际交接结果，不把同步 `accepted` 标志当作成功。只有明确尚未交出的拒收，才能追加到保留会话。任意 SDK 异常不能证明未入队；这类错误可见，但不会盲目重发。

普通消息是唯一进入模型可见历史的 peer 事件；Job 终态只作为内部状态与唤醒。一次模型请求可消费多个原生消息，不要求每条消息单独请求一次模型。

## 退役、树切换与写入权限

根服务区分两个权限：是否接收新命令，以及是否仍拥有原根分支的写入权。开始退役后拒绝新命令，但在原上下文仍有效时，允许已存在 Job 完成终态落盘。

元数据追加失败会阻止新任务、消息投递及后续元数据写入。已初始化的根在仍拥有当前代次时，仍可查询当前状态、读取实时历史边界、附加观察并请求取消。这些操作不依赖健康的持久化；但初始化失败、退役和失去代次所有权仍会拒绝这些操作，且取消操作不承诺终态元数据已落盘。

`session_before_tree`、`session_before_switch` 和 `session_before_fork` 在 SDK 移动上下文前等待退役。正常路径先停止 Job、写入终态、关闭监听，再允许切换。终态由 Runtime 发布一次；视图写入器不提前抢写终态。

持久化失败会锁存，阻止新工作，也阻止切换被报告为成功。钩子应显式返回 `{ cancel: true }`；SDK 会捕获扩展异常，仅抛错不能阻止切换。UI 报错失败也不能改变取消结果。

退役默认期限为 5 秒。期限只限制调用方等待，原生资源退出以实际清理为准。超时后保留资源围栏；只有实际清理完成，才允许新代次使用相同文件。清理失败且无法确认退出时，继续隔离，而非强制开放。

Shutdown 不能取消。退出或替换上下文后，代次失效使旧回调不能经 `pi.appendEntry` 写入新根。强制退出、退役超时或进程终止仍可能需要下次按中断恢复；不承诺跨文件事务或强制退出时的完整终态。

导航尝试会先停止子 Job。若后续插件取消导航，已经停止的 Job 不回滚或重跑；下次根模型运行可重新打开已停止的注册表。旧代次不能通过过渡期间的懒加载重新接收命令。

## 存储与历史视图

根分支用 v3 增量事件保存拓扑、批次身份（目标、共享上下文、启动名册）、身份补丁、Job 起点与终态；对话在原生子文件中。模块由 `src/subagent/storage.ts` 与 `src/subagent/view.ts` 实现。模型只记录 provider 和 model id，不记录运行时对象或凭据。字段与版本边界见[存储说明](subagent-storage.md)。

终态的模型结果与历史写入状态分开。历史视图失败不改写模型结果，但 `historyState` 与 `historyError` 进入同一份最终事件。视图不参与状态恢复。宿主不再向创建者模型投递自动结果正文；`result.txt` 保存该轮原始结果，`summary.md` 与 `transcript.jsonl` 供按需回顾，RPC `jobs.result` 与 `history.read` 是读取入口。内存会话不生成持久化视图，也不写临时结果文件，其结果只保留在进程内 Job 记录。

Runtime 的列表投影没有历史文件写入。Root 列表层可重建缺失视图；每项分别捕获失败，单个损坏文件不阻断其余 Actor 状态。列表只投影路径，不在终态发布过程中重建视图。

Fork 读取记录中的绝对 `sessionFile`，首次写外部文件时复制到自有目录。原生条目 ID 与签名保留，父文件不被改写。Rewind 只改变当前可见分支，分配 Actor key、批次编号与 Job id 仍避开全部分支和已有文件。

运行时只解释 v3 事件；其他版本以 `unsupported_version` 失败并保留原文件不变，原生 Main 会话仍可正常加载。离线转换工具见[存储说明](subagent-storage.md#6-版本边界与离线迁移)。

## Capability

Capability 通过共享执行句柄创建内部 SDK 会话，不要求公开 Subagent 工具激活。公共会话与检索会话共用 ModelRuntime 桥和 Budget 截止计时，但保留不同业务规则：Subagent 交付任务结果，Capability 交付验证过的 refs。

Capability 的内部端口提供本会话的工具快照、显式激活和后台检索。显式工具和后台检索共用检索、发布前权限复核和先记录再激活的流程。后台检索绑定分支代次；树导航、Fork、会话切换或关闭撤销发布权，当前轮结束不撤销。同一 Capability 实例只接受一个后台检索；显式 `capability` 调用取消在途后台检索。取消后的后台槽等内部会话清理完成才释放。完成结果只提交新增 ref，提交不主动启动 Main 轮次。

Capability 与 Subagent 共用 `provider-session.ts` 的能力判断。Responses、Anthropic 与 Chat Completions 的工具和消息编码使用 Pi 原生 provider；Chat Completions 只有在两个明确的 compat 位开启时采用新增工具协议，同名 schema 替换仍可能重建前缀。详情见[Provider 传输行为](provider-transports.md)。Capability 沿用捕获的 thinking level。检索会话保留非 manual 的继承声明，由 tool-call hook 和无父执行句柄的占位工具阻止执行；同时沿用父会话实际延迟的声明集合，在 `on` 和 `only` 下均排除这些工具的声明，避免内部检索重发大型 schema。生效 Codemode 模式由 `capability/codemode-mode.ts` 读取分支上的预设覆盖（回退到 Pi 设置），并在 Codemode 激活且模式为 `only` 时将纳入投影的普通 `direct`/`both` 工具收紧为 `codemode-only`（同时隐藏其独立声明并在顶层调用边界拒绝直接调用），不改变启用集合、基础黑名单或 `direct-only` 工具权限。Main 与普通 Subagent 在成功压缩后淘汰本窗口未使用的发现成员，重建工具 checkpoint，并在当前请求的指引快照中提供本次淘汰通知；内部检索与 `/btw` 不独立执行淘汰。

Inherited 与检索会话保留独立本地 Session ID，Responses 请求仅替换原生默认 `prompt_cache_key` 为继承标识；既有自定义 key 与最终 payload hook 优先。`harness-cache-identity` 原生 custom 条目保存分支缓存标识，支持嵌套继承、恢复和续跑。Fresh 默认沿用自己的标识。观察器仅将有效非空字符串 key 写入 lineage；请求暂时使用 `cacheRetention: none` 或最终 payload 缺少 key 不改变继承身份。仅显式记录或安装 `key: null` 才持续禁用，最终 payload hook 仍可覆盖当前请求。Main 通过共享 ModelRuntime 桥观察本会话所有 provider payload hooks 完成后的最终 key，并写入当前分支；会话导航、关闭与已中止请求的围栏阻止晚到写入。观察范围限定于所属会话，摘要和其他会话不计入 Main 请求。

静态工具指引通过 SDK 的 `ToolDefinition.promptGuidelines` 提供。Capability 记忆、Preset 指令和可用性通知在 `before_agent_start` 写入原生 `systemPromptOptions.sections`，由 SDK 比较并持久化更新。同 turn 状态变化在外层工具结果边界合并为带内容的 `harness-context-sync` 消息，经 SDK 编码为 user；中途自动压缩或压缩后续跑即使状态未变，也重新提供当前非空状态。未变的普通工具循环不追加刷新消息，也不追加尾部 system。Main、普通 Subagent、内部检索与 `/btw` 从规范业务记录恢复当前状态，各自保留角色和权限边界。完整的强制提示词可抑制 Harness 系统段落，已持久化的 user 状态消息仍属于对话历史。SDK 管理工具声明、压缩和传输编码；指令文本不授予执行权限，不迁移旧放置记录，也不改写旧消息。

内部引擎为 `src/capability/agent.ts`，`manager.ts` 独立拥有在途检索的取消寿命，`session.ts` 装配检索专用 SDK 会话，`extension.ts` 负责注册、投影与发布。每次检索独立持有内存 SessionManager 和无外部资源的 loader；不进入 Subagent Actor／Job 管理，仍复用 SDK 执行清理及预算原语。manager 的 Set 仅持有尚未完成的检索，每次调用结束摘除信号监听和条目；切换／导航使已有调用失效，关闭同时阻止后续发布。公开注册入口为 `extensions/capability.ts`。唯一内部工具 `capability_step` 先增量接受已见 refs，再并行调用现有 Broker 搜索。内部选择先留在本次 Run，外层结束后统一保存、激活和投影。没有新增选择的 step 累计计数，上限默认为 3 加一次首轮额度，可配置 `capability.noSelectionLimit`；显式 finish 或达到上限后不再发模型请求。异常结束仍可交付此前已选成果，状态为 `partial`。具体语义和 Budget 见[内部批量检索](interface-contract.md#内部批量检索与增量提交)。

本地来源由宿主固定。远端审批实现前仅检索本地已注册资源，覆盖状态固定标明 `not_searched`。

搜索从当前已注册且符合权限的工具中排除已有可用工具。命名空间和 MCP 按成员筛选，没有可选成员的组不返回。Pi 可能在工具移除后保留声明，直到压缩；检索仍可返回这类已失去执行资格的工具。搜索不等待全部 MCP 后端，也不主动重连；原生连接完成后可再次搜索。交付前重新核对注册、资格和激活状态，移除不再符合条件的成员并重算分组数量。只有本次仍可交付的结果才写入发现记录；工具成员随后激活。

`capability_step` 的模型正文与完整诊断分开：首次命中只返回 ref、名称、短描述、类型及必要的路径或工具数量；同次发现的重复命中只返回 `repeatedRefs`。完整成员、接口和共同指引保留在宿主，选择整个 namespace 的语义不变。去重不跨发现调用，不把重复命中解释成空搜索。

本地检索由 `src/capability/broker.ts` 实现，复用 `minisearch@7.2.0`。排序默认使用标准 BM25（`k=0.9`、`b=0.9`、`d=0`），可通过 `capability.search.bm25` 直接配置库参数；默认降低重复词的得分增益并加强字段长度归一化，不自行实现评分公式。切词和小写处理使用库默认行为；不附加 CJK 分词、停用词、前缀匹配或模糊兜底。连续中文不做语言分词，不保证中文子片段、同义词或跨语言召回。

精确工具、命名空间、MCP 引用和 Skill 入口路径独立查找，不参与 BM25 排序。工具按成员建索引，按完整命名空间或 MCP 组返回，组分数取成员最高分；候选上限按组计数。Skill 先按名称和描述召回，默认最多打开 6 个候选文件，将每篇正文的前 60,000 字符加入索引后用同一检索库重排；候选与正文上限由 `capability.search.limits` 配置，详见[Harness 参数配置](harness-configuration.md#capability)。不扫描整个 Skill 目录的正文。字符截断限制索引文本，不是文件读取的字节上限。

Harness 用 `result-rendering.ts` 为没有专用结果渲染器的工具提供统一折叠，包括 Capability、Subagent 控制工具和动态 MCP 工具；已有专用渲染器保持不变。折叠按 10 个终端视觉行计数，不让单行长 JSON 绕过限制；通过原生展开键查看全部已交付内容。全屏模式下，工具结果复用 SDK 的左键切换，Subagent 的 `agent-delivery` 通知通过 `MouseRegion` 支持同样的展开／收起。通知按消息保存显示状态，重绘不重置，展开键切换时以全局状态为准；滚轮和拖动继续交给原生界面。标题保留发送者、状态和轮次。GUI 只展示模型可见的 `content`，不展示完整 `details`；渲染不改写模型输入或历史记录。接口已由原生声明或当前启用的 Codemode 查询入口提供时，模型正文只返回资源引用、名称、数量和接口入口，不重复整组参数；两种入口都不存在时保留调用所需接口。独立声明与 Harness Codemode 的 `prepareLoadout` 共用逐工具调用面和 schema 判定。再次选中已激活工具时，正文省略重复接口。部分交付通过有界的 `partialReason` 说明原因，完整诊断保留在 details 中。

`src/capability/codemode.ts` 注册 Codemode，使用 `@earendil-works/pi-codemode` 的沙盒、解析和声明渲染能力。`codemode-renderer.ts` 负责 TUI 展示。`native-discovery.ts` 在 MCP 注册时保留原始工具名，`tool-surface.ts` 以原名匹配配置，区分 Pi 统一标为 `deferred` 的两种调用面。会话内的扩展通过事件总线共享这份记录。

`codemode-modules/classifier.js` 和 `gen_image.js` 在沙盒内读取分支覆盖、选择候选并组装请求。宿主从当前配置提供默认标识，经 Pi 模型目录解析实际模型并汇总用量。`src/capability/codemode-images.ts` 为 `image()` 的展示输出和 `saveImage()` 的显式保存共用格式校验与排他创建。展示时逐张解码，去重表只在本次结果组装期间有效。显式保存由 Codemode 核对脚本快照与当前内置 `write` 执行资格，直接写入新图片文件，不经过嵌套工具调用。见[分类与图片生成](interface-contract.md#codemode-分类与图片生成)。

`codemode-catalog.ts` 统一判定资源准入与[名称优先级](interface-contract.md#原生发现入口与-codemode)。`prepareLoadout` 按 Pi 本次传入的启用集合判定冲突；钩子内读取的活动列表可能仍属上一次加载。宿主只保留冲突工具名供顶层调用和声明查询复用，执行时另查实时权限。提示词和沙箱分别按当前状态构建目录。脚本启动时确定普通工具集合，沙箱的 `ALL_TOOLS` 和 `tools` 使用这份快照。已准入的 pending namespace 就绪后，按名称查询、执行和错误提示只补入该 namespace 中获准的新成员，不重新加载其他工具。

受控模块加载（`src/capability/module-loader.ts`、`src/capability/module-runtime.ts`）在进入沙盒前解析静态字符串字面量的 `importModule(...)` 依赖图、校验路径与大小／深度／循环限制，并在沙盒内同步返回缓存的 `module.exports` 对象。`module-dependencies.ts` 按注册表和 MCP 原名解析 `@requires`，按当前作用域、黑名单和整批目录投影筛选成员。首次选择只预检 pending 命名空间的权限与名称占用，不授予调用权。宿主等待获准的连接，复核代次、项目信任与成员权限，通过 `tool-access.ts` 持久化动态选择，再从 SDK 实际可用的工具建立脚本快照。`sleep(ms)` 绑定当前执行取消信号、deadline 与代次围栏。顶层调用与活跃 Codemode 嵌套调用通过宿主维护的活跃 `toolCallId` 集合严格区分：非 Codemode 嵌套调用不能获得 `codemode-only` 权限，模型侧 `<capabilities>` 与发现结果不再暴露原始 Pi `exposure` 枚举。

宿主不从 Skill 文本猜测禁止事项、前置条件、静默失败、绑定关系或执行优先级，也不按未命中词项推断能力缺口。Skill 返回元数据和绝对入口路径，由 Agent 使用原生 `read` 阅读并理解正文。`src/capability/result.ts` 移除模型可见结果中的排序诊断；`src/capability/prompt.ts` 投影分支发现记忆。

`tool-access-replay.ts` 解析并重放分支事实，`tool-access-view.ts` 结合实时注册表与作用域构造单次操作的只读视图，`targets.ts` 负责精确名、组及前缀目标匹配，`tool-access.ts` 负责先落盘再应用 SDK 效果（命令与 RPC 共用）。完整裁定优先级见[工具权限管理](interface-contract.md#工具权限管理)。`SDK active` 是独立观察值，保留的声明不授予执行资格；记录失败与效果失败分别报告，同步结果读取 SDK 实际接受的集合。

Namespace 与 MCP 服务器在管理层使用统一的容器身份和目录视图；MCP 连接、认证与资源读取仍由其原生适配负责。容器元数据加载与具体工具成员分别重放：默认组选择只展开当前成员快照，`[ns]` 选择仅加载容器并要求同批显式成员。容器引用不是持续激活所有成员的规则；Namespace 黑名单才是持续覆盖成员的禁止规则。单个成员的取消或独立禁止不删除容器信息，也不影响其他成员。

容器共同指引与工具专属指引分别投影，不把整组说明复制到每个成员。`msg_write` 保留 Subagent 域归属，但通信指引不依赖创建或编排指引。无 schema 模式只改变模型可见的声明投影，不改变底层注册 schema、成员选择或执行准入；参数接口由 Codemode 按需读取。

Preset 快照建立当前基线并提供有期限的显式减项黑名单；切换替换该贡献，clear 保留已应用基线但结束 Preset 禁用。配置 `capability.blacklist` 提供启动默认项，分支黑名单操作管理当前用户选择。子会话可独立使用自身注册的工具，仅受祖先有效禁止及既有角色／深度约束，不把基线或按需激活视为 root-only 授权。

`admission.ts` 解析一次工具管理视图与作用域，供原生声明过滤、直接执行与 Codemode 共用。禁用与失去集合成员资格立即拒绝执行；独立声明按原有协议延迟到成功压缩时移除。SDK allowlist 和 `--exclude-tools` 仍独立限制注册及激活，原生 `--tools -name` 的原始减项没有公开读取接口，不从当前 active 集反推黑名单。

工具资格按设计只增不减，角色排除仍优先。每次同步目录投影只解析一次资格视图；不把快照跨请求或工具调用缓存。资格、注册和激活是三件不同的事。

发现记录按当前分支保存，不重复存储参数 schema；请求投影依据当前声明提供接口。严格工具 allowlist 可能拒绝不匹配的 MCP 成员。当前先写记录、再激活的顺序会让未激活成员残留在规范记忆中，后续投影可能再次展示它们。这是与成功获得能力才应累积的要求不一致的已知缺陷，详见[已知问题](known-issues.md#严格工具-allowlist-下的激活记忆不一致)。

## 模型用量归属

Capability 内部检索结束时，Harness 将本次检索新增的用量按模型写入调用会话。Subagent Job 结束时，根服务将该 Job 的新增用量写入 Main。每个嵌套 Job 都直接向 Main 记账一次。继承历史中的用量已由原会话记录，Harness 只读取本次运行边界之后的原生记录。

`kind` 标注来源：Capability 检索为 `capability`，Subagent Job 为 `subagent` 并以 `note` 记录 Actor id。子会话内没有模型身份的工具结果、压缩与分支摘要用量并入 Pi 自身成本分组使用的 `Tools/summaries`，使 Main 的总量覆盖整棵 Actor 树。

Pi 用 `usage` 条目更新会话统计；这些条目不进入模型上下文。已失去原分支写入资格的运行不向新分支记账。Codemode 自身的用量随工具结果记录。Subagent 路由分类的用量本次不计入 Main。

## Harness RPC 独立接口

端点仅持有一个客户端连接引用。多余的连接在请求分派前即被关闭。所有权持续到 socket 实际关闭为止（包括 FIN 之后仍有处理中请求或待写出响应的情况）；端点退役时会强制关闭该连接。重连会创建新的订阅，而不会转移旧的观察者。

独立端点由会话宿主装配，只在 `rpc` 模式创建。领域状态仍由现有模块拥有，RPC 复用 SDK Main、Capability、Subagent、Preset、审批和会话联系操作。`session/host.ts` 借用实际 `AgentSessionRuntime` 并提供 ResourceLoader 局部绑定；嵌入方保留正常 SDK 重绑回调和 runtime 所有权。完整宿主跨 Root 切换保留端点与连接，替换领域绑定并释放旧 Root 观察者；SDK Main 宿主观察者随真实 session 重新绑定。仅作为扩展加载时，如实报告输入准入与导航能力限制，不缓存 command context 模拟 SDK 控制。端点失败由宿主状态和 SDK 通知暴露。

## Shell 执行前检查

可选入口 `extensions/shell-preflight.ts` 装配 `src/shell-approval/extension.ts`。语法检查与权限审批使用独立配置，共用实际 Shell、命令前缀和工作目录。Pi 原生工具继续负责执行、输出和取消。

权限协调器由根会话持有，包含模式、代次取消信号和人工审批队列。子会话不重复加载该入口，通过原生事件总线取得所属根的检查函数；来源身份由宿主传入。等待人工审批通过子会话总线通知 Job 暂停活跃时间计费，总存活期限继续累计。

静态策略 command 从 stdin 接收 JSON，只返回允许、拒绝或待审批。配置接受全局 `shell.approval.ruleFiles` 文件路径列表，相对路径以全局 `harness.json` 所在目录为基准。根会话首次需要规则时通过配置生命周期读取并缓存正文；`/config reload` 或 `/reload` 重新加载。文件加载失败直接阻止执行，不转交自动审查或人工绕过。WASM 继续接收正文，不访问规则文件。

策略进程启动时清除 Harness 回调环境变量；进程失败、超时或无效输出转待审批。可选自动审查仅导入上游插件的公开 `/review` 模块，通过父 ModelRuntime 调用指定模型；不加载完整权限插件。

人工队列只展示一项，使用 Pi 的权限阻塞状态、可见通知与终端提示音。倒计时从展示开始，超时或取消均拒绝；下一项在原生界面关闭后展示。页脚独立显示权限模式，不替代审批组件。公开配置与边界见 [Shell 权限审批](shell-permissions.md)。

## Hooks 与配置生命周期

`config-lifecycle.ts` 持有按会话、工作目录与项目信任状态隔离的配置缓存槽与代次取消信号；切换工作目录或信任状态会清空旧缓存并中止在途加载。`/config reload` 顺序刷新已安装的叶子配置槽（`hooks.toml` 与 `shell.approval.ruleFiles`）；单槽刷新失败时保留同作用域内的既有有效快照。

`hooks/extension.ts` 在 Main 会话中装配三层 Hook 合并（全局 `hooks.toml`、分支 Preset Hook 快照、受信项目 `.pi/hooks.toml`），经 `tool-observation.ts` 观察顶层与嵌套工具结果，通过窄内部接口调用 Capability 的激活与后台发现，并共用 `classifier-client.ts` 运行后台分类。`hooks/override.ts` 管理分支静音记录，`hooks/inspection.ts` 提供 RPC 查询。

## 会话诊断

对持久化会话，`src/diagnostics.ts` 将诊断写入 Pi Agent 目录的 `stats/<session-id>.jsonl`。Pi 为每个 fork 分配新的会话 ID。新 fork 的诊断写入对应的新文件。会话内用 tree 切换节点时共享同一文件。

诊断文件名使用原会话 JSONL 的 `session` 头部 `id`。文件每行保存一个 `{ id, type, data }` 对象。行内 `id` 引用原会话 JSONL 的触发条目。同一条目触发多次执行时，多条诊断可以共用 `id`。各来源定义自己的 `data`，并在执行结束时追加一次。Harness 在触发时捕获目标文件；已绑定条目的后台执行切换会话后仍写回原文件。写入失败不影响原操作，也不自动重试。

- `capability.discovery` 保存触发原因、按执行顺序排列的查询与引用、step 反馈及最终结果。每步保留 `feedback`（工具返回的内容块）和 `result`（完整检索详情）。终止发现的 step 仍有工具返回，但 SDK 不再发起下一次模型请求。模型直接调用时，`id` 指向包含工具调用的 assistant 条目。Hook 触发时，Capability 沿用触发条目的 `id`，并独立写入一条发现记录。
- `hook.<name>.<hash>` 保存已匹配规则的决策和动作结果。`hash` 是规则内容 SHA-256 的前 8 个十六进制字符。Hook 引用启动轮次的消息条目或外层工具结果条目。后台发现受理后，Hook 记录受理结果。
- Codemode 的脚本参数和嵌套执行详情保存在原会话 JSONL 中。

诊断文件包含 query 原文。清理会话时可同时删除对应的诊断文件。进程在执行结束前退出，或 Pi 未生成触发条目时，诊断文件可能缺少当次记录。

## 代码与未迁移边界

`src/` 与 `extensions/` 生产代码为严格 TypeScript（`storage.ts`、`view.ts`、`routing.ts`、`job-budget.ts`、`pi-job-budget.ts` 位于 `src/subagent/`，`inherited-context.ts` 负责原生继承捕获，`prompt-text.ts` 提供缓存 getter，`skills.ts` 位于 `src/capability/`，`shell-preflight.ts` 位于 `src/` 与 `extensions/`）；`scripts/` 与历史测试用例（`test/*.test.mjs`）保持 MJS。

提示词正文存放在 `prompts/`；代码保留参数结构、动态装配、权限和生命周期判断。运行时只读取原命名的 `subagent-tools.json` 与 `subagent-turns.json`。共同 namespace 指引随工具提供，`create.guideline`／`list.guideline`／`signal.guideline` 与 `msg_write.guidelines` 只挂到各自工具；所有子会话注入 turns 的 `context`（自身与创建者的完整逻辑地址），Fresh 添加路由角色，Fresh 和 Inherited 均添加非空的 common，Inherited 另添加解析后的非空 inherited；后两段可在 `harness.json` 中逐层替换或追加。执行侧按 Job 渲染批次上下文（单成员只有共享 context，多成员附名册与协作提示），并使用 `msgWriteReminder` 与 `interruptionNotice` 作为内部收尾和中断说明。`native-runner.ts` 按已保留的路由身份识别模式，续跑不因当前 Job 是 continuation 而丢失 Inherited 定位。`prompt.ts` 负责原样拼装，参数说明按工具及数组项嵌套读取。字段与状态见[提示词装配](interface-contract.md#subagent-提示词装配)。正文在模块初始化时读取，修改后应重启 Pi，`/reload` 不保证刷新全部 ESM 依赖。

未交付的功能与待验收边界见[已知问题](known-issues.md)。
