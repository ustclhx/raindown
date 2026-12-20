# Spec Delta

## ADDED Requirements

### Requirement: 执行配置的叫法
`config/roles/<name>.yaml` 定义的托管执行参数 SHALL 在界面、命令行说明和文档里称为"执行配置"，"角色"一词只指接单身份（`config/principals/<标识>.yaml`）。代码中的 `config/roles/`、任务合同的 `role` 字段与已有命令名保持不变。执行配置的名字与角色的标识可以相同，两者互不影响。`role:` 成为保留前缀后，名为 `role:<名字>` 的执行配置 MUST 被拒绝加载，提示改名——这是有意收紧，其余旧名字不变。

#### Scenario: 同名
- **WHEN** 同时存在执行配置 `dev`（`config/roles/dev.yaml`）与角色 `dev`（`config/principals/dev.yaml`）
- **THEN** `raindown doctor` 不报冲突；实际加载后，托管任务按执行配置 `dev` 解析执行参数并跑完，结果与本变更前同一任务一致，角色凭据按角色 `dev` 认证

#### Scenario: 文档里的叫法
- **WHEN** 检查 `docs/` 下全部文档、网页文字、命令帮助和错误说明
- **THEN** 指托管执行参数的地方都写作"执行配置"，代码名原样保留
