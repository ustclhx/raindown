# 升级前的账本：没有接手、等它来取和重发号（测试夹具）

`ledger.db` 是用上一版代码（提交 aeebd35b，add-bot-connect 之前）的 `openLedger` 与当时的测试夹具真实写出来的，
之后原样固化，不要手改。那一版领取结束原因没有 `reclaimed`，`tasks` 没有 `await_pickup_seq`，没有 `claim_reports` 表。
内容全是虚构的，起点是 2026-12-21T02:00:00Z。

- `t-wait`：带叫醒计划、没人来领，仍待领；`t-held`：aa 正在做；`t-handed`：转给了 bb；
- `t-expired`：aa 提问，回答后把剩余时间用完，领取到期；`t-answered`：回答过，仍在做；`t-asking`：在等回答；
- `t-verifying`：等签收；`t-returned`：退回过，仍在做；`t-failed`：报了失败；`t-done`：签收了；
- `t-trial`、`t-decoy`：一轮试单，领了、看了主任务，还没交；
- `t-reviewed`：交了、退回、又交了一份；`t-review-done`：审查它的任务，交了就结束；`t-review-old`：另一张审查，在它重新交之后被取代；
- `t-reopened`：自动完成后被退回，重新指给 aa，待领；
- `t-trial-pass`、`t-trial-fail`、`t-trial-gone`（各带一张 `t-decoy-…`）：有结论的试单，依次是通过、不通过、被取代。

`ledger-connect-upgrade.test.ts` 用它验证升级后原有事件和投影不变、旧任务能接手，以及升级中途强行停掉。
