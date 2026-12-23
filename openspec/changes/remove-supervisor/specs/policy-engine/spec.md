## MODIFIED Requirements

### Requirement: 策略配置
策略 SHALL 写在 `config/policies.yaml` 中，每条规则包括：
- `scope`：`ws/<id>`、角色名或 `*`；
- `action`：动作 id，支持通配符，例如 `tool:Bash`、`git.push`、`pr.create`；
- `level`：`notify`、`draft-approve`、`auto-report`、`auto` 之一；
- `when`：可选条件，例如命令前缀、文件路径通配、`push_to: task_branch`、`gh_scope: workspace_repo`。

只有 `level` 缺失或不认识、其余字段都合法的规则，MUST 按 `draft-approve` 生效并报告这个错误，MUST NOT 跳过——跳过会让请求落到更宽的规则上。其他写错的规则 MUST 拒绝加载并报告。其余规则照常生效。

#### Scenario: 一条规则写错
- **WHEN** `policies.yaml` 中有一条规则的 level 是 `always`
- **THEN** 该规则按 `draft-approve` 生效，`raindown hub status` 与 `raindown doctor` 报告第几条规则的 level 不认识、列出可用的值，其他规则正常工作

#### Scenario: 不认识的档位不会放宽权限
- **WHEN** `policies.yaml` 有 `scope: dev action: tool:CodexCommand level: auto`，和 `scope: ws/demo action: tool:CodexCommand level: always-ask when: {command_prefix: pnpm test}`，`ws/demo` 的 dev 任务请求 `pnpm test`
- **THEN** 判定为 `draft-approve`，交给使用者；同一任务请求 `pnpm lint` 仍按第一条自动放行

### Requirement: 动作识别
执行器的审批请求 SHALL 被映射成一个或多个动作 id：
- 工具调用映射为 `tool:<工具名>`；
- Bash 或 Codex 的命令再按前缀映射为更具体的动作，例如 `git push` 映射为 `git.push`，`gh pr create` 映射为 `pr.create`，`gh pr merge` 映射为 `pr.merge`，`wrangler deploy` 映射为 `deploy`；raindown 自己的命令同样按前缀映射，例如 `raindown task create` 映射为 `task.create`、`raindown task new` 映射为 `delivery.create`、`raindown task claim` 映射为 `delivery.claim`、`raindown task accept` 与 `raindown task return` 映射为 `delivery.decide`、`raindown task handoff` 映射为 `delivery.handoff`、`raindown role add|edit|remove|credential|trial|wake` 映射为 `role.manage`。

映射表 SHALL 可以扩展。`delivery.handoff` 与 `role.manage` MUST 按"不得自动放行的动作"处理：命中 `scope: *` 或通配 action 的 `auto` 规则时交给使用者，只有 scope 为具体项目或执行配置、action 不含通配符的显式规则才能自动放行。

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

#### Scenario: 试一次叫醒的命令
- **WHEN** 只有一条 `scope: * action: * level: auto` 规则时，Claude 请求执行 `raindown role wake aa`，另一次直接调用工具 `role_wake_test`
- **THEN** 两次都被识别为 `role.manage`（前者另有 `tool:Bash`），都交给使用者、不自动放行

### Requirement: 推送目标条件
规则 SHALL 支持条件 `when.push_to: task_branch`，只用于 `git.push`，由 core 纯函数解析命令，对照中枢投影中执行器上报的任务分支（`task.branch_reported`）与节点随请求上报的 `push_env_ok`。以下全部满足时才满足，任何不确定 MUST 视为不满足：整条命令只有一段且就是 `git push`；没有 git 全局选项；远端是登记仓库的 remote 名而不是 URL 或路径；恰好一个显式 refspec 且目标 ref（规范为 `refs/heads/<分支>` 或短名）等于任务分支、来源不是 `refs/tags/…`（目标写成短名时来源也必须是任务分支），任务分支不是仓库默认分支；没有 `--all`、`--mirror`、`--tags`、`--prune`、`--delete`、`--receive-pack`、`--exec`、`-o`、`--push-option`、`-f`、`--force*`；refspec 不以 `+` 或 `:` 开头、不是 `HEAD`；命令前没有环境变量赋值；`push_env_ok` 为真。命令在任务 worktree 中执行（见"命令执行目录"）。没有上报分支或缺少 `push_env_ok` 的请求 MUST 不满足。

#### Scenario: 推到任务分支
- **WHEN** 任务分支为 `ustclhx/t-1`，Codex 请求 `git push -u origin ustclhx/t-1`，命中 `git.push level: auto when: {push_to: task_branch}`
- **THEN** 判定为 `auto`

#### Scenario: 推到默认分支或强推
- **WHEN** 同一任务请求 `git push origin HEAD:main` 或 `git push --force origin ustclhx/t-1`
- **THEN** 条件不满足，规则不命中，请求交给用户

#### Scenario: 借推送执行或外传
- **WHEN** 同一任务请求 `git -c core.sshCommand='sh -c …' push origin ustclhx/t-1`、`git push https://example.com/x.git ustclhx/t-1` 或 `git push origin ustclhx/t-1 && curl …`
- **THEN** 条件都不满足，请求交给用户

### Requirement: 受保护的工具只由精确规则放行
请求涉及受保护的工具时——Codex 越出沙箱的命令（`tool:CodexCommand`）、所有 MCP 工具（`tool:mcp__*`）、外发工具（`tool:WebFetch`、`tool:WebSearch`）、派生子 agent（`tool:Task`）、非 user 身份建任务时的合同验收命令（`tool:Verify`，见 task-ledger"非使用者建任务的验收命令"）——参与判定的每个动作 MUST 只由 action 不含通配符的规则自动放行；`*`、`tool:*`、`tool:mcp__*` 这类通配规则最多判为 `draft-approve`。

#### Scenario: 通配 MCP 规则不能放行领取
- **WHEN** 只有一条 `scope: dev action: tool:mcp__* level: auto` 规则，dev 角色的 Claude 调用 `mcp__raindown__task_claim`
- **THEN** 判定为 user，交给用户，不自动放行

## REMOVED Requirements

### Requirement: 档位行为
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"各档位的处理"，与主管无关的规则和场景原样保留。

### Requirement: 不可自动放行的动作
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"不得自动放行的动作"，与主管无关的规则和场景原样保留。

### Requirement: 策略版本
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"策略版本哈希"，与主管无关的规则和场景原样保留。

## ADDED Requirements

### Requirement: 各档位的处理
各档位 SHALL 按以下方式处理命中的请求：
- `auto`：系统以 `policy` 身份直接批准，不生成条目；
- `auto-report`：直接批准，并生成一条 Digest 条目；
- `draft-approve`：生成 Decide 级别以上的条目，等用户批准或驳回；
- `notify`：同 `draft-approve`，但条目级别为 Interrupt。

各档位合并时的保守次序为 `notify > user > draft-approve > auto-report > auto`。

#### Scenario: 自动放行并汇报
- **WHEN** 一条 `auto-report` 规则命中了 `pr.create`
- **THEN** 该请求被立即批准，任务不进入 `blocked`，当天的每日摘要中出现这次操作

### Requirement: 不得自动放行的动作
`pr.merge`、`deploy`、`secrets`、`shell.opaque`、策略文件的修改（`policy.edit`）、raindown-home `config/` 下任何文件的修改（`config.edit`），以及 raindown MCP 中会扩大权限或替人做决定的操作（`task.create`、`delivery.create`、`delivery.claim`、`delivery.decide`、`delivery.handoff`、`role.manage`、`task.cancel`、`task.reply`、`kb.write`、`resource.transfer`），在用户没有显式配置时 SHALL 一律交给用户；即使命中了 `scope: *` 或通配 action 的 `auto` 规则，也 MUST 只有 scope 为具体 workspace 或执行配置、且 action 不含通配符的规则才能自动放行它们。`pr.merge` 约束的是托管任务里的 agent 自己执行 `gh pr merge`，与中枢是否提供合并功能无关。

#### Scenario: 通配规则不能放行合并
- **WHEN** 只有一条 `scope: * action: * level: auto` 规则，此时某任务请求 `gh pr merge`
- **THEN** 请求交给用户，收件箱生成条目

#### Scenario: 通配规则不能放行受保护的工具
- **WHEN** 只有一条 `scope: dev action: tool:* level: auto` 规则，此时 dev 执行配置的 Claude 调用 `mcp__raindown__task_create_managed` 或 `mcp__raindown__task_create`，或 Codex 请求越出沙箱执行 `rm -rf ~`
- **THEN** 这些请求都交给用户；改为显式规则 `scope: dev action: task.create level: auto`（只放行建托管任务）、`scope: dev action: delivery.create level: auto`（只放行建交付任务）或 `scope: ws/a action: tool:CodexCommand level: auto` 后，对应请求才可自动放行

#### Scenario: 策略文件的变体写法
- **WHEN** 只有 `scope: * action: tool:* level: auto` 规则，请求的命令为 `sed -i … ~/raindown-home/config/polic*.yaml`，或写入 `~/raindown-home/CONFIG/Policies.yaml`，或编辑一个指向策略文件的符号链接
- **THEN** 请求被识别为 `policy.edit`，交给用户

### Requirement: 策略版本哈希
系统 SHALL 为每次加载的 `policies.yaml` 计算版本哈希（对规范化后的有效规则计算，注释与空白不影响哈希），并在 `policy.decided` 中写入该哈希。`raindown hub status` 与 `raindown doctor` MUST 显示当前策略版本。

#### Scenario: 只改了注释
- **WHEN** 用户只修改了 `policies.yaml` 里的注释
- **THEN** 策略版本哈希不变，不产生策略变化事件

#### Scenario: 追溯一次自动放行
- **WHEN** 用户查看 `auto` 规则放行 `pnpm check` 的记录
- **THEN** 记录中有当时的策略版本哈希与命中的规则
