# Spec Delta

## MODIFIED Requirements

### Requirement: 合并请求按开关分流
资格通过后，workspace `supervisor.auto_merge` 为 true **且请求来自 instruction 唤醒**时中枢 SHALL 以 hub 身份直接创建 merger 任务；否则（默认，以及 autonomous 唤醒的请求）生成 `source: merge_request` 的 Decide 条目，用户批准后中枢以 hub 身份创建 merger 任务并记录批准者（批准事件与 merger 的创建 MUST 在同一事务中写入），驳回则唤醒 supervisor（origin 取请求所在唤醒的 origin）。merger 任务的 `parent` MUST 是审查任务，origin MUST 取自开出该 PR 的任务。角色 kind 为 merge 的托管任务 MUST 只能由 hub 与 user 创建。

#### Scenario: 默认需要批准
- **WHEN** `auto_merge` 未配置，supervisor 请求合并
- **THEN** 收件箱出现"批准合并"条目，未批准前不创建 merger 任务

#### Scenario: 开启自动合并
- **WHEN** `ws/product-res` 配置 `supervisor.auto_merge: true`，instruction 唤醒中 supervisor 请求合并
- **THEN** 资格通过后直接创建 merger 任务

#### Scenario: 自主唤醒不自动合并
- **WHEN** `supervisor.auto_merge: true`，autonomous 唤醒中 supervisor 请求合并
- **THEN** 只生成"批准合并"条目，不创建 merger 任务

#### Scenario: 驳回唤醒 supervisor
- **WHEN** 用户驳回 autonomous 唤醒发起的合并请求
- **THEN** 写 `merge_request.rejected`，supervisor 在 autonomous 队列被唤醒

#### Scenario: 批准失败不留下批准记录
- **WHEN** 用户批准时找不到唯一的 merge 角色
- **THEN** 返回 `merge_not_eligible`，不写 `merge_request.approved`，条目保持打开

#### Scenario: 合并任务挂在审查任务下
- **WHEN** 用户批准合并
- **THEN** merger 任务的 `parent` 为审查任务、origin 为 instruction，其结束会唤醒 supervisor

#### Scenario: supervisor 直接建合并任务
- **WHEN** supervisor 调用 `task_create_managed` 创建 merger 任务
- **THEN** 返回 403 `role_not_allowed`
