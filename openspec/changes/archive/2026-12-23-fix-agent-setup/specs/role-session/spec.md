## MODIFIED Requirements

### Requirement: 角色会话的工具
所有角色会话 SHALL 列出且只列出六个工具：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；角色开了另外的能力时再列出同名工具：`task_create`（建交付任务）、`task_propose`（提建议）、`data_put`（往数据源写）、`data_query`（查数据源）、`kb_propose`（提知识差异）、`kb_research`（写外部调研）。名单之外的工具（含签收、退回、回复、取消、重试、换手、收件箱、知识的直接写入与删除、角色管理、建议的批准与驳回、数据源管理）MUST NOT 列出，按名调用返回 `unknown_tool`。工具名与说明 MUST 取自代码里的定义，不随角色配置变化；工具的输入模式 MUST 只列中枢对角色接受的参数和取值，并从操作模式或中枢解析请求用的模式派生，不另写一份（`task_create` 没有 `readonly`，`task_list` 没有 `stage`、`parent`、`pr`、`trial`，`task_show` 没有 `offset`、`limit`、`section` 只有 `history` 和 `contract`，`raindown_report` 没有 `deliverables`、`handback`、状态没有 `progress` 和 `dropped`）；直接带清单外的参数仍由中枢拒绝。角色会话的知识读取 MUST 经中枢执行，不读本地数据目录。

#### Scenario: 列出工具
- **WHEN** 一个没开任何能力的角色会话列出工具
- **THEN** 恰好是六个工具；按名调用 `task_accept`、`task_handoff`、`inbox_act`、`kb_journal`、`kb_query`、`kb_propose`、`kb_write` 都返回 `unknown_tool`

#### Scenario: 开了建任务
- **WHEN** 角色的能力里有 `task_create`，重开会话后列出工具
- **THEN** 列出七个工具，多出的是 `task_create`，它的输入模式里没有 `readonly`；角色凭据直接调建任务接口带 `readonly` 返回 403 `user_only`

#### Scenario: 说明不掺数据
- **WHEN** 两个名字、项目都不同、都没开能力的角色各开一个会话列出工具
- **THEN** 两份工具清单（名字、说明、参数结构）逐字节相同

#### Scenario: 能力在会话中被收回
- **WHEN** 会话启动时角色有 `task_create`，随后使用者在角色页去掉它，会话再调用 `task_create`
- **THEN** 返回 403 `forbidden`，账本不新增事件

#### Scenario: 开了建议与查数据
- **WHEN** 角色的能力是 `task_propose`、`data_query`，重开会话后列出工具
- **THEN** 列出八个工具，多出的是这两个；按名调用 `data_put`、`suggestion_approve` 返回 `unknown_tool`

#### Scenario: 开了外部调研
- **WHEN** 能读外部内容的角色能力是 `kb_research`，重开会话后列出工具
- **THEN** 列出七个工具，多出的是 `kb_research`；按名调用 `kb_propose` 返回 `unknown_tool`

#### Scenario: 清单里的参数都能用
- **WHEN** 对每个角色能用的工具，用清单里列出的每个参数和每个可选值各做一次合法调用
- **THEN** 中枢都接受；以后给操作加了参数而没有核对过，检查失败并写明是哪个工具的哪个参数、该怎么改
