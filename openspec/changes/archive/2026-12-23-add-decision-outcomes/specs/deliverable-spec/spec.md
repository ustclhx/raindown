## MODIFIED Requirements

### Requirement: 观察期只保存
约定 SHALL 可以写观察期天数（1–90）。观察期 MUST 只被保存和显示，不影响签收：签收后任务立即完成。任务页与 `task show` 在观察期旁 SHALL 写明"只作记录，签收后不会自动检查。要到期检查效果，请在决策里写成效目标。"（见 decision-outcomes）。

#### Scenario: 带观察期的约定
- **WHEN** 任务的约定写了观察期 7 天，使用者签收结果单
- **THEN** 任务立即变为 `done`，任务页与 `task show` 在观察期旁写明只作记录、签收后不会自动检查，要到期检查效果请在决策里写成效目标
