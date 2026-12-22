# inbox Specification

## Purpose
把所有需要用户注意的事情汇成一个分级的收件箱，让用户只看一个地方，并且只在真正需要时被打断（PRD 原则 3）。

## Requirements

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

### Requirement: 默认分级
条目级别 SHALL 按来源与原因确定默认值，用户可以在 `config/inbox.yaml` 中覆盖：
- `awaiting_approval`、`question`、`crashed`、`node_lost`：Interrupt；
- `no_progress`、`other`、待确认提案、supervisor 提问：Decide；
- `auto-report` 策略的执行记录、每日完成情况：Digest。

#### Scenario: 用户调低一类原因
- **WHEN** `inbox.yaml` 把 `no_progress` 设为 Digest
- **THEN** 之后 `no_progress` 的任务只出现在每日摘要中，不单独推送

### Requirement: 自动关闭
底层状态已经不再需要用户时，条目 SHALL 自动关闭并注明原因：任务回到 `running` 或进入终态、提案已被接受或拒绝、提问已被答复。已推送的消息 MUST 同步更新为"已处理"。

#### Scenario: 在电脑上处理后手机消息同步
- **WHEN** 用户在终端用 `raindown task reply` 答复了一个已经推送到 Telegram 的任务
- **THEN** 该条目关闭，Telegram 上的原消息被改为"已处理（来自 CLI）"，按钮消失

### Requirement: 操作
条目上的操作 SHALL 映射到已有的操作：批准、驳回、回复（`task_reply`），接受、拒绝提案（`kb_proposals_accept` / `kb_proposals_reject`），以及忽略（关闭条目，不动底层对象）。经由用户本人渠道发起的操作，以 `user` 身份执行，并记录渠道来源。

#### Scenario: 在手机上接受提案
- **WHEN** 用户在 Telegram 上点击某个提案条目的"接受"
- **THEN** 该提案以 `user` 身份被接受，brain 的 `log.md` 中出现 `apply` 记录，条目关闭

### Requirement: 推送节奏
- **Interrupt**：条目生成后 SHALL 立即推送；处于静默时段（默认 23:00–08:00，可配置）时，顺延到时段结束。
- **Decide**：按配置的时间点合并成一条消息推送（默认 09:00 和 18:00）；待处理的条目超过 N 个（默认 5）时提前推送。
- **Digest**：Digest 级条目不单独推送；每天 `digest_time`（默认 08:30）算出日报（日期为计划时刻的前一天），只在日报"有事"时在同一个写批次里生成一条日报条目 `rpt.<日报日期>` 并推送，同时只关闭原摘要会关闭的那几类 Digest 级条目（策略记录、巡检、重试，原因 `digested`），不关闭仍卡住的任务的条目；全部正常的一天不生成条目、不推送。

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

### Requirement: 查询
系统 SHALL 提供 `inbox_list` 操作，按状态、级别、workspace 过滤；提供 `inbox_act` 操作执行条目上的操作。CLI 和 MCP 自动获得对应入口。

#### Scenario: 列出待处理条目
- **WHEN** 用户运行 `raindown inbox`
- **THEN** 以表格列出所有未关闭的条目，按级别和时间排序

### Requirement: 条目标明来源与阶段
来自任务卡住的条目 SHALL 显示卡住的来源与任务当前阶段：托管任务的来源为 `basis`（worker 上报或推断），交付任务的来源为"领取人上报"；推断出的提问 MUST 标明"由终端推断"，提醒用户核对原始输出。结构化提问的选项 SHALL 作为条目的回复选项给出，Telegram 上以按钮呈现。

#### Scenario: 结构化提问推到手机
- **WHEN** worker 上报带 A、B 两个选项的提问且转给用户
- **THEN** Telegram 消息带 A、B 两个按钮，点按即回复对应选项

#### Scenario: 交付任务的提问推到手机
- **WHEN** 交付任务的领取人上报带 A、B 两个选项的提问
- **THEN** 条目来源显示"领取人上报"与阶段"等人回答"，Telegram 消息带 A、B 两个按钮

### Requirement: 带外操作条目
适配器记录的带外操作 SHALL 产生 Interrupt 级条目，说明发生了什么（例如"授权在 Raindown 之外被批准""工作目录被删除"）、涉及的任务与命令；用户可以确认（dismiss）或据此取消任务。

#### Scenario: 误触批准
- **WHEN** 用户在 harness 界面里误触批准了一个 Raindown 正在等待处理的授权
- **THEN** 收件箱出现带外操作条目，原来的授权条目以"已在外部处理"关闭

### Requirement: supervisor 提问条目
supervisor SHALL 能用 `ask_user` 创建 `source: supervisor` 的条目（默认 Decide），可附 2–4 个选项。用户回复或点选项后条目 MUST 关闭为 `answered` 并写入 `supervisor.answered`；7 天未回答关闭为 `expired` 并唤醒 supervisor 一次。同一 workspace 未回答的提问超过上限时 MUST 拒绝（`too_many_questions`）。只有 user 能回复。

#### Scenario: 选项回复
- **WHEN** 用户在 Telegram 点提问条目上的选项 "B"
- **THEN** 条目关闭为 `answered`，supervisor 被唤醒并在 `inputs.wake` 中看到答复 "B"

#### Scenario: 提问不占执行槽
- **WHEN** supervisor 提问后结束本次唤醒
- **THEN** 唤醒任务 `done`，不进入 `blocked`

#### Scenario: 提问过期
- **WHEN** 提问 7 天未回答
- **THEN** 条目关闭为 `expired`，supervisor 被唤醒一次

### Requirement: 任务提案与合并审批来源
收件箱 SHALL 新增来源 `task_proposal`（动作"接受""驳回"）与 `merge_request`（动作"批准合并""驳回"），动作路由到对应的处理，不复用知识提案（`proposal`）与任务（`task`）来源的路由和自动关闭规则。

#### Scenario: 不被知识提案规则误关
- **WHEN** 一个知识修改提案被删除
- **THEN** `task_proposal` 条目不受影响

#### Scenario: 批准合并
- **WHEN** 用户对 `merge_request` 条目点"批准合并"
- **THEN** 中枢创建 merger 任务，条目关闭

### Requirement: 委托给 supervisor 的条目
任务卡住被委托给 supervisor 时，收件箱条目 SHALL 照常生成并标明"supervisor 处理中"，MUST NOT 推送到通知渠道；用户仍可在 Web、CLI 或 Telegram 上直接处理。supervisor 回复后条目仍按现有自动关闭规则在任务离开 `blocked` 时关闭，并记录回复者为 supervisor（`task.replied.via: supervisor`）；回复未送达、任务仍卡着时条目 MUST 保持打开。转交用户时条目 MUST 按"推送节奏"推送；用户忽略委托中的条目即结束委托，不再推送。

#### Scenario: 委托期间不打扰
- **WHEN** 一个 `awaiting_approval` 条目被委托给 supervisor
- **THEN** Telegram 不发消息，Web 收件箱显示该条目与"supervisor 处理中"

#### Scenario: 转交后推送
- **WHEN** supervisor 对该条目 `escalate`
- **THEN** Telegram 按条目级别推送，条目注明 supervisor 给出的理由

### Requirement: 交付任务的条目
交付任务卡住生成的条目 SHALL 标明来源为"领取人上报"；原因为 `other` 时正文列出缺什么、试过什么，上报再长这两项也 MUST 出现在条目正文、单条推送和不超过默认提前发送条数（5 条）的合并推送里（过长时截短并标明已省略，完整内容在任务详情）；更大的合并推送每条只显示开头并以省略号结尾；标题与正文 MUST NOT 引用执行配置、执行器或节点。领取到期生成的条目 SHALL 标明来源为"领取到期"，正文写明哪个角色领的、何时领、何时到期，以及可以接管、转给别的角色或放回待领；任务换手、取消或结束时该条目关闭；中枢重启后的补偿核对 MUST 认领取到期为卡住来源，同一次到期只开一条条目，到期条目没有回复动作；已关闭的提问条目不因到期、换手或重启重新打开。（有未回答提问时任务在等人回答、计时暂停，不会到期。）试单里的提问 SHALL 照常进收件箱并标"试单"，重跑、试单结束或删除角色时关闭；试单不产生到期和失败提醒。交付任务的手动重试 MUST NOT 产生"第 N 次派工"之类的派工提醒。签收（`task.accepted`）SHALL 与其他终态一样关闭该任务的条目与提醒，即时处理与中枢重启后的补偿核对都 MUST 认它为终态。

#### Scenario: 卡住条目写明缺什么
- **WHEN** 交付任务的领取人报卡住，写明缺少测试账号、已试过重置密码
- **THEN** 收件箱条目来源为"领取人上报"，正文列出这两项，不出现执行配置、执行器或节点

#### Scenario: 长上报仍写明缺什么
- **WHEN** 交付任务的领取人报卡住，缺什么写了几千字，或概述写了一千多字
- **THEN** 条目正文、单条推送和不超过 5 条的合并推送里都仍有来源、缺什么、试过什么三项；超过 5 条的合并推送每条以来源开头、只显示开头

#### Scenario: 失败重试后签收不留提醒
- **WHEN** 交付任务失败、使用者重试、重新领取、交结果并签收，之后重启中枢
- **THEN** 收件箱没有派工提醒，也没有该任务未关闭的条目

#### Scenario: 领取到期的条目
- **WHEN** 角色"评审助手"的领取到期，使用者随后把任务转给另一个角色
- **THEN** 到期时收件箱出现一条来源为"领取到期"的条目，写明"评审助手"、领取时间与截止时间；换手后条目关闭

#### Scenario: 换手关闭提问条目
- **WHEN** 角色提问后使用者没有回答，直接接管任务
- **THEN** 提问的条目关闭，问题仍留在任务历史里

#### Scenario: 提问、回答、到期跨重启
- **WHEN** 角色 A 提问、使用者回答、A 又提问、使用者再回答，随后 A 的领取到期；中枢重启；使用者把任务转给角色 B；中枢再重启；另有一张由角色 C 领取、到期后没人安排的任务
- **THEN** 第一次重启后第一张任务只有一条来源为"领取到期"的未关闭条目，两条已回答的提问条目没有重新打开；换手后条目关闭，第二次重启后第一张任务没有未关闭的条目；第二张任务的到期条目两次重启后都仍然打开

#### Scenario: 换手前没回答的提问跨重启
- **WHEN** 角色 A 提问没被回答，使用者确认它停手后把任务转给角色 B，B 在运行中领取到期；中枢重启
- **THEN** A 的提问条目在换手时已关闭，重启后不复活；只有一条 B 的到期条目；任务说明的置顶区仍显示 A 那个没获得回答的问题

#### Scenario: 提问未答时不会到期
- **WHEN** 角色提问后没被回答，时间越过原截止时间，中枢重启
- **THEN** 任务仍是"等人回答"，没有到期条目，截止时间仍在暂停中

#### Scenario: 试单里的提问
- **WHEN** 角色在试单里提问，使用者随后重跑试单，之后中枢重启；另一个角色在试单里提问后，使用者删除这个角色
- **THEN** 提问出现在收件箱，带"试单"标记；重跑后它被关闭，重启后不复活，新的一轮没有遗留条目；删除角色时它那条试单提问也关闭

### Requirement: 没人来领的条目
`task.pickup_overdue` SHALL 生成一条来源为 `pick` 的收件箱条目，编号 `pick.<这条事件的序号>`，关联任务；标题"没人来领：<目标前 60 字>"，正文写哪个角色、从什么时候起、等了多久，附任务页和角色页的链接；没有回复动作；正文只写账本里的事实，不写通知发送的结果。关闭原因用现有枚举：被领走或被转手 `task_running`，取消 `task_cancelled`，放回待领开始新一轮 `superseded`。条目按事件序号精确识别，MUST 不影响同一任务的其他条目。重启补偿 SHALL 按轮次判断，不只看任务的最新状态：序号等于投影 `pickup_overdue_seq` 且任务仍待领的是当前轮，缺失就补开，已关闭的 MUST 不复活；其余是旧轮，仍开着就补关，原因取这一轮之后该任务上第一条结束这一轮的事件（变成 `running` 为 `task_running`，取消为 `task_cancelled`，再次入队为 `superseded`），缺失的旧轮条目不补建；现有"关掉非卡住任务的条目"的补偿不碰 `pick` 来源。试单不生成这种条目。

#### Scenario: 来了一条
- **WHEN** 一张任务写入了没人来领的事件
- **THEN** 收件箱多一条"没人来领"，链接到任务页和角色页，没有回复按钮；正文没有"通知失败"之类的文字

#### Scenario: 后来有人领了
- **WHEN** 条目打开时，被指派的角色来领走了这张任务
- **THEN** 条目自动关闭，原因 `task_running`；同一任务之前的其他条目不受影响

#### Scenario: 取消与放回待领
- **WHEN** 两组数据：一组使用者取消任务；一组使用者把领走后的任务放回待领，到期后再次写入没人来领
- **THEN** 第一组条目关闭原因 `task_cancelled`；第二组旧条目在领走时已关闭，新一轮生成一条新编号的条目

#### Scenario: 开着时重启
- **WHEN** 条目打开时重启中枢
- **THEN** 条目仍开着，不被关闭

#### Scenario: 写入后未生成就停机
- **WHEN** 写入没人来领事件后、收件箱生成条目之前中枢退出，再启动
- **THEN** 启动后补开一条

#### Scenario: 离开待领后未关就停机
- **WHEN** 任务被领走后、条目关闭之前中枢退出，再启动
- **THEN** 启动后这条条目被关闭，原因 `task_running`；已经关闭的同类条目不复活

#### Scenario: 各种漏关
- **WHEN** 分别构造停机时的残留：直接转手后条目未关；取消后条目未关；旧轮条目未关而任务已进入新一轮且新一轮条目已生成；新旧两轮的条目都缺失；新旧两轮的条目都还开着；再启动中枢，补偿连跑两次
- **THEN** 依次：转手的补关为 `task_running`；取消的补关为 `task_cancelled`；旧轮补关为结束它的那条事件对应的原因（领走后放回的为 `task_running`）、新一轮仍开着；两轮都缺失时只补开新一轮一条；两轮都开着时旧轮同样按结束它的事件补关、新一轮仍开着；每组断言 `pick.<序号>` 的编号、关闭原因和条目数量，两次补偿结果相同；同一任务其他来源的条目不变

#### Scenario: 当前轮已关闭
- **WHEN** 任务仍待领、当前轮的条目已经关闭，重启中枢
- **THEN** 这条条目仍是关闭，没有新开条目

#### Scenario: 领取之后的两种结局
- **WHEN** 两组数据都在条目打开时被角色领走、条目关闭前停机：一组之后完成并签收，另一组之后放回待领、再次超时
- **THEN** 启动后第一组旧条目补关为 `task_running`；第二组旧条目补关为 `task_running`、新一轮条目开着——旧轮的原因按这一轮之后第一条结束它的事件取，不按任务最新状态取
