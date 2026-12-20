# Spec Delta

## MODIFIED Requirements

### Requirement: Token 认证
除健康检查外，所有 API 都 MUST 携带 `Authorization: Bearer <token>`。认证失败返回 401，且不泄露任何账本内容。请求的操作者身份 SHALL 由 token 决定：
- `state/hub.token`（首次启动时生成，权限 0600）是 `user` 的 token；持有者可以用 `X-Raindown-Actor` 声明一个非 `user` 的身份，不声明时身份为 `user`；
- `raindown hub token issue <actor>` 签发的 token 绑定一个非 `user` 的操作者，中枢只保存其摘要；使用这类 token 时身份固定为绑定的操作者，`X-Raindown-Actor` 与之不一致时 MUST 返回 403，错误码为 `actor_mismatch`；
- `raindown role credential issue <标识>` 签发的角色凭据绑定一个角色，令牌登记表保存编号、身份、类别、代交标记、时间和摘要，不存明文，明文另写进本机的凭据文件；使用它时身份固定为 `role:<标识>`，声明别的身份 MUST 返回 403 `actor_mismatch`；请求带的预期角色头与凭据所属角色不同，或非角色凭据带了预期角色头，MUST 返回 403 `role_mismatch`；角色文件不在、不合法或类别与登记的不一致时返回 403 `role_unavailable`；经角色页或命令行删除角色时，先让它的凭据全部失效并写进登记表，成功后才删角色文件；
- 被 `raindown hub token revoke` 或 `raindown role credential revoke` 撤销的 token MUST 立即失效：两个入口走同一个撤销处理，撤销角色凭据时随后删除它的凭据文件。之后直接带旧值请求返回 401 `unauthorized`；凭据文件已删除时，本机角色会话在本地报 `credential_missing`、不发请求；文件没删掉时，会话照常读到旧值，请求被中枢以 401 拒绝。

#### Scenario: 缺少 token
- **WHEN** 不带 token 请求 `GET /v1/tasks`
- **THEN** 返回 401，错误码为 `unauthorized`

#### Scenario: 绑定 token 冒充用户
- **WHEN** 使用一份绑定 token 请求，并在请求头中声明 `X-Raindown-Actor: user`：一份是测试夹具直接写入登记表的普通本机绑定（历史记录，现行签发已不能生成），一份是现行签发能生成的带 remote 的绑定
- **THEN** 两次都返回 403 `actor_mismatch`，不产生任何事件：身份冲突先于"远程令牌不能用本机端口"判定

#### Scenario: 撤销后失效
- **WHEN** 用户运行 `raindown hub token revoke <id>` 之后，再用该 token 请求 `GET /v1/tasks`
- **THEN** 返回 401，错误码为 `unauthorized`

#### Scenario: 用旧的令牌命令撤销角色凭据
- **WHEN** 用户对一份角色凭据运行 `raindown hub token revoke <id>`
- **THEN** 结果与 `raindown role credential revoke` 相同：登记表里这份凭据失效，凭据文件被删除；打开真实的角色详情页，这份凭据显示为已撤销、没有撤销按钮，有效凭据数减一

#### Scenario: 角色凭据冒充用户
- **WHEN** 用角色凭据请求任务列表并声明 `X-Raindown-Actor: user`
- **THEN** 返回 403 `actor_mismatch`，不产生任何事件

### Requirement: 事件流
中枢 SHALL 通过 SSE 提供事件流（`GET /v1/events?after=<seq>`）。客户端断线重连时带上最后收到的序号，MUST 能从断点继续，不丢失、不重复。事件流 MUST 按身份过滤：使用者本人收到全部事件；唤醒令牌只收到它所属项目的事件；角色凭据与派工令牌不能订阅（403 `forbidden`）；非本人收到的结果单事件去掉提交键与内容摘要。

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

### Requirement: 账本备份
中枢 SHALL 每天对 `state/ledger-v2.db` 做一次在线一致性备份，保存到 `state/backups/`，保留最近 14 份（可配置）。备份过程中 MUST NOT 阻塞 API 写入超过 1 秒。只有本版本的备份能按本版本路径还原；把上一版的账本或备份改名放到 `state/ledger-v2.db` 不会让格式兼容，中枢 MUST NOT 为此做迁移。

#### Scenario: 备份可恢复
- **WHEN** 把一份本版本的备份复制回 `state/ledger-v2.db` 后启动中枢
- **THEN** 中枢正常启动，任务状态与备份时刻一致

## ADDED Requirements

### Requirement: 角色相关的定时检查
中枢 SHALL 每 30 秒检查一次角色领取是否到期，与租约清扫共用时钟和同一个可注入时钟的定时调度；中枢重启后第一次检查在启动完成后立即进行。一次检查里每张任务的判断用同一个时刻，到了截止时间（含恰好相等）即算到期。

#### Scenario: 中枢停机期间到期
- **WHEN** 角色领取后中枢停机，重启时截止时间已过
- **THEN** 启动完成后立即写入领取到期事件，任务进"等你"
