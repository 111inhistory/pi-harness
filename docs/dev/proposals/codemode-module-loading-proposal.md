# 提案：Harness Codemode 宿主、工具调用面与模块加载

状态：待审阅。

本文提出将 Codemode 的宿主语义从 Pi 原生 Codemode extension 中拆出，同时继续复用 `@earendil-works/pi-codemode` 提供的 QuickJS 沙盒、脚本解析、声明渲染与 discovery 基础能力。本文还定义可维护的工作流模块、模块说明、可取消等待以及现有 `store()`／`load()` 的使用边界。

## 背景与问题

Pi 1.10 的 Codemode 具备工具 discovery、namespace、`api()`、工具／namespace describe、pending namespace 和延迟 MCP 工具能力。Pi 的原生实现适合通用 Coding Agent，但 Harness 还需要表达自己的能力面和权限语义：

- 工具是否允许模型直接调用；
- 工具是否允许 Codemode nested call；
- 工具是否同时支持两种入口；
- 工具是否需要 Capability 先发现和激活；
- 参数与返回 schema 是否常驻 prompt；
- Codemode 内部调用是否受当前分支、黑名单、审批、Subagent 作用域和代次边界约束。

Pi 的 `exposure` 不能单独承担这些语义。特别是 MCP 的 `exposure: "codemode"` 在 Pi 中映射为注册工具的 `exposure: "deferred"`：工具初始不声明，但仍可能通过 `tool_search` 被加载成 direct tool。因此它表达的是 Codemode-first 的延迟加载，而不是真正的 Codemode-only。

Harness 需要的调用面至少包括：

```text
direct-only   模型可以直接调用，Codemode 不可以调用
codemode-only Codemode 可以调用，模型不能直接调用
both          两种入口都可以调用
hidden        两种入口都不可以调用
```

这些调用面与 discovery、schema 展开、MCP 连接时序是不同维度，不应继续由一个 Pi `exposure` 字段隐式决定。

## 目标

1. 由 Harness 负责 Codemode 的宿主策略、工具调用面、权限准入和 prompt 投影。
2. 继续复用 `@earendil-works/pi-codemode` 的 QuickJS 沙盒、脚本解析、声明渲染和 discovery 纯函数。
3. 让 `codemode-only` 成为真实的执行约束，而不只是隐藏 native declaration。
4. 将工具调用面、工具发现、schema 展开和 Capability 激活分开建模。
5. 为 Codemode 提供受约束、在沙盒内同步返回模块对象的工作流模块加载能力；模块格式不以严格 TypeScript 类型检查为前提。
6. 让预置模块通过 Skill 和模块自身的声明文档提供说明，不把模块强行纳入 Capability 工具发现协议。
7. 继续使用现有 `store()`／`load()` 保存少量分支级模块配置；不新增第二套 global store。
8. 提供绑定当前执行取消信号和截止时间的 `sleep(ms)` 原语。

## 非目标

- 不重新实现 QuickJS、Codemode parser 或工具 schema 的 TypeScript declaration renderer。
- 不把模块注册成 Pi 工具。
- 不让模块加载改变工具权限、active tool set、native declarations 或工具 surface。
- 不把所有模块源码注入 system prompt。
- 不把模块变成 Capability 的持久化能力记录。
- 不会支持任意 Node.js `import`、`node_modules`、宿主模块或动态网络加载。
- 不把 `store()`／`load()` 扩展成通用数据库、secret vault 或跨分支事务系统。

## 架构边界

### `pi-codemode` 基础层

继续复用：

- `CodemodeSandbox`；
- `parseCodemodeSource`；
- `renderToolSample`、`renderToolSignature` 和 output schema 渲染；
- discovery 的工具和 namespace 渲染能力；
- Codemode source grammar 和执行错误分类。

这些模块只处理沙盒和接口渲染，不决定 Harness 的权限或工具 surface。由于 Pi discovery 的 catalog 类型只描述工具和 namespace，模块条目由 Harness host 作为第三类本地声明补充，不要求把模块伪装成工具。

### Harness Codemode Host

由 `src/capability/codemode.ts` 提供，但不再把 Pi 的 `createCodemodeExtension()` 作为语义权威。Host 负责：

- 注册唯一的 `codemode` model-only 工具；
- 建立当前请求的 Codemode catalog；
- 生成 `sections.codemode`；
- 给沙盒安装 `tools`、`models`、统一 discovery、`importModule()`、`sleep()` 和现有 `store()`／`load()`；
- 将 nested call 送入当前 Harness admission；
- 绑定当前分支、AbortSignal、deadline、generation 和 Worker 限制；
- 记录 Codemode nested call 观测；
- 在执行前准备当前允许的模块源码和模块依赖图。

### Harness Tool Surface

内部将工具访问策略视为独立的 surface，而不是直接把 Pi `exposure` 暴露给模型：

```ts
interface ToolSurface {
  readonly direct: boolean;
  readonly codemode: boolean;
  readonly discovery: 'native' | 'namespace' | 'search' | 'hidden';
  readonly schema: 'inline' | 'on-demand';
}
```

这不是首版必须公开的接口，而是要求实现拥有明确的事实模型。`ToolSurface` 的事实源由 Harness 的工具注册／MCP 配置归一化层维护：

- MCP 原始配置中的 `exposure` 必须在传给 Pi 之前被读取并保留；不能依赖 `pi.getAllTools()` 事后恢复，因为 Pi 已将 MCP `codemode` 擦除为 `deferred`；
- Harness 注册的 extension tool 必须在注册时声明调用面，不能从 Pi 的最终 `ToolExposure` 猜测；
- 对于没有 Harness 元数据的第三方 extension tool，默认归一化为 `both`；不能因为缺少 Harness 私有 metadata 就拒绝正常扩展，也不能把 `deferred` 当成 Codemode-only 的证据。

首版的约定映射为：

```text
Pi model-only       → direct-only
Pi direct           → both（除非 Harness policy 明确覆盖）
MCP codemode        → codemode-only
MCP deferred        → both，discovery=search
Pi hidden           → hidden
```

`deferred` 只是加载／发现策略，不是调用面。`MCP codemode → codemode-only` 是 Harness 的语义映射；Pi 收到的仍可能只是 `deferred`，所以必须在 Harness 自己的归一化记录中保留原始值。没有原始 MCP `codemode` 记录时，不能从 Pi 的 `deferred` 反推出 Codemode-only。

资源名称注册使用固定顺序而不是异步完成顺序：

```text
Harness 核心工具
→ Harness 包内模块
→ agentDir 模块
→ extension tools
→ MCP namespace / tools
```

较低优先级资源与已经注册的名称或别名冲突时直接拒绝；已有资源继续可用。多个 MCP 之间则按配置中的稳定顺序尝试发布，不能由网络连接完成先后决定最终名称所有权。统计／diagnostics 后续可以记录这类拒绝，但不参与裁决。

`codemode.mode === 'only'` 是执行策略，不只是 prompt 投影：对于被该模式纳入 Codemode projection 的工具，`surface.direct` 设为 `false`，并在顶层模型 tool call 边界拒绝直接调用。未被该模式纳入的基础工具不因一个全局 prompt 选项而自动改变权限。

## Codemode-only 的强制边界

Codemode-only 不能只靠不写入 native declaration 来实现。所有工具调用都必须经过统一 admission，并区分调用来源：

```text
顶层调用：event.parentToolCallId === undefined
  需要 surface.direct === true
  需要工具 active 且通过当前 branch / blacklist / scope admission

嵌套调用：event.parentToolCallId !== undefined
  parentToolCallId 必须属于当前仍活跃的 Codemode invocation
  需要 surface.codemode === true
  仍需通过当前 branch / blacklist / scope / MCP admission
```

仅仅检查 `parentToolCallId !== undefined` 不足以证明调用来自 Codemode；其他工具的嵌套调用不能因此获得 Codemode 权限。Host 应维护当前 Codemode invocation 的活动 ID 或等价的受控 call-context token，并把它传给 nested execution。

如果模型尝试直接调用 Codemode-only 工具，必须在 `tool_call` 边界拒绝；如果脚本尝试调用 direct-only 工具，必须在 nested execution 边界拒绝。Prompt 投影只负责让正常模型行为更容易，不能代替执行准入。

模型不应看到 Pi 内部的 `exposure: "direct"`、`"codemode"` 或 `"deferred"`。模型侧只获得行为描述、native declaration 或 Codemode catalog，例如：

```text
通过 Codemode 使用；先用 api("工具名") 获取完整接口。
```

## Codemode catalog、api 与 pending namespace

Codemode catalog 只包含当前已经通过 Harness admission、允许由 Codemode 访问的工具和 namespace。`api()` 的模糊搜索、`searchTools()` 和统一的 `describe()` 不能接收全局未激活的 deferred 工具表，否则会绕过 Capability 的发现／激活边界。

Harness host 需要明确维护：

- `tools`：当前可执行的 Codemode tool declarations；
- `namespaces`：当前可见 namespace；
- `pendingNamespaces`：已获准、但 MCP server 尚未完成连接的 namespace；
- `modules`：可导入并有说明的模块条目。

对 pending namespace：

1. 只有通过当前 Capability／surface policy 的 namespace 才进入 Codemode section；
2. `api("namespace")`、`api("namespace.tool")` 或 `describe(...)` 命中 pending namespace 时，Host 负责等待对应 MCP server 在当前 deadline 内完成连接，再用更新后的准入 catalog 返回结果；
3. 脚本尝试调用尚未注册但属于已准入 pending namespace 的工具名时，nested admission 可以接受该 namespace-scoped call，并由 MCP adapter 等待注册；
4. 未获准的 pending namespace 不出现在 catalog，也不能通过名称调用；
5. 等待和注册必须继承当前 AbortSignal、deadline 和 generation，旧代次的晚到注册不能写入当前 Codemode 结果。

当前 Pi `CodemodeExecuteOptions.pendingNamespaces` 或等价的 sandbox 接口应接收过滤后的 pending namespace，不得把 Pi 的全局 pending 列表原样暴露给沙盒。

### 模块 discovery

模块说明与工具 discovery 共享 `api()` 入口，但模块不被伪装成工具。Host 可以在 discovery catalog 上增加本地 module entries：

```text
api("cua")                  返回模块的导入方式、导出签名和文档
api({ query: "截图稳定" })  在已允许的工具、namespace 和模块说明中搜索
```

统一提供 `describe(name)`，用于精确取得一个工具、namespace 或模块的声明。它与 `api()` 共享 discovery contract，但职责不同：`api()` 用于搜索和候选发现，`describe()` 用于对一个已知名称返回完整声明。模块 discovery 只列出预置 Skill 声明以及当前允许的模块，不把任意 workspace 路径自动加入全局搜索。

模块的用途、导出函数、参数、返回值、配置方式和限制应适当保留在 Skill 或模块声明文档中。完整的模块声明格式仍待后续阶段确定；当前实现的 `describe()` 只返回已准入模块的稳定名称和来源类型，不伪造尚未建立的导出签名，也不返回源码全文。源码仍只在脚本显式 import 时加载。

`describe()` 的名称解析依赖 Harness 的全局资源名称注册表，而不是通过实体类型猜测：

```js
describe('github');
```

工具、namespace 和模块在进入 Harness catalog 时共同占用模型可见的名称空间。加载或注册新资源时，如果其名称或别名已经被任意已注册资源占用，必须直接拒绝新资源；不得自动追加后缀，不得用 `t__`、`ns__` 或 `mod__` 前缀掩盖冲突，也不得让后注册资源覆盖先注册资源。已有资源继续可用，拒绝结果必须明确指出冲突名称、已有资源类型／所有者和被拒绝资源类型／来源。

这一规则只针对 Harness discovery 和 import 所使用的资源名称；Pi/MCP 的底层工具名仍按其运行时契约保留。资源名称一旦注册成功，应在当前 catalog 生命周期内保持稳定，避免模型已经生成的 `describe()` 或 `importModule()` 调用因自动改名失效。

`describe()` 返回的结果带有实体类型，供脚本按结构处理：

```ts
type DescribeResult =
  | { kind: 'tool'; name: string; /* 工具声明 */ }
  | { kind: 'namespace'; name: string; /* namespace 成员 */ }
  | { kind: 'module'; name: string; /* 导出签名和文档 */ };
```

由于注册阶段已经拒绝重名，模型不需要记忆 `describeTool()`、`describeNamespace()` 和 `describeModule()` 三套入口，也不需要使用类型前缀消解正常的名称冲突。`api()` 的搜索结果应返回可直接传给 `describe()` 或 `importModule()` 的稳定名称。

## Schema 投影

`outputSchema` 继续沿用 Pi 的工具契约：

- 工具定义上的 `outputSchema` 描述 `structuredContent`；
- `describe()`／`api()` 将工具的 output schema 渲染为 TypeScript `Promise<...>` 返回类型；
- 没有 output schema 的工具按文本返回；
- MCP 工具保留其 structured result 语义。

`capability.lazySchemas` 暂时保留，但收窄为 schema projection 策略：

```text
schema: 'on-demand'
```

它不再模拟 Codemode discovery，也不作为 Codemode exposure 的替代品。对于大型 MCP，优先使用真正的 Codemode-only surface；只有需要额外隐藏已授权 direct/both 工具 schema 时，才使用 lazy schema projection。

## 模块加载

### 模块来源与路径

首版支持两类来源：

1. Harness 随附的预置模块目录；
2. 当前 workspace 内、由模型通过普通文件工具创建的 JavaScript-compatible 模块。

预置模块通过稳定名称加载，例如 `cua`。Workspace 模块通过相对于当前会话 `ctx.cwd` 的受控相对路径加载，例如 `./helpers/cua.js`；其路径边界复用 Harness 已有的 workspace root 定义，不直接以进程 `cwd` 重新推导。Workspace 模块不需要先登记到 `store()`；路径白名单不会因此增加安全边界，Host 每次加载时直接执行 realpath 和 workspace boundary 校验。`store()`／`load()` 只用于模块运行期配置或普通脚本状态。

模块内部的相对导入相对于发起导入的模块目录解析，而不是相对于主脚本或进程 `cwd`。预置模块名与 workspace 相对路径使用不同的 resolver：`importModule('cua')` 只解析预置／`agentDir` 模块，`importModule('./helpers/cua.js')` 只解析 workspace 文件。

首版的模块契约以 JavaScript-compatible 源码为准，使用 JSDoc 或 Skill 提供接口说明；不要求严格 TypeScript，也不把 `stripTypeScriptTypes()` 当作类型检查器。若未来需要接受可擦除 TypeScript 语法，应作为独立的输入格式扩展，不改变模块运行时契约。

### 同步加载 API

模块加载在沙盒 API 中同步返回模块对象，调用语法保持显式且略微冗长：

```js
const cua = importModule('cua');
const helper = importModule('./helpers/cua.js');

const result = await cua.capture({ scale: 0.75 });
```

“同步”只表示 `importModule()` 在脚本内不返回 Promise；模块函数本身仍可返回 Promise。Host 在调用 `CodemodeSandbox.execute()` 之前解析模块依赖图、校验路径、读取源码并完成受控转换，然后把当前执行允许的模块工厂装入沙盒。这样不会依赖 QuickJS globals 传递函数对象，也不会在执行中用异步 Host bridge 读取文件。

首版不支持静态顶层 `import` 语法。模块之间显式使用同一个 `importModule()`，并通过明确的导出对象暴露 API：

```js
const formatting = importModule('./formatting.js');

async function capture(options) {
  return formatting.normalize(await doCapture(options));
}

module.exports = { capture };
```

该语法有意比原生 ES module 稍显冗长，但能保持加载入口、路径边界和模块缓存都在 Harness 控制内。模块函数本身可以是异步的；只有模块加载和导出对象取得是同步的。

### 模块包装与执行

模块使用受控的 CommonJS-like `module.exports` 约定，不依赖 QuickJS 对顶层 ES module 语法的支持。Host 在沙盒执行前读取和校验模块，并把它们包装为沙盒内的模块工厂，而不是由 Host globals 返回函数对象：

```text
Host 读取并校验模块源码
  → 包装 module / exports / importModule 作用域
  → 将模块工厂源码预载入 QuickJS
  → 沙盒 importModule(id) 同步执行/返回缓存的 exports 对象
```

模块工厂在 QuickJS 内编译，所有导出函数仍然是 QuickJS 对象。单次 Codemode 执行按规范化模块 ID 缓存模块对象，循环依赖明确报错。主脚本与模块错误必须各自保留可定位的文件名和行号；包装只能使用不改变用户代码行号的前缀，具体 QuickJS `sourceURL`／堆栈行为必须由离线探针确认，不能把字符串拼接后“看起来能运行”当作验收。

### 模块限制

模块：

- 只允许提案定义的 JavaScript-compatible 模块源码和 `module.exports` 形式；
- 不可加载 Node 内置模块、`node_modules`、网络 URL 或宿主句柄；
- Workspace 模块拒绝绝对路径、`..` 越界、中间目录 symlink 和目标文件 symlink；
- `agentDir/codemode-modules` 是用户信任目录，允许模块仓库使用 symlink；Host 仍须确认解析目标是普通的允许格式文件，但不把 agentDir 模块错误地当作 workspace 内的受限文件；
- 受单文件源码大小、依赖深度和单次脚本模块数量限制；
- 在一次 Codemode 执行内按规范化模块 ID 缓存；
- 检测循环依赖并以明确错误终止本次加载。

所有模块在同一个 Codemode QuickJS 沙盒中执行。模块没有独立权限；模块内的 `tools.*`、`models.*` 和其他宿主调用沿用当前 Codemode invocation 的权限、分支、deadline、AbortSignal 和 tool surface。

> 模块加载只提供代码，不授予工具访问权限。

### `sleep(ms)`

QuickJS 沙盒不提供可靠的宿主定时器，因此 Host 提供：

```js
await sleep(300);
```

`sleep()` 必须绑定当前 Codemode invocation 的 AbortSignal、deadline 和 generation。取消、超时或 generation 失效时立即拒绝，并释放相关等待资源；不能通过启动 `bash sleep` 作为默认实现。

首版只向沙盒暴露 `sleep(ms)`，不暴露 `setTimeout`／`clearTimeout`。Host 可以使用宿主定时器实现 `sleep()`，但 timer handle、callback 和清理责任不进入 Codemode API；这样不会引入一套需要跨 QuickJS／Host 维护的事件循环语义。

## 模块说明与 Skill

预置模块通过 Skill 提供模型可见说明：

- 模块用途；
- import 名称；
- 导出的函数和参数；
- 配置方式；
- 重要限制。

这些声明不是可有可无的 prompt 装饰，而是模块的用户接口文档。它们应与模块导出签名和 JSDoc 保持同步，并由 `api()`／`describe()` 以受限的结构返回给脚本。完整源码不进入 system prompt。

首版不把模块加入 Capability 的工具／MCP 搜索结果，也不为模块建立独立的 Capability discovery record。稳定的预置模块已经是已知资源，Skill 足以提供发现入口。Workspace 模块没有 Skill 时，模型可以通过已知路径 import；压缩后若需要重新了解其接口，可以用 `read` 查看源码，或者显式调用 `describe()`（前提是该模块已被 Host 允许并建立声明）。只有在模块数量、来源或动态性使 Skill 目录本身不可管理时，才重新评估专门的 module discovery。

### 与 `eval(load())` 的关系

模块加载是新增的稳定代码 artifact 路径，不取代现有的动态源码能力。两者承担不同职责：

```text
eval(load(...))：一次性程序、源码变体、局部 patch 和快速实验
importModule(...)：稳定、命名、可复用并有文档的工作流代码
store/load：少量 JSON 配置，或调用方明确需要恢复的 branch 状态
```

模型可以加载已有源码并在当前调用中做局部修改后执行修改版本；这种变体不会自动改写原模块，也不会成为模块的持久运行状态。模块每次导入都在新的 Codemode invocation 中创建运行实例，只有当前 invocation 内的模块对象会缓存。

不要为了替代动态源码而在模块 API 中增加 `patchModule()`、`reloadModule()` 或热替换机制；已有 `load()` 和沙盒内的动态执行路径已经足够表达一次性变体。

## Codemode guideline 的使用选择

实现完成后，Codemode guideline 应向模型说明选择原则，而不是泄露 `exposure`、QuickJS 或模块工厂等实现细节：

```text
- 一次性或仍在探索的流程，直接写在当前 Codemode 脚本中。
- 已稳定且会反复使用的工作流，优先通过 importModule() 复用模块。
- 少量默认配置使用 store()/load() 保存 JSON。
- 需要当前任务的临时变体时，可以加载已有源码、做局部修改后执行；不要因为一次修改就自动更新原模块。
- 模块每次调用都是新的执行实例；需要跨调用恢复的状态必须显式使用 store()/load()。
```

模块用于持久化可复用的工作流代码和 API 文档，不用于隐式持久化工作流运行状态。模块的 Skill、JSDoc 和 `describe()` 声明应适当保留，完整源码不自动进入 system prompt。

### 后续可观测性 idea

资源名称冲突本身应在注册阶段直接拒绝新资源；统计／diagnostics 不参与冲突裁决。后续可以把拒绝事件记录到现有 stat／diagnostics 体系，帮助确认冲突频率和来源，例如：

```text
event: resource_name_conflict
name: github
existingKind: namespace
existingOwner: mcp-server
rejectedKind: module
rejectedOwner: preset-module
```

这项记录属于后续可观测性增强，不扩大当前 Codemode Host 或模块加载的首版实现范围。

## 配置与现有 Store

模块配置直接使用现有 `store()`／`load()`：

```js
store('cua.defaults', {
  window: 'Firefox',
  settleMs: 300,
  scale: 0.75,
});

const defaults = load('cua.defaults');
```

约定使用模块名前缀隔离 key，例如 `cua.*`、`image.*`。不新增 `globalStore`、workspace store 或另一套模块配置数据库。

现有 Store 的 branch 语义保持不变：配置会随当前 Codemode branch 记录、恢复、fork 和 tree 回退。模块路径不依赖 Store 登记，也不把 Store 当作权限闸门。若后续证明某项配置必须跨 branch 共享，再单独讨论持久化范围；首版不提前引入第二种状态语义。

模块配置：

- 只能保存 JSON 值；
- 受现有 Codemode Store 的单值和总量限制；
- 不改变工具权限或 Codemode surface；
- 不自动注入 prompt；
- 不保存运行句柄、函数、图片、循环对象或 secret。

## 生命周期

### 一次 Codemode 调用

1. Host 固定当前 tool surface、工具 catalog、模块 allowlist、branch、signal、deadline 和 generation。
2. Host 解析并预载入当前允许的模块图；沙盒安装 `tools`、`models`、统一 discovery、`importModule()`、`sleep()` 和 Store。
3. `importModule()` 在沙盒内同步返回当前执行的缓存 exports 对象。
4. 模块调用沿当前 admission 执行；模块不能把自身路径或导出对象变成新的工具权限。
5. `store()`／`load()` 写入只在脚本成功结束时追加现有 branch store entry。
6. 失败、取消、超时或模块加载错误不写入 Store。
7. 沙盒关闭并释放 Worker；晚到的模块、等待或工具回调不得继续写入当前会话。

### 分支与子会话

模块配置使用现有 Codemode Store，因此自然遵循当前分支的 resume、tree、fork 语义。模块源码文件由 Host 每次按当前 workspace 校验，不由历史 Store 快照替代。Subagent 使用自己的 branch store，不隐式继承 Main 的动态配置；预置 Skill 仍可由子会话按其自身资源策略发现。

模块内调用仍受子会话自己的 tool surface、blacklist、SDK 限制和审批流程约束。模块路径和配置都不构成执行授权。

## 实施阶段

### 阶段一：Codemode Host 抽取

- 定义 Harness 内部 Tool Surface policy 和事实源；
- 在 MCP 配置归一化时保留原始 exposure；
- 注册 Harness 自己的 Codemode tool；
- 继续复用 `pi-codemode` 沙盒和 discovery primitives；
- 为顶层调用和当前 Codemode invocation 的嵌套调用建立可验证的来源区分；
- 将 `codemode-only`、`direct-only` 和 `both` 在两个调用边界强制执行；
- 让 `api()` 只查询当前准入 catalog；
- 接通过滤后的 pending namespaces 和命名 namespace 的连接等待；
- 移除模型-facing Capability prompt 中的原始 Pi `exposure` 字段；
- 让 `lazySchemas` 只保留 schema projection 职责；
- 基于公开 TUI API 自实现 Codemode tool 的 `renderCall`／`renderResult`，不依赖 Pi 未公开的原生 renderer。

### 阶段二：同步 `importModule()` 与 `sleep()`

- 实现预置模块和 workspace 相对路径的 Host-side 解析；
- 实现受控 `module.exports` 包装、模块工厂预载入和 QuickJS 内同步缓存；
- 验证主脚本和模块的文件名、错误行号、取消、超时和 Worker 释放；
- 实现绑定 AbortSignal、deadline 和 generation 的 `sleep(ms)`；
- 验证路径边界、依赖深度、模块数量和循环依赖限制。

### 阶段三：模块 Skill、声明和 Store 约定

- 为预置模块提供 Skill 和稳定的模块声明文档；
- 将模块声明接入 `api()`／`describe()` 的统一 discovery contract；
- 约定模块配置使用现有 `store()`／`load()` 和模块名前缀；
- 验证 branch、fork、tree、resume 和 Subagent 隔离；
- 暂不实现专门的 Capability module provider 或 global store。

## 验收与探针

实施前应先完成小型离线探针：

1. 验证工具 surface 矩阵：direct-only、codemode-only、both、hidden 在 native call 和 nested call 两个入口均 fail/pass 正确；
2. 验证 MCP 原始 `codemode`／`deferred` 在 Pi 注册前被保留，并正确归一化为 Harness surface；
3. 验证 `parentToolCallId` 之外的 Codemode invocation token 能拒绝非 Codemode nested call；
4. 验证 `api()`、搜索和 describe 只读取当前允许的工具、namespace、pending namespace 和模块 catalog；
5. 验证 pending namespace 的命名查询和命名调用会在当前 deadline 内等待连接，未准入 namespace 不可达；
6. 验证工作区 JavaScript-compatible 模块的正常加载、`module.exports` 包装、同步 `importModule()`、嵌套模块加载、错误行号和导出调用；
7. 验证绝对路径、`..` 越界、symlink、非允许模块格式、循环依赖、超大模块和过深依赖均明确拒绝；
8. 验证模块内 `tools.*` 调用沿当前 branch、blacklist、surface、审批和子会话边界执行；
9. 验证 `sleep(ms)` 在取消、超时和 generation 失效时立即结束并释放等待资源；
10. 验证脚本成功／失败／取消／超时对现有 `store()`／`load()` 的写入语义保持不变；
11. 验证 Skill、模块声明文档、`api()` 和 `describe()` 能提供足够的模块接口说明，而源码全文不会自动进入 system prompt 或模型历史；
12. 验证脱离 `createCodemodeExtension()` 后 Codemode tool 的 TUI call/result renderer 仍保持可用。

## 已收口的实现选择

1. 模块来源包括包内模块目录和 `agentDir/codemode-modules`；二者进入统一名称注册表，冲突直接拒绝新资源，不自动覆盖或改名。环境专属模块（例如 Niri CUA）放在 `agentDir`，不随 Harness 插件发布，也不构成跨平台 API 承诺。
2. Workspace 模块复用 Harness 已有的 workspace root，当前会话的 `ctx.cwd` 只作为相对路径解析起点；不在 Codemode loader 中使用 `process.cwd()` 另造边界。
3. 预置模块名与 workspace 相对路径使用不同 resolver。模块内部相对导入相对于发起导入的模块目录；首版不支持动态模块 ID、绝对路径或任意 Node.js 模块解析。
4. Skill 负责面向模型的使用说明，模块 JSDoc 负责 API 说明；首版不要求两者通过检查脚本做强一致性审计。`describe()` 返回受限的模块声明，不返回源码全文。
5. Harness 包首版只发布真正稳定、跨任务复用且不依赖特定桌面环境的窄模块；Niri 等环境专属 CUA 由 `agentDir` 模块和对应 Skill 提供。
