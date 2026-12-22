## MODIFIED Requirements

### Requirement: 提交任务提案
supervisor SHALL 能用 `supervisor_task_propose` 提交任务提案：合同草稿、理由，以及可选的决策字段（标题、预期效果、衡量指标、回看日期）。草稿 MUST 通过建任务的合同校验；workspace MUST 是会话绑定的 workspace；目标角色有效类别 MUST NOT 是 merge 或 supervisor；`cwd` 与 `inputs.repo` MUST 在本 workspace 登记仓库内；回看日期 MUST 晚于当天且不超过 180 天。提案落账为 `task_proposal.created`，并生成 `source: task_proposal` 的 Decide 条目。

#### Scenario: 提交带决策的提案
- **WHEN** supervisor 提交一个 dev 任务提案，附预期效果、指标和 30 天后的回看日期
- **THEN** 收件箱出现提案条目，展示角色、执行器、仓库与 cwd、验收命令、目标全文、理由与决策字段

#### Scenario: 提议合并任务
- **WHEN** 草稿角色为 merger
- **THEN** 返回 `role_not_allowed`，不生成提案

#### Scenario: 草稿不合法
- **WHEN** 草稿的 `cwd` 是相对路径
- **THEN** 返回校验错误，不生成提案

#### Scenario: 旧名字不再给主管
- **WHEN** 主管会话列出工具
- **THEN** 有 `supervisor_task_propose`，没有 `task_propose`；`task_propose` 只属于开了这项能力的角色（见 suggestions）
