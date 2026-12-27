# hub-daemon 增量

## MODIFIED Requirements

### Requirement: 本机 HTTP API
中枢 SHALL 只监听本机回环地址（默认 `127.0.0.1:7477`，可配置端口，不可配置监听地址），提供版本化的 HTTP API（`/v1/...`）。请求与响应体都 MUST 由 JSON Schema 描述，错误响应采用与 CLI `--json` 一致的格式；例外是网络入口 `/v1/mcp` 与专用地址 `/v1/mcp/:code`，请求与响应是 MCP 规范（2025-11-25 与 2026-07-28）定义的 JSON-RPC，接口清单把它标为 `envelope: 'mcp'`，不进 `HubClient` 的 JSON 接口类型，模式导出只写一条指向规范的说明；`/v1` 之外的登录接口按 OAuth 的格式，不进接口清单。别的机器要用网络入口，由使用者自己用私有网络工具转发，中枢不提供任何转发或公网发布。

#### Scenario: 健康检查
- **WHEN** 请求 `GET /v1/health`
- **THEN** 返回 200 与 `{ ok: true, data: { version, uptime, ledger_seq } }`，此接口无需认证

#### Scenario: 网络入口不在 JSON 接口类型里
- **WHEN** 运行 `bun run schemas:check`
- **THEN** 通过；`mcp`、`mcp-stream` 两个接口在导出里只有指向 MCP 规范的说明；`HubClient` 的 JSON 接口类型里没有它们

### Requirement: Token 认证
除健康检查外，`/v1` 下所有 API 都 MUST 携带 `Authorization: Bearer <token>`；`/v1` 之外的登录接口不需要（见 bot-connect）。认证失败返回 401，且不泄露任何账本内容。请求的操作者身份 SHALL 由 token 决定，各种 token 各有一条规则；登录得到的访问令牌身份固定为它绑定的角色，只在自己的专用地址上有效。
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
- **WHEN** 登记表里有一条原先因 `remote: true` 在本机端口被拒、未撤销的有效记录，和一条无关的角色凭据记录；启动被拒后，使用者照说明备份并删掉前者整条记录，再启动
- **THEN** 启动成功；前者原来的值请求 `GET /v1/tasks` 仍是 401 `unauthorized`；角色凭据照常可用

#### Scenario: 不能再签远程令牌
- **WHEN** 执行 `raindown hub token issue node:mac2`，带或不带 `--remote`，再用使用者令牌请求 `POST /v1/hub/tokens`
- **THEN** 前者是未知命令、退出码 2，后者 404；登记表不变

#### Scenario: 以前的节点令牌
- **WHEN** 登记表里有一条以前签给 `node:mac1` 的有效记录，用它请求任务列表；使用者随后撤销它再请求一次
- **THEN** 第一次返回 403 `scope_denied`，说明写明这份令牌已经停用、请撤销；撤销后返回 401 `unauthorized`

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

### Requirement: 叫醒与没人来领的定时工作
中枢 SHALL 订阅账本提交来决定叫醒，并在现有的领取到期清扫里检查没人来领和没来取（启动立即、之后每 30 秒）。两者在同一个版本里启用。中枢停止时 MUST 按顺序：停止订阅与取新待发、丢弃待发、清掉补发和空位复查的定时、取消在途地址请求、整组结束在途叫醒命令（2 秒内没结束就强制结束并核实组内无残留），然后关闭账本。叫醒不增加进程、端口、数据库或队列，只多一个小状态文件（见 role-wake"同一轮只叫一次"）。

#### Scenario: 停止时有叫醒命令在跑
- **WHEN** 一条忽略 SIGTERM、并起了子进程的叫醒命令运行中，另有一条待发，使用者停止中枢
- **THEN** 这条命令和它的子进程都被结束；待发的那条没有发出；中枢正常退出

#### Scenario: 停止时有补发在等
- **WHEN** 一次通知因拒绝连接在等 30 秒后补发，另一个角色的空位复查在等，使用者停止中枢
- **THEN** 中枢立即正常退出，之后没有任何请求发出；再启动后该叫的各叫一次

## ADDED Requirements

### Requirement: 本机令牌与绑定令牌的身份
这两种令牌的身份 SHALL 固定：
- `state/hub.token`（首次启动时生成，权限 0600）是 `user` 的 token；持有者可以用 `X-Raindown-Actor` 声明一个非 `user` 的身份，不声明时身份为 `user`；
- 没有签发普通令牌的命令和接口；登记表里以前签的普通令牌仍绑定一个非 `user` 的操作者，中枢只保存其摘要，使用时身份固定为绑定的操作者，`X-Raindown-Actor` 与之不一致时 MUST 返回 403，错误码为 `actor_mismatch`；以前签给节点（`node:<标识>`）的令牌调用任何需认证接口 MUST 返回 403 `scope_denied`，仍能列出和撤销

#### Scenario: 各自的身份
- **WHEN** 分别用 `state/hub.token`、登记表里以前签的一份普通令牌请求任务列表，都声明 `X-Raindown-Actor: demo`
- **THEN** 第一个按 `demo` 的身份处理；第二个返回 403 `actor_mismatch`

### Requirement: 手动签发的角色凭据的身份
`raindown role credential issue <标识>` 签发的角色凭据 SHALL 绑定一个角色，令牌登记表保存编号、身份、类别、代交标记、时间和摘要，不存明文，明文另写进本机的凭据文件；使用它时身份固定为 `role:<标识>`，声明别的身份 MUST 返回 403 `actor_mismatch`；请求带的预期角色头与凭据所属角色不同，或非角色凭据带了预期角色头，MUST 返回 403 `role_mismatch`；角色文件不在、不合法或类别与登记的不一致时返回 403 `role_unavailable`；经角色页或命令行删除角色时，先让它的凭据全部失效并写进登记表，成功后才删角色文件；同一份角色凭据既可配给本机角色会话（读凭据文件），也可配给网络客户端（放进请求头）；

#### Scenario: 删除角色
- **WHEN** 使用者删除一个有有效凭据的角色，再用那份凭据请求
- **THEN** 登记表里先标为已撤销，请求返回 401 `unauthorized`

### Requirement: 不再有远程令牌
系统 MUST NOT 再有远程令牌：令牌登记表的严格校验不再认识 `remote` 字段，带它的记录（不论值和是否已撤销）使校验失败、中枢拒绝启动，失败说明按问题位置指出这几条记录的编号，并要求先备份登记表、再把这几条记录整条删掉，MUST 不建议只删掉字段——那会让原来在本机端口被拒的旧凭据变成可用；中枢不自动改写登记表；

#### Scenario: 旧登记表带 remote
- **WHEN** 登记表里有一条带 `remote` 的记录，启动中枢
- **THEN** 拒绝启动，指出那条记录的编号，登记表不变

### Requirement: 接入密钥的身份
使用者为数据源签发的接入密钥（明文前缀 `fhk_`）SHALL 绑定一个数据源，令牌登记表保存编号、身份 `key:<编号>`、数据源标识与签发时的项目和来源、时间和摘要，明文另写进本机 0600 文件；普通令牌、角色凭据、接入密钥三种记录互斥，身份前缀与种类 MUST 双向一致；中枢启动清理孤立明文文件时按种类处理，MUST NOT 删除仍有效的接入密钥文件；接入密钥只能调用收数据口、只能写它绑定且快照一致的数据源，其他需认证接口返回 403 `forbidden`；

#### Scenario: 拿接入密钥读任务
- **WHEN** 用一把有效的接入密钥请求任务列表
- **THEN** 返回 403 `forbidden`
