## ADDED Requirements

### Requirement: 演示靶子与观察用的角色
`bun run demo init` SHALL 另外建：内部数据源 `demo-site`（每 1 分钟探测本机演示靶子的 `/healthz`）、外部数据源 `demo-feed`（写入者 `feed-reader`）、角色 `triage-bot`（`data_query`、`task_propose`，规则"`demo-site` 连续失败 3 次 → 分诊"）、`reviewer`（规则"交付约定 `general` → 审查"）、`feed-reader`（能读外部内容，`data_put`、`data_query`），以及约定 `triage.yaml`、`review.yaml` 和带中枢取证（指向 `demo-site`）的 `demo-fix.yaml`。`bun run demo target` 在演示端口加一的本机端口启动靶子，`bun run demo target ok|fail` 切换它回 200 还是 503；靶子只读写演示目录，拒绝默认数据目录。`bun run demo env` 输出靶子地址和 `demo-feed` 的推送命令示例，不含任何密钥明文。演示 bot 能处理只读任务。

#### Scenario: 当场演示一次故障
- **WHEN** 演示环境启动、靶子在跑，执行 `bun run demo target fail`，等 3 分钟
- **THEN** 看板出现一张由 triage-bot 的规则自动开出、标"只读"的分诊任务；再等 3 分钟没有第二张，任务页"观察"一节多了几条；执行 `bun run demo target ok` 后再过 1 分钟，任务页多一条"恢复"

#### Scenario: 靶子拒绝默认数据目录
- **WHEN** 以 `RAINDOWN_DEMO_HOME=~/raindown-home` 执行 `bun run demo target` 与 `bun run demo target fail`
- **THEN** 都以退出码 2 结束，该目录没有任何变化（沿用"拒绝默认数据目录"的判断）

#### Scenario: 当场演示取证没通过
- **WHEN** 靶子处于 fail，使用者建一张约定为 `demo-fix`、指给 aa 的任务，演示 bot 扮演 aa 交结果单并写"已恢复"
- **THEN** 任务页写"中枢自己查的结果没通过"；不勾确认签收被拒；`bun run demo target ok` 后点"再查一次"变为通过，签收成功
