# Spec Delta

## MODIFIED Requirements

### Requirement: 上报工具
系统 SHALL 提供 worker 可调用的 `raindown_report` 操作，输入为状态之一：`progress`、`question`、`ready`、`blocked`、`failed`、`dropped`，以及一句话摘要。托管任务与交付任务共用这一个入口，中枢认证后按任务种类选用各自的请求格式：

- 托管任务：调用者身份 MUST 绑定到当前持有租约的任务与派工，不能为其他任务上报；任务不在运行中时返回 `not_running`。上报只记录事实，状态由节点推进。请求格式与本变更之前相同。
- 交付任务：用派工令牌调用返回 `forbidden`；请求 MUST 带领取编号，其余规则见 delivery-tasks。状态由中枢直接推进。

#### Scenario: 为别的任务上报
- **WHEN** 任务 A 的 worker 以任务 B 的 id 调用 `raindown_report`
- **THEN** 返回 403 `forbidden`，账本不新增事件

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
