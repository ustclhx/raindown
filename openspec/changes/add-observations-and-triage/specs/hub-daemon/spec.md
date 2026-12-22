## MODIFIED Requirements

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

## ADDED Requirements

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
