## MODIFIED Requirements

### Requirement: 不经审批放行的 raindown 工具
非派工会话不经审批放行的 raindown 工具 SHALL 是 `kb_search`、`kb_get`、`kb_query`、`kb_journal`、`capture`、`ws_brief`、`task_list`、`task_show`；派工会话 SHALL 只有 `raindown_report`、`task_show` 与知识库读取。原因是 `task_create_managed` 可以创建其他角色的任务（例如 `dev` 角色以 `danger-full-access` 运行），受限角色借此就能提权。MUST NOT 为了满足其他要求扩充派工令牌可调用的工具。

#### Scenario: 派工会话的工具名单
- **WHEN** 派工会话列出 raindown 工具
- **THEN** 只有受限名单（`raindown_report`、`task_show`、`kb_search`、`kb_get`、`kb_query`，另有由中枢限定本任务的 `event_get`），没有 `kb_journal`、`task_create_managed`、`task_create`

## REMOVED Requirements

### Requirement: supervisor 会话绑定
**Reason**: 没有主管会话了。
**Migration**: 无。
