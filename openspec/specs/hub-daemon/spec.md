# hub-daemon Specification

## Purpose
规定中枢守护进程 `raindownd` 的接口、认证、事件流、托管方式与自我保护，使任务账本有唯一、常驻、可被外部监控的持有者。

## Requirements

### Requirement: 唯一持有者
同一个 raindown-home 在同一时刻 SHALL 只有一个中枢进程持有账本。第二个中枢启动时 MUST 失败退出，并指出已有进程的 pid。

#### Scenario: 重复启动
- **WHEN** 中枢已在运行时再执行 `raindown hub start`
- **THEN** 新进程以非零状态退出，输出已有中枢的 pid，账本不受影响

### Requirement: 本机 HTTP API
中枢 SHALL 只监听本机回环地址（默认 `127.0.0.1:7477`，可配置端口，不可配置监听地址），提供版本化的 HTTP API（`/v1/...`）。请求与响应体都 MUST 由 JSON Schema 描述，错误响应采用与 CLI `--json` 一致的格式；唯一的例外是网络入口 `/v1/mcp`，它的请求与响应是 MCP 规范（2025-11-25）定义的 JSON-RPC，接口清单把它标为 `envelope: 'mcp'`，不进 `HubClient` 的 JSON 接口类型，模式导出只写一条指向规范的说明。别的机器要用网络入口，由使用者自己用私有网络工具转发，中枢不提供任何转发或公网发布。

#### Scenario: 健康检查
- **WHEN** 请求 `GET /v1/health`
- **THEN** 返回 200 与 `{ ok: true, data: { version, uptime, ledger_seq } }`，此接口无需认证

#### Scenario: 网络入口不在 JSON 接口类型里
- **WHEN** 运行 `bun run schemas:check`
- **THEN** 通过；`mcp`、`mcp-stream` 两个接口在导出里只有指向 MCP 规范的说明；`HubClient` 的 JSON 接口类型里没有它们

### Requirement: Token 认证
除健康检查外，所有 API 都 MUST 携带 `Authorization: Bearer <token>`。认证失败返回 401，且不泄露任何账本内容。请求的操作者身份 SHALL 由 token 决定：
- `state/hub.token`（首次启动时生成，权限 0600）是 `user` 的 token；持有者可以用 `X-Raindown-Actor` 声明一个非 `user` 的身份，不声明时身份为 `user`；
- `raindown hub token issue <actor>` 签发的 token 绑定一个非 `user` 的操作者（现行只能签发节点令牌），中枢只保存其摘要；使用这类 token 时身份固定为绑定的操作者，`X-Raindown-Actor` 与之不一致时 MUST 返回 403，错误码为 `actor_mismatch`；不再有远程令牌：签发不接受 `--remote`；令牌登记表的严格校验不再认识 `remote` 字段，带它的记录（不论值和是否已撤销）使校验失败、中枢拒绝启动，失败说明按问题位置指出这几条记录的编号，并要求先备份登记表、再把这几条记录整条删掉（确实还需要的按现行规则重新签发），MUST 不建议只删掉字段——那会让原来在本机端口被拒的旧凭据变成可用；中枢不自动改写登记表；
- `raindown role credential issue <标识>` 签发的角色凭据绑定一个角色，令牌登记表保存编号、身份、类别、代交标记、时间和摘要，不存明文，明文另写进本机的凭据文件；使用它时身份固定为 `role:<标识>`，声明别的身份 MUST 返回 403 `actor_mismatch`；请求带的预期角色头与凭据所属角色不同，或非角色凭据带了预期角色头，MUST 返回 403 `role_mismatch`；角色文件不在、不合法或类别与登记的不一致时返回 403 `role_unavailable`；经角色页或命令行删除角色时，先让它的凭据全部失效并写进登记表，成功后才删角色文件；同一份角色凭据既可配给本机角色会话（读凭据文件），也可配给网络客户端（放进请求头）；
- 使用者为数据源签发的接入密钥（明文前缀 `fhk_`）绑定一个数据源，令牌登记表保存编号、身份 `key:<编号>`、数据源标识与签发时的项目和来源、时间和摘要，明文另写进本机 0600 文件；普通令牌、角色凭据、接入密钥三种记录互斥，身份前缀与种类 MUST 双向一致；中枢启动清理孤立明文文件时按种类处理，MUST NOT 删除仍有效的接入密钥文件；接入密钥只能调用收数据口、只能写它绑定且快照一致的数据源，其他需认证接口返回 403 `forbidden`；
- 被 `raindown hub token revoke`、`raindown role credential revoke` 或 `raindown source key revoke` 撤销的 token MUST 立即失效：两个入口走同一个撤销处理，撤销角色凭据时随后删除它的凭据文件。之后直接带旧值请求返回 401 `unauthorized`；凭据文件已删除时，本机角色会话在本地报 `credential_missing`、不发请求；文件没删掉时，会话照常读到旧值，请求被中枢以 401 拒绝；网络客户端的下一次请求返回 401 `unauthorized`（它启动时已读进请求头的旧值同样被拒）。

#### Scenario: 缺少 token
- **WHEN** 不带 token 请求 `GET /v1/tasks`
- **THEN** 返回 401，错误码为 `unauthorized`

#### Scenario: 绑定 token 冒充用户
- **WHEN** 使用一份测试夹具直接写入登记表的普通本机绑定（历史记录，现行签发已不能生成）请求，并在请求头中声明 `X-Raindown-Actor: user`
- **THEN** 返回 403 `actor_mismatch`，不产生任何事件

#### Scenario: 登记表里有远程令牌
- **WHEN** 三组登记表分别有一条 `remote: true`、一条 `remote: false`、一条已撤销且带 `remote` 的记录，启动中枢
- **THEN** 三组都拒绝启动，错误码 `invalid_hub_tokens`，说明列出那条记录的编号并写明备份后删掉整条记录；登记表文件逐字节不变

#### Scenario: 照说明恢复后旧凭据仍无效
- **WHEN** 登记表里有一条原先因 `remote: true` 在本机端口被拒、未撤销的有效记录，和一条无关的节点令牌记录；启动被拒后，使用者照说明备份并删掉前者整条记录，再启动
- **THEN** 启动成功；前者原来的值请求 `GET /v1/tasks` 仍是 401 `unauthorized`；节点令牌照常可用

#### Scenario: 不能再签远程令牌
- **WHEN** 执行 `raindown hub token issue node:mac2 --remote`
- **THEN** 用法错误，退出码 2，登记表不变

#### Scenario: 撤销后失效
- **WHEN** 用户运行 `raindown hub token revoke <id>` 之后，再用该 token 请求 `GET /v1/tasks`
- **THEN** 返回 401，错误码为 `unauthorized`

#### Scenario: 用旧的令牌命令撤销角色凭据
- **WHEN** 用户对一份角色凭据运行 `raindown hub token revoke <id>`
- **THEN** 结果与 `raindown role credential revoke` 相同：登记表里这份凭据失效，凭据文件被删除；打开真实的角色详情页，这份凭据显示为已撤销、没有撤销按钮，有效凭据数减一

#### Scenario: 角色凭据冒充用户
- **WHEN** 用角色凭据请求任务列表并声明 `X-Raindown-Actor: user`
- **THEN** 返回 403 `actor_mismatch`，不产生任何事件

#### Scenario: 普通令牌冒用接入密钥身份
- **WHEN** 令牌登记表里有一条普通令牌记录的身份是 `key:abc`
- **THEN** 中枢拒绝启动，说明指出这条记录的编号与"身份前缀与种类不一致"

### Requirement: 事件流
中枢 SHALL 通过 SSE 提供事件流（`GET /v1/events?after=<seq>`）。客户端断线重连时带上最后收到的序号，MUST 能从断点继续，不丢失、不重复。事件流 MUST 按身份过滤：使用者本人收到全部事件；唤醒令牌只收到它所属项目的事件；角色凭据、派工令牌与接入密钥不能订阅（403 `forbidden`）；非本人收到的结果单事件去掉提交键与内容摘要；非本人收到的带外部标记的自由文字（实时、补发和单条读取都一样）经外部内容出口换成固定提示和编号（见 provenance）。

#### Scenario: 断线重连
- **WHEN** 客户端收到序号 10 后断开，在此期间产生了序号 11、12 两条事件，然后客户端以 `after=10` 重连
- **THEN** 客户端依次收到 11 与 12，之后继续接收新事件

#### Scenario: 唤醒令牌订阅
- **WHEN** `ws/a` 的唤醒令牌订阅事件流，之后 `ws/a` 与 `ws/b` 各产生一条事件
- **THEN** 只收到 `ws/a` 的那条

#### Scenario: 唤醒令牌断线补发
- **WHEN** `ws/a` 的唤醒令牌在 `after=<n>` 之后断开，期间 `ws/a` 与 `ws/b` 各产生事件，它带 `after=<n>` 重连，之后两个项目又各产生一条
- **THEN** 补发段和实时段都只有 `ws/a` 的事件，序号不重不漏

#### Scenario: 角色订阅
- **WHEN** 角色凭据请求 `GET /v1/events`
- **THEN** 返回 403 `forbidden`

### Requirement: launchd 托管
`raindown daemon install` SHALL 在 `~/Library/LaunchAgents/` 安装中枢与本机节点两个 launchd 任务，二者都设置为开机启动、崩溃后自动重启，日志写入 `state/logs/`。`raindown daemon uninstall` MUST 停止并移除这两个任务，不触碰账本。`raindown daemon status` 报告两个进程是否在运行、中枢健康状况、最近一次备份的时间，以及当前终端与常驻服务各自用的数据目录。

#### Scenario: 崩溃后自动恢复
- **WHEN** 中枢进程被 `kill -9`
- **THEN** launchd 在数秒内重新拉起中枢，重启后账本完整，正在运行的租约按原定期限继续有效

### Requirement: 外部心跳
配置了 `hub.heartbeat_url` 时，中枢 SHALL 按固定间隔（默认 5 分钟）请求该 URL。请求失败只记录日志，MUST NOT 影响中枢的其他功能。

#### Scenario: 心跳地址不可达
- **WHEN** 心跳地址连续请求失败
- **THEN** 中枢记录警告日志，任务调度和 API 照常工作

### Requirement: 账本备份
中枢 SHALL 每天对 `state/ledger-v2.db` 做一次在线一致性备份，保存到 `state/backups/`，保留最近 14 份（可配置）。备份过程中 MUST NOT 阻塞 API 写入超过 1 秒。只有本版本的备份能按本版本路径还原；把上一版的账本或备份改名放到 `state/ledger-v2.db` 不会让格式兼容，中枢 MUST NOT 为此做迁移。

#### Scenario: 备份可恢复
- **WHEN** 把一份本版本的备份复制回 `state/ledger-v2.db` 后启动中枢
- **THEN** 中枢正常启动，任务状态与备份时刻一致

### Requirement: 只有用户能做的操作
回复任务、签收与退回交付任务的结果单、换手、管理角色与角色凭据、取消 PR 订阅、处理收件箱条目（"忽略自己发起的条目"与非 reply 唤醒的主管撤回本项目提问除外）、读取密钥、管理 token 这几类接口，中枢 SHALL 校验请求身份为 `user`，否则 MUST 返回 403，错误码为 `user_only`（角色凭据先被默认拒绝挡下，返回 `forbidden`），并且不产生任何事件。用户 token 声明了 `user` 以外的身份时，按声明的身份处理。交付任务的取消与重试只接受 `user`；领取与上报接受 `user` 和看得到这张任务的角色，由交付服务统一检查，已有的上游作用域错误优先返回。

#### Scenario: AI 批准自己的审批请求
- **WHEN** 用户 token 声明 `X-Raindown-Actor: codex` 调用 `POST /v1/tasks/<任务>/reply`，内容为批准（派工令牌直调同一接口则先被 `forbidden` 拒绝，不在此场景）
- **THEN** 返回 403，错误码为 `user_only`，任务仍处于 `blocked(awaiting_approval)`

#### Scenario: 冒用身份签收
- **WHEN** 用户 token 带 `X-Raindown-Actor: claude` 调用 `POST /v1/tasks/<id>/accept` 或 `/return`
- **THEN** 都返回 403 `user_only`，账本不新增事件

#### Scenario: 冒用身份换手
- **WHEN** 用户 token 带 `X-Raindown-Actor: claude` 调用 `POST /v1/tasks/<id>/handoff`
- **THEN** 返回 403 `user_only`，账本不新增事件

### Requirement: 改名兼容与显式账本迁移
中枢 SHALL 只打开 `state/ledger-v2.db`。`state/` 下存在旧版本的账本文件（`raindown.db`、`flow.db`、上一版的 `ledger.db` 或以它们加 `-` 开头的附属文件）时，MUST 按 task-ledger "旧账本拒绝启动"以 `ledger_incompatible` 拒绝，只按文件名判断、不打开这些文件，不提供改名迁移。新备份使用 `raindown-*.db`，列出和轮转 MUST 同时识别旧 `flow-*.db`。

#### Scenario: 仅存在旧账本
- **WHEN** 启动时 `state/` 下只有旧的 `flow.db`
- **THEN** 启动失败，不创建新账本、不生成令牌，错误提示换一个新的数据目录并列出旧文件，不给改名步骤

#### Scenario: 上一版的账本
- **WHEN** 分别用上一版建的空数据目录和有任务的数据目录启动中枢、运行 `raindown doctor`
- **THEN** 都以 `ledger_incompatible` 拒绝，提示另建数据目录；`state/ledger.db` 及其附属文件逐字节不变，`state/` 下没有生成 `ledger-v2.db` 及其附属文件，也没有生成令牌文件

### Requirement: 旧 actor 请求头兼容
客户端 SHALL 只发送 `X-Raindown-Actor`；中枢 SHALL 以相同规则接受 `X-Flow-Actor`，两头同时出现且值不同时 MUST 返回 400。

#### Scenario: 新旧头冲突
- **WHEN** 同一请求的两套 actor 头分别为 user 与 codex
- **THEN** 返回 400，不产生账本事件

### Requirement: launchd 旧标签迁移
install SHALL 检测旧 `dev.flow.hub`、`dev.flow.node` plist，先 bootout 再删除，报告清理结果，再安装新标签；status、uninstall SHALL 同时识别旧标签。新 plist SHALL 使用 RAINDOWN_HOME。

#### Scenario: 旧服务重装
- **WHEN** 安装前存在旧标签的 plist
- **THEN** 旧服务停止、旧 plist 删除，输出说明；新服务使用 dev.raindown 标签

### Requirement: 角色相关的定时检查
中枢 SHALL 每 30 秒检查一次角色领取是否到期，与租约清扫共用时钟和同一个可注入时钟的定时调度；中枢重启后第一次检查在启动完成后立即进行。一次检查里每张任务的判断用同一个时刻，到了截止时间（含恰好相等）即算到期。

#### Scenario: 中枢停机期间到期
- **WHEN** 角色领取后中枢停机，重启时截止时间已过
- **THEN** 启动完成后立即写入领取到期事件，任务进"等你"

### Requirement: 叫醒与没人来领的定时工作
中枢 SHALL 订阅账本提交来决定叫醒，并在现有的领取到期清扫里检查没人来领（启动立即、之后每 30 秒）。两者在同一个版本里启用。中枢停止时 MUST 按顺序：停止订阅与取新待发、丢弃待发、取消在途地址请求、整组结束在途叫醒命令（2 秒内没结束就强制结束并核实组内无残留），然后关闭账本。叫醒不增加进程、端口、数据库或队列。

#### Scenario: 停止时有叫醒命令在跑
- **WHEN** 一条忽略 SIGTERM、并起了子进程的叫醒命令运行中，另有一条待发，使用者停止中枢
- **THEN** 这条命令和它的子进程都被结束；待发的那条没有发出；中枢正常退出

### Requirement: 采样文件随中枢启停
采样 SHALL 存在单独的、可以随时丢弃的数据库文件 `state/observations.db`（与搜索索引 `state/index.db` 同类），不在账本文件里；账本备份代码不变。中枢 SHALL 在开始监听之前清掉过期和超量的采样，运行中每小时清一次；这个连接一直开着覆写删除，每次清完截断预写日志并检查返回结果，遇到读者占用就等下一次。停机时取消还没完成的探测请求、不写它们的结果。每次新建这个文件时 SHALL 把随机库标识和建库时间存进文件；账本里的采样引用、查询游标和翻转边界都写（库标识，行号），库标识与当前不同时引用显示"原始数据不可用"、游标返回 400 要求从头查。只有文件不存在、或 SQLite 确认损坏（`SQLITE_CORRUPT` 或 `SQLITE_NOTADB`）时 MUST 按空库重建：旧文件连同预写日志直接删掉、日志写一行，各数据源显示暂无数据，账本不受影响；忙、无权限、磁盘满照常报错，MUST NOT 重建。

#### Scenario: 停机期间过期
- **WHEN** 一个保留 2 天的数据源有一条 `text` 带随机标记串的采样，中枢停机 3 天后启动
- **THEN** 开始监听之前这条采样已被删除；`observations.db` 和它的预写日志里搜不到标记串；当天的账本备份存在、能打开、里面也搜不到标记串

#### Scenario: 采样文件被删
- **WHEN** 中枢停着时删掉 `state/observations.db`，再启动
- **THEN** 中枢正常启动；数据源页显示暂无数据；账本里的任务、越线记录都还在；分诊任务里引用旧采样的地方显示"原始数据不可用"；删除前拿到的查询游标再用返回 400

#### Scenario: 采样文件损坏与被占用
- **WHEN** 分别把 `observations.db` 换成一段乱码、让它无权限读取，再启动中枢
- **THEN** 乱码时换成空库、日志一行"采样文件损坏，已换成空库"；无权限时照常报错、不删文件

#### Scenario: 停机时探测在路上
- **WHEN** 一次探测发出后对方 10 秒不回，期间中枢收到停机信号
- **THEN** 中枢照常完成停机，不写这次探测的结果；下次启动后这段时间显示为"自 <时间> 起没收到新数据"

### Requirement: 没有初始化不启动
数据目录没有初始化过（`config/`、`brain/`、`raw/` 不都是 git 认可的仓库，只有空的 `.git` 不算）时，`raindown hub start` 与 `raindown daemon install` MUST 以 `not_initialized` 失败，提示先运行 `raindown init`，MUST NOT 启动中枢或留下任何文件。

#### Scenario: 空目录里启动中枢
- **WHEN** 数据目录不存在，运行 `raindown hub start`
- **THEN** 以 `not_initialized` 失败，提示运行 `raindown init`，数据目录没有被创建

### Requirement: 根地址转到网页
对 `GET /`，请求的 `Accept` 含 `text/html` 时中枢 SHALL 转到 `/ui`；其他请求照旧返回 `not_found`。跳转不需要认证，也不含任何数据。

#### Scenario: 浏览器与接口客户端
- **WHEN** 分别用浏览器和 `Accept: application/json` 的客户端请求 `/`
- **THEN** 前者得到 303 到 `/ui`，后者得到 404 `not_found`

### Requirement: 安装常驻服务前先检查
安装前 MUST 依次检查，任何一条不过就拒绝，MUST NOT 写启动项、停止或启动任何服务：数据目录是旧版本建的（`ledger_incompatible`）；没有初始化过（`not_initialized`）；已有的启动项指向另一个数据目录或看不出指向哪里（`daemon_home_mismatch`，写明现在指哪、这次要指哪，让人先 `raindown daemon uninstall`）；中枢的端口被别的程序占着（`hub_port_busy`）；已有中枢在应答，而它不是常驻服务自己的（`hub_already_running`）。同一个目录的不同写法（例如符号链接）算同一个。改名前的旧服务在运行时不受后两条限制，照旧先停掉再安装。

#### Scenario: 旧目录或没有初始化
- **WHEN** 数据目录有旧版本的账本文件，或者还没有初始化，运行 `raindown daemon install`
- **THEN** 命令失败，没有写入启动项，没有调用系统的加载命令，数据目录不变

#### Scenario: 已经指向另一个数据目录
- **WHEN** 启动项指向目录甲，用目录乙运行 `raindown daemon install`
- **THEN** 以 `daemon_home_mismatch` 失败，说明里有甲和乙的路径与 `raindown daemon uninstall`，启动项不变

#### Scenario: 手动开着一个中枢
- **WHEN** 已经用 `raindown hub start` 手动开着中枢，运行 `raindown daemon install`
- **THEN** 以 `hub_already_running` 失败，没有写入启动项

#### Scenario: 重新安装正在运行的服务
- **WHEN** 常驻服务正在运行，用同一个数据目录再次运行 `raindown daemon install`
- **THEN** 照常更新启动项并重启服务

### Requirement: 安装结果如实说明
应答的中枢 MUST 是系统刚启动的那个进程、认这个数据目录的凭据、版本与现在的代码一致，才算安装成功。安装成功 MUST 写明数据目录、运行的代码入口和提交编号。期限内没有就绪 MUST 算失败（`hub_health_timeout`），写明日志里这次安装之后最近一条报错的第一行和日志文件的位置，报错里的长串字符 MUST 遮住，MUST NOT 带出其他日志行；启动项保留。

#### Scenario: 中枢起不来
- **WHEN** 安装后中枢在期限内没有就绪，日志里有新的报错
- **THEN** 命令以非零状态退出，输出这条报错和日志文件的完整路径

#### Scenario: 应答的是别的中枢
- **WHEN** 安装后在端口上应答的是另一个中枢，或者是旧版本的中枢
- **THEN** 命令以 `hub_health_timeout` 失败，不报告安装成功

### Requirement: 恢复备份之后
停中枢、把原账本连同它的 WAL 与 SHM 文件挪开、把一份本版本的完整账本备份放回 `state/ledger-v2.db` 再启动时，中枢 SHALL 保证：已撤销的凭据仍然无效（凭据登记表不在账本备份里）；角色文件是现状，拿掉的能力与项目仍然没有；持有动作照现有规则逐项检查持有人、许可与到期；备份里已有的日报、计数、判定、开过的任务、生成过的条目、交过的结果单不会再做一遍。备份里已记下的成效计数照旧有效，之后的天按当时还能读到的采样补记；采样文件同时换过时，覆盖起点从换库那一刻重新开始，此前还没记的天记为 `not_covered`。备份时刻之后发生的事随账本回退，之后可能按当时还能读到的数据重新发生，对外送达不保证恰好一次；文档 MUST 写明这一点。

#### Scenario: 已撤的凭据不复活
- **WHEN** 做一份真实在线备份（核对其中有有效领取），再撤销某个角色的旧凭据，然后停中枢、放回这份备份、启动
- **THEN** 旧凭据请求返回 401

#### Scenario: 拿掉的能力不复活
- **WHEN** 备份后从角色文件拿掉 `task_create`、保留一个它看得见的项目，用另签的有效凭据在这个项目建任务；放回备份后再建一次
- **THEN** 两次都被拒；正向对照：拿掉前同一凭据在同一项目建任务成功

#### Scenario: 动作不重做
- **WHEN** 判定与条目生成之后做一份备份，再放回同一份备份重启两次
- **THEN** 没有第二条判定、日报、条目或任务；同一结果单原样重交返回同一回执

#### Scenario: 观察到一半时恢复且换了采样文件
- **WHEN** 一份观察 3 天的度量记下第 1 天后做一份备份；第 2 天中午采样文件换成空库，当天恢复写入并持续采满第 3 天；之后放回这份备份
- **THEN** 第 1 天的计数仍在、不重算；第 2 天 `not_covered`，第 3 天完整；到期证据不足，只列第 2 天

#### Scenario: 只放回账本
- **WHEN** 同样的备份放回时采样文件还在，数据没到期、没超量删除、停机短于空档阈值
- **THEN** 所有天都补记完整，到期按计数正常判达标或未达标
