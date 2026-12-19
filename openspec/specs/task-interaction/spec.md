# task-interaction Specification

## Purpose
规定用户（以及以后的 supervisor）怎样答复卡住的任务，以及答复怎样送达正在执行的 worker。这是"卡住 → 推送 → 回复 → 继续"闭环的执行侧。

## Requirements

### Requirement: 回复卡住的任务
系统 SHALL 提供 `task_reply` 操作。输入为任务 id，加上以下三者之一：回复文字、`approve`、`deny`（可以附带理由）。只有 `blocked` 状态的任务可以回复，对其他状态的任务回复返回 `not_blocked`。回复写入 `task.replied` 事件，记录回复者。

#### Scenario: 对运行中的任务回复
- **WHEN** 对一个 `running` 状态的任务执行 `raindown task reply <id> 好的`
- **THEN** 返回 `not_blocked`，账本不新增任何事件

### Requirement: 送达与恢复
托管任务的回复 SHALL 由节点在下一次续约时取得，交给执行器处理。执行器确认送达后，节点上报 `task.unblocked`，任务回到 `running`。如果节点已经不再持有该托管任务（例如任务以 `blocked(question)` 结束了执行，或节点掉线），中枢 MUST 把任务重新排队，并把回复附在合同上，由下一次执行带上。交付任务的回复不经节点、不重新排队，见"交付任务的回复"。

#### Scenario: 交互式任务的回复
- **WHEN** 用户回复一个由节点持有的 `blocked(question)` codex-orca 任务
- **THEN** 回复在下一次续约时送进终端，账本依次记录 `task.replied` 与 `task.unblocked`

#### Scenario: 无头任务的回复
- **WHEN** 用户回复一个已经结束执行的 `blocked(question)` codex-exec 任务
- **THEN** 任务重新排队，下一次执行时以该会话 id 和回复恢复

### Requirement: 审批答复不能用于提问
对 `blocked(question)` 的任务只接受文字回复，对 `blocked(awaiting_approval)` 的任务接受 `approve`、`deny` 或文字。不匹配时 MUST 返回 `reply_kind_mismatch`。

#### Scenario: 对提问点了批准
- **WHEN** 对一个 `blocked(question)` 的任务执行 `raindown task reply <id> --approve`
- **THEN** 返回 `reply_kind_mismatch`

### Requirement: 交付任务的回复
使用者回复卡住的交付任务时，中枢 SHALL 在同一批里写 `task.replied` 与带 `reply_id` 的 `task.unblocked`，任务直接回到 `running`，领取不变，回复随即视为已送达；MUST NOT 重新排队或产生派工。领取人经 `task show` 看到问题与回答。只有使用者本人能回复。

#### Scenario: 回答交付任务的提问
- **WHEN** 交付任务的领取人带 A、B 两个选项提问，使用者回复 A
- **THEN** 账本同一批写入 `task.replied` 与 `task.unblocked`，任务回到 `running`，领取编号不变，没有 `task.requeued`，`task show` 显示问题、选项与回答，对应收件箱条目关闭
