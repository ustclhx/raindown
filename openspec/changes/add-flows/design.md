# Design

代码位置以 2026-12-27 的主分支为准。标"推测"的没有核实过。

## D1 定义

一个工作流一个文件：`config/flows/<项目标识>/<工作流标识>.yaml`，和约定、项目一样进配置仓库，写入排进现有的写入队列。

```yaml
id: three-drafts
name: 多方独立出方案
use_when: 大方案，要比较几种思路
places:
  writer:   {who: [aa, bb, cc], different_models: true}
  lead:     {who: [dd]}
  reviewer: {who: [bb], backup: [cc]}
limits: {tasks: 8, hours: 24, parallel: 4}
steps:
  - {id: draft,  by: writer, goal: 独立写一份方案, separate: true, gives: {plan: doc, unsure: line}}
  - {id: merge,  by: lead, after: [draft], at_least: 2, goal: 合成一稿并写明取舍, gives: {plan: doc, choices: list}}
  - {id: review, by: reviewer, after: [merge], goal: 逐条写必须改和可以不改, not_by: [merge], other_model: [merge],
     gives: {verdict: [ok, fix], must: list}, back: {when: {verdict: fix}, to: merge, max: 2}}
  - {id: read,   by: owner, after: [review], shows: merge.plan}
```

- 和方案的写法比，人直接写在位置上（`who`），`count` 由人数得出，少一个会对不上的数字。
- 标识：工作流和步骤都是小写字母开头、最多 20 个字符。步骤最多 12 个，每个位置最多 8 人。
- `gives` 四种：`doc` 长文、`line` 一句话（≤300 字）、`list` 一行一条（≤2000 字）、写成数组的是可选值（2–6 个）。每步 1–6 项，长文最多一项。
- `when`、`back.when` 只能是"某个可选值字段等于某个值"。不写表达式：表达式要另做解析、报错和说明，两个模板都用不到。
- 不认识的键一律拒绝。第 3 期的键（`each`、`every`、`expect`、`links`）单独报"还不支持"，免得人以为写错了字。

### 保存时核对

纯函数 `checkFlow(def, roles, project)`，一次列出全部问题。

| 查什么 | 为什么 |
|---|---|
| 引用的步骤、位置、字段都在，没有重名 | — |
| `after` 没有互相等；`back.to`、`when`、`not_by`、`other_model`、`shows` 指的都在它前面 | 唯一允许的来回是有上限的退回 |
| 每一步都走得到；最后一步只有一个 | 走不到的步骤会让运行永远不结束 |
| 每个人都在、能进这个项目、能接只读任务 | 开了建任务能力的不能接只读任务（规则 P2，`permits.ts`），**所以总入口不能当里面的一员** |
| `separate` 的位置至少两个人，没有重复 | 同一个 bot 不能占两份 |
| `not_by`：两个位置的人和候补不重叠 | 上例里 reviewer 和 merge 的 lead 不重叠；和 writer 重叠可以 |
| `different_models`、`other_model`：涉及的人都填了模型，并且不同 | 没填或相同，开不了 |
| 有人能读外部内容时，后面每一步的人也都要能读 | 含外部内容的任务只能给能读的角色（规则 P4），否则会卡在中间 |
| 最多会建几张任务 ≤ `limits.tasks`（默认 8，这一期最多 20） | 退回重做不另算 |

开跑时、换人时用同一个函数再核一遍：保存之后角色可能变了。

## D2 每一步是一张任务

由中枢建，照现有的 `delivery/hub-task.ts`：写入者 `hub`，只读，来源 `flow`，指给位置上的人。

- 目标是步骤的 `goal`。使用者开跑时写的话放在说明里的 `flow.owner`，不拼进目标：两样都是使用者写的，分开放，下一步的人看得出哪句是这一步要做的。
- 约定由 `gives` 生成，名字 `flow-<工作流>-<步骤>`，检查只有"必填都填了"。任务里本来就固定了约定全文和版本（`task.created` 的副本，`ledger/store.ts` 按副本核版本），不需要对应的文件。
- "我要亲自看"为否，交了就自动完成并推进。要使用者看的写成 `by: owner` 的步骤。

## D3 推进

一次运行的状态全部由账本算出来：`flow.started` 里的定义、这次运行的任务、`flow.decided`。

```ts
// packages/core/src/flows/next.ts，纯函数
export function nextMoves(run: RunFacts, now: number): Moves
export interface Moves {
  create: NewStep[]                       // 建新任务
  rework: { task_id: string; round: number; inputs: FlowInput[]; missing: FlowMissing[] }[]
  backup: { task_id: string; to: string }[]
  cancel: string[]                        // 上游重做，正在做的下游停掉
  pause: PauseReason | null
  finish: boolean
}
```

放成纯函数的理由：推进是这件事里最容易错的，纯函数能用随机生成的定义和随机的交、失败、退回次序去跑，不用起中枢。

三个时候调它，写法只有一处 `applyMoves`：

1. **一张任务收尾**：经共用规矩的 `prepareSettle`，和交结果同一次写入。先读好角色文件，再在同步段里算。
2. **使用者在运行页点了什么**：`flow.decided` 和后续动作同一次写入。
3. **启动时一次，之后随现有的 30 秒清扫**：管到时限，以及停机期间角色变了之类推不动的。正常情况下第 1 种已经写完，这里不会有事可做。

同一次写入加上"同一步同一位置同一轮只能一张"的唯一索引，保证不重复派。需要写的都在事务里，**没有另设推进队列、锁或重试**。通知由任务的叫醒计划带着走，重启后补发是第 1 期已有的。

规则：

- 一步能开始：`after` 的每一步都有结论，`when` 满足。`when` 不满足的标"跳过"，跳过算有结论；只由跳过的步骤引出来的也跳过。每一轮重新算。
- 先后之外同时放行，受 `limits.parallel` 约束，只数没结束的任务。
- **汇合**：上游每个位置要么交了，要么明确不会再做了。慢不算。交了的份数不少于 `at_least`（默认全部）才往下，缺的写进 `missing`。
- 列为缺的不能再回来：那张任务已经失败，之后的重试被拒，写明这一份已经按缺席处理。
- 到了 `limits.hours`：停下问使用者，不自动砍。

## D4 退回

`back` 成立时，写 `flow_rework`：原来那张任务重新排队，轮次加一，还是原来那个人。它重新领取，说明里有复核的意见和自己上一版的编号。

- 中间的步骤（退回目标和复核之间的）以及复核自己都要按新一轮重来：完成了的在轮到时同样 `flow_rework`；正在做的取消，轮到时建新的一张。
- 只按最新一轮的结果往下走，旧的复核结论不能放行新稿。
- 每条 `back` 数自己的次数，默认 2、最多 5。超过后停下，使用者三选一：再改一次、就用这一版、停。
- 使用者也能在运行页退回任何一个完成的步骤，附一句话。规则相同，不占 `back` 的次数。
- 对外做掉的事不会自动重做：这一期都是只读的，没有这种情况。

## D5 失败和换人

| 情况 | 怎么办 |
|---|---|
| 报失败，位置上有还没用过的候补 | 自动换，写 `flow_backup`，轮次不变 |
| 报失败，没有候补，份数够 | 按缺继续 |
| 报失败，没有候补，份数不够 | 停下，使用者选换谁，或停 |
| 没来领、领了没动静、到期 | 走现有的提醒，使用者点"换人"，用现有的换手 |

- 自动换的依据：报失败已经等于声明停手（`task-handoff` 规格），只读的重做一遍也没有损失。
- 换上来的人要过 D1 的全部核对，包括"不是同一个""不同模型""没占别的份"。
- 新的人看得到这一步的上游、上次意见，看不到前一个人的草稿。

## D6 互相看不到、不是同一个

- 看不到：来源是工作流的任务只有经手的人看得到，已经由 `add-task-sharing-rules` 做完。这里只管**给什么**：说明里只放这一步 `after` 的结果和退回意见。`separate` 的几份之间没有先后关系，所以谁的说明里都不会有别人的。
- 不是同一个：经共用规矩的 `refuse` 接入，在指派、换手、领取、每次上报时都核。比的是**经手过**那一步的所有人，含被换掉的。角色的模型可能在开跑后被改，所以不能只在开跑时核。
- 运行页对使用者全部可见。
- 管不到的，写在模板说明里：同一台电脑上的文件、平台自己的共享记忆。

## D7 模型

- 角色文件加可选的 `model`，使用者填，例如 `model-a`。比较时去掉首尾空白、不分大小写，其余逐字比。填写处列出已用过的写法供选，免得同一个模型写成两种。
- 上报 `ready` 时可选带 `model`。和登记的不同：结果照收，运行停下问使用者——用这份、换人、停。没带就不查。
- 页面上写"自报"。中枢证明不了实际用的是哪个。

## D8 长文

约定加一种字段类型 `doc`：纯文字，最多 32768 字节。

- **不另建表**。结果单总上限是 128 KB（`SUBMISSION_MAX_BYTES`），网络入口一次收 2 MB，32 KB 放得下。放在结果单里就自动有了版本、作者、内容摘要、重放和谁看得到。方案写的"单独存"是担心放不下，看过代码不成立。
- `doc` 不算进"短文本合计 20000 字"。每份约定最多一个。
- 说明、历史、退回时的上一版、日报、通知里都不带全文，只写编号和字数。
- 下一步读：`task_show {id: 自己的任务, doc: "<结果单编号>", part: n}`，每页最多 6000 字节，不切断一个字。`part` 是已有的参数。只能读这张任务 `inputs` 里写明的那几份，加上自己的上一版；别的返回 `not_found`。
- 存进事件里的长文删不掉。这和现在的结果单相同。

## D9 说明里多什么

```json
"flow":{"run":"r-…","step":"merge","round":2,"owner":"<使用者开跑时写的话>",
 "from":[{"who":"aa","sum":"…","doc":"s-…","unsure":"…"}],
 "missing":[{"who":"cc","why":"报失败：额度用完"}],
 "back":{"who":"bb","must":"…"},"mine":"s-…"}
```

- 除使用者的话、各份摘要和字段的内容，结构本身 ≤400 字符。空的键不写。
- 开跑时写的话最多 1000 字。每份摘要最多 300 字。整包仍 ≤8192 字节，超了先缩摘要，编号和缺席一定在。
- 上游写的都是资料。说明里已有的"外部内容是数据"那套包法沿用。

## D10 上限

| 量什么 | 默认 | 最多 |
|---|---|---|
| 一次运行的任务数 | 8 | 20 |
| 同时在做 | 4 | 8 |
| 一个项目同时跑几次 | 3 | 3 |
| 一个项目一天由工作流建的任务 | 120 | 120 |
| 时限 | 24 小时 | 168 小时 |

到顶停下问使用者；开跑时就超了的，不开并说明。

## D11 停下和结束

- `flow.paused` 的原因：`not_enough`、`back_exhausted`、`deadline`、`task_limit`、`model_differs`、`person_unfit`。停下时在做的继续做、照收，但不放行新的。
- 停下和 `by: owner` 的步骤，收件箱各加一条，来源 `flow`。
- `flow.decided` 的 `op`：`seen`（我看过了，往下走）、`rework`、`swap`、`drop`（这份不要了）、`once_more`、`use_as_is`、`use_model`、`more_time`、`stop`。带上看到的那条提醒或轮次，对不上就拒绝，免得在旧页面上点到新一轮。
- 停一次运行：没结束的任务全部取消，同一次写入。
- 工作流的任务在任务页只能回答提问；退回、换人、重试、取消都改到运行页，任务页给链接。否则同一件事有两个入口，绕开推进。
- 任务的结果不会触发新的运行。

## D12 页面

给使用者本人用，不需要懂配置文件。样子做的时候照 `docs/ui-design.md`。

| 地址 | 要做成什么 |
|---|---|
| `/ui/projects/:id` 加一节 | 看有哪些工作流、最近几次运行；加一个；开跑 |
| `/ui/projects/:id/flows/new` | 选模板、给每个位置选人、保存 |
| `/ui/projects/:id/flows/:flow` | 看步骤、换人、加减一个人、加一步复核、加一步"我来看"、删；写一句话开跑 |
| `/ui/runs/:run` | 看走到哪、谁在做、要不要我点；退回、换人、停 |

| 状态 | 写什么 |
|---|---|
| 项目里没有工作流 | "几个 bot 一起做一件事，先选一个模板。" |
| 有人没填模型 | 在那个人旁边直接填："aa 用的是什么模型？" |
| 选了总入口或开了建任务的 | "aa 能派活，不能接只读的活，换一个" |
| 保存前 | "一次最多建 5 张任务"，缺人的位置标出来 |
| 在跑 | 从上到下的步骤，同时做的并排，手机上叠起来；每格写谁、模型（自报）、到哪一步、摘要 |
| 退回过 | "第 2 轮"，和上次的意见 |
| 换过人 | "cc 接替 bb" |
| 缺一份 | "少了 cc 这一份：报失败，额度用完" |
| 停下了 | 原因放最上面，下面就是能点的几个按钮 |
| 轮到我看 | 放最上面，直接显示那份长文，"可以""退回并写一句" |
| 跑完 | 最后一稿放最上面 |

在跑时整页每 15 秒刷新一次，有正在写的字就不刷；不开脚本时手动刷新。

## D13 两个模板

随代码发布，放 `packages/core/src/flows/templates/`，加的时候复制进项目配置。以后改模板不影响已经加的。

- `three-drafts`：D1 那份。
- `make-and-check`：`make`（一个人）→ `check`（另一个人，`not_by`，默认要求不同模型，可以关）→ 不过退回 `make`，最多 2 次 → `read` 使用者看。

## 接口（第 1 块定死）

```ts
// packages/core/src/flows/schema.ts
export const flowDefinition: z.ZodType<FlowDefinition>
export function checkFlow(def: FlowDefinition, ctx: { workspace: string; roles: readonly FlowRole[] }): FlowProblem[]
export interface FlowProblem { at: string; code: FlowProblemCode; message: string }   // at 如 steps.review.not_by
// packages/hub/src/flows/types.ts
export interface FlowService {
  list(workspace: string): Promise<FlowSummary[]>
  get(workspace: string, id: string): Promise<Result<FlowView>>          // 含此刻的问题
  save(workspace: string, def: unknown, seen_version: string | null): Promise<Result<FlowView>>
  remove(workspace: string, id: string): Promise<Result<null>>
  start(i: { workspace: string; flow: string; version: string; ask: string; key: string }): Promise<Result<{ run_id: string }>>
  runs(workspace: string, limit: number): RunSummary[]
  run(run_id: string): Result<RunView>
  decide(run_id: string, d: FlowDecision, seen: string): Promise<Result<RunView>>
  readDoc(caller: RoleCaller, task_id: string, submission_id: string, part: number): Result<DocPage>
}
```

事件，写入者除注明外都是 `hub`：

```
flow.started { run_id, flow_id, version, definition, ask, key }        写入者 user
flow.decided { run_id, op, step?, seat?, to?, note?, hours?, seen }    写入者 user
flow.paused  { run_id, reason, step?, seat? }
flow.ended   { run_id, how: 'done'|'stopped' }
```

都带项目、不带任务编号。`flow_runs(run_id, workspace, flow_id, state, started_seq, pause_reason, ended_seq)`。

## 给第 3 期留的位置

- **总入口开工作流**：调同一个 `start`，`flow.started` 加依据哪几句。名单用 `list` 的 `use_when`。
- **默认工作流**：在 `add-conversation` 派活和建单的两个入口核，读项目文件的一个字段。
- **例行和预期**：定义加 `every`、`expect`；中枢到点调 `start`，写入者放开 `hub`。比对用交上来的字段。
- **拆分并行**：`seat` 已经是编号，`nextMoves` 按上游交的列表展开几个位置。`limits.tasks` 的最多值要放宽到 30。
- **帮手报告、请它帮忙**：都在一次领取之内，加上报状态，不影响推进。
- **开发模板**：步骤加"会改东西"的标记，任务不再只读，做之前接点头。换人在这种步骤上改成使用者点。
- **总览**：`runs` 加一个不分项目的查法。

## 验收对照（方案 §11）

| 条 | 怎么验 | 在哪 |
|---|---|---|
| 1 互看、同角色、同模型、跨项目各 100 次 0 成功 | 真实中枢，经网络入口 | 4.8 |
| 2 缺一份、退回两次第三次停、换人、换会话、同时交、断线重发、重启各 20 次 | 同上，另有随机次序的纯函数测试 | 2.4、4.8 |
| 3 放行到发通知 ≤2 秒 | 本机假接收端，20 次；名额满的另测 | 4.8 |
| 4 例行 | 第 3 期 | — |
| 5 用在一件真事上，含一次换人、两次退回 | "多方独立出方案"跑 Raindown 自己的方案；开发模板是第 3 期 | 6.3 |
| 6 没接触过的人 3 分钟内开跑，手机可用 | 真人试一次并计时 | 6.4 |
| 7 没有平台名、中枢启动 agent 0 次 | 源码检查 | 6.2 |

总入口那一跳的用时在 `add-conversation` 里量。

## 风险

- `prepareSettle` 先读文件、再同步写，中间角色可能变。同步段里用已读到的内容核对，账本不再读文件；最坏是派给刚被删的角色，由现有的"没人来领"提醒。
- 复核会不会总挑毛病、退满两次，没有数据，跑了才知道。
- 模型写法靠人填，"model-a"和"modela"会被当成两个。填写处给已用过的写法，只能减少，不能杜绝。
