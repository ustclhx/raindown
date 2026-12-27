# inbox 增量

## ADDED Requirements

### Requirement: 没人来取的条目
带 `claim_id` 的 `task.pickup_overdue`（见 task-ledger"等它来取"）SHALL 同样生成来源为 `pick` 的条目，标题是"回答后没人来取：""退回后没人来取："或"转给它后没人来取："，后面加目标前 60 字，附任务页和角色页的链接，没有回复动作。角色重新领取、用原编号继续上报、任务离开 `running` 或又有新的一轮时 MUST 关闭。重启补偿 MUST 按 `await_pickup_seq` 判断哪条是当前轮，已关闭的不复活。

#### Scenario: 退回后没来取
- **WHEN** 使用者退回结果单，收通知的角色 15 分钟没来
- **THEN** 收件箱多一条"退回后没人来取"，链接到任务页；角色来取之后关闭；关闭前重启中枢，条目仍开着且只有一条
