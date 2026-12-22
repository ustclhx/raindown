# scheduler Specification

## Purpose
规定定时触发的配置方式与行为，包括配置校验、重启后不重复触发、错过触发的补发策略，让巡检、日报这类周期性工作由中枢按时发起，而不依赖用户记得去做。

## Requirements

### Requirement: 定时规则配置
定时规则 SHALL 写在 `config/schedules.yaml` 中，每条规则包括：id、cron 表达式、时区（默认本机时区）、所属 workspace，以及触发时写入事件的载荷。配置不合法时，中枢 MUST 拒绝加载该规则并记录错误，其余规则照常生效。

#### Scenario: 一条规则写错
- **WHEN** `schedules.yaml` 中有两条规则，其中一条的 cron 表达式不合法
- **THEN** 合法的那条照常触发，`raindown hub status` 中报告另一条的错误

### Requirement: 到点写入事件
规则到点时，中枢 SHALL 向账本写入一条 `schedule.fired` 事件，其中包含规则 id、计划时间和载荷。同一规则的同一个计划时间 MUST 只触发一次，即使中枢在这期间重启。

#### Scenario: 重启不重复触发
- **WHEN** 规则在 09:00 触发后，中枢在 09:00:30 重启
- **THEN** 账本中这条规则在 09:00 的 `schedule.fired` 只有一条

### Requirement: 错过的触发
中枢停机期间错过的触发，重启后 SHALL 只补发最近一次，并在事件中标记 `missed: true`，不逐次补发。

#### Scenario: Mac 合盖一夜
- **WHEN** 一条每小时触发的规则在中枢停机的 8 小时内错过了 8 次
- **THEN** 中枢恢复后只写入一条带 `missed: true` 的 `schedule.fired`

### Requirement: 巡检规则
`config/schedules.yaml` 中 `payload.kind = supervisor_patrol` 的规则 SHALL 在触发时唤醒对应 workspace 的 supervisor（origin `autonomous`）。`raindown init` MUST 只生成注释掉的示例，默认不启用任何巡检。

#### Scenario: 每日巡检
- **WHEN** 规则 `0 9 * * *` 在 09:00 触发
- **THEN** `schedule.fired` 落账，supervisor 被唤醒，巡检日报写入 journal 并进入每日摘要

### Requirement: 决策回看到期
中枢 SHALL 为每条 `status: approved` 的决策在回看日期当天 09:00（中枢时区）写入 `decision.review_due`，同一决策同一回看日期只写一次（以账本去重）；停机期间错过的在启动后补写，只有回看日期早于当天的才标 `missed`。修改决策的 `review_date` 会让它在新的日期重新到期。回看日期过了 14 天决策仍是 `approved` 时，另生成一条 Digest 条目提醒用户；决策被改为非 `approved` 后，对应的提醒条目自动关闭。

#### Scenario: 修改回看日期
- **WHEN** 已到期回看过的决策被用户改回 `approved` 并设了新的 `review_date`
- **THEN** 新日期到达时再次写入 `decision.review_due`

#### Scenario: 逾期兜底
- **WHEN** 回看日期过了 14 天，决策仍是 `approved`
- **THEN** 生成一条 Digest 条目提醒用户

#### Scenario: 停机错过
- **WHEN** 回看日期当天中枢停机，次日启动
- **THEN** 启动后补写 `decision.review_due`

### Requirement: 内置定时共用一个调度器
探测、定时规则、日报和数据清除 SHALL 都登记为现有调度器的内部规则（命名空间 `probe:`、`auto:`、`report:daily`、`data:purge`），用同一个中枢时钟，不另起计时器。`report:daily` 取代原来的 `inbox:digest`。停机错过的触发：探测、定时规则和清除都不补（下一次照常；清除另在启动时做一次）；日报补最近一次，日期按计划时刻算。数据源与角色文件改动后，内部规则 MUST 在官方入口写入后立即、手改后约半分钟内与文件一致；没有变化时不重新登记。

#### Scenario: 四个命名空间都登记并真实触发
- **WHEN** 中枢启动，登记了 2 个探测、1 条每日定时规则，假时钟推进一天
- **THEN** 调度器里有 `probe:demo-site`、另一个 `probe:` 规则、`auto:<角色>:<规则>`、`report:daily`、`data:purge`，各自按间隔真实触发过；调度器每秒的检查只有一个重复计时（测试统计重复计时的创建次数，不扫描源码）

#### Scenario: 手改探测间隔
- **WHEN** 使用者手改 `config/sources/demo-site.yaml`，把每 5 分钟改成每 1 分钟，假时钟推进 30 秒
- **THEN** `probe:demo-site` 改成每 1 分钟；再推进 1 分钟有一次探测

#### Scenario: 停机错过定时规则
- **WHEN** 一条每天 09:00 的定时规则，中枢在 08:00–10:00 停机
- **THEN** 启动后不补开这一天的任务，下一次在次日 09:00
