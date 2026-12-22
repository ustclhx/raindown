## ADDED Requirements

### Requirement: 采样记下探测判据
计划探测与本人手动探测写的采样 SHALL 在探测细节里多记一项 `criteria`：这次探测出发与返回时核对过的判据摘要（与已有的核对同一个值）。它只用于认出"探测的地址或期望中途改过"，不出现在角色看到的数据里，不进账本。升级前写的采样没有这一项。

#### Scenario: 改地址前后
- **WHEN** 本人在两次计划探测之间改了探测地址
- **THEN** 前后两条采样的 `criteria` 不同；只改探测间隔时相同

#### Scenario: 角色查数据
- **WHEN** 开了 `data_query` 的角色查这个探测数据源
- **THEN** 返回里不带 `criteria`
