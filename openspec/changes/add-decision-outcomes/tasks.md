# Tasks

## 分工与依赖

每节一个人、一个合并请求。"难"的节由主管亲自验收：读 diff、自己跑测试、逐条核对完成标准。"第 5 步"指 `add-reviewed-knowledge`，"第 4 步"指已归档的 `add-observations-and-triage`。依赖按第 5 步各节**规划要改的文件**排（见"共改文件"），本变更任何一节都不要求改第 5 步正在写的文件。

| 节 | 内容 | 难度 | 依赖（必须先合并） | 能否现在开工 |
|---|---|---|---|---|
| 1 | 定死数据结构（纯函数，不接线）：度量模式、能否定下、一天的统计、判定、人话、三种事件载荷 | 难 | — | **能** |
| 2 | 采样记判据摘要；采样库加按身份与时间段取计数用字段的读函数 | 易 | — | **能** |
| 3 | 决策头部启用 `measure`、`judge_on`，`verdict` 换说明；重新生成模式与字段说明 | 易 | 1；第 5 步第 6 节 | 否 |
| 4 | 账本接线：三种事件进事件表、写入收口、投影表 `outcomes`、计数唯一索引 | 难 | 1；第 5 步第 5、6 节 | 否 |
| 5 | 日报那一批里定下、补记、判定、收件箱条目 | 难 | 2、3、4 | 否 |
| 6 | 两个只给本人的接口、操作、命令行、守卫表两行 | 易 | 4；第 5 步第 7 节 | 否 |
| 7 | 网页：项目页顶部、成效页、任务页两处链接、决策表单度量、差异页度量人话 | 易 | 5、6；第 5 步第 8B 节 | 否 |
| 8 | 演示与文档：`docs/outcomes.md`、`docs/demo.md` 成效一节、受影响文档、PRD §14 | 易 | 7；第 5 步第 9 节 | 否 |
| 9 | 不开模型的端到端总验收 | 难 | 1–8 | 否 |
| 10 | 演示环境手工验收 | 难（主管亲自核对证据） | 9 | 否 |

**合并顺序**：现在 1、2 并行；第 5 步第 6 节合并后开 3；第 5 步第 5、6 节合并后开 4（3、4 可并行）；5 → 6 → 7 → 8 → 9 → 10（6 在 4 与第 5 步第 7 节之后即可开，可与 5 并行）。后合并的一方解决冲突、重跑全部检查。

**现在能开的两节为什么不撞第 5 步**：第 1 节只新建 `core/src/outcomes/*`、`core/src/ledger/outcome-events.ts` 与各自测试，只读引用 `core/src/automation/checks.ts`（`thresholdOperand` 与比较表）、`core/src/sources/*`、`core/src/kb/schema.ts`、`core/src/reports/daily.ts` 的现有导出，不注册进 `core/src/schema/index.ts`、不并进 `eventPayloads`、不生成 `schemas/`。第 2 节只改 `hub/src/probe/service.ts`、`hub/src/data/{facts,observations}.ts` 与测试；第 5 步各节规划里都没有这三个文件。

**中间版本**（每节合并时有断言证明，放在 `hub/test/outcomes-not-enabled.test.ts`，第 3 节建立，之后只反转、不放宽）：
- 3 之前：决策写 `measure` 被第 5 步的规则拒绝（第 5 步已有测试，不重复）。
- 3 起：决策能写度量；账本里没有任何 `outcome.*` 事件——用一个带度量的已批准决策跑一次真实日报（`fireOnce`），断言日报写成（正向对照）且事件表里 `type LIKE 'outcome.%'` 为 0。
- 5 合并时反转：同一夹具跑完后恰好一条 `outcome.fixed`，提交说明写明反转。
- 6 之前：`GET /v1/outcomes` 是未登记路由（守卫表的"表外路由"规则保证）；6 合并时删掉这一段。

**每节合并的条件**：`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过（改了模式先 `bun run schemas:gen`）；`gitleaks dir --no-banner --redact packages docs scripts` 无发现；自动检查与合并后主分支流水线成功。现有测试不删、不放宽；有意改变的行为（`verdict` 的说明、日报那一批多写的事件、项目页顶部）改写断言并在提交说明逐条写明。测试只用临时目录与临时 `RAINDOWN_HOME`，不碰 `~/raindown-home`、`~/flow-home`、`~/Library/LaunchAgents` 与全局配置。

### 共改文件、收口人与接缝

下表是唯一依据。"第 5 步"列写的是第 5 步改它的节；有值的文件，本变更只能在那一节合并之后改。

| 文件 | 本变更改它的节 | 第 5 步 | 接缝 |
|---|---|---|---|
| `core/src/outcomes/`（新：`measure.ts`、`fixability.ts`、`tally.ts`、`judge.ts`、`words.ts`、`index.ts`） | 1 建立 → 3、5、6、7 只调用 | — | 1 定死导出的类型与签名，后面只填接线 |
| `core/src/ledger/outcome-events.ts`（新） | 1 建立 → 4 并进 `eventPayloads` | — | |
| `hub/src/probe/service.ts`、`hub/src/data/{facts,observations}.ts` | 2 独占 | — | `measureRows` 只给第 5 节用，不进任何对外返回 |
| `core/src/kb/schema.ts`、`core/test/kb-schema.test.ts`、`schemas/kb/*`（生成）、`brain/AGENTS.md` 字段说明的生成 | 3 | 1A、1B（已合并）、6（校验接进 `kb_diff`） | 只改 `decisionHeader` 与 `DECISION_RESERVED_KEYS`；`core/test/kb-patrol.test.ts` 的 `measure: 'x'` 仍无效，不改 |
| `core/src/ledger/events.ts`、`core/src/schema/index.ts` | 4 | 5、6、8A（已合并） | 只加成员；后合者 `schemas:gen` |
| `hub/src/ledger/{schema,apply,store}.ts` | 4 | 5、6 | 新表与索引用"打开时建"，与第 4 步补列清单同一做法 |
| `hub/src/reports/daily.ts` | 5 | 8A（已合并） | 在 `prepare` 里加读取、在 `compose` 里加构造，同一次 `appendMany` |
| `core/src/inbox/schema.ts`（来源枚举加 `outcome`）、`hub/src/inbox/{actions,reactor}.ts` | 5 | 6 | 只加成员 |
| `core/src/ledger/protocol.ts`、`core/src/ops/{index,binding}.ts`、`core/src/ops/outcomes.ts`（新） | 6 | 6、7 | 角色工具表不变；本人工具同步按现有规则 |
| `hub/src/app.ts`、`hub/src/server/run.ts`、`hub/src/outcomes/routes.ts`（新） | 6 | 7 | 只加挂载与登记 |
| `hub/test/{guard-table.ts,guard-cells.ts,role-visibility-guard.test.ts,route-registry.test.ts}`、`cli/test/{user-only-guard,mcp-parity}.test.ts` | 6 | 7 | 照 `reports-daily` 一行；数字由守卫实测 |
| `hub/src/ui/*`、`hub/test/web-wording.ts`、`hub/test/ui-*.test.ts` | 7 | 8B | 决策表单是第 5 步 8B 表单的扩展 |
| `scripts/demo*.ts`、`docs/*`、`docs/prd.md` | 8 | 9 | |
| `scripts/outcomes-e2e-*.ts`（新） | 9 | — | 复用 `observations-e2e-hub.ts`、`-fixtures.ts`，不改它们的已有行为（只加可选参数） |

### 三类反复出现的问题，每节都要先防住

- **页面或文档说的与实际不符**：只锁影响结论与上限的数字（观察 1–90 天、最少次数 1–1000000、两位小数、2.5 倍间隔与至少 3 次计划触发、空档最多列 5 段、在测上限 20、任务链接最多 20、标题 200 字、两个新接口与守卫格数、0 个新错误码），由测试从代码常量比较，不逐字绑定整段文案。原因码到人话只有一张表（`core/src/outcomes/words.ts`），网页、命令行、收件箱、文档里的示例句由同一函数生成或由测试比对。改了说法后按旧说法搜一遍（"这一项由决策度量那一步启用""决策回看""回看日期""`decision.review_due` 仍在用"、PRD §14"第 6 步"的"待做"、`docs/knowledge.md` 里"度量以后启用"之类）。给人照抄的命令写进文档前在全新临时目录里实际跑一遍。
- **目标坏了断言照样通过**：每个"不算""不记""不判""不发""与之前相同"都有正向对照——"手动探测不算"同一夹具先断言手动采样确实写进了采样库；"没有第二条判定"先断言第一条存在且结论是期望值；"零提醒"同时让一份未达标的度量在另一个库里产生一条，证明计数器会动；"重启后不重判"先断言重启确实补发了那一次（日报事件序号）。等可观察的完成点（事件序号、日报日期），不用固定睡眠。守卫带故意违规的夹具。
- **失败的测试把凭据或原文打进公开日志**：断言只比较状态码、错误码、计数、结论、原因码、标识与摘要；推送数据的 `text`、`fields` 里放运行时标记串，断言账本、成效接口返回、页面与命令行输出里都找不到；像密钥的样例运行时拼接；角色凭据只从临时文件读。

## 1. 定死数据结构（难，现在开）

只写类型、模式、纯函数与夹具，不改已有文件、不注册模式、不接中枢、不写账本。

- [ ] 1.1 `core/src/outcomes/measure.ts`：design D1 的 `measure` 严格模式（未知键拒绝；`threshold` 与 `metric` 的搭配；`baseline`、`target` 0–100 最多两位小数，转成万分整数；`observe_days`、`min_samples` 的整数范围）；`judge_on` 与 `decided_on` 的比较；度量摘要（度量加判定日的规范 JSON 的 sha256，键排序、数字规范化）；观察期计算（`[judge_on − observe_days, judge_on − 1]`，纯日期运算）；`VERDICT_REJECT_MESSAGE` 常量。验证：每个字段的边界（0/100/100.01、两位/三位小数、1/90/91 天、1/1000000/1000001）；`fail_rate` 写了 `threshold` 被拒；同一度量键顺序打乱摘要相同、目标 2 与 2.0 摘要相同；错误说明不回显值（夹具值含标记串）。
- [ ] 1.2 `core/src/outcomes/fixability.ts`：`fixability(decision, sourceFile, context)` 返回可定下的固定内容或原因码（design D3 表：`source_missing`、`source_invalid`、`source_other_workspace`、`no_interval`、`field_unsupported`、`window_started`、`too_many`），以及"已有在测""同一写法判过"两种不定下且不报的情况；`window_started` 时给出最早可行的判定日。验证：每个原因一个只触发它的样例与一个合法对照；观察期第一天正好等于今天时可定下、早一天时不行；第 20 项可定、第 21 项 `too_many`。
- [ ] 1.3 `core/src/outcomes/tally.ts`：`countSample(measure, fixed, row)`（算数、坏、没测成、不算，以及不算的理由：手动、角色写、对象不符、重复）与 `tallyDay(input)`（design D4 全部原因码、空档最多 5 段、应有次数、按行号排序检查收到时间倒退、边缘采样规则）。一天的边界用 `hub/src/inbox/cadence.ts` 同一算法——这个算法若只在中枢里，把纯函数部分移到 `core/src/outcomes/day.ts` 并让中枢原处改为调用它（行为不变，现有测试照过）。空档判定复用 `core/src/reports/daily.ts` 的规则函数，不复制常量。验证：`decision-outcomes`"计数口径""每天记下计数"的每个 Scenario 一例；夏令时拨快与拨慢两天（`TZ=America/New_York`，用固定日期，23 与 25 小时都完整）；推送重复按（对象，观测时间）去重取行号最小；`over_threshold` 取不到数的不算数；时钟回拨夹具（行号递增、收到时间倒退）。
- [ ] 1.4 `core/src/outcomes/judge.ts`：`judgeOutcome(fixed, tallies, today)`（design D6：缺天列 `not_tallied`、条数不够写有多少要多少、整数比较、补判标记）与写入收口要用的 `checkJudgement(fixed, tallies, judged)`（按计数重算一致）。验证：目标 2、至少 100：100/1 达标、100/2 达标（等于）、100/3 未达标、20/0 证据不足、口径变化证据不足；观察 3 天其中一天不完整 → 证据不足且只列那一天；计数全部完整但合计 99 → 证据不足；`checkJudgement` 对改过结论或改过合计的判定返回不一致（正向对照：原样通过）。
- [ ] 1.5 `core/src/outcomes/words.ts`：度量一句话、结论一句话、每个原因码的说法、"下次判定"时间、不能定下的原因与改法；全部写给不懂技术的人，不出现原因码与英文键。验证：每个原因码都有说法（遍历枚举，漏一个测试失败并写明在哪补）；design D8 里的示例句由这里生成后逐字比对。
- [ ] 1.6 `core/src/ledger/outcome-events.ts`：`outcome.fixed`、`outcome.tallied`、`outcome.judged` 载荷模式与合法、反例夹具（含每种字段越界）；载荷里没有 `value`、`fields`、`text` 一类键（测试遍历模式的键名断言）。

**完成标准**：上面每个模块有纯函数测试；除 1.3 可能的"把日界纯函数移到 core"外没有改动已有文件（若移了，提交说明写明，中枢原测试全过）；没有新挂载的路由；`schemas/` 没有变化。

## 2. 采样记判据与读函数（易，现在开）

- [ ] 2.1 `hub/src/probe/service.ts`：`ProbeSampleDetail` 加 `criteria`（出发与返回核对用的同一个判据摘要），计划探测与手动探测都写。验证：`address-probe`"采样记下探测判据"——改地址前后两条采样 `criteria` 不同；只改间隔相同（正向对照：两条都有 `criteria` 键）；取证不写采样（原测试照过）。
- [ ] 2.2 `hub/src/data/facts.ts`：`probeFacts` 返回里不带 `criteria`（角色经 `data_query` 看不到）。验证：角色查探测数据源的返回里没有 `criteria` 键，本人查同一数据源同样没有（只在采样库里）；正向对照：直接读采样库那条记录有。
- [ ] 2.3 `hub/src/data/observations.ts`：`measureRows(snapshot, from, to)` 返回这一段的采样（行号、收到与观测时间、写入者、对象、状态、`value`、`fields`、探测细节）加这一段开始前最后一条和结束后第一条的行号与收到时间（只看未过期的），以及 `meta` 的库标识与建库时刻。只供第 5 节在中枢内存里用。验证：边界时刻（正好 0 点的采样属于这一天，正好次日 0 点的不属于）；过期的不返回；超量删除后"开始前最后一条"取不到（为 `edge_missing` 提供依据）。

**完成标准**：现有探测、查数据、日报测试全过；没有改动任何对外返回的模式（`schemas:check` 无变化）。

## 3. 决策头部启用度量（易，等 1 与第 5 步第 6 节）

- [ ] 3.1 `core/src/kb/schema.ts`：`decisionHeader` 接入 1.1 的模式；`DECISION_RESERVED_KEYS` 只剩 `verdict`，说明改为 `VERDICT_REJECT_MESSAGE`；度量与判定日成对、判定日晚于决定日。`bun run schemas:gen` 更新 `schemas/kb/*` 与字段说明。
- [ ] 3.2 改写 `core/test/kb-schema.test.ts`"decision 拒绝 measure、judge_on、verdict"为：`verdict` 被拒（新说明）、合法度量通过、只写一半被拒、`measure: 'x'` 被拒；经第 5 步本人写入与知识差异两条路各验一次 `verdict` 被拒且知识库不变。
- [ ] 3.3 建立 `hub/test/outcomes-not-enabled.test.ts`（见"中间版本"）。

**完成标准**：`knowledge-tiers` 修改后的三个 Scenario 与 `decision-outcomes`"决策里的度量"全部 Scenario 有测试；巡检对 `verdict` 的手改文件报 `invalid`。

## 4. 账本接线（难，等 1 与第 5 步第 5、6 节）

- [ ] 4.1 `core/src/ledger/events.ts`：三种事件并进 `eventPayloads`，作用域 workspace、写入者只许中枢；`bun run schemas:gen`。
- [ ] 4.2 `hub/src/ledger/schema.ts`：投影表 `outcomes`（design D7 的列）、`(decision) WHERE state='pending'` 部分唯一索引、`(workspace, state, judge_on)` 索引、`events` 上 `outcome.tallied` 的（编号，日期）部分唯一索引；打开旧账本时建。
- [ ] 4.3 `hub/src/ledger/apply.ts`、`store.ts`：写入收口按 design D7 表校验（用 1.4 的 `checkJudgement`），重放只验结构；投影由事件重建；读函数 `outcomeById`、`outcomesByWorkspace`、`pendingOutcomes`、`talliesOf(record)`、`fixedDigests(decision)`。验证：`decision-outcomes`"成效的账本事件"两个 Scenario；同一决策第二份在测被拒；计数日期在观察期外或这一天未结束被拒；重建投影前后逐行相同（先断言非空）；旧账本（没有这张表）打开后照常重放。

**完成标准**：收口的每条拒绝各有一例与一个正向对照；账本里找不到 `value`、`fields`、`text` 的标记串（夹具故意把它们放进计数的输入）。

## 5. 日报那一批里定下、补记、判定（难，等 2、3、4）

- [ ] 5.1 `hub/src/reports/daily.ts` 的 `prepare`：读 `brain` 当前提交里带度量的已批准决策（第 5 步窄 git 函数，按提交号缓存），读各数据源文件；对在测度量按观察期里已结束、未记的每一天调 `measureRows`；采样文件没打开时跳过计数。`compose`（同步）：用 1.2–1.4 构造 `outcome.fixed`、`outcome.tallied`、`outcome.judged` 与收件箱条目，和日报一起进同一次 `appendMany`。顺序：先定下（新定下的这一份本批不计数——观察期还没开始），再补记，再判。
- [ ] 5.2 收件箱：`core/src/inbox/schema.ts` 来源枚举加 `outcome`；未达标、证据不足条目 `oc.<编号>`，不能定下条目 `ocx.<摘要前 12 位>`；`ocx` 条目在定下或写法变了时关闭（原因 `resolved`）；达标不发；默认级别 Decide。
- [ ] 5.3 验证（中枢级测试，假时钟、临时目录）：`decision-outcomes`"定下口径""每天记下计数""到期判定"全部 Scenario；`inbox`"成效条目"三个 Scenario；批准后第二天早上定下；在测期间改目标不影响；停机 3 天后补判且标补判；判定那一批写入失败（注入失败）后日报、计数、判定都不在、重启后只有一条判定；同一天重复触发 `fireOnce` 只写一次；时钟回拨后不重判。
- [ ] 5.4 3.3 的中间版本断言反转。

**完成标准**：判定不调用模型（假 `claude`、`codex` 程序计数为 0）；日报原有测试全过且日报载荷不变。

## 6. 接口、操作、命令行（易，等 4 与第 5 步第 7 节）

- [ ] 6.1 `core/src/ledger/protocol.ts`：`outcomes-list`（查询参数 `workspace`、`state`）、`outcomes-show` 两个接口的请求与响应模式（响应含人话字段，人话由 1.5 生成）；不加错误码。
- [ ] 6.2 `core/src/ops/outcomes.ts`：`outcome_list`、`outcome_show`，`userOnly`，加入 `ops/index.ts`；命令行与 MCP 自动生成；人读输出用 1.5。
- [ ] 6.3 `hub/src/outcomes/routes.ts` 挂载与接口登记；守卫表两行照 `reports-daily`；`cli/test/{user-only-guard,mcp-parity}.test.ts` 同步。验证：`role-visibility`"成效接口的守卫"；`decision-outcomes`"查看成效"两个 Scenario；不存在的编号 404；文档里的接口数与守卫格数由守卫生成。

**完成标准**：角色工具清单不变（六个），任务说明大小不变。

## 7. 网页（易，等 5、6 与第 5 步第 8B 节）

- [ ] 7.1 项目页顶部（`task-board-web`"项目页顶部的度量"）与成效页（"成效页"）。
- [ ] 7.2 任务页："这张任务提出的建议"（按建议的 `from_task`）与"成效"一节（按度量记下的 `tasks`）；验证"一路点过去"——测试从分诊任务页的 HTML 取链接逐跳请求，每一跳只用上一页里的链接。
- [ ] 7.3 决策表单的度量各项与差异页度量人话（扩展第 5 步 8B 的表单与差异页）；错误逐字段显示、已填项保留。
- [ ] 7.4 文案经 `hub/test/web-wording.ts` 检查：页面不出现原因码与英文键；手机宽度与深浅色下项目页顶部一屏内看得到"下次判定"。

**完成标准**：每个新页面与新区块有页面测试；非本人请求成效页按网页现有规则拒绝。

## 8. 演示与文档（易，等 7 与第 5 步第 9 节）

- [ ] 8.1 `docs/outcomes.md`（新，写给不懂技术的人）：怎么写度量（表单与文件两种写法各一例，例子用演示数据源）、什么时候定下、一天怎么算完整、三种结论、证据不足怎么办、为什么手动探测和角色写的数据不算、为什么结论不能写在文件里、恢复备份后会怎样（design D10）。
- [ ] 8.2 `docs/demo.md` 成效一节（`demo-environment`"成效的演示"）、`docs/observations.md`（采样多记判据）、`docs/knowledge.md`（决策可写度量，去掉"以后启用"的说法）、`docs/inbox.md`（来源 `outcome`）、PRD §14 第 6 步标为已做、§9"效果核验"写明实际口径。
- [ ] 8.3 按"三类问题"第一条的旧说法逐个搜一遍并改完；文档里的命令在全新临时目录里实际跑过。

## 9. 不开模型的端到端总验收（难）

用 `scripts/outcomes-e2e-hub.ts`（复用 `observations-e2e-hub.ts` 的子进程中枢与假时钟；时钟起点取 `RAINDOWN_E2E_CLOCK_START`）。计数器：`PATH` 前放 `claude`、`codex` 两个假程序（被调用时写标记文件），叫醒、派工、推送、收件箱条目、任务数；"0 次"= 全部为 0 且标记文件不存在；每个计数器各有一次正向对照。已有测试覆盖的部分**引用**，不重写。

- [ ] 9.1 交付合格但未达标（一路追到成效）：靶子连续 503 → 自动开分诊任务（第 4 步 `observations-e2e-fault` 的做法）；分诊角色提建议、本人批准出修复任务；修复任务按 `demo-fix` 约定交结果单、中枢取证通过、本人签收（第 4 步 `observations-e2e-evidence` 的做法）；本人写带度量的决策（`sources` 含修复任务，`fail_rate`，目标 2，观察 1 天，至少 100）；次日靶子每 5 分钟一次、全天失败 4 次；到期判未达标、收件箱有 `oc.` 条目。再从分诊任务页 HTML 取链接逐跳走到成效页与决策条目页（`task-board-web`"从故障一路点到成效"）。
- [ ] 9.2 换工具接手：9.1 的修复任务先由工具 A 的会话领取、交第一版被本人退回；关掉 A；工具 B 用同一角色凭据领到同一张任务，读到退回理由与决策，交第二版被签收。换手机制本身引用 `packages/cli/test/roles-e2e.test.ts` 的"关掉的工具…接着交"与"旧工具还在动"两例，这里只验在成效链条里能接上。
- [ ] 9.3 三组数据三种结论：三个数据源同一观察日——探测每 5 分钟（288 次）失败 2 次 → 达标（等于目标的边界由 1.4 的纯函数测试覆盖）；推送 100 条坏 3 条 → 未达标；探测每 15 分钟、目标至少 100 而只有 96 次 → 证据不足（"只有 96 次，至少要 100 次"）。另一个库：观察日中途改探测地址 → 证据不足（口径改过）；观察日 14:00–16:00 停中枢 → 证据不足（列出空档）且**不是**未达标。
- [ ] 9.4 恢复备份后已撤权限不复活：签发角色凭据、让它领一张任务；做一份账本备份；撤销凭据、从角色文件拿掉 `task_create` 和 `ws/demo`；停中枢、把备份放回 `state/ledger-v2.db`、启动。断言：旧凭据 401；新签的凭据建任务 403；`ws/demo` 的任务对它与不存在相同；备份里它持有的那张领取上的上报、交结果单被拒。正向对照：恢复前用旧凭据确实能领任务。
- [ ] 9.5 动作不重做：9.1 判定与条目生成之后做一份备份；放回同一份备份重启两次：判定、日报、`oc.` 条目、分诊任务、修复任务各仍只有一份；同一结果单重复提交返回同一回执（引用 `delivery-tasks` 已有的重复提交测试的做法）。正向对照：第一次启动确实补发过一次日报（事件序号增加且日期相同时不写）。
- [ ] 9.6 整天正常零打扰：一份在测度量下跑满一天 288 次正常探测（第 4 步 `observations-e2e-quiet` 的做法）：0 个新任务、0 次模型调用、0 条收件箱条目、0 次推送、1 份日报、1 条计数；到期判达标，仍 0 条条目。正向对照见"三类问题"。
- [ ] 9.7 从空仓库交出首个提交能被验收：演示的空仓库 `sandbox-repo`（`git init` 后无提交）；测试扮演的角色在里面提交第一个提交；一份要求填"仓库路径""提交号"、由人确认的交付约定；角色交结果单；本人签收。测试另用 `git rev-parse` 核对这个提交号确实是该仓库的第一个提交（中枢本身不核对，见 design D11 与回执问题）。
- [ ] 9.8 时间边界：中枢时区设为 `America/New_York`，观察期跨夏令时切换那一天 → 完整、不报空档；判定日那天 08:30 中枢关着、10:00 启动 → 照常判、不标补判；关到判定日后 3 天 → 补判；判定后把假时钟拨回判定日前一天再前进 → 不重判、回拨期间的那天记 `clock_moved_back`。
- [ ] 9.9 失败输出检查：故意改坏 9.3 的一个断言在子进程里跑，先断言子进程输出里有这个断言的名字（证明走到了），再在捕获的全部输出（含异常栈）里搜不到推送数据里的标记串和凭据明文。
- [ ] 9.10 保留数据目录：`RAINDOWN_E2E_KEEP_HOME=<临时目录>` 时，9.1 与 9.3 的场景跑完后把数据目录留在那里（端口写进它的中枢设置），供第 10 节载入；不设时照常清理。

**完成标准**：七项验收（9.1–9.7）各一个 `describe`、各有正向对照；全套 3 分钟内跑完。

## 10. 演示环境手工验收（难，主管亲自核对证据）

**前置**：`bun install` 完成。只用新建的临时目录，不碰 `~/raindown-home`、`~/flow-home` 和全局配置；不需要模型。全部命令在仓库根目录、同一个 zsh 窗口里按顺序执行。下面的命令由第 8、9 节作者在全新临时目录里实际跑通后定稿（照第 5 步第 11 节的写法：先单独建目录、`readonly` 记下，函数 `dm`、`rd`、`stopall`、`cleanup` 用 `env -i` 与假主目录，只删本次建的目录）。

- [ ] 10.1 A 段（真实时钟）：`dm init` 并启动演示中枢；网页打开 demo 项目页 → 顶部是空状态说明（截图）。在知识页新建一条决策，度量选"失败的比例"、数据源 demo-site、目标 2、观察 1 天、至少 100 次，判定日用预填的最早日期 → 保存成功，项目页写"明早 <摘要时间> 定下口径"（截图）。再建一条度量选"越过某个数的比例"但不填越线条件 → 表单在该处写明要填什么（截图）。用 `rd kb write` 直接写一条带 `verdict: met` 的决策 → 被拒，说明结论不能写在文件里（贴输出）。
- [ ] 10.2 A 段（定下）：把 `config/inbox.yaml` 的摘要时间改到两分钟后、重启演示中枢，等过了这个时间 → 项目页顶部变成这份度量的一句话和"下次判定"，`rd outcome list` 列出它（贴输出）。
- [ ] 10.3 B 段（载入端到端留下的数据）：停演示中枢；`RAINDOWN_E2E_KEEP_HOME="$T/e2e" bun test scripts/outcomes-e2e-*.test.ts`；按 `docs/demo.md` 用这个目录启动中枢。网页 demo 项目页 → 最近已判里有达标、未达标、证据不足、补判各一（截图）；点证据不足 → 成效页写明哪一天缺什么（截图）；从分诊任务页开始只点链接走到建议、修复任务、成效页、决策条目页（每一跳截图）；收件箱里有"成效未达标""成效证据不足"，没有达标的条目（截图）。
- [ ] 10.4 手机宽度与深色模式下各看一次项目页顶部与成效页（截图）。
- [ ] 10.5 `cleanup`，确认临时目录已删、端口已释放。

**完成标准**：每一步的截图或输出放进合并请求说明（不含凭据与本机路径里的用户名）；与预期不符的一条也不放过，先修再验。
