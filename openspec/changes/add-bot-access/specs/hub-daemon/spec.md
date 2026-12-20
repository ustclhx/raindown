## MODIFIED Requirements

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
- `raindown hub token issue <actor>` 签发的 token 绑定一个非 `user` 的操作者（现行只能签发节点令牌），中枢只保存其摘要；使用这类 token 时身份固定为绑定的操作者，`X-Raindown-Actor` 与之不一致时 MUST 返回 403，错误码为 `actor_mismatch`；不再有远程令牌：签发不接受 `--remote`，令牌登记表里出现带 `remote` 的记录时按登记表损坏处理、中枢拒绝启动，说明写出这几条记录的编号和"从 state/hub-tokens.json 删掉这几条记录再启动"；
- `raindown role credential issue <标识>` 签发的角色凭据绑定一个角色，令牌登记表保存编号、身份、类别、代交标记、时间和摘要，不存明文，明文另写进本机的凭据文件；使用它时身份固定为 `role:<标识>`，声明别的身份 MUST 返回 403 `actor_mismatch`；请求带的预期角色头与凭据所属角色不同，或非角色凭据带了预期角色头，MUST 返回 403 `role_mismatch`；角色文件不在、不合法或类别与登记的不一致时返回 403 `role_unavailable`；经角色页或命令行删除角色时，先让它的凭据全部失效并写进登记表，成功后才删角色文件；同一份角色凭据既可配给本机角色会话（读凭据文件），也可配给网络客户端（放进请求头）；
- 被 `raindown hub token revoke` 或 `raindown role credential revoke` 撤销的 token MUST 立即失效：两个入口走同一个撤销处理，撤销角色凭据时随后删除它的凭据文件。之后直接带旧值请求返回 401 `unauthorized`；凭据文件已删除时，本机角色会话在本地报 `credential_missing`、不发请求；文件没删掉时，会话照常读到旧值，请求被中枢以 401 拒绝；网络客户端的下一次请求返回 401 `unauthorized`（它启动时已读进请求头的旧值同样被拒）。

#### Scenario: 缺少 token
- **WHEN** 不带 token 请求 `GET /v1/tasks`
- **THEN** 返回 401，错误码为 `unauthorized`

#### Scenario: 绑定 token 冒充用户
- **WHEN** 使用一份测试夹具直接写入登记表的普通本机绑定（历史记录，现行签发已不能生成）请求，并在请求头中声明 `X-Raindown-Actor: user`
- **THEN** 返回 403 `actor_mismatch`，不产生任何事件

#### Scenario: 登记表里有远程令牌
- **WHEN** 令牌登记表里有一条带 `remote: true` 的记录，启动中枢
- **THEN** 中枢拒绝启动，错误码 `invalid_hub_tokens`，说明列出这条记录的编号并写明删掉它再启动；登记表文件逐字节不变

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

## ADDED Requirements

### Requirement: 叫醒与没人来领的定时工作
中枢 SHALL 订阅账本提交来决定叫醒，并在现有的 30 秒领取到期清扫里检查待领任务是否没人来领（启动时先扫一次）。中枢停止时 MUST 结束还在运行的叫醒命令，不等待在途的地址请求。叫醒不增加进程、端口、数据库或队列。

#### Scenario: 停止时有叫醒命令在跑
- **WHEN** 一条叫醒命令运行中，使用者停止中枢
- **THEN** 这条命令的整组进程被结束；中枢正常退出
