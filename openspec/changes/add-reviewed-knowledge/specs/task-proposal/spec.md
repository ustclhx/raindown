## MODIFIED Requirements

### Requirement: 接受时记录决策
提案带决策字段时，接受 SHALL 以 user 身份写入内部知识 `internal/decisions/<日期>-<slug>-<提案标识>.md`：`type: decision`、`status: approved`、`expected_outcome`、`decided_on`（接受当天）、`workspace`、`sources: [task:<任务编号>]`、`verified_on` 为空；提案里的指标与回看日期写进正文。任务合同 `context` MUST 引用该决策。

#### Scenario: 生成决策条目
- **WHEN** 用户接受带决策字段的提案
- **THEN** brain 中新增 `internal/decisions/` 下的决策条目并提交，按新格式校验通过，任务合同 `context` 包含其路径

## REMOVED Requirements

### Requirement: 决策到期回看
**Reason**: 新格式的决策没有回看日期，扫描永远找不到到期的决策；到期判定由决策度量那一步重做。
**Migration**: 见本文件新增的"决策回看停用"。

## ADDED Requirements

### Requirement: 决策回看停用
中枢的回看扫描 SHALL 不对新格式的决策产生 `decision.review_due`，`decision_review` 也不再被调用；旧账本里已有的 `decision.review_due` 照常重放。

#### Scenario: 新格式决策不触发回看
- **WHEN** `brain` 里有一条 `status: approved` 的 `type: decision` 内部知识，中枢跑一次回看扫描
- **THEN** 账本没有 `decision.review_due`，supervisor 没有被唤醒
