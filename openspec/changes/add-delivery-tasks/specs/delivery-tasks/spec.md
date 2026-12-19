# Spec Delta

## Purpose

规定交付任务从建立到签收的全过程：谁能建、怎么领、怎么交结果单、缺项怎么当场退回、怎么提问和报卡住、中枢怎么检查、人怎么签收或退回，使一张任务不依赖节点和模型也能走完，并留下谁领、谁交、谁签的记录。

## ADDED Requirements

### Requirement: 建交付任务
系统 SHALL 提供建交付任务的操作（命令行 `raindown task new`、MCP 工具、网页表单共用同一规则），输入为项目、目标、交付约定（缺省 `general`）、负责人（缺省使用者本人），可选上下文引用、父任务与幂等键。本版本中只有使用者本人能建交付任务，负责人 MUST 是使用者本人。新任务的状态为 `queued`。

#### Scenario: 使用者建任务
- **WHEN** 使用者执行 `raindown task new "整理上周的反馈" --workspace ws/demo`
- **THEN** 账本新增一条 `task.created`，合同种类为交付，固定了 `general` 约定，任务状态为 `queued`

#### Scenario: agent 建任务
- **WHEN** 以 `--actor claude` 启动的 MCP 会话调用建交付任务的工具
- **THEN** 返回 `user_only`，账本不新增事件

#### Scenario: 负责人不是本人
- **WHEN** 建任务时负责人写成 `claude`
- **THEN** 返回 `owner_not_allowed`，不创建任务

### Requirement: 领取记录
领取 SHALL 是独立的记录，包含：领取编号、领取人、所用凭据、截止时间（本版本为空）、是否仍有效。领取时任务从 `queued` 变为 `running`。一张任务同时 MUST 至多有一条有效的领取；任务进入 `done`、`failed`、`cancelled` 时，有效领取随之失效。

#### Scenario: 使用者领取
- **WHEN** 使用者执行 `raindown task claim <id>`，任务为 `queued`
- **THEN** 账本新增 `task.claimed`，任务变为 `running`，`task show` 显示领取人为使用者、凭据为使用者本人、领取有效

#### Scenario: 重复领取
- **WHEN** 使用者对自己已领取、仍在进行中的任务再次执行领取
- **THEN** 返回原来的领取记录，标明这次没有新领取，账本不新增事件

#### Scenario: 不能领取的状态
- **WHEN** 对一张已经 `done` 的交付任务执行领取
- **THEN** 返回 `not_claimable`

#### Scenario: agent 领取
- **WHEN** 以 `--actor codex` 启动的 MCP 会话调用领取工具
- **THEN** 返回 `user_only`，任务保持 `queued`

### Requirement: 交结果单
交付任务的结果单 SHALL 经 `raindown_report` 的 `ready` 提交，包含结论和按约定填写的字段。只有有效领取的领取人能提交，且任务 MUST 处于 `running`。结果单 MUST 只按任务固定的约定副本校验。通过后任务变为 `verifying`，返回一份回执，列出每条检查的结果。

#### Scenario: 交齐
- **WHEN** 领取人提交结论和必填字段都齐全的结果单
- **THEN** 账本新增 `task.submitted` 与 `task.checked`，任务变为 `verifying`，回执中必填字段检查为通过、人工确认为需要人看

#### Scenario: 不是领取人
- **WHEN** 任务的有效领取不属于调用者，调用者提交结果单
- **THEN** 返回 `not_claimant`，账本不新增事件

### Requirement: 缺项当场拒收
结果单缺少必填字段、含有约定中没有的字段、字段值类型不符、超出长度、不在选项内或超出数值范围时，系统 MUST 当场拒收，返回 `submission_rejected`，并逐条列出每个问题所在的字段、字段名称与问题说明。被拒收的结果单 MUST NOT 写入账本，任务状态不变，领取人可以立刻补齐重交。

#### Scenario: 缺两项
- **WHEN** 约定要求 `output` 与 `link` 必填，结果单两项都没填
- **THEN** 返回 `submission_rejected`，问题列表有两条，分别指出 `output` 与 `link` 缺失；任务仍为 `running`，账本没有新事件

#### Scenario: 补齐后重交
- **WHEN** 领取人在被拒后补齐两项再次提交
- **THEN** 提交成功，任务变为 `verifying`

### Requirement: 重复提交与冲突
系统 SHALL 按任务内的提交键识别重复提交：调用方给了幂等键时以它为键，否则以结果单内容为键。同一个键、内容相同的再次提交 MUST 返回同一份回执（注明是重复提交），不写事件，无论任务此时处于什么状态；同一个键、内容不同 MUST 返回 `submission_conflict`。提交键只在同一张任务内比较，与建任务的幂等键互不影响。

#### Scenario: 网络重试
- **WHEN** 领取人用同一个幂等键把同一份结果单提交两次
- **THEN** 两次返回同一个提交编号，账本只有一条 `task.submitted`

#### Scenario: 同键不同内容
- **WHEN** 领取人用同一个幂等键提交了两份结论不同的结果单
- **THEN** 第二次返回 `submission_conflict`，账本不新增事件

#### Scenario: 被退回后原样重交
- **WHEN** 一份结果单被退回后，领取人不改内容、不带幂等键再次提交
- **THEN** 返回那份已退回的回执，回执中写明退回原因，任务保持 `running`

#### Scenario: 不同任务使用相同的键
- **WHEN** 两张交付任务的结果单使用了相同的幂等键
- **THEN** 两次提交各自成功，互不冲突

### Requirement: 提问、报卡住与报失败
交付任务的领取人 SHALL 经同一个 `raindown_report` 提问、报卡住或报失败，状态由中枢直接推进：提问使任务变为 `blocked(question)`，报卡住使任务变为 `blocked(other)` 并记录缺少的前提与已尝试的办法，报失败使任务以 `failed` 结束。`progress` 与 `dropped` 对交付任务 MUST 返回 `report_status_unsupported`。交付任务的上报 MUST NOT 携带网址形式的交付物或 PR 交回。

#### Scenario: 提问后得到回答
- **WHEN** 领取人提问"标题用哪个"并给出 A、B 两个选项，使用者回答 A
- **THEN** 任务先变为 `blocked(question)`，回答后变为 `running`，领取仍有效，`task show` 中可以看到问题与回答

#### Scenario: 报无需处理
- **WHEN** 领取人对交付任务上报 `dropped`
- **THEN** 返回 `report_status_unsupported`，提示改报失败或请使用者取消，任务状态不变

### Requirement: 中枢先检查
结果单入账时，中枢 SHALL 按约定副本依次执行检查并把每条检查的结果记入账本。有检查不通过时中枢退回结果单；没有不通过但有需要人看的检查时，任务停在 `verifying` 等人；全部通过时中枢签收。检查的证据 MUST 由中枢依据约定判定，不采信结果单自称的"已通过"。

#### Scenario: 需要人看
- **WHEN** 结果单通过必填字段检查，约定还有人工确认
- **THEN** 任务停在 `verifying`，阶段为等人审阅，任务出现在看板的"等你"一列

### Requirement: 签收与退回
只有使用者本人 SHALL 能签收或退回结果单，签收人 MUST 是任务的负责人。签收使任务变为 `done`；退回 MUST 写明原因，使任务回到 `running`，领取保持有效，需要一份新的结果单才能再次进入验收。请求可指明针对的提交编号，与当前待验收的那份不一致时 MUST 返回 `stale_submission`；任务不在 `verifying` 时返回 `not_verifying`。

#### Scenario: 退回再补交再签收
- **WHEN** 使用者以"缺少截图"为由退回，领取人改好后重新提交，使用者签收
- **THEN** 任务依次为 `running`、`verifying`、`done`；`task show` 列出两份结果单，第一份为已退回并带原因，第二份为已签收

#### Scenario: 退回不写原因
- **WHEN** 使用者执行退回但没有给出原因
- **THEN** 请求被拒绝为用法错误，任务保持 `verifying`

#### Scenario: 对着旧页面签收
- **WHEN** 页面显示的是已被退回的第一份结果单，使用者在第二份已提交后点了签收
- **THEN** 返回 `stale_submission`，任务保持 `verifying`

### Requirement: 本人确认
签收时交结果单的人与签收的人是同一人，系统 SHALL 记录并在任务页与 `task show` 中显示"本人确认"。

#### Scenario: 自己交自己签
- **WHEN** 使用者自己领取、提交并签收
- **THEN** 签收记录标为本人确认，任务页显示"本人确认"

### Requirement: 签收与退回不给 agent
签收与退回 MUST NOT 出现在任何 MCP 会话的工具列表中；经中枢接口以非使用者本人的身份调用时 MUST 返回 `user_only`。

#### Scenario: 列出工具
- **WHEN** 任意方式启动的 MCP 会话列出工具
- **THEN** 列表中没有签收与退回

#### Scenario: 冒用身份调用接口
- **WHEN** 用使用者令牌但声明身份为 `claude` 调用签收接口
- **THEN** 返回 403 `user_only`，账本不新增事件

### Requirement: 取消与重试交付任务
使用者 SHALL 能直接取消任何未结束的交付任务，任务立即变为 `cancelled`，有效领取随之失效，待验收的结果单作废。`failed` 的交付任务可以手动重试，回到 `queued` 后需要重新领取。

#### Scenario: 取消进行中的交付任务
- **WHEN** 使用者取消一张 `running` 的交付任务
- **THEN** 任务立即为 `cancelled`，不出现"请求取消、等待节点确认"的中间状态

#### Scenario: 重试失败的交付任务
- **WHEN** 使用者重试一张领取人报失败的交付任务
- **THEN** 任务回到 `queued`，原领取已失效，可以重新领取
