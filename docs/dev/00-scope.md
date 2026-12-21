# 项目目标与范围

Pi Harness 是基于 Pi SDK 构建的 Coding Agent Harness 扩展，核心目标是提供按需能力发现（Capability）、树状 Subagent 编排、受管本地 IPC 通信，以及可组合的 Preset、Hooks、独立问答、异步 Shell 与命令审批能力。

## 核心目标

### 1. Capability 按需搜索与工具管理

- 主 Agent 先理解任务与已有上下文，仅在存在明确能力缺口时调用 `capability` 检索本地工具、MCP 与 Skill。
- 检索过程和全量注册表对主 Agent 隐藏，仅交付筛选后的本地资源。
- 选中的资源通过分支上的 `capability-discovery` 规范条目累计保存，并在压缩后按使用窗口收缩未使用的动态成员。
- 工具访问由基线、按需激活和黑名单三层分支记录独立管理，权限校验与展示记忆分离。
- Codemode 在当前会话允许的范围内组合工具调用，支持同步加载可复用的 JavaScript 模块。模块不携带额外权限。

### 2. Subagent 目标导向协作

- 主 Agent 用共享上下文和若干具名目标声明一个批次；每个成员是持久 Actor，拥有独立原生对话、目标与稳定逻辑地址。
- 成员通过显式 `msg_write` 向创建者或同伴报告进度与结果；Job 终态是内部状态与唤醒，结果保存为 Job 记录与历史视图供按需读取。
- 父 Subagent 正常回复后，若仍有活跃直接子节点或未完成异步 Shell 任务，当前 Job 保持 `running`（parent-hold），暂停活跃时间计费并等待内部唤醒。
- 支持多层派生、Fresh 角色／Preset 路由、Inherited 上下文继承、层级 Budget 与三个独立的父节点直接子节点并发上限。
- `interrupt` 中止当前原生执行并在同一 Job 内继续；`stop` 结束当前 Job 并保留 Actor 与历史。

### 3. 受管本地 IPC 与 Harness RPC

- 专用工具 `msg_write` 按完整逻辑地址发送纯文本消息，SDK 原生 `write` 保持文件写入语义。
- 每个会话绑定唯一 Agent IPC 端点 `main.sock`（Windows 为对应命名管道），承载跨 session Main 通信与异步 Shell 回调；同根流量直接走内存领域路由。
- `rpc` 模式下额外提供独立结构化协议端点 `harness-rpc.sock`，暴露 Main、Capability、Preset、Hooks、审批、会话与 Subagent 操作及执行流订阅。
- 端点关闭前校验绑定时的 `dev`／`ino` 与有效 UID；最后一个端点释放后清理本根创建且已空的 session 目录。

### 4. 模型 Preset 与 Hooks

- `presets.toml` 预定义模型、思考强度、工具修饰符、模型专属指引与 Codemode 模式，通过 `/preset` 或 `--preset` 作用于当前 Main 会话，并由 Fresh 路由复用。
- `hooks.toml` 与 Preset Hook 在 `before_agent_start` 和 `tool_result` 边界按 `when` 规则或后台分类器触发提示、工具激活与后台发现，提供 `/hooks` 分支静音与 `/config reload` 配置刷新。

### 5. 独立问答、异步 Shell 与命令审批

- `/btw` 在全屏终端底部提供继承当前背景的临时独立问答，阻断工具调用。
- 异步 Shell 通过受管 Bash／PowerShell 与 `pi-job` 运行普通子进程或 tmux／psmux 终端任务，按增量输出并在完成时回调发起 Agent。
- 可选扩展 `extensions/shell-preflight.ts` 在 Shell 执行前提供语法预检查、静态策略、自动审查与人工审批。

## 待交付与实验状态

- 用户交互界面：`/subagent` 已提供树查看、`interrupt`／`stop` 控制和会话连接；可视化任务管理界面及用户命令直发子 Agent 消息仍未交付。
- Capability 远端审批：远端候选审批与安装流程未实现，当前仅搜索本地已注册资源，覆盖状态标明 `not_searched`。
- Work 实验：保留在 `experiments/work/`，不由主线加载。

## 非目标

- 脱离 Harness 的外部会话调度服务：外部编排（创建、恢复、定时检查）由独立项目承担，本仓库只提供发现目录与 Main 通信接口。
- 运行时向后兼容包袱：重构直接替换旧格式，生产模块只读当前规范版本；历史转换仅由 `scripts/` 中的显式离线脚本承担。
- 独立 MCP 重连守护：MCP 连接与重连由 Pi 原生机制管理。
- 文件系统沙箱：`read`、`write`、`edit` 保持 SDK 原生行为。
- 对结果未知的已提交消息自动重发：交接异常或超时不能证明消息未入队，仅明确同步拒收允许转入保留路径。

## 验证边界

生产代码（`src/` 与 `extensions/`）全部采用严格 TypeScript。默认自动化回归基于真实 Pi SDK、本地模拟模型与离线 MCP 子进程。平台验收现状与未验收场景统一见[已知问题与验收边界](known-issues.md)。

## 文档入口

- [项目入口](../../README.md)：安装、启动与常用命令
- [开发文档导航](README.md)：全部开发文档、活跃提案与有效审查
- [系统地图](map.md)：顶层结构与按任务反查索引
- [开发手册](dev-guide.md)：环境、构建、测试与扩展落点
- [接口契约](interface-contract.md)：公开工具、命令与运行时行为
- [当前架构](architecture.md)：模块所有权与生命周期边界
- [Harness 参数配置](harness-configuration.md)：配置文件、版本化、Budget 与 Hooks
- [已知问题与验收边界](known-issues.md)：已知缺陷、平台验收与设计限制
- [提示词资产](../../prompts/README.md)：提示词文件清单与更新规则
