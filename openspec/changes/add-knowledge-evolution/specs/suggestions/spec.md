# suggestions Delta

## MODIFIED Requirements

### Requirement: 只有本人能批或驳回
批准和驳回 SHALL 只能由使用者本人（网页会话或未降级的本人令牌）做；降级身份 MUST 返回 403 `user_only`，角色凭据（含代交凭据）MUST 返回 403 `forbidden`，账本不变。已批、已驳、已被取代的建议再批或驳回返回 409 `suggestion_closed`。驳回可附理由；驳回标了"按规则可以自动生效"的知识差异时 MUST 选"内容有误"或"不需要"，另记一条判断，驳回事件的载荷不变。知识差异自动生效的例外见 `knowledge-evolution`；要做的事（`kind: task`）没有例外。批准与驳回都关闭收件箱条目。

#### Scenario: 人带的助手代批
- **WHEN** 人参与类别角色的代交凭据调用批准
- **THEN** 返回 403 `forbidden`，建议仍待处理

### Requirement: 与知识差异共用的部分
建议的事件 SHALL 以 `kind` 区分内容：`kind: task`（要做的一件事）与 `kind: kb_diff`（一份知识差异，见 `knowledge-review`）。编号格式、提的角色、项目、理由、来源标记、内容摘要、取代、事件外层（创建、批准、驳回、被取代）、只有本人能批、指纹批准与 `suggestion_changed`、未处理条数上限和收件箱条目格式，对两种 `kind` 同样适用；内容、批准的效果（`kind: task` 的效果含任务编号，`kind: kb_diff` 的效果含路径、`brain` 提交号与写入内容的摘要）和指纹里的版本信息按 `kind` 各自定义。`kind: kb_diff` 另可由中枢记为自动生效（效果与批准相同，见 `knowledge-evolution`），状态同为已批准，并记明是谁让它生效；`kind: task` MUST NOT 自动生效。写入收口 MUST 核对 `kb_diff` 批准与自动生效的效果里的路径与内容一致；重放只校验此前事实，不读 git。批准按已存的建议种类解析。任务建议省略执行人、只读时分别按不指派、可改动重算指纹，和本人看到的组合不符时返回 409 `suggestion_changed`，不建任务。

#### Scenario: 未知的种类
- **WHEN** 测试夹具向账本写入 `kind` 不是 `task` 或 `kb_diff` 的建议事件
- **THEN** 账本拒绝写入

#### Scenario: 效果与内容不符
- **WHEN** 测试夹具写入一条 `kb_diff` 建议的批准事件，`effect.path` 与内容的 `path` 不同
- **THEN** 账本拒绝写入
