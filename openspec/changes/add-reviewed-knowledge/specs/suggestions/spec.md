## MODIFIED Requirements

### Requirement: 与知识差异共用的部分
建议的事件 SHALL 以 `kind` 区分内容：`kind: task`（要做的一件事）与 `kind: kb_diff`（一份知识差异，见 `knowledge-review`）。编号格式、提的角色、项目、理由、来源标记、内容摘要、取代、事件外层（创建、批准、驳回、被取代）、只有本人能批、指纹批准与 `suggestion_changed`、未处理条数上限和收件箱条目格式，对两种 `kind` 同样适用；内容、批准的效果（`kind: task` 的效果含任务编号，`kind: kb_diff` 的效果含路径、`brain` 提交号与写入内容的摘要）和指纹里的版本信息按 `kind` 各自定义。写入收口 MUST 核对 `kb_diff` 批准效果里的路径与内容一致；重放只校验此前事实，不读 git。批准按已存的建议种类解析。任务建议省略执行人、只读时分别按不指派、可改动重算指纹，和本人看到的组合不符时返回 409 `suggestion_changed`，不建任务。

#### Scenario: 未知的种类
- **WHEN** 测试夹具向账本写入 `kind` 不是 `task` 或 `kb_diff` 的建议事件
- **THEN** 账本拒绝写入

#### Scenario: 效果与内容不符
- **WHEN** 测试夹具写入一条 `kb_diff` 建议的批准事件，`effect.path` 与内容的 `path` 不同
- **THEN** 账本拒绝写入
