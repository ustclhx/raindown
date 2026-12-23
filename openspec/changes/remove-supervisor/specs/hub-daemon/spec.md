## MODIFIED Requirements

### Requirement: 只有用户能做的操作
回复任务、签收与退回交付任务的结果单、换手、管理角色与角色凭据、取消 PR 订阅、处理收件箱条目（"忽略自己发起的条目"除外）、读取密钥、管理 token 这几类接口，中枢 SHALL 校验请求身份为 `user`，否则 MUST 返回 403，错误码为 `user_only`（角色凭据先被默认拒绝挡下，返回 `forbidden`），并且不产生任何事件。用户 token 声明了 `user` 以外的身份时，按声明的身份处理。交付任务的取消与重试只接受 `user`；领取与上报接受 `user` 和看得到这张任务的角色，由交付服务统一检查，已有的上游作用域错误优先返回。

#### Scenario: AI 批准自己的审批请求
- **WHEN** 用户 token 声明 `X-Raindown-Actor: codex` 调用 `POST /v1/tasks/<任务>/reply`，内容为批准（派工令牌直调同一接口则先被 `forbidden` 拒绝，不在此场景）
- **THEN** 返回 403，错误码为 `user_only`，任务仍处于 `blocked(awaiting_approval)`

#### Scenario: 冒用身份签收
- **WHEN** 用户 token 带 `X-Raindown-Actor: claude` 调用 `POST /v1/tasks/<id>/accept` 或 `/return`
- **THEN** 都返回 403 `user_only`，账本不新增事件

#### Scenario: 冒用身份换手
- **WHEN** 用户 token 带 `X-Raindown-Actor: claude` 调用 `POST /v1/tasks/<id>/handoff`
- **THEN** 返回 403 `user_only`，账本不新增事件

## REMOVED Requirements

### Requirement: 事件流
**Reason**: 内容里有唤醒令牌专用的规则和场景，整条换成新写的一条。
**Migration**: 见新增的"事件流的订阅与续传"，其余规则和场景原样保留。

## ADDED Requirements

### Requirement: 事件流的订阅与续传
中枢 SHALL 通过 SSE 提供事件流（`GET /v1/events?after=<seq>`）。客户端断线重连时带上最后收到的序号，MUST 能从断点继续，不丢失、不重复。事件流 MUST 按身份过滤：使用者本人收到全部事件；角色凭据、派工令牌与接入密钥不能订阅（403 `forbidden`）；非本人收到的结果单事件去掉提交键与内容摘要；非本人收到的带外部标记的自由文字（实时、补发和单条读取都一样）经外部内容出口换成固定提示和编号（见 provenance）。

#### Scenario: 断线重连
- **WHEN** 客户端收到序号 10 后断开，在此期间产生了序号 11、12 两条事件，然后客户端以 `after=10` 重连
- **THEN** 客户端依次收到 11 与 12，之后继续接收新事件

#### Scenario: 角色订阅
- **WHEN** 角色凭据请求 `GET /v1/events`
- **THEN** 返回 403 `forbidden`
