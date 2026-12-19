# node-protocol Specification

## Purpose
规定执行节点与中枢之间的协议，以及执行器插件的接口。节点主动拉取任务，以便日后中枢迁到服务器、节点留在 NAT 之后时协议保持不变，并且可以用其他语言重写节点。

## Requirements

### Requirement: 节点注册
节点启动时 SHALL 向中枢注册，提交节点 id、主机名、版本，以及能力列表（例如 `executor:codex-orca`、`repo:/Users/hxlee/workspace/product-res`、`browser`）。中枢 SHALL 记录节点最近一次的活动时间，并通过 `raindown node list` 展示。

#### Scenario: 查看节点
- **WHEN** 本机节点启动后，用户运行 `raindown node list`
- **THEN** 输出包含该节点的 id、能力和最近一次的活动时间

### Requirement: 按能力领取租约
节点 SHALL 通过 long-poll 请求领取任务（等待时间可配置，默认 30 秒）。中枢 MUST 只把"所需能力是该节点能力子集"的 `queued` 任务分配给该节点，按创建时间先后分配。分配时任务变为 `running`，并附带一个有期限的租约（默认 60 秒）。没有可领取的任务时，请求在等待时间到达后返回空结果。

#### Scenario: 能力不匹配
- **WHEN** 队列中只有一个需要 `executor:codex-orca` 的任务，而请求领取的节点只有 `executor:fake`
- **THEN** 该节点的领取请求在等待结束后返回空结果，任务保持 `queued`

#### Scenario: 同一任务不会被分配两次
- **WHEN** 两个具备相同能力的节点同时请求领取，而队列中只有一个任务
- **THEN** 只有一个节点得到该任务

### Requirement: 续约与活动上报
持有租约的节点 SHALL 在租约到期前续约，并可以同时上报活动事件（输出片段、心跳、状态提示）。中枢在续约响应中 MUST 告知该任务是否已被取消。

#### Scenario: 续约时得知取消
- **WHEN** 任务被取消后，节点发起续约
- **THEN** 续约响应中标明已取消，节点随后提交 `cancelled`

### Requirement: 提交结束
节点 SHALL 以 `done`、`failed` 或 `blocked` 结束一次租约，并附带结果或原因。`blocked` 必须附带原因类别（例如 `awaiting_approval`、`question`、`no_progress`、`crashed`）与说明。只有持有当前租约的节点 MUST 才能提交，其他节点的提交一律被拒绝。

#### Scenario: 过期租约的迟到提交
- **WHEN** 租约已过期并被处理后，原节点才提交 `done`
- **THEN** 提交被拒绝，错误码为 `lease_expired`，任务状态不变

### Requirement: 租约过期处理
租约过期未续约时，中枢 SHALL 根据任务合同决定处理方式：
- 允许重试且未超过最大尝试次数：回到 `queued`，尝试次数加一；
- 否则：变为 `blocked`，原因 `node_lost`。

由于执行器可能已经产生副作用，合同默认不允许重试。

#### Scenario: 节点掉线
- **WHEN** 一个默认合同的任务在执行中，节点进程被杀死，租约到期
- **THEN** 任务变为 `blocked`，原因为 `node_lost`，账本记录 `task.lease_expired`

### Requirement: 睡眠不误判掉线
中枢检测到本机从睡眠中恢复（墙钟前进明显超过单调时钟）时，SHALL 把所有活动租约的到期时间顺延一个租约周期，并记录 `hub.resumed` 事件。节点从睡眠中恢复后 MUST 立即续约。

#### Scenario: 合盖一小时后打开
- **WHEN** 一个任务正在执行时 Mac 睡眠一小时，之后被唤醒
- **THEN** 任务保持 `running`，不会因为租约过期而变为 `blocked`；账本中有一条带睡眠时长的 `hub.resumed` 事件

### Requirement: 执行器插件接口
节点 SHALL 通过插件接口调用执行器：插件声明自己的类型和所需能力，接收任务合同与工作目录，返回活动事件流与最终结果，并支持被取消。本变更提供一个仅用于测试的 `fake` 执行器，按合同中的指令模拟成功、失败、卡住和长时间运行；它 MUST NOT 执行任何外部命令。

#### Scenario: fake 执行器模拟卡住
- **WHEN** 一个合同指示 fake 执行器以 `question` 卡住的任务被领取执行
- **THEN** 任务变为 `blocked`，原因为 `question`，账本中能看到 fake 执行器上报的说明

### Requirement: 续约携带待送达的回复
续约响应 SHALL 在 `cancel_requested` 之外，带上该任务待送达的回复（如有）。节点送达后，在下一次续约或单独的确认请求中报告送达结果，中枢据此写入 `task.unblocked`，并把这条回复标记为已送达。同一条回复 MUST 只被送达一次。

#### Scenario: 续约时取得回复
- **WHEN** 任务处于 `blocked(question)` 且用户已回复，节点发起续约
- **THEN** 续约响应中包含这条回复；节点确认后，后续续约不再返回它

### Requirement: supervisor 预留执行槽
领取租约请求 SHALL 支持可选字段 `slots: {general, supervisor, reply}`；中枢只把普通唤醒分给 supervisor 空位、只把 reply 唤醒分给 reply 空位，普通空位两者都可以接。没有该字段的节点 MUST 被视为只有普通空位。`node.yaml` SHALL 支持 `reserved.supervisor`（默认 1）与 `reserved.reply`（默认 1），节点在普通槽位已满时仍为 supervisor 空位发起领取。

#### Scenario: dev 任务卡住时仍能唤醒
- **WHEN** `concurrency: 1` 的节点上一个 dev 任务处于 `blocked` 并持有租约
- **THEN** 新的唤醒任务仍被该节点领取并运行

#### Scenario: 旧节点
- **WHEN** 不带 `slots` 字段的节点领取任务
- **THEN** 中枢按原有并发语义分配，不报错

### Requirement: 卡住时附带改动摘要
执行器上报 `blocked` 时 SHALL 在工作目录是 git 仓库的情况下附带 `diff_stat`（相对任务基点的 `git diff --stat` 与未提交改动，最多 2000 字符，超出截断并注明）；取不到时省略，不影响上报。

#### Scenario: Codex 卡住
- **WHEN** codex-orca 任务在改了 README 后请求授权
- **THEN** `blocked.diff_stat` 列出 `README.md | 2 ++`

### Requirement: 代回复相关的节点职责
节点 SHALL：
- 对策略结果为 `supervisor` 的请求不放行，上报 `blocked` 时带上 `decision_id` 与请求文本；
- 在 precheck 时为 `git push` 上报 `push_env_ok`（push 地址与登记仓库一致、没有会执行命令或改写目标的 git 配置、没有启用的 hook），为 gh 命令上报 `gh_env_ok`（gh 实际解析出的仓库与登记仓库一致）；
- 执行 supervisor 的批准前重新读取待批请求并复查上述环境，不一致时在 ack 中标记该回复 `dropped{reason: request_changed}`，并以 `no_delegate: true` 重新上报卡住；
- codex-orca 开始时写 `task.branch_reported{branch}`；中枢 MUST 只接受持有该任务活动租约的节点写入，每个任务一次、不可更改；
- 领到唤醒任务租约时接收中枢签发的唤醒绑定 token 并注入 MCP 环境，租约结束后不再使用。

#### Scenario: 请求在等待期间变了
- **WHEN** supervisor 批准了 `pnpm check`，但节点送达时待批请求已变为另一条命令
- **THEN** 节点不放行，ack 标记 `dropped`，新的卡住直接交给用户

### Requirement: 节点只领托管任务
中枢分配给节点的任务 MUST 只来自排队中的托管任务；交付任务 MUST NOT 被分配给任何节点，不论节点具备什么能力。只有交付任务在排队时，节点的领取请求在等待结束后返回空结果，交付任务保持 `queued`。托管任务的领取、续约、提交与租约过期行为保持不变。

#### Scenario: 队列里只有交付任务
- **WHEN** 队列中只有一张交付任务，一个能力齐全的节点请求领取
- **THEN** 请求在等待结束后返回空结果，交付任务仍为 `queued`，账本没有 `task.started`

#### Scenario: 两种任务混在队列里
- **WHEN** 队列中先有一张交付任务、后有一张 `executor:fake` 的托管任务，`executor:fake` 节点请求领取
- **THEN** 节点领到托管任务并能把它跑到 `done`，交付任务仍为 `queued`
