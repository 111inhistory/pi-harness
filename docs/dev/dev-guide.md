# 开发手册

本文面向在本仓库写代码和调试的开发者，提供环境搭建、构建、测试、重放与常见扩展路径。工程决策方法与交付流程见[开发工作流](development-workflow.md)。

## 环境准备

- Node.js：22.19.0 或更新版本（启用 Shell 自动审查可选包需 Node.js 24+）。
- Go：构建或修改 `pi-job` 需要 `go/go.mod` 指定的 Go 工具链（当前为 Go 1.27+）。
- 终端后端：运行真实异步 Shell 测试在 POSIX 需要 `tmux`，在 Windows 需要 `psmux` 3.4.0+。
- 子模块：使用或测试静态 Shell 命令策略前初始化 `vendor/codex-command-policy`。

```sh
npm ci
git submodule update --init --recursive
```

`npm ci` 会通过 `prepare` 将 `core.hooksPath` 指向 `.githooks`，自动启用提交前的脱敏扫描、契约提醒与文档审计提醒。

## 本地联调

以仓库默认扩展启动 Pi：

```sh
npx pi -e ./extensions/result-rendering.ts \
  -e ./extensions/harness.ts \
  -e ./extensions/capability.ts \
  -e ./extensions/btw.ts \
  -e ./extensions/preset.ts
```

需要联调 Shell 预检查与权限审批时追加 `-e ./extensions/shell-preflight.ts`。

修改 `prompts/*.json` 或 `src/` 后重新启动 Pi；`/reload` 不会刷新所有 ESM 依赖。修改 `go/` 后重新构建并安装 `pi-job`：

```sh
npm run install:async-shell
```

## 常用构建与验证命令

```sh
# 完整代码交付门禁：tsc --noEmit + RPC Schema 校验 + 全量 Node 测试
npm run check

# 仅类型检查 / 仅 typed 套件 / 定向单文件（必须带 --test）
npm run typecheck
npm run test:typed
node --import tsx --test test/typed/hooks-sdk.test.ts

# Go 侧构建与测试
cd go && go test ./... && go vet ./...

# RPC Schema 修改后重新生成 JSON 并更新 schemas/SHA256SUMS
npm run schema:rpc

# 文档、JSON 与测试契约检查
npm run check:docs
npm run check:docs -- --audit
npm run check:json
node scripts/check-test-contracts.mjs --all
```

CI 会在安装 `go/go.mod` 指定的 Go 工具链后执行 `go test` 与 `go vet`，随后运行 Node 检查与文档检查；RPC Schema 工作流还会校验 `sha256sum --check schemas/SHA256SUMS`。

## PBT 失败重放与基准测量

三个核心模型测试（`native-lifecycle-model`、`parent-coordination-model`、`capability-history-model`）共享 `test-support/pbt.ts` 的环境变量控制：

```sh
# 按失败日志打印的种子与路径重放
PI_PBT_SEED=<seed> PI_PBT_PATH=<path> PI_PBT_COMMAND_PATH=<replayPath> \
  node --import tsx --test test/typed/native-lifecycle-model.test.ts

# 扩大本地样本量或命令上限
PI_PBT_RUNS=200 PI_PBT_MAX_COMMANDS=40 \
  node --import tsx --test test/typed/parent-coordination-model.test.ts
```

按需性能基准与堆归因命令见[测试架构与设计关联](testing.md#常见路径基准测量)：

```sh
npm run bench:common -- --output /tmp/common-paths.json
npm run bench:inherited -- --calls 1000 --children 3 --mode rpc --repeats 1 --output /tmp/inherited.json
```

## 常见扩展落点

- 新增或调整 `harness.json` 字段：在 `src/harness-config.ts` 更新类型、`DEFAULT_HARNESS_CONFIG`、`GLOBAL_ONLY_FIELDS`（若仅限全局）与合并校验；同步更新 `config/harness.json` 与[Harness 参数配置](harness-configuration.md)。
- 新增或修改 Harness RPC 方法：依次更新 `src/harness-rpc/contract.ts`、`src/harness-rpc/schema.ts`、对应 `src/harness-rpc/ports/*.ts` 与 `router.ts`；补齐 `schemas/fixtures/harness-rpc/` 夹具后运行 `npm run schema:rpc` 更新 `schemas/SHA256SUMS`，并同步[Harness RPC 线协议](harness-rpc-wire-spec.md)与[Harness RPC Schema](harness-rpc-schema.md)。
- 新增 Hook 条件、动作或统计项：更新 `src/hooks/{config,when,extension,inspection,stats}.ts`，若涉及工具观察事实则检查 `src/tool-observation.ts`；在[Harness 参数配置](harness-configuration.md#hooks)与[接口契约](interface-contract.md#hooks-与配置刷新)同步行为。
- 修改面向模型的提示词文本：编辑 `prompts/*.json` 并通过 `src/prompt-text.ts` 读取，同步[提示词资产](../../prompts/README.md)中的字段表，避免在业务代码中硬编码副本。
- 新增格式升级迁移：保持生产模块只读当前规范格式，在 `scripts/` 新增显式离线脚本（默认 dry-run，`--apply` 才写入并生成恢复备份）并在 `package.json` 登记 `migrate:*` 命令。
- 新增或重命名行为测试：在 `test/contracts.json` 关联对应的设计文档章节或缺陷证据，避免全量审计出现孤立测试。
