## MODIFIED Requirements

### Requirement: 对象带相关 id
注入的任务、派工、事件、收件箱条目与 PR SHALL 带相关对象的 id：任务带父任务、派工、开出或审查的 PR；按 PR 能查到开出它、审查它的任务。

#### Scenario: 找到同一 PR 的旧审查
- **WHEN** 本人用 `raindown task list --pr` 查 PR #31
- **THEN** 列出开出它与审查它的全部任务及状态，能看出还有一个卡住的旧审查

### Requirement: 按 id 读取账本事件
系统 SHALL 提供只读操作 `event_get`，按 seq 读取一条账本事件；调用方只能读取自己可见范围内的事件（worker 限本任务的事件，以及直通给本任务的 PR 评论）。事件中的疑似密钥内容按现有规则遮蔽。

#### Scenario: 越界读取
- **WHEN** 任务 A 的 worker 读取属于任务 B 的事件
- **THEN** 返回 `not_found`，与不存在的事件相同

## REMOVED Requirements

### Requirement: 截断带读取指针
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"截断内容带读取指针"，与主管无关的规则和场景原样保留。

## ADDED Requirements

### Requirement: 截断内容带读取指针
注入给 worker 输入的任何被截断或省略的内容，SHALL 附原始长度和读取指针；读取指针 MUST 对应一个调用方有权使用的只读操作及其参数，按指针读取得到被省略的完整内容（受该操作自身的分页限制）。

#### Scenario: 直通内容超出预算
- **WHEN** 一条直通给 worker 的 PR 评论超出长度上限，后半段被省略
- **THEN** 输入带有原文长度和读取指针，worker 用指针读到完整评论
