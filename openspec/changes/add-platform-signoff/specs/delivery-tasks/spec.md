# delivery-tasks

## MODIFIED Requirements

### Requirement: 提问、报卡住与报失败
交付任务的领取人 SHALL 经同一个 `raindown_report` 提问、报卡住或报失败，状态由中枢直接推进：提问使任务变为 `blocked(question)`，报卡住使任务变为 `blocked(other)` 并记录缺少的前提与已尝试的办法，报失败使任务以 `failed` 结束。这些上报在任务 `running` 时接受；因提问或报卡住而 `blocked` 时，持有人再上报（含交结果单）SHALL 视为它接着做了，先回到 `running` 再处理，MUST NOT 算作使用者回答过；上报被拒收时任务仍 `blocked`。试单和领取到期的不适用。`progress` 与 `dropped` 对交付任务 MUST 返回 `report_status_unsupported`。

#### Scenario: 提问后得到回答
- **WHEN** 领取人提问"标题用哪个"并给出 A、B 两个选项，使用者经收件箱回答 A
- **THEN** 任务先变为 `blocked(question)`，收件箱出现带选项的条目；回答后任务变为 `running`、条目关闭、领取仍有效，`task show` 中可以看到问题与回答

#### Scenario: 报无需处理
- **WHEN** 领取人对交付任务上报 `dropped` 或 `progress`
- **THEN** 返回 `report_status_unsupported`，提示改报失败或请使用者取消，任务状态不变

#### Scenario: 没等回答就交单
- **WHEN** 领取人提问后没等 Raindown 里的回答就交齐了结果单，检查都通过
- **THEN** 结果单入账，按任务原来的规则自动完成或等本人签收；提问的收件箱条目关闭，任务详情写明没等到回答就接着做了

#### Scenario: 卡住时上报被拒收
- **WHEN** 任务卡住时领取人交的结果单缺必填项
- **THEN** 照常拒收，任务仍是 `blocked`，提问仍在等回答

#### Scenario: 卡住时原样重发
- **WHEN** 任务卡住时，领取人因网络原因重发同一条提问，或重发一份以前交过的结果单
- **THEN** 返回原来的序号或回执，任务仍是 `blocked`，账本不变

### Requirement: 签收与退回
只有使用者本人 SHALL 能签收或退回结果单，在 Raindown 里操作，或在启用了的平台上回答签收题（见 platform-signoff）；签收人 MUST 是任务的负责人。签收与退回 MUST 指明针对的提交编号（命令行、网页、接口都一样），与当前待验收的那份不一致时返回 `stale_submission`；任务不在 `verifying` 时返回 `not_verifying`（退回自动完成的任务、撤回平台签收除外）。签收使任务变为 `done`；退回待验收的结果单 MUST 写明原因，使任务回到 `running`，领取保持有效，需要一份新的结果单才能再次进入验收。

#### Scenario: 退回再补交再签收
- **WHEN** 任务要使用者亲自看，使用者以"缺少截图"为由退回，领取人改好后重新提交，使用者签收
- **THEN** 任务依次为 `running`、`verifying`、`done`；`task show` 列出两份结果单，第一份为已退回并带原因和退回人，第二份为已签收并带签收人

#### Scenario: 退回不写原因
- **WHEN** 使用者执行退回时没有给出原因，或原因只有空格
- **THEN** 请求被拒绝为用法错误（命令行退出码 2），任务保持 `verifying`

#### Scenario: 不带提交编号
- **WHEN** 使用者执行 `raindown task accept <id>` 或 `raindown task return <id> <原因>` 但没有给提交编号
- **THEN** 请求被拒绝为用法错误，任务保持 `verifying`

#### Scenario: 对着旧编号签收或退回
- **WHEN** 第一份结果单已被退回、第二份已提交，使用者用第一份的编号签收或退回
- **THEN** 签收与退回都返回 `stale_submission`，任务保持 `verifying`（这张任务要使用者亲自看），第二份仍待验收，账本不新增事件

### Requirement: 自动完成可以退回
使用者本人 SHALL 能把自动完成的任务一键退回并写原因，任务回到待领、指给最后交这一版的角色，由它重新领取接着做。退回 MUST 指明当前这份结果单的编号，换了版或已被退回时返回 `stale_submission`，不写事件。最后交的是本人、那个角色已不在、进不了这个项目或已不能领这张任务时，MUST 不指给任何人并写明原因。同一故障组已有另一张没结束的任务时返回 `group_busy` 并指向那一张。本人在 Raindown 里签收过的、试单和自动审查 MUST NOT 这样退回；从平台认来的签收可以同样撤回。

#### Scenario: 事后发现不对
- **WHEN** 本人对一张昨天自动完成的任务点退回并写了原因
- **THEN** 任务重新打开，原来的角色看得到原因、能领取并能再交一版，之前那一版标为已退回、保留在历史里

#### Scenario: 同时退回两次
- **WHEN** 两个窗口同时对同一份自动完成的结果单退回；另有一次在角色交了新版之后用旧编号退回
- **THEN** 只有一次成功，其余返回 `stale_submission`，账本只多一条退回

#### Scenario: 原来的角色不在了
- **WHEN** 分别：交这一版的角色已删除；它的项目范围里已没有这个项目；这一版是本人自己交的，本人退回
- **THEN** 任务都回到待领、没有指给任何人，返回里写明原因，没有叫醒任何角色

#### Scenario: 同一故障已有新任务
- **WHEN** 分诊任务自动完成后同一故障又开了一张、还没结束，本人退回先前那张
- **THEN** 返回 `group_busy` 并写明正在处理的那张，先前那张仍是自动完成

#### Scenario: 不能这样退回的
- **WHEN** 本人对自己在 Raindown 里签收过的任务、结束了的试单、自动结束的审查任务执行退回
- **THEN** 返回 `not_verifying`，不写事件

#### Scenario: 角色不能退回
- **WHEN** 角色凭据或以 agent 身份启动的会话退回自动完成的任务
- **THEN** 被拒绝，不写事件
