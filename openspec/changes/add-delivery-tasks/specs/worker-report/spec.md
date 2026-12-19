# Spec Delta

## MODIFIED Requirements

### Requirement: 上报工具
系统 SHALL 提供 worker 可调用的 `raindown_report` 操作，输入为状态之一：`progress`、`question`、`ready`、`blocked`、`failed`、`dropped`，以及一句话摘要。托管任务与交付任务共用这一个入口，由中枢按任务种类处理：

- 托管任务：调用者身份 MUST 绑定到当前持有租约的任务与派工，不能为其他任务上报；任务不在运行中时返回 `not_running`。上报只记录事实，状态由节点推进。
- 交付任务：调用者 MUST 是该任务有效领取的领取人（本版本只有使用者本人），用派工令牌调用返回 `forbidden`；任务不在运行中时返回 `not_running`。状态由中枢直接推进，规则见 delivery-tasks。

#### Scenario: 为别的任务上报
- **WHEN** 任务 A 的 worker 以任务 B 的 id 调用 `raindown_report`
- **THEN** 返回 `forbidden`，账本不新增事件

#### Scenario: 普通进展
- **WHEN** worker 调用 `raindown_report progress "已完成数据层改动"`
- **THEN** 账本记录一条上报事件，任务保持 `running`，不唤醒 supervisor，不产生收件箱条目

#### Scenario: 用派工令牌上报交付任务
- **WHEN** 某托管任务的派工令牌被用来为一张交付任务上报
- **THEN** 返回 `forbidden`，账本不新增事件

### Requirement: 完成、受阻与无需处理
`ready` 表示交付物已就绪可以审阅。托管任务的 `ready` MUST 附交付物引用（如 PR 地址），由系统核对其存在，且不接受结果单字段；交付任务的 `ready` MUST 附按交付约定填写的结果单，不接受网址形式的交付物与 PR 交回。`blocked` MUST 写明缺少的前提与已尝试的办法；`failed` 表示无法完成；`dropped` 表示经核实无需处理。托管任务 `dropped` 时以 `done` 结束且不推送通知；交付任务不接受 `dropped` 与 `progress`，返回 `report_status_unsupported`。

#### Scenario: 无需处理
- **WHEN** worker 核实问题无法复现后上报 `dropped`
- **THEN** 任务以 `done` 结束，结果标记为 dropped，不产生收件箱条目

#### Scenario: 托管任务带结果单字段
- **WHEN** 托管任务的 worker 上报 `ready` 时带了 `fields`
- **THEN** 返回 `invalid_arguments`，账本不新增事件

#### Scenario: 交付任务带网址交付物
- **WHEN** 交付任务的领取人上报 `ready` 时带了 `deliverables`
- **THEN** 返回 `invalid_arguments`，提示改用结果单字段，账本不新增事件
