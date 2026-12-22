## MODIFIED Requirements

### Requirement: 能力分类
系统 SHALL 用一张写死在代码里的表把每项能力归到一个类别：`task_create` 为动手类，`task_propose` 与 `kb_propose` 为建议类，`data_put` 与 `kb_research` 为记录类，`data_query` 为读类。开了某项能力的角色，会话里多出同名工具，工具的名字和说明写死在代码里（`kb_propose`："提交一份知识修改，等使用者批准"；`kb_research`："写一条外部调研（未核实，默认查不到）"）；没开任何能力的普通角色 MUST 仍只有六个工具。能力表里新增一项而没有归类 MUST 无法通过类型检查。`kb_research` 另受"能写外部调研的角色必须能读外部内容"约束（见 `research-isolation`）。

#### Scenario: 普通角色的工具不变
- **WHEN** 一个没开任何能力的角色连上网络入口列出工具
- **THEN** 工具恰好是原来的六个；开了 `data_query` 与 `task_propose` 的角色恰好多这两个；开了 `kb_propose` 的整理员恰好多 `kb_propose`

#### Scenario: 能力没有归类
- **WHEN** 有人在能力表里加了一项 `kb_tidy` 却没写类别
- **THEN** 类型检查失败
