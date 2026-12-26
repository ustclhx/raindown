# knowledge-access Delta

## MODIFIED Requirements

### Requirement: AI 写入边界
除本人以外的操作者 MUST NOT 直接写入或删除规范、内部知识、技能（返回 `ai_forbidden_file`），对它们的修改只能提知识差异，等本人批准，或在本人开启后按 `knowledge-evolution` 的范围由中枢生效；外部调研只能经外部调研写入函数写；任何操作者 MUST NOT 修改 `log.md` 中已有的行和 raw 中已有的文件。journal 与随手记的规则不变。

#### Scenario: AI 试图改决策
- **WHEN** 操作者 `codex` 试图写入一条 `type: decision` 的内部知识
- **THEN** 操作被拒绝，返回 `ai_forbidden_file`，提示改为提一份知识差异

#### Scenario: AI 更新 runbook
- **WHEN** 操作者 `claude` 带出处直接写一份操作手册（`type: plan` 的内部知识）
- **THEN** 返回 `ai_forbidden_file`，提示改为提一份知识差异；`log.md` 没有新行

#### Scenario: AI 试图直接写技能
- **WHEN** 本机未绑定的 agent 会话请求写 `skills/deploy/SKILL.md`
- **THEN** 返回 `ai_forbidden_file`，`brain` 没有提交
