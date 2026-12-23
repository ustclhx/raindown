# post-delivery-review Specification

## Purpose

规定交付之后自动出一张只读审查任务给另一个角色：什么样的交付会触发、谁来审、审查意见算什么、不算什么，使交付多一双独立的眼睛，又不让审查意见冒充验收或合并的批准，也不会一审再审。

## Requirements

### Requirement: 什么样的交付会触发审查
写了 `on: delivered` 规则的自动化角色 SHALL 在以下条件全部满足时收到一张审查任务：一张交付任务入账了结果单；原任务不是试单、不是自动化开的；原任务的项目在规则主人的范围内；原任务固定的交付约定名在规则的 `deliverable_is.names` 里；结果单不是规则主人交的，也不是使用者本人交的；原任务不是规则主人建的。审查在结果单入账之后决定，每次判定都记 `automation.fired{ trigger: delivered }`。中枢在结果单入账后、审查判定前停机时，这份结果单不再审查（不补扫），日报照常列出这次交付。

#### Scenario: 角色交了结果单
- **WHEN** reviewer 的规则名单是 `general`，角色 aa 在 `ws/demo` 的一张 `general` 任务 T 上交了结果单
- **THEN** 开出一张指给 reviewer 的只读审查任务 R，R 的上下文指向 T，R 带"审查对象：任务 T 的这份结果单"

#### Scenario: 本人交的、规则主人交的
- **WHEN** 使用者本人在 T 上交结果单；另一张任务由 reviewer 自己领取并交了结果单
- **THEN** 两次都不开审查任务

#### Scenario: 停机时没来得及审
- **WHEN** aa 的结果单入账后中枢立即停机，审查判定还没执行；中枢启动
- **THEN** 不补开审查任务；之后 aa 重交一份结果单时照常开审查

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

### Requirement: 一张审查只审一份结果单
审查任务是自动化开的，它的结果单 MUST NOT 触发任何规则，包括约定名单含 `review` 的审查规则。一张审查任务 SHALL 只审一份结果单。原任务重交时，原任务所有没结束的旧审查 MUST 在新结果单入账的**同一个事务**里以"被取代"结束（`task.auto_closed{ reason: superseded }`，任务变为 `cancelled`），连同领取、提醒和待叫醒；这与有没有匹配的规则、谁交的结果单、规则是否还在都无关。新审查由提交后的订阅另行触发，建单前 MUST 再核这份结果单仍是最新的，停机漏掉的不补（计入每日上限；到了上限不新开，原任务页写明"这次重交没有开审查：今天的审查额度用完了"）。已经失败的旧审查在新结果单出现后 MUST NOT 能重试（`invalid_transition`）。取代时仍持有领取的角色再交结果单返回现有的 409 `claim_inactive`（`details.reason: superseded`），不写事件。审查任务的实际持有人 MUST NOT 是被审结果单的交单人（换手、放回之后也一样），违反时返回 403 `review_conflict`。

#### Scenario: 审查任务不会再触发审查
- **WHEN** 另一个角色 r2 的审查规则名单是 `review`、`general`，reviewer 在 R（约定 `review`）上交了结果单
- **THEN** 不开任何新任务

#### Scenario: 退回后重交
- **WHEN** R 还没结束时，使用者退回 T，aa 重交了一份结果单
- **THEN** 重交入账的同一个事务里 R 变为 `cancelled`，原因"被新的结果单取代"，R 的领取与提醒一并结束；订阅随后开出新的审查任务 R2，审查对象是新的那份；reviewer 再在 R 上交结果单返回 409 `claim_inactive`，账本不变

#### Scenario: 规则删了也会取代
- **WHEN** R 还没结束时，使用者删掉了 reviewer 的审查规则，然后 aa 重交
- **THEN** R 仍在同一个事务里变为 `cancelled`；不开新审查

#### Scenario: 失败的旧审查不能再试
- **WHEN** R 已经 `failed`，aa 重交了新结果单，使用者对 R 点重试
- **THEN** 返回 `invalid_transition`，R 仍是 `failed`

#### Scenario: 交单人来审自己
- **WHEN** 能领审查任务的角色 aa 设法领到审 aa 自己结果单的审查任务
- **THEN** 领取返回 403 `review_conflict`，账本不变

### Requirement: 谁来审
审查任务 SHALL 指给规则主人；规则主人没有动手类能力（写规则时已保证）。原任务带来源标记时，审查任务同样带标记，规则主人必须能读外部内容，否则这次记 `misconfigured`、不开任务。

#### Scenario: 原任务带外部内容
- **WHEN** 不能读外部内容的 reviewer 的规则匹配了一张带来源标记的任务的结果单
- **THEN** 不开审查任务，记 `automation.fired{ outcome: misconfigured }`，收件箱当天一条配置有问题的条目
