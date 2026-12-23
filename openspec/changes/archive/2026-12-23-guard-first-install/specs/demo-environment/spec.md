## MODIFIED Requirements

### Requirement: 重置只作用于演示目录
`bun run demo reset --yes` SHALL 删除演示目录并重新初始化。执行前 MUST 同时满足：演示标记存在、目录检查通过、演示中枢没有在运行。演示目录里有上一版的账本时，`reset`（带不带 `--yes`）和 `target` MUST 拒绝并提示另建一个演示目录，原文件不动。任一条件不满足时 MUST 不删除任何文件。不带 `--yes` 时 MUST 只打印将被删除的路径。

#### Scenario: 正常重置
- **WHEN** 演示中枢已停止，执行 `bun run demo reset --yes`
- **THEN** 演示目录回到刚初始化的状态

#### Scenario: 中枢还在运行
- **WHEN** 演示中枢运行中执行 `bun run demo reset --yes`
- **THEN** 命令报错退出，演示目录内容不变

#### Scenario: 目录没有演示标记
- **WHEN** 目标目录存在但没有演示标记时执行 `bun run demo reset --yes`
- **THEN** 命令报错退出，目录内容不变

#### Scenario: 演示目录是上一版建的
- **WHEN** 对一个上一版建的、`state/` 下有 `ledger.db` 的演示目录执行 `bun run demo reset --yes` 或 `bun run demo target fail`
- **THEN** 命令报错退出并提示另建一个演示目录，目录内容不变
