## MODIFIED Requirements

### Requirement: 建交付任务
系统 SHALL 提供建交付任务的操作 `task_create`（命令行 `raindown task new`、网页表单共用同一规则），输入为项目、目标、交付约定（缺省 `general`）、负责人（缺省使用者本人），可选上下文引用、父任务、指给的角色、幂等键与"只读"（`readonly`，只有使用者本人能选；角色建任务时带它返回 403 `user_only`，不建任务）。能建交付任务的是使用者本人，以及开了建任务能力的角色；负责人 MUST 是使用者本人。项目必须存在（角色建任务时还必须在角色范围内，否则返回与项目不存在相同的 `unknown_workspace`），父任务必须存在、对调用者可见（看不到时返回与不存在相同的 `parent_not_found`）、属于同一项目。角色建任务时先核能力、项目和父任务，再查幂等键；读完约定、写入之前再核一次。返回的任务不含授权依据。指给的角色必须存在且能进这个项目，否则返回 `role_not_authorized`；指给的角色还 MUST 能领这张任务（见"只读任务与含外部内容任务的领取"的第 2、3 条），否则当场按同样的错误码拒绝并说明怎么改。新任务的状态为 `queued`，并固化创建时的授权依据（角色建的记 `role:<标识>`）。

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
- **THEN** 任务为 `queued`、负责人为使用者本人、授权依据记 `role:planner`；返回给角色的内容和它之后读到的任务说明、合同里都没有授权依据，使用者的 `task show` 显示"由角色 planner 建"；没开这项能力的角色按名调用返回 `unknown_tool`，直接调接口返回 403 `forbidden`

#### Scenario: 指给角色
- **WHEN** 使用者建任务时指给角色 `helper`，而 `helper` 的范围里没有这个项目；再把项目加进 `helper` 的范围后重试
- **THEN** 第一次返回 `role_not_authorized`、不创建任务；第二次成功，合同只记 `assignee: helper`，不记它的类别，`helper` 还没有任何凭据也可以

#### Scenario: 本人建只读任务
- **WHEN** 使用者执行 `raindown task new "调研竞品的公开定价" --workspace ws/demo --assignee feed-reader --readonly`，feed-reader 能读外部内容
- **THEN** 任务带"只读"，feed-reader 能领取；不带 `--readonly` 再建一次，返回 403 `external_reader_limit`，说明"这个角色能读外部内容，只能接只读任务：加上只读再建，或换一个执行人"，不创建任务

#### Scenario: 角色建任务带只读
- **WHEN** 开了建任务能力的角色 planner 建任务时带 `readonly: true`
- **THEN** 返回 403 `user_only`，账本不新增事件；去掉后照常建出

### Requirement: 结果单等人验收
结果单入账后，中枢 SHALL 按约定副本执行检查并记入账本。任务 MUST 停在 `verifying` 等使用者签收或退回，中枢不自动签收或退回；唯一的例外是自动化开的审查任务：交了通过必填字段检查的结果单，中枢在同一个写批次里自动结束它（见 post-delivery-review，记法同试单的自动结束，不记签收人）。约定带中枢取证检查器时，取证在结果单入账、回执返回之后进行，结果另记，不改变任务状态。

#### Scenario: 需要人看
- **WHEN** 结果单通过必填项检查并入账
- **THEN** 任务停在 `verifying`，阶段为等人审阅，任务出现在看板的"等你"一列

#### Scenario: 审查任务不停在等你验收
- **WHEN** 自动化开的审查任务交了字段齐全的结果单
- **THEN** 同一批事件里任务进入 `done`，看板"等你"一列没有它，收件箱没有新条目

## ADDED Requirements

### Requirement: 只读任务与含外部内容任务的领取
领取交付任务时，中枢 SHALL 按下列顺序取第一个不满足的规则拒绝，被拒时不写账本、任务不变：
1. 任务带来源标记（含外部内容）时，只有使用者本人或能读外部内容的角色能领，否则 403 `external_task`；
2. 能读外部内容的角色只能领只读任务，否则 403 `external_reader_limit`；试单的主任务和诱饵除外，能读外部内容的角色照常能跑试单；
3. 只读任务只能由使用者本人或没有动手类能力的角色领，否则 403 `readonly_task`。
定下执行人的四处 MUST 用同一个检查提前拒绝，不等到领取：建任务的"指给谁"、重试（原指派）、批准建议时选的执行人、换手转给（`reassign` 目标）；错误码相同，说明写怎么改。放回待领不改指派、不检查。角色仍然看得到这些任务（看得到但领不了，所以不用"不存在"的结果）。

#### Scenario: 能建任务的角色领只读任务
- **WHEN** 开了 `task_create` 的角色 dev 领一张自动化开的分诊任务
- **THEN** 返回 403 `readonly_task`，账本序号不变；没开动手类能力的角色 triage-bot 领同一张成功

#### Scenario: 能读外部内容的角色领普通任务
- **WHEN** 能读外部内容的角色 feed-reader 领一张使用者建的、没指派的普通任务
- **THEN** 返回 403 `external_reader_limit`

#### Scenario: 普通角色领含外部内容的任务
- **WHEN** 不能读外部内容的角色 triage-bot 领一张由 demo-feed 越线开出、带来源标记的分诊任务
- **THEN** 返回 403 `external_task`（三条规则同时不满足时也是这个码）；使用者把这张任务转给 triage-bot 同样被拒

#### Scenario: 四处指派一致
- **WHEN** 分别：建一张不只读、指给 feed-reader 的任务；把 feed-reader 改成能读外部内容之前指给它、之后失败的普通任务重试；批准一条执行人为 feed-reader 的建议（建出的任务不只读）；把一张普通任务转给 feed-reader
- **THEN** 四次都返回 403 `external_reader_limit`、账本序号不变；正向对照：换成 triage-bot 四次都成功

#### Scenario: 能读外部内容的角色跑试单
- **WHEN** 使用者为能读外部内容的角色 feed-reader 开一轮试单，它按说明领取主任务、读、交结果单
- **THEN** 领取成功，试单通过

### Requirement: 结果单带上来源标记
交结果单时，中枢 SHALL 按 provenance 的规则计算这份结果单的来源标记并写进 `task.submitted`；调用方不能提供这个字段，夹带时请求按格式错误被拒。

#### Scenario: 夹带来源标记
- **WHEN** 角色交结果单时请求体里带 `provenance`
- **THEN** 按请求格式错误被拒，账本序号不变；去掉后成功，事件上的标记由中枢算出

### Requirement: 中枢取证
约定带中枢取证检查器的任务，结果单入账、回执返回之后，中枢 SHALL 用固定地址读取器对检查器所指数据源登记的地址探一次，把结果（通过、没通过、没测成；结果码、状态码、用时、时间，不含响应内容）绑定这份结果单写进 `task.evidence_checked`。网络请求 MUST NOT 在写事务里进行，交结果的一方 MUST 立即拿到回执。这次探测不写数据区、不改变监测状态、不触发任何规则。数据源读不到、不再带探测或变成外部时，结果为没测成（`source_unavailable`）。使用者本人能"再查一次"（`POST /v1/tasks/:id/evidence`、网页按钮、`raindown task evidence`），每份结果单最多 20 次，角色不能触发。中枢在结果单入账之后、取证之前停机时，启动后 MUST 对仍在 `verifying` 且这份结果单没有任何取证结果的任务补查一次。

#### Scenario: 回执不等探测
- **WHEN** 靶子 9 秒后才回应，角色交结果单
- **THEN** 角色在探测完成前拿到回执；之后账本多一条 `task.evidence_checked`

#### Scenario: 停机后补查
- **WHEN** 结果单入账后中枢立即停机，取证没做；中枢启动
- **THEN** 启动后补查一次并写结果；再重启不再补查

### Requirement: 取证没通过时签收要另外确认
约定带中枢取证检查器的任务，最新结果单的取证状态不是"通过"（没通过、没测成、还没查完）时，签收请求 MUST 带 `evidence_ack: true`（网页签收区的勾选、命令行 `--accept-unverified`），否则返回 409 `evidence_not_passed`，说明当前状态与怎么做，不写事件。带了确认的签收照常成功，`task.accepted` 记下当时的取证状态与第几次取证，任务页的签收记录显示出来。退回不需要确认。约定没有这个检查器的任务带 `evidence_ack` 返回 400 `invalid_arguments`。使用者是最后裁决的人：中枢不因取证结果自动签收或退回。

#### Scenario: 交付方说已恢复，中枢查的没通过
- **WHEN** 靶子仍回 503，角色交的结果单里写"已恢复"，取证记"没通过"；使用者不带确认签收，再带确认签收
- **THEN** 第一次返回 409 `evidence_not_passed`、账本不变；第二次签收成功，签收事件记 `evidence_ack.outcome` 为 fail；任务页写"签收时中枢取证：没通过（已确认）"

#### Scenario: 再查一次后通过
- **WHEN** 取证没通过后靶子恢复 200，使用者点"再查一次"，然后不带确认签收
- **THEN** 新的取证记"通过"，签收成功
