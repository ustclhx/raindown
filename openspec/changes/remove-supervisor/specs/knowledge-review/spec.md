## MODIFIED Requirements

### Requirement: 只有本人能批知识差异与技能
批准、驳回知识差异 SHALL 只有本人能做：使用者令牌降级的身份返回 403 `user_only`；角色（含代交身份、能读外部内容的角色、开了任何能力的角色）、派工令牌返回 403 `forbidden`；角色会话没有这两个工具（`unknown_tool`）；本机 agent 在命令行执行 `raindown suggestion approve` 受策略动作 `suggestion.decide` 约束，只由显式规则放行。被拒时账本与 `brain/` 都不变。

#### Scenario: 各种身份批规范
- **WHEN** 一份规范差异待批；角色凭据、代交身份、能读外部内容的角色、降级身份、派工令牌分别以与本人相同的请求体调批准
- **THEN** 每次都被拒，账本没有 `suggestion.approved`，`brain` 没有新提交；本人用同一请求体随后批准成功
