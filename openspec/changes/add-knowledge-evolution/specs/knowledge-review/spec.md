# knowledge-review Delta

## MODIFIED Requirements

### Requirement: 提一份知识差异
开了 `kb_propose` 能力的角色 SHALL 能用 `kb_propose` 提一份知识差异（建议 `kind: kb_diff`，经 `POST /v1/suggestions`，不新增接口）：输入 `path`（规范、内部知识或技能里的一个文件）、`why`，以及 `after`（新的全文）、`edits`（1–10 处 `{find, replace}`）、`append`（`{text, sources?, aliases?, verified_on?}`）三选一，可选 `from_task`、`replaces`。一份差异只改一个文件。`edits` 由中枢对当前提交里的全文依次替换；`append` 只用于已有条目，由中枢把 `text` 写在文末、前面空一行，`sources` 与 `aliases` 只增加没有的项，`verified_on` 换成给的日期，头部其余各项 MUST 逐字节不变，这种知识不能写的项写明是哪一项，规范不能用 `append`；头部的写法换不回原文时 MUST 拒绝并写明请本人改，不重排。行尾是回车加换行的文件两者都拒绝并写明原因。两者都先按这个角色读取知识的范围取目标（看不到、所属技能文件数超限与不存在返回相同），原文里有对它隐藏的内容时不看提交的内容就拒绝，全文、基线、技能根与能否自动生效的判定 MUST 取自同一个提交；`find` 不能为空，按字面匹配，MUST 恰好出现一次，否则返回 `validation_failed` 并写明第几处、出现几次；算出的全文走与 `after` 相同的全部检查，账本、审阅与批准只认全文，用 `edits` 或 `append` 提的角色读回时只看到目标、理由和状态。`from_task` 只要求提议者能看到该任务，不要求同项目。知识差异的提出和批准在建议接口把 `validation_failed` 返回为 400，其他接口沿用原来的处理。建议接口入口要求调用方有任一建议类能力，解析请求体后按 `kind` 判对应能力（`kb_diff` 要 `kb_propose`，`task` 要 `task_propose`），异步读取之后再核一次；跨种取代返回 `invalid_arguments`。`workspace` 由中枢从目标推导，提议者不能填。中枢依次检查：路径合规且属于可信三级（`invalid_path`）；推导出的项目在角色范围内；已有条目的 `workspace` 没被改；`after` 按目标级的模式校验（`validation_failed`，不回显值）；疑似密钥（`secret_detected`）；`sources` 里引用的条目先判范围再判存在；基线取当前 `brain` 提交里这个文件内容的摘要。`after` 的上限等于这一级的文件上限（规范 4 KiB，其余 64 KiB）；提议、显示、写入用清洗后的同一份 UTF-8 字节。

#### Scenario: 提一条新规范
- **WHEN** 能进 `ws/demo` 与 `ws/global`、有 `kb_propose` 的角色提 `norms/report-how-verified` 的修改，`after` 是 `version: 2` 的全文
- **THEN** 账本多一条 `kind: kb_diff` 的待批建议，`base` 是当前提交里这份文件的 sha256，`touches` 是 `[spec]`；`brain/` 没有变化；看板"等你"出现"知识修改：报告怎么核实"（写标题，不写标识）

#### Scenario: 没有全局范围的角色提全局规范
- **WHEN** 只能进 `ws/demo` 的角色提一条全局规范（不写 `workspace`）的差异
- **THEN** 被拒，与提一个不存在项目的差异返回相同的错误

#### Scenario: 只有 kb_propose 的整理员
- **WHEN** 只开了 `kb_propose` 的角色分别提 `kind: kb_diff` 和 `kind: task` 的建议
- **THEN** 前者成功；后者返回 403 `forbidden`；两种能力都开的角色两种都能提，都没开的入口就被拒

#### Scenario: 提差异写外部调研
- **WHEN** 角色以 `research/demo/r-0123456789ab` 为路径提差异
- **THEN** 返回 `invalid_path`，账本没有新事件

#### Scenario: 用差异改项目
- **WHEN** 角色提一份把 `internal/domains/example-com` 的 `workspace` 从 `ws/demo` 改成 `ws/other` 的差异
- **THEN** 返回 `validation_failed`，说明换项目只能由本人用 resource transfer

#### Scenario: 只改一段
- **WHEN** 角色用 `edits` 把一条 200 行的内部知识里的一句话换掉
- **THEN** 账本里存的全文只有那一句不同，审阅页的差异只有那一处；`find` 写成出现两次的文字时返回 `validation_failed`，写明第 1 处出现了 2 次

#### Scenario: 用 edits 试探看不到的条目
- **WHEN** 只能进 `ws/demo` 的角色对 `ws/other` 的条目提 `edits`，`find` 分别写成里面有的和没有的文字
- **THEN** 两次都返回与条目不存在相同的说明

#### Scenario: 补一段并加一条出处
- **WHEN** 一条笔记已有一条出处；角色不知道头部原文怎么写，用 `append` 补一段，`sources` 写一张本人签收过、它看得到的本项目任务
- **THEN** 建议的 `lane` 是可以自动生效；全文里原正文不变，新的一段在文末、前面空一行；头部除 `sources` 外逐字节不变，`sources` 只多这一条

#### Scenario: 用 append 写这种知识没有的项
- **WHEN** 角色对一个技能提 `append`，带了 `verified_on`
- **THEN** 返回 `validation_failed`，写明技能不能写 `verified_on`，账本没有新事件

#### Scenario: 头部写成单行花括号
- **WHEN** 一条笔记的头部全写在一行花括号里，角色用 `append` 补一段并加一条出处
- **THEN** 返回 `validation_failed`，写明请使用者来改，账本没有新事件；只补正文、不动头部的可以提

### Requirement: 只有本人能批知识差异与技能
批准、驳回知识差异 SHALL 只有本人能做；唯一的例外是本人开启自动生效之后，中枢按 `knowledge-evolution` 写死的范围让差异生效，它不算批准、不冒充本人认可。规范、技能、决策、计划和项目说明 MUST NOT 有这个例外：使用者令牌降级的身份返回 403 `user_only`；角色（含代交身份、能读外部内容的角色、开了任何能力的角色）、派工令牌返回 403 `forbidden`；角色会话没有这两个工具（`unknown_tool`）；本机 agent 在命令行执行 `raindown suggestion approve` 受策略动作 `suggestion.decide` 约束，只由显式规则放行。被拒时账本与 `brain/` 都不变。

#### Scenario: 各种身份批规范
- **WHEN** 一份规范差异待批；角色凭据、代交身份、能读外部内容的角色、降级身份、派工令牌分别以与本人相同的请求体调批准
- **THEN** 每次都被拒，账本没有 `suggestion.approved`，`brain` 没有新提交；本人用同一请求体随后批准成功
