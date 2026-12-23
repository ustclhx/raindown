# scheduler

## MODIFIED Requirements

### Requirement: 内置定时共用一个调度器
探测、定时规则、日报、数据清除和 bot 存档的核对 SHALL 都登记为现有调度器的内部规则（命名空间 `probe:`、`auto:`、`report:daily`、`data:purge`、`bots:sync`），用同一个中枢时钟，不另起计时器。`report:daily` 取代原来的 `inbox:digest`。停机错过的触发：探测、定时规则、清除和 bot 存档的核对都不补（下一次照常；清除和核对另在启动时做一次）；日报补最近一次，日期按计划时刻算。数据源与角色文件改动后，内部规则 MUST 在官方入口写入后立即、手改后约半分钟内与文件一致；没有变化时不重新登记。

#### Scenario: 四个命名空间都登记并真实触发
- **WHEN** 中枢启动，登记了 2 个探测、1 条每日定时规则，假时钟推进一天
- **THEN** 调度器里有 `probe:demo-site`、另一个 `probe:` 规则、`auto:<角色>:<规则>`、`report:daily`、`data:purge`，各自按间隔真实触发过；调度器每秒的检查只有一个重复计时（测试统计重复计时的创建次数，不扫描源码）

#### Scenario: 手改探测间隔
- **WHEN** 使用者手改 `config/sources/demo-site.yaml`，把每 5 分钟改成每 1 分钟，假时钟推进 30 秒
- **THEN** `probe:demo-site` 改成每 1 分钟；再推进 1 分钟有一次探测

#### Scenario: 停机错过定时规则
- **WHEN** 一条每天 09:00 的定时规则，中枢在 08:00–10:00 停机
- **THEN** 启动后不补开这一天的任务，下一次在次日 09:00

#### Scenario: 停机错过 bot 存档的核对
- **WHEN** 登记了一个 bot，中枢停机一小时后启动
- **THEN** 启动后核对一次，不补错过的几次；之后调度器里的 `bots:sync` 每 15 分钟触发一次
