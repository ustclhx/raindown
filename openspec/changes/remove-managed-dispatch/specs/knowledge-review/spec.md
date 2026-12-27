## MODIFIED Requirements

### Requirement: 只有本人能批知识差异与技能
批准、驳回知识差异 SHALL 只有本人能做；唯一的例外是本人开启自动生效之后，中枢按 `knowledge-evolution` 写死的范围让差异生效，它不算批准、不冒充本人认可。规范、技能、决策、计划和项目说明 MUST NOT 有这个例外：使用者令牌降级的身份返回 403 `user_only`；角色（含代交身份、能读外部内容的角色、开了任何能力的角色）返回 403 `forbidden`；角色会话没有这两个工具（`unknown_tool`）。被拒时账本与 `brain/` 都不变。

#### Scenario: 各种身份批规范
- **WHEN** 一份规范差异待批；角色凭据、代交身份、能读外部内容的角色、降级身份分别以与本人相同的请求体调批准
- **THEN** 每次都被拒，账本没有 `suggestion.approved`，`brain` 没有新提交；本人用同一请求体随后批准成功

### Requirement: 旧提案流程整体替换
修改提案（`state/proposals/`、`kb_proposals_list|diff|accept|reject`、本机 `kb_propose`、收件箱 `prop.<编号>` 条目）SHALL 在知识库换成四级的同一个版本里整体去掉，不留新旧两套。收件箱来源 `proposal` 只为重放历史保留，MUST NOT 再产生新条目。

#### Scenario: 旧命令不存在
- **WHEN** 运行 `raindown kb proposals list`，或 MCP 会话按名调用 `kb_proposals_accept`
- **THEN** 前者是用法错误（退出码 2），后者返回 `unknown_tool`

#### Scenario: 旧账本照常重放
- **WHEN** 一份含 `proposal` 来源收件箱条目的旧账本重建投影
- **THEN** 重建成功，旧条目照原样显示
