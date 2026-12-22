## ADDED Requirements

### Requirement: 只读任务与含外部内容任务的领取
领取交付任务时，中枢 SHALL 按下列顺序取第一个不满足的规则拒绝，被拒时不写账本、任务不变：
1. 任务带来源标记（含外部内容）时，只有使用者本人或能读外部内容的角色能领，否则 403 `external_task`；
2. 能读外部内容的角色只能领只读任务，否则 403 `external_reader_limit`；
3. 只读任务只能由使用者本人或没有动手类能力的角色领，否则 403 `readonly_task`。
同样的规则 MUST 适用于把任务转给某个角色（换手的 `reassign` 目标）、试单之外的每一种领取方式，以及批准建议时选的执行人。角色仍然看得到这些任务（看得到但领不了，所以不用"不存在"的结果）。

#### Scenario: 能建任务的角色领只读任务
- **WHEN** 开了 `task_create` 的角色 dev 领一张自动化开的分诊任务
- **THEN** 返回 403 `readonly_task`，账本序号不变；没开动手类能力的角色 triage-bot 领同一张成功

#### Scenario: 能读外部内容的角色领普通任务
- **WHEN** 能读外部内容的角色 feed-reader 领一张使用者建的普通任务
- **THEN** 返回 403 `external_reader_limit`

#### Scenario: 普通角色领含外部内容的任务
- **WHEN** 不能读外部内容的角色 triage-bot 领一张由 demo-feed 越线开出、带来源标记的分诊任务
- **THEN** 返回 403 `external_task`（三条规则同时不满足时也是这个码）；使用者把这张任务转给 triage-bot 同样被拒

### Requirement: 结果单带上来源标记
交结果单时，中枢 SHALL 按 provenance 的规则计算这份结果单的来源标记并写进 `task.submitted`；调用方不能提供这个字段，夹带时请求按格式错误被拒。只读任务的结果单与普通任务一样等使用者签收。

#### Scenario: 夹带来源标记
- **WHEN** 角色交结果单时请求体里带 `provenance`
- **THEN** 按请求格式错误被拒，账本序号不变；去掉后成功，事件上的标记由中枢算出
