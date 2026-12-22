## MODIFIED Requirements

### Requirement: 检索
系统 SHALL 提供对规范、内部知识、技能的全文检索，返回条目标识、级、标题、摘要和匹配片段，按相关度排序，可按级（`tier`）和内部知识的 `type` 过滤。检索 MUST 能正确匹配中文子串。默认检索 MUST NOT 含外部调研；带 `research: true` 时外部调研只出现在单独的 `research` 字段里（见 `research-isolation`）。

#### Scenario: 中文检索
- **WHEN** 检索"干支日"
- **THEN** 返回头部或正文中包含"干支日"的规范、内部知识或技能

#### Scenario: 按级过滤
- **WHEN** 检索"提交"并带 `tier: norm`
- **THEN** 只返回规范

### Requirement: 读取与结构化查询
系统 SHALL 支持按标识读取完整条目（`kb_get`，可带 `task` 读这张任务固定的技能版本），以及按头部字段过滤规范、内部知识和技能，例如 `type=resource workspace=ws/demo`。字段查询 MUST NOT 返回外部调研。

#### Scenario: 按字段查询
- **WHEN** 查询 `type=resource resource_kind=domain workspace=ws/demo`
- **THEN** 返回 `ws/demo` 的全部域名资源

### Requirement: Workspace 简报
系统 SHALL 为指定的 workspace 输出一份简报，内容包括：supervisor 笔记、workspace 描述、内部知识里 `type: project` 的项目说明摘要、该项目的资源（`type: resource`）列表、最近 N 条相关 journal、巡检报为 `stale` 的条目，以及启用 supervisor 时由中枢提供的进行中的任务、待处理条目与代回复记录，和本 workspace 的近期决策（`type: decision`）。简报 MUST NOT 读外部调研。输出长度 MUST 受一个可配置的字符预算限制：笔记放在最前、最多占预算的 40%；其余各节分享剩余预算，放不下的节在行边界截断并标注；额度不足以保留一节的标题与少量内容时，从最低优先级的节开始整节省略，并在末尾注明省略了什么。

#### Scenario: 预算截断
- **WHEN** 以较小的预算请求 `ws/demo` 的简报
- **THEN** 输出不超过该预算，被截断的节带截断标注，整节省略的部分在末尾注明

#### Scenario: 长 journal 不挤掉其他节
- **WHEN** 最近 journal 远超预算，同时有进行中的任务
- **THEN** 两节都保留标题，各自截断

#### Scenario: 不含外部调研
- **WHEN** `ws/demo` 有一条外部调研，本人请求 `ws/demo` 的简报
- **THEN** 简报里没有它的标识、标题或正文

### Requirement: AI 写入边界
除本人以外的操作者 MUST NOT 直接写入或删除规范、内部知识、技能（返回 `ai_forbidden_file`），对它们的修改只能提知识差异等本人批准；外部调研只能经外部调研写入函数写；任何操作者 MUST NOT 修改 `log.md` 中已有的行和 raw 中已有的文件。journal 与随手记的规则不变。

#### Scenario: AI 试图改决策
- **WHEN** 操作者 `codex` 试图写入一条 `type: decision` 的内部知识
- **THEN** 操作被拒绝，返回 `ai_forbidden_file`，提示改为提一份知识差异

#### Scenario: AI 更新 runbook
- **WHEN** 操作者 `claude` 带出处直接写一份操作手册（`type: plan` 的内部知识）
- **THEN** 返回 `ai_forbidden_file`，提示改为提一份知识差异；`log.md` 没有新行

#### Scenario: AI 试图直接写技能
- **WHEN** 本机未绑定的 agent 会话请求写 `skills/deploy/SKILL.md`
- **THEN** 返回 `ai_forbidden_file`，`brain` 没有提交

### Requirement: 只给使用者本人的操作
操作定义 SHALL 能标明"只给使用者本人"。四类 MCP 会话（未绑定、唤醒绑定、派工绑定、角色）都 MUST NOT 列出且不能按名调用带此标明的操作，直接调用返回 `unknown_tool`；经命令行调用时只接受使用者本人（`actor=user`，经 CLI），否则返回 `user_only`；有中枢接口的，接口对使用者令牌降级的身份返回 403 `user_only`，对角色凭据返回 403 `forbidden`。下列操作 MUST 带此标明：签收（`task_accept`）、退回（`task_return`）、回复卡住的任务（`task_reply`）、取消 PR 订阅（`task_unsubscribe`）、直接写与删除知识（`kb_write`、`kb_remove`）、删除外部调研（`kb_research_remove`）、转移资源（`resource_transfer`）、换手（`task_handoff`），以及全部角色管理操作（`role_list`、`role_show`、`role_add`、`role_edit`、`role_remove`、`role_credential_issue`、`role_credential_revoke`、`role_config`、`role_trial_start`、`role_trial_show`）。

#### Scenario: MCP 会话看不到本人专用操作
- **WHEN** 分别以未绑定、唤醒绑定、任务绑定、角色四种方式启动的 MCP 会话列出工具，并按名字调用 `task_accept`、`kb_write`
- **THEN** 四类会话都不列出且不能按名调用本人专用操作。未绑定和普通唤醒仍列出 inbox_act，派工绑定仍不列出，直接调用返回 unknown_tool。reply 唤醒仍受写操作限制。

#### Scenario: 命令行由本人调用
- **WHEN** 两张条件相同的交付任务，一张由使用者在命令行执行 `raindown task accept <id> --submission-id <sid>`，另一张在网页上签收
- **THEN** 两张任务都签收成功，记录的决定人与"本人确认"一致

#### Scenario: 角色会话看不到本人专用操作
- **WHEN** 角色会话列出工具，并按名调用 `task_handoff`、`role_credential_issue`、`kb_remove`
- **THEN** 列表里没有它们，按名调用都返回 `unknown_tool`

### Requirement: 角色会话经中枢读知识
角色会话的 `kb_search`、`kb_get` SHALL 经中枢读取，按角色的项目过滤：条目的每个项目都在角色范围内才可见（没有项目的条目算 `ws/global`）；会话本地 MUST NOT 打开知识库或数据库文件，连不上中枢时报错，不退回读本地。角色读不到任何日志（journal）内容：`kb_search` 不命中日志，`kb_get` 读日志与条目不存在相同。外部调研只对能读外部内容且范围包含它所在项目的角色存在（见 `research-isolation`）。中枢 MUST 按认证结果给检索和直接读取附上来源（派工或角色），按来源决定是否排除日志与外部调研，不能只看可见项目集合，也不能由请求传入；派工令牌读日志的行为不变，外部调研对派工令牌不存在。中枢的知识接口接受派工令牌与角色凭据，其他身份不变。有资格的读者按标识读外部调研时，`kb_get` SHALL 返回 `{id, tier: 'research', unverified: true, expired, hint, data}`，`hint` 与检索的未核实提示相同，原文只放在包裹后的 `data` 里。角色主动检索外部调研或按外部调研标识读取时，无论是否命中都要复核。资格变化时丢弃原结果，按原凭据取得此刻的角色重读一次，返回前再次复核。凭据已撤销返回 `unauthorized`，角色不可用或再次变更返回 `role_unavailable`，不得返回先前读到的内容。

#### Scenario: 不读本地文件
- **WHEN** 测试替身让会话进程里打开本地知识库或数据库的函数一被调用就失败，角色会话调用 `kb_search` 与 `kb_get`
- **THEN** 两次都照常返回中枢给出的结果，替身没有被调用；本地知识库与中枢放不同内容时，返回的是中枢那份；停掉中枢后两次都报连不上，仍不读本地

#### Scenario: 角色读不到日志
- **WHEN** `ws/demo` 和全局下各有一篇日志和一篇条目都含"发布清单"；能进 `ws/demo` 的角色（可见集合为 `ws/demo`、`ws/global`）调用 `kb_search "发布清单"`，再按名 `kb_get` 两篇日志；同一时刻一张 `ws/demo` 任务的派工会话（可见集合同样是 `ws/demo`、`ws/global`）做同样的调用
- **THEN** 角色的搜索只返回两篇条目，读两篇日志都返回与不存在相同的 `not_found`；派工会话照本变更之前的规则搜到和读到日志；使用者本人照常能搜到和读到日志

#### Scenario: 派工会话读外部调研
- **WHEN** 一张 `ws/demo` 任务的派工会话 `kb_get` 一条 `ws/demo` 的外部调研
- **THEN** 返回与不存在的标识逐字节相同的 `not_found`

## REMOVED Requirements

### Requirement: 修改提案
**Reason**: 修改提案换成建议 `kind: kb_diff`（知识差异），与任务建议共用一套待批、指纹与收件箱。
**Migration**: 见 `knowledge-review`；`kb_propose` 名字不变，改为角色能力、经中枢提交。旧提案文件留在原处不读。

### Requirement: 提案确认
**Reason**: 列出、查看差异、接受、拒绝统一走建议（`raindown suggestion list|show|approve|reject` 与建议页）；不再有批量接受，本人逐份看过差异再批。
**Migration**: 见 `knowledge-review` 的"看到的就是要写进去的"。
