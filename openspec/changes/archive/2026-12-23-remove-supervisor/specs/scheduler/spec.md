## REMOVED Requirements

### Requirement: 定时规则配置
**Reason**: `config/schedules.yaml` 里的规则只有主管巡检在响应；主管删除后，写了也不会有任何动作。
**Migration**: 定时开任务用角色的自动化规则（见 automation-rules）。`raindown init` 不再生成 `schedules.yaml`，手工留着的这个文件不会被读取。

### Requirement: 到点写入事件
**Reason**: `schedule.fired` 只由 `config/schedules.yaml` 的规则写入，随它一起删除。
**Migration**: 中枢自己的定时见"内置定时共用一个调度器"。

### Requirement: 错过的触发
**Reason**: 只约束 `config/schedules.yaml` 的规则。
**Migration**: 各项内置定时停机错过后补不补，见"内置定时共用一个调度器"。

### Requirement: 巡检规则
**Reason**: 巡检由程序做（knowledge-patrol、daily-report）。
**Migration**: 不需要配置。

### Requirement: 决策回看到期
**Reason**: 到期后只有主管会回看；新格式的决策没有回看日期。
**Migration**: 决策的成效看成效页与日报。
