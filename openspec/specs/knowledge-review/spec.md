# knowledge-review Specification

## Purpose

角色想改规范、内部知识或技能，只能提一份完整的修改；使用者本人看过与现状逐行对比的差异后批准或驳回，批下去的就是看到的那一份，中途停机也能补完且不重做。

## Requirements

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

### Requirement: 审阅只读，批的就是显示的那份
本人 SHALL 在建议页与 `raindown suggestion show` 看到知识差异的目标级、路径、从当前提交到 `after` 的完整差异（新增、删改、末尾换行都能看出）、理由和来源提示。审阅时 MUST NOT 能修改正文：页面只有批准与驳回，批准请求只带建议编号与指纹，不接受正文。指纹覆盖编号、级、路径、项目、基线、`after` 的摘要和技能根的版本；正文没变但技能根的 `SKILL.md` 改了，指纹也变。建议详情对提议的角色按它当前的可见范围构造，不含基线、效果和提交号。 角色可见列表、详情、事件都不直接透传原始 after、摘要、指纹和 via 中无权读的标识。即使同一提议人事后被移出引用项目，仍按当前权限生成可见内容。

#### Scenario: 批准请求夹带正文
- **WHEN** 本人的批准请求里多带了一个 `after` 字段
- **THEN** 返回 `invalid_arguments`，建议仍待批

#### Scenario: 技能根变了
- **WHEN** 本人打开一份改 `skills/hello/scripts/hello.sh` 的差异，之后 `skills/hello/SKILL.md` 被本人改过并提交，再点批准
- **THEN** 返回 409 `suggestion_changed`，`brain/` 没有新提交

### Requirement: 批准的顺序与一致性
批准、本人直接写、资源转移、驳回、取代 SHALL 持同一把写锁。批准时锁内依次：①按提交说明末尾的批准标记行查找这条建议已完成的提交，找到并核对一致就直接补记批准；②目标文件、`index.md`、`log.md` 在当前提交、暂存区、工作区三处必须一致（新建时三处都不存在，含未跟踪文件），不一致就拒绝并说明"有未提交的改动，先提交或还原"，续做例外按下述逐处检查；③当前提交里这个文件的摘要不等于基线 → 409 `kb_base_changed`；④重算指纹不同 → 409 `suggestion_changed`，再按当前文件校验一次（含规范预算）；⑤写文件、重生成 `index.md`、追加 `log.md` 一行 `approve`、提交，提交说明最后一行是 `Raindown-Approval: sg-<编号> <指纹>`；⑥提交成功后才写 `suggestion.approved`（效果含路径、提交号、写入内容的摘要）并关闭收件箱条目。②③④任一失败时 `brain/` 与账本都不变，MUST NOT 覆盖本人未提交的改动。409 `conflict` 以 `details.reason` 区分未提交改动（`uncommitted_changes`）、等待补记批准（`approval_pending`）、历史不符（`history_mismatch`）。三处比较包括缺失、内容和文件模式。待提交的目标、索引、日志分别检查，暂存区和工作区各自只允许等于 HEAD 或本次完整预期值，任何第三种状态都拒绝并保留；已写成预期值的不重复写。中断续做也必须先过③④，不能跳过指纹、权限或预算。日志用建议编号识别已写的本次行，只接受同一基线日志加一条匹配记录。只暂存、提交这三个路径，不包含无关暂存项。

#### Scenario: 看过之后基线变了
- **WHEN** 本人打开一份差异的页面，之后本人又直接改了同一个文件并提交，再点批准
- **THEN** 返回 409 `kb_base_changed`，页面把批准按钮换成那句说明；文件内容是本人后来改的那版；账本里这条建议仍待批

#### Scenario: 工作区有未提交的改动
- **WHEN** 一份差异待批，本人在磁盘上改了目标文件但没提交，然后点批准
- **THEN** 拒绝并说明"有未提交的改动，先提交或还原"；磁盘上的改动原样保留，`brain` 没有新提交

#### Scenario: 看过之后差异被取代
- **WHEN** 本人打开差异 A 的页面，角色随后提了取代 A 的差异 B，本人点批准 A
- **THEN** 返回 409 `suggestion_closed`，`brain/` 没有提交；随后批准 B（新指纹）成功

#### Scenario: 批准后文件就是显示的那份
- **WHEN** 本人批准一份差异
- **THEN** `brain` 新增一次提交，最后一行是这条建议的批准标记；写进去的文件 sha256 等于 `after_digest`，与建议页显示的全文逐字节相同；`suggestion.approved` 的 `effect.commit` 是这次提交

### Requirement: 批准中断后补完
批准在任何一步中断后，本人 SHALL 能完成它而不产生第二次提交：写了部分文件、没提交时，重新批准若逐处检查通过就补齐未写项后提交，否则按"有未提交的改动"拒绝；提交了、没记账时，重新批准先按批准标记找到那次提交，核对指纹、写入内容摘要、父提交里的基线都一致后补记批准，这一步先于基线判断；记了账、返回前中断时，重新批准返回已入账的原结果。找到标记却核对不上、或发现历史不完整时，如实提示"请人工核对"，MUST NOT 猜测成功。找到已完成的提交时，这条建议 MUST NOT 被驳回或取代，页面给出"补记批准"。正常提交和恢复都核验实际提交对象、唯一父提交和末行标记，不能把读回时碰巧处于 HEAD 的另一提交当作效果。对技能还核验父树与批准指纹绑定的技能根版本。补记使用当时提交而非后来改过的文件，禁止第二次写文件；已入账按相同指纹返回原效果。读取历史失败时暂停并提示重试。没有标记时，手工提交相同内容也不算批准，仍走普通基线检查。仅凭标记无法区分从未批准与标记已被彻底移除且基线已恢复，不承诺检测这种历史改写。

#### Scenario: 提交后、记账前停机
- **WHEN** 测试替身让批准在提交成功后、写账本前抛错；重启后本人再批准同一条
- **THEN** 第二次批准成功，`brain` 没有新提交，账本的 `effect.commit` 等于第一次的提交号，收件箱条目关闭

#### Scenario: 提交后、记账前去驳回
- **WHEN** 同上中断后，本人不批准而是点驳回
- **THEN** 驳回被拒，页面给出"补记批准"；点它后批准入账

#### Scenario: 写了文件、没提交
- **WHEN** 测试替身让批准在写完目标文件与 `index.md`、提交之前抛错；重启后本人再批准
- **THEN** 接着提交并记账，`log.md` 只多一行 `approve`；若中间本人又改了那个文件，则拒绝并保留本人的改动

#### Scenario: 已入账后重复点击
- **WHEN** 批准已入账、返回前连接断开，本人再点一次批准
- **THEN** 返回与第一次相同的结果，账本与 `brain` 都没有新增

### Requirement: 只有本人能批知识差异与技能
批准、驳回知识差异 SHALL 只有本人能做；唯一的例外是本人开启自动生效之后，中枢按 `knowledge-evolution` 写死的范围让差异生效，它不算批准、不冒充本人认可。规范、技能、决策、计划和项目说明 MUST NOT 有这个例外：使用者令牌降级的身份返回 403 `user_only`；角色（含代交身份、能读外部内容的角色、开了任何能力的角色）、派工令牌返回 403 `forbidden`；角色会话没有这两个工具（`unknown_tool`）；本机 agent 在命令行执行 `raindown suggestion approve` 受策略动作 `suggestion.decide` 约束，只由显式规则放行。被拒时账本与 `brain/` 都不变。

#### Scenario: 各种身份批规范
- **WHEN** 一份规范差异待批；角色凭据、代交身份、能读外部内容的角色、降级身份、派工令牌分别以与本人相同的请求体调批准
- **THEN** 每次都被拒，账本没有 `suggestion.approved`，`brain` 没有新提交；本人用同一请求体随后批准成功

### Requirement: 外部来源的差异批准后
引用外部调研、或由能读外部内容的角色提出、或 `from_task` 带来源标记的知识差异 SHALL 带来源标记；`sources` 里结构化列出的每条外部调研进标记的 `via`（`kb:<标识>`）。`via` 去重后不超过 8 项，超出时提议返回 `validation_failed`，说明一份差异最多能引用几条外部调研。本人批准后：建议与它的历史仍带标记；`suggestion.approved` 记 `provenance_cleared: true`；写进 `brain/` 的文件不带任何标记；被引用的外部调研本身不变、仍未核实。没有任何计数、定时或规则会改外部调研的级。

#### Scenario: 引用外部调研的差异
- **WHEN** 有资格的角色提一份内部知识差异，`sources` 列了 `research/demo/r-0123456789ab` 和一条"用户确认（2026-12-01）"，本人批准
- **THEN** 建议带 `kb:research/demo/r-0123456789ab` 的标记；批准事件 `provenance_cleared: true`；写进去的文件 `sources` 含该标识；那条外部调研文件没有变化

#### Scenario: 引用太多外部调研
- **WHEN** 有资格的角色不带 `from_task` 提差异（标记里已有 `role:` 一项），`sources` 列了 8 条不同的外部调研；再只列 7 条
- **THEN** 前者返回 `validation_failed`，说明这份差异最多还能引用 7 条外部调研；后者成功，`via` 恰好 8 项

#### Scenario: 引用多次也不升级
- **WHEN** 同一条外部调研被 5 份已批准的差异引用
- **THEN** 它仍在 `research/` 目录、仍标"未核实"，默认检索仍查不到它

### Requirement: 旧提案流程整体替换
修改提案（`state/proposals/`、`kb_proposals_list|diff|accept|reject`、本机 `kb_propose`、收件箱 `prop.<编号>` 条目、策略动作 `proposal.decide`）SHALL 在知识库换成四级的同一个版本里整体去掉，不留新旧两套。收件箱来源 `proposal` 只为重放历史保留，MUST NOT 再产生新条目。

#### Scenario: 旧命令不存在
- **WHEN** 运行 `raindown kb proposals list`，或 MCP 会话按名调用 `kb_proposals_accept`
- **THEN** 前者是用法错误（退出码 2），后者返回 `unknown_tool`

#### Scenario: 旧账本照常重放
- **WHEN** 一份含 `proposal` 来源收件箱条目的旧账本重建投影
- **THEN** 重建成功，旧条目照原样显示

### Requirement: 批完一条到下一条
本人在网页上批准（含补记批准）或驳回一份知识差异成功后，同一个项目还有别的待批知识差异时 SHALL 直接打开下一条：按提交时间取排在刚处理的那条后面的第一条，后面没有了从最早的接着。打开的页面最上面 SHALL 写明刚才那条是已批准还是已驳回、它的标题（能点回去看）和同项目还有几条待批。没有下一条时 SHALL 留在刚处理的那一条，写明都批完了。刚处理的编号写在地址里，结果 MUST 从账本读出；这个编号不是同项目的、还没处理的、不是本人处理的或已经退回的，MUST NOT 显示结果。没有脚本时同样可用，刷新 MUST NOT 重复提交。没批成、没驳成的留在原页。每一条仍 MUST 单独看差异、带自己的指纹批准，不提供批量批准。任务建议批准或驳回后去哪一页不变。

#### Scenario: 连着批
- **WHEN** 同一个项目先后有甲、乙、丙三份待批，本人批准乙，再驳回打开的那一条
- **THEN** 批准后打开丙，写着"已批准：乙"和还有 2 条；驳回丙后打开甲，写着"已驳回：丙"和还有 1 条

#### Scenario: 最后一条
- **WHEN** 本人批准这个项目最后一份待批的，另一个项目还有一份待批
- **THEN** 留在刚批准的那一条，写着这个项目的知识修改都批完了；另一个项目的不打开、仍待批

#### Scenario: 刷新下一条的页面
- **WHEN** 批准后到了下一条，本人刷新页面
- **THEN** 提示仍写刚才那条的结果，下一条仍待批，账本没有新事件
