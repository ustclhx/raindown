# task-ledger Delta

## ADDED Requirements

### Requirement: 知识演进的事件
账本 SHALL 认识六种新事件，载荷模式严格：`kb.missed`、`suggestion.auto_approved` 写入者只能是 `hub`；`suggestion.restored` 是 `hub`；`suggestion.judged`、`suggestion.reverted` 只能是 `user`；`knowledge.auto_apply` 的写入者与载荷里的 `by` 一致。写入收口 MUST 核对：自动生效的建议此前待批、标了可以自动生效、开关是开着的，效果的路径与内容一致；`suggestion.judged` 紧跟同批对同一条、标了可以自动生效的建议的 `suggestion.approved` 或 `suggestion.rejected`；退回的建议此前已批准且没退过；恢复结果只能跟在退回之后、每份一条；中枢停用时此前或同批有越线的事实。`suggestion.created` 可带中枢写的 `lane`，它 MUST NOT 进内容摘要与批准指纹；没有 `lane` 的旧记录一律按要本人批。已有事件只多五处可选字段：知识差异的 `lane` 与 `by_edits`（只标明是用 `edits` 或 `append` 提的，MUST NOT 存提交的内容）、结果单的 `knowledge`、自动建单带的线索标识、日报知识一节的 `auto`；没有它们的旧记录原样可读，批准与驳回的载荷不变。

投影 `suggestions` SHALL 多记 `lane`、判断、算不算样本、退回与恢复结果；这些不是新的状态，原有各列的取值不变。重放不读文件、git、权限和时钟；旧数据目录升级在一个事务里重建重放，失败整体回滚、中枢不启动。

#### Scenario: 混合账本重建
- **WHEN** 一个账本里既有升级前的建议，又有自动生效、带判断的驳回、退回和开关，删掉投影重建
- **THEN** 重建前后逐行相同，升级前待批的那条用原来的指纹仍能批准

#### Scenario: 不合规的事件
- **WHEN** 测试分别构造：角色写自动生效；对没标可以自动生效的建议写自动生效；开关没开时写自动生效；单独写一条判断；同一条退回两次；本人的开关写成中枢写的
- **THEN** 都整批回滚，账本序号不变
