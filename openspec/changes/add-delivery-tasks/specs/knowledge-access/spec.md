# Spec Delta

## ADDED Requirements

### Requirement: 只给使用者本人的操作
操作定义 SHALL 能标明"只给使用者本人"。带此标明的操作 MUST NOT 出现在任何 MCP 会话（未绑定、唤醒绑定、任务绑定）的工具列表中，按名字调用也 MUST 被拒绝；经命令行调用时只接受使用者本人（`actor=user`，经 CLI），否则返回 `user_only`；对应的中枢接口对非使用者本人的身份返回 403 `user_only`。下列操作 MUST 带此标明：签收（`task_accept`）、退回（`task_return`）、回复卡住的任务（`task_reply`）、取消 PR 订阅（`task_unsubscribe`）、接受与拒绝修改提案（`kb_proposals_accept`、`kb_proposals_reject`）、转移资源（`resource_transfer`）、处理收件箱条目（`inbox_act`）。

#### Scenario: MCP 会话看不到本人专用操作
- **WHEN** 以 `--actor claude` 启动的 MCP 会话列出工具
- **THEN** 列表中没有上面列出的任何一个操作

#### Scenario: 命令行由本人调用
- **WHEN** 使用者在命令行执行 `raindown task accept <id>`
- **THEN** 操作被执行，结果与网页上签收一致
