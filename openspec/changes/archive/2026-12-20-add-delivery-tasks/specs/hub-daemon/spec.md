# Spec Delta

## MODIFIED Requirements

### Requirement: 只有用户能做的操作
回复任务、签收与退回交付任务的结果单、取消 PR 订阅、处理收件箱条目（"忽略自己发起的条目"与非 reply 唤醒的主管撤回本项目提问除外）、读取密钥、管理 token 这几类接口，中枢 SHALL 校验请求身份为 `user`，否则 MUST 返回 403，错误码为 `user_only`，并且不产生任何事件。用户 token 声明了 `user` 以外的身份时，按声明的身份处理。交付任务的领取、交结果与取消、重试，在本变更中同样只接受 `user`，由交付服务统一检查，已有的上游作用域错误优先返回。

#### Scenario: AI 批准自己的审批请求
- **WHEN** 用户 token 声明 `X-Raindown-Actor: codex` 调用 `POST /v1/tasks/<任务>/reply`，内容为批准（派工令牌直调同一接口则先被 `forbidden` 拒绝，不在此场景）
- **THEN** 返回 403，错误码为 `user_only`，任务仍处于 `blocked(awaiting_approval)`

#### Scenario: 冒用身份签收
- **WHEN** 用户 token 带 `X-Raindown-Actor: claude` 调用 `POST /v1/tasks/<id>/accept` 或 `/return`
- **THEN** 都返回 403 `user_only`，账本不新增事件

### Requirement: 账本备份
中枢 SHALL 每天对 `state/ledger.db` 做一次在线一致性备份，保存到 `state/backups/`，保留最近 14 份（可配置）。备份过程中 MUST NOT 阻塞 API 写入超过 1 秒。

#### Scenario: 备份可恢复
- **WHEN** 把一份备份复制回 `state/ledger.db` 后启动中枢
- **THEN** 中枢正常启动，任务状态与备份时刻一致

### Requirement: 改名兼容与显式账本迁移
中枢 SHALL 只打开 `state/ledger.db`。`state/` 下存在旧版本的账本文件（`raindown.db`、`flow.db` 或以它们加 `-` 开头的附属文件）时，MUST 按 task-ledger "旧账本拒绝启动"以 `ledger_incompatible` 拒绝，只按文件名判断、不打开这些文件，不提供改名迁移。新备份使用 `raindown-*.db`，列出和轮转 MUST 同时识别旧 `flow-*.db`。

#### Scenario: 仅存在旧账本
- **WHEN** 启动时 `state/` 下只有旧的 `flow.db`
- **THEN** 启动失败，不创建新账本、不生成令牌，错误提示换一个新的数据目录并列出旧文件，不给改名步骤
