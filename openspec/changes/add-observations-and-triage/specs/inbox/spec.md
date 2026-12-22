## MODIFIED Requirements

### Requirement: 条目来源
系统 SHALL 为以下情况自动生成收件箱条目：
- 任务进入 `blocked`，并且策略没有自动处理；
- 有新的待确认修改提案；
- 收到来自 supervisor 的提问事件（由变更 ④ 产生）；
- 有事的日子的日报（见 daily-report；全部正常的一天不生成）；
- 角色提的建议（来源 `suggestion`，Decide 级，编号 `sug.<建议编号>`）；
- 自动化规则达到每日上限、配置有问题或因来回变化太频繁暂停记录（来源 `automation`，Decide 级，每个角色每条规则每天最多一条，编号 `auto.<角色>.<规则>.<日期>`）。

每个条目记录：来源、所属 workspace、级别、标题、正文、可用的操作，以及关联对象（任务 id 或提案 id）。

#### Scenario: 任务卡住生成条目
- **WHEN** 一个 `ws/product-res` 的任务变为 `blocked(question)`，且没有策略可以处理
- **THEN** 收件箱新增一个 Interrupt 条目，关联该任务，可用的操作为"回复"

#### Scenario: 建议生成条目
- **WHEN** 角色 triage-bot 提了一条建议
- **THEN** 收件箱新增一个 Decide 条目，标题以"建议："开头，链接到建议页；建议被批准、驳回或取代时条目关闭，原因分别是 `approved`、`rejected`、`superseded`

#### Scenario: 规则到了上限
- **WHEN** 一条每天最多 3 张的规则当天第 4 次该开任务、第 5 次也该开
- **THEN** 当天只生成一条 `automation` 条目，写明哪条规则、今天已开几张、明天恢复

### Requirement: 推送节奏
- **Interrupt**：条目生成后 SHALL 立即推送；处于静默时段（默认 23:00–08:00，可配置）时，顺延到时段结束。
- **Decide**：按配置的时间点合并成一条消息推送（默认 09:00 和 18:00）；待处理的条目超过 N 个（默认 5）时提前推送。
- **Digest**：Digest 级条目不单独推送；每天 `digest_time`（默认 08:30）算出日报（日期为计划时刻的前一天），只在日报"有事"时在同一个写批次里生成一条日报条目 `dig.<日报日期>` 并推送，同时只关闭原摘要会关闭的那几类 Digest 级条目（策略记录、巡检、重试，原因 `digested`），不关闭仍卡住的任务的条目；全部正常的一天不生成条目、不推送。

委托给 supervisor 处理中的条目不计入以上推送，也不计入 Decide 的提前推送阈值；委托因超时、唤醒不可用、supervisor 转交等原因结束时，条目从那一刻起按自身级别适用以上规则。用户自己回复或忽略而结束的委托不推送。

#### Scenario: 夜间卡住
- **WHEN** 凌晨 2 点一个任务进入 `blocked(question)`
- **THEN** 条目立即生成，但推送顺延到 08:00

#### Scenario: 委托期间不推送
- **WHEN** 一个 Interrupt 级的 `awaiting_approval` 条目被委托给 supervisor
- **THEN** 不立即推送；600 秒后超时转交时才推送

#### Scenario: 全部正常的一天
- **WHEN** 昨天数据源全部正常、没有失败的任务、没有开着的 Digest 级条目，时钟走到 08:30
- **THEN** 账本多一条 `report.daily`，收件箱条目数不变，推送次数为 0
