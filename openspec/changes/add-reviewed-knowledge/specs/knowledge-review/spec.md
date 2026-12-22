## ADDED Requirements

### Requirement: 提一份知识差异
开了 `kb_propose` 能力的角色 SHALL 能用 `kb_propose` 提一份知识差异（建议 `kind: kb_diff`，经 `POST /v1/suggestions`，不新增接口）：输入 `path`（规范、内部知识或技能里的一个文件）、`after`（新的全文）、`why`，可选 `from_task`、`replaces`。一份差异只改一个文件。中枢依次检查：路径属于可信三级且合规（外部调研、旧格式路径、保留名一律 `invalid_path`）；条目的项目在角色范围内（全局条目要求角色范围里有 `ws/global`）；`after` 按目标级的模式校验（`validation_failed`，逐字段说明，不回显值）；疑似密钥（`secret_detected`）；`sources` 里引用的条目对提议者存在；然后读当前 `brain` 提交里这个文件的摘要作为基线 `base`（新建为空）。`after` 先按建议的清洗规则处理，入账、展示、写入用同一份字符串；规范文件不超过 2 KiB，其余不超过 32 KiB。待批条数上限与任务建议共用。

#### Scenario: 提一条新规范
- **WHEN** 能进 `ws/demo` 且有 `kb_propose` 的角色提 `norms/report-how-verified` 的修改，`after` 是 `version: 2` 的全文
- **THEN** 账本多一条 `kind: kb_diff` 的待批建议，`base` 是当前提交里这份文件的 sha256；`brain/` 没有变化；收件箱与看板"等你"出现"知识修改：norms/report-how-verified"

#### Scenario: 提差异写外部调研
- **WHEN** 角色以 `research/demo/r-0123456789ab` 为路径提差异
- **THEN** 返回 `invalid_path`，账本没有新事件

#### Scenario: 范围外的条目
- **WHEN** 只能进 `ws/demo` 的角色提一份属于 `ws/other` 的内部知识差异，再提一份不存在的项目的
- **THEN** 两次返回逐字节相同的错误

### Requirement: 看到的就是要写进去的
本人 SHALL 在建议页与 `raindown suggestion show` 看到知识差异的目标级、路径、基于当前提交的统一差异、理由和来源提示；带来源标记的差异全文按外部内容出口处理。差异内容入账后不变。批准时中枢在写锁内依次：①当前提交里这个文件的摘要不等于 `base` → 409 `kb_base_changed`（"这个条目在差异提出后又改过了，这份差异不能再合入；请驳回，或让它按新内容重提"）；②按显示时的同一组输入重算指纹，不同 → 409 `suggestion_changed`；③按当前文件再校验一次（引用的条目、交付约定、规范预算）；④写文件、重生成 `index.md`、追加 `log.md` 一行 `approve`、提交（说明 `approve sg-<编号> <路径>`）；⑤账本写 `suggestion.approved`，效果为 `{kind: 'kb_diff', path, commit, after_digest}`，关闭收件箱条目。①②③任一失败时 `brain/` 与账本都不变。

#### Scenario: 看过之后基线变了
- **WHEN** 本人打开一份差异的页面，之后本人又直接改了同一个文件并提交，再点批准
- **THEN** 返回 409 `kb_base_changed`，页面把批准按钮换成那句说明；文件内容是本人后来改的那版；账本里这条建议仍待批

#### Scenario: 看过之后差异被取代
- **WHEN** 本人打开差异 A 的页面，角色随后提了取代 A 的差异 B，本人点批准 A
- **THEN** 返回 409 `suggestion_changed` 或 `suggestion_closed`，`brain/` 没有提交

#### Scenario: 批准后文件就是显示的那份
- **WHEN** 本人批准一份差异
- **THEN** `brain` 新增一次提交，说明含 `approve sg-<编号>`；写进去的文件 sha256 等于 `after_digest`，与建议页显示的全文逐字节相同；`suggestion.approved` 的 `effect.commit` 是这次提交

### Requirement: 批准中断后补完
批准时如果④已提交而⑤还没写账本中枢就停了，本人 SHALL 能再次批准同一条建议完成它：当前提交里这个文件的摘要等于 `after_digest`、且这个路径最近一次提交的说明是 `approve sg-<同一编号>` 时，中枢不再写文件，直接用那次提交补写⑤。其他情况按①处理。

#### Scenario: 提交后、记账前停机
- **WHEN** 测试替身让批准在提交成功后、写账本前抛错；重启后本人再批准同一条
- **THEN** 第二次批准成功，`brain` 没有新提交，账本的 `effect.commit` 等于第一次的提交号，收件箱条目关闭

### Requirement: 只有本人能批知识差异与技能
批准、驳回知识差异 SHALL 只有本人能做：使用者令牌降级的身份返回 403 `user_only`；角色（含代交身份、能读外部内容的角色、开了任何能力的角色）、派工令牌、唤醒令牌、主管会话返回 403 `forbidden` 或 `unknown_tool`；本机 agent 在命令行冒充本人执行 `raindown suggestion approve` 受策略动作 `suggestion.decide` 约束，只由显式规则放行。被拒时账本与 `brain/` 都不变。

#### Scenario: 各种身份批规范
- **WHEN** 一份规范差异待批；角色凭据、代交身份、主管会话、降级身份、派工令牌分别调批准
- **THEN** 每次都被拒，账本没有 `suggestion.approved`，`brain` 没有新提交；本人随后批准成功

### Requirement: 外部来源的差异批准后
引用外部调研、或由能读外部内容的角色提出、或 `from_task` 带来源标记的知识差异 SHALL 带来源标记；差异的 `sources` MUST 列出它引用的每一条外部调研的标识，没列全时提议返回 `validation_failed`。本人批准后：建议与它的历史仍带标记；`suggestion.approved` 记 `provenance_cleared: true`；写进 `brain/` 的文件不带任何标记，是否可信由所在的级决定；被引用的外部调研本身不变、仍未核实。没有任何计数、定时或规则会改外部调研的级。

#### Scenario: 引用外部调研的差异
- **WHEN** 有资格的角色提一份内部知识差异，`sources` 列了 `research/demo/r-0123456789ab`，本人批准
- **THEN** 建议带 `kb:research/demo/r-0123456789ab` 的标记；批准事件 `provenance_cleared: true`；写进去的文件 `sources` 含该标识；那条外部调研文件没有变化

#### Scenario: 引用多次也不升级
- **WHEN** 同一条外部调研被 5 份已批准的差异引用
- **THEN** 它仍在 `research/` 目录、仍标"未核实"，默认检索仍查不到它

### Requirement: 旧提案流程整体替换
修改提案（`state/proposals/`、`kb_proposals_list|diff|accept|reject`、收件箱 `prop.<编号>` 条目、策略动作 `proposal.decide`）SHALL 整体去掉，由知识差异替代，不并存。收件箱来源 `proposal` 只为重放历史保留，MUST NOT 再产生新条目。

#### Scenario: 旧命令不存在
- **WHEN** 运行 `raindown kb proposals list`，或 MCP 会话按名调用 `kb_proposals_accept`
- **THEN** 前者是用法错误（退出码 2），后者返回 `unknown_tool`

#### Scenario: 旧账本照常重放
- **WHEN** 一份含 `proposal` 来源收件箱条目的旧账本重建投影
- **THEN** 重建成功，旧条目照原样显示
