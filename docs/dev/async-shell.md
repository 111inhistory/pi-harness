# 异步 Shell

Shell Job 支持普通子进程和终端两种执行方式。终端使用 POSIX tmux 或 Windows psmux 的原生 ConPTY。任务继续运行时，调用 Agent 可以结束当前模型轮次，由宿主送入完成结果。

## 安装

构建需要项目要求的 Node.js 版本与 Go 1.27+ 工具链。普通 Job 不依赖终端复用器。PTY Job 在 POSIX 使用 tmux，在 Windows 使用 psmux 3.4.0 或更新版本，可通过 winget 安装和更新：

```powershell
winget install --id marlocarlo.psmux --exact
winget upgrade --id marlocarlo.psmux --exact
```

从 Harness 仓库安装 CLI：

```sh
npm ci
npm run install:async-shell
```

安装命令构建原生 `dist/pi-job`（Windows 为 `dist/pi-job.exe`）。POSIX 在 Pi 用户目录的 `bin/pi-job` 创建指向该二进制的链接；Windows 将 `pi-job.exe` 安装到 `bin/`，并生成 PowerShell、cmd 和 Bash 启动入口。Pi 用户目录遵循 `PI_CODING_AGENT_DIR`，默认是 `~/.pi/agent`。Pi 内置 Shell 会将该目录加入 PATH。更新代码后重新执行安装命令，并重启 Pi 加载新版宿主与提示词；`/reload` 不保证刷新全部依赖。

加载 Harness 后，Agent 通过 Bash／PowerShell 启动 Job，通过 `job_stop`、`job_send`、`job_key` 控制自己拥有的 Job。Windows PTY 后端调用 `psmux.exe`，不使用 winget 提供的 `tmux` 别名。普通终端也可使用独立的 `pi-job` CLI。

## 创建与查询

### 模型工具

通过 `bash` 或 Windows 上的 `powershell` 直接运行命令。`timeout` 限制命令的总运行时间；`shell.maxForegroundWaitMs`（默认 180 秒）只决定本次调用等待多久就交出 Job。未提供 `timeout` 时，普通调用先等待 `shell.autoBackgroundAfterMs`（默认 60 秒）；仍在运行就返回 Job ID 和日志路径，原命令继续执行。`background: true` 在启动后立即返回 Job；同时提供 `timeout` 时，超时仍限制 Job 的执行时间。提供 `timeout` 且 `timeout * 1000` 不超过 `shell.maxForegroundWaitMs` 时，调用等待终态并返回前台结果。提供更长的 `timeout` 时，窗口内结束就返回前台结果；达到等待上限仍在运行则返回同一个 Job，`timeout` 从启动起计时，转后台不重置。

前台结果与 Pi 原生 Bash／PowerShell 对齐：保留最后 2,000 行且最多 50 KiB。同步交付确定后，从完整日志做有界尾读；不从首个输出分块恢复尾部，也不把整份日志读入内存。截断时说明已显示范围与完整日志路径，尾部诊断仍在正文中；退出码非零时保留输出，并附上退出码说明。前台工具调用已报告取消且原生清理已确认时，会话恢复或分支导航不重复报告该 Job。会话切换开始时仍在处理的 Job 由原会话保留恢复记录；清理结果未知时也保留记录。

Main 忙时，Pi 把后台 Job 的完成通知写到当前工具批次之后。按 Escape 中断时，Pi 保留该通知供下一次模型请求读取。Harness 看到终态通知已写入历史后才删除恢复记录。清理失败后若原生后端确认资源已释放，Harness 删除相应的恢复记录，Job 原来的执行结果仍保留在日志中。

显式后台、自动转后台、完成通知和 `job_stop` 的模型正文先用一句话报告状态，再给出本次新增未读区间内的输出。该区间最多 32 KiB 且最多 2,000 行；超出时保留头部和尾部，省略中间部分。截断说明给出 `output.log` 路径与全局 1-based 行号，不向模型暴露字节游标；模型用 `read` 的 `offset` 按行续读，建议行号允许与最后展示行重叠 1 行，避免末尾行尚未换行时丢内容。没有截断时保留 `Output log:` 入口，日志路径只出现一次。显式后台不附自动转后台建议；自动转后台提示使用实际等待窗口，并说明仍生效的 `timeout`（如有）。同步返回的终态不补发完成通知，异步完成只通知一次；`internal_error` 的清理警告 `message` 放在正文醒目位置，不随输出截断丢失。

`pty` 默认 `false`：普通子进程使用管道输出，stdin 为 EOF。POSIX 停止操作只针对 Job 的进程组，不能清理自行脱离该进程组的进程。`pty: true` 使用 PTY／ConPTY。用 `read` 按行查看返回的临时日志路径；`job_stop(id)` 停止当前执行拥有的 Job，首句只报告实际终态，任务已先自然结束时按实际终态报告，有用时附退出码或失败原因。`job_send(id, text, enter?)` 与 `job_key(id, key)` 仅接受该执行拥有的 PTY Job；`enter` 默认 `false`。模型无需使用 CLI 的 `poll` 或字节游标。

受管 `bash`／`powershell` 保留 SDK 的 `outputSchema`，并向 `codemode` 等程序化调用方返回统一的 `structuredContent`：`output` 为本次交付的过滤输出（最多 1 MiB，不含截断尾注），并包含 `truncated`、`full_output_path`（截断、转后台或 `internal_error` 时）、`exit_code`（运行中或未产生退出码时为 `null`）、`wall_time_seconds`、`status`，以及显式后台或自动转后台时的 `job_id`。非零退出在 `codemode` 中 resolve 该对象而不抛错；脚本用 `status === 'running'` 与 `job_id` 判断是否已转后台。`structuredContent` 只服务程序化调用方，不进入模型正文或持久化历史。

原生执行回退会透传 Pi 的 `full_output_error`：输出已截断、且 SDK 无法保存完整输出时，该字段给出保存失败原因。

Windows 非 PTY 后端使用 Job Object：先确认运行器已经加入，再启动命令；停止时确认 Job 内进程全部退出。系统禁止加入 Job Object 时启动失败，不退回到无管控执行。依赖 stdin 传入命令的 Shell（如旧版 WSL Bash）保留原生前台传输方式，但不能启动受管 Job。未安装 Go 后端或宿主不可用时，普通调用仍可使用 SDK 前台执行；显式后台或 PTY 请求则报错。

Git Bash 可能在解析 argv 时截断长命令或多行命令。Pi 1.10.0 为 Windows 上的非 WSL Bash 选择环境变量传输时，受管 Job 用 `PI_BASH_COMMAND` 传递命令。Bash 启动器在执行前删除该变量，命令派生的进程不会继承。审批与 Job 展示继续使用原始命令。

### 独立 CLI

```sh
pi-job create -- npm run build
pi-job create --wait 5s --timeout 10m -- npm run build
pi-job create --cwd /tmp/project -- npm run build
pi-job poll TASK_ID
pi-job read TASK_ID
pi-job cancel TASK_ID
```

任务 ID 统一为 `job_<8 位小写十六进制>`，例如 `job_3f8a1c2d`；创建时原子占用目录，碰撞时另取 ID，不覆盖已有任务。后续命令直接使用返回的 ID。

`--cwd <dir>` 指定任务工作目录；未指定时使用调用 CLI 时的当前目录。`--wait` 控制本次调用等待多久，默认 5s；`--wait 0` 在命令启动后立即返回。到期后任务继续运行。`--timeout` 控制任务本身的运行上限。等待窗口内完成时直接返回结果，不额外发送完成通知。

`poll` 不等待新输出，默认读取尚未返回的增量。结果包含任务 ID、状态、退出码、输出、游标、日志路径及截断提示。游标是过滤后日志的 UTF-8 字节偏移，指向本块实际读到的位置，不跳过未读内容。每次输出最多 32 KiB 或 2,000 行，先达到任一上限就停止；前台尾部预算不抬高该分块上限。截断表示本次没有容纳全部输出，可继续查询或读取日志文件。任务已进入终态时，也应继续读取尚未返回的输出。

`internal_error` 表示 pi-job 自身发生内部异常，与命令返回非零的 `failed` 区分。结果的 `message` 提醒模型：清理仅尽力而为，不应假定命令已停止或资源已清理，应先检查任务再采取行动。

`create`、`poll`、`send`、`key`、`cancel` 和自动完成通知共享默认消费游标，回调或其他调用可能先取走输出。需要独立回读时使用 `read --cursor OFFSET`；`read` 不推进默认游标。`cancel` 返回当次尚未消费的输出，清理失败时返回非零退出码；无法确认资源退出时，宿主继续保留归属围栏。

任务终结与后端资源释放分别确认。POSIX 管道任务须确认进程组已退出。POSIX PTY 任务还须确认终端服务器已退出。取消或超时时，运行器向所属进程组发送 `SIGTERM`；仍有进程存活时，运行器等待约 1 秒后发送 `SIGKILL`。清理临时通信资源前，原生后端核对有效 UID、目录身份和 Socket 身份。归属记录位于任务根目录的私有 `.owners/` 中。身份或退出状态无法确认时，清理返回错误并保留原归属。

在 POSIX 上，如果主命令退出时进程组内还有子进程，运行器会保留进程组归属，继续读取输出。任务超时仍然生效。如果到达收尾上限时进程组内还有进程，原生后端停止进程组后再报告任务结果。

`closed` 表示正常终结路径已确认清理完成，不只是命令停止输出。无法确认清理时不写入该标记；完成回调报告 `internal_error`，保留宿主任务围栏供关闭清理入口处理，不发送正常完成结果冒充清理成功。monitor panic 沿用异常路径，不承诺写入 `closed`。这套释放不自动重试，也不回收旧任务日志。

任务状态、原始日志与过滤后的文本日志保存在任务根目录下的 `<任务ID>/`。默认根目录为 `os.tmpdir()/pi-async-shell-<uid>/`；连接宿主时沿用宿主分配的固定根目录，子进程修改 `TMPDIR`／`TEMP` 不改变任务定位。Windows 通常使用 `%TEMP%/pi-async-shell-0/<任务ID>/`，其中 `0` 是缺少 Unix UID 时的目录后缀。每个 PTY 任务使用独立 tmux server 或 psmux `-L pi-job-<任务ID>` 命名空间，不使用当前用户正在操作的会话。

Windows 按实际目录 ACL 验证私有性，共享临时目录中的宽泛访问授权会被拒绝，Harness 不会自动改写已有目录权限。

## 运行中通知

受管 Shell Job 中的脚本可用 `pi-job notify` 向启动它的 Main 或 Subagent 报告事件。需要在命令结束前处理消息时，用 `background: true` 启动命令。例如，服务通过健康检查后报告就绪，Agent 收到通知再运行测试。只等任务结束时，使用自动完成通知即可。

```sh
pi-job notify 'Server ready'
pi-job notify --key build --time 'Compilation succeeded'
pi-job notify --if-idle 'New work available'
pi-job notify --if-idle
generate_report | pi-job notify --key report -
```

正文是一个非空参数，`-` 表示从标准输入读取至 EOF，`--` 结束选项解析。按 UTF-8 计，正文最多 4 KiB（含换行），单行非空 key 最多 64 字节，不含控制字符。输入超限时拒收，不截断。

- 普通事件在 Agent 空闲时唤醒，忙碌时排队。仅当队尾同样无 key、正文完全相同且 `--time` 选项一致时合并并累计次数。
- `--key KEY` 只保留本 Job 尚未交接的同名状态。更新后移至队尾，使用最新正文和时间选项，不累计次数或旧时间。
- `--if-idle` 在宿主接收时判断一次。忙碌时直接忽略，不排队或补发。仅此模式可省略正文，由宿主提供 `Job requested attention.`。与 `--key` 互斥。
- `--time` 可与任一模式组合。默认不显示时间；开启后显示宿主收到通知时的本地时间 `HH:MM:SS`。同一秒内的重复触发也分别保留。超过 8 次只显示最早和最近各 4 个时间，中间用 `…` 分隔，末尾附 `; ×总次数`。

每个 Job 保留最近 8 条合并后的待交付通知。满队列仍可合并或覆盖；新增条目淘汰最早一条。批次标题下方仅在溢出时显示遗漏条数，不占通知槽位。淘汰一组合并事件计一条，覆盖状态不计遗漏。多行正文的续行额外缩进两个空格。以下为批次开头示例：

```text
Job job_12345678 notifications:

[2 earlier notifications omitted]
[build; 14:32:01] Compilation succeeded
  [warning] Unused import in index.ts
[14:32:03, 14:32:08] Connection lost
[×3] Retrying connection
Connection restored
```

`notify` 成功和失败时都不写 stdout 或 stderr。退出码 `0` 表示宿主已接收（包括合并、覆盖、淘汰旧条目后接收）或按 `--if-idle` 忽略，不保证模型已读取。参数无效、缺少受管环境、归属失效、拒收或通信结果未知时返回 `1`。不自动重发。队列上限只限制每个 Job 的积压，不限制调用或唤醒频率。

宿主按执行租约持有各 Job 的内存队列。交接 `async-shell-notify` 消息时一并取出该批次及遗漏计数，后续通知进入新批次。通知不推进输出游标、不提前结束前台等待、不释放任务资源，也不计作终态确认。

- Main 忙碌时在工具批次后交付。按 Escape 中断轮次时，未取消的 Job 已接收的通知被动写入原分支历史，不主动开启下一轮。压缩期间暂缓交接，结束后复核归属。
- 等待后台工作的 Subagent 在原 Job 和会话中唤醒，恢复活动时间预算计时；处理完输入后仍需等待时再次暂停。
- 自然结束（`completed`、`failed`）时，先交接该 Job 的剩余通知，再交接异步终态结果。压缩期间两者都已到达时，Main 在同一次请求中按此顺序读取。若通知已开始唤醒 Main，后到的终态等该轮启动后再交接，避免出现在唤醒消息之前。
- 前台同步返回时，通知保留到当前工具批次结束，在工具结果之后交付，不另发终态通知。
- 任务停止中或进入终态后拒收新通知。取消、超时、`internal_error` 或所属执行退役时丢弃尚未交接的条目。停止与自然退出竞争时以实际结果为准。切换分支、分叉、重载或重启只保留目标历史中已有的消息，不恢复内存队列或重复唤醒。

## 输入

`create --` 后的内容按可执行文件与参数传递。Windows 上宜使用 PowerShell 7；使用 Git Bash 调用原生程序时，路径参数宜使用 `C:/project/script.mjs` 形式，复杂脚本宜写入文件后调用，避免在 `-e` 正文中嵌入反斜杠路径。需要 Shell 语法时显式启动 Shell：

```sh
pi-job create -- bash -c 'printf "%s\n" "$PWD"; npm run build'
```

使用加引号的 heredoc 提交多行文本，防止调用方 Bash 展开变量与命令替换：

```sh
pi-job send TASK_ID <<'EOF'
first line
literal "$value" and $(command)
EOF

pi-job key TASK_ID Enter
pi-job key TASK_ID C-c
```

PowerShell 可用字面 here-string：

```powershell
@'
first line
literal "$value" and $(command)
'@ | pi-job send TASK_ID
pi-job key TASK_ID Enter
```

`send` 每次接收最多 64 KiB 的 UTF-8 正文，超限时拒绝。`send --enter` 可在文本后显式发送 Enter。heredoc 和 PowerShell 管道产生的换行是输入的一部分；目标程序如何解释换行与粘贴，由其终端模式决定。Windows 控制台的规范模式可能等到 CR／Enter 才提交一行；raw mode 下 LF 可原样送达，CRLF 在 Windows 终端路径中可能折叠为 LF，单独的 Enter 送入 CR。按键名称遵循 tmux `send-keys`。

Windows 的 `.cmd`／`.bat` 目标经 `cmd.exe` 启动并转义参数，包括 `npm` 等 PATH／PATHEXT 启动器；这类目标不接受含裸 CR／LF 的参数。需要传递这类正文时使用可执行程序或 stdin。批处理脚本文本仍按 cmd 的代码页解释；引用脚本自身目录时可使用 `%~dp0`，避免在脚本内写入非 ASCII 绝对路径字面量。

命令和输入正文不删除 Shell 特殊字符。模型看到的输出会过滤终端控制序列，原始日志保留 PTY 字节。PTY 会合并终端上的 stdout 与 stderr，且程序可能因检测到终端而改变输出格式；过滤文本不是原始 stdout 的逐字节副本。Windows ConPTY 会按面板宽度折行，并可能重发屏幕单元格，因此过滤文本可能出现额外换行或重复字符。需要程序原始字节流时，让程序写入日志文件再读取。

## Harness 接入

宿主在每次 Bash／PowerShell 执行时注入当前调用者的环境：

| 变量 | 含义 |
| --- | --- |
| `PI_AGENT_ID` | 当前 Actor，Main 或 Subagent ID |
| `PI_AGENT_SOCKET` | 当前根服务的 `main.sock` 端点地址（Windows 为对应 Named Pipe） |
| `PI_ASYNC_SHELL_TOKEN` | 当前执行代次的归属标识 |
| `PI_ASYNC_SHELL_ROOT` | 宿主分配的任务根目录，供 CLI 和后代进程一致定位 |
| `PI_ASYNC_SHELL_TASK_ID` | 原生运行器为受管命令设置的当前任务 ID，嵌套 Job 使用自己的 ID |

CLI 从环境读取回调地址。注册、运行中通知和完成帧通过同一个根端点送入，携带 `agentId`、该轮执行的 `token` 和任务 `id`。根服务验证 Actor、租约和任务归属，`notify` 帧另带正文 `message` 和选项 `key`、`ifIdle`、`time`。回调不授予消息工具权限，也不转发给父节点。

当受管回调宿主无法初始化时，原生 Bash 与 PowerShell 执行仍然可用。wrapper 会清除继承的回调租约并将回调宿主标记为不可用。在此状态下，`pi-job create` 会在分配任务或启动命令前报告失败；普通 Shell 执行以及对既有任务的查询仍可正常使用。Harness 之外的独立 CLI 用法保持原有行为。

Subagent 有未完成 Shell 任务时，Runner 保留当前 Job 和会话，并暂停活动时间预算计时；完成结果先入队，再释放等待。子会话关闭会撤销其执行标识并停止所属任务。根会话切换、分叉、重载或关闭时，旧宿主停止所持任务并保留资源围栏，直到清理结束。退役报告原生记录的终态：已自然完成的任务仍显示实际终态，不因缺少完成回调而记为取消；释放未能确认时报告 `internal_error` 并保留资源围栏。

受管 CLI 的登记帧包含 `pty`。升级 Harness 时，同时更新配套的 `pi-job`。客户端可通过 [Shell Job 观察](interface-contract.md#shell-job-观察)读取后台任务的状态。

`internal_error` 结束结果等待，资源归属仍保留到原有关闭清理入口；不新增自动恢复或重试。panic 诊断和回调同样尽力而为，不保证异常后一定收到通知。

IPC 投递失败或超时不证明结果未入队，因此不会自动重发未知结果。明确拒收的注册不发送完成回调；注册结果未知时保留原有清理围栏。CLI 的日志可用于后续人工查询。

测试入口会移除继承自真实会话的 Actor、回调地址、执行 token、任务 ID 与任务根目录；CLI 定向测试同样隔离这些环境。回调测试只使用显式创建的测试端点，不向运行测试的真实对话发送事件。

### 会话恢复证据

宿主只为当前进程的任务持有内存归属。进程退出后，原生任务目录仍保存终态证据。Main 在 `<Agent 目录>/async-shell/<会话 ID 摘要>.json` 保存待确认的任务 ID。宿主在登记时写入，交付已确认的终态时删除。子 Agent 的 Shell 任务不写入 Main 的记录。

正常退出时，Harness 尽力停止受管 Shell 任务。恢复时，Harness 先核对会话历史，再读取原生 `state.json` 和 `closed`。已写入历史的终态通知不再重复。原生记录确认终态和清理时，提示显示原生终态，例如 `cancelled`。清理未确认时，提示显示 `unconfirmed`。原生后端后来确认已清理的 `internal_error` 不进入提示。恢复保留原归属围栏，不接管或重新执行任务。

恢复提示随会话保存，只列任务 ID 和状态。Harness 确认提示落盘后清除对应证据，避免重复提示。

对于通过工具启动的 Job，Harness 记录发起调用的 assistant 条目 ID。Codemode 内部调用沿用外层调用的条目 ID。`/tree` 后的提示只列目标分支包含的调用，并随下一条用户消息交付。直接用 CLI 启动且没有条目 ID 的 Job 只在会话恢复提示中列出。

## 验证范围

平台回归使用真实 Pi SDK 和离线模拟模型。Linux 覆盖 tmux 与普通进程；Windows 覆盖 Bash／PowerShell、ConPTY 与 Job Object，后端测试检查取消和超时后的子孙进程清理。跨平台验收状态与未验收场景统一见[已知问题与验收边界](known-issues.md)。

## 当前限制

- 默认增量游标面向同一任务的顺序读取。需要独立回读时传入 `--cursor`；`read` 不推进默认游标。
- monitor 被外部强制杀死后不会自动恢复或补发完成事件。停止所属 Subagent 或退役根会话会清理剩余任务；单独查询日志不会恢复完成通知。
- 过滤器生成文本转录，不实现完整终端屏幕重建。全屏程序、光标移动和已经输出后的行重写可能无法忠实还原，原始 PTY 日志仍保留。
- 已完成任务的日志留在用户私有临时目录中，不自动按保留期删除。长期任务的日志持续增长。
- 新任务的临时 Socket 在确认后端退出后按绑定身份清理，日志目录及根级 `.owners/` 归属记录保留。缺少归属记录的旧任务不推测所有权，也不自动迁移或清理其端点；查询历史不受此规则影响，对这类任务的破坏性清理会明确失败。
