## REMOVED Requirements

### Requirement: 巡检规则
**Reason**: 巡检由程序做（knowledge-patrol、daily-report）。
**Migration**: 定时规则照常写 `schedule.fired`，`payload` 不再有特殊的种类。
