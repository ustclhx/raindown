## MODIFIED Requirements

### Requirement: 决策给度量留位置
`type: decision` 的内部知识 SHALL 必填 `status`（`proposed`、`approved`、`rejected`、`superseded`）、`expected_outcome`（1–2000 字），`proposed` 以外必填 `decided_on`。键 `measure` 与 `judge_on` SHALL 按 decision-outcomes"决策里的度量"校验后接受；键 `verdict` MUST 被拒绝，错误说明"成效结论由 Raindown 到期算出、记在账本里，不能写在文件里"。字段说明与导出的模式 SHALL 随之更新。

#### Scenario: 提前写判定
- **WHEN** 一条决策写了 `verdict: met`
- **THEN** 返回 `validation_failed`，说明成效结论由 Raindown 到期算出、不能写在文件里

#### Scenario: 写度量
- **WHEN** 一条已批准的决策写了合法的 `measure` 与 `judge_on`
- **THEN** 校验通过

#### Scenario: 度量写成一句话
- **WHEN** 一条决策写了 `measure: x`
- **THEN** 返回 `validation_failed`；手改进仓库的同样写法由巡检报为无效
