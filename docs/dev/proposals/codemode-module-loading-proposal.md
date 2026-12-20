# 提案：Codemode 模块加载与原生设置存储

状态：待审阅。本文定义 `pi-harness` 中 Codemode 的 `.ts` 模块加载机制、原生 JSON Store 分工、宿主边界与验证范围。

## 目标与归属

Codemode 保持集成在 `pi-harness` 内（`src/capability/codemode.ts`），复用现有 `createToolAccessView`、`blacklist`、`lazySchemas`、Preset 的 `codemode-mode` 分支状态、`tool-observation` 嵌套调用观测、Hooks、Harness RPC 契约与共享 Worker 并发上限。

本提案解决三类现实问题：

1. 模型在长流程或 CUA 场景中反复通过 `store()` 存代码字符串并配合 `eval(load())` 复用辅助函数，难以局部编辑、缺少类型签名且容易转义出错。
2. `codemode` 缺少原生可取消等待原语（`sleep`）以及简化的 `classifier`／`image` 调用封装，脚本被迫反复拉起 `bash` 子进程或手写冗长的 `ClassifierContext` 样板。
3. 模块运行期默认参数（例如 CUA 的目标窗口、默认等待时间、缩放比例）缺少结构化的分支级设置存储，每次调用都需重复传参。

## 模块来源与后缀约定

模块加载仅接受 `.ts` 文件，要求使用 Node 内置 `module.stripTypeScriptTypes(..., { mode: 'strip' })` 支持的可擦除 TypeScript 语法（不包含需要代码生成的 `enum`、`namespace` 或构造参数属性）。`.ts` 导出签名与 JSDoc 直接作为模型检视接口的单一事实源。

模块来源分为两类，均不在 `harness.json` 中新增额外的可加载路径配置字段：

| 来源 | 位置 | 用途 | 路径约束 |
| --- | --- | --- | --- |
| 原生预设目录 | Harness／`agentDir` 下的固定内置目录 | 预置通用 `.ts` 模块（例如 CUA 基础封装、`classify`／`image` 简化封装） | 由宿主固定解析，随目录内文件实时生效 |
| 工作区模块 | 模型写入原生 JSON Store 登记的路径或目录 | 项目专用或任务期沉淀的可复用 `.ts` 模块 | 仅允许当前 `workspace`（`cwd`）内部路径，不跟随符号链接 |

模块文件应为单文件自包含，或仅在允许的来源内解析同源 `.ts` 依赖，禁止加载 `node_modules` 或宿主 Node 模块。

## 路径边界与沙盒语义

所有已加载模块均在同一个 QuickJS `codemode` 沙盒内执行，不进入宿主 Node 进程。模块内部对 `tools.*` 与 `models.*` 的调用继续经过当前会话的 `createToolAccessView`、工具黑名单、`shell-preflight` 与审批流程，不新增额外权限层，也不引入每模块独立工具切片或会话启动时文件哈希锁定。

加载工作区登记的模块时，宿主在每次读取前应执行以下硬校验：

1. 规范化相对路径，拒绝 `..` 越界与绝对路径，确认拼接结果位于当前 `workspace` 根目录下。
2. 比较 `realpath(target)` 与 `path.join(realpath(workspace), relPath)`，二者应严格一致，一次性拒绝中间目录或目标文件上的任何符号链接与路径逃逸。
3. 确认目标为普通文件且后缀为 `.ts`。
4. 限制单个模块源码大小与单次脚本加载模块总数，防止大文件或循环引用耗尽沙盒内存。

校验失败或模块编译／执行出错时，应直接返回清晰错误并中断本次加载，不静默吞错。

## 原生 JSON Store 分工

现有 `codemode-store` 按会话分支隔离（通过分支记录重放，仅在脚本成功结束时追加写回），天然支持 `resume`、`tree`、`fork` 与 `switch`。本提案在其上区分原生保留键／命名空间，用于两类分支级状态：

1. **模块路径登记表**：模型在工作区用 `write`／`edit` 编写 `.ts` 模块后，将其相对路径或子目录写入该原生 Store；后续 `codemode` 脚本即可直接按模块名或路径导入，不必再把源码转义塞进 `store` 字符串并调用 `eval`。
2. **模块设置存储**：为内置或工作区模块（如 CUA 封装）提供按命名空间隔离的分支级 JSON 设置。模块暴露一个轻量配置函数调整当前分支默认值（如默认窗口、截屏缩放与等稳时长），后续调用直接读取默认值，具体编排交给 `codemode` 脚本本身。

上述 Store 的写入仍遵循现有大小上限与“仅脚本成功时落盘”的事务语义。跨会话复用的稳定配置是否单独引入工作区级持久化 JSON 文件，留待评审确认。

## 运行时原语与模型辅助封装

为减少脚本中的高频样板与子进程开销，在 `codemode` 沙盒或原生预设模块中补充两类能力：

1. **宿主可取消 `sleep(ms)`**：由宿主定时器驱动并绑定当前执行的 `AbortSignal` 与脚本总截止时间，取消或超时时立即中止等待，替代 `tools.bash` 执行外部 `sleep`。
2. **简化的 `classifier`／`image` 封装**：
   - 采用必填参数加可选 options 对象（默认值 `= {}`）的调用方式，例如 `classifyBool(question, { images, state, model } = {})` 与 `classifyChoice(question, choices, { images, state, model } = {})`。
   - 未显式指定模型时，默认读取 `harness.json` 中已有的 `classifier.models` 配置。
   - 支持直接传入截屏工具返回的图片内容块或本地图片路径，方便在 `codemode` 循环内直接用视觉分类器完成翻页、对话推进、动画等稳判定，中间截图与嵌套调用仅留在 `toolResult.details.calls`，不进入主模型上下文。

## Pi Codemode 接入约束

核对 `@earendil-works/pi-codemode` `1.8.0` 的运行时实现（`dist/runtime/vm.js` 与 `dist/runtime/prelude-source.js`）后，有两项前提直接约束加载方式：

1. QuickJS 入口通过 `vm.evalCode("(async () => {" + data.code + "\n})", "codemode.js")` 以经典脚本模式执行，原生不支持顶层 ES `import` 语法。
2. 宿主 `globals` 与 QuickJS 之间仅通过 JSON 字符串传递参数和返回值，宿主函数不能直接向沙盒返回 JS 函数对象。

因此，在不修改上游 `@earendil-works/pi-codemode` 的前提下，候选接入路径有两条，应在实现前通过离线探针择一验证：

| 方案 | 机制 | 优缺点 |
| --- | --- | --- |
| 宿主模块读取 + 沙盒加载器 | 宿主暴露 `__loadModuleSource(specifier)`（校验路径、剥离 TS 类型并转成可执行的模块体），在 `data.code` 首行注入轻量加载器（提供 `importModule(specifier)` 并将顶层静态 `import` 改写为 `await importModule(...)`），按规范 ID 在单次运行内缓存导出 | 同时支持静态 `import` 与脚本内先登记再动态加载；需保证首行注入不破坏脚本报错行号 |
| 预执行静态打包 | 宿主在调用 `sandbox.execute` 前静态解析顶层 `import`，读取并转换全部依赖后拼装为模块工厂前置到脚本 | 沙盒内无动态编译开销；不支持同一次脚本执行内动态决定导入路径 |

无论采用哪种路径，都应提供轻量检视能力（如 `listModules()` 与 `describeModule(name)`），直接从 `.ts` 源文件提取导出函数签名与 JSDoc 返回给模型，避免把模块源码全文注入系统提示。

## 生命周期与作用域边界

- **分支导航（`tree`／`fork`／`switch`／`resume`）**：模块登记表与模块设置随 `codemode-store` 分支记录自然回退、分叉和恢复；切换分支后重新校验登记路径是否仍存在于当前 `workspace`。
- **压缩（Compaction）**：分支上的原生 Store 记录保留，压缩不丢失已登记模块路径和模块默认设置。
- **Subagent 隔离**：子会话拥有独立的分支 Store，不隐式继承主会话的动态模块登记；子会话执行模块内的 `tools.*` 调用时，继续受子会话自身的 `toolAccessView`、黑名单与排除列表约束。
- **取消与超时**：`sleep(ms)`、嵌套工具调用和 `classifier`／`image` 调用共用同一次 `codemode` 执行的 `AbortSignal` 与剩余截止时间；中止时释放 Worker 名额，不写回失败脚本的 Store 变更。
- **模型可见性**：模块内部触发的嵌套 `tool_call` 保持仅记录在 `toolResult.details.calls`，向模型序列化时只发送 `toolResult.content`（显式 `text()`／`console.*`／`image()` 输出与错误摘要）。

## 待确认项

1. 原生预设目录的具体默认路径（例如随包内置目录与 `agentDir/codemode-modules` 的叠加优先级）。
2. 是否同时支持顶层静态 `import` 语法糖，还是首版仅提供显式 `await importModule(specifier)`。
3. 模块检视接口采用独立全局函数（`listModules`／`describeModule`），还是并入 `capability` 发现范围。
4. 跨会话复用的设置（如游戏或 CUA 标定参数）是否纳入首版，还是首版仅做分支级 JSON Store。

## 验收与探针

实施前应先完成离线探针验证：

1. 验证 Node `stripTypeScriptTypes(..., { mode: 'strip' })` 剥离 `.ts` 模块并在 QuickJS `CodemodeSandbox` 内执行导出异步函数、抛出错误与保持行号对齐的行为。
2. 验证路径边界：预设目录可加载、`workspace` 内普通 `.ts` 可加载；`..` 越界、绝对路径、中间目录 symlink、文件本体 symlink、非 `.ts` 后缀与循环引用均明确拒绝。
3. 验证分支生命周期：同会话写入原生 Store 登记模块与 CUA 设置后，覆盖 `fork`、`tree` 回退、`resume`、脚本失败不落盘、压缩保留，以及 Subagent 权限隔离（模块内调用被黑名单或子会话禁止的工具时必须被拦截）。
4. 验证 `sleep(ms)` 与简化 `classify`／`image` 封装的 `AbortSignal` 取消、默认模型解析与 `toolResult.details.calls` 隔离（确认中间调用与中间图片不进入发往模型的 `content`）。
