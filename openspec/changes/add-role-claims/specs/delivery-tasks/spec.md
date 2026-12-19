# Spec Delta

## MODIFIED Requirements

### Requirement: 建交付任务
系统 SHALL 提供建交付任务的操作 `task_create`（命令行 `raindown task new`、网页表单共用同一规则），输入为项目、目标、交付约定（缺省 `general`）、负责人（缺省使用者本人），可选上下文引用、父任务、指给的角色与幂等键。能建交付任务的是使用者本人，以及开了建任务能力的角色；负责人 MUST 是使用者本人。项目必须存在（角色建任务时还必须在角色范围内），父任务必须存在、属于同一项目且对调用者可见。指给的角色必须存在且能进这个项目，否则返回 `role_not_authorized`。新任务的状态为 `queued`，并固化创建时的授权依据（角色建的记 `role:<标识>`）。

#### Scenario: 使用者建任务
- **WHEN** 使用者在新初始化的数据目录执行 `raindown task new "整理上周的反馈" --workspace ws/global`
- **THEN** 账本新增一条 `task.created`，合同种类为交付，固定了 `general` 约定及其版本，任务状态为 `queued`

#### Scenario: agent 建任务
- **WHEN** 以 `--actor claude` 启动的 MCP 会话调用 `task_create`
- **THEN** 工具在列表中可见，调用返回 `user_only`，账本不新增事件

#### Scenario: 负责人不是本人
- **WHEN** 建任务时负责人写成 `claude`
- **THEN** 返回 `owner_not_allowed`，不创建任务

#### Scenario: 项目不存在
- **WHEN** 建交付任务时项目写成 `ws/unknown`
- **THEN** 返回 `unknown_workspace`，账本不新增事件

#### Scenario: 开了能力的角色建任务
- **WHEN** 能力含建任务、范围为 `ws/demo` 的角色 `planner` 在 `ws/demo` 建任务
- **THEN** 任务为 `queued`、负责人为使用者本人、授权依据记 `role:planner`；没开这项能力的角色按名调用返回 `unknown_tool`，直接调接口返回 403 `forbidden`

#### Scenario: 指给角色
- **WHEN** 使用者建任务时指给角色 `helper`，而 `helper` 的范围里没有这个项目
- **THEN** 返回 `role_not_authorized`，不创建任务

### Requirement: 领取记录
领取 SHALL 是独立的记录，包含：领取编号、领取人（谁处理：使用者本人或 `role:<标识>`）、所用凭据（使用者指派时为空）、是否由使用者指派、截止时间（角色领取有，本人领取为空）、是否仍有效及结束原因。领取时任务从 `queued` 变为 `running`，记录开始时间，不增加派工次数。一张任务同时 MUST 至多有一条有效领取；任务进入 `done`、`failed`、`cancelled` 时，有效领取随之失效。角色能领看得到的、`queued` 的、没有指给别的角色的交付任务；指给别的角色的返回 `assigned_elsewhere`；同一角色已持有时（不论用哪份凭据）返回原来的领取、标明没有新领取。试单只能由它指给的角色领。

#### Scenario: 使用者领取
- **WHEN** 使用者执行 `raindown task claim <id>`，任务为 `queued`
- **THEN** 账本新增 `task.claimed`，任务变为 `running`，`task show` 显示领取编号、领取人为使用者、凭据为使用者本人、领取有效

#### Scenario: 重复领取
- **WHEN** 使用者对自己已领取、仍在进行中的任务再次领取，串行或同时发两次
- **THEN** 都返回原来的领取编号并标明这次没有新领取，账本只有一条 `task.claimed`；对 `queued` 任务同时发两次首次领取时，只有一次标明是新领取

#### Scenario: 不能领取的状态
- **WHEN** 对一张已经 `done` 的交付任务执行领取
- **THEN** 返回 `not_claimable`，任务仍为 `done`

#### Scenario: agent 领取
- **WHEN** 以 `--actor codex` 启动的 MCP 会话调用 `task_claim`
- **THEN** 返回 `user_only`，任务保持 `queued`

#### Scenario: 角色领取
- **WHEN** 角色 `helper`（领取时长 120 分钟）的会话调用 `task_claim`
- **THEN** 领取人为 `role:helper`，凭据为它这份凭据，截止时间为领取时刻加 120 分钟

#### Scenario: 两个角色同时领
- **WHEN** 角色 A 与角色 B 同时领同一张 `queued` 任务
- **THEN** 恰好一个成功，另一个返回 `already_claimed`，账本只有一条 `task.claimed`

#### Scenario: 同一角色两份凭据
- **WHEN** 角色 A 用本人凭据领取后，又用代交凭据领同一张任务
- **THEN** 返回原来的领取编号、标明没有新领取，账本不新增事件

### Requirement: 上报必须指明领取
交付任务的每次上报（交结果单、提问、报卡住、报失败）MUST 带领取编号。系统 SHALL 先认证并确认调用者有权操作该任务，再确认领取编号属于本任务、且领取人与凭据和调用者一致；授权通过前 MUST NOT 返回字段问题、约定版本或提交是否存在等信息；任务不存在或不可见返回 `not_found`。领取编号不属于本任务返回 `claim_not_found`，属于别人返回 `not_claimant`（同一角色的另一份有效凭据不算别人）。因失败、取消、换手或到期而结束的领取，系统 MUST 在查找提交之前返回 `claim_inactive`，`details.reason` 写结束原因；只有仍有效或因签收正常结束的领取可以取回已有提交的回执。角色带着已过截止时间的领取来上报时，中枢先判定到期再返回 `claim_inactive`。

#### Scenario: 失败重领后旧请求迟到
- **WHEN** 使用者报失败、重试、重新领取后，带着第一次领取编号的一次延迟的失败上报才到达
- **THEN** 返回 `claim_inactive`，新的一轮仍为 `running`；带第一次领取编号、用第一轮用过的幂等键再交同内容或不同内容的结果单，也都返回 `claim_inactive`，探知不到旧提交；新领取复用同一个键交结果单成功

#### Scenario: 冒用身份
- **WHEN** 用使用者令牌但声明身份为 `claude`，带正确的领取编号提交结果单
- **THEN** 返回 `user_only`，响应中不含字段问题，账本不新增事件；结果单字段有误、幂等键命中或未命中旧提交时，回复都相同

#### Scenario: 别的角色带别人的领取编号
- **WHEN** 角色 B 带着角色 A 的有效领取编号对同一张任务交结果单（B 也看得到这张任务）
- **THEN** 返回 `not_claimant`，响应中不含字段问题，账本不新增事件

### Requirement: 本人确认
签收时，交结果单的人与签收的人是同一人，或结果单由代交凭据代签收人交上来，系统 SHALL 记录并在任务页与 `task show` 中显示"本人确认"；代交的显示"本人确认，由 agent 代交"。自动化角色或用本人凭据的角色交、使用者签收的，是独立签收，不标本人确认。是否本人确认 MUST 由中枢按身份推导，调用方不能指定。

#### Scenario: 自己交自己签
- **WHEN** 使用者自己领取、提交并签收
- **THEN** 签收记录标为本人确认，`task show` 与任务页都显示"本人确认"

#### Scenario: 代交后签收
- **WHEN** 角色用代交凭据交结果单，使用者签收
- **THEN** 签收记录标为本人确认，任务页显示"本人确认，由 agent 代交"

#### Scenario: 自动化角色交、使用者签
- **WHEN** 自动化角色用本人凭据交结果单，使用者签收
- **THEN** 签收记录不是本人确认；任务页分三行显示谁处理（角色）、谁交的（凭据，角色自己交）、谁签收（你）

### Requirement: 签收与退回不给 agent
签收与退回 MUST NOT 出现在任何 MCP 会话的工具列表中，按名调用 MUST 返回 `unknown_tool`；经中枢接口以使用者令牌降级的身份调用时 MUST 返回 403 `user_only`，以角色凭据调用时 MUST 返回 403 `forbidden`。

#### Scenario: 列出工具
- **WHEN** 未绑定、唤醒绑定、任务绑定、角色四种 MCP 会话分别列出工具并按名调用 `task_accept`
- **THEN** 列表中都没有签收与退回，按名调用返回 `unknown_tool`

#### Scenario: 冒用身份调用接口
- **WHEN** 用使用者令牌但声明身份为 `claude` 调用签收或退回接口
- **THEN** 返回 403 `user_only`，账本不新增事件

#### Scenario: 角色凭据调用接口
- **WHEN** 用角色凭据直接调用签收或退回接口
- **THEN** 返回 403 `forbidden`，账本不新增事件

## ADDED Requirements

### Requirement: 结果单记下谁交的
结果单 SHALL 记录这一次用哪份凭据交（使用者本人，或角色的某份凭据及它是否代交）。账本 MUST 核对：写入者等于有效领取的领取人；用角色凭据时凭据所属角色等于领取人；只有代交凭据交的结果单记"代使用者交"。

#### Scenario: 代交凭据交
- **WHEN** 角色 `helper` 用代交凭据交结果单
- **THEN** 结果单记凭据编号与"代你交"；`task show` 显示"谁交的：凭据 <编号>，代你交"

#### Scenario: 冒名的凭据
- **WHEN** 测试夹具写入一条结果单事件，写入者是 `role:helper`，凭据却属于 `role:other`
- **THEN** 写入被拒绝，账本不变
