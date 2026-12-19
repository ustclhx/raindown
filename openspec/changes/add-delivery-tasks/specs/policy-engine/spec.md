# Spec Delta

## MODIFIED Requirements

### Requirement: 动作识别
执行器的审批请求 SHALL 被映射成一个或多个动作 id：
- 工具调用映射为 `tool:<工具名>`；
- Bash 或 Codex 的命令再按前缀映射为更具体的动作，例如 `git push` 映射为 `git.push`，`gh pr create` 映射为 `pr.create`，`gh pr merge` 映射为 `pr.merge`，`wrangler deploy` 映射为 `deploy`；raindown 自己的命令同样按前缀映射，例如 `raindown task create` 映射为 `task.create`、`raindown task new` 映射为 `delivery.create`、`raindown task claim` 映射为 `delivery.claim`、`raindown task accept` 与 `raindown task return` 映射为 `delivery.decide`。

映射表 SHALL 可以扩展。

#### Scenario: 命令映射
- **WHEN** Claude 请求执行 `git push origin feat-x`
- **THEN** 该请求被识别为 `tool:Bash` 与 `git.push`


#### Scenario: 交付任务的命令
- **WHEN** Claude 分别请求执行 `raindown task new "整理周报" --workspace ws/global`、`raindown task claim t-1`、`raindown task accept t-1 --submission-id s-1`
- **THEN** 依次被识别为 `tool:Bash` 加 `delivery.create`、`delivery.claim`、`delivery.decide`；`raindown task create --file c.json` 仍识别为 `task.create`

### Requirement: 不可自动放行的动作
`pr.merge`、`deploy`、`secrets`、`shell.opaque`、策略文件的修改（`policy.edit`）、raindown-home `config/` 下任何文件的修改（`config.edit`），以及 raindown MCP 中会扩大权限或替人做决定的操作（`task.create`、`delivery.create`、`delivery.claim`、`delivery.decide`、`task.cancel`、`task.reply`、`task.respond`、`proposal.decide`、`resource.transfer`），在用户没有显式配置时 SHALL 一律交给用户；即使命中了 `scope: *` 或通配 action 的 `auto` 规则，也 MUST 只有 scope 为具体 workspace 或角色、且 action 不含通配符的规则才能自动放行它们。这些动作 MUST NOT 被判为 `supervisor`：命中 `supervisor` 规则时提升为 `draft-approve` 并标 `guarded`；在受保护判定中 `supervisor` 与 `auto`、`auto-report` 同属自动档位。

#### Scenario: 通配规则不能放行合并
- **WHEN** 只有一条 `scope: * action: * level: auto` 规则，此时某任务请求 `gh pr merge`
- **THEN** 请求交给用户，收件箱生成条目

#### Scenario: 通配规则不能放行受保护的工具
- **WHEN** 只有一条 `scope: dev action: tool:* level: auto` 规则，此时 dev 角色的 Claude 调用 `mcp__raindown__task_create_managed` 或 `mcp__raindown__task_create`，或 Codex 请求越出沙箱执行 `rm -rf ~`
- **THEN** 这些请求都交给用户；改为显式规则 `scope: dev action: task.create level: auto`（只放行建托管任务）、`scope: dev action: delivery.create level: auto`（只放行建交付任务）或 `scope: ws/a action: tool:CodexCommand level: auto` 后，对应请求才可自动放行

#### Scenario: 策略文件的变体写法
- **WHEN** 只有 `scope: * action: tool:* level: auto` 规则，请求的命令为 `sed -i … ~/raindown-home/config/polic*.yaml`，或写入 `~/raindown-home/CONFIG/Policies.yaml`，或编辑一个指向策略文件的符号链接
- **THEN** 请求被识别为 `policy.edit`，交给用户

#### Scenario: 合并永远不委托
- **WHEN** 有一条 `scope: ws/product-res action: pr.merge level: supervisor` 规则，此时任务请求 `gh pr merge 29`
- **THEN** 判定为 `draft-approve`，交给用户

### Requirement: 项目改名期间的策略兼容
加载策略 SHALL 将 `tool:mcp__flow__<操作>` 规范化为 `tool:mcp__raindown__<操作>`，将 `flow.admin` 规范化为 `raindown.admin`；保留规则档位和原始索引，并在 hub status 与 doctor 中报告迁移 warning，不作为无效规则排除。带旧名标记的非自动规则匹配改名后的托管工具 `task_create_managed` 时，SHALL 亦按改名前的工具名 `task_create` 检查限制并保守合并；这不授予自动权限、不注册工具别名、不改写用户配置。受保护命令识别 SHALL 将 raindown 与 flow 两个可执行前缀视为同一动作；新旧 home 的配置路径同样受保护。

#### Scenario: 旧 MCP 限制继续生效
- **WHEN** dev 角色有一条 `tool:mcp__flow__task_create` 的 notify 规则，同角色另有 `task.create` 的精确 auto 规则，dev 角色分别调用 `mcp__raindown__task_create_managed` 与 `mcp__raindown__task_create`
- **THEN** 两次都判为 notify、不自动放行（与改名前相同），规则索引不变，并报告旧名迁移 warning；只有 `task.create` 精确 auto 规则、没有旧名规则时，`task_create_managed` 仍可自动放行

#### Scenario: 别名不能绕过受保护动作
- **WHEN** 执行 `raindown secrets get` 或 `flow secrets get`，或两种前缀的 hub 管理命令
- **THEN** 分别识别为相同的 secrets 或 raindown.admin 动作

## ADDED Requirements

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

