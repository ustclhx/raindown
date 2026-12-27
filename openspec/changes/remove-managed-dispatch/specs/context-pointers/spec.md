## ADDED Requirements

### Requirement: 给出的对象带相关 id
给出的任务、事件与收件箱条目 SHALL 带相关对象的 id：任务带父任务，审查任务带被审的任务与提交编号，事件与条目带所属任务。

#### Scenario: 从审查找到被审的任务
- **WHEN** 本人用 `raindown task show` 看一张自动开出的审查任务
- **THEN** 合同里有被审的任务编号与提交编号，拿它能查到那张任务和那份结果单

### Requirement: 没放全的内容带读取指针
任务说明里任何被截断或省略的内容，SHALL 写明没放全并附读取指针；读取指针 MUST 对应一个调用方有权使用的只读操作及其参数，按指针读取得到被省略的完整内容（受该操作自身的分页限制）。

#### Scenario: 目标超出预算
- **WHEN** 一张任务的目标太长，角色领到的任务说明里放不全
- **THEN** 说明写明没放全，角色按指针用 `task_show section=contract` 读到完整的目标

## MODIFIED Requirements

### Requirement: 按 id 读取账本事件
系统 SHALL 提供只读操作 `event_get`，按 seq 读取一条账本事件，只给使用者本人的命令行；MCP 会话都不列出它，别的身份请求被拒。事件中的疑似密钥内容按现有规则遮蔽。

#### Scenario: 越界读取
- **WHEN** 角色凭据请求单条事件，请求的是它自己领着的任务的事件
- **THEN** 返回 403 `forbidden`

#### Scenario: 不存在的序号
- **WHEN** 本人读取一个账本里没有的序号
- **THEN** 返回 `not_found`

#### Scenario: MCP 会话里没有它
- **WHEN** 未绑定会话与角色会话分别按名调用 `event_get`
- **THEN** 都返回 `unknown_tool`

## REMOVED Requirements

### Requirement: 对象带相关 id
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"给出的对象带相关 id"。

### Requirement: 截断内容带读取指针
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"没放全的内容带读取指针"。
