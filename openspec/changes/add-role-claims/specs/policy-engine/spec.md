# Spec Delta

## MODIFIED Requirements

### Requirement: 动作识别
执行器的审批请求 SHALL 被映射成一个或多个动作 id：
- 工具调用映射为 `tool:<工具名>`；
- Bash 或 Codex 的命令再按前缀映射为更具体的动作，例如 `git push` 映射为 `git.push`，`gh pr create` 映射为 `pr.create`，`gh pr merge` 映射为 `pr.merge`，`wrangler deploy` 映射为 `deploy`；raindown 自己的命令同样按前缀映射，例如 `raindown task create` 映射为 `task.create`、`raindown task new` 映射为 `delivery.create`、`raindown task claim` 映射为 `delivery.claim`、`raindown task accept` 与 `raindown task return` 映射为 `delivery.decide`、`raindown task handoff` 映射为 `delivery.handoff`、`raindown role add|edit|remove|credential|trial` 映射为 `role.manage`。

映射表 SHALL 可以扩展。`delivery.handoff` 与 `role.manage` MUST 按"不可自动放行的动作"处理：命中 `scope: *` 或通配 action 的 `auto` 规则时交给使用者，只有 scope 为具体项目或执行配置、action 不含通配符的显式规则才能自动放行。

#### Scenario: 命令映射
- **WHEN** Claude 请求执行 `git push origin feat-x`
- **THEN** 该请求被识别为 `tool:Bash` 与 `git.push`

#### Scenario: 交付任务的命令
- **WHEN** Claude 分别请求执行 `raindown task new "整理周报" --workspace ws/global`、`raindown task claim t-1`、`raindown task accept t-1 --submission-id s-1`
- **THEN** 依次被识别为 `tool:Bash` 加 `delivery.create`、`delivery.claim`、`delivery.decide`；`raindown task create --file c.json` 仍识别为 `task.create`

#### Scenario: 角色管理与换手的命令
- **WHEN** Claude 分别请求执行 `raindown role credential issue helper`、`raindown task handoff t-1 --mode takeover --seen-claim c-1 --confirm-stopped`
- **THEN** 依次被识别为 `tool:Bash` 加 `role.manage`、`delivery.handoff`

#### Scenario: 换手与角色管理的放行判定
- **WHEN** 只有一条 `scope: * action: * level: auto` 规则时，dev 执行配置的 Claude 请求执行上面两条命令；之后在这条规则之外加显式规则 `scope: dev action: delivery.handoff level: auto`，再请求执行同样两条命令
- **THEN** 前两次都交给使用者、收件箱各生成一条；加了显式规则后换手命令自动放行、没有新条目，`role.manage` 仍交给使用者、收件箱再多一条；其他规则不变时两次判定的结果只差这一处

### Requirement: 不可自动放行的动作
`pr.merge`、`deploy`、`secrets`、`shell.opaque`、策略文件的修改（`policy.edit`）、raindown-home `config/` 下任何文件的修改（`config.edit`），以及 raindown MCP 中会扩大权限或替人做决定的操作（`task.create`、`delivery.create`、`delivery.claim`、`delivery.decide`、`delivery.handoff`、`role.manage`、`task.cancel`、`task.reply`、`task.respond`、`proposal.decide`、`resource.transfer`），在用户没有显式配置时 SHALL 一律交给用户；即使命中了 `scope: *` 或通配 action 的 `auto` 规则，也 MUST 只有 scope 为具体 workspace 或执行配置、且 action 不含通配符的规则才能自动放行它们。这些动作 MUST NOT 被判为 `supervisor`：命中 `supervisor` 规则时提升为 `draft-approve` 并标 `guarded`；在受保护判定中 `supervisor` 与 `auto`、`auto-report` 同属自动档位。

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
