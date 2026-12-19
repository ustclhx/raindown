# Spec Delta

## MODIFIED Requirements

### Requirement: 注入 Raindown MCP
执行器 SHALL 为每次运行注入 `raindown` MCP 服务（`raindown mcp --actor <角色名>`），受 AI 写入边界约束。派工会话保持受限工具名单，不能写 journal 或创建任务。允许写 journal 的非派工会话写入后核对实际操作者。执行器收到两种创建请求时不自动放行，独立验证审批回调和批准前无创建。通过审批仍须满足绑定和中枢授权。

只有固定清单中的 raindown 工具不经审批放行（见"不经审批放行的 raindown 工具"）；其余 raindown 工具 MUST 走工具审批，包括 `task_create_managed`、`task_create`、`task_claim`、`task_cancel` 和以后新增的工具。

#### Scenario: worker 写 journal
- **WHEN** 一个允许写 journal 的非派工会话（例如 reviewer 角色的未绑定会话）调用 `kb_journal`，同时一个派工会话按名调用 `kb_journal`
- **THEN** 前者写入的 journal 记录的实际操作者是该角色；后者被拒绝，派工会话的工具列表仍只有受限名单

#### Scenario: worker 创建任务需要审批
- **WHEN** 执行器分别收到调用 `task_create_managed` 与 `task_create` 的请求
- **THEN** 两者都不自动放行而进入审批回调，批准前账本没有新任务；批准后的调用仍须通过会话绑定与中枢授权（交付任务本期由中枢返回 `user_only`）

## ADDED Requirements

### Requirement: 不经审批放行的 raindown 工具
非派工会话不经审批放行的 raindown 工具 SHALL 是 `kb_search`、`kb_get`、`kb_query`、`kb_journal`、`capture`、`kb_propose`、`ws_brief`、`task_list`、`task_show`（supervisor 另有自己的名单）；派工会话 SHALL 只有 `raindown_report`、`task_show` 与知识库读取。原因是 `task_create_managed` 可以创建其他角色的任务（例如 `dev` 角色以 `danger-full-access` 运行），受限角色借此就能提权。MUST NOT 为了满足其他要求扩充派工令牌可调用的工具。

#### Scenario: 派工会话的工具名单
- **WHEN** 派工会话列出 raindown 工具
- **THEN** 只有受限名单（`raindown_report`、`task_show`、`kb_search`、`kb_get`、`kb_query`，另有由中枢限定本任务的 `event_get`），没有 `kb_journal`、`task_create_managed`、`task_create`
