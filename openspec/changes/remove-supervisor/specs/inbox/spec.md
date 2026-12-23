## MODIFIED Requirements

### Requirement: 条目来源
系统 SHALL 为以下情况自动生成收件箱条目：
- 任务进入 `blocked`，并且策略没有自动处理；
- 名单内用户的 PR 评论没有送到任何任务（来源 `pr_comment`，见 pr-subscription）；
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
- `no_progress`、`other`、建议（含知识差异）：Decide；
- `auto-report` 策略的执行记录、每日完成情况：Digest。

#### Scenario: 用户调低一类原因
- **WHEN** `inbox.yaml` 把 `no_progress` 设为 Digest
- **THEN** 之后 `no_progress` 的任务只出现在每日摘要中，不单独推送

### Requirement: 自动关闭
底层状态已经不再需要用户时，条目 SHALL 自动关闭并注明原因：任务回到 `running` 或进入终态、建议已被批准、驳回或取代。已推送的消息 MUST 同步更新为"已处理"。

#### Scenario: 在电脑上处理后手机消息同步
- **WHEN** 用户在终端用 `raindown task reply` 答复了一个已经推送到 Telegram 的任务
- **THEN** 该条目关闭，Telegram 上的原消息被改为"已处理（来自 CLI）"，按钮消失

### Requirement: 成效条目只给本人
成效条目与日报条目正文里的成效一段 MUST 只给本人：降级身份、普通绑定列收件箱时没有 `oc.`、`ocx.` 条目，对它们操作按条目不存在处理；日报条目正文去掉成效一段；这些条目的建立、更新事件与带成效的日报事件在单条事件、事件流补发和实时推送里都不给这些读者。

#### Scenario: 别的身份看不到成效
- **WHEN** 两个项目各有一份未达标与一条没能生效，日报条目正文带成效一段；降级身份、普通绑定分别列收件箱、忽略这些条目、按序号读事件、订阅事件流
- **THEN** 列表里没有 `oc.`、`ocx.` 条目，日报条目没有成效一段；忽略返回与不存在的条目相同；读事件与不存在的相同；事件流补发与实时推送都没有这些事件；本人照常全部看得到

## REMOVED Requirements

### Requirement: 推送节奏
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"推送的时机"，与主管无关的规则和场景原样保留。

### Requirement: supervisor 提问条目
**Reason**: `ask_user` 随主管删除。
**Migration**: 无。

### Requirement: 任务提案与合并审批来源
**Reason**: 任务提案与合并请求两条路都删。
**Migration**: 角色提建议走 suggestions。

### Requirement: 委托给 supervisor 的条目
**Reason**: 没有委托了，卡住直接给使用者。
**Migration**: 无。

## ADDED Requirements

### Requirement: 推送的时机
- **Interrupt**：条目生成后 SHALL 立即推送；处于静默时段（默认 23:00–08:00，可配置）时，顺延到时段结束。
- **Decide**：按配置的时间点合并成一条消息推送（默认 09:00 和 18:00）；待处理的条目超过 N 个（默认 5）时提前推送。
- **Digest**：Digest 级条目不单独推送；每天 `digest_time`（默认 08:30）算出日报（日期为计划时刻的前一天），只在日报"有事"时在同一个写批次里生成一条日报条目 `rpt.<日报日期>` 并推送，同时只关闭 Digest 级的自动放行记录与重试条目（原因 `digested`），其他条目（包括仍卡住的任务和"任务依赖的策略变了"）都不关闭；全部正常的一天不生成条目、不推送。

没有"暂缓推送"的条目：任务卡住就按条目自身级别适用以上规则。

#### Scenario: 夜间卡住
- **WHEN** 凌晨 2 点一个任务进入 `blocked(question)`
- **THEN** 条目立即生成，但推送顺延到 08:00

#### Scenario: 全部正常的一天
- **WHEN** 昨天数据源全部正常、没有失败的任务、没有开着的 Digest 级条目，时钟走到 08:30
- **THEN** 账本多一条 `report.daily`，收件箱条目数不变，推送次数为 0
