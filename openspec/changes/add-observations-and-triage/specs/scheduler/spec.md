## ADDED Requirements

### Requirement: 内置定时共用一个调度器
探测、定时规则、日报和数据清除 SHALL 都登记为现有调度器的内部规则（命名空间 `probe:`、`auto:`、`report:daily`、`data:purge`），用同一个中枢时钟，不另起计时器。`report:daily` 取代原来的 `inbox:digest`。错过的触发沿用现有语义：只补最近一次；探测错过的不补（下一次照常），定时规则补最近一次但计入当天上限。数据源与角色文件改动后，内部规则 MUST 在官方入口写入后立即、手改后 30 秒内与文件一致；没有变化时不重新登记。

#### Scenario: 只有一个调度器
- **WHEN** 中枢启动，登记了 2 个探测、1 条每日定时规则
- **THEN** 调度器的内部规则清单里恰好有 `probe:demo-site`、`probe:<另一个>`、`auto:<角色>:<规则>`、`report:daily`、`data:purge`；代码里除现有的定时扫描和备份外没有新的计时器（守卫测试按文件搜 `setInterval`、`setTimeout` 的新增调用）

#### Scenario: 手改探测间隔
- **WHEN** 使用者手改 `config/sources/demo-site.yaml`，把每 5 分钟改成每 1 分钟，假时钟推进 30 秒
- **THEN** `probe:demo-site` 改成每 1 分钟；再推进 1 分钟有一次探测
