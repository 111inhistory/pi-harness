# 开发文档导航

本目录保存 Pi Harness 的现行开发资料、已知问题、未实现提案与仍有现实意义的审查记录。淘汰或已落地的方案直接删除，由 Git 历史留存。

## 地图与实操

| 文档 | 阅读目的 |
| --- | --- |
| [系统地图](map.md) | 顶层结构、扩展入口与按任务反查代码／契约／测试 |
| [开发手册](dev-guide.md) | 本地联调、Go 与 Node 构建、测试与 PBT 重放、常见扩展落点 |
| [项目范围](00-scope.md) | 核心目标、主线边界与待交付项 |
| [开发工作流](development-workflow.md) | 职责决策、算法边界、验证与变更后文档清理流程 |
| [文档写作约定](writing-guide.md) | 内容取舍、语言规则、代码注释、提示词与术语 |

## 架构与契约

| 文档 | 阅读目的 |
| --- | --- |
| [当前架构](architecture.md) | 模块所有权、生命周期、资源归属与写入边界 |
| [内部接口稳定性规范](internal-interface-guidelines.md) | 内部 port、SDK 边界、生命周期语义与耦合治理 reminder |
| [接口契约](interface-contract.md) | Capability、工具权限、Preset、Hooks、`/btw`、Subagent、IPC 与 RPC 的公开行为 |
| [Harness 参数配置](harness-configuration.md) | 全局与受信项目配置、版本化、Budget、Hooks、检索与 Preset 定义 |
| [Harness RPC 线协议](harness-rpc-wire-spec.md) | 语言无关的传输、信封、方法、订阅交接与夹具规范 |
| [Harness RPC Schema](harness-rpc-schema.md) | 机器可读 schema、方法映射、校验与生成入口 |
| [存储 v3](subagent-storage.md) | 根分支事件、批次与 Actor 身份、子会话写时复制与离线迁移 |
| [能力提示词记忆](capability-prompt-memory.md) | 规范分支记录、请求投影、压缩淘汰与发现边界 |
| [Provider 传输行为](provider-transports.md) | 增量工具 compat、对话中 effort 与缓存标识边界 |
| [异步 Shell](async-shell.md) | 受管 Shell、tmux／psmux 后端、输出截断、`pi-job` CLI 与宿主回调 |
| [Shell 权限审批](shell-permissions.md) | 语法预检查、静态策略、自动审查与人工审批 |
| [测试架构与设计关联](testing.md) | 测试依据、复杂度与资源验证、PBT 模型、基准测试与 `test/contracts.json` |
| [提示词资产](../../prompts/README.md) | `prompts/*.json` 字段清单、装配边界与修改生效规则 |

## 问题、提案与审查

- [已知问题与验收边界](known-issues.md)：未修复缺陷、环境故障、待处理设计缺口、未交付项、平台验收状态与设计限制。
- 未实现提案（`proposals/`，实现落地或放弃时删除）：
  - [Agent 发现与通信提案](proposals/agent-discovery-communication-proposal.md)
  - [Agent Preset 与 Seed 暂缓提案](proposals/agent-presets-proposal.md)
  - [Capability 业务 API 提案](proposals/capability-api-proposal.md)
  - [简化 Codemode 中的 MCP 工具名提案](proposals/codemode-mcp-naming-proposal.md)
  - [后台 Shell Job 管理提案](proposals/shell-jobs-management-proposal.md)
  - [独立外部编排提案](proposals/session-orchestration-proposal.md)
  - [Subagent 失败通知与原因分类提案](proposals/subagent-failure-notification-proposal.md)
  - [尾部文本工具接口提案](proposals/text-tool-interfaces-fallback-proposal.md)
- 有效审查记录（`reviews/`，问题闭环或基线过期时删除）：
  - [RPC 与权限审计账本](reviews/rpc-permission-audit.md)
  - [Capability 启用与缓存边界审查](reviews/capability-enable-cache.md)

## 实验目录

- [Work 实验](../../experiments/work/README.md)：暂缓的 Work 方案，主线不加载。
- [Jev 路由实验](../../experiments/jev-routing/README.md)：离线路由评估脚本与样本。
