## ADDED Requirements

### Requirement: 经中枢执行的操作
操作注册表 SHALL 包含任务操作：`task_create`（建交付任务）、`task_claim`、`task_list`、`task_show`、`task_cancel`，CLI 与 MCP 都自动获得对应入口。这些操作通过本机中枢的 API 执行；中枢不可用时 MUST 返回可重试的错误 `hub_unavailable`（CLI 退出码 3），并提示用 `raindown daemon status` 检查。CLI 与未绑定的 MCP 会话的知识库操作不依赖中枢；角色会话的知识库读取经中枢（见"角色会话经中枢读知识"）。

#### Scenario: 中枢未运行时建任务
- **WHEN** 中枢未运行，此时 agent 调用 `task_create`
- **THEN** 返回 `hub_unavailable`，且 `retryable` 为 true

#### Scenario: 中枢未运行时检索知识库
- **WHEN** 中枢未运行，此时未绑定的 agent 调用 `kb_search`
- **THEN** 检索照常返回结果

#### Scenario: 带着不认识的字段建任务
- **WHEN** 使用者的建任务请求里写了 `role`、`executor`
- **THEN** 返回 `invalid_arguments`，说明有 2 个不认识的字段，不建任务

### Requirement: MCP 会话按项目绑定
`raindown mcp` SHALL 接受 `--workspace <ws>`。绑定后本地执行的 `kb_journal` 只能写这个项目，写别的项目返回 `workspace_mismatch`；经中枢执行的写操作 MUST 由中枢独立校验。

#### Scenario: 往别的项目记日志
- **WHEN** 绑定 `--workspace ws/demo` 的会话调用 `kb_journal`，项目写 `ws/other`
- **THEN** 返回 `workspace_mismatch`，不写日志

### Requirement: 角色会话的知识经中枢读取
角色会话的 `kb_search`、`kb_get` SHALL 经中枢读取，按角色的项目过滤：条目的每个项目都在角色范围内才可见（没有项目的条目算 `ws/global`）；会话本地 MUST NOT 打开知识库或数据库文件，连不上中枢时报错，不退回读本地。角色读不到任何日志（journal）内容：`kb_search` 不命中日志，`kb_get` 读日志与条目不存在相同。外部调研只对能读外部内容且范围包含它所在项目的角色存在（见 `research-isolation`）。中枢 MUST 按认证结果给检索和直接读取附上来源，按来源决定是否排除日志与外部调研，不能只看可见项目集合，也不能由请求传入。中枢的检索与读取接口只接受角色凭据。

#### Scenario: 不读本地文件
- **WHEN** 测试替身让会话进程里打开本地知识库或数据库的函数一被调用就失败，角色会话调用 `kb_search` 与 `kb_get`
- **THEN** 两次都照常返回中枢给出的结果，替身没有被调用；本地知识库与中枢放不同内容时，返回的是中枢那份；停掉中枢后两次都报连不上，仍不读本地

#### Scenario: 角色读不到日志
- **WHEN** `ws/demo` 和全局下各有一篇日志和一篇条目都含"发布清单"；能进 `ws/demo` 的角色（可见集合为 `ws/demo`、`ws/global`）调用 `kb_search "发布清单"`，再按名 `kb_get` 两篇日志
- **THEN** 角色的搜索只返回两篇条目，读两篇日志都返回与不存在相同的 `not_found`；使用者本人照常能搜到和读到日志

### Requirement: 角色读外部调研时的包装与复核
有资格的读者按标识读外部调研时，`kb_get` SHALL 返回 `{id, tier: 'research', unverified: true, expired, hint, data}`，`hint` 与检索的未核实提示相同，原文只放在包裹后的 `data` 里。角色主动检索外部调研或按外部调研标识读取时，无论是否命中都要复核。资格变化时丢弃原结果，按原凭据取得此刻的角色重读一次，返回前再次复核。凭据已撤销返回 `unauthorized`，角色不可用或再次变更返回 `role_unavailable`，不得返回先前读到的内容。

#### Scenario: 读到一半凭据被撤销
- **WHEN** 能读外部内容的角色 `kb_get` 一条外部调研，中枢读完之后、返回之前，使用者撤销了这份凭据
- **THEN** 返回 401 `unauthorized`，响应里没有读到的内容

## MODIFIED Requirements

### Requirement: 只给使用者本人的操作
操作定义 SHALL 能标明"只给使用者本人"。两类 MCP 会话（未绑定、角色）都 MUST NOT 列出且不能按名调用带此标明的操作，直接调用返回 `unknown_tool`；经命令行调用时只接受使用者本人（`actor=user`，经 CLI），否则返回 `user_only`；有中枢接口的，接口对使用者令牌降级的身份返回 403 `user_only`，对角色凭据返回 403 `forbidden`。下列操作 MUST 带此标明：签收（`task_accept`）、退回（`task_return`）、回复卡住的任务（`task_reply`）、直接写与删除知识（`kb_write`、`kb_remove`）、删除外部调研（`kb_research_remove`）、转移资源（`resource_transfer`）、换手（`task_handoff`），以及全部角色管理操作（`role_list`、`role_show`、`role_add`、`role_edit`、`role_remove`、`role_credential_issue`、`role_credential_revoke`、`role_config`、`role_trial_start`、`role_trial_show`）。

#### Scenario: MCP 会话看不到本人专用操作
- **WHEN** 分别以未绑定、角色两种方式启动的 MCP 会话列出工具，并按名字调用 `task_accept`、`kb_write`
- **THEN** 两类会话都不列出且不能按名调用本人专用操作。未绑定会话仍列出 `inbox_act`，角色会话不列出，直接调用返回 `unknown_tool`。

#### Scenario: 命令行由本人调用
- **WHEN** 两张条件相同的交付任务，一张由使用者在命令行执行 `raindown task accept <id> --submission-id <sid>`，另一张在网页上签收
- **THEN** 两张任务都签收成功，记录的决定人与"本人确认"一致

#### Scenario: 角色会话看不到本人专用操作
- **WHEN** 角色会话列出工具，并按名调用 `task_handoff`、`role_credential_issue`、`kb_remove`
- **THEN** 列表里没有它们，按名调用都返回 `unknown_tool`

### Requirement: 收件箱条目按动作授权
处理收件箱条目（`inbox_act`）SHALL 按动作授权，不带"只给使用者本人"的标明：他人仍不能替使用者做决定，但可以收起自己发起的条目。未绑定会话列出 `inbox_act`，角色会话不列出。

#### Scenario: 收件箱按动作授权
- **WHEN** 以 `claude` 身份调用 `inbox_act` 回复别人的条目，再收起自己发起的条目
- **THEN** 前者返回 `user_only` 且不产生事件，后者成功

### Requirement: 读决策时带上成效
角色会话经中枢 `kb_get` 读一条 `type: decision` 时，SHALL 在返回里附上只读的 `outcomes`：这条决策在测的那一份与最近 3 份已判的，每份是编号、在测或已判、结论、判定日、是否补判、截断原因与按固定模板生成的结论一句话。先按原规则核对条目可见性，再按当前条目的项目与标识一起取数；同一路径换了项目不附原项目的历史。MUST NOT 带提交号、账本序号、数据源快照与判据摘要。本人命令行与没绑定的本机会话直接读文件、不连中枢，返回里 MUST NOT 有这个字段，人读输出在带度量的决策下面加一句"成效请用 `raindown outcome list` 或网页查看"；不为此新增接口，本机会话不借本人的权限。不加工具；成效 MUST NOT 进任务说明、检索结果、字段查询与受管区块。

#### Scenario: 换了工具的会话读决策
- **WHEN** 一份度量判了未达标之后，另一个工具上的会话用同一个角色 `kb_get` 这条决策
- **THEN** 返回里有 `outcomes`，结论是未达标、带那句人话；没有提交号和账本序号

#### Scenario: 读不到决策的角色
- **WHEN** 范围里没有这个项目的角色 `kb_get` 这条决策
- **THEN** 与不存在相同，看不到成效

#### Scenario: 本人命令行
- **WHEN** 本人运行 `raindown kb get` 读一条带度量的决策
- **THEN** 输出是文件内容，下面多一句去哪看成效；`--json` 里没有 `outcomes`

#### Scenario: 检索不带成效
- **WHEN** 角色检索到这条决策
- **THEN** 检索结果里没有成效

## REMOVED Requirements

### Requirement: 依赖中枢的操作
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"经中枢执行的操作"。

### Requirement: 任务绑定会话经中枢读取
**Reason**: 中枢不再自己启动 agent：bot 在各自的平台上跑，任务一律由人或角色领取。
**Migration**: 角色会话的知识读取见"角色会话经中枢读知识"。

### Requirement: MCP 会话按 workspace 绑定
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"MCP 会话按项目绑定"。

### Requirement: 角色会话经中枢读知识
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"角色会话的知识经中枢读取"。
