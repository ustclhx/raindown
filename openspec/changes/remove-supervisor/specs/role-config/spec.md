## REMOVED Requirements

### Requirement: 角色有效类别
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"执行配置的有效类别"，与主管无关的规则和场景原样保留。

### Requirement: supervisor、pr-reviewer 与 merger 默认角色
**Reason**: 主管与合并执行器删除。
**Migration**: 见新增的"pr-reviewer 默认执行配置"。

## ADDED Requirements

### Requirement: 执行配置的有效类别
角色 SHALL 支持可选字段 `kind: read | write`；中枢同时按配置推断类别：codex-orca 为 write；codex-exec 只读沙箱且 `permissions.config` 为空或只含白名单键（`model`、`model_reasoning_effort`）时为 read，否则 write；claude-sdk 只有在 `setting_sources` 显式为 `[]`、`disallowedTools` 列出 Bash、Edit、Write、MultiEdit、NotebookEdit、没有 `writable_paths`、`allowedTools` 中没有 Edit/Write/MultiEdit/NotebookEdit 与任何 `Bash` 规则、权限模式不是 acceptEdits/bypassPermissions/auto 时为 read，否则 write；其他执行器为 write；codex-exec、claude-sdk 的 `permissions` 含推断不认识的键时为 write。read 的只读最终由执行器强制。有效类别 MUST 取声明与推断中更严格者，声明只能收紧。名字 `supervisor`（不分大小写）继续保留，任何执行配置都 MUST NOT 使用。写着 `kind: supervisor`、`kind: merge` 或 `executor: pr-merge` 的旧文件 MUST 不加载，提示写明"主管与合并执行器已删掉，可以删除这个文件"，MUST NOT 影响其他执行配置。`raindown doctor` MUST 显示每个角色的有效类别。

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

#### Scenario: 默认 reviewer
- **WHEN** reviewer 配有 `writable_paths`
- **THEN** 有效类别为 write

#### Scenario: 声明不能放宽
- **WHEN** codex-orca 角色声明 `kind: read`
- **THEN** 有效类别仍为 write，doctor 给出警告

#### Scenario: 旧目录里留着主管与合并的配置
- **WHEN** `config/roles/` 里有旧模板生成的 `supervisor.yaml`、`merger.yaml` 与正常的 `dev.yaml`
- **THEN** 前两个不加载，体检的"旧主管留下的配置"提示里列出它们并写明可以删除；`dev` 照常可用，`creatable_by` 里留着的 `supervisor` 无害

#### Scenario: 占用保留名
- **WHEN** 有人新写一个 `name: supervisor`、`kind: read` 的执行配置
- **THEN** 加载报错，说明这个名字不能用（旧账本里它代表主管）

### Requirement: pr-reviewer 默认执行配置
`raindown init` SHALL 生成 `pr-reviewer`（claude-sdk，只读，`read_scope: cwd`）模板，不覆盖已有文件；MUST NOT 生成 `supervisor`、`merger` 的执行配置与提示词，`dev` 与 `pr-reviewer` 模板的 `creatable_by` MUST NOT 出现 `supervisor`，`policies.yaml` 与 `schedules.yaml` 的模板里 MUST NOT 有主管的示例。

#### Scenario: 新建数据目录
- **WHEN** 在空目录运行 `raindown init`
- **THEN** `config/` 下没有任何文件提到 `supervisor`、`merger` 或 `pr-merge`；取消 `policies.yaml` 里任一条示例的注释后仍是合法规则
