# delivery-tasks Specification

## Purpose

规定交付任务从建立到签收的全过程：谁能建、怎么领、怎么交结果单、缺项怎么当场退回、怎么提问和报卡住、人怎么签收或退回，使一张任务不依赖节点和模型也能走完，并留下谁领、谁交、谁签的记录。

## Requirements

### Requirement: 建交付任务
系统 SHALL 提供建交付任务的操作 `task_create`（命令行 `raindown task new`、网页表单共用同一规则），输入为项目、目标、交付约定（缺省 `general`）、负责人（缺省使用者本人），可选上下文引用、父任务与幂等键。本版本中只有使用者本人能建交付任务，负责人 MUST 是使用者本人。项目必须存在，父任务必须存在且属于同一项目。新任务的状态为 `queued`，并固化创建时的授权依据。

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

### Requirement: 建任务防重区分种类
建交付任务与建托管任务共用幂等键的命名空间。同一幂等键再次提交时，已有任务与本次请求种类相同、项目相同，系统 MUST 返回已有任务且不重新读取约定文件；种类或项目不同 MUST 返回 `idempotency_conflict`，且不返回已有任务的内容。保留给中枢内部的幂等键前缀 MUST NOT 用于交付任务。

#### Scenario: 重复建交付任务
- **WHEN** 用同一个幂等键建两次交付任务，第二次之前约定文件已被删除
- **THEN** 第二次返回同一个任务，账本只有一条 `task.created`

#### Scenario: 跨种类重复
- **WHEN** 先用键 `k1` 建了交付任务，再用 `k1` 经 `task_create_managed` 建托管任务
- **THEN** 返回 `idempotency_conflict`，不返回交付任务，也不新建任务；反过来的顺序结果相同

### Requirement: 领取记录
领取 SHALL 是独立的记录，包含：领取编号、领取人、所用凭据、截止时间（本版本为空）、是否仍有效。领取时任务从 `queued` 变为 `running`，记录开始时间，不增加派工次数。一张任务同时 MUST 至多有一条有效领取；任务进入 `done`、`failed`、`cancelled` 时，有效领取随之失效。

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

### Requirement: 上报必须指明领取
交付任务的每次上报（交结果单、提问、报卡住、报失败）MUST 带领取编号。系统 SHALL 先认证并确认调用者有权操作该任务，再确认领取编号属于本任务、且领取人与凭据和调用者一致；授权通过前 MUST NOT 返回字段问题、约定版本或提交是否存在等信息；任务不存在或不可见返回 `not_found`。领取编号不属于本任务返回 `claim_not_found`，属于别人返回 `not_claimant`。因失败、取消（以及将来的接管、撤销）而结束的领取，系统 MUST 在查找提交之前返回 `claim_inactive`；只有仍有效或因签收正常结束的领取可以取回已有提交的回执。

#### Scenario: 失败重领后旧请求迟到
- **WHEN** 使用者报失败、重试、重新领取后，带着第一次领取编号的一次延迟的失败上报才到达
- **THEN** 返回 `claim_inactive`，新的一轮仍为 `running`；带第一次领取编号、用第一轮用过的幂等键再交同内容或不同内容的结果单，也都返回 `claim_inactive`，探知不到旧提交；新领取复用同一个键交结果单成功

#### Scenario: 冒用身份
- **WHEN** 用使用者令牌但声明身份为 `claude`，带正确的领取编号提交结果单
- **THEN** 返回 `user_only`，响应中不含字段问题，账本不新增事件；结果单字段有误、幂等键命中或未命中旧提交时，回复都相同

### Requirement: 交结果单
交付任务的结果单 SHALL 经 `raindown_report` 的 `ready` 提交，包含领取编号、结论和按约定填写的字段，可带幂等键。新提交要求领取有效、任务处于 `running`，结果单 MUST 只按任务固定的约定副本校验。通过后中枢在同一次写入中记录提交与全部检查结果，任务变为 `verifying`，返回回执。

#### Scenario: 交齐
- **WHEN** 领取人提交结论和必填字段都齐全的结果单
- **THEN** 账本在同一次写入中新增 `task.submitted` 与 `task.checked`，任务变为 `verifying`；回执中必填项为通过、人工确认为需要人看并带约定里的提示

### Requirement: 缺项当场拒收
结果单缺少必填字段、含有约定中没有的字段、字段值类型不符、超出长度、不在选项内、超出数值范围、证据写法不合法，或结构化的值里疑似含密钥时，系统 MUST 当场拒收，返回 `submission_rejected`，把结构问题与必填问题按字段去重后一次逐条列出每个问题所在的字段、字段名称与问题说明；疑似密钥的问题标为 `secret_suspected`，其值不回显。有结构问题的结果单 MUST NOT 用来查找已有提交。结果单整体按规范 JSON 的 UTF-8 字节数不超过 128 KiB，字段各自合法时整体仍可能超限并被拒收。被拒收的结果单 MUST NOT 写入账本，任务状态不变，领取人可以立刻补齐重交。

#### Scenario: 缺两项
- **WHEN** 约定要求 `output` 与 `link` 必填，结果单两项都没填
- **THEN** 返回 `submission_rejected`，问题列表有两条，分别指出 `output` 与 `link` 缺失；任务仍为 `running`，账本最大序号不变

#### Scenario: 补齐后用原键重交
- **WHEN** 领取人带幂等键 `k1` 被拒收后，补齐两项仍用 `k1` 再次提交
- **THEN** 提交成功，任务变为 `verifying`（被拒收的那次没有占用 `k1`）

#### Scenario: 证据里有密钥
- **WHEN** 结果单的证据写成一个带访问令牌的网址
- **THEN** 返回 `submission_rejected`，问题的代码为 `secret_suspected`、指出该证据，响应中不出现该网址

#### Scenario: 一单多种问题
- **WHEN** 一份结果单同时夹带约定里没有的字段、漏填必填项、证据疑似含密钥，且幂等键与上一份已退回的提交相同
- **THEN** 返回 `submission_rejected`，三类问题在一次回复中列全，不返回旧提交的回执，账本不新增事件

### Requirement: 重复提交与冲突
系统 SHALL 在同一次领取内按提交键识别重复提交：带幂等键时以键为准，不带时以规范化后的结果单内容为准，两类键分开记录。只有结构合法的结果单才查找已有提交。同一领取、同一提交键、内容相同的再次提交 MUST 返回同一份回执（注明是重复提交，并带当前的签收或退回决定），不写事件，无论任务此时处于 `verifying`、`running` 还是 `done`；同一提交键、内容不同 MUST 返回 `submission_conflict`。换用新的幂等键视为新提交。提交键与建任务的幂等键互不影响。

#### Scenario: 网络重试
- **WHEN** 领取人用同一个幂等键把同一份结果单提交两次，第二次分别发生在任务 `verifying` 时和签收之后
- **THEN** 每次都返回同一个提交编号并标明是重复提交，序号为空，签收之后的那次带着签收决定；账本只有一条 `task.submitted`

#### Scenario: 同键不同内容
- **WHEN** 领取人用同一个幂等键提交了两份结论不同的结果单（串行或同时）
- **THEN** 只有一份成功，另一份返回 `submission_conflict`

#### Scenario: 被退回后原样重交
- **WHEN** 一份不带幂等键的结果单被退回后，领取人不改内容、仍不带幂等键再次提交
- **THEN** 返回那份已退回的回执，回执中写明退回原因，任务保持 `running`

#### Scenario: 换键原样再送审
- **WHEN** 一份结果单被退回后，领取人不改内容、带一个新的幂等键再次提交
- **THEN** 作为新提交入账，任务变为 `verifying`

#### Scenario: 不同任务使用相同的键
- **WHEN** 两张交付任务的结果单使用了相同的幂等键，且与某张任务的建任务幂等键相同
- **THEN** 两次提交各自成功，互不冲突

### Requirement: 提问、报卡住与报失败
交付任务的领取人 SHALL 经同一个 `raindown_report` 提问、报卡住或报失败，状态由中枢直接推进：提问使任务变为 `blocked(question)`，报卡住使任务变为 `blocked(other)` 并记录缺少的前提与已尝试的办法，报失败使任务以 `failed` 结束。这些上报只在任务 `running` 时接受。`progress` 与 `dropped` 对交付任务 MUST 返回 `report_status_unsupported`。

#### Scenario: 提问后得到回答
- **WHEN** 领取人提问"标题用哪个"并给出 A、B 两个选项，使用者经收件箱回答 A
- **THEN** 任务先变为 `blocked(question)`，收件箱出现带选项的条目；回答后任务变为 `running`、条目关闭、领取仍有效，`task show` 中可以看到问题与回答

#### Scenario: 报无需处理
- **WHEN** 领取人对交付任务上报 `dropped` 或 `progress`
- **THEN** 返回 `report_status_unsupported`，提示改报失败或请使用者取消，任务状态不变

### Requirement: 结果单等人验收
结果单入账后，中枢 SHALL 按约定副本执行检查并记入账本。本版本的验收检查只有人工确认，因此任务 MUST 停在 `verifying` 等使用者签收或退回，中枢不自动签收或退回。

#### Scenario: 需要人看
- **WHEN** 结果单通过必填项检查并入账
- **THEN** 任务停在 `verifying`，阶段为等人审阅，任务出现在看板的"等你"一列

### Requirement: 签收与退回
只有使用者本人 SHALL 能签收或退回结果单，签收人 MUST 是任务的负责人。签收与退回 MUST 指明针对的提交编号（命令行、网页、接口都一样），与当前待验收的那份不一致时返回 `stale_submission`；任务不在 `verifying` 时返回 `not_verifying`。签收使任务变为 `done`；退回 MUST 写明原因，使任务回到 `running`，领取保持有效，需要一份新的结果单才能再次进入验收。

#### Scenario: 退回再补交再签收
- **WHEN** 使用者以"缺少截图"为由退回，领取人改好后重新提交，使用者签收
- **THEN** 任务依次为 `running`、`verifying`、`done`；`task show` 列出两份结果单，第一份为已退回并带原因和退回人，第二份为已签收并带签收人

#### Scenario: 退回不写原因
- **WHEN** 使用者执行退回时没有给出原因，或原因只有空格
- **THEN** 请求被拒绝为用法错误（命令行退出码 2），任务保持 `verifying`

#### Scenario: 不带提交编号
- **WHEN** 使用者执行 `raindown task accept <id>` 或 `raindown task return <id> <原因>` 但没有给提交编号
- **THEN** 请求被拒绝为用法错误，任务保持 `verifying`

#### Scenario: 对着旧编号签收或退回
- **WHEN** 第一份结果单已被退回、第二份已提交，使用者用第一份的编号签收或退回
- **THEN** 签收与退回都返回 `stale_submission`，任务保持 `verifying`，第二份仍待验收，账本不新增事件

### Requirement: 本人确认
签收时交结果单的人与签收的人是同一人，系统 SHALL 记录并在任务页与 `task show` 中显示"本人确认"。是否本人确认 MUST 由中枢按身份推导，调用方不能指定。

#### Scenario: 自己交自己签
- **WHEN** 使用者自己领取、提交并签收
- **THEN** 签收记录标为本人确认，`task show` 与任务页都显示"本人确认"

### Requirement: 签收与退回不给 agent
签收与退回 MUST NOT 出现在任何 MCP 会话的工具列表中，按名调用 MUST 返回 `unknown_tool`；经中枢接口以非使用者本人的身份调用时 MUST 返回 403 `user_only`。

#### Scenario: 列出工具
- **WHEN** 未绑定、唤醒绑定、任务绑定三种 MCP 会话分别列出工具并按名调用 `task_accept`
- **THEN** 列表中都没有签收与退回，按名调用返回 `unknown_tool`

#### Scenario: 冒用身份调用接口
- **WHEN** 用使用者令牌但声明身份为 `claude` 调用签收或退回接口
- **THEN** 返回 403 `user_only`，账本不新增事件

### Requirement: 取消与重试交付任务
只有使用者本人 SHALL 能取消或重试交付任务；其他身份在通过已有的作用域检查后返回 `user_only`。使用者可以直接取消任何未结束的交付任务：任务立即变为 `cancelled`，有效领取失效，待验收的结果单作废，未关闭的卡住条目关闭。`failed` 的交付任务可以手动重试，回到 `queued` 后需要重新领取，新领取的编号与旧的不同。

#### Scenario: 取消进行中的交付任务
- **WHEN** 使用者取消一张 `running` 的交付任务
- **THEN** 任务立即为 `cancelled`，领取失效，不出现"请求取消、等待节点确认"的中间状态

#### Scenario: 取消等验收的交付任务
- **WHEN** 使用者取消一张 `verifying` 的交付任务
- **THEN** 任务为 `cancelled`，那份结果单显示为已作废

#### Scenario: agent 取消交付任务
- **WHEN** 以 `--actor claude` 启动的 MCP 会话调用 `task_cancel` 取消交付任务
- **THEN** 返回 `user_only`，任务状态不变

#### Scenario: 重试失败的交付任务
- **WHEN** 使用者重试一张领取人报失败的交付任务，再重新领取
- **THEN** 任务回到 `queued` 后变为 `running`，新领取编号与旧的不同，旧领取已失效；带旧领取编号的交结果、提问、报卡住、报失败都返回 `claim_inactive`
