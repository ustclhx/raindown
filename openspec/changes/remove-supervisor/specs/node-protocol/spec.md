## REMOVED Requirements

### Requirement: supervisor 预留执行槽
**Reason**: 没有唤醒任务要预留位置了，节点只按 `concurrency` 领取。
**Migration**: `node.yaml` 里的旧 `reserved` 见"旧的预留槽配置"。

### Requirement: 代回复相关的节点职责
**Reason**: 代批、复核与唤醒凭证随主管删除。
**Migration**: 推送环境核对与任务分支上报是独立能力，见"推送环境与任务分支上报"。

## ADDED Requirements

### Requirement: 推送环境与任务分支上报
节点 SHALL 在预检时为 `git push` 上报 `push_env_ok`（推送地址与登记仓库一致、没有会执行命令或改写目标的 git 配置、没有启用的 hook），为 gh 命令上报 `gh_env_ok`（gh 实际解析出的仓库与登记仓库一致）；codex-orca 开始时 SHALL 写 `task.branch_reported{branch}`。中枢 MUST 只接受持有该任务活动租约的节点写入任务分支，每个任务一次、不可更改。

#### Scenario: 推送环境被改过
- **WHEN** worker 在任务仓库里设了 `url.<x>.insteadOf` 后请求推送到任务分支，策略是 `git.push level: auto when: {push_to: task_branch}`
- **THEN** `push_env_ok` 不为真，条件不满足，请求交给使用者

#### Scenario: 不持租约的节点上报分支
- **WHEN** 没有该任务活动租约的节点写 `task.branch_reported`
- **THEN** 被拒绝，账本不新增事件

### Requirement: 旧的预留槽配置
`config/node.yaml` 里旧的 `reserved` 一段 SHALL 被忽略并给出一条警告，MUST NOT 让节点无法启动；其他不认识的键照旧报错。

#### Scenario: 旧配置照常启动
- **WHEN** `node.yaml` 写着 `concurrency: 2` 与 `reserved: {supervisor: 1, reply: 1}`
- **THEN** 节点启动成功，同时最多跑 2 个任务，日志与体检提示 `reserved` 可以删除
