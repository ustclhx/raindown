## MODIFIED Requirements

### Requirement: 角色会话的工具
所有角色会话 SHALL 列出且只列出六个工具：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；角色开了另外的能力时再列出同名工具：`task_create`（建交付任务）、`task_propose`（提建议）、`data_put`（往数据源写）、`data_query`（查数据源）。名单之外的工具（含签收、退回、回复、取消、重试、换手、收件箱、知识写入与知识提案、角色管理、建议的批准与驳回、数据源管理）MUST NOT 列出，按名调用返回 `unknown_tool`。工具名与说明 MUST 取自代码里的定义，不随角色配置变化。角色会话的知识读取 MUST 经中枢执行，不读本地数据目录。

#### Scenario: 列出工具
- **WHEN** 一个没开任何能力的角色会话列出工具
- **THEN** 恰好是六个工具；按名调用 `task_accept`、`task_handoff`、`inbox_act`、`kb_journal`、`kb_query` 都返回 `unknown_tool`

#### Scenario: 开了建任务
- **WHEN** 角色的能力里有 `task_create`，重开会话后列出工具
- **THEN** 列出七个工具，多出的是 `task_create`

#### Scenario: 说明不掺数据
- **WHEN** 两个名字、项目都不同、都没开能力的角色各开一个会话列出工具
- **THEN** 两份工具清单（名字、说明、参数结构）逐字节相同

#### Scenario: 能力在会话中被收回
- **WHEN** 会话启动时角色有 `task_create`，随后使用者在角色页去掉它，会话再调用 `task_create`
- **THEN** 返回 403 `forbidden`，账本不新增事件

#### Scenario: 开了建议与查数据
- **WHEN** 角色的能力是 `task_propose`、`data_query`，重开会话后列出工具
- **THEN** 列出八个工具，多出的是这两个；按名调用 `data_put`、`suggestion_approve` 返回 `unknown_tool`
