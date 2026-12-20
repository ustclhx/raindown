# delivery-tasks Specification

## Purpose

规定交付任务从建立到签收的全过程：谁能建、怎么领、怎么交结果单、缺项怎么当场退回、怎么提问和报卡住、人怎么签收或退回，使一张任务不依赖节点和模型也能走完，并留下谁领、谁交、谁签的记录。

## Requirements

### Requirement: 建交付任务
系统 SHALL 提供建交付任务的操作 `task_create`（命令行 `raindown task new`、网页表单共用同一规则），输入为项目、目标、交付约定（缺省 `general`）、负责人（缺省使用者本人），可选上下文引用、父任务、指给的角色与幂等键。能建交付任务的是使用者本人，以及开了建任务能力的角色；负责人 MUST 是使用者本人。项目必须存在（角色建任务时还必须在角色范围内，否则返回与项目不存在相同的 `unknown_workspace`），父任务必须存在、对调用者可见（看不到时返回与不存在相同的 `parent_not_found`）、属于同一项目。角色建任务时先核能力、项目和父任务，再查幂等键；读完约定、写入之前再核一次。返回的任务不含授权依据。指给的角色必须存在且能进这个项目，否则返回 `role_not_authorized`。新任务的状态为 `queued`，并固化创建时的授权依据（角色建的记 `role:<标识>`）。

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

### Requirement: 建任务防重区分种类
建任务的幂等键 SHALL 按建任务的身份隔离：使用者本人和每个角色各有自己的键空间，互不命中。角色建任务时，中枢把键存成 `role:<标识>:` 加原键，返回给角色的仍是它给的原键；`role:` 与 `supervisor:`、`task-proposal:`、`merge:` 一样是保留前缀，使用者和托管入口的请求用它开头 MUST 返回 `reserved_idempotency_key`，账本 MUST 拒绝键前缀与建任务身份不一致的 `task.created`。请求原键仍为 1–200 字符。省略键不加前缀。角色带键落账时必须恰有与事件作者相符的 `role:<标识>:` 外层前缀，去掉这一层后按原键规则校验（存储最多 230）。非角色不得用该保留前缀，原长度限制不变。写入和重建都核对。同一身份内，建交付任务与建托管任务共用键空间；同一幂等键再次提交时，已有任务与本次请求种类相同、项目相同，系统 MUST 返回已有任务且不重新读取约定文件；种类或项目不同 MUST 返回 `idempotency_conflict`，且不返回已有任务的内容。保留给中枢内部的幂等键前缀 MUST NOT 用于交付任务。

#### Scenario: 重复建交付任务
- **WHEN** 用同一个幂等键建两次交付任务，第二次之前约定文件已被删除
- **THEN** 第二次返回同一个任务，账本只有一条 `task.created`

#### Scenario: 跨种类重复
- **WHEN** 先用键 `k1` 建了交付任务，再用 `k1` 经 `task_create_managed` 建托管任务
- **THEN** 返回 `idempotency_conflict`，不返回交付任务，也不新建任务；反过来的顺序结果相同；托管任务的建法和取回规则与本变更之前相同

#### Scenario: 角色用了本人用过的键
- **WHEN** 使用者用键 `k1` 在 `ws/demo` 建了任务，开了建任务能力的角色用 `k1` 在 `ws/demo` 或别的项目建任务
- **THEN** 角色得到自己的新任务，回给它的键仍是 `k1`；使用者和角色各用 `k1` 再提交一次，都取回自己那张；删除投影重建后再各提交一次，结果相同；返回内容里都没有对方的任务

#### Scenario: 使用者用角色前缀的键
- **WHEN** 使用者经交付或托管入口用键 `role:planner:k1` 建任务，或测试夹具以 `user` 身份写一条键为 `role:planner:k1` 的 `task.created`
- **THEN** 请求返回 `reserved_idempotency_key`，写入被拒绝，没有任务被建

#### Scenario: 角色键的长度与前缀
- **WHEN** 24 字符标识的角色用 200 字符原键建任务并重试，删投影重建后再提交一次；另用 201 字符原键请求；测试夹具分别写入角色漏前缀、前缀是别的角色、非角色带 `role:` 前缀的 `task.created`
- **THEN** 24 字符角色用 200 字符原键建任务并重试，重建后仍命中同一张且返回原键；201 字符请求被拒。账本分别拒绝角色漏前缀、错角色、非角色带前缀，投影不变

### Requirement: 领取记录
领取 SHALL 是独立的记录，包含：领取编号、领取人（谁处理：使用者本人或 `role:<标识>`）、所用凭据（使用者指派时为空）、是否由使用者指派、截止时间（角色领取有，本人领取为空）、是否仍有效及结束原因。领取时任务从 `queued` 变为 `running`，记录开始时间，不增加派工次数。一张任务同时 MUST 至多有一条有效领取；任务进入 `done`、`failed`、`cancelled` 时，有效领取随之失效。领取人与凭据 MUST 成对：本人领取配本人凭据；角色领取配这个角色的凭据；由使用者转给某个角色的领取凭据为空、记为使用者指派。是否有人持有只看领取是否有效，不看凭据是否为空。角色能领看得到的、`queued` 的、没有指给别的角色的交付任务；指给别的角色的返回 `assigned_elsewhere`；同一持有人重复领时先看运行中的领取是否到期，已到期则一次写到期并返回 `claim_inactive`。已因到期卡住且尚未换手时，最近持有人再领仍是 `claim_inactive`，其他人领是 `not_claimable`。仍有效且未到期（含暂停）的返回原领取，不受原指派和凭据更换影响。没有上述情形才判待领与指派。试单只能由它指给的角色领。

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
- **WHEN** 每一轮新建一张 `queued` 任务，角色 A 与角色 B 同时领，共 20 轮
- **THEN** 每一轮恰好一个成功、一条 `task.claimed`，另一个返回 `already_claimed`；成功的一方再领返回原领取编号

#### Scenario: 同一角色两份凭据
- **WHEN** 人参与的角色 A 有两份代交凭据，用第一份领取一张普通任务后，又用第二份领同一张任务，再用第二份交结果单
- **THEN** 第二次领取返回原来的领取编号、标明没有新领取，账本不新增事件；结果单成功，记第二份凭据的编号、类别 human 和"代使用者交"，与领取凭据的类别相同；试单不允许这样换凭据（见 role-onboarding）

### Requirement: 上报必须指明领取
交付任务的每次上报（交结果单、提问、报卡住、报失败）MUST 带领取编号。系统 SHALL 先认证并确认调用者有权操作该任务，再确认领取编号属于本任务、且领取人与凭据和调用者一致；授权通过前 MUST NOT 返回字段问题、约定版本或提交是否存在等信息；任务不存在或不可见返回 `not_found`。领取编号不属于本任务返回 `claim_not_found`，属于别人返回 `not_claimant`（同一角色的另一份有效凭据不算别人）。因失败、取消、换手或到期而结束的领取，系统 MUST 在查找提交之前返回 `claim_inactive`，`details.reason` 写结束原因；只有仍有效或因签收正常结束的领取可以取回已有提交的回执。已结束的试单对角色按不存在处理（见 role-visibility），重交返回 `not_found`。角色带着已过截止时间的领取来上报时，中枢先判定到期再返回 `claim_inactive`。

#### Scenario: 失败重领后旧请求迟到
- **WHEN** 使用者报失败、重试、重新领取后，带着第一次领取编号的一次延迟的失败上报才到达
- **THEN** 返回 `claim_inactive`，新的一轮仍为 `running`；带第一次领取编号、用第一轮用过的幂等键再交同内容或不同内容的结果单，也都返回 `claim_inactive`，探知不到旧提交；新领取复用同一个键交结果单成功

#### Scenario: 冒用身份
- **WHEN** 用使用者令牌但声明身份为 `claude`，带正确的领取编号提交结果单
- **THEN** 返回 `user_only`，响应中不含字段问题，账本不新增事件；结果单字段有误、幂等键命中或未命中旧提交时，回复都相同

#### Scenario: 别的角色带别人的领取编号
- **WHEN** 角色 B 带着角色 A 的有效领取编号对同一张任务交结果单（B 也看得到这张任务）
- **THEN** 返回 `not_claimant`，响应中不含字段问题，账本不新增事件

#### Scenario: 试单交完后回执丢了
- **WHEN** 角色交了试单结果单、试单随之结束，它没收到回执，用同一个幂等键和同样内容重交，或换内容重交
- **THEN** 都返回与任务不存在相同的 `not_found`，不写事件；试单结论由使用者在角色页查看

### Requirement: 交结果单
交付任务的结果单 SHALL 经 `raindown_report` 的 `ready` 提交，包含领取编号、结论和按约定填写的字段，可带幂等键。新提交要求领取有效、任务处于 `running`，结果单 MUST 只按任务固定的约定副本校验。通过后中枢在同一次写入中记录提交与全部检查结果，任务变为 `verifying`，返回回执。试单主任务例外：同一次写入在检查之后接着写试单结束，任务不停在 `verifying`（见 role-onboarding"交了结果单试单就结束"）。

#### Scenario: 交齐
- **WHEN** 领取人提交结论和必填字段都齐全的结果单
- **THEN** 账本在同一次写入中新增 `task.submitted` 与 `task.checked`，任务变为 `verifying`；回执中必填项为通过、人工确认为需要人看并带约定里的提示

#### Scenario: 交试单
- **WHEN** 角色在试单主任务上交齐结果单
- **THEN** 同一次写入依次新增 `task.submitted`、`task.checked` 和两条试单结束，主任务不停留在 `verifying`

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
系统 SHALL 在同一次领取内按提交键识别重复提交：带幂等键时以键为准，不带时以规范化后的结果单内容为准，两类键分开记录。先按上报规则检查可见性与领取，只有仍有效或因签收正常结束的领取才进入下述查重。只有结构合法的结果单才查找已有提交。同一领取、同一提交键、内容相同的再次提交 MUST 返回同一份回执（注明是重复提交，并带当前的签收或退回决定），不写事件，无论任务此时处于 `verifying`、`running` 还是 `done`；同一提交键、内容不同 MUST 返回 `submission_conflict`。换用新的幂等键视为新提交。提交键与建任务的幂等键互不影响。已结束的试单对角色按不存在处理，重交返回 `not_found`，不查已有提交。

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
签收时，交结果单的人与签收的人是同一人，或结果单由代交凭据代签收人交上来，系统 SHALL 记录并在任务页与 `task show` 中显示"本人确认"；代交的显示"本人确认，由 agent 代交"。自动化角色交、使用者签收的，是独立签收，不标本人确认。是否本人确认 MUST 由中枢按身份推导，调用方不能指定。

#### Scenario: 自己交自己签
- **WHEN** 使用者自己领取、提交并签收
- **THEN** 签收记录标为本人确认，`task show` 与任务页都显示"本人确认"

#### Scenario: 代交后签收
- **WHEN** 人参与的角色用代交凭据（类别 human）交结果单，使用者签收
- **THEN** 签收记录标为本人确认，任务页显示"本人确认，由 agent 代交"；结果单记的类别、代交标记与代交对象三者一致

#### Scenario: 自动化角色交、使用者签
- **WHEN** 自动化角色用它的角色凭据交结果单，使用者签收
- **THEN** 签收记录不是本人确认；任务页分三行显示谁处理（角色）、谁交的（凭据，角色自己交）、谁签收（你）；结果单记类别 automated、没有代交对象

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

### Requirement: 取消与重试交付任务
只有使用者本人 SHALL 能取消或重试交付任务；其他身份在通过已有的作用域检查后返回 `user_only`，角色凭据返回 403 `forbidden`。使用者可以直接取消任何未结束的普通交付任务：任务立即变为 `cancelled`，有效领取失效，待验收的结果单作废，未关闭的卡住条目关闭。`failed` 的普通交付任务可以手动重试，回到 `queued` 后需要重新领取，新领取的编号与旧的不同。试单任务 MUST NOT 被单独取消或重试，只能经重跑试单或删除角色收尾。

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

#### Scenario: 试单不能单独取消或重试
- **WHEN** 使用者对一张未结束的试单主任务执行取消，或对一张报了失败的试单主任务执行重试
- **THEN** 都返回 `invalid_transition`，任务不变；角色页给出"重跑试单"

### Requirement: 结果单记下谁交的
结果单 SHALL 记录这一次用哪份凭据交（使用者本人，或角色的某份凭据及它是否代交）。凭据和代交对象 MUST 只由中枢的认证结果生成，请求里提供的同名字段被拒绝。角色凭据的记录 SHALL 为快照 `{id, role_id, kind, delegate}`：角色凭据快照为 `{id, role_id, kind, delegate}`。`id` 为凭据编号，`role_id` 取认证出的 `Caller.principal.id`，其余取 `Caller.credential`。领取人、结果单写入者分别须为对应快照的 `role:<role_id>`。同一角色普通提交允许换同类别凭据，试单还须编号相同。重放只核事件内的一致性。合法组合只有三种：本人用本人凭据；人参与的角色用它的代交凭据（类别 human，记"代使用者交"）；自动化角色用它的角色凭据（类别 automated）。账本 MUST 双向核对：写入者是使用者当且仅当凭据是本人凭据；写入者是某个角色当且仅当凭据快照的 `role_id` 是这个角色；类别 human、代交标记为真、代交对象为使用者三者同真同假；写入者等于有效领取的领取人；领取凭据不为空时，结果单凭据的类别等于领取凭据的类别。账本只核事件里的这些事实，重放时不读角色文件。任务页与 `task show` 对每一份结果单都显示谁交的。

#### Scenario: 代交凭据交
- **WHEN** 角色 `helper` 用代交凭据交结果单
- **THEN** 结果单记凭据编号与"代你交"；`task show` 显示"谁交的：凭据 <编号>，代你交"

#### Scenario: 冒名的凭据
- **WHEN** 测试夹具分别写入：写入者是 `role:helper`、凭据属于 `role:other`；写入者是 `role:helper`、凭据是本人凭据；写入者是 `user`、凭据是角色凭据；代交凭据却没记"代使用者交"
- **THEN** 四条都被拒绝，整批回滚，账本不变

#### Scenario: 只反转代交标记
- **WHEN** 测试夹具在一张由人参与的角色 `helper` 用代交凭据领取的任务上，写一条结果单：同一角色、领取编号正确，但凭据记成类别 automated、代交标记为假、没有代交对象；另一条只把类别写成 human、代交标记仍为假
- **THEN** 两批都整批回滚：第一条与领取凭据类别不同，第二条类别与代交标记不一致

#### Scenario: 请求里自带凭据字段
- **WHEN** 角色交结果单时在请求里写了 `credential` 或 `on_behalf_of`
- **THEN** 请求被拒绝（未知字段），不入账

#### Scenario: 换凭据后交
- **WHEN** 自动化角色 `bot` 用凭据甲领取一张普通任务，凭据甲被撤销，再签发凭据乙交结果单，使用者签收
- **THEN** 结果单记凭据乙（类别与甲相同），签收不是本人确认；任务页的三行和那份结果单的"谁交的"都显示凭据乙；`task show` 显示同样内容
