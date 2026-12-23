## MODIFIED Requirements

### Requirement: 不可自动放行的动作
`pr.merge`、`deploy`、`secrets`、`shell.opaque`、策略文件的修改（`policy.edit`）、raindown-home `config/` 下任何文件的修改（`config.edit`），以及 raindown MCP 中会扩大权限或替人做决定的操作（`task.create`、`delivery.create`、`delivery.claim`、`delivery.decide`、`delivery.handoff`、`role.manage`、`task.cancel`、`task.reply`、`task.respond`、`kb.write`、`resource.transfer`），在用户没有显式配置时 SHALL 一律交给用户；即使命中了 `scope: *` 或通配 action 的 `auto` 规则，也 MUST 只有 scope 为具体 workspace 或执行配置、且 action 不含通配符的规则才能自动放行它们。这些动作 MUST NOT 被判为 `supervisor`：命中 `supervisor` 规则时提升为 `draft-approve` 并标 `guarded`；在受保护判定中 `supervisor` 与 `auto`、`auto-report` 同属自动档位。

#### Scenario: 通配规则不能放行合并
- **WHEN** 只有一条 `scope: * action: * level: auto` 规则，此时某任务请求 `gh pr merge`
- **THEN** 请求交给用户，收件箱生成条目

#### Scenario: 通配规则不能放行受保护的工具
- **WHEN** 只有一条 `scope: dev action: tool:* level: auto` 规则，此时 dev 执行配置的 Claude 调用 `mcp__raindown__task_create_managed` 或 `mcp__raindown__task_create`，或 Codex 请求越出沙箱执行 `rm -rf ~`
- **THEN** 这些请求都交给用户；改为显式规则 `scope: dev action: task.create level: auto`（只放行建托管任务）、`scope: dev action: delivery.create level: auto`（只放行建交付任务）或 `scope: ws/a action: tool:CodexCommand level: auto` 后，对应请求才可自动放行

#### Scenario: 策略文件的变体写法
- **WHEN** 只有 `scope: * action: tool:* level: auto` 规则，请求的命令为 `sed -i … ~/raindown-home/config/polic*.yaml`，或写入 `~/raindown-home/CONFIG/Policies.yaml`，或编辑一个指向策略文件的符号链接
- **THEN** 请求被识别为 `policy.edit`，交给用户

#### Scenario: 合并永远不委托
- **WHEN** 有一条 `scope: ws/product-res action: pr.merge level: supervisor` 规则，此时任务请求 `gh pr merge 29`
- **THEN** 判定为 `draft-approve`，交给用户

#### Scenario: 换手不委托
- **WHEN** 有一条 `scope: ws/demo action: delivery.handoff level: supervisor` 规则，此时任务请求执行 `raindown task handoff t-1 --mode release --seen-claim c-1`
- **THEN** 判定为 `draft-approve`，交给用户


## ADDED Requirements

### Requirement: 知识写入命令识别
动作识别 SHALL 把 `raindown kb write`、`raindown kb remove`、`raindown kb research add`、`raindown kb research remove` 识别为 `kb.write`（这些都是本人命令，agent 在托管会话里借用本人身份执行就交给用户），它是不可自动放行的动作，只有显式规则能放行；知识差异的批准与驳回沿用 `suggestion.decide`。`raindown kb search|get|validate` 不产生 `kb.write`。角色写外部调研走 `kb_research` 工具，按能力与范围判，不经这条识别。动作 `proposal.decide` 不再存在。

#### Scenario: agent 冒充本人写规范
- **WHEN** 一个 agent 在托管会话里执行 `raindown kb write norms/x --file x.md`，策略没有显式放行规则
- **THEN** 识别为 `kb.write`，交给用户；`scope: * action: * level: auto` 的通配规则也不能放行它

#### Scenario: agent 借本人命令写外部调研
- **WHEN** 一个 agent 在托管会话里执行 `raindown kb research add --workspace ws/demo …`，策略没有显式放行规则
- **THEN** 识别为 `kb.write`，交给用户
