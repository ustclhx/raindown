# Spec Delta

## MODIFIED Requirements

### Requirement: Token 认证
除健康检查外，所有 API 都 MUST 携带 `Authorization: Bearer <token>`。认证失败返回 401，且不泄露任何账本内容。请求的操作者身份 SHALL 由 token 决定：
- `state/hub.token`（首次启动时生成，权限 0600）是 `user` 的 token；持有者可以用 `X-Raindown-Actor` 声明一个非 `user` 的身份，不声明时身份为 `user`；
- `raindown hub token issue <actor>` 签发的 token 绑定一个非 `user` 的操作者，中枢只保存其摘要；使用这类 token 时身份固定为绑定的操作者，`X-Raindown-Actor` 与之不一致时 MUST 返回 403，错误码为 `actor_mismatch`；
- `raindown role credential issue <标识>` 签发的角色凭据绑定一个角色，中枢只保存其摘要；使用它时身份固定为 `role:<标识>`，声明别的身份 MUST 返回 403 `actor_mismatch`；角色文件不在或不合法时返回 403 `role_unavailable`，经角色页或命令行删除角色时它的凭据全部撤销；
- 被 `raindown hub token revoke` 或 `raindown role credential revoke` 撤销的 token MUST 立即失效。

#### Scenario: 缺少 token
- **WHEN** 不带 token 请求 `GET /v1/tasks`
- **THEN** 返回 401，错误码为 `unauthorized`

#### Scenario: 绑定 token 冒充用户
- **WHEN** 使用签发给 `grok` 的 token 请求，并在请求头中声明 `X-Raindown-Actor: user`
- **THEN** 返回 403，错误码为 `actor_mismatch`，不产生任何事件

#### Scenario: 撤销后失效
- **WHEN** 用户运行 `raindown hub token revoke <id>` 之后，再用该 token 请求 `GET /v1/tasks`
- **THEN** 返回 401，错误码为 `unauthorized`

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

## ADDED Requirements

### Requirement: 角色相关的定时检查
中枢 SHALL 每 30 秒检查一次角色领取是否到期，与租约清扫共用时钟；中枢重启后第一次检查在启动完成后立即进行。

#### Scenario: 中枢停机期间到期
- **WHEN** 角色领取后中枢停机，重启时截止时间已过
- **THEN** 启动完成后立即写入领取到期事件，任务进"等你"
