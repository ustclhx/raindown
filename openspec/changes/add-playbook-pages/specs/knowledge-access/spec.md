## MODIFIED Requirements

### Requirement: 读取与结构化查询
系统 SHALL 支持按标识读取完整条目（`kb_get`，可带 `task` 读这张任务固定的那一版页面，见 `playbook-pages`），以及按头部字段过滤规范、内部知识和技能，例如 `type=resource workspace=ws/demo`。`kb_get` 的返回 MUST 带 `version`（第几版，算不出时为空）。字段查询 MUST NOT 返回外部调研；被取代的条目照样返回并标 `superseded: true`，不能按 `superseded_by` 查询。

#### Scenario: 按字段查询
- **WHEN** 查询 `type=resource resource_kind=domain workspace=ws/demo`
- **THEN** 返回 `ws/demo` 的全部域名资源

#### Scenario: 读到第几版
- **WHEN** 一页笔记被改动过三次并都已提交，角色 `kb_get` 它；本人再在磁盘上改它但没提交，自己读一次
- **THEN** 前者返回 `version: 3`；后者 `version` 为空
