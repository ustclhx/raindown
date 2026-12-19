# Spec Delta

## MODIFIED Requirements

### Requirement: 注入 Raindown MCP
执行器 SHALL 为每次运行注入 `raindown` MCP 服务（`raindown mcp --actor <角色名>`），使 worker 可以检索知识库、写 journal、提交提案，且受 AI 写入边界约束。

只有一份固定清单中的 raindown 工具不经审批放行：`kb_search`、`kb_get`、`kb_query`、`kb_journal`、`capture`、`kb_propose`、`ws_brief`、`task_list`、`task_show`。其余 raindown 工具 MUST 走工具审批，包括 `task_create_managed`、`task_create`、`task_claim`、`task_cancel` 和以后新增的工具。原因是 `task_create_managed` 可以创建其他角色的任务（例如 `dev` 角色以 `danger-full-access` 运行），受限角色借此就能提权。

#### Scenario: worker 写 journal
- **WHEN** reviewer 任务中的 Claude 调用 `kb_journal`
- **THEN** journal 记录的操作者是 `reviewer`

#### Scenario: worker 创建任务需要审批
- **WHEN** reviewer 任务中的 Claude 调用 `task_create_managed` 或 `task_create`
- **THEN** 任务以 `blocked(awaiting_approval)` 上报，用户批准之前不会创建任务
