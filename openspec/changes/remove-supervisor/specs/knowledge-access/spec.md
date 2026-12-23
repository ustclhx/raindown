## MODIFIED Requirements

### Requirement: Workspace 简报
系统 SHALL 为指定的 workspace 输出一份简报，内容包括：workspace 描述、内部知识里 `type: project` 的项目说明摘要、该项目的资源（`type: resource`）列表、最近 N 条相关 journal、巡检报为 `stale` 的条目，以及本 workspace 的近期决策（`type: decision`）。简报 MUST NOT 读外部调研，MUST NOT 请求中枢。输出长度 MUST 受一个可配置的字符预算限制：各节分享预算，放不下的节在行边界截断并标注；额度不足以保留一节的标题与少量内容时，从最低优先级的节开始整节省略，并在末尾注明省略了什么。

#### Scenario: 预算截断
- **WHEN** 以较小的预算请求 `ws/demo` 的简报
- **THEN** 输出不超过该预算，被截断的节带截断标注，整节省略的部分在末尾注明

#### Scenario: 长 journal 不挤掉其他节
- **WHEN** 最近 journal 远超预算，同时有近期决策
- **THEN** 两节都保留标题，各自截断

#### Scenario: 不含外部调研
- **WHEN** `ws/demo` 有一条外部调研，本人请求 `ws/demo` 的简报
- **THEN** 简报里没有它的标识、标题或正文

### Requirement: 只给使用者本人的操作
操作定义 SHALL 能标明"只给使用者本人"。三类 MCP 会话（未绑定、派工绑定、角色）都 MUST NOT 列出且不能按名调用带此标明的操作，直接调用返回 `unknown_tool`；经命令行调用时只接受使用者本人（`actor=user`，经 CLI），否则返回 `user_only`；有中枢接口的，接口对使用者令牌降级的身份返回 403 `user_only`，对角色凭据返回 403 `forbidden`。下列操作 MUST 带此标明：签收（`task_accept`）、退回（`task_return`）、回复卡住的任务（`task_reply`）、取消 PR 订阅（`task_unsubscribe`）、直接写与删除知识（`kb_write`、`kb_remove`）、删除外部调研（`kb_research_remove`）、转移资源（`resource_transfer`）、换手（`task_handoff`），以及全部角色管理操作（`role_list`、`role_show`、`role_add`、`role_edit`、`role_remove`、`role_credential_issue`、`role_credential_revoke`、`role_config`、`role_trial_start`、`role_trial_show`）。

#### Scenario: MCP 会话看不到本人专用操作
- **WHEN** 分别以未绑定、任务绑定、角色三种方式启动的 MCP 会话列出工具，并按名字调用 `task_accept`、`kb_write`
- **THEN** 三类会话都不列出且不能按名调用本人专用操作。未绑定会话仍列出 inbox_act，派工绑定仍不列出，直接调用返回 unknown_tool。

#### Scenario: 命令行由本人调用
- **WHEN** 两张条件相同的交付任务，一张由使用者在命令行执行 `raindown task accept <id> --submission-id <sid>`，另一张在网页上签收
- **THEN** 两张任务都签收成功，记录的决定人与"本人确认"一致

#### Scenario: 角色会话看不到本人专用操作
- **WHEN** 角色会话列出工具，并按名调用 `task_handoff`、`role_credential_issue`、`kb_remove`
- **THEN** 列表里没有它们，按名调用都返回 `unknown_tool`

### Requirement: 收件箱条目按动作授权
处理收件箱条目（`inbox_act`）SHALL 按动作授权，不带"只给使用者本人"的标明：他人仍不能替使用者做决定，但可以忽略自己发起的条目。未绑定会话仍列出 `inbox_act`，派工绑定仍不列出。

#### Scenario: 收件箱按动作授权
- **WHEN** 以 `claude` 身份调用 `inbox_act` 批准别人的条目，再忽略自己发起的条目
- **THEN** 前者返回 `user_only` 且不产生事件，后者成功

## REMOVED Requirements

### Requirement: supervisor 操作
**Reason**: 五个操作只给主管用（`brief_update` 另允许本人），随主管删除。
**Migration**: `ws_brief` 保留，见"Workspace 简报"。

### Requirement: 简报笔记路径
**Reason**: 没有写笔记的入口了。
**Migration**: 见新增的"旧简报笔记"。

## ADDED Requirements

### Requirement: 旧简报笔记
`brain/briefs/` SHALL 继续是保留目录：里面的旧文件不删、不改，MUST NOT 被当作条目读取、校验、索引或搜索，也 MUST NOT 出现在简报里；没有任何写入入口。

#### Scenario: 旧目录里有笔记
- **WHEN** 旧数据目录有 `brain/briefs/demo.md`，运行校验、生成索引、检索其中的词、请求 `ws_brief`
- **THEN** 校验不报错，索引、检索结果与简报里都没有它，文件原样留着

#### Scenario: 保留目录的大小写变体
- **WHEN** 任何身份以 `Briefs/demo`、`BRIEFS/x` 为标识写条目或提知识差异
- **THEN** 以路径不合法拒绝，brain 中不产生该文件
