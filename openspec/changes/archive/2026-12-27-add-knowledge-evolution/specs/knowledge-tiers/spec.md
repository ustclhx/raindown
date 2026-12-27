# knowledge-tiers Delta

## MODIFIED Requirements

### Requirement: 谁能写哪一级
统一写入路径 SHALL 在最前面按目标的级裁决：规范、内部知识、技能只有本人能写（命令行 `raindown kb write|remove`、网页知识页的新建与编辑、批准一份知识差异；另有本人开启后中枢在写死的范围内让差异生效，见 `knowledge-evolution`），其他身份返回 `ai_forbidden_file`；任何身份经普通写入口写 `research/` 返回 `invalid_path`，外部调研只能经外部调研写入函数写到中枢生成的路径；删除外部调研只有本人能做。改一条已有规范时 `version` MUST 比当前提交里的大，否则 `validation_failed`。改一个已有条目时 `workspace` MUST 与当前提交里的相同（换项目只走 `resource_transfer`，且只对资源开放），否则 `validation_failed`。本人写入的命令行操作受策略动作 `kb.write` 约束。新增写入口而没有登记进写入矩阵时，守卫测试 MUST 失败。

#### Scenario: 角色直接写规范
- **WHEN** 一个角色绕过提差异，直接请求写 `norms/commit-checks`
- **THEN** 返回 `ai_forbidden_file`，`brain/` 没有提交

#### Scenario: 普通写入口写外部调研
- **WHEN** 本人运行 `raindown kb write research/demo/r-0123456789ab --file x.md`
- **THEN** 返回 `invalid_path`，提示用 `raindown kb research add`

#### Scenario: 改规范没加版本
- **WHEN** 当前提交里 `norms/commit-checks` 是 `version: 2`，本人改了正文仍写 `version: 2`
- **THEN** 返回 `validation_failed`，说明要把 version 加 1

#### Scenario: 直接写改了项目
- **WHEN** 当前提交里 `internal/domains/example-com` 属于 `ws/demo`，本人用 `raindown kb write` 写入 `workspace: ws/other` 的新内容
- **THEN** 返回 `validation_failed`，提示用 `raindown resource transfer`；`brain/` 没有提交

#### Scenario: 写入矩阵
- **WHEN** 跑写入矩阵测试
- **THEN** 每个写入口 × 每一级 × 本人与角色的每一格结果都与登记表一致；在 `core/src/write/` 新导出一个写函数而不登记时测试失败并写明该怎么补
