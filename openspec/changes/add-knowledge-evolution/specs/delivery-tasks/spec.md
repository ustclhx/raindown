# delivery-tasks Delta

## MODIFIED Requirements

### Requirement: 交结果单
交付任务的结果单 SHALL 经 `raindown_report` 的 `ready` 提交，包含领取编号、结论和按约定填写的字段，可带幂等键，可带 `knowledge`：用到的条目标识（最多 10 个）和发现的问题（最多 5 个，`wrong`、`outdated` 写明是哪一条，`missing` 写缺什么）。条目标识 MUST 是交的人看得到的，否则整份退回并写明第几项，看不到与不存在是同一句；不写 `knowledge` MUST 照常收，摘要与判重和没有这个字段时相同；写了的一并进摘要，同一个幂等键换了内容照常拒绝，说明文字先脱敏再截断。读的人看不到的条目 MUST 整条省略，不写编号和数量。新提交要求领取有效、任务处于 `running`，结果单 MUST 只按任务固定的约定副本校验。通过后中枢在同一次写入中记录提交与全部检查结果；符合自动完成条件的在同一次写入里接着写 `task.auto_accepted`，任务变为 `done`，其余变为 `verifying`；然后返回回执，写明是自动完成、正在等中枢查，还是等使用者签收。试单主任务例外：同一次写入在检查之后接着写试单结束，任务不停在 `verifying`（见 role-onboarding"交了结果单试单就结束"）。

#### Scenario: 交齐
- **WHEN** 约定带人工确认，领取人提交结论和必填字段都齐全的结果单
- **THEN** 账本在同一次写入中新增 `task.submitted` 与 `task.checked`，任务变为 `verifying`；回执中必填项为通过、人工确认为需要人看并带约定里的提示

#### Scenario: 交试单
- **WHEN** 角色在试单主任务上交齐结果单
- **THEN** 同一次写入依次新增 `task.submitted`、`task.checked` 和两条试单结束，主任务不停留在 `verifying`

#### Scenario: 交齐就完成
- **WHEN** 约定只有必填字段检查，建任务时没要求亲自看，角色交齐结果单
- **THEN** 同一次写入依次新增 `task.submitted`、`task.checked`、`task.auto_accepted`，任务为 `done`，领取结束；回执写"自动完成"并列出通过了必填项检查

#### Scenario: 没交齐
- **WHEN** 同一张任务角色漏填必填字段就交
- **THEN** 当场返回缺哪一项，不写事件，不找使用者

#### Scenario: 顺手报知识有错
- **WHEN** 角色交结果时写用到 `internal/a`、`internal/b`，并报 `internal/b` 过时、附一句说明
- **THEN** 结果单照常入账，任务页列出两条知识和这个问题；把 `internal/b` 换成它看不到的条目再交，返回与不存在相同的说明，账本没有新事件
