## REMOVED Requirements

### Requirement: 巡检规则
**Reason**: 巡检由程序做（knowledge-patrol、daily-report）。
**Migration**: `schedules.yaml` 里 `payload.kind: supervisor_patrol` 的旧规则仍会按时写 `schedule.fired`，但没有任何后续动作；体检提示可以删除。
