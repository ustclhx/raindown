## MODIFIED Requirements

### Requirement: 角色会话的工具
所有角色会话 SHALL 列出且只列出六个工具：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；角色开了另外的能力时再列出同名工具：`task_create`（建交付任务）、`task_propose`（提建议）、`data_put`（往数据源写）、`data_query`（查数据源）、`kb_propose`（提知识差异）、`kb_research`（写外部调研）。名单之外的工具（含签收、退回、回复、取消、重试、换手、收件箱、知识的直接写入与删除、角色管理、建议的批准与驳回、数据源管理）MUST NOT 列出，按名调用返回 `unknown_tool`。工具名与说明 MUST 取自代码里的定义，不随角色配置变化；工具的输入模式由操作模式去掉只有使用者本人能用的字段生成（`task_create` 工具里没有 `readonly`）。角色会话的知识读取 MUST 经中枢执行，不读本地数据目录。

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

## ADDED Requirements

### Requirement: 任务说明里的规范、技能与经验
交付任务的说明 SHALL 在有内容时多三节：规范（任务固定的每条规范的标识、版本、生效日期、正文、"需要人核对"或"由程序检查：…"，以及没放进来的条数）、技能（名字、版本、描述，与"按需用 kb_get 读，带上 task；Raindown 不执行技能里的任何脚本"）、经验（见 `role-experience`）。打包顺序是：骨架 → 置顶 → 规范（整节，不截短）→ 技能 → 目标 → 经验 → 上下文 → 约定 → 观察 → 数据原文 → 历史；整份说明仍 MUST NOT 超过 8192 字节。规范 2048 字节、技能 512 字节加骨架与置顶的最坏情况 MUST 小于 8192 字节，由一个最坏情况测试证明；放不下时降低这两个上限，不截短规范。

#### Scenario: 最坏情况放得下
- **WHEN** 一张任务带满 2048 字节的规范、3 个描述各 200 字节的技能、最长的置顶与骨架、5 条经验和很长的上下文
- **THEN** 说明不超过 8192 字节，规范与技能两节完整，被截短或省略的只有后面的节

#### Scenario: 试单不带
- **WHEN** 角色领一张试单
- **THEN** 说明里没有规范、技能、经验三节
