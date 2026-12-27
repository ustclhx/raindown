# 守护进程（launchd）

中枢（`dev.raindown.hub`）以 macOS LaunchAgent 常驻，后台只有这一个服务：登录后自动启动，崩溃后由 launchd 拉起（`KeepAlive`，`ThrottleInterval` 5 秒）。启动项写了 `ProcessType` 为 `Interactive`：不写时系统会给后台服务限速，电脑忙的时候命令会等到超时。以前装的，重新运行一次 `raindown daemon install` 生效。

第一次安装、升级、重启电脑以后会怎样、卸载和换数据目录，照 [安装说明](install.md) 做；本页是命令、配置和回滚限制的细节。

## 命令

| 命令 | 作用 |
| --- | --- |
| `raindown daemon install` | 先检查（见下），再写入 `~/Library/LaunchAgents/dev.raindown.hub.plist`，用 launchctl 加载，等中枢就绪；成功后写明数据目录、代码入口和提交编号 |
| `raindown daemon status` | 当前终端和常驻服务各用哪个数据目录、中枢的加载状态与 PID、plist 中 bun 与入口路径是否仍有效、中枢版本（和现在的代码不同时两个都写出）、最近一次账本备份 |
| `raindown daemon uninstall` | 卸载并删除 plist；账本与 `state/` 不受影响 |

`daemon install` 依次检查下面几项，任何一项不过就什么也不写、不停也不启动任何服务：

1. 数据目录里没有旧版本的账本；
2. 数据目录已经初始化过；
3. 已有的启动项指向同一个数据目录。要换目录，先运行 `raindown daemon uninstall`；启动项读不懂时也一样，先卸载再装；
4. 没有别的中枢在应答，端口也没被别的程序占着。手动开着的 `raindown hub start` 要先停掉。

写好启动项之后，中枢没在 10 秒内就绪算失败，退出码是 1，输出里有日志里最近的报错和日志路径。这时启动项已经写好，系统会一直尝试重新启动它：处理好原因后再装一次，或者用 `raindown daemon uninstall` 撤掉。

日志：`$RAINDOWN_HOME/state/logs/hub.log`，按大小轮转。

plist 里写的是安装时 bun 与 `packages/cli/src/main.ts` 的绝对路径。仓库移动或 bun 重装后，`raindown daemon status` 和 `raindown doctor` 会报路径失效，先按[安装说明第 2 步](install.md#2-为服务单独克隆一份代码)核对命令指向，再重新安装。已有角色配置也引用了这些路径，需要按第 7 步重新生成。

## 以前装过节点服务的

以前的版本还会装第二个服务，节点（`dev.raindown.node`），用来在本机启动 agent。现在不再有它。

`raindown daemon install` 会停掉它并删除它的启动项，装完只剩中枢一个；`raindown daemon uninstall` 也会一起卸掉。旧启动项还在时，`raindown daemon status` 会提示重新安装。
数据目录里以前的 `config/node.yaml` 和 `config/roles/` 不会被删也不会被读，留着没有影响，可以自己删掉。

## 任务重试的升级与回滚限制

**任何一次任务重试（包括它生成的收件箱通知）之后，都不能沿用当前账本回滚到旧中枢与旧客户端**。这是账本格式与语义的单向迁移：旧版 `task.requeued` 的 `strictObject` 不认识新增的 `requested_by` / `retry_reason` 字段；旧版 `inbox.item_created` 的 `source` 枚举不认识 `task_retry`，旧 CLI 列收件箱也可能解析失败。此外，`failed → queued` 转换及后续 `task.started` 在旧状态机中不合法，重建会以 `ledger_inconsistent` 中止。保留当前 SQLite 投影、暂时不运行 `raindown hub rebuild` 并不能使旧版本兼容这份账本。

使用任务重试前，先停止中枢并备份账本，再启动新版本；使用该账本的客户端也须升级。需要退回旧版本时，必须停止服务并使用升级前的备份，不能继续使用已经发生任何任务重试或包含其收件箱通知的账本；升级后产生的记录不会包含在该备份中。

## 任务阶段：CLI 必须与中枢同步升级

**本版本起 CLI 必须与中枢同步升级（收件箱条目新增 `task_stage` 字段）**。中枢在读取收件箱时为关联任务的条目附加派生阶段 `task_stage`；旧 CLI 的收件箱条目是严格校验的，不认识该字段，对新中枢执行 `raindown inbox` 会解析失败。CLI 与中枢在同一台机器上使用同一份代码，升级时一起更新即可；协议形状不为旧 CLI 做兼容。`task_stage` 只在读取时派生，不写入账本，回滚中枢后不留痕迹。

## 本机验收记录（2026-10-24，add-m1-ledger-daemon 7.2）

环境：macOS 15.1（Darwin 24.1.0），bun 位于 `~/.bun/bin/bun`，`RAINDOWN_HOME=~/raindown-home`。

1. `raindown daemon install`：返回 `ok`，中枢健康检查通过（`ledger_seq: 2`），安装前自动做了一次账本备份。
2. `kill -9 <中枢 PID>`：1 秒内 launchd 拉起新进程（PID 78285 → 78730），`/v1/health` 恢复，`raindown daemon status` 退出码 0，账本序号连续。

结论：中枢被强杀后能自动恢复，账本完整。

## 从 Flow 迁移

Raindown 以前叫 Flow。停旧服务、旧目录怎么处理、重新安装，都照 [以前用过旧版](install.md#以前用过旧版) 做；这里只列改名带来的差别。

- **数据目录**：按 `RAINDOWN_HOME` → `FLOW_HOME` → 默认目录的顺序找。`~/raindown-home` 不存在而 `~/flow-home` 存在时，继续使用旧目录，`raindown doctor` 会显示来源与迁移提示。环境变量的空串视为未设置。
- **旧账本**：本版本的账本是 `state/ledger-v2.db`，不读取也不迁移旧版本的账本（`raindown.db`、`flow.db`、`ledger.db` 及其附属文件）。要从备份恢复，只能把本版本的备份复制回 `state/ledger-v2.db`；旧版本的备份改名放进来不会让格式兼容。
- **配置里的名字**：环境变量 `FLOW_*` 改为 `RAINDOWN_*`，MCP 服务器键 `flow` 改为 `raindown`，工具名 `mcp__flow__<工具>` 改为 `mcp__raindown__<工具>`。身份变量是例外：两套 actor 中任一个非 user 都会保留限制，两个不同的非 user 身份会报用法错误。
- **旧服务**：`raindown daemon install` 会先停掉并删除检测到的 `dev.flow.hub`、`dev.flow.node` 和 `dev.raindown.node`；`status` 和 `uninstall` 同时识别旧名字。
- **旧命令**：过渡期 `flow` 仍指向同一入口，只在 stderr 输出一行改名提示，stdout 与退出码保持不变。

兼容期内，普通环境变量优先读取新名、缺省回退旧名。HTTP 客户端只发送 `X-Raindown-Actor`，中枢仍接受 `X-Flow-Actor`；同时提供两个不同值时返回 400。`agents sync` 会用新受管标记原位替换 `flow-managed` 旧区块。已签发 token 的 `fht_` 前缀保持不变。
