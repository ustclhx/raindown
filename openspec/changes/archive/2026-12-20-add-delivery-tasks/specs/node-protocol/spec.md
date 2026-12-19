# Spec Delta

## ADDED Requirements

### Requirement: 节点只领托管任务
中枢分配给节点的任务 MUST 只来自排队中的托管任务；交付任务 MUST NOT 被分配给任何节点，不论节点具备什么能力。只有交付任务在排队时，节点的领取请求在等待结束后返回空结果，交付任务保持 `queued`。托管任务的领取、续约、提交与租约过期行为保持不变。

#### Scenario: 队列里只有交付任务
- **WHEN** 队列中只有一张交付任务，一个能力齐全的节点请求领取
- **THEN** 请求在等待结束后返回空结果，交付任务仍为 `queued`，账本没有 `task.started`

#### Scenario: 两种任务混在队列里
- **WHEN** 队列中先有一张交付任务、后有一张 `executor:fake` 的托管任务，`executor:fake` 节点请求领取
- **THEN** 节点领到托管任务并能把它跑到 `done`，交付任务仍为 `queued`
