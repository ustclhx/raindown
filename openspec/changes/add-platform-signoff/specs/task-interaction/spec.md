## MODIFIED Requirements

### Requirement: 回复卡住的任务
系统 SHALL 提供 `task_reply` 操作。输入为任务 id、所答那一问的序号（最近一条 `task.blocked` 的序号，必填），加上以下三者之一：回复文字、`approve`、`deny`（可以附带理由）。只有 `blocked` 状态的任务可以回复，对其他状态的任务回复返回 `not_blocked`。序号不是现在这一问的，MUST 在解释选项、写回复之前返回 `stale_question`，并给出现在这一问（带外部标记的只说到任务页看）；网页、收件箱、接口、命令行都一样，网页保留使用者已写的字。回复写入 `task.replied` 事件，记录回复者。

#### Scenario: 对运行中的任务回复
- **WHEN** 对一个 `running` 状态的任务执行 `raindown task reply <id> 好的 --block-seq <序号>`
- **THEN** 返回 `not_blocked`，账本不新增任何事件

#### Scenario: 回答时它又问了新的问题
- **WHEN** 使用者打开第一问的页面，bot 随后又问了第二问，使用者提交对第一问的回答
- **THEN** 回答不发出去，账本不新增任何事件；页面说明它又问了新的问题并显示第二问，写好的字还在
