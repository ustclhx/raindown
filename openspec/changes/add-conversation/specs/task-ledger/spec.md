# task-ledger

## ADDED Requirements

### Requirement: 等点头的进出
因等点头而卡住（卡住原因 `approval`）的任务 SHALL 只有四种去向：使用者对同一个点头编号的决定、报失败、换手、取消。不带点头编号的解除、继续上报引起的解除和独立的回复 MUST 被账本拒绝；决定的写入者 MUST 是使用者，同一个编号只能决定一次。凭据断开时中枢写下关闭了哪几个编号（在等的，和同意了还没用的；任务已经交了、在等使用者看时也一样），关闭的 MUST NOT 再能决定或使用。动作的对象、细节、附的话和补话 MUST 原样入账，含登记过的密钥或明显是密钥的 MUST 拒收并写明是哪一栏。结果带了做了什么的列表时，自动完成 MUST 按写入时账本里的点头核验，重放时用同一套判断。等点头时同一个角色的另一个会话 SHALL 可以接手：任务仍在等，申请和编号不变，旧领取失效；因提问或其他原因卡住的 MUST NOT 接手。

#### Scenario: 不带编号的解除
- **WHEN** 对等点头的任务分别写入 `resumed` 的 `task.unblocked`、带回复编号的 `task.unblocked`、角色写的决定、编号不对的决定，再写一次对的、又重复写一次
- **THEN** 只有对的那一次被接受，其余都被拒绝，账本序号不变

#### Scenario: 等点头时换会话
- **WHEN** 对等点头、在等回答、普通卡住的三张任务，分别由原来的角色用新会话接手；再由别的角色接手等点头的那张
- **THEN** 只有第一次被接受：任务仍在等点头，新领取停着计时，点头编号不变；其余都被拒绝，删投影重建后状态相同

#### Scenario: 重放时再核
- **WHEN** 测试写入一条 `task.auto_accepted`，那份结果里有一件没点过头的事
- **THEN** 被拒绝；都点过头的那份被接受，删投影重建后状态相同

### Requirement: 从对话做的事和报的一致
总入口派的、补的、停的任务，和 bot 自己起的任务，MUST 与它那一轮的结束在同一批里写，并和结束里写的每一项按角色、对话、任务、操作、哪几句一对一，多一件少一件都整批不收；每件只能由做它的那一次领取报，MUST NOT 算到后来的领取或轮次；同一张任务上报的先后 MUST 和做的一致。从对话起的任务、总入口补和停的任务 MUST 与对话同一个项目。使用者转成任务的，依据 MUST 只是他自己说过的句子；选中的句子所在的、还没回的几轮 MUST 在同一批里都结束，没选中的重新排队。总入口正在回时，这个对话里给它的新话 MUST 并进那一轮。重建投影后 SHALL 再查一遍，有该重新排队却没排的，MUST 按账本不一致处理。

#### Scenario: 从对话做的事和报的对不上
- **WHEN** 总入口在一批里派两张只报一张；补的是第 2、3 句却只报第 2 句；单独建单、不和那一轮的结束一起写；停一张编号对得上、却在另一个项目里的任务；换领取或换轮次之前补的一句，算到之后的结束里；对同一张任务先补后停，却报成先停后补
- **THEN** 都整批被拒，账本序号不变；逐条对上的那一批被接受

#### Scenario: 转成任务漏了一轮
- **WHEN** 使用者从两轮没回的话里各选一句转成任务，只结束其中一轮；或者依据里有一句是 bot 说的、或还没有的
- **THEN** 都整批被拒；两轮一起结束、剩下的重新排上，才被接受

## MODIFIED Requirements

### Requirement: 交付任务的状态转换
交付任务 SHALL 只按以下事件转换：领取 `queued → running`；提交结果单 `running → verifying`；签收、自动完成 `verifying → done`；退回 `verifying → running`；退回自动完成 `done → queued`；提问或报卡住 `running → blocked`；回答 `blocked → running`；报失败 `running → failed`，等点头时为 `blocked → failed`；取消 任何非终态 `→ cancelled`；手动重试 `failed → queued`；工作流重做 `done → queued`、换人 `failed → queued`（只对带工作流来源的任务）；领取到期 `running → blocked`；试单结束、审查自动结束、换手的去向见各自的条目。`verifying → running` MUST 只能由退回或换手触发。不经签收进入 `done` MUST 只能是自动完成、试单主任务的试单结束，或自动化审查任务的自动结束。

#### Scenario: 等验收时报失败
- **WHEN** 交付任务处于 `verifying`，写入 `task.failed`
- **THEN** 写入被拒绝，任务保持 `verifying`；托管任务在 `verifying` 写入 `task.failed` 照常成功

#### Scenario: 到期的任务不能被回答解除
- **WHEN** 交付任务因领取到期处于 `blocked`，分别写入 `task.unblocked`、独立的 `task.replied` 和带回答的 `task.unblocked`
- **THEN** 写入都被拒绝，错误码为 `invalid_transition`，任务保持 `blocked`；对普通卡住的任务写一条带卡住原因 `claim_expired` 的 `task.blocked` 同样被拒绝

#### Scenario: 普通任务不能用试单结束
- **WHEN** 对一张不带试单标记、处于 `verifying` 的交付任务写入试单结束
- **THEN** 写入被拒绝，任务保持 `verifying`

#### Scenario: 终态不能换手
- **WHEN** 对一张 `done` 的交付任务写入 `task.handed_off`
- **THEN** 写入被拒绝，任务保持 `done`

#### Scenario: 普通任务不能自动结束
- **WHEN** 对一张不带 `automation`、带 `automation.open` 为 `triage`、或只是约定名叫 `review` 的普通 `verifying` 交付任务写入 `task.auto_closed`；或写入者不是中枢；或 `review_submitted` 不在同一批里紧跟 `task.submitted` 与 `task.checked`
- **THEN** 写入都被拒绝，任务保持 `verifying`

#### Scenario: 伪造的自动完成
- **WHEN** 分别写入 `task.auto_accepted`：写入者是使用者或角色；合同没有写要不要亲自看，或写了要看而没有一件点过头的重要动作；约定带人工确认；取证没通过、没测成或还在查；编号不是当前待验收的那份；任务是试单或自动审查；没有和检查或取证结论同批
- **THEN** 都被拒绝，任务保持原状，账本序号不变

#### Scenario: 只有自动完成的能这样退回
- **WHEN** 分别对本人签收过的、试单、自动审查结束的 `done` 任务写原因为 `owner_return` 的 `task.requeued`；再对自动完成的任务由中枢或角色写、指给没交过这一版的角色、用旧的提交编号写
- **THEN** 都被拒绝，任务保持 `done`

#### Scenario: 普通任务不能走工作流的转换
- **WHEN** 中枢对一张没有来源的 `done` 任务写原因 `flow_rework` 的 `task.requeued`，对一张没有来源的 `failed` 任务写 `flow_backup`
- **THEN** 都被拒绝，任务状态不变
