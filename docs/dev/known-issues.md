# 已知问题与验收边界

本页区分已知缺陷、环境故障、待处理设计问题、未交付功能、平台验收状态与设计限制。当前行为见[接口契约](interface-contract.md)，模块职责见[当前架构](architecture.md)，保留中的审计证据见[RPC 与权限审计账本](reviews/rpc-permission-audit.md)。

## 已知缺陷

### Harness 升级不会自动替换已安装的 `pi-job`

`pi-job` 是 `go/` 中独立构建的原生异步 Shell CLI，不属于 npm 中的 Pi SDK 依赖。升级 Harness、Pi SDK 或 TypeScript 宿主代码不会自动替换 Pi agent 目录下已经安装的 `pi-job` 二进制；如果只重启 Pi，宿主可能继续使用旧的 Job 协议或生命周期实现。

升级包含 `go/` 异步 Shell 变更时，必须重新构建并安装配套二进制：

```sh
npm run install:async-shell
```

安装脚本只替换由 Harness 管理的 `pi-job` 资源，并拒绝覆盖其他来源的文件。当前工作区的 `dist/pi-job` 与 Pi agent 目录中的已安装版本仍可能因为手工安装、不同工作区或未执行安装命令而不一致；后续可以增加版本／构建指纹检查，在宿主启动或诊断中显式报告该不一致。

### 严格工具 allowlist 下的激活记忆不一致

Pi SDK 可能保留 MCP 注册，却拒绝激活不匹配 allowlist 的成员。例如 allowlist 只列出 `read`、`write`、`capability`，既不匹配目标 `mcp__*` 工具，也不保留隐藏的 `tool_search`。SDK 没有公开的激活资格预检接口，激活调用可以静默省略成员。

Capability 按实际激活集筛选公开结果，返回失败或部分成功。但先写入的 `capability-discovery` 规范记录仍可能包含未激活成员。激活调用抛出异常时也可能出现这类差异。该记录不授予执行权限，却可能让请求记忆提示一个未启用工具。

恢复办法是让 allowlist 显式匹配所需 MCP 工具，或使用保留默认工具的配置后重新发现。仅凭隐藏的 `tool_search` 是否存在，不能判断全部工具的激活资格。回归见 [capability-allowlist-mask.test.ts](../../test/typed/capability-allowlist-mask.test.ts)。

这项缺陷尚未修复，也不是 `harness.json` 中的可选策略。修复需要明确 SDK 激活资格或调整记录协议；当前没有激活探针、回滚或补偿状态机。

### 异步 Shell 超长单行输出使 monitor 长时间占用 CPU

`go/internal/asyncshell/output.go` 的 `OutputFilter` 在 `visible` 中按字符执行 `f.line += string(char)`（`output.go:168` 的 tab 分支同样）。Go 字符串不可变，长度为 L 的单行需要复制约 L²/2 字节；命令输出包含数 MB 的单行（例如 `rg` 命中压缩 JSON 文件中的一行）时，monitor 会在 `go/internal/asyncshell/tmux.go` 的 `pump()` 内持续占用 CPU，直到遇到换行才把文本写入 `output.log`。

在线观察到的两个 bash Job（输出各含 3 条约 1.5 MB 的单行）在子进程退出后分别耗时 361.6 s 与 784.7 s 才完成 finalize：`exit.json` 在子进程退出后立即落盘，而 `output.log`、`state.json` 与 `closed` 直到过滤结束才写出，期间 monitor 进程持续消耗 CPU。两条 Job 的耗时比值（2.17）与最大单行平方拷贝量比值（2.37）吻合；同机其余 259 个 Job 的最大单行均不超过 118 KB，最大单行 117,682 B 的 Job 耗时 3.2 s。以 1.54 MB 单行本地复现时，单个 Job 耗时 214.2 s。

影响与恢复：

- monitor 主循环的取消与超时检查在 `pump()` 返回后才执行，因此 `cancel.requested` 与超时都会被推迟到过滤结束；Job 最终记录为 `cancelled` 或 `timed_out` 且 `exitCode` 为 `null`，取消调用可能返回 `(operation outcome unknown) (cleanup outcome unknown; the owner/task fence is retained)`。
- 前台等待器等待 `closed`，bash 工具调用会阻塞至 monitor 完成；后台交付同样受影响，monitor 必须先完成过滤才能写终态，Job 在过滤期间保持 `running`，只是工具调用不必等待。
- 恢复方式是等待过滤结束，或在命令侧避免向转录输出超长单行（例如修正 `rg` 的排除规则或截断匹配行）。修复方向是改用 `strings.Builder` 或字节缓冲累积行内容，在换行与 `Flush` 时一次性取字符串；目前尚未修复。

## 已知环境故障

### macOS 常规临时目录与实机行为尚未验收

`macos-latest` CI 的 `npm run check` 已通过（[run 46023488895](https://github.com/111inhistory/pi-harness/actions/runs/46023488895)），但 runner 依赖 `/private/tmp` 保持临时路径简短规范；常规 macOS 临时目录与实机使用仍待验收。

早期在默认 macOS 临时目录下曾观测到三类路径相关故障（[af70eeb6](https://github.com/111inhistory/pi-harness/actions/runs/43160777427/job/130991157029)）：

- 共享 SDK 夹具对 `process.cwd()` 做前缀检查时，因 macOS 临时目录别名与规范路径不一致而拒绝 `PI_CODING_AGENT_DIR`。
- 含空格与非 ASCII 字符的异步 Shell 测试在长临时目录下触发 tmux `File name too long`。
- 受管 IPC 与 session-connect 用例在长临时路径下绑定 Unix Socket 时触发 `listen EINVAL`。

在常规 macOS 临时目录与实机完成验收前，不宣称全面兼容 macOS。

### Ubuntu CI 上的 PowerShell 语法检查

[run 43154191240 中的 Ubuntu 任务](https://github.com/111inhistory/pi-harness/actions/runs/43154191240/job/130970182267) 在修订版 `1f35ba2c` 于 `checks PowerShell through its AST parser when available` 用例失败。只要环境中找到 `pwsh` 或 `powershell`（包括 Linux），该测试就会运行。一条合法的 Unicode PowerShell 命令返回了 `ok: false`；该任务报告 1,033 通过、1 失败、9 跳过，而同一次运行的 Windows 任务通过。本地 Linux 环境没有安装 PowerShell 可执行文件因而跳过该用例，故本地全绿结果未覆盖此路径。

失败检查耗时 5,035 ms，超出了 5,000 ms 的解析器期限。启动或检查超时是合理猜测，但原断言只打印了 `false !== true`，没有结果码或诊断信息。确切原因尚未确认：日志无法区分 `checker_timeout`、启动失败还是解析器拒绝；目前仅记录该环境下的超时现象。

当前失败断言已补充平台、Node 版本、所选可执行文件、Shell 类型、结果码与解析器诊断信息。超时时间、可用性规则与生产行为未作改动。按用户要求，该路径的进一步复现与主动验证暂缓；失败问题仍待排查。

## 待处理设计问题

### `capability.lazySchemas` 在 `codemode.mode` 为 `on` 时静默不生效

`capability.lazySchemas` 与工具级 `[lazy]` 修饰符仅在 `codemode` 已激活且生效模式为 `only` 时生效，见 [lazy-schemas.ts](../../src/capability/lazy-schemas.ts) 与 [接口契约](interface-contract.md#工具权限管理)。当 `codemode` 已激活而生效模式为 `on`（默认设置或 Preset 指定的 `on`）时，延迟 schema 配置保持非活跃状态，运行时不发出提示。

在此状态下，匹配 `capability.lazySchemas` 的大型 MCP 服务器或工具组一旦被激活，其全部成员的参数与返回值 schema 会直接写入原生工具声明，造成请求上下文显著膨胀并触发提示词缓存未命中。即使当前会话已可通过 Codemode 的 `api()`／`describe()` 查询接口并执行这些工具，用户仍须将全局 `codemode.mode` 切到 `only` 才能隐藏特定工具组的 schema（对于大型 MCP，优先使用 MCP `codemode` 调用面）。

当前规避方式是在需要延迟 schema 的会话或 Preset 中启用 `codemode.mode = "only"`，或在不使用时通过黑名单限制对应大型工具组。后续需决定是否允许在 `codemode` 可用且模式为 `on` 时按配置独立隐藏命中组的原生声明，以及在配置因模式不匹配而失效时如何明确提示。

### 分类器模型切换需要按调用场景验收

不同分类器模型可以给出相同选项，但输出不同的概率。共享客户端能校验响应格式，不能保证分数在模型间可直接比较。对使用阈值的调用方，切换主模型或回退到另一模型可能改变最终动作。使用选项排序的调用方也需要验证选项是否稳定。此边界适用于 Hook 分类、Subagent 路由和后续新增的分类器调用。

[Capability 准入实验](../../experiments/capability-gate/README.md)的合成冒烟用例中，JEV 与 Gemini Decision 1 在一个缺少子 Agent 工具的样本上都选了 `discover`，概率分别为 0.95 与约 0.63。共用 0.8 阈值会使 Gemini 在该样本漏触发。实际场景的误触发率和漏触发率需用历史会话回放评估。

模型选择还需考虑使用量、费用和延迟。Gemini Decision 1 经 Magpie 使用 AI Studio 时，费用取决于实际用量和账户额度。更换模型、调整回退顺序或引入阈值时，应对每个受影响的调用场景重放代表样本，检查最终动作、误判和耗时。各场景的跨模型评测与阈值校准尚未建立。

### Preset 指引的模型可见命名

Preset 指引的模型可见区块名称暴露了配置来源等内部概念，可能使模型将其中指令误读为配置元数据或可选建议。该影响来自使用反馈，尚未通过对照评测量化。

后续整理提示词时，应隐藏 Preset 装配细节，优先复用已有指令承载位置，避免为改名再增加一层模型可见区块。内部配置、分支记录与来源追踪仍可保留 Preset 身份。

### Preset 应用没有跨 SDK 状态与分支记录的事务

Preset 应用先通过 SDK 设置模型和 thinking，再记录 Preset 快照。若模型设置已成功而快照追加失败，SDK 可能已记录新的模型状态，但当前 Preset 指引与状态仍来自旧快照。排除存储故障后重新应用目标 Preset 可恢复一致；系统不自动回滚模型状态，也不把整个应用过程声明为原子事务。

工具选择、Codemode 意图和默认基线增量由同一条 `preset-state` v2 记录持久化。SDK 模型、thinking 与工具同步属于运行效果；工具同步失败会单独报告，可显式重套同一 Preset 重试。

### `/tree` 移除恢复工具时会清理待注册工具

Pi 1.6.0 在移除已从目标分支历史恢复的活跃工具时，会清空仍待注册的工具集合。Harness 优先应用目标分支明确要求的移除；仅新增工具或无差异的切换会保留待注册集合。已清除的待注册工具可在下次由 Pi 重建恢复状态时重新获得。

### Provider 请求所有权与 compat 驱动的 thinking 变更

即使序列化后的消息前缀与缓存标识未变，修改生效的 thinking 配置仍可能使提供方的提示词缓存失效。这包括预算变更、thinking 启用/禁用切换，以及自适应 thinking 下的顶层 effort 变更。其可见代价是重新触发缓存写入或未命中缓存的输入计费。Anthropic 在 [thinking 与缓存](https://platform.claude.com/docs/en/build-with-claude/thinking-steering-and-cost#prompt-caching) 与 [提示词缓存](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#what-invalidates-the-cache) 中记录了这些影响以及受支持的逐消息 effort 替代方案。这是特定提供方的行为，并不意味着每次 thinking 级别变化都会使所有提供方的缓存失效。

适配必须遵循精确的 provider API 与显式的模型 `compat` 选项（包括 `supportsMidConvoEffort`）；仅凭自适应 thinking 本身不能作为能力判定依据。当前 Pi SDK 在多条传输路径上支持对话中 effort：其 Responses 适配器在开启对应 compat 选项且通过适用性检查（包括认证路径限制）后使用 `configuration_update` 条目；Anthropic 在其受支持路径且 thinking 保持开启时使用历史逐消息 effort 标记与固定的顶层 effort，禁用 thinking 时走另一条路径；Codex WebSocket 适配器在非输入请求参数不同时则会单独放弃增量 `previous_response_id` 复用。该延续性检查不保证提示词缓存复用。Harness 必须复用原生编码及其限制，不得根据 provider 名称、自适应模式或工具追加兼容位推断支持，也不得安装竞争编码器或在每次级别变更时轮换缓存 key。

尚未解决的设计缺口是 Harness 完整 provider 请求/缓存契约（包括跨 provider 路径的有效 thinking 配置）的所有权与验证。Capability 历史模型仅在固定 thinking 设置下检查转换后的 Responses 消息，并未观察完整出站 payload、自适应/关闭切换或在线缓存使用情况。请求投影由 Capability 扩展装配，而原生编码归属 provider 适配器。Provider 边界审查必须使用 SDK 钳位（clamped）后的有效值，区分普通预算、自适应 effort、关闭切换、原生增量 effort 支持与不支持路径。

目前尚未针对此缺口实现额外的 Harness 适配或执行在线缓存未命中复现。上述缺口属于已确认的设计与验证遗漏，保持 thinking 设置稳定可避免受影响路径上有文档依据的参数变更失效。

## 未交付功能

| 项目 | 当前边界 |
| --- | --- |
| 用户交互界面 | `/subagent` 已提供查看、`interrupt`／`stop` 控制和会话连接；可视化／交互式任务管理界面及通过用户命令直接向子 Agent 发送消息仍未交付 |
| Capability 远端审批 | 内部搜索只使用本地来源；没有远端审批界面，也不搜索、安装或自动加载远端候选 |
| 仅提供资源的 MCP 服务器发现 | 没有工具的 MCP 服务器不作为独立发现项 |
| 静态命令策略 Worker Thread 执行 | 静态命令策略当前按每次调用拉起子进程执行，每次都会冷启动并重新编译 WASM；后续可考虑在常驻 Worker Thread 中缓存已编译的 WASM 模块，在避免重复冷启动开销的同时保留超时强杀与主线程隔离 |
| 异步 Shell 运行中主动通知（`pi-job notify`） | 当前异步 Shell 仅在 Job 终态自动通知；后续可考虑支持 `pi-job notify '<message>'`，仅在受管 Shell 工具拉起的子进程树内通过继承环境生效，允许任务在结束前主动汇报里程碑或就绪状态，并需配套代次与终态归属校验、单条长度上限与频控，避免孤儿进程在切分支或退役后误唤醒或刷屏 |
| Work | 保留在 `experiments/work/`，不由主线扩展加载；交付形态未确定 |

## 待验收场景

默认回归使用真实 Pi SDK、本地模拟模型和离线 MCP 子进程。离线通过不等于真实提供方、多轮模型行为或长期运行验收。

- **Inherited 在线工具调用与压缩**：基础注册、延迟 MCP 和 Responses 声明链已有离线回归；动态激活后多轮调用、原生压缩后的实际工具调用仍需在线验收。
- **真实提供方的输入与行为**：精简 step 反馈的 JSON 完整性和大小已在模型请求中验证；提供方是否额外截断、角色选择质量和多轮遵循情况仍需实测。
- **长期资源与竞态**：退役、落盘失败和部分代次竞态已有回归；长时间压力、监听资源耗尽、强制终止点和插件取消导航的组合仍未完整覆盖。
- **跨 session 消息**：目录发布、原生 session name、存活校验、单帧写入、未知 session 拒绝与远端错误码透传已有两平台离线回归。Windows 的双 SDK 进程已验证显式连接、双向消息、忙时交接、原生压缩、树导航、reload 后继续收发和退出清理；真实提供方多轮行为、长期互发与资源压力仍需实测。IPC 目录必须保持本机私有：记录里的 `pid` 只在本机解释，跨机共享 `socketRoot` 不在设计范围内；跨机共享 durable session 历史不受此限制。
- **黑名单与工具集合在线组合**：完整 SDK 会话（真实 `createAgentSession`、真实 stdio MCP 子进程、离线模型）覆盖黑名单声明／执行／Codemode 限制、解除禁止后加入基线或按需激活的 MCP 调用与资源读取，以及祖先黑名单约束。真实提供方的缓存计费、真实资源读取、激活后 MCP 断连和长时间运行仍未验收。
- **Capability lazy schema**：离线 SDK 用例验证命中组 schema 不进入独立声明也不进入 `sections.codemode` 目录、`api()`／`describe()` 可取完整接口且脚本可执行、后续内部继承检索不重发这些 schema。真实提供方缓存命中、多轮模型遵循和长期保持未验收。
- **模型 Preset**：`/preset`、`--preset` 的模型切换、thinking、工具修饰符基于稳定基线、instructions 段落投影、分支指令快照恢复、`codemode.mode` 生效覆盖已有离线单测与离线 SDK 冒烟；真实 TUI 下的 `/preset` 选择器与 `--preset` 命令交互、真实提供方的模型切换与在线缓存仍未验收。
- **异步 Shell**：Linux tmux 与原生 Windows psmux 已通过真实 SDK 的离线回归，Windows 覆盖 Bash／PowerShell 入口、Main／Subagent 回调和取消清理。真实提供方多轮运行、长时压力与 Windows 进程查询不可用的故障注入仍未验收。Windows 全量测试中的 Bash 用例曾留下一次 `connect ENOENT` 注册拒绝记录，其管道可用性原因尚未证明。
  - **近期生命周期修复的验证范围**：本地在 Linux 验证进程组清理、取消与超时、`/fork` 时退役，以及 Escape 后保留后台完成通知并重开。[Actions 47169426915](https://github.com/111inhistory/pi-harness/actions/runs/47169426915) 的 Linux、macOS 和 Windows 门禁通过。PTY 进程组退出检查及对应回归只适用于 POSIX 后端。Windows 实机仍需验收本次修改后的 Job Object、psmux／ConPTY、取消终态、分叉清理和会话恢复。
  - **终端丢失**：Pi 1.10.0 检测到终端丢失后运行会话清理，最多等待 5 秒。这个期限可能短于 Job 取消所需时间。Windows 实机仍需验收这一退出路径，以及重开会话时清理结果未知的 Job 提示。
- **平台与用户边界**：当前 Linux、原生 Windows 与 macOS CI（短目录 `/private/tmp`）的完整离线门禁均已通过；Linux 与 Windows 的跳过项及基线版本见[审计记录](reviews/rpc-permission-audit.md)。常规 macOS 临时目录、macOS 实机、多用户切换与管道权限隔离仍待验收。

现有在线样本只证明记录中的具体场景，不替代当前调用链的完整验收。

## 依赖边界

ModelRuntime 桥依赖 SDK 的内部结构，升级 SDK 时应复核。子会话收尾通过 `takeQueuedMessages` 读取原生待处理队列；该辅助函数临时切换队列模式并使用探针。

`src/` 与 `extensions/` 生产代码使用严格 TypeScript；`scripts/` 与部分历史测试仍为 MJS。配置和提示词刷新规则见[Harness 参数配置](harness-configuration.md)与[提示词资产](../../prompts/README.md)。

## 设计限制

这些限制描述当前行为，不自动转为新增功能承诺：

- **CLI 工具负向意图不可观测**：`--tools -edit`（空格形式）是 SDK 原生初始选择修饰符，扩展没有公开 API 或事件可以读取该负向列表，也不能按活跃集缺失名称反推。因此 `edit` 只是不在启动基线中，后续 Preset `+edit`、发现或显式激活仍可再次启用它；需要持久禁止时应使用 `/capability blacklist` 或 Preset `-edit`。`--exclude-tools` 是 SDK 硬排除：工具不会注册，也无法激活，Harness 不得声称可以解除；`--tools=-edit`（等号形式）不是 SDK 的 `--tools` 语法，当前按未知选项报告。启动基线（`capability-tool-base`）只记录当时的活跃集，不承载负向意图。
- **离线权限转换**：运行时仅读取规范记录。显式转换工具支持已关闭 v3 文件中的扁平纯 manual 记录，并保留原生检查点 ID 与无关字节。黑名单、混合/组记录以及旧格式与规范格式混杂的文件会被原样拒绝。执行外部转换前必须先关闭活跃根及其所属子文件；备份或补齐其他文件并不能让活跃文件迁移变得安全。具体已完成与延后证据见[审计记录](reviews/rpc-permission-audit.md)。
- **恢复与写入**：Shutdown 不可取消。强制退出或清理失败可能留下原生对话而没有根终态，下次按中断恢复。没有跨文件事务，也不支持多个进程同时写同一根会话。
- **导航取消**：导航尝试会先停止子 Job。后续插件取消导航时，已停止的 Job 不回滚或自动重跑。
- **消息交接**：异常、断连或超时不证明消息未入队，不自动重发。普通消息可触发模型请求；子节点终态是内部唤醒，不作为消息投递。本项目不合并不同事件。跨 session 消息的 session 记录与 `from` 都是同用户本机进程的声明，不是认证；进程异常退出可能留下已失效的 session 记录，读取时按 pid 存活过滤，pid 复用时可能短暂误报。同一 durable session 不支持多进程同时打开；目录记录按 session ID 归属，重复打开时较早退出的进程可能删除后者记录。
- **异步 Shell 日志与恢复**：输出是终端转录。Windows ConPTY 可能折行和重绘，过滤文本可能含额外换行或重复字符。monitor 被外部强制杀死后没有自动恢复或通知补发；任务日志不自动按保留期清理，长期运行会持续增长。命令与增量读取说明见[异步 Shell](async-shell.md)。
- **能力记忆**：发现记录按分支累计，角色排除仍优先；请求投影重新核对当前资格。记录能否恢复依赖规范条目仍在当前分支，激活成功性另受上面的已知缺陷限制。
- **模型 Preset 与 Codemode 模式**：`codemode.mode` 无公开运行时写入通道，Preset 以分支记录覆盖本会话 Capability 的生效模式（Harness Codemode 宿主与 `lazySchemas` 读取），从下一次请求生效；当 Codemode 激活且生效模式为 `only` 时，纳入投影的普通 `direct` 工具会转为 `codemode-only`（隐藏独立声明并拒绝顶层直接调用），但不改变启用集合、黑名单或 `direct-only` 工具权限，也不影响其他读取 Pi `settings.codemode.mode` 的组件。`/preset clear` 只停止管理，不回滚 model／thinking／tools。恢复时依赖 Pi 原生运行状态，不强制重放 Preset 快照；应用后尚未发起请求就退出，工具集可能恢复为上次请求记录的 loadout。
- **MCP 发现与连接**：Capability 只搜索当前已注册工具，不等待全部后端，也不主动重连。注册或激活不表示服务持续在线；连接恢复沿用 Pi 原生行为和用户命令。
- **刷新边界**：根服务使用配置快照，已有 Job 保留原 Budget。提示词正文受 ESM 缓存影响，重启 Pi 是明确生效方式，`/reload` 不保证刷新全部依赖。
- **工具集变化与提示词缓存**：工具与 system 更新由 Pi 原生编码，并按模型 compat 选择追加路径。Chat Completions 的工具追加需要明确开启中途 system 消息与工具新增两个兼容位；标准端点仍重发顶层工具列表。同名 schema 更新在仅支持新增的路径可能重建前缀，未支持中途 system 消息的模型会折叠指引到头部。描述与共同指引变化使用增量段落，压缩则允许重建并收缩工具 checkpoint。详情见[Provider 传输行为](provider-transports.md)。前缀稳定和缓存标识相同不保证实际命中；不添加缓存断点或 TTL 策略。
- **缓存标识验收边界**：Main 在共享 ModelRuntime 边界观察最终 payload hook 结果，Inherited 与 Capability 检索会话通过自身 `streamFunction` wrapper 观察；有效 Responses key 按分支保存。离线回归覆盖钩子顺序、继承、落盘恢复、共享运行时和退役回调。任意第三方插件组合及真实服务商的长期缓存复用未全面验收；相同 key 不保证命中，详见[Provider 传输行为](provider-transports.md)。
