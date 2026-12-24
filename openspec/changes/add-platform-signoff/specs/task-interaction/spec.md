# task-interaction

## MODIFIED Requirements

### Requirement: 交付任务的回复
使用者回复卡住的交付任务时，中枢 SHALL 在同一批里写 `task.replied` 与带 `reply_id` 的 `task.unblocked`，任务直接回到 `running`，领取不变，回复随即视为已送达；MUST NOT 重新排队或产生派工。领取人经 `task show` 看到问题与回答。只有使用者本人能回复，在 Raindown 里回复，或在已验证的平台上回答由中枢读来。领取人已经接着做了的，读来的答复 SHALL 只记在那一问上，不改变任务是否在进行。

#### Scenario: 回答交付任务的提问
- **WHEN** 交付任务的领取人带 A、B 两个选项提问，使用者回复 A
- **THEN** 账本同一批写入 `task.replied` 与 `task.unblocked`，任务回到 `running`，领取编号不变，没有 `task.requeued`，`task show` 显示问题、选项与回答，对应收件箱条目关闭

#### Scenario: 答复晚到
- **WHEN** 领取人提问后接着交了单，中枢随后从平台读到本人对那一问的答复
- **THEN** `task show` 在那一问下显示答复和来自哪个平台，没有第二次解除卡住
