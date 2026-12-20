# AGENTS.md

本文件面向在本仓库工作的 AI 编码与审查 Agent，提供执行边界、架构不变量、防膨胀原则与验证速查。功能细节与协议定义以链接文档为准，不在此重复。

若仓库根目录存在 `LOCAL_AGENTS.md`，请一并读取以获取本机工作区偏好。该文件为可选的 Git 忽略文件，仅包含本机设置；用户直接指令始终优先。

开始任务时须阅读 [LESSONS.md](LESSONS.md)，修改前核对与当前任务相关的案例。

**先审前提，再改实现。** 先明确要解决的问题。列出参与的模块、调用方和使用者。对每一方，说明它需要哪些信息，据此做什么决定。

## 1. 项目边界与文档地图

- **不要保留兼容性**：重构或演进一次做干净。严禁保留冗余 shim、过渡包装层、兼容别名、旧版格式回退或 `.bak`／`.new` 文件；`src/` 与 `extensions/` 生产代码一律使用严格 TypeScript。必要的迁移仅由 `scripts/` 中显式离线工具执行，生产模块不包含旧格式读取、迁移逻辑或迁移专用导出。
- **范围**：基于 Pi SDK 的 Coding Agent Harness，包含树状 Subagent 编排、Capability 按需发现与分支记忆、以及本机受管 IPC 通信（Unix Socket / Windows Named Pipe）。不扩展脱离 Harness 的外部调度服务。
- **文档索引**：
  - 总导航与系统地图：[docs/README.md](docs/README.md)、[docs/dev/map.md](docs/dev/map.md)、[docs/dev/dev-guide.md](docs/dev/dev-guide.md)
  - 项目目标与范围：[docs/dev/00-scope.md](docs/dev/00-scope.md)
  - 公开接口与行为契约：[docs/dev/interface-contract.md](docs/dev/interface-contract.md)
  - 模块所有权与运行时边界：[docs/dev/architecture.md](docs/dev/architecture.md)
  - 内部接口稳定性与耦合治理：[docs/dev/internal-interface-guidelines.md](docs/dev/internal-interface-guidelines.md)
  - 配置与传输：[docs/dev/harness-configuration.md](docs/dev/harness-configuration.md)、[docs/dev/provider-transports.md](docs/dev/provider-transports.md)
  - 异步 Shell 与权限：[docs/dev/async-shell.md](docs/dev/async-shell.md)、[docs/dev/shell-permissions.md](docs/dev/shell-permissions.md)
  - 会话存储 v3 与分支恢复：[docs/dev/subagent-storage.md](docs/dev/subagent-storage.md)、[docs/dev/capability-prompt-memory.md](docs/dev/capability-prompt-memory.md)
  - 提示词资产与写作规范：[prompts/README.md](prompts/README.md)、[docs/dev/writing-guide.md](docs/dev/writing-guide.md)
  - 开发工作流：[docs/dev/development-workflow.md](docs/dev/development-workflow.md)；按变更规模执行，资源／平台专项只在相关路径触发
  - 测试架构与文档关联：[docs/dev/testing.md](docs/dev/testing.md)、[test/contracts.json](test/contracts.json)
  - 已知问题与待验收边界：[docs/dev/known-issues.md](docs/dev/known-issues.md)
- **资产与配置入口**：工具链与脚本以 `package.json`、`tsconfig.json` 为准；模型提示词正文统一存于 `prompts/*.json`（由 `src/prompt-text.ts` 加载），路由示例见 `config/subagent-routing.toml`，不在业务代码中硬编码额外副本。

## 2. 不可破坏的系统不变量

- **代次围栏与底层资源归属**：异步任务、会话切换（tree / switch / fork）与服务退役必须通过代次（Epoch / Generation）围栏隔离晚到回调，禁止旧代次经 `pi.appendEntry` 写入新根；退役超时并不等于底层会话已退出，必须保持资源围栏直至清理完成。Unix Socket 清理必须核对绑定时的 `dev`/`ino` 与有效 UID，严禁按路径盲目 `unlink` 或覆盖未验证归属的文件。
- **交接异常 ≠ 未入队（禁止盲目重放）**：向运行中 SDK 会话交接消息或跨 Socket 写入时，抛出异常、断连或超时并不证明消息未入队；只有明确收到“未交出”的同步拒收才允许转入保留历史或重排，严禁对结果未知的已提交消息自动重发。

## 3. 架构审美、强弱依赖辨析与修改原则

- **先审前提，区分强依赖与弱依赖**：
  - 核对各方使用的信息由谁提供、何时成立、在什么条件下会失效。例如，消息队列可以确认接收；会话历史可以确认写入。需要判断消息能否在重启后恢复时，应检查持久记录。
  - 新增防御校验、回滚或字段前，先核实故障前提在现实中是否成立，并区分**强依赖前提**（如跨进程会话/IPC 句柄所有权、代次围栏、磁盘 JSONL 恢复、外部 Socket 报文、工具入参）与**弱依赖前提**（如可随时从原生区间重建的 `views/` 视图、TUI 折叠缓存）。
  - 同一宿主内的受控 TS 模块间信任静态类型。历史 entry 与消息正文按不可变数据共享；子会话独立持有追加数组、header、索引与分支指针。仅对已证明会原地修改的对象做必要复制，不把容器追加当作整份历史深拷贝的理由，也不引入通用 CoW。确需复制上下文时，按 SDK 最近有效 compaction 的摘要、保留区间及后续必要状态限定范围。严禁把内部协作边界当成强事务不变量去重复编写字段白名单自检（`checkFields`）、递归 `deepFreeze` 或无意义的 `structuredClone`。
- **复杂度、所有权与资源释放**：
  - 面对随历史长度、工具数量、规则数、Actor 数量或订阅数线性/超线性增长的改动，需明确这些输入规模以及跨调用方的总时间/空间开销。排查嵌套扫描、重复重放/排序/序列化及同步主线程工作；先复用单次操作内的局部结果，再考虑是否引入持久缓存或索引。
  - 区分瞬时分配量、峰值活跃内存与销毁后滞留内存。核算共享历史、完整投影、缓冲区与排队任务；降低 CPU 开销不能作为无界滞留内存的理由。任何实质性复制或缓存都必须明确所有权、容量上界及实际的修改/复用理由。
  - 沿着 Map、闭包、未决 Promise 和监听器追踪强引用链，明确完成、取消、退订、断连、启动失败与根服务退役时的释放动作。仅抑制回调不等于摘除观察者；释放外层包装器时，若底层任务仍在运行，不得提前移除资源围栏。
  - 弱引用仅描述可达性，不负责清理。`WeakMap` 无法抵消其他强引用路径，`WeakRef` 和 `FinalizationRegistry` 也不能替代确定性销毁。可观测的资源释放与滞留对象行为需分别验证，方法见[资源与复杂度验证](docs/dev/testing.md#复杂度与资源验证)。
- **保持架构审美与主体性，变丑前先停下并交用户拍板**：
  - 面对边缘追问或审查意见时，不机械顺从、不为应付极端巧合而叠床架屋（审美是启动复核的信号，但不能作为删除已证必要正确性约束的理由）。
  - 当识别出某处属于弱边界、继续加保护会让架构、状态机、接口或 Prompt 变拧巴时，**先停下添加机制，向用户简列：① 触发条件；② 用户可见失败/残留状态及影响范围；③ 恢复办法；④ 增加保护的代价与推荐取舍**，由用户拍板后再修改；未获确认前不私自放宽契约或把部分失败包装成成功。
- **开发流程与代码注释**：编写生产代码前，先审阅受影响的架构与实际调用方，明确相关职责是保留、合并、删除、替换还是新增，再确定核心算法、数据所有权、开销与可达边界条件。按[开发工作流](docs/dev/development-workflow.md)执行，说明篇幅随改动规模调整，无需动辄另写报告。非显而易见的设计原因与所有权边界须用英文注释说明，并随实现更新或删除过时保证。注释规范见[代码注释指南](docs/dev/writing-guide.md#代码注释)；不要求为每个符号都写注释，也不得仅因旧注释或旧测试的描述而保留无用机制。
- **内部接口稳定性**：新增或调整跨模块 port 前，按[内部接口稳定性规范](docs/dev/internal-interface-guidelines.md)核对所有权、SDK 泄漏、代次／取消／结果未知语义、第二套状态机和反向依赖。优先使用窄的领域动作接口；不要把完整 `ExtensionContext`、`ExtensionAPI`、`SessionManager` 或 SDK 私有结构扩散给新调用方，也不要为了形式隔离机械复制不可变历史事实。
- **Prompt 资产改动原则**：
  - Prompt 是系统契约的一部分，严禁混入内部实现细节噪音（底层函数名、中间变量、特定实验反馈要求）；修改已打磨的提示词遵循最小改动原则，使用明确的技术动词与行为原语，杜绝空洞说教与反向诱导。

- **测试依据与审查责任**：
  - 验收时，从各方实际接收信息的入口验证其决定所依赖的事实。用生命周期清单选择需要覆盖的场景。
  - 测试应关联有效设计的具体行为契约，或实际发现的缺陷及其触发条件；新增前先检查现有覆盖，优先扩展已有行为用例，不按函数、文件或提交数量机械增加测试。
  - 断言应有独立于被测实现的预期。禁止以同一算法同时生成实际值和期望值，或只验证夹具自行完成的行为；不得把绕过真实入口的辅助函数组合测试称为完整链路验收。
  - 文档与测试关联 hook 仅作非阻塞提醒；不得要求配对修改或复核记录才能提交。检查通过、双方都有修改或已有复核记录，都不替代编码与审查 Agent 对行为契约、测试价值和缺失路径的核对。需要记录复核时，可用一行 `--review ID --reason TEXT --write` 命令更新记录，无需手工补 JSON；见[测试架构](docs/dev/testing.md)。
  - 单侧修改可自行复核，记录理由是可选的；不得为消除提醒而添加无意义的文案、断言或宽泛映射。合并重复覆盖时，应保留代次、归属、持久化、未知交接结果等必要边界，并用已发现缺陷的复现条件验证回归。登记与复核用法见[测试架构](docs/dev/testing.md)。

## 4. 常用命令与验证门禁

按改动范围选择对应验证路径（纯文档修改或者提示词，默认配置非字段修改，无需跑全套测试；代码交付以 `npm run check` 为基准门禁）：

常规验证和全量测试应使用可控的测试条件。主动制造宿主资源压力的实验只用于复现或测量特定问题，应单独运行，并在启动前告知用户。见[开发工作流](docs/dev/development-workflow.md#4-验证行为与资源开销)。

```sh
# 1) 类型检查与全量测试基准门禁（tsc --noEmit + 全套测试）
npm run check

# 2) 仅运行类型化核心测试套件
npm run test:typed

# 3) 定向运行单个或多个测试文件（必须带 --test）
node --import tsx --test test/typed/parent-coordination-model.test.ts
node --import tsx --test test/typed/subagent-surface.test.ts

# 4) Prompt、配置与文档自检（JSON 合法性、链接、技术语言与写作审计）
npm run check:json
npm run check:docs
npm run check:docs -- --audit

# 5) 可选的测试与文档契约审计（pre-commit 仅提醒，不阻塞提交；直接 CLI 返回审计状态）
npm run check:test-contracts
node scripts/check-test-contracts.mjs --all

# 6) 提交前暂存内容与脱敏自检
git status --short
git diff --cached
```

- **验证效力边界**：默认回归使用真实 Pi SDK 与本地模拟模型（及离线子进程 MCP），不等同于真实模型供应商多轮在线运行、长时压测或 Windows 实机验收。缺少对应环境时须如实声明“未测”。

## 5. 隐私、Git 卫生与多 Agent 协作

- **严禁提交本机真实信息**：代码、测试 fixture 与文档统一使用合成占位数据（如 `fake-provider`、`fake-model`、`/tmp/project`）。严禁提交真实 API Key、OAuth Token、主机名或开发机隐私路径。
- **文档同步与清理（代码变更完毕后必做）**：开发文档位于 `docs/dev/`，用户文档预留于 `docs/user/`，不设 `archive/` 目录（历史由 Git 留存）。未实现的活跃提案放 `docs/dev/proposals/`，仍有现实意义的审查放 `docs/dev/reviews/`。代码变更完毕后，必须在同一交付中同步受影响的唯一主文档、清理已被替代的旧表述，并直接删除已落地的提案与已闭环的审查（长期教训提炼进 `LESSONS.md`）。
- **提交拆分与依赖顺序**：
  - 开始暂存前，按可独立审查、解释和回退的行为列出提交边界；实现涉及多个功能或层次时，先拆分再提交，不能以“同一轮完成”或“已一起复核”为由一次打包。
  - 每个提交只表达一个完整意图，并包含该行为必需的实现、测试与当前契约文档。不要机械按文件类型拆成“代码提交”“测试提交”“文档提交”，也不要把独立的重构、功能、CI 或规范修改混在一起。
  - 按依赖排序，例如领域状态与准入 → 运行时观察接口 → RPC 适配 → 解析协议资产与构建发布；前面的提交不得引用后续才引入的模块、脚本或文档。每个代码提交都须能单独通过类型检查与适用测试，代码交付以 `npm run check` 为基准；纯文档或流程提交按对应门禁验证。
  - 每次提交前检查 `git diff --cached --stat` 和完整 `git diff --cached`，核对范围、依赖与脱敏；显著变大的提交应重新判断是否包含可独立回退的行为。生成物和夹具的行数不单独作为拆分依据，但不得用它们掩盖功能混装；避免不加区分的全量暂存。
  - 已推送历史需要拆分时，先获得用户重写授权，再保留恢复点、重建并验证各提交；推送前核对远端基点，使用 `--force-with-lease`。未经授权不重写共享历史。
- **提交主题格式**：统一 `type(scope): desc`，`type` 取 `feat`／`fix`／`docs`／`refactor`／`test`／`chore`，内容用英文。
- **交付汇报**：仅在用户要求时合入主分支或清理分支；交付汇报须明确区分 **“已改 / 已测 / 未测”**。
