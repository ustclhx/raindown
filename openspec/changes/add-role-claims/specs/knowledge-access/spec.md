# Spec Delta

## MODIFIED Requirements

### Requirement: 只给使用者本人的操作
操作定义 SHALL 能标明"只给使用者本人"。四类 MCP 会话（未绑定、唤醒绑定、派工绑定、角色）都 MUST NOT 列出且不能按名调用带此标明的操作，直接调用返回 `unknown_tool`；经命令行调用时只接受使用者本人（`actor=user`，经 CLI），否则返回 `user_only`；有中枢接口的，接口对使用者令牌降级的身份返回 403 `user_only`，对角色凭据返回 403 `forbidden`。下列操作 MUST 带此标明：签收（`task_accept`）、退回（`task_return`）、回复卡住的任务（`task_reply`）、取消 PR 订阅（`task_unsubscribe`）、接受与拒绝修改提案（`kb_proposals_accept`、`kb_proposals_reject`）、转移资源（`resource_transfer`）、换手（`task_handoff`），以及全部角色管理操作（`role_list`、`role_show`、`role_add`、`role_edit`、`role_remove`、`role_credential_issue`、`role_credential_revoke`、`role_config`、`role_trial`、`role_trial_show`）。

#### Scenario: MCP 会话看不到本人专用操作
- **WHEN** 分别以未绑定、唤醒绑定、任务绑定三种方式启动的 MCP 会话列出工具，并按名字调用 `task_accept`
- **THEN** 三类会话都不列出且不能按名调用本人专用操作。未绑定和普通唤醒仍列出 inbox_act，派工绑定仍不列出，直接调用返回 unknown_tool。reply 唤醒仍受写操作限制。

#### Scenario: 命令行由本人调用
- **WHEN** 两张条件相同的交付任务，一张由使用者在命令行执行 `raindown task accept <id> --submission-id <sid>`，另一张在网页上签收
- **THEN** 两张任务都签收成功，记录的决定人与"本人确认"一致

#### Scenario: 角色会话看不到本人专用操作
- **WHEN** 角色会话列出工具，并按名调用 `task_handoff`、`role_credential_issue`
- **THEN** 列表里没有它们，按名调用都返回 `unknown_tool`

## ADDED Requirements

### Requirement: 角色会话经中枢读知识
角色会话的 `kb_search`、`kb_get` SHALL 经中枢读取，按角色的项目过滤；会话本地 MUST NOT 打开知识库或数据库文件。中枢的知识接口接受派工令牌与角色凭据，其他身份不变。

#### Scenario: 不读本地文件
- **WHEN** 测试替身让会话进程里打开本地知识库或数据库的函数一被调用就失败，角色会话调用 `kb_search` 与 `kb_get`
- **THEN** 两次都照常返回中枢给出的结果，替身没有被调用
