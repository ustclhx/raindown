## ADDED Requirements

### Requirement: 领取人的上报工具
系统 SHALL 提供领取人可调用的 `raindown_report` 操作，输入为状态之一：`progress`、`question`、`ready`、`blocked`、`failed`、`dropped`，以及一句话摘要。请求 MUST 带领取编号，提问 MUST 带选项和推荐项，其余规则见 delivery-tasks；状态由中枢直接推进。新提交返回正整数序号与回执，重复提交返回空序号与原回执，提问、卡住、失败返回正整数序号。

#### Scenario: 交付任务提问缺推荐项
- **WHEN** 领取人为交付任务上报 `question`，带问题和两个选项，但没有推荐项，或推荐项不是任何一个选项的标签
- **THEN** 返回 `invalid_arguments`，不写事件，任务仍为 `running`

#### Scenario: 交付任务提问带合法推荐项
- **WHEN** 领取人上报 `question`，带问题、2–8 个标签互异且各有说明的选项，推荐项是其中一个标签
- **THEN** 任务变为 `blocked`，问题、选项与推荐项原样写入账本

#### Scenario: 交付重复提交的响应
- **WHEN** 使用者经命令行（真实的中枢客户端）把同一份结果单交两次
- **THEN** 第一次响应带正整数序号与回执，第二次响应的序号为空、回执相同，两次都被客户端接受为成功

#### Scenario: 拿别的任务的领取编号上报
- **WHEN** 领取人用任务 A 的领取编号为任务 B 上报
- **THEN** 被拒绝，账本不新增事件

### Requirement: 交付与受阻的上报
`ready` 表示交付物已就绪可以审阅，MUST 附按交付约定填写的结果单。`blocked` MUST 写明缺少的前提与已尝试的办法；`failed` 表示无法完成；`dropped` 与 `progress` 不接受，返回 `report_status_unsupported`。

#### Scenario: 无需处理
- **WHEN** 领取人核实问题无法复现后上报 `dropped`
- **THEN** 返回 `report_status_unsupported`，提示改报失败或请使用者取消

#### Scenario: 带着不认识的字段
- **WHEN** 领取人上报时带了 `deliverables`
- **THEN** 返回 `invalid_arguments`，账本最大序号不变

### Requirement: 角色会话怎么上报
角色会话 SHALL 用同一个上报工具 `raindown_report` 对交付任务交结果单、提问、报卡住、报失败，每次带领取编号。上报被拒为 `claim_inactive` 时，返回的说明 MUST 让工具知道这张任务已经不归它、应当停手，`details.reason` 写结束原因；结束原因是换手或到期时 MUST NOT 附带"重新领取"的提示，只有报失败、取消后的才保留原提示。上报接口 MUST 先判断任务对这个角色是否可见，看不到的与不存在的返回相同的 `not_found`，再解析请求体。

#### Scenario: 换手后上报
- **WHEN** 角色的任务被使用者接管后，角色再调用 `raindown_report` 交结果单
- **THEN** 返回 `claim_inactive`，说明写"这张任务已经交给别人了，不再归你。请停手，不要再改动它的任何产出"

#### Scenario: 角色上报看不到的任务
- **WHEN** 角色经真实上报接口分别带一张不存在的任务、一张别的项目的任务的编号上报，其中一次请求体格式不对
- **THEN** 都返回 `not_found`，除请求编号外响应相同

#### Scenario: 到期后上报
- **WHEN** 角色的领取到期后，它调用 `raindown_report` 提问
- **THEN** 返回 `claim_inactive`，说明写"领取已过截止时间，任务已交还使用者安排。请停手"，没有"重新领取"的提示，任务状态不变

## MODIFIED Requirements

### Requirement: 结构化提问
`question` 上报 MUST 带一个具体问题，并带 2–8 个选项（每个选项有简短标签与说明）和推荐选项。系统 SHALL 把任务转为 `blocked(question)`，原样保存问题与选项，送给用户的内容来自这些字段。一次上报只允许一个问题。

#### Scenario: 带选项的提问
- **WHEN** 领取人上报 question，问题为"标题用哪个"，选项 A、B，推荐 A
- **THEN** 任务为 `blocked(question)`，收件箱条目中的选项与上报一致，并标明推荐项

## REMOVED Requirements

### Requirement: 上报工具
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"领取人的上报工具"。

### Requirement: 完成、受阻与无需处理
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"交付与受阻的上报"。

### Requirement: 上报与推断的合并
**Reason**: 没有适配器从输出里推断状态了，卡住一律来自领取人的上报或领取到期。
**Migration**: 无。

### Requirement: 角色会话的上报
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"角色会话怎么上报"。
