# 提示词中的能力发现记忆

Capability 发现采用惰性机制，但选中的能力必须在会话压缩与嵌套工具调用中保留。

`src/capability/prompt.ts` 根据所选原生分支上的规范 `capability-discovery` 事实渲染当前 `<capabilities>` 段落。Capability 的通用用法独立于 SDK 的 `rules`，在分支首次生成 `capability-rules` 时确定；之后沿该分支恢复已有文本。动态工具和命名空间指引各有稳定的 section 名，由 SDK 比较并持久化，只追加变化的段落（含撤销）。SDK 原生工具声明及其自带指引仍由 Pi 管理。

## 持久化分支存储

每次成功或部分成功的发现均追加 `capability-discovery`，工具选择进入按需集合，Skill 与指引按分支投影。基线、显式按需激活、黑名单分别保存在 `capability-tool-base`、`capability-tool-dynamic`、`capability-tool-blacklist` 中，不伪装成发现成果，也不额外生成能力指引。运行时不读取旧权限格式；转换仅由显式离线工具执行，见[工具权限管理](interface-contract.md#工具权限管理)。

- 嵌套调用：当外层工具调用 `ctx.executeTool("capability", ...)` 时，内层发现记录直接写入分支。即使调用的外层工具丢弃或汇总了内层 `details`，该记录依然保留。
- 规范条目是唯一的记忆来源。投影不读取 `toolResult.details`，也不从较早的结果消息中重建记忆。
- 正常输入启动时从规范记录重建当前记忆。同 turn 发现变化在外层工具结果边界合并为 user 状态消息，因此外层吞掉嵌套结果仍能提供最新记忆。
- 先持久化后激活：Capability 在调用同步工具激活前，先将发现记录追加到分支中。

## 包含内容

- 工具与 MCP 组：ref、名称、描述、暴露方式、共享指示及选中的组成员。原生声明、Codemode 接口查询或降级结果元数据提供参数 schema；分支记录不重复保存 schema。
- 共享指示：每个已声明的命名空间均可通过原生指导段落输出其当前指示，包含 MCP 以及由用户直接启用的命名空间。仅当该生产者实际输出了该段落时，Capability 记忆才会省略此文本。否则记忆将保留这些指示，包括直接声明被隐藏的情况。两种情况下，工具结果文本均省略共享文本。
- Skill：绝对入口路径、名称和描述。宿主不从 Skill 文本中推断约束或关联。Skill 的 ref 即为其入口路径；模型通过原生文件读取理解指导。宿主不安装资源协议路由器，也不覆盖文件工具。
- 工具管理记录描述基线、按需选择和禁止，不重复投影为 `<capabilities>` 文本。工具接口由当前声明或 Codemode 查询提供，只有发现业务记录提供相应资源记忆。
- 启动默认黑名单：`capability.blacklist` 支持精确名、组及前缀目标，裁定优先级与覆盖规则见[工具权限管理](interface-contract.md#工具权限管理)。
- 有效启动基线包含已确认的 Preset 默认工具增量。当前 Preset 叠加或替换启动层，手动 base add／remove 覆盖 Preset 选择；分支手动黑名单、祖先禁止、角色／深度和 SDK 限制优先。基线与按需成员均按当前有效禁止判断调度，历史声明不授予调用权限。
- `/tree` 切换只同步目标分支的 Harness 工具差异，不追加历史。Pi 在移除已从请求历史恢复的工具时会清理其尚待注册工具集合；无差异或仅新增时保留该集合。
- 共享指导：在多次发现之间保留，即使某次选择未增加新工具。
- 远程覆盖范围：发现仅搜索本地资源。覆盖范围显式将远程搜索标记为 `not_searched`。远程候选资源绝不进入分支记录、系统段落或总结。

发现记忆从不授予执行权限。生成当前指令时对照当前注册表和调用方作用域核对成员；原生声明、活跃工具与执行准入仍是权威依据。

## 压缩与未使用能力淘汰

Main 和普通 Fresh／Inherited Subagent 在原生压缩成功后，若 `capability.pruneOnCompaction` 开启，或自上次压缩以来应用 Preset 移除过基线工具，则淘汰 Capability 发现或由 [Codemode 模块自动激活](harness-configuration.md#模块依赖自动激活)的未使用工具成员。模块激活只写动态选择，不生成发现记忆。当前有手动激活来源的成员不参加未使用淘汰，即使此前曾由模块自动激活或由 Capability 发现。基线移除由分支记录中的前后工具选择比较推导，仅触发下一次成功压缩的清理，不持久修改配置；只增加工具不触发。使用窗口从上一次压缩之后开始，到新检查点之前结束。已完成的直接工具调用结果与持久化的嵌套 Codemode 调用记录提供使用证据；仅提及工具或调用被拒绝不计入使用。系统不维护独立的运行时使用记录。

显式禁用工具与发现／Codemode 恢复路径予以保留。工具基线优先使用当前 Preset 快照中的工具选择，没有该选择时使用 Pi 设置的默认工具集；清除 Preset 后回到默认工具基线。切换 Preset 时保留的动态 Capability 工具不纳入基线。在窗口期内未使用的其他已发现成员会从激活集合中移除。组收缩至其保留的成员；空的 MCP 或命名空间组将失去其记忆和共享指示。Skill 留在记忆中。该策略不会断开 MCP 传输连接。

在变更激活状态前，先向分支写入一条 `capability-prune` 记录。发现回放按分支顺序折叠这些记录：旧的选择保持移除状态，后续发现可引入新的选择。某组成员跨多个检查点全部移除后，旧组指引也应移除；重新发现仅引入新记录的元数据，不恢复旧指引。回放从分支尾部累积后续移除项，每条发现只投影一次，不在每次 prune 时重建全部已累积记录。重新打开或切换分支遵循该分支上的记录。压缩失败或取消不产生淘汰记录。

适用的压缩边界在 `capabilities` 中提供淘汰通知，列出被移除的工具和组，并说明摘要中的引用属于历史记录、复用前需重新发现。中途自动压缩或压缩后续跑会重新提供当前非空状态，即使业务状态未变，也不能因去重而漏掉被压缩丢弃的同步消息。手动或空闲压缩不额外启动模型轮次。

当前工具负载（loadout）与权限状态决定声明的可用性。Harness 不会根据请求序号推断声明年龄，也不会在退役与重新引入之间刻意保留历史前缀。选择记忆与执行权限保持分离。

内部 Capability 检索与 `/btw` 不独立执行淘汰。它们的继承视图保留父会话的当前状态与边界通知。

## 原生发现边界

`extensions/capability.ts` 入口安装原生发现边界与 MCP 执行后端。它替换原生 MCP 发现入口，但不替换传输或认证。配套入口禁用原生 `tool_search`、全局资源列表以及默认的 `<mcp_servers>` 注入。

Codemode 由 Harness 独立宿主注册与维护，用于执行、组合调用与受控模块加载。其沙箱不注册 `searchTools`；`ALL_TOOLS`、`api(...)` 与 `describe(name)` 仅能看到当前已启用且受允许的工具、namespace、过滤后的 pending namespace 与已准入预置模块。`ALL_TOOLS` 包含简要描述；`api(...)` 与 `describe(name)` 按需返回完整接口（并在命中已准入 pending namespace 时于当前取消信号、deadline 和代次围栏内等待就绪）。实际的嵌套调用走 Pi 工具流水线并受活跃 Codemode 调用标识与 `ToolSurface` 约束。通用的 MCP 资源读取要求目标服务器具有当前已启用且受允许的入选工具。模型侧 `<capabilities>` 不再包含原始 Pi `exposure` 字段。

旧版原生 Codemode 声明可能在其描述中嵌入目录。请求投影会将这些描述替换为已注册的安全 Codemode 描述。这种迁移从请求中移除了原生元数据，但不会改写用户文本或已存储的历史记录。这可能会使旧的缓存前缀失效。正常的发现更新保留下文所述的前缀行为。

## 时序与缓存行为

静态指引使用 `ToolDefinition.promptGuidelines`；动态工具／命名空间指引、Capability 记忆、Preset 指令和可用性通知在 `before_agent_start` 同步到原生 sections。SDK 将变化持久化为 system 更新；没有变化的普通工具循环不注入 developer 或 user 尾部消息。

规范业务记录在重新打开、回退和继承后仍可恢复。过时的放置记录不再读取，不迁移或改写旧消息。SDK 原生提示词和检查点包含已经同步的 sections。Main、普通 Subagent、内部检索与 `/btw` 共享当前状态渲染，各自保留角色与权限边界。

已安装的 SDK 应用隐藏过滤与完整的强制提示词投影。完整的强制提示词优先并可抑制 Harness 系统段落；已持久化的 user 状态消息仍属于对话历史。Harness 不通过 provider hooks 绕过 SDK 边界。

必要的同 turn 发现更新通过 `harness-context-sync` custom 消息承载变化的段落和撤销通知，经 SDK 编码为 user。嵌套发现合并到外层工具结果边界；未变化的指引不重发。中止或代次切换后禁止晚到刷新写入。中途自动压缩和压缩后续跑重新同步当前非空状态，以恢复可能被压缩丢弃的信息。

原生描述、schema 和 `promptGuidelines` 由 SDK 管理；已经由活跃且声明的工具提供原生指引时，Capability 记忆省略重复共享文本，否则保留。实现不添加显式缓存断点；离线编码验证不代表服务端缓存命中或计费结果。详见[Provider 传输行为](provider-transports.md)。

## 待解决的 SDK allowlist 差异

严格的 SDK 工具 allowlist 可以在保留 MCP 注册的同时，拒绝激活与其不匹配的成员。仅缺少隐藏的 `tool_search` 并不能预判失败：匹配 MCP 成员名称的 allowlist 仍可允许激活。

Capability 在激活工具之前先写入规范的分支记录。宿主按实际激活集合过滤公开结果，但早期的记录可能保留未激活的成员。后续请求投影可能再次向模型提供这些成员。激活异常也会导致相同的差异。

这是“累积成功获取的能力”这一需求中尚未解决的缺陷，而非允许激活失败计为成功的策略。该记录不授予执行权限。触发条件与恢复方案见[已知问题](known-issues.md#严格工具-allowlist-下的激活记忆不一致)。

## 回归测试覆盖

- `test/typed/capability-prompt.test.ts`：当前规范记忆、命名空间说明、裁剪与作用域；`test/typed/capability-current-snapshot-sdk.test.ts`：真实 SDK 同轮更新且不写放置记录。
- `test/typed/capability-session-sdk.test.ts` 与 `test/typed/btw-session.test.ts`：通过真实 SDK 会话验证当前 Preset 继承、角色隔离以及阻断父执行。
- `test/typed/capability-history-model.test.ts`：通过生成的原生历史与视图变换历史，验证当前指令、业务状态恢复、调用方消息保留、活跃声明与执行权限；历史放置与全请求前缀保证已明确移除。
- `test/typed/capability-record.test.ts`：验证记录规范化、参数 schema 排除、分支序列化及覆盖范围报告。
- `test/typed/capability-nested.test.ts`：验证在外层工具省略内层结果时，嵌套工具调用仍可在分支上保留已发现的能力。
- `test/typed/capability-native-discovery.test.ts`：在两种扩展加载顺序下验证原生入口替换、选定 MCP 执行、带作用域的 Codemode 辅助函数、资源读取权限及后期服务器注册。
- `test/typed/capability-codemode-boundary.test.ts`：验证在不修改用户文本的前提下移除历史目录、精简目录、完整显式接口查询、沙箱快照以及取消后的 Worker 准入。
- `test/typed/capability-feedback-sdk.test.ts`：在真实 SDK 模型请求中验证完整且紧凑的反馈，并在仅传 ref 重复调用后验证完整命名空间选择。
- `test/typed/capability-allowlist-mask.test.ts`：复现宿主写入选择记录后激活失败的未决 SDK allowlist 场景。
- `test/typed/capability-main-default-activation.test.ts`：验证 Main 在没有 `msg_write` 的情况下启动，且 Capability 激活 Subagent 命名空间。
- `test/typed/capability-enable.test.ts`：验证命令解析、活跃注册表目标解析、先写记录再应用效果顺序、按目标拒绝、幂等性、写入失败不激活并报告、选择器及其取消操作和完成态。
- `test/typed/capability-provider-prefix.test.ts`：在 Provider 边界验证启用操作是追加而非改写，验证投影无多余内容，并测量 Pi 自身的提示词段落补丁。
- `test/typed/capability-mcp-reconnect.test.ts`：验证原生 `/mcp reconnect` 注册的工具可浏览且可启用、被撤销的注册被拒绝，以及 `blacklist` 依然约束新注册。
- `test/typed/cross-session-reply-activation.test.ts`：验证接收消息仅激活 `msg_write`、回复能够送达、不写入显式启用记录，且重复接收保持幂等。
