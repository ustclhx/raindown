## MODIFIED Requirements

### Requirement: 条目来源
系统 SHALL 为以下情况自动生成收件箱条目：
- 任务进入 `blocked`，并且策略没有自动处理；
- 收到来自 supervisor 的提问事件（由变更 ④ 产生）；
- 有事的日子的日报（见 daily-report；全部正常的一天不生成）；
- 角色提的建议，含任务建议与知识差异（来源 `suggestion`，Decide 级，编号 `sug.<建议编号>`）；
- 自动化规则达到每日上限、配置有问题或因来回变化太频繁暂停记录（来源 `automation`，Decide 级，每个角色每条规则每天最多一条，编号 `auto.<角色>.<规则>.<日期>`）。

来源 `proposal`（旧的知识修改提案）只为重放历史保留，MUST NOT 再产生新条目。每个条目记录：来源、所属 workspace、级别、标题、正文、可用的操作，以及关联对象（任务 id 或建议 id）。

#### Scenario: 任务卡住生成条目
- **WHEN** 一个 `ws/product-res` 的任务变为 `blocked(question)`，且没有策略可以处理
- **THEN** 收件箱新增一个 Interrupt 条目，关联该任务，可用的操作为"回复"

#### Scenario: 建议生成条目
- **WHEN** 角色 triage-bot 提了一条建议
- **THEN** 收件箱新增一个 Decide 条目，标题以"建议："开头，链接到建议页；建议被批准、驳回或取代时条目关闭，原因分别是 `approved`、`rejected`、`superseded`

#### Scenario: 知识差异生成条目
- **WHEN** 角色提了一份 `norms/report-how-verified` 的知识差异
- **THEN** 收件箱新增一个 Decide 条目，标题是"知识修改：norms/report-how-verified"，链接到建议页；条目上没有直接"批准"的按钮，批准要在建议页看过差异后做

#### Scenario: 规则到了上限
- **WHEN** 一条每天最多 3 张的规则当天第 4 次该开任务、第 5 次也该开
- **THEN** 当天只生成一条 `automation` 条目，写明哪条规则、今天已开几张、明天恢复

### Requirement: 默认分级
条目级别 SHALL 按来源与原因确定默认值，用户可以在 `config/inbox.yaml` 中覆盖：
- `awaiting_approval`、`question`、`crashed`、`node_lost`：Interrupt；
- `no_progress`、`other`、建议（含知识差异）、supervisor 提问：Decide；
- `auto-report` 策略的执行记录、每日完成情况：Digest。

#### Scenario: 用户调低一类原因
- **WHEN** `inbox.yaml` 把 `no_progress` 设为 Digest
- **THEN** 之后 `no_progress` 的任务只出现在每日摘要中，不单独推送

### Requirement: 自动关闭
底层状态已经不再需要用户时，条目 SHALL 自动关闭并注明原因：任务回到 `running` 或进入终态、建议已被批准、驳回或取代、提问已被答复。已推送的消息 MUST 同步更新为"已处理"。

#### Scenario: 在电脑上处理后手机消息同步
- **WHEN** 用户在终端用 `raindown task reply` 答复了一个已经推送到 Telegram 的任务
- **THEN** 该条目关闭，Telegram 上的原消息被改为"已处理（来自 CLI）"，按钮消失

### Requirement: 操作
条目上的操作 SHALL 映射到已有的操作：批准、驳回、回复（`task_reply`），以及忽略（关闭条目，不动底层对象）。知识差异条目只有"打开"（到建议页）与忽略，批准与驳回在看过差异的建议页上做。经由用户本人渠道发起的操作，以 `user` 身份执行，并记录渠道来源。

#### Scenario: 在手机上接受提案
- **WHEN** 一份知识差异的条目推送到 Telegram
- **THEN** 消息只带"打开"链接，没有"批准"按钮；在手机浏览器打开建议页看过差异后批准，`brain` 的 `log.md` 出现 `approve` 记录，条目关闭

### Requirement: 任务提案与合并审批来源
收件箱 SHALL 有来源 `task_proposal`（动作"接受""驳回"）与 `merge_request`（动作"批准合并""驳回"），动作路由到对应的处理，不复用建议（`suggestion`）与任务（`task`）来源的路由和自动关闭规则。

#### Scenario: 不被知识提案规则误关
- **WHEN** 一份知识差异（取代了旧的知识修改提案）被驳回
- **THEN** `task_proposal` 条目不受影响

#### Scenario: 批准合并
- **WHEN** 用户对 `merge_request` 条目点"批准合并"
- **THEN** 中枢创建 merger 任务，条目关闭
