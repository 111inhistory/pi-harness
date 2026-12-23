# 系统地图

本文提供 Pi Harness 的顶层结构与按任务反查索引，只描述稳定骨架，具体契约与配置默认值见对应主文档。

## 顶层结构

```text
Pi Host (TUI / print / rpc)
  ├── extensions/harness.ts          -> 会话宿主、Subagent、Hooks、配置刷新、异步 Shell、Harness RPC
  ├── extensions/capability.ts       -> Capability 发现、工具访问控制、MCP 边界、Main 缓存标识观察
  ├── extensions/preset.ts           -> 模型 Preset 切换、指引投影与分支状态
  ├── extensions/btw.ts              -> /btw 底部独立问答面板
  ├── extensions/result-rendering.ts -> 工具结果与 Subagent 消息视觉行折叠
  └── extensions/shell-preflight.ts  -> 可选：Shell 语法预检查与命令权限审批

共享底层能力 (src/)
  ├── session/          SDK runtime 借用、执行句柄、ModelRuntime 桥、退役围栏
  ├── config-*          harness.json / TOML 版本化存储、配置生命周期与叶子刷新
  ├── capability/       检索会话、MiniSearch Broker、工具集合重放、准入、延迟 schema、压缩淘汰
  ├── subagent/         Actor/Job 状态机、原生子会话、存储 v3、历史视图、路由与消息投递
  ├── hooks/            when 表达式、repeat、后台分类、分支静音与检查接口
  ├── diagnostics.ts   按会话文件追加诊断记录
  ├── preset/           Preset 解析、应用、版本哈希与分支快照
  ├── ipc/              Unix Socket / Windows Named Pipe 端点归属与 NDJSON 分帧
  ├── harness-rpc/      独立 RPC 端点、Schema 定义源、路由、端口与事件流投影
  ├── async-shell/      TS 宿主桥与结果呈现  <── IPC 回调 ──>  go/ (pi-job 原生 CLI + tmux/psmux)
  ├── shell-approval/   静态策略 (vendor/codex-command-policy WASM)、自动审查、人工队列
  └── tui/              /btw 面板与 Capability 树形多选器的共享布局与交互
```

通信端点：每个根会话最多绑定两个受管端点，同根消息直接走内存领域路由。

- `main.sock`：Agent IPC（跨 session Main 通信与异步 Shell 回调）。
- `harness-rpc.sock`：仅 `rpc` 模式下启用的独立结构化 RPC 端点。

## 按任务反查入口

| 想改的内容 | 核心源码入口 | 对应主文档 | 常用定向测试 |
| --- | --- | --- | --- |
| 配置字段、版本化或 `/config reload` | `src/harness-config.ts`、`src/config-storage.ts`、`src/config-lifecycle.ts`、`extensions/harness.ts` | [Harness 参数配置](harness-configuration.md) | `test/typed/harness-config.test.ts`、`test/typed/config-lifecycle.test.ts` |
| Capability 发现、检索或压缩淘汰 | `src/capability/{agent,broker,extension,prompt,pruning}.ts` | [接口契约](interface-contract.md)、[能力提示词记忆](capability-prompt-memory.md) | `test/typed/capability-broker.test.ts`、`test/typed/capability-history-model.test.ts` |
| 工具权限与 Codemode 宿主（base / dynamic / blacklist / surface / 模块加载） | `src/capability/{tool-access,tool-access-replay,tool-access-view,tool-surface,admission,codemode,codemode-catalog,codemode-renderer,module-loader,module-dependencies,module-runtime,lazy-schemas,command}.ts` | [接口契约](interface-contract.md#原生发现入口与-codemode)、[当前架构](architecture.md#capability) | `test/typed/tool-surface.test.ts`、`test/typed/codemode-host-acceptance.test.ts`、`test/typed/module-loader.test.ts`、`test/typed/codemode-module-dependencies-sdk.test.ts` |
| Codemode 分类、图片生成与保存 | `codemode-modules/`、`src/capability/{codemode,codemode-images}.ts` | [模型配置](harness-configuration.md#分类与图片生成模型)、[接口契约](interface-contract.md#codemode-分类与图片生成) | `test/typed/codemode-model-modules.test.ts`、`test/typed/codemode-model-sdk.test.ts`、`test/typed/codemode-images.test.ts`、`test/typed/codemode-host-acceptance.test.ts` |
| 模型 Preset 与分支切换 | `src/preset/*`、`extensions/preset.ts` | [接口契约](interface-contract.md#模型-preset)、[Harness 参数配置](harness-configuration.md#模型-preset) | `test/typed/preset-apply.test.ts`、`test/typed/preset-sdk.test.ts` |
| Hooks（`when`、分类、静音） | `src/hooks/*`、`src/tool-observation.ts`、`src/classifier-client.ts` | [Harness 参数配置](harness-configuration.md#hooks)、[接口契约](interface-contract.md#hooks-与配置刷新) | `test/typed/hooks-when.test.ts`、`test/typed/hooks-sdk.test.ts`、`test/typed/hooks-classifier-sdk.test.ts` |
| Subagent 生命周期、路由与消息 | `src/subagent/{runtime,root-service,native-runner,native-session,routing,delivery,surface}.ts` | [当前架构](architecture.md)、[接口契约](interface-contract.md#subagent) | `test/typed/native-lifecycle-model.test.ts`、`test/typed/parent-coordination-model.test.ts` |
| Subagent 存储 v3 与历史视图 | `src/subagent/{storage,view}.ts`、`scripts/*subagent-storage*` | [存储 v3](subagent-storage.md) | `test/subagent-storage.test.mjs`、`test/subagent-view.test.mjs` |
| 本地 IPC 与跨 session 通信 | `src/ipc/*`、`src/subagent/{listeners,session-directory,session-peers}.ts` | [当前架构](architecture.md#消息与回执)、[接口契约](interface-contract.md#跨-session-消息) | `test/typed/ipc-endpoint.test.ts`、`test/typed/cross-session-message.test.ts` |
| Harness RPC 协议与 Schema | `src/harness-rpc/*`、`scripts/check-rpc-schema.mjs`、`schemas/` | [Harness RPC 线协议](harness-rpc-wire-spec.md)、[Harness RPC Schema](harness-rpc-schema.md) | `test/typed/harness-rpc-schema.test.ts`、`test/typed/harness-rpc-application.test.ts` |
| Provider 传输、effort 与缓存标识 | `src/provider-session.ts`、`src/session-cache*.ts`、`src/request-instructions.ts` | [Provider 传输行为](provider-transports.md) | `test/typed/provider-session.test.ts`、`test/typed/session-cache.test.ts` |
| 异步 Shell 与 `pi-job` | `src/async-shell/*`、`go/internal/asyncshell/*` | [异步 Shell](async-shell.md) | `test/typed/async-shell-host.test.ts`、`test/async-shell-sdk.test.mjs`、`go test ./...` |
| Shell 语法预检查与权限审批 | `src/shell-preflight.ts`、`src/shell-approval/*`、`vendor/codex-command-policy/` | [Shell 权限审批](shell-permissions.md) | `test/typed/shell-approval-sdk.test.ts`、`test/shell-preflight.test.mjs` |
| `/btw` 问答与终端 TUI 组件 | `src/btw/*`、`src/tui/*`、`src/result-rendering.ts` | [接口契约](interface-contract.md#btw-独立问答) | `test/typed/btw-panel.test.ts`、`test/typed/tui-picker-input.test.ts` |
| 面向模型的提示词正文 | `prompts/*.json`、`src/prompt-text.ts` | [提示词资产](../../prompts/README.md) | `test/typed/prompt-text.test.ts`、`test/typed/tool-prompts.test.ts` |
| 内部接口与耦合治理 | 各领域 port、`src/session/*`、`src/subagent/*`、`src/capability/*` | [内部接口稳定性规范](internal-interface-guidelines.md)、[当前架构](architecture.md) | 依受影响领域选择定向测试 |

## 仓库目录速览

- `extensions/`：Pi 加载的 6 个公开扩展入口。
- `src/`：全部严格 TypeScript 生产模块。
- `go/`：`pi-job` 原生异步 Shell CLI 与 tmux／psmux 后端。
- `prompts/`：面向模型的 JSON 提示词资产。
- `config/`：使用合成占位数据的配置示例。
- `schemas/`：Harness RPC 生成物校验和（`SHA256SUMS`）与跨语言测试夹具。
- `scripts/`：构建、检查、基准测试与显式离线迁移脚本。
- `test/`与 `test-support/`：核心 TypeScript 测试（`test/typed/`）、历史 MJS 测试、PBT 支持与 `test/contracts.json`。
- `vendor/codex-command-policy/`：静态 Shell 命令策略与 Tree-sitter 解析 WASM 子模块。
