# 提案：简化 Codemode 中的 MCP 工具名

状态：草案，暂缓实施。现行行为见[原生发现入口与 Codemode](../interface-contract.md#原生发现入口与-codemode)。

## 调用方式

工具命名空间保留在 `tools` 下。独立工具继续使用 `tools.read(...)`。MCP 工具拟使用 `tools.<服务器名>.<成员名>(...)`，不向 `globalThis` 注入服务器对象。

以 `github` 服务器的 `search_issues` 为例：

```js
// 当前 Pi 注册名对应的调用
await tools.mcp__github__search_issues({ query })

// 提议向模型展示的调用
await tools.github.search_issues({ query })
```

Pi 1.10 的沙箱按双下划线拆分工具名。现有脚本已可用 `tools.mcp.github.search_issues(...)`，也可在脚本内写 `const github = tools.mcp.github`。提案的收益在于缩短模型看到和使用的名称，尤其是带截断和哈希后缀的长名称。

## 名称与职责

- MCP 服务器名和工具原名用于识别来源、匹配 `toolExposure` 和调用远端工具。Harness 在注册时保留这对原名。
- Pi 注册名继续用于原生声明、宿主执行、权限检查和已有分支记录。模型供应商对工具名的长度限制仍由 Pi 处理。
- Codemode 目录从原始名称分别生成服务器段和成员段。脚本调用名通过目录关联到 Pi 注册名，不从截断或规范化后的名称反推原名。

名称处理分为三件事：

1. **语法规范化。** 为点号调用保留必要的字符转换，例如 `chrome-devtools` → `chrome_devtools`。脚本内的名称不因供应商的 64 字符限制而截断或追加哈希。
2. **冲突判定。** 服务器段按现有目录优先级参与名称和别名判定。不同服务器可各有 `search`。同一服务器内，若 `read-file` 和 `read_file` 规范化后同名，应明确报告冲突，不自动改名。冲突不能改变原生调用权限。
3. **保留成员语义。** 不自动剥离与服务器名相同的前缀。`git` 服务器的 `git_status` 和 `status` 分别写作 `tools.git.git_status(...)` 和 `tools.git.status(...)`。本提案不引入短名配置。

## Pi 复用边界

优先验证能否用 `github__search_issues` 作为沙箱工具名，复用 Pi 对 `tools.github.search_issues` 的成员访问和 pending 等待。Pi 根据工具名中的 `__` 构造访问路径，仅修改 namespace 元数据不足以改变调用方式。

Pi 的发现接口仍可能输出 `tools.github__search_issues(...)`。实现前应核对 `sections.codemode`、`ALL_TOOLS`、`api()`、`describe()` 和错误提示实际展示的名称。应确认模型照抄示例即可调用，调用记录仍能定位到正确的 Pi 工具。若必须另写一套代理或声明渲染器，应先重新评估收益。

## 实施前要验证的问题

- 名称大小写、数字开头和原名内含 `__` 时如何保留区分度？应同时检查 Pi 忽略大小写和标点的近似匹配，避免被拒绝的名称误调用其他成员。
- 同一服务器内的规范化冲突如何裁决？调换工具返回顺序后，调用目标应保持稳定。还应覆盖独立工具 `github__search_issues` 与分段路径占用相同沙箱名称的情况。
- 用真实 Pi 会话检查已就绪和连接中的服务器。成员无论在脚本启动前还是启动后注册，均应遵守相同的准入、黑名单和取消规则。验证 `only` 模式下冲突工具的独立声明与直接调用权限。
- 盘点使用 Pi 注册名的已有脚本和工作流模块，列出需要修改的调用点。保留 `tools` 前缀不能保证旧脚本继续可用。

待有高频 MCP 工作流后，用同一组任务比较现有写法、脚本局部变量和提议写法。分别统计目录、接口查询和脚本的 token 用量，以及名称误用与重试次数，再决定是否实施。
