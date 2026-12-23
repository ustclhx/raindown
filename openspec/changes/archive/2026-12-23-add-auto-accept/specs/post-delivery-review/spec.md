# post-delivery-review

## MODIFIED Requirements

### Requirement: 审查任务交了就结束
自动化开的审查任务（`automation.open = review` 且带审查对象）交了通过必填字段检查的结果单时，中枢 SHALL 在同一个写批次里写结果单、检查和 `task.auto_closed{ reason: review_submitted }`，任务直接 `done`，领取与结果单的结束状态为 `auto_closed`，不等使用者签收、不记签收人、不标本人确认；同一份结果单重交返回原回执。分诊任务与定时任务 MUST NOT 这样结束，它们按交付任务的规则自动完成或等使用者。审查任务 MUST NOT 记为自动完成，也不能按"退回自动完成"重开。审查任务提问、报卡住、报失败、领取到期、没人来领时，照交付任务的现有规则落到使用者这里（回答、失败后仅在原结果单仍为最新时重试、未结束时取消或换手、有叫醒计划时到时转给你）。审查规则选的交付约定 MUST NOT 带中枢取证检查器。

#### Scenario: 交了就结束
- **WHEN** reviewer 在 R 上交了一份字段齐全的结果单
- **THEN** R 为 `done`，有 `task.auto_closed`、没有 `task.accepted`；看板"等你"和收件箱的条目数都不变；R 的任务页写"审查已交，由 Raindown 自动结束，不需要你签收"

#### Scenario: 审查任务提问
- **WHEN** reviewer 领了 R 后提问
- **THEN** R 进入 `blocked`，收件箱按现有规则出现一条等你回答的条目；回答后 reviewer 交结果单，R 自动结束

#### Scenario: 分诊任务不自动结束
- **WHEN** 分诊任务用自带的分诊约定（带人工确认），triage-bot 交了字段齐全的结果单
- **THEN** 任务停在 `verifying` 等你签收

### Requirement: 审查意见不是验收，也不是合并的批准
审查任务的结果单 SHALL 只是一份任务结果。它与审查任务的自动结束 MUST NOT 改变原任务的状态、领取、结果单或签收，MUST NOT 产生签收、退回、合并批准或任何代使用者做出的决定。原任务的签收 MUST NOT 等审查：使用者随时可以签收或退回原任务，该自动完成的也照常自动完成；原任务结束后审查任务照常可做，不自动取消。原任务页显示审查的状态与意见，写明"审查意见不是签收"。

#### Scenario: 审查说可以
- **WHEN** reviewer 在 R 上交结果单，结论"没发现问题"，R 自动结束
- **THEN** T 是交付时的那个状态（要求亲自看的仍在等你验收，已自动完成的仍是自动完成）；账本里 T 的事件序列在 R 自动结束前后逐条相同，没有新的 `task.accepted`、`task.returned`、`merge_request.approved` 或任何替使用者做出的决定；正向对照：T 要求亲自看时，使用者签收 T 后出现 `task.accepted`

#### Scenario: 不等审查就签收
- **WHEN** T 要求亲自看，R 还没人领，使用者签收 T
- **THEN** 签收成功；T 的任务页写"审查还没交"；R 仍在待领
