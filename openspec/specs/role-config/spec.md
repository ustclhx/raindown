# role-config Specification

## Purpose
规定角色的定义方式。角色把"做什么样的工作"与"由哪个 harness 和模型来做"解耦，换引擎时不用改任务和工作流。

## Requirements

### Requirement: 角色定义
每个角色 SHALL 由 `config/roles/<name>.yaml` 定义，至少包括：`name`、`executor`（执行器类型），以及 `prompt`（角色提示词；可以内联，也可以引用同目录下的 Markdown 文件）。可选字段：`model`、`effort`、`permissions`（各执行器自己的权限设置）、`no_progress_minutes`。配置不合法时 MUST 报告文件和字段，不加载该角色。

#### Scenario: 引用 Markdown 提示词
- **WHEN** `dev.yaml` 中写有 `prompt: dev.md`，且同目录下存在 `dev.md`
- **THEN** 加载后的角色提示词是 `dev.md` 的内容

#### Scenario: 执行器未知
- **WHEN** 某个角色的 `executor` 是 `gpt-cli`，而节点上没有这个执行器插件
- **THEN** `raindown doctor` 报告该角色引用了不存在的执行器

### Requirement: 默认角色
`raindown init` SHALL 补齐三个默认角色，已存在的文件不覆盖：
- `dev`：`codex-orca`，权限沿用用户当前的做法，即跳过 Codex 的审批与沙箱；
- `reviewer`：`claude-sdk`，可写文档、不可改代码，可以评论 PR；文档限于 cwd 内 `docs/**/*.{md,mdx,txt,png,svg,jpg,jpeg,gif,webp}`（模板展开为多条）、`**/*.md`、`**/*.mdx`，禁止 NotebookEdit。提示词要求除非合同明确要求否则不提交、不推送，结论及所写文件列在最终回复；
- `triage`：`codex-exec`，沙箱为只读。

#### Scenario: 补齐默认角色
- **WHEN** 在已初始化但没有 `config/roles/` 的 raindown-home 上运行 `raindown init`
- **THEN** 新增 `dev.yaml`、`reviewer.yaml`、`triage.yaml`，并在 config 仓库中提交

### Requirement: 任务按角色解析执行参数
任务合同中的 `role` SHALL 决定使用哪个执行器、提示词、模型和权限。合同里的 `executor` 与角色不一致时，以合同为准，并记入 `task.started` 事件。合同引用了未定义的角色时，创建任务 MUST 失败。

#### Scenario: 引用未定义的角色
- **WHEN** 创建任务时 `role` 为 `designer`，而 `config/roles/` 中没有这个角色
- **THEN** 创建失败，错误码为 `unknown_role`

### Requirement: 角色有效类别
角色 SHALL 支持可选字段 `kind: read | write | merge | supervisor`；中枢同时按配置推断类别：codex-orca 为 write；codex-exec 只读沙箱且 `permissions.config` 为空或只含白名单键（`model`、`model_reasoning_effort`）时为 read，否则 write；claude-sdk 只有在 `setting_sources` 显式为 `[]`、`disallowedTools` 列出 Bash、Edit、Write、MultiEdit、NotebookEdit、没有 `writable_paths`、`allowedTools` 中没有 Edit/Write/MultiEdit/NotebookEdit 与任何 `Bash` 规则、权限模式不是 acceptEdits/bypassPermissions/auto 时为 read，否则 write；pr-merge 为 merge；其他执行器为 write；codex-exec、claude-sdk 的 `permissions` 含推断不认识的键时为 write。read 的只读最终由执行器强制。有效类别 MUST 取声明与推断中更严格者，声明只能收紧。`kind: supervisor` MUST 显式声明、只能用于 claude-sdk、角色名 MUST 是 `supervisor`；名为 `supervisor` 但类别不是 supervisor 的角色 MUST 加载报错。supervisor 角色按配置推断不是 read 时，doctor MUST 报错，中枢不唤醒 supervisor。`raindown doctor` MUST 显示每个角色的有效类别。

#### Scenario: 多个 supervisor 角色
- **WHEN** 除 `supervisor.yaml` 外，另一个角色也声明 `kind: supervisor`
- **THEN** 多出的那个角色（名字不是 `supervisor`）加载报错，doctor 报错；合法的 `supervisor` 角色照常唤醒。`findSupervisorRole` 的 `multiple_supervisor_roles` 只是兜底（角色集合不经文件加载时）

#### Scenario: supervisor 角色可写
- **WHEN** supervisor 角色有 `Bash` 允许规则、`writable_paths`，未禁用 Bash/Edit/Write/MultiEdit/NotebookEdit，或 `setting_sources` 不是 `[]`
- **THEN** doctor 报错并给出只读片段，中枢不唤醒 supervisor

#### Scenario: claude-sdk 加载项目设置
- **WHEN** claude-sdk 角色没有写 `setting_sources`，或其中包含 project、local、user
- **THEN** 有效类别为 write

#### Scenario: claude-sdk 未禁用写工具
- **WHEN** claude-sdk 角色 `setting_sources: []`，只允许 Read/Grep/Glob，但 `disallowedTools` 没有列出 MultiEdit
- **THEN** 有效类别为 write

#### Scenario: codex-exec 带 config
- **WHEN** codex-exec 角色沙箱为只读，`permissions.config` 含白名单以外的键（例如 `notify`、`mcp_servers.*`）
- **THEN** 有效类别为 write；只含 `model`、`model_reasoning_effort` 时仍为 read

#### Scenario: 未知权限键
- **WHEN** claude-sdk 或 codex-exec 角色的 `permissions` 含推断不认识的键
- **THEN** 有效类别为 write

#### Scenario: 保留名
- **WHEN** 名为 `supervisor` 的角色没有声明 `kind: supervisor`，或 `kind: supervisor` 的角色名字不是 `supervisor`
- **THEN** 角色加载报错，doctor 显示该错误

#### Scenario: 默认 reviewer
- **WHEN** reviewer 配有 `writable_paths`
- **THEN** 有效类别为 write

#### Scenario: 声明不能放宽
- **WHEN** codex-orca 角色声明 `kind: read`
- **THEN** 有效类别仍为 write，doctor 给出警告

### Requirement: supervisor、pr-reviewer 与 merger 默认角色
`raindown init` SHALL 生成 `supervisor`（claude-sdk，`kind: supervisor`，只有读文件工具与 Raindown MCP，`read_scope: cwd`，不加载项目设置）、`pr-reviewer`（claude-sdk，只读，`read_scope: cwd`）与 `merger`（pr-merge 执行器）模板，不覆盖已有文件；`dev` 模板的 `creatable_by` 包含 `supervisor`。已有 `dev.yaml` 缺少该值且存在 supervisor 角色时，doctor MUST 给出提示和可复制的片段。

#### Scenario: 已有用户升级
- **WHEN** 用户的 `dev.yaml` 没有 `creatable_by`，并存在 supervisor 角色
- **THEN** doctor 提示"supervisor 无法创建 dev 任务"，附 yaml 片段

### Requirement: 执行配置的叫法
`config/roles/<name>.yaml` 定义的托管执行参数 SHALL 在界面、命令行说明和文档里称为"执行配置"，"角色"一词只指接单身份（`config/principals/<标识>.yaml`）。代码中的 `config/roles/`、任务合同的 `role` 字段与已有命令名保持不变。执行配置的名字与角色的标识可以相同，两者互不影响。`role:` 成为保留前缀后，名为 `role:<名字>` 的执行配置 MUST 被拒绝加载，提示改名——这是有意收紧，其余旧名字不变。

#### Scenario: 同名
- **WHEN** 同时存在执行配置 `dev`（`config/roles/dev.yaml`）与角色 `dev`（`config/principals/dev.yaml`）
- **THEN** `raindown doctor` 不报冲突；实际加载后，托管任务按执行配置 `dev` 解析执行参数并跑完，结果与本变更前同一任务一致，角色凭据按角色 `dev` 认证

#### Scenario: 文档里的叫法
- **WHEN** 检查 `docs/` 下全部文档、网页文字、命令帮助和错误说明
- **THEN** 指托管执行参数的地方都写作"执行配置"，代码名原样保留
