# Spec Delta

## MODIFIED Requirements

### Requirement: 两种接口等价
每个知识访问操作 SHALL 同时以 CLI 子命令（`raindown kb ...`）和 MCP 工具（经由 `raindown mcp`，使用 stdio 传输）的形式提供，二者的输入、输出和权限规则 MUST 一致。例外：标明"只给使用者本人"的操作只以 CLI 子命令提供，不出现在任何 MCP 会话中（见"只给使用者本人的操作"）。MCP 调用方 MUST 声明一个操作者标识（角色名或 harness 名），用于提交记录与权限判断；CLI 默认的操作者是用户本人。

#### Scenario: CLI 与 MCP 结果一致
- **WHEN** 用同一个查询词分别调用 `raindown kb search` 和 MCP 工具 `kb_search`
- **THEN** 两者返回同样的条目，顺序也相同

### Requirement: 依赖中枢的操作
操作注册表 SHALL 包含任务操作：`task_create`（建交付任务）、`task_create_managed`（建托管任务）、`task_claim`、`task_list`、`task_show`、`task_cancel`，CLI 与 MCP 都自动获得对应入口。这些操作通过本机中枢的 API 执行；中枢不可用时 MUST 返回可重试的错误 `hub_unavailable`（CLI 退出码 3），并提示用 `raindown daemon status` 检查。CLI 与无任务绑定的 MCP 会话的知识库操作不依赖中枢，行为不变；任务绑定会话的知识库读取经中枢（见"任务绑定会话经中枢读取"）。

#### Scenario: 中枢未运行时建任务
- **WHEN** 中枢未运行，此时 agent 分别调用 `task_create` 与 `task_create_managed`
- **THEN** 都返回 `hub_unavailable`，且 `retryable` 为 true

#### Scenario: 中枢未运行时检索知识库
- **WHEN** 中枢未运行，此时未绑定任务的 agent 调用 `kb_search`
- **THEN** 检索照常返回结果

#### Scenario: 旧的托管载荷发给新工具
- **WHEN** agent 把带 `role`、`executor` 的托管合同发给 `task_create`
- **THEN** 返回 `invalid_arguments`，指出这些字段不属于交付任务，提示改用 `task_create_managed`；不创建任务

### Requirement: MCP 会话按 workspace 绑定
`raindown mcp` SHALL 接受 `--workspace <ws>` 与 `--task <id>`。绑定后写类操作只能作用于该 workspace（否则 `workspace_mismatch`），建托管任务（`task_create_managed`）时自动以绑定的任务为 `parent`。经中枢执行的写操作 MUST 由中枢独立校验；本地执行的 `kb_journal` 只受 MCP 绑定约束。

#### Scenario: 自动填 parent
- **WHEN** 绑定 `--task t-1` 的会话调用 `task_create_managed` 未写 `parent`
- **THEN** 请求以 `parent: t-1` 发送

## ADDED Requirements

### Requirement: 只给使用者本人的操作
操作定义 SHALL 能标明"只给使用者本人"。三类 MCP 会话（未绑定、唤醒绑定、派工绑定）都 MUST NOT 列出且不能按名调用带此标明的操作，直接调用返回 `unknown_tool`；经命令行调用时只接受使用者本人（`actor=user`，经 CLI），否则返回 `user_only`；有中枢接口的，接口对非使用者本人的身份返回 403 `user_only`。下列七个操作 MUST 带此标明：签收（`task_accept`）、退回（`task_return`）、回复卡住的任务（`task_reply`）、取消 PR 订阅（`task_unsubscribe`）、接受与拒绝修改提案（`kb_proposals_accept`、`kb_proposals_reject`）、转移资源（`resource_transfer`）。

#### Scenario: MCP 会话看不到本人专用操作
- **WHEN** 分别以未绑定、唤醒绑定、任务绑定三种方式启动的 MCP 会话列出工具，并按名字调用 `task_accept`
- **THEN** 三类会话都不列出且不能按名调用本人专用操作。未绑定和普通唤醒仍列出 inbox_act，派工绑定仍不列出，直接调用返回 unknown_tool。reply 唤醒仍受写操作限制。

#### Scenario: 命令行由本人调用
- **WHEN** 两张条件相同的交付任务，一张由使用者在命令行执行 `raindown task accept <id> --submission-id <sid>`，另一张在网页上签收
- **THEN** 两张任务都签收成功，记录的决定人与"本人确认"一致

### Requirement: 收件箱条目按动作授权
处理收件箱条目（`inbox_act`）SHALL 按动作授权，不带"只给使用者本人"的标明：他人仍不能替使用者做决定，但可以忽略自己发起的条目，非 reply 唤醒的 supervisor 可以撤回本项目的提问。未绑定和普通唤醒会话仍列出 `inbox_act`，派工绑定仍不列出；reply 唤醒仍受写操作限制。

#### Scenario: 收件箱按动作授权
- **WHEN** 以 `claude` 身份调用 `inbox_act` 批准别人的条目，再忽略自己发起的条目
- **THEN** 前者返回 `user_only` 且不产生事件，后者成功
