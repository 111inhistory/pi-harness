# Pi Harness

让 Pi 按需发现工具、并行委派多个子 Agent，并在本机多个会话之间协作。

## 核心能力

- 按需发现与工具管理：Agent 通过 `capability` 搜索本地已注册工具、MCP 工具和 Skill；用户可通过 `/capability` 管理基线、按需激活、黑名单与延迟 schema。
- 树状 Subagent 编排：声明共享上下文和若干具名目标，子 Agent 可继承父上下文（Inherited）或按角色路由独立启动（Fresh），通过 `msg_write` 协作。
- 跨会话协作：发现同一用户本机运行的其他 Pi 会话，连接后在 Main 之间互相发送消息。
- 模型 Preset 与 Hooks：通过 `presets.toml` 切换模型、思考强度、工具修饰符与专属指引；通过 `hooks.toml` 在启动或工具结果边界触发提示、激活或后台分类。
- 独立问答与异步 Shell：通过 `/btw` 在终端底部打开不污染主对话的临时问答；通过受管 Shell 与 `pi-job` 运行后台或 PTY 任务。
- 可选 Shell 检查与审批：通过 `extensions/shell-preflight.ts` 启用命令语法预检查、静态策略、自动审查与人工审批。

子 Agent 共享工作目录。并行修改代码时应按文件分工；需要隔离文件或测试状态时使用独立 worktree。

## 许可证与平台状态

本项目采用 [Mozilla Public License 2.0](LICENSE)。依赖及保留的第三方代码按各自许可证分发。

平台验收与已知限制以[已知问题与验收边界](docs/dev/known-issues.md)为准：Linux、原生 Windows 与 macOS CI（短临时目录）均已通过离线门禁；常规 macOS 临时目录与实机使用仍待验收。

## 开始使用

需要 Node.js 22.19.0 或更新版本（启用 Shell 自动审查可选包需 Node.js 24+），当前适配 Pi 1.7.0。跨会话协作支持 Linux 与原生 Windows；异步 Shell PTY 后端在 POSIX 使用 tmux，在 Windows 使用 psmux。

### 安装与启动

```sh
git clone https://github.com/111inhistory/pi-harness.git
cd pi-harness
npm ci
npx pi -e ./extensions/result-rendering.ts \
  -e ./extensions/harness.ts \
  -e ./extensions/capability.ts \
  -e ./extensions/btw.ts \
  -e ./extensions/preset.ts
```

Harness 复用 Pi 已有的模型配置与认证。在其他项目目录中使用时，将 `-e` 路径改为仓库内扩展的绝对路径。

### 持久注册

推荐把仓库作为 Pi 本地包安装，由 `package.json` 维护默认入口与 Skill：

```sh
pi install /path/to/pi-harness
```

更新仓库后重启 Pi（或执行 `/reload`）加载新入口；不要同时在 `extensions` 中重复登记包内已有入口。可选的 Shell 预检查与权限审批通过 `-e ./extensions/shell-preflight.ts` 或独立 `extensions` 条目加载。

### 插件入口

| 入口 | 职责 |
| --- | --- |
| [harness.ts](extensions/harness.ts) | 会话宿主、Subagent、Hooks、`/config reload`、会话通信、异步 Shell 与 Harness RPC |
| [capability.ts](extensions/capability.ts) | Capability 发现、工具访问控制、MCP 装配与 Main 缓存标识观察 |
| [preset.ts](extensions/preset.ts) | 模型 Preset 切换、专属指引与工具修饰符 |
| [btw.ts](extensions/btw.ts) | `/btw` 底部独立问答 |
| [result-rendering.ts](extensions/result-rendering.ts) | 工具结果与消息的视觉行折叠 |
| [shell-preflight.ts](extensions/shell-preflight.ts) | 可选：Shell 语法预检查、权限模式与人工审批 |

### 配置独立子任务的模型

Fresh 子任务需要 `subagent-routing.toml`（version 4）与全局 `harness.json` 中的 `classifier.models`。参考 [subagent-routing.toml](config/subagent-routing.toml) 与[配置说明](docs/dev/harness-configuration.md#fresh-routing-presets)配置角色和候选 Preset；Pi 用户目录默认为 `~/.pi/agent/`（可用 `PI_CODING_AGENT_DIR` 覆盖）。

## 常用命令

### Subagent 与跨会话协作

| 命令 | 用途 |
| --- | --- |
| `/subagent` 或 `/subagent list` | 查看当前会话的子 Agent 树、逻辑地址、角色、模型与状态（`--all` 展开全部） |
| `/subagent interrupt <id>` | 中断指定子 Agent 的当前原生执行，保留目标与 Job |
| `/subagent stop <id\|children>` | 结束指定子 Agent 或全部直接子节点的当前 Job |
| `/subagent sessions` | 列出同一用户本机存活的 Pi 会话 |
| `/subagent sessions connect <uid\|sessionId>` | 把目标会话联系信息交给当前 Agent 并启用 `msg_write` |

### Capability 工具管理

| 命令 | 用途 |
| --- | --- |
| `/capability` 或 `/capability list` | 查看当前会话已有工具（支持 `--activatable`、`--usable`、`--filter=`） |
| `/capability base list\|add\|remove` | 查看或修改工具基线 |
| `/capability activate\|deactivate [目标...]` | 管理按需激活集合；省略目标时打开交互式树形多选器 |
| `/capability blacklist list\|add\|remove` | 管理当前分支的工具黑名单 |
| `/capability help` | 查看完整目标语法（`mcp://`、`namespace://`、`[ns]`、`[lazy]`、`[no-lazy]`） |

基线、按需激活与黑名单按当前分支独立记录；优先级、容器加载与延迟 schema 规则见[工具权限管理](docs/dev/interface-contract.md#工具权限管理)与[命令说明](docs/dev/interface-contract.md#capability-命令)。

### Preset、Hooks 与配置刷新

| 命令 | 用途 |
| --- | --- |
| `/preset`、`/preset <名称>`、`/preset clear`、`--preset <名称>` | 选择、应用或停止管理模型 Preset |
| `/hooks stats` | 查看当前会话的 Hook、工具与分类器统计 |
| `/hooks mute\|unmute <id>`、`/hooks reset` | 在当前分支静音、取消静音或重置 Hook 覆盖 |
| `/config reload` | 刷新已安装的 `hooks.toml` 与 Shell 规则文件 |
| `/permissions ask\|auto\|yolo` | 查看或切换当前分支的 Shell 审批模式（需加载 `shell-preflight.ts`） |

### 临时问答与异步 Shell

- `/btw [问题]`：在全屏终端底部打开独立问答面板，沿用当前对话快照并阻断工具调用。Enter 提问，Shift+Enter 换行，Ctrl+C 取消回答，Esc 关闭面板。详情见[独立问答契约](docs/dev/interface-contract.md#btw-独立问答)。
- 异步 Shell：先安装后端（POSIX 使用 tmux，Windows 使用 `winget install --id marlocarlo.psmux --exact`），再在仓库执行 `npm run install:async-shell`。之后可通过受管 Bash／PowerShell 的 `background`／`pty` 参数或独立 `pi-job` CLI 运行后台任务，详见[异步 Shell](docs/dev/async-shell.md)。

## 更多资料

- [文档导航](docs/README.md)：开发文档与用户文档总入口
- [系统地图](docs/dev/map.md)：顶层结构与按任务反查代码／契约／测试
- [开发手册](docs/dev/dev-guide.md)：本地联调、构建测试与常见扩展路径
- [Harness 参数配置](docs/dev/harness-configuration.md)：全局与项目配置、Budget、Hooks 与 Preset
- [接口契约](docs/dev/interface-contract.md)：公开工具、命令与运行时行为
- [已知问题与验收边界](docs/dev/known-issues.md)：已知缺陷、平台验收与设计限制

参与开发前请阅读 [AGENTS.md](AGENTS.md) 与 [LESSONS.md](LESSONS.md)。
