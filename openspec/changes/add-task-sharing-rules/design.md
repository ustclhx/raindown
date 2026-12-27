# Design

代码位置以 2026-12-27 的主分支为准，另参照还没合并的 `add-bot-connect` 第 4、5 块。标"推测"的没有核实过。

## D1 来源

`task.created` 加可选字段 `basis`，三种：

```ts
// packages/core/src/ledger/basis.ts
export const taskBasis = z.discriminatedUnion('kind', [
  // 本人在对话里说的。via：bot 自己起的、总入口派的、本人点"转成任务"
  z.strictObject({ kind: z.literal('chat'), chat_id: chatId, msgs: z.array(messageNo).min(1).max(20),
                   via: z.enum(['self', 'entry', 'owner']) }),
  // 总入口说本人在别处交代的，中枢核实不了
  z.strictObject({ kind: z.literal('relayed'), entry: principalId }),
  // 工作流的一步
  z.strictObject({ kind: z.literal('flow'), run_id: flowRunId, step: flowKey, seat: z.number().int().min(1).max(8),
                   round: z.number().int().min(1), inputs: flowInputs, missing: flowMissing }),
])
```

- `flowInputs` 是 `{ step, seat, task_id, submission_id }[]`，`flowMissing` 是 `{ step, seat, why }[]`。它们写进账本是为了**固定这一步看的是哪一版**：之后上游再改，复核看的仍是当时那份。
- 和已有的两个字段不重复：`mandate.origin` 是"谁写的这条事件"，`automation` 是"哪条规则开的"。`basis` 是"依据什么"。三者可以同时在。`basis` 与 `automation`、`trial`、`review_of` 互斥。
- 只由中枢填。建任务的请求本来就是严格模式，夹带会被拒。
- 标识：对话 `h-`、工作流运行 `r-` 加 16 位十六进制，和领取编号同一种写法。

投影 `tasks` 加两列：`basis_kind`，以及 `basis_key`（对话是 `chat_id`，工作流是 `run_id/step/seat/round`，别处交代的为空）。工作流的 `basis_key` 上有唯一索引，同一步同一个位置同一轮在账本层面就建不出第二张。两列都能从事件重放，旧任务为空，用 `LEDGER_COLUMN_MIGRATIONS` 补列即可。

## D2 按来源定的规矩

```ts
export interface BasisRules {
  audience: 'project' | 'holder'
  resend_key: 'optional' | 'required'
  old_claim_continues: boolean
}
export function basisRules(kind: TaskBasis['kind'] | null): BasisRules
```

| 来源 | 谁看得到 | 重发号 | 待取时旧领取号 |
|---|---|---|---|
| 没有 | 同项目 | 可不带 | 可以接着用 |
| 对话 | 经手的人 | 可不带 | 可以接着用 |
| 别处交代 | 同项目 | 可不带 | 可以接着用 |
| 工作流 | 经手的人 | 必带 | 不能用 |

- 工作流更严的依据：推进只能发生一次。一次上报会同时建出后面的任务，回包丢了又没带重发号，就分不清是重发还是又交了一份；旧会话接着用旧号，可能把已经换过上游的结果写进来。
- 对话不跟着变严：它和普通任务一样只影响自己这一张，旧 bot 不带重发号也能做完。
- 别处交代的仍对同项目可见：它就是现在角色建单的样子，收窄会让正在用的 bot 看不到自己派出去的活。

别的地方不许按 `basis.kind` 自己判断这三件事，由守卫测试检查源码里的引用。

## D3 版本

第几版 = 1 + 账本里这张任务的 `task.returned`、原因为 `owner_return` 或 `flow_rework` 的 `task.requeued` 条数。`taskRev(events)` 是纯函数，中枢另有一个按任务编号计数的查询。手动重试、换人不算新版：要求没变。

方案里让 bot 交结果时写 `rev`。**这里不加**：每次上报都带领取编号，领取编号已经对应到版本。逐种情况看过：

- 工作流退回时上一次领取已经结束，重做必须重新领，旧号写不进来。
- 普通任务退回后旧号还能接着交，那是第 1 期特意保留的（旧 bot 不会重新领）。这时交来的是改过的还是旧的，加一个数字也只是 bot 自己说。
- 同一份内容再交一次，已有的重发号和内容摘要认得出。

多一个必填数字，每次上报多十几个字符，换不来新的保证。要在对话里改要求的那一期如果需要，再加不迟。

## D4 谁看得到

`VisibilityTask` 加 `audience` 和 `last_claimant`。`audience` 为 `holder` 时，在原有的项目范围之外再要求是"现在经手的角色"：

- 状态是 `queued`：现在指给的角色（`taskAssignee`）。
- 其他状态：最近一次领取的人。

用最近一次领取而不用指派，是因为换手给别的角色时指派不变（`packages/core/src/ledger/auto-accept.ts:129`），只看指派的话，原来那位还看得到、接手的反而看不到。

要一起改的地方：

| 地方 | 现在 |
|---|---|
| `canSeeTask`（`core/src/principals/visibility.ts:67`） | 只看项目和试单 |
| 列表查询 `taskListWhere`（`hub/src/ledger/store.ts`） | 同一规则另写了一份 SQL，有守卫测试逐条对照 |
| 经验（`hub/src/ledger/tasks.ts:290`） | 只判项目，没走 `canSeeTask`，要改成走它 |

详情、历史、领取、上报、计数、`held`、叫醒、父任务、知识里引用的任务，都已经调用 `canSeeTask`，改一处就跟着变。建议里引用的任务也是。

建单的人看不到自己派出去的对话任务。总入口要知道进度，由它领取时的那一包给，不开例外。

## D5 领取何时失效

不加新原因，把已有的合成一张表，两路照着用：

| 发生了什么 | 领取怎样 | 结束原因 |
|---|---|---|
| 交了并完成、报失败 | 结束 | `done`、`failed` |
| 同一角色换会话再领 | 旧的结束，发新的 | `reclaimed` |
| 到期 | 结束，交还本人 | `expired` |
| 本人改派、接管、放回 | 结束 | `handed_off` |
| 本人停掉、停掉整次运行、上一步要重做而它正在做 | 结束 | `cancelled` |
| 提问、报卡住、等本人点头 | 还在，停止计时 | — |
| 本人回答、点头、退回之后 | 还在，等它来取；工作流的只能重新领 | — |

## D6 重做与换人

`task.requeued` 的原因加两种，写入者只能是中枢，任务必须带工作流来源：

- `flow_rework`：`done → queued`。带 `round`（必须是上一轮加一）、`assignee`、`inputs`、`missing`。算新的一版。
- `flow_backup`：`failed → queued`。带 `assignee`，必须和原来的不同；`round` 不变。不算新的一版。

都能带 `wake_plan`。`basis_key` 随 `round` 更新，唯一索引照样管住。

正在做的下一步因上游重做而停掉时用现有的取消，之后轮到它时建新的一张（同一步同一位置、轮次加一）。取消是终态，不给它开回头路。

## D7 通知

`planWake` 第三条由"调用方是本人"改成"调用方是本人，或任务有来源"。账本的 `wakePlanProblem` 同样放宽，并核对写入者：

| 来源 | 写入者必须是 |
|---|---|
| 对话，`via` 为 `owner` | `user` |
| 对话，`via` 为 `entry` | 某个角色，且不是指派的那个 |
| 别处交代 | `role:<entry>`，与来源里写的相同 |
| 工作流 | `hub` |

对话里 bot 给自己起的（`self`）不通知：它自己就在做。角色没有来源自己建的单，照旧不通知。账本只核对历史事实，"此刻是不是总入口"由写入前的服务核对。

## D8 四个接入点

```ts
// packages/hub/src/delivery/hooks.ts
export interface DeliveryHooks {
  /** 不带编号领取时，先问有没有比任务更靠前的（对话）。返回 null 就照常给任务。 */
  beforeTasks(caller: RoleCaller, at: number): Result<RoleClaimData> | null
  /**
   * 这个角色此刻还能不能经手这张任务（工作流里做的和审的不能是同一个）。指派、换手、领取、每次上报都问，
   * 和 `permits` 在同一处调用；不行就返回 `flow_conflict` 和给人看的原因。
   */
  refuse(task: TaskView, role: Principal): { code: 'flow_conflict'; message: string } | null
  /** 领到任务时，往说明里加的一段（工作流的上游与轮次、对话里的补话）。没有就返回 null，一个字符也不多。 */
  briefExtra(task: TaskView, claim: ClaimView): Record<string, unknown> | null
  /**
   * 一张任务要完成、失败或取消时，同一批里还要写什么。先异步备料（读角色文件），再在同步段里算。
   * 算不出来就返回错误，整批不写。
   */
  prepareSettle(task: TaskView): Promise<SettleFn | null>
}
export type SettleFn = (outcome: SettleOutcome, at: number) => Result<EventInput[]>
export type SettleOutcome =
  | { kind: 'done'; submission: { submission_id: string; summary: string; fields: DeliveryFields } }
  | { kind: 'failed'; reason: string }
  | { kind: 'cancelled' }
```

- 各由一路实现，在 `hub/src/server/run.ts` 里装上。没装时四个都返回空。
- `appendMany` 本来就支持一次写多条、各有写入者（`hub/src/ledger/store.ts`），自动完成现在就是这样写的，所以推进不用新的写入办法。
- 会让任务完成的四处都要调 `prepareSettle`：交结果自动完成、本人签收、中枢查完后自动完成、平台上签收。失败一处、取消一处。

## D9 什么时候打开

照第 1 期的做法：第 1 块先把类型和字段加上，账本收到就整批拒绝；第 2、3 块打开。`flow_rework`、`flow_backup` 和工作流来源的账本校验也在这里做完，`add-flows` 只管算和发。

## 给第 3 期留的位置

- 总入口开工作流：运行的开始事件另写依据哪几句话，任务的来源仍是工作流，这里不用改。
- 拆分并行：`seat` 现在最多 8，拆出来的份数同样最多 8，用同一个字段。
- 帮手报告、请它帮忙：都发生在一次领取之内，不需要新的来源种类。
- 先后、撞车排队：任务要能"先建好、等着放行"。推测可以用一个不可领取的条件加在 `canClaimTask`，现在不做。

## 风险

- 唯一索引建在投影上，重放旧账本时如果有违规数据会失败。旧账本没有这一列的值，不会发生。
- `add-bot-connect` 第 4 块还没合并，`report()` 的位置可能再动。第 1 块开工时按合并后的代码核一遍本文引用的位置。
