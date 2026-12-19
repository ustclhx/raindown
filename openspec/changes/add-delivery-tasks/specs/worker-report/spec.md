# Spec Delta

## MODIFIED Requirements

### Requirement: 上报工具
系统 SHALL 提供 worker 可调用的 `raindown_report` 操作，输入为状态之一：`progress`、`question`、`ready`、`blocked`、`failed`、`dropped`，以及一句话摘要。托管任务与交付任务共用这一个入口，中枢认证后按任务种类选用各自的请求格式：

- 托管任务：调用者身份 MUST 绑定到当前持有租约的任务与派工，不能为其他任务上报；任务不在运行中时返回 `not_running`。上报只记录事实，状态由节点推进。请求格式与本变更之前相同。
- 交付任务：用派工令牌调用返回 `forbidden`；请求 MUST 带领取编号，其余规则见 delivery-tasks。状态由中枢直接推进。提问 MUST 带选项和推荐项。

公开的请求与成功响应 SHALL 是托管、交付两种严格格式的联合，中枢按可信的任务种类选对应分支；托管事件与节点只用托管格式。托管成功响应照旧为正整数序号与派工次数；交付新提交返回正整数序号与回执，重复提交返回空序号与原回执，提问、卡住、失败返回正整数序号。

#### Scenario: 交付任务提问缺推荐项
- **WHEN** 领取人为交付任务上报 `question`，带问题和两个选项，但没有推荐项，或推荐项不是任何一个选项的标签
- **THEN** 返回 `invalid_arguments`，不写事件，任务仍为 `running`

#### Scenario: 交付任务提问带合法推荐项
- **WHEN** 领取人上报 `question`，带问题、2–8 个标签互异且各有说明的选项，推荐项是其中一个标签
- **THEN** 任务变为 `blocked`，问题、选项与推荐项原样写入账本

#### Scenario: 为别的任务上报
- **WHEN** 任务 A 的 worker 以任务 B 的 id 调用 `raindown_report`
- **THEN** 返回 403 `forbidden`，账本不新增事件

#### Scenario: 交付重复提交的响应
- **WHEN** 使用者经命令行（真实的中枢客户端）把同一份结果单交两次
- **THEN** 第一次响应带正整数序号与回执，第二次响应的序号为空、回执相同，两次都被客户端接受为成功

#### Scenario: 普通进展
- **WHEN** 托管任务的 worker 调用 `raindown_report progress "已完成数据层改动"`，收件箱反应器在运行
- **THEN** 账本记录一条上报事件，任务保持 `running`，不唤醒 supervisor，不产生收件箱条目

#### Scenario: 用派工令牌上报交付任务
- **WHEN** 某托管任务的真实派工令牌被用来为一张交付任务上报
- **THEN** 返回 `forbidden`，账本不新增事件

### Requirement: 完成、受阻与无需处理
`ready` 表示交付物已就绪可以审阅。托管任务的 `ready` MUST 附 1–5 个交付物引用（如 PR 地址），由系统核对其存在；带结果单字段、领取编号或提交键的托管上报 MUST 在任何核对之前被拒为 `invalid_arguments`。交付任务的 `ready` MUST 附按交付约定填写的结果单；交付任务的任何上报都 MUST NOT 带网址形式的交付物或 PR 交回。`blocked` MUST 写明缺少的前提与已尝试的办法；`failed` 表示无法完成；`dropped` 表示经核实无需处理。托管任务 `dropped` 时以 `done` 结束且不推送通知；交付任务不接受 `dropped` 与 `progress`，返回 `report_status_unsupported`。

#### Scenario: 无需处理
- **WHEN** 托管任务的 worker 核实问题无法复现后上报 `dropped`
- **THEN** 任务以 `done` 结束，结果标记为 dropped，不产生收件箱条目

#### Scenario: 托管任务带结果单字段
- **WHEN** 托管任务的 worker 上报 `ready` 时只带 `fields`，或同时带 `deliverables` 与 `fields`，或两者都没带
- **THEN** 都返回 `invalid_arguments`，账本不新增事件，中枢没有向 GitHub 查询

#### Scenario: 有效的托管交付物仍被核对
- **WHEN** 托管任务的 worker 上报 `ready`，交付物是不从本任务分支开出的 PR
- **THEN** 返回分支不一致的错误，账本不新增事件

#### Scenario: 交付任务带网址交付物
- **WHEN** 交付任务的领取人上报时带了 `deliverables` 或 `handback`
- **THEN** 返回 `invalid_arguments`，提示改用结果单字段，账本最大序号不变
