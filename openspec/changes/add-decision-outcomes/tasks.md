# Tasks

## 分工与依赖

每节一个人、一个合并请求。"难"的节由主管亲自验收：读 diff、自己跑测试、逐条核对完成标准。"第 5 步"指 `add-reviewed-knowledge`，"第 4 步"指已归档的 `add-observations-and-triage`。依赖按第 5 步各节**规划要改的文件**排（见"共改文件"），本变更任何一节都不要求改第 5 步正在写的文件。

| 节 | 内容 | 难度 | 依赖（必须先合并） | 能否现在开工 |
|---|---|---|---|---|
| 1 | 定死数据结构（纯函数，不接线）：度量模式、能否定下、一天的统计、判定、人话、三种事件载荷 | 难 | — | **能** |
| 2 | 采样记判据摘要；采样库的覆盖起点；按身份与时间段取原始行的读函数 | 易 | 1.0（共用行类型） | **能**（从 1.0 开分支） |
| 3 | 决策头部启用 `measure`、`judge_on`，`verdict` 换说明；本人写入时检查度量的数据源；重新生成模式与字段说明 | 易 | 1；第 5 步第 6 节 | 否 |
| 4 | 账本接线：三种事件进事件表、写入收口、投影表 `outcomes`、计数唯一索引 | 难 | 1；第 5 步第 5、6 节 | 否 |
| 5 | 日报那一批里定下、补记、判定、中途截断、收件箱条目、日报的 `outcomes` 一段 | 难 | 2、3、4 | 否 |
| 6 | 两个只给本人的接口、操作、命令行、守卫表两行；`kb_get` 读决策带上成效 | 易 | 4；第 5 步第 5、7 节 | 否 |
| 7 | 网页：项目页顶部、成效页、日报页成效一节、任务页两处链接与观察期说法、决策表单度量、差异页度量人话 | 易 | 5、6；第 5 步第 8B 节 | 否 |
| 8 | 演示与文档：`docs/outcomes.md`、`docs/demo.md` 成效一节、受影响文档、PRD §14 | 易 | 7；第 5 步第 9 节 | 否 |
| 9 | 不开模型的端到端总验收 | 难 | 1–8 | 否 |
| 10 | 演示环境手工验收 | 难（主管亲自核对证据） | 9 | 否 |

**合并顺序**：现在 1、2 并行（第 1 节先提交 1.0，第 2 节从它开分支、在第 1 节之后合并）；第 5 步第 6 节合并后开 3；第 5 步第 5、6 节合并后开 4（3、4 可并行）；5 → 6 → 7 → 8 → 9 → 10（6 在 4 与第 5 步第 5、7 节之后即可开，可与 5 并行）。后合并的一方解决冲突、重跑全部检查。

**现在能开的两节为什么不撞第 5 步**：第 1 节除 1.0 在 core/src/index.ts 导出共用类型外只新建 `core/src/outcomes/*`、`core/src/ledger/outcome-events.ts` 与各自测试，只读引用 `core/src/automation/checks.ts`（`thresholdOperand` 与 DATA_CHECKS.threshold.crosses）、`core/src/sources/*`、`core/src/kb/schema.ts`、`core/src/reports/daily.ts` 的现有导出，不注册进 `core/src/schema/index.ts`、不并进 `eventPayloads`、不生成 `schemas/`。第 2 节只改 `hub/src/probe/service.ts`、`hub/src/data/{facts,observations}.ts` 与测试；第 5 步各节规划里都没有这三个文件。

**中间版本**（每节合并时有断言证明，放在 `hub/test/outcomes-not-enabled.test.ts`，第 3 节建立，之后只反转、不放宽）：
- 3 之前：决策写 `measure` 被第 5 步的规则拒绝（第 5 步已有测试，不重复）。
- 3 起：决策能写度量；账本里没有任何 `outcome.*` 事件——用一个带度量的已批准决策跑一次真实日报（`fireOnce`），断言日报写成（正向对照）且事件表里 `type LIKE 'outcome.%'` 为 0。
- 5 合并时反转：同一夹具跑完后恰好一条 `outcome.fixed`，提交说明写明反转。
- 6 之前：`GET /v1/outcomes` 是未登记路由（守卫表的"表外路由"规则保证）；6 合并时删掉这一段（该断言只由守卫表的表外路由规则承担，没有单独的测试文件，所以没有要删的测试）。

**每节合并的条件**：`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过（改了模式先 `bun run schemas:gen`）；`gitleaks dir --no-banner --redact packages docs scripts` 无发现；自动检查与合并后主分支流水线成功。现有测试不删、不放宽；有意改变的行为（`verdict` 的说明、日报那一批多写的事件、项目页顶部）改写断言并在提交说明逐条写明。测试只用临时目录与临时 `RAINDOWN_HOME`，不碰 `~/raindown-home`、`~/flow-home`、`~/Library/LaunchAgents` 与全局配置。

### 共改文件、收口人与接缝

下表是唯一依据。"第 5 步"列写的是第 5 步改它的节；有值的文件，本变更只能在那一节合并之后改。

| 文件 | 本变更改它的节 | 第 5 步 | 接缝 |
|---|---|---|---|
| `core/src/outcomes/`（新：`rows.ts`、`measure.ts`、`source-check.ts`、`fixability.ts`、`tally.ts`、`judge.ts`、`cut.ts`、`view.ts`、`words.ts`、`index.ts`） | 1 建立 → 3、5、6、7 只调用 | — | 1 定死导出的类型与签名，后面只填接线 |
| `core/src/ledger/outcome-events.ts`（新） | 1 建立 → 4 并进 `eventPayloads` | — | |
| `hub/src/probe/service.ts`、`hub/src/data/{facts,observations}.ts` | 2 独占 | — | `measureRows` 只给第 5 节用，不进任何对外返回；行类型来自 `core/src/outcomes/rows.ts` |
| `core/src/kb/schema.ts`、`core/test/kb-schema.test.ts`、`schemas/kb/*`（生成）、`brain/AGENTS.md` 字段说明的生成 | 3 | 1A、1B（已合并）、6（校验接进 `kb_diff`） | 只改 `decisionHeader` 与 `DECISION_RESERVED_KEYS`；`core/test/kb-patrol.test.ts` 的 `measure: 'x'` 仍无效，不改 |
| `core/src/write/commit.ts`（`validateEntries` 加度量数据源检查，由上下文的 `measureSource` 触发）、`core/src/write/knowledge.ts`（`applyChange` 经 `changeIssues` 传入） | 3 | 1B（已合并）、6 | 只在本人写入与批准的路径上查（`applyChange`、`commitWrite`）；角色提差异的 `checkKbProposal` 不提供 `measureSource`，不查 |
| `core/src/ledger/events.ts`、`core/src/ledger/observation-events.ts`、`core/src/schema/index.ts` | 4（三种事件和 report.daily 可选 outcomes 模式）→ 5（生成日报行） | 5、6、8A（已合并） | 只加成员；后合者 `schemas:gen` |
| `hub/src/ledger/{schema,apply,store}.ts` | 4 | 5、6 | 新表与索引用"打开时建"，与第 4 步补列清单同一做法 |
| `hub/src/reports/daily.ts`、`core/src/reports/daily.ts` | 5 | 8A（已合并） | 在 `prepare` 里加读取、在 `compose` 里加构造，同一次 `appendMany` |
| `core/src/inbox/schema.ts`（来源枚举加 `outcome`）、`hub/src/inbox/{actions,reactor}.ts` | 5 | 6 | 只加成员 |
| `core/src/ledger/protocol.ts`、`core/src/ops/{index,binding,search}.ts`、`core/src/schema/search.ts`、`core/src/ops/outcomes.ts`（新） | 6 | 6、7 | 角色工具表不变；本人工具同步按现有规则 |
| `hub/src/app.ts`、`hub/src/server/run.ts`、`hub/src/outcomes/routes.ts`（新） | 6 | 7 | 只加挂载与登记 |
| `hub/src/kb/index.ts`（`kb_get` 带成效）、`hub/test/external-exit-guard.test.ts` | 6 | 1B、2（已合并）、5（`task` 参数） | 只在决策分支附加 `outcomes`；不碰检索、简报、受管区块 |
| `hub/test/{guard-table.ts,guard-cells.ts,role-visibility-guard.test.ts,route-registry.test.ts}`、`cli/test/{user-only-guard,mcp-parity}.test.ts` | 6 | 7 | 照 `reports-daily` 一行；数字由守卫实测 |
| `hub/src/ui/*`（含 `task-views.tsx` 约定一节）、`hub/test/web-wording.ts`、`hub/test/ui-*.test.ts` | 7 | 8B | 决策表单是第 5 步 8B 表单的扩展 |
| `cli` 的 `task show` 人读输出（观察期说法） | 7 | — | 与任务页同一句 |
| `scripts/demo*.ts`、`docs/*`、`docs/prd.md` | 8 | 9 | |
| `scripts/outcomes-e2e-*.ts`（新） | 9 | — | 复用 `observations-e2e-hub.ts`、`-fixtures.ts`，不改它们的已有行为（只加可选参数） |

**第 1、2 节的导出签名（两节开工时按此定死，后面只填实现）**：

```ts
// core/src/outcomes/rows.ts —— 第 1 节先单独提交，第 2 节从这里开分支
export type SourceIdentity = SourceSnapshot  // core/src/sources/schema.ts
export type MeasureField = 'value' | `fields.${string}`
export interface MeasureRow {
  row: number
  received_at: number
  observed_at: number | null      // 显式传入即保留（包括恰等于收到时间），未传为 null
  writer: SampleWriterKind
  manual: boolean
  subject: string | null
  status: ProbeOutcome | null
  value: number | null
  number: number | null           // 度量 field 取到的有限数，取不到为 null
  every_minutes: number | null    // 探测采样记的间隔
  criteria: string | null         // 探测采样记的判据摘要
}
export interface MeasureRead { rows: MeasureRow[]; covered_after: number }

// core/src/outcomes/measure.ts
export const measureSchema: z.ZodType<Measure>
export const VERDICT_REJECT_MESSAGE: string
export function targetBasisPoints(percent: number): number            // 按十进制小数位转整数
export function measureDigest(measure: Measure, judgeOn: string): string
export function observeWindow(judgeOn: string, observeDays: number): { first: string; last: string; dates: string[] }
export function judgeOnProblem(judgeOn: string, decidedOn: string | undefined): string | null
export function earliestJudgeOn(nextBatchDate: string, observeDays: number): string  // 下一批日期 + 1 + 观察天数

// core/src/outcomes/source-check.ts
export function measureSourceProblem(decisionWorkspace: string, source: DataSource | null):
  'source_other_workspace' | 'source_external' | null

// core/src/outcomes/fixability.ts
export type SourceRead = { kind: 'ok'; source: DataSource } | { kind: 'missing' } | { kind: 'invalid' }
export type UnfixableReason = 'source_missing' | 'source_invalid' | 'source_other_workspace' | 'source_external'
  | 'no_interval' | 'field_unsupported' | 'samples_unreachable' | 'window_started' | 'too_many'
// DecisionWithMeasure 至少包含项目、决策标识、标题、提交号、度量、判定日和完整任务引用，供 fixed 快照使用。
export interface FixContext {
  today: string; nextBatchDate: string; timezone: string
  pendingTotal: number; decisionHasPending: boolean; judgedDigests: ReadonlySet<string>
  maxPlannedRuns: number | null   // 探测类：观察期逐天 plannedRuns 之和，第 5 节算好传入
}
export type Fixability =
  | { kind: 'fix'; fixed: Omit<OutcomeFixed, 'record'> }
  | { kind: 'skip' }              // 已有在测，或同一写法有过到期判定
  | { kind: 'unfixable'; reason: UnfixableReason; earliest_judge_on?: string; max_runs?: number }
export function fixability(decision: DecisionWithMeasure, source: SourceRead, ctx: FixContext): Fixability

// core/src/outcomes/tally.ts
export type DayReason = 'timezone_changed' | 'source_missing' | 'source_changed' | 'not_covered' | 'no_samples' | 'gap'
export type SampleClass = 'ok' | 'bad' | 'unknown' | 'excluded'
export function classifySample(fixed: OutcomeFixed, row: MeasureRow): SampleClass
export function widenRange(dayStart: number, dayEnd: number, intervalMs: number, now: number): { from: number; to: number }  // 计算未取整的放宽区间。推送读库左界另向前取整到当地日初。
export interface DayInput {
  fixed: OutcomeFixed; date: string; dayStart: number; dayEnd: number; now: number; timezone: string
  source: SourceRead; read: MeasureRead            // read 按 widenRange 的范围取
  runsBetween: (everyMinutes: number, from: number, to: number) => number
  localDate: (receivedAt: number) => string  // 放宽范围可能跨多个当地日，按收到日去重
}
export interface DayTally {
  complete: boolean; reasons: DayReason[]; counted: number; bad: number; unknown: number
  gaps: { from: number; to: number }[]           // 最多 5 段
}
export function tallyDay(input: DayInput): DayTally

// core/src/outcomes/judge.ts、cut.ts、view.ts
export type Verdict = 'met' | 'missed' | 'insufficient'
export type CutReason = 'decision_removed' | 'decision_withdrawn' | 'measure_changed'
export function judgeOutcome(fixed: OutcomeFixed, tallies: readonly OutcomeTallied[], today: string): Omit<OutcomeJudged, 'record'>
export function cutOutcome(fixed: OutcomeFixed, today: string, reason: CutReason): Omit<OutcomeJudged, 'record'>
export function checkJudgement(fixed: OutcomeFixed, tallies: readonly OutcomeTallied[], judged: OutcomeJudged): boolean
export type CurrentDecision =
  | { kind: 'unreadable' } | { kind: 'absent' } | { kind: 'invalid' }
  | { kind: 'present'; workspace: string; type: string; status: string; digest: string | null }
export function cutReason(fixed: OutcomeFixed, current: CurrentDecision): CutReason | null
export function outcomeView(fixed: OutcomeFixed, tallies: readonly OutcomeTallied[], judged: OutcomeJudged | null):
  { counted: number; bad: number; unknown: number; ratio_bp: number | null; late: boolean; days_recorded: number }

// core/src/outcomes/words.ts：measureSentence、verdictSentence、dayReasonWords、unfixableWords、nextJudgeWords
// core/src/ledger/outcome-events.ts
export const outcomeFixedPayload, outcomeTalliedPayload, outcomeJudgedPayload   // zod，类型 OutcomeFixed / OutcomeTallied / OutcomeJudged

// 第 2 节：hub/src/data/observations.ts 的 ObservationsStore 新增
measureRows(identity: SourceIdentity, from: number, to: number, now: number, field: MeasureField | null): MeasureRead
// hub/src/probe/service.ts：ProbeSampleDetail 新增 criteria: string
```

### 三类反复出现的问题，每节都要先防住

- **页面或文档说的与实际不符**：只锁影响结论与上限的数字（观察 1–90 天、最少次数 1–1000000、两位小数、2.5 倍间隔与至少 3 次计划触发、空档最多列 5 段、在测上限 20、"没能生效"每批最多新开 20 条、任务链接最多 20、标题 200 字、`kb_get` 带最近 3 份已判、两个新接口与守卫格数、0 个新错误码），由测试从代码常量比较，不逐字绑定整段文案。原因码到人话只有一张表（`core/src/outcomes/words.ts`），网页、命令行、收件箱、文档里的示例句由同一函数生成或由测试比对。改了说法后按旧说法搜一遍（"这一项由决策度量那一步启用""决策回看""回看日期""`decision.review_due` 仍在用"、PRD §14"第 6 步"的"待做"、`docs/knowledge.md` 里"度量以后启用"之类、任务页与 `docs/delivery-tasks.md` 的"本版本不生效""现在还不生效"、PRD §14"中枢能独立读到合并请求和流水线的状态"）。给人照抄的命令写进文档前在全新临时目录里实际跑一遍。
- **目标坏了断言照样通过**：每个"不算""不记""不判""不发""与之前相同"都有正向对照——"手动探测不算"同一夹具先断言手动采样确实写进了采样库；"没有第二条判定"先断言第一条存在且结论是期望值；"零提醒"同时让一份未达标的度量在另一个库里产生一条，证明计数器会动；"重启后不重判"先断言重启确实补发了那一次（日报事件序号）。等可观察的完成点（事件序号、日报日期），不用固定睡眠。守卫带故意违规的夹具。
- **失败的测试把凭据或原文打进公开日志**：断言只比较状态码、错误码、计数、结论、原因码、标识与摘要；推送数据的 `text`、`fields` 里放运行时标记串，断言账本、成效接口返回、页面与命令行输出里都找不到；像密钥的样例运行时拼接；角色凭据只从临时文件读。

## 1. 定死数据结构（难，现在开）

只写类型、模式、纯函数与夹具，仅 1.0 在 core/src/index.ts 加类型导出、不注册模式、不接中枢、不写账本。先单独提交 1.0，第 2 节从这个提交开分支。

- [x] 1.0 `core/src/outcomes/rows.ts`：`SourceIdentity`、`MeasureField`、`MeasureRow`、`MeasureRead`（签名见上）。第 1、2 节共用，之后不改形状。 在 core/src/index.ts 用 export type 导出这四种类型，让 hub 能从 @raindown/core 导入；第 5 节接线前一并导出所需运行时函数。
- [x] 1.1 `core/src/outcomes/measure.ts`：design D1 的 `measure` 严格模式（未知键拒绝；`threshold` 与 `metric` 的搭配；`baseline`、`target` 必填、0–100 最多两位小数，按十进制小数位转万分整数，0.29 → 29）；`judge_on` 与 `decided_on` 的比较；度量摘要（度量加判定日的规范 JSON 的 sha256，键排序、数字规范化）；观察期计算；`earliestJudgeOn`（下一批日期 + 1 + 观察天数）；`VERDICT_REJECT_MESSAGE`。验证：每个字段的边界（0/100/100.01、两位/三位小数、1/90/91 天、1/1000000/1000001）；`fail_rate` 写了 `threshold` 被拒；同一度量键顺序打乱摘要相同、目标 2 与 2.0 摘要相同；`targetBasisPoints(0.29) === 29`；错误说明不回显值（夹具值含标记串）。
- [x] 1.2 `core/src/outcomes/source-check.ts` 与 `fixability.ts`：`measureSourceProblem` 写入时与定下时共用（数据源不存在返回 `null`，由调用方决定放行或报 `source_missing`）。`fixability` 按 design D3 表返回定下内容、`skip`（已有在测，或同一写法有过到期判定；只有截断判定的不挡）或原因码；`window_started` 带最早可行的判定日；`samples_unreachable` 用调用方传入的 `maxPlannedRuns`；任务引用超过 20 个时只留前 20 个并记 `tasks_truncated`。验证：每个原因一个只触发它的样例与一个合法对照；观察期第一天等于 `today` 时 `window_started`、晚一天时可定下；第 20 项可定、第 21 项 `too_many`；`maxPlannedRuns` 等于 `min_samples` 时可定、少 1 时 `samples_unreachable`；探测写了 `subject` 或 `fields.<键>` 报 `field_unsupported`；推送 `expect_every_minutes: 1440` 可定。纽约时区 2026-03-08 / 2026-11-01 每 5、15、60、120、1440 分钟的 `plannedRuns` 分别是 276/288、92/96、23/24、12/12、1/1——这组数在第 5 节接线测试里核对，纯函数只吃传入值。
- [x] 1.3 `core/src/outcomes/tally.ts`：`classifySample`（先排除手动、写入者和对象不符，再由 tallyDay 去重；unknown 单独记；fail_rate 只按 ok/fail，允许 number 为 null；只有 over_threshold 要求 number 非空，用这个已取出的数按 value 比较，不再取 fields）；`widenRange`（向两边各放宽 2.5 倍间隔，后端不超过 `now`）；`tallyDay` 按 design D4：先判 `timezone_changed`（成立就只记这一条），再 `source_missing`、`source_changed`、`not_covered`（`covered_after` 不早于 `dayStart`）、`no_samples`，最后在放宽的范围里对算数的采样找空档（同一收到日内按（对象，观测时间）去重、`observed_at` 为 null 的不去重；间隔取两端 `every_minutes` 较长者或定下时的推送间隔；探测要求其间 `runsBetween` ≥ 3；没有更早的算数采样时空档起点取放宽范围起点与 `covered_after` 中较晚者，没有更晚的时终点取放宽范围终点），裁到这一天，空档最多列 5 段，原因照实记。`INTERRUPT_FACTOR` 引用 `core/src/sources/status.ts`，越线比较引用 `core/src/automation/checks.ts`，不复制常量，不让 core 依赖 hub。验证：`decision-outcomes`"计数口径""每天记下计数""数据从什么时刻起是全的"的每个 Scenario 一例；无前序且中午才有第一条；手动探测填空；角色先到与本人同键；带数值的 `unknown`；23:50 正常、23:55 与 00:00 没测成、00:05 正常 → 两天各一段；前一天 23:00 后停到 00:10 → 这一天也有空档（只从 0 点算会漏掉，留作回归用例）；保留 2 天、每天 07:00 推一次、前一天那条已到期 → 完整；夏令时拨快与拨慢两天（`TZ=America/New_York`，固定日期，23 与 25 小时都完整）；没给观测时间的 100 条算 100 条；时区变了只记一条原因。 放宽只为找端点，计数、坏数、没测成和采样口径检查均限当天。先按写入者、对象、手动过滤，再按收到日去重，最后判算数。推送的左界向前取整到所在当地日零点后读取，按整日去重后再截回原放宽范围；否则前一天范围外的首条会让范围内的重试看似新数据。若前日首条可能已被删（覆盖起点落在该日），该日的显式时间推送不能单独证明空档已填。探测读取前无法知道两端间隔，按允许的最大探测间隔放宽，找到最近的有效端点后仍用两端实际间隔较长者判，只有一端用这一端。没有有效端点时记 no_samples，不猜探测间隔。只记录与当天有正长度交集、且空档左端加一个判定间隔严格早于次日零点的空档。先用未裁剪的左端判断，再裁到当天。每 5 分钟一次，23:55 正常、次日零点起停机，前一天不算空档；23:50 正常、次日 00:05 才恢复，两天各记一段。 验前日 20:00 首条、23:59 重试，次日 01:00 才到首条，间隔 60 分钟，次日仍有空档。
- [x] 1.4 `core/src/outcomes/judge.ts`、`cut.ts`、`view.ts`：`judgeOutcome`（缺天列 `not_tallied`、条数不够写有多少要多少、整数比较）、`cutOutcome`、`checkJudgement`（没有截断原因时判定日期不早于判定日、结论与缺什么按计数重算一致；有截断原因时判定日期早于判定日、结论证据不足）、`cutReason`（读不到与格式不合法返回 `null`；不在了、换了类型或项目 → `decision_removed`；不再 approved → `decision_withdrawn`；摘要不同或删了度量 → `measure_changed`）、`outcomeView`（合计、比例万分数（零分母为 null）、是否补判、已记天数，网页、命令行、日报共用）。验证：目标 2、至少 100：100/1 达标、100/2 达标、100/3 未达标、20/0 证据不足；观察 3 天其中一天不完整 → 证据不足且只列那一天；合计 99 → 证据不足；同时缺日和不足时两项均列，截断不附缺项；`checkJudgement` 对改过结论或缺什么的判定返回不一致（正向对照：原样通过）；带截断原因却给了达标、判定日期已到却带截断原因都不一致；`cutReason` 每种输入一例，只改正文、标题、`sources` 不截断。
- [x] 1.5 `core/src/outcomes/words.ts`：度量一句话、结论一句话、六个每天原因与 `not_tallied`、九个不能定下原因、三个截断原因的说法与改法、"下次判定"与"定下口径"的实际时间；全部写给不懂技术的人，不出现原因码与英文键。验证：遍历每个原因枚举都有说法（漏一个测试失败并写明在哪补）；design D8 里的示例句由这里生成后逐字比对；角色用的固定模板里没有旧标题或配置名。
- [x] 1.6 `core/src/ledger/outcome-events.ts`：三种事件载荷模式与合法、反例夹具（含每种字段越界）。`outcome.tallied` 只有编号、日期、是否完整、原因、算数、坏、没测成、空档（≤5）；`outcome.judged` 只有编号、结论、缺什么（逐天日期与原因、可选的"有多少、要多少"）、可选截断原因、判定日期——比例、合计、补判、应有次数都不进载荷。正例允许固定配置 `measure.threshold.value` 与判据摘要；反例在三种事件里注入样本的 `value`、`fields`、`text` 均拒绝。

**完成标准**：上面每个模块有纯函数测试；仅 core/src/index.ts 加类型导出；没有新挂载的路由；`schemas/` 没有变化。

## 2. 采样记判据与读函数（易，现在开，从第 1 节的 1.0 提交开分支，第 1 节之后合并）

- [x] 2.1 `hub/src/probe/service.ts`：`ProbeSampleDetail` 加 `criteria`（出发与返回核对用的同一个判据摘要），计划探测与手动探测都写。验证：`address-probe`"采样记下探测判据"——改地址前后两条采样 `criteria` 不同；只改间隔相同（正向对照：两条都有 `criteria` 键）；取证不写采样（原测试照过）。
- [x] 2.2 `hub/src/data/facts.ts`：`probeFacts` 沿用现有白名单，只补回归测试，返回里不带 `criteria`（角色经 `data_query` 看不到）。验证：角色与本人查探测数据源的返回里都没有 `criteria` 键；正向对照：直接读采样库那条记录有。
- [x] 2.3 `hub/src/data/observations.ts` 覆盖起点：采样库加表 `coverage(source, workspace, origin, covered_after, last_received_at)`（打开时建），只增不减。到期清除与超量删除在同一个事务里按身份取被删行最大的收到时间推进 `covered_after`；某个身份第一次写入时插入这一行、`covered_after` 取此刻；写入时收到时间比 `last_received_at` 早一分钟以上，`covered_after` 推到原来的 `last_received_at`；`last_received_at` 取最大值。验证：保留 2 天、每天 07:00 推一次，次日 08:30 读到的 `covered_after` 是前一天 07:00、早于这一天 0 点；每小时 5 条、第一小时后保留从 2 改 90，第三天 01:00 读到的 `covered_after` 落在第一天第一小时（不论那 5 条已物理删除还是只是到期）；超量写入后等于被删最后一条的收到时间；升级（旧库没有这张表）后第一次写入时刻；换库后从新库第一次写入算；D+1 00:05 写入后拨回 D 23:55 再写 → `covered_after` 为 D+1 00:05；正向对照：没删过、没回拨时 `covered_after` 等于第一次写入时刻；写入的耗时测试照过；表里没有采样原文。 初始化覆盖行与首次写入或清除同事务。升级后先清除再写入、同身份多条乱序删除取最大时间也要验。
- [x] 2.4 `hub/src/data/observations.ts` 读函数：`measureRows(identity, from, to, now, field)` 返回 `[from, to)` 里未到期的行（`MeasureRow`，不带 `text`；`number` 按 `field` 取有限数；只有未显式传入时 observed_at 为 null；写入时在 samples 加 observed_explicit 位，按请求是否提供 observed_at 写入，不能由两个时间戳是否相等推断。旧库打开时幂等补列；旧行只能以两时刻不等推断显式，升级前行不作观察日计数。原有查询仍返回原来的时间戳。；探测行带 `manual`、`every_minutes`、`criteria`）和读取时的 `covered_after`（与"已到期未删行里最大的收到时间"取大的；这一行不存在时取 `now`）。验证：边界时刻（正好 `from` 的属于、正好 `to` 的不属于）；到期未删的行不返回但推进 `covered_after`；不同身份互不影响；返回里没有 `text` 与整个 `fields`。 显式时间等于收到时间再重试只算一条；同批省略时间 100 条均保留。

**完成标准**：现有探测、查数据、日报测试全过；没有改动任何对外返回的模式（`schemas:check` 无变化）。

## 3. 决策头部启用度量（易，等 1 与第 5 步第 6 节）

- [x] 3.1 `core/src/kb/schema.ts`：`decisionHeader` 接入 1.1 的模式；`DECISION_RESERVED_KEYS` 只剩 `verdict`，说明改为 `VERDICT_REJECT_MESSAGE`；度量与判定日成对、判定日晚于决定日。`bun run schemas:gen` 更新 `schemas/kb/*` 与字段说明。
- [x] 3.2 度量数据源检查：`core/src/write/commit.ts` 的 `validateEntries` 在上下文带 `measureSource`（`measureSourceReader`）时查，决策带度量且 `config/sources/<标识>.yaml` 存在、读得出时，用 1.2 的 `measureSourceProblem` 检查，不是同项目内部数据源返回 `validation_failed`（字段 `measure.source`，说明写明哪个数据源、为什么、怎么改）；不存在或读不出（坏文件）放行。上下文只在两处提供：`write/knowledge.ts` 的 `applyChange`（批准知识差异与本人直接写 `writeKnowledge` 共用，经 `changeIssues(..., owner=true)`）与统一写入口 `commitWrite`（`writeEntry` 等）；角色提差异的 `checkKbProposal` 不提供，所以不查。核对过：带决策的写入只有这三条，主管接受提案写决策（`write/decision.ts`）不带度量。验证：`decision-outcomes`"度量只用同项目的内部数据源"三个 Scenario；角色提差异指向外部、别的项目、不存在、文件损坏的数据源四份都成功，除编号外角色所见逐字节相同，本人批准失败也不改变角色所见（`hub/test/outcomes-decision-measure.test.ts`）。
- [x] 3.3 改写 `core/test/kb-schema.test.ts`"decision 拒绝 measure、judge_on、verdict"为：`verdict` 被拒（新说明）、合法度量通过、只写一半被拒、`measure: 'x'` 被拒；经第 5 步本人写入与知识差异两条路各验一次 `verdict` 被拒且知识库不变。
- [x] 3.4 建立 `hub/test/outcomes-not-enabled.test.ts`（见"中间版本"）。

**完成标准**：`knowledge-tiers` 修改后的三个 Scenario 与 `decision-outcomes`"决策里的度量""度量只用同项目的内部数据源"全部 Scenario 有测试；巡检对 `verdict` 的手改文件报 `invalid`，对外部数据源的度量不报（与 design D1 一致）。

## 4. 账本接线（难，等 1 与第 5 步第 5、6 节）

- [x] 4.1 `core/src/ledger/events.ts`：三种事件并进 `eventPayloads`，作用域 workspace、写入者只许中枢；`bun run schemas:gen`。 本节一并接入 core/src/ledger/observation-events.ts 的日报 outcomes 可选模式，4.3 才能测试正反两种配对；5.2 负责实际生成。
- [x] 4.2 `hub/src/ledger/schema.ts`：投影表 `outcomes`（design D7 的列）、`(workspace, decision) WHERE state='pending'` 部分唯一索引、`(workspace, state, judge_on)` 索引、`events` 上 `outcome.tallied` 的（编号，日期）部分唯一索引；打开旧账本时建。
- [x] 4.3 `hub/src/ledger/apply.ts`、`store.ts`：写入收口按 design D7 表校验（用 1.4 的 `checkJudgement`），重放只验结构；投影由事件重建；读函数 `outcomeById`、`outcomesByWorkspace`、`pendingOutcomes`、`talliesOf(record)`、`fixedDigests(workspace, decision)`。验证：`decision-outcomes`"成效的账本事件"四个 Scenario；同一决策第二份在测被拒；同一写法只有截断判定时可再定下、有到期判定时被拒；计数日期在观察期外或这一天未结束被拒；重建投影前后逐行相同（先断言非空）；旧账本（没有这张表）打开后照常重放。 另验作用域与固定项目不同、坏数超过总数、同批重复、日报成效行与本批判定不一一对应、在测第 21 份，都整批回滚；判定载荷里出现比例或合计字段被模式拒绝。 另验格式合法但与度量及判定日不符的摘要、伪造判定日期、日报同编号但结论相反、截断夹带缺日，均整批回滚。

**完成标准**：收口的每条拒绝各有一例与一个正向对照；账本里找不到 `value`、`fields`、`text` 的标记串（夹具故意把它们放进计数的输入）。

## 5. 日报那一批里定下、补记、判定（难，等 2、3、4）

- [x] 5.1 `hub/src/reports/daily.ts` 的 `prepare`：整批开始时取一次实际时间，算出 `today`（D3），这一批都用它；读 `brain` 当前提交（`readPatrolTree`，与巡检同一快照，按提交号缓存），读各数据源文件；对在测度量按观察期里已结束、未记的每一天，用 `widenRange` 放宽后调 `measureRows`，日界与 `runsBetween` 用 `hub/src/inbox/cadence.ts` 和日报的 `plannedRuns`；探测类定下前按逐天 `plannedRuns` 求出 `maxPlannedRuns`；采样文件没打开时跳过计数；读 `brain` 失败时记下"读不到"（不截断、不定下、不关 `ocx` 条目）。`compose`（同步）：用 1.2–1.4 构造事件与收件箱条目，和日报一起进同一次 `appendMany`。顺序（design D6）：每份在测的先补记；观察期已全部结束的到期判定；没结束的按 `cutReason` 截断；最后按 D3 定下新写法（观察期最早从明天开始）。"没能生效"条目按决策标识排序、每批最多新开 20 条；单条条目载荷坏了或放不下，跳过那一条并写日志，不让整批失败。 用 22 日摘要补发时实际已到 23 日凌晨、23 日到期的夹具验照旧口径判；核对日报行与判定一一对应，漏行或多行回滚。今日预览不写成效。 传入当地日期函数；探测按最大合法间隔放宽，推送从放宽左界所在日零点读，按 D4 去重再裁剪。
- [x] 5.2 日报：`core/src/reports/daily.ts` 的载荷加可选 `outcomes`（这一批判出的每份一行，含截断），`core/src/ledger/observation-events.ts` 的 `report.daily` 模式沿用 4.1（可选字段，旧日报照常重放）；日报的"要看一眼"理由清单不变；有事的日子收件箱条目正文带这几行。验证：`daily-report`"日报列出当天的成效判定"两个 Scenario；达标那天日报不进收件箱（正向对照：同一天另有一张失败任务时进，正文带成效一行）。 验 20 个最长标题和长原因列表，收件箱截短仍可打开完整日报。
- [x] 5.3 收件箱（每批最多新开 20 条 `ocx`，读失败不关）：`core/src/inbox/schema.ts` 来源枚举加 `outcome`；未达标、到期证据不足条目 `oc.<编号>`，截断不发，不能定下条目 `ocx.<项目、决策标识和写法摘要的规范元组哈希前 12 位>`；`ocx` 条目在定下或写法变了时关闭（原因 `resolved`）；达标不发；默认级别 Decide。 先排除已发编号再取 20 条；扫描确认删除、撤回或去掉度量也关闭，解析失败不关。
- [x] 5.4 验证（中枢级测试，假时钟、临时目录）：`decision-outcomes`"定下口径""观察期里改口径就截断""每天记下计数""到期判定"全部 Scenario；`inbox`"成效条目"四个 Scenario；`decision-outcomes`"没能生效的提醒有上限"两个 Scenario；纽约时区 2026-03-08 / 2026-11-01 每 5、15、60、120、1440 分钟的 `plannedRuns` 实算为 276/288、92/96、23/24、12/12、1/1，其中每 5 分钟长日另有 `hub/test/daily-report-hub.test.ts` 的真实调度对照；批准后下一批定下、观察期从再下一天开始；观察期里改目标 → 原记录截断且没有 oc.，新写法同一批定下或报 window_started 并发一条 ocx.；观察期结束后才改 → 照判；`brain` 目录临时改成不是仓库的一天 → 不截断，恢复后照旧在测；停机 3 天后补判、页面显示补判（由日期推出）；22 日那次补发到 23 日 07:00 才跑、23 日到期 → 照常判；判定那一批写入失败（注入失败）后日报、计数、判定都不在、重启后即使同日未补发，下次新日报后也只有一条判定；同一天重复触发 `fireOnce` 只写一次；时钟回拨后不重判。
- [x] 5.5 3.4 的中间版本断言反转。

**完成标准**：判定不调用模型（假 `claude`、`codex` 程序计数为 0）；日报原有测试全过，没有成效时日报载荷与之前逐字节相同。

## 6. 接口、操作、命令行（易，等 4 与第 5 步第 5、7 节）

- [x] 6.1 `core/src/ledger/protocol.ts`：`outcomes-list`（查询参数 `workspace`、`state`）、`outcomes-show` 两个接口的请求与响应模式（响应含人话字段，人话由 1.5 生成）；不加错误码。
- [x] 6.2 `core/src/ops/outcomes.ts`：`outcome_list`、`outcome_show`，`userOnly`，加入 `ops/index.ts`；命令行与 MCP 自动生成；人读输出用 1.5。
- [x] 6.3 `hub/src/outcomes/routes.ts` 挂载与接口登记；守卫表两行照 `reports-daily`；`cli/test/{user-only-guard,mcp-parity}.test.ts` 同步。验证：`role-visibility`"成效接口的守卫"；`decision-outcomes`"查看成效"两个 Scenario；不存在的编号 404；文档里的接口数与守卫格数由守卫生成。

- [x] 6.4 `kb_get` 带成效（只在中枢一侧）：`hub/src/kb/index.ts` 在角色会话与派工会话读 `type: decision` 时，先按原规则核可见性，再按当前条目的项目与标识从投影取在测的一份与最近 3 份已判的，附只读 `outcomes`（design D8 的字段，人话用 1.5 的固定模板）；`core/src/schema/search.ts` 的可信返回定义（`kbGetTrusted`）加可选 `outcomes`，`core/src/ledger/protocol.ts` 只引用它。本人命令行与没绑定的本机会话走 `core/src/ops/search.ts` 的本地读取，不连中枢：`--json` 不带这个字段，人读输出在带度量的决策下面加一句"成效请用 `raindown outcome list` 或网页查看"；不新增接口，不让本机会话借本人的权限。检索、字段查询、简报、受管区块、任务说明不带。验证：`knowledge-access`"读决策时带上成效"四个 Scenario、`role-visibility`"角色读到的成效"（同一请求两份库）；同一路径换项目后新项目不见旧记录；返回里找不到提交号、事件序号、判据摘要（夹具里放运行时标记值）；实际跑一次 `raindown kb get` 与一次角色会话 `kb_get` 分别核对返回；出口守卫 `external-exit-guard` 照过。

**完成标准**：角色工具清单不变（六个），任务说明大小不变。

## 7. 网页（易，等 5、6 与第 5 步第 8B 节）

- [x] 7.1 项目页顶部（`task-board-web`"项目页顶部的度量"）与成效页（"成效页"）。
- [x] 7.2 任务页："这张任务提出的建议"（按建议的 `from_task`）与"相关决策的成效"一节（按成效记下的 `tasks`）；验证"一路点过去"——测试从分诊任务页的 HTML 取链接逐跳请求，每一跳只用上一页里的链接。
- [x] 7.3 决策表单的度量各项与差异页度量人话（扩展第 5 步 8B 的表单与差异页）；数据源下拉只列本项目内部数据源；选了每天推一次的数据源时的提示；差异页按 D8 仅在可能截断时给条件提示；错误逐字段显示、已填项保留。
- [x] 7.5 日报页"成效"一小节（`daily-report`"日报列出当天的成效判定"）；项目页"最近已判"显示截断原因；截断的旧记录在项目页与成效页显示原来的目标、日期和原因，同一决策定下的新记录不盖掉它（页面测试：同一路径先截断后新定下，两条都在）；任务引用超过 20 张时写明只列了前 20 张；"没能生效"一节列全（不受每批 20 条的限制）。
- [x] 7.6 任务页约定一节的观察期说法（`hub/src/ui/task-views.tsx` 约定区块，现为"现在还不生效，签收后任务直接完成"）：核对后这句在本变更之后仍然属实（交付约定的观察期依旧只保存），但"现在还不生效"暗示以后会生效，改成 `deliverable-spec`"观察期只保存"的新说法并链到 `docs/outcomes.md`；`task show` 人读输出同一句；改写 `hub/test/ui-tasks.test.ts` 里对旧说法的断言。
- [x] 7.7 文案经 `hub/test/web-wording.ts` 检查：页面不出现原因码与英文键；手机宽度与深浅色下项目页顶部一屏内看得到"下次判定"。

**完成标准**：每个新页面与新区块有页面测试；非本人请求成效页按网页现有规则拒绝。

## 8. 演示与文档（易，等 7 与第 5 步第 9 节）

- [x] 8.1 `docs/outcomes.md`（新，写给不懂技术的人）：怎么写度量（表单与文件两种写法各一例，例子用演示数据源）、什么时候定下、哪些度量定不下、观察期里改了会怎样（截断）、一天怎么算完整（含每天推一次的推送时间离 0 点留一小时）、三种结论、证据不足怎么办、为什么手动探测和角色写的数据不算、为什么结论不能写在文件里、恢复备份后会怎样（design D10）。
- [x] 8.2 `docs/demo.md` 成效一节（`demo-environment`"成效的演示"）、`docs/observations.md`（采样多记判据、超量删除会让当天不能用于成效）、`docs/knowledge.md`（决策可写度量、只能用同项目内部数据源、`kb_get` 带成效，去掉"以后启用"的说法）、`docs/inbox.md`（来源 `outcome`，截断不发）、`docs/delivery-tasks.md`（观察期说法）、日报说明（成效一节）、PRD §14 第 6 步标为已做、§9"效果核验"写明实际口径、§14"从零开发"那段把"中枢能独立读到合并请求和流水线的状态"照 design D11 改成现状（交付任务读不到，列为后续）。
- [x] 8.3 按"三类问题"第一条的旧说法逐个搜一遍并改完；文档里的命令在全新临时目录里实际跑过。

## 9. 不开模型的端到端总验收（难）

用 `scripts/outcomes-e2e-hub.ts`（复用 `observations-e2e-hub.ts` 的子进程中枢与假时钟；时钟起点取 `RAINDOWN_E2E_CLOCK_START`）。计数器：`PATH` 前放 `claude`、`codex` 两个假程序（被调用时写标记文件），叫醒、派工、推送、收件箱条目、任务数；"0 次"= 全部为 0 且标记文件不存在；每个计数器各有一次正向对照。已有测试覆盖的部分**引用**，不重写。

- [x] 9.1 交付合格但未达标（一路追到成效）：靶子连续 503 → 自动开分诊任务（第 4 步 `observations-e2e-fault` 的做法）；分诊角色提建议、本人批准出修复任务；本人先写带修复任务引用的已批准决策（暂不设度量，供 9.2 读）；修复任务按 `demo-fix` 约定交结果单、中枢取证通过、本人签收（第 4 步 `observations-e2e-evidence` 的做法）；本人为原决策补度量（`sources` 含修复任务，`fail_rate`，基线 5，目标 2，观察 1 天，至少 100）；先让站点恢复，确认下一批日报已定下且覆盖观察日从零点起的计划探测；观察日靶子每 5 分钟一次、普通日 288 次中分散失败 6 次（6/288 > 2%，避开连续故障触发）；到期判未达标、收件箱有 `oc.` 条目、日报"成效"一节有这一行。再从分诊任务页 HTML 取链接逐跳走到成效页与决策条目页（`task-board-web`"从故障一路点到成效"）。
- [x] 9.2 换工具接手：9.1 的修复任务先由工具 A 的会话领取、交第一版被本人退回；关掉 A；工具 B 用同一角色凭据继续原有效领取（核对领取编号未换），读到退回理由与决策，交第二版被签收；判定之后工具 B 的会话 `kb_get` 这条决策，读到"未达标"和那句人话（正向对照：判定前读到的是"观察中"）。换手机制本身引用 `packages/cli/test/roles-e2e.test.ts` 的"关掉的工具…接着交"与"旧工具还在动"两例，这里只验在成效链条里能接上。
- [x] 9.3 三组数据三种结论：三个数据源均在观察日前已有写入，跨日保持正常频率（含观察日前后各一段，避免边缘空档），同一观察日——探测每 5 分钟（288 次）失败 2 次 → 达标（等于目标的边界由 1.4 的纯函数测试覆盖）；推送 100 条（观测时间各不相同、全天均匀到达）坏 3 条 → 未达标；推送只到 20 条（`expect_every_minutes: 60`，全天均匀推，每天完整）→ 证据不足（"只有 20 次，至少要 100 次"）。探测每 15 分钟、至少 100 次的度量在定下时就被拒（`samples_unreachable`，收件箱一条）。另一个库：观察日中途改探测地址 → 证据不足（口径改过）；观察 3 天的度量在第 2 天把目标改松 → 第二天早上截断为证据不足、旧记录 0 条 oc.、新写法未改判定日恰好 1 条 ocx.；观察日 14:00–16:00 停中枢 → 证据不足（列出空档）且**不是**未达标。
- [x] 9.4 恢复备份后已撤权限不复活：签发角色凭据、让它领一张任务；做一份账本备份；撤销凭据、从角色文件拿掉 `task_create` 和 `ws/demo`；停中枢、把备份放回 `state/ledger-v2.db`、启动。断言：旧凭据 401；新签的凭据建任务 403；`ws/demo` 的任务对它与不存在相同；备份里它持有的那张领取上的上报、交结果单被拒。正向对照：恢复前用旧凭据确实能领任务。 用真实在线备份并核对备份含有效领取；恢复时不回滚登记表与配置，保留另一可见项目，另用新凭据在该项目验建任务被拒，单独去掉领取资格但保留可见性验持有动作，排除过期、凭据失效与不可见造成的假通过。
- [x] 9.5 动作不重做：9.1 判定与条目生成之后做一份备份；放回同一份备份重启两次：判定、日报、`oc.` 条目、分诊任务、修复任务各仍只有一份；同一结果单重复提交返回同一回执（引用 `delivery-tasks` 已有的重复提交测试的做法）。正向对照：第一次启动确实补发过一次日报（事件序号增加且日期相同时不写）。另一组：观察 3 天的度量记下第 1 天后做一份备份；停中枢、删掉采样文件、放回备份、启动：第 1 天的计数仍在且不重算，丢了采样的那一天记 `not_covered`，之后的天正常补记，到期证据不足、只列那一天；同样的备份在采样文件还在时放回 → 所有天完整、到期正常判（`hub-daemon`"观察到一半时恢复""只放回账本"）。 比对备份前后业务编号与事件，重交保持原身份、领取、提交键及内容；补发正例用另一日期。第二组第 2 天中午换库，当天恢复写入并持续采满第 3 天；保留采样的对照组停机短于空档阈值。
- [x] 9.6 整天正常零打扰：一份在测度量下跑满一天 288 次正常探测（第 4 步 `observations-e2e-quiet` 的做法）：0 个新任务、0 次模型调用、0 条收件箱条目、0 次推送；这一天之后的那一批只新增一份日报、一条计数、一条到期判定（定下事件在前一天另算，不断言全账本无新增）；到期判达标，仍 0 条条目，日报"成效"一节有一行达标。正向对照沿用 `scripts/observations-e2e-quiet.test.ts` 已有的那一组。正向对照见"三类问题"。
- [x] 9.7 从空仓库交出首个提交能被验收：演示的空仓库 `sandbox-repo`（`git init` 后无提交）；测试扮演的角色在里面提交第一个提交；一份要求填"仓库路径""提交号"、由人确认的交付约定；角色交结果单；本人签收。测试另用 `git rev-list --parents -n 1 HEAD` 核对只有一列且等于结果单提交号，并在角色提交前核对仓库还没有 HEAD，以此确认这个提交号确实是该仓库的第一个提交（中枢本身不核对，已定由本人确认，见 design D11）。
- [x] 9.8 时间边界：中枢时区设为 `America/New_York`，观察期跨夏令时切换那一天 → 完整、不报空档；判定日那天 08:30 中枢关着、10:00 启动 → 照常判、不标补判；关到判定日后 3 天 → 补判；判定后把假时钟拨回判定日前一天再前进 → 不重判、已记天不变；另设未记日发生跨午夜写入倒退（D+1 00:05 → D 23:55 → D+1 00:10），D 与 D+1 都记 `not_covered`；保留 2 天、每天 07:00 推一次 → 完整；第一小时后把保留从 2 天改成 90 天、第三天 01:00 补记 → `not_covered`、到期证据不足；升级当天 → `not_covered`。
- [x] 9.9 失败输出检查：故意改坏 9.3 的一个断言在子进程里跑，先断言子进程输出里有这个断言的名字（证明走到了），再在捕获的全部输出（含异常栈）里搜不到推送数据里的标记串和凭据明文。 先从临时采样库确认标记串已入库，再触发失败。
- [x] 9.10 保留数据目录：`RAINDOWN_E2E_KEEP_HOME=<临时目录>` 时，9.1、9.3 各组与 9.8 补判组分别在独立子目录，写清场景和日期对应关系，各组结束在没有待判记录的状态。各场景跑完后把数据目录留在那里（端口写进它的中枢设置），供第 10 节载入；不设时照常清理。

**完成标准**：七项验收（9.1–9.7）各一个 `describe`（9.1 从任务页点到成效的网页一段另起一个）、各有正向对照。实际用时：本机负载 55–90 时七个文件串行共约 8 分钟（trace 130 秒、verdicts 105 秒、quiet 87 秒、output 65 秒、clock 57 秒、restore 12 秒、first-commit 9 秒）；自动检查按耗时分片并行跑。9.3 A 拆成准备与判定两个用例，忙时单个用例最慢约 2 分钟，离 300 秒上限有余量。

## 10. 演示环境手工验收（难，主管亲自核对证据）

**前置**：`bun install` 完成。只用新建的临时目录，不碰 `~/raindown-home`、`~/flow-home` 和全局配置；不需要模型。命令照 `docs/demo.md`"成效：当场演示"一节：终端 1 用 `mktemp -d` 建目录后 `bun run demo init && bun run demo start`，终端 2 `bun run demo target`，终端 3 用那里定义的 `rd`（演示目录）和 `kd`（端到端留下的各组数据，配合终端 4）。

- [x] 10.1 演示第 1–3 步（真实时钟）：网页打开 demo 项目页 → 顶部是空状态说明（截图）。在知识页新建一条决策，看什么选"失败的比例"、数据源 demo-site、原来 5%、目标 2%、观察 1 天、至少 100 次，判定日是后天 → 页面写明决策已保存、成效目标什么时候开始检查；项目页写"<下一次算日报的实际日期与时间> 生效，最早第二天开始观察"（截图）。再建一条选"越过某个数的比例"但不填越线条件 → 表单在该处写明要填什么（截图）。用 `rd kb write` 写一条带 `verdict: met` 的决策 → 被拒，说明结论不能写在文件里（贴输出）；再写一条指向外部数据源 demo-feed 的 → 被拒，说明只能用这个项目的内部数据源（贴输出）。
- [x] 10.2 演示第 4 步：等过第 1 步设的算日报时间，核对项目页与 `rd outcome list` 已生效，且这次扫描早于观察期第一天；同一天再把时间改到稍后，到点不生成第二份日报、不多出成效记录。中途截断用 10.3 的多日数据验。
- [x] 10.3 演示第 5 步：`RAINDOWN_E2E_KEEP_HOME="$W/e2e"` 下依次运行 `bun test scripts/outcomes-e2e-verdicts.test.ts`、`bun test scripts/outcomes-e2e-trace.test.ts`、`bun test scripts/outcomes-e2e-clock.test.ts -t '关到判定日后'`；按 `场景清单.md` 逐组 `kd hub start`，停掉再换下一组。各组"最近判定的"合起来有达标、未达标、证据不足、补判、中途停止各一（截图）；日报页"成效判定"一节列着当天判出的几行（截图）；点证据不足 → 成效页写明哪一天缺什么（截图）；从分诊任务页开始只点链接走到建议、修复任务、成效页、决策条目页（每一跳截图）；收件箱里有"成效未达标""成效证据不足"，没有达标与旧记录截断的 oc.，新写法无效时另有 ocx.（截图）；修复任务页约定一节的观察期写明只作记录（截图）。
- [x] 10.4 手机宽度与深色模式下各看一次项目页顶部与成效页（截图）。
- [x] 10.5 照演示"收尾"停掉中枢和靶子，确认端口已释放、临时目录已删。

**完成标准**：每一步的截图或输出放进合并请求说明（不含凭据与本机路径里的用户名）；与预期不符的一条也不放过，先修再验。
