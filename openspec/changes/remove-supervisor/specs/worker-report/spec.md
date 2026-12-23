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
- **THEN** 账本记录一条上报事件，任务保持 `running`，不产生收件箱条目

#### Scenario: 用派工令牌上报交付任务
- **WHEN** 某托管任务的真实派工令牌被用来为一张交付任务上报
- **THEN** 返回 `forbidden`，账本不新增事件

### Requirement: 结构化提问
`question` 上报 MUST 带一个具体问题，可以带 2–8 个选项（每个选项有简短标签与说明）和推荐选项。系统 SHALL 把任务转为 `blocked(question)`，原样保存问题与选项，送给用户的内容来自这些字段而不是终端文字。一次上报只允许一个问题。

#### Scenario: 带选项的提问
- **WHEN** worker 上报 question，问题为"标题用哪个"，选项 A、B，推荐 A
- **THEN** 任务为 `blocked(question)`，收件箱条目中的选项与上报一致，并标明推荐项

## REMOVED Requirements

### Requirement: 推断的提问不交给 supervisor 代答
**Reason**: 没有代答了，所有提问都直接给使用者。
**Migration**: 无。
