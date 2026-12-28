# Design

代码位置按 2026-12-27 `add-bot-connect` 第 4、5、6 块的分支核对，它们合并后行号可能会动。标"推测"的没有核实过。

## D1 来源

`task.created` 加可选字段 `basis`，三种：

```ts
// packages/core/src/ledger/basis.ts
export const taskBasis = z.discriminatedUnion('kind', [
  // 本人在对话里说的。via：bot 自己起的、总入口派的（也可以派给它自己）、本人点"转成任务"
  z.strictObject({ kind: z.literal('chat'), chat_id: chatId, msgs: z.array(messageNo).min(1).max(20),
                   via: z.enum(['self', 'entry', 'owner']) }),
  // 总入口说本人在别处交代的，中枢核实不了
  z.strictObject({ kind: z.literal('relayed'), entry: principalId }),
  // 工作流的一步
  z.strictObject({ kind: z.literal('flow'), run_id: flowRunId, step: flowKey, seat: z.number().int().min(1).max(8),
                   round: z.number().int().min(1), inputs: flowInputs, missing: flowMissing }),
])
```

- `flowInputs` 是 `{ step, seat, task_id, submission_id }[]`，最多 9 份：上游最多 8 份，重做时再加提意见的那一份。`flowMissing` 是 `{ step, seat, why }[]`，最多 8 份；`why` 最多 200 字，会原样进下一步的说明，和别的自由文本一样在入账前遮掉疑似密钥。写进账本是为了**固定这一步看的是哪一版**，给说明和读长文用；一份结果还算不算数只看事件先后（`add-flows` D3），不比这两项。
- 和已有的字段：`mandate.origin` 写的是"谁写的这条事件"，每张任务都有；`automation` 写的是"哪条规则开的"。`basis` 与 `automation`、试单标记、`review_of` 互斥，一张任务只有一个由头。
- 只由中枢填。建任务的请求本来就是严格模式，夹带会被拒。
- 标识：对话 `h-`、工作流运行 `r-` 加 16 位十六进制，和领取编号同一种写法。工作流和步骤的标识（`flowKey`）、位置（`flowSeat`）也在 `basis.ts`，`add-flows` 的事件用同一份。
- 依据哪几句话写成 `{ chat_id, msgs }`（`chatMsgsShape`），总入口停任务（`task.cancelled.basis`）和补话（`task.noted.basis`）用同一份，同一句不能写两次。
- 任务视图带上 `basis`（此刻的：重做过的是最近一轮的轮次和上游）和 `last_claimant`（最近一次领取的人，含已结束的）。没有来源的任务两项都没有，返回不变。接入点、可见判定和两路的核对都从这里读，不各自翻事件。

投影 `tasks` 加两列：`basis_kind`（列表按它收窄）和 `flow_run`（推进时找同一次运行的任务）。旧任务都为空，和重放的结果相同，用 `LEDGER_COLUMN_MIGRATIONS` 补列即可。对话起了哪些任务，由对话自己的投影记，不在这里加列。

## D2 按来源定的规矩

```ts
export interface BasisRules {
  audience: 'project' | 'holder'          // 谁看得到
  past: 'all' | 'own'                     // 换人之后，看不看得到前一个人交的和说的
  resend_key: 'optional' | 'required'
  old_claim_continues: boolean            // 等它来取时，旧领取号能不能接着用
  managed_by: 'task' | 'run'              // 本人直接领、取消、重试、换手、接管、放回、签收、退回在哪里办
}
export function basisRules(kind: TaskBasis['kind'] | null): BasisRules
```

| 来源 | 谁看得到 | 前一个人的 | 重发号 | 待取时旧领取号 | 在哪里办 |
|---|---|---|---|---|---|
| 没有、别处交代 | 同项目 | 看得到 | 可不带 | 可以接着用 | 任务页 |
| 对话 | 经手的人 | 看得到 | 可不带 | 可以接着用 | 任务页和对话里的卡 |
| 工作流 | 经手的人 | 看不到 | 必带 | 不能用 | 只在运行页 |

- 工作流更严的依据：一次上报会同时建出后面的任务，回包丢了又没带重发号，就分不清是重发还是又交了一份；旧会话接着用旧号，可能把已经换过上游的结果写进来；绕过运行页取消或重试一张，推进就断了。
- `managed_by` 是 `run` 时，`hub/src/ledger/tasks.ts` 的 `cancelTask`、`retryTask` 和 `hub/src/delivery/service.ts` 的换手（含接管、放回）、签收、退回、平台签收，以及**本人按编号直接领**，一共九处，一律返回 409 `use_run_page`。本人直接领不挡的话，会绕过同时在做的上限和分工；要自己看的写成 `by: owner` 的步骤。账本也核：工作流任务的领取人必须是角色。平台签收的写入入口（`applyPlatformSignOff`）同样要加这一处判断。只藏页面上的按钮挡不住接口和命令行。工作流自己要写这些事件时直接写账本，不经过这几个函数。
- 对话不跟着变严：它和普通任务一样只影响自己这一张。
- 别处交代的仍对同项目可见：它就是现在角色建单的样子，收窄会让正在用的 bot 看不到自己派出去的活。

别的地方不许按 `basis.kind` 自己判断这五件事，由守卫测试检查源码里的引用。

## D3 版本

第几版 = 1 + 账本里这张任务的 `task.returned`、原因为 `owner_return` 或 `flow_rework` 的 `task.requeued` 条数。`taskRev(events)` 是纯函数，中枢另有一个按任务编号计数的查询。手动重试、换人不算新版：要求没变。

方案里让 bot 交结果时写 `rev`。**这里不加**：每次上报都带领取编号，领取编号已经对应到版本。

- 工作流重做时上一次领取已经结束，必须重新领，旧号写不进来。
- 普通任务退回后旧号还能接着交，那是第 1 期特意保留的（旧 bot 不会重新领）。这时交来的是改过的还是旧的，加一个数字也只是 bot 自己说。

## D4 谁看得到

`VisibilityTask` 加 `audience` 和 `last_claimant`，只有只给经手人看的才带，别的任务的判定字段不变；取字段时来源种类和最近领取人必填（`VisibilitySource`），漏给过不了类型检查。`audience` 为 `holder` 时，在原有的项目范围之外再要求是"现在经手的角色"：

- 状态是 `queued`：现在指给的角色（`taskAssignee`）。
- 其他状态：最近一次领取的人。

用最近一次领取而不用指派，是因为换手给别的角色时指派不变（`core/src/ledger/auto-accept.ts:129`），只看指派的话，原来那位还看得到、接手的反而看不到。

| 地方 | 现在 | 要改 |
|---|---|---|
| `canSeeTask`（`core/src/principals/visibility.ts:67`） | 只看项目和试单 | 加上面的判断。详情、历史、领取、上报、`held`、叫醒、父任务、知识和建议里引用的任务都调它，跟着变 |
| 没有绑定角色、也不是本人的会话（降级身份、普通绑定） | 所有任务都读得到 | 它不是经手人，只给经手人看的一律看不到，判断是 `canSeeTask` 旁边的 `canUnboundSeeTask`。列表在分页之前排除；详情各分段、取消按不存在；事件流的补发和实时、收件箱里提到它的都去掉；日报里算上了它的，整份不给，也不提示少了一份；算进了哪些来源，生成时就记在日报里（`hub/src/ledger/unbound.ts`）。普通任务照旧 |
| 读到一半换手 | 只复核角色和凭据 | 说明、历史、合同、按任务读固定的技能，最后一次等待结束后再判一次任务，看不到按不存在返回 |
| 列表查询 `taskListWhere`（`hub/src/ledger/store.ts`） | 同一规则另写了一份 SQL | 同改，守卫测试逐条对照 |
| 经验 `roleExperienceRows`（`hub/src/ledger/store.ts`）和 `roleExperienceOf`（`hub/src/ledger/tasks.ts`） | 先取最近几条，再只判项目 | 在 SQL 截取之前过滤，否则看不到的几条会把看得到的挤掉 |
| 交了结果触发的审查 `fireDelivered`（`hub/src/automation/index.ts`） | 只排除试单和自动化开的 | 只给经手人看的任务一律不触发。它会把任务编号和结果编号写进一张同项目都看得到的新任务。即时和重启补算都走这个函数 |
| 自动知识线索（`hub/src/kb/signals.ts`、`missed.ts`） | 从最近的任务里找 | 排除只给经手人看的任务 |
| 重复建单命中旧任务（`hub/src/delivery/service.ts` 的 `idempotencyHit`） | 返回整张 | 先核此刻看不看得到再比合同；看不到的是同一个 `idempotency_conflict`，不带任务信息。返回前等待过的再核一次 |

建任务的幂等键按写入者和入口隔离，规则只在 `hub/src/ledger/task-rules.ts` 的 `taskKeyPrefix`：普通建单照旧（角色加 `role:<标识>:`），对话、别处交代、工作流再加 `role:@chat:`、`role:@relayed:`、`role:@flow:`。对话和工作流两期建单时都用它拼键，账本写入和重建都按它核对，拼错写不进去。

`past` 为 `own` 时，历史、合同和说明里，别的角色写的提问、结果单、失败原因都不给，只给它自己写的、使用者写的和中枢写的。过滤放在 `core/src/principals/role-events.ts` 的 `rolePast` 一处，现在它默认带结果单的全部字段。要看过全部事件才认得出的（接手得来的领取编号、本人的答复答的是谁的提问）在过滤之前算好，说明、历史和到期引用共用。本人答复里点选的选项是前一个人写的，换成第几项；本人自己写的照常给。

`flow_rework`、`flow_backup` 两种重新排队不进角色读的历史：第几轮、看哪几份、谁的意见由说明里 `flow` 那一段给。历史的格式因此不变，已经连着的本机会话不用重开。

建单的人看不到自己派出去的对话任务。总入口要知道进度，由它领取时的那一包给，不开例外。

## D5 领取何时失效

不加新原因，把已有的合成一张表，两路照着用：

| 发生了什么 | 领取怎样 | 结束原因 |
|---|---|---|
| 交了并完成、报失败 | 结束 | `done`、`failed` |
| 同一角色换会话再领 | 旧的结束，发新的 | `reclaimed` |
| 到期 | 结束，交还本人 | `expired` |
| 本人改派、接管、放回；运行页换人 | 结束 | `handed_off` |
| 本人停掉、停掉整次运行、上游要重做而它没做完 | 结束 | `cancelled` |
| 提问、报卡住、等本人点头 | 还在，停止计时 | — |
| 本人回答、点头、退回之后 | 还在，等它来取；工作流的只能重新领，读不出角色文件也一样（时长用缺省值） | — |

重发的规矩和第 1 期一致，不放宽：先看任务看不看得到、领取是谁的、还有没有效，再认重发号。所以被接手、换手、到期之后，用旧号重发已经收下的提问，得到的仍是 `claim_inactive`。

## D6 重做与换人

`task.requeued` 的原因加两种，写入者只能是中枢，任务必须带工作流来源：

- `flow_rework`：`done → queued`。带新的 `round`、`assignee`、`inputs`、`missing`。那份结果单记为退回。算新的一版。
- `flow_backup`：`failed → queued`。自动换候补和使用者给没成的位置换人都用它。带 `assignee`，必须和原来的不同；轮次不变。不算新的一版。

都能带 `wake_plan`。只有这两种原因的 `task.requeued` 能带 `round`、`inputs`、`missing`（`flow_backup` 一项也不带）。

**不重复靠账本写入时查历史**：同一次运行、同一步、同一个位置，凡是用过的轮次都查得到（`task.created` 的 `basis.round` 和 `flow_rework` 的 `round`）。新建和重做的轮次必须恰好是出现过的最大轮次加一，第一次是 1。不用投影上的唯一索引：重做会把那一行的轮次改掉，旧轮次就空出来，又能插进第二张。

**只能接在最新一张后面**：重做和 `flow_backup` 只许作用在这个位置最新的一张上；新建只许在没有上一张、或最新一张已经取消或失败时。只核轮次挡不住"第一张还在做，又建了轮次正好加一的第二张"。同一批里排在前面的事件也算数。

使用者在运行页给没结束的任务换人，用现有的 `task.handed_off`（`reassign`），以使用者的身份写，照现有规矩带对最近那条领取的停手确认。

没做完就因上游重做而停掉的，用现有的取消。这时写入者是中枢，而账本现在只收使用者的取消，所以放开一种：写入者是中枢、任务带工作流来源。轮到它时新建一张，轮次接着加。已经失败的同样新建。取消是终态，不给它开回头路。

## D7 通知

三处一起改，少一处就发不出去：

| 处 | 现在 | 改成 |
|---|---|---|
| 写计划 `planWake` | 调用方是本人 | 调用方是本人，或任务有来源 |
| 账本核对 `wakePlanProblem` | 本人，或中枢按规则开的 | 再加上下表 |
| 发之前 `arrangedFor`（`hub/src/wake/service.ts`） | 建单的人是本人或中枢 | 再加上任务有来源。空位复查、重启后再看一遍都走它 |

| 来源 | 计划的写入者必须是 |
|---|---|
| 对话，`via` 为 `owner` | `user` |
| 对话，`via` 为 `entry` | 某个角色；可以就是指派的那个：总入口自己接下再转交 |
| 对话，`via` 为 `self` | 指派的那个角色 |
| 别处交代 | `role:<entry>`，与来源里写的相同 |
| 工作流 | `hub` |

- 给自己接的（bot 自己起的、总入口派给自己的），同一次写入里就领走了，不带计划。它名额满、没能领走的才带计划：空出名额后照常通知，不指望原来的会话还在。
- 没有来源、由角色建的旧任务照旧不通知，任务页那句"Raindown 不会通知指给的角色"只对它们显示。
- 账本只核对历史事实，"此刻是不是总入口"由写入前的服务核对。
- 去重、补发、重启都照第 1 期：只补确定没收到的，发出去没有回音的不补，靠到时提醒使用者。不承诺一定不漏或一定不重。

## D8 四个接入点

```ts
// packages/hub/src/delivery/hooks.ts
export interface DeliveryHooks {
  /**
   * 不带编号领取时，在试单之后、普通任务之前问一次。同步：只读账本、写领取。返回 null 就照常给任务。
   * 领到的内容由各自的路由异步备好、再核一次权限后返回，和现在的 `claimedReply` 同一种做法。
   */
  beforeTasks(caller: RoleCaller, at: number): Result<{ turn_id: string }> | null
  /**
   * 这个角色此刻能不能对这张任务做这件事。指派、领取、上报，以及排队和通知选单时都问，和 `permits` 在同一处；
   * 不行就给错误码和给人看的原因。排队时被挡住的当作此刻没有这张。
   */
  refuse(task: TaskView, role: Principal, act: 'assign' | 'claim' | 'report', at: number | undefined): HookRefusal | null
  /** 领到任务和之后重读说明时，往里加的一段。没有就返回 null，一个字符也不多。同步，只读账本和已存的正文。
   * room 是目标、上下文和约定都放好以后还剩多少字节，按紧凑 JSON 算，先缩能缩的到不超过它；
   * 必填的缩完仍放不下时照样全给，说明再缩目标和约定。 */
  briefExtra(task: TaskView, claim: ClaimView, room: number): BriefExtra | null
  /** 交结果或报失败之前先异步读好角色文件；返回的函数在同步段里算同一批还要写什么。 */
  prepareSettle(task: TaskView): Promise<SettleFn | null>
}
export type SettleFn = (outcome: SettleOutcome, at: number) => Result<EventInput[]>
export type SettleOutcome =
  | { kind: 'done'; submission: { submission_id: string; summary: string; fields: NormalizedField[]; model?: { registered?: string; reported?: string }; external: boolean } }
  | { kind: 'failed'; reason: string; external: boolean }
```

- 各由一路实现，在 `hub/src/server/run.ts` 里用 `joinDeliveryHooks` 装上。没装时四个都返回空。`HookRefusal` 是 `{ code, message }`，错误码只能用 `PROTOCOL_ERRORS` 里有的。两路都装时逐个问，第一个有结果的算；来源不同，不会同时有结果。
- **结算只接两处**：交结果自动完成、报失败，都在 `report()` 里。用得到它的只有工作流，而工作流的任务不能取消、签收，也没有要等中枢查的检查（`add-flows` D2），不会在别处完成。平台签收那条路不用接结算，只要加 D2 的拒绝。
- 新领还是接着做看 `task.claim`：没有领取是新领；使用者转给它、它还没来取过的，领取上没有凭据，也算新领。
- `SettleFn` 给的事件都以中枢的身份写。返回失败时这次上报整批不写，原因交给 bot；模型不符走这条。
- 说明的格式是严格的（`taskBriefSchema`），两路要加的键由第 3 块先在那里开口：`flow`、`approval`、`notes`，里面怎么写由各路自己定。先不带这一段排一遍，得出剩多少字节，再带着它重排：先占住它的字节，历史和知识目录用剩下的。角色收发的格式变了，`ROLE_CLIENT_PROTOCOL` 同时加一。
- **同步段**：`SettleFn` 自己从账本读此刻的事实，加上这次还没写下的结果，算完紧接着 `appendMany`，中间没有等待。中枢是单线程，两份同时交时，后一份一定看得到前一份。
- 备料之后角色变了：在同步段里用同步读法（`readPrincipalSync`）再核一次。变的是**接手的人**，按"没有合适的人"停下，结果照收；变的是**交结果的人自己**（登记的模型、能不能接），这次先不写，用新读到的重新核一遍再决定收不收。**账本不读当前配置**，重放才有一样的结果。
- 不管有没有接入点、读没读过，最后一次等待之后都同步读一次交的人：凭据、项目、能力、登记的模型都按这一份重新核，再结算。读不出时不收、账本不动，写明好了以后用同一个重发号原样重交。领取、领下一件、建任务的角色，和转给、指派、退回、重试的目标角色，写之前同样各读一次。
- 接着写的事件账本不收时，整批不写，回给交的人的只有错误码和固定的一句话，不带账本原话：它可能说到交的人看不到的任务。
- 要写进说明的必填内容，两路在建单、补话之前用同一个 `briefExtraLeft`（core，`principals/brief-layout.ts`）试排：按这张任务固定的内容，算上以后可能多出来的四条置顶记录和这一段自己的外壳，还剩多少字节。没有通用的额度。
- `briefExtra` 的内容只给那一次领取看：读说明、领取返回之前领取变了，这份就不给。说明因为它放不下时，领取的回复不叫人去合同里找。
- 重发命中原来那次时，在结算之前就返回了，不会再算一遍。

## D9 外部内容的标记

全由中枢推，请求里没有这个字段：

| 什么 | 带不带 |
|---|---|
| 能读外部内容的角色写的话、结果、意见、失败原因 | 带 |
| 从带标记的话或任务里引过来的 | 带 |
| 使用者自己打的字 | 不带，粘贴来的中枢分辨不出 |

带标记的内容引出的任务：只读、带来源标记，只能给能读外部内容的角色（现有规则 P2、P3、P4）。有来源又带标记的，账本要求 `readonly` 为真，缺了或不为真都拒绝。为此账本放开两处窄口（`hub/src/ledger/observation-checks.ts` 的 `createdProblem`）：来源是对话时，写入者是角色的 `task.created` 可以带 `readonly` 和 `provenance`。没有来源的照旧只许本人或中枢写。

## D10 什么时候打开

第 1 块先把类型和字段加上，还处理不了的写法列在 `hub/src/ledger/unopened.ts` 一处；第 2、3 块和两路各自做好后，从里面删掉自己的行就是打开，没有别的开关。对话和工作流都打开以后，这份单子是空的。写入、重放、打开账本都照这一份核：

- 写入：整批拒绝。
- 重放：和写入走同一个校验，遇到就停，原来的投影和账本不动。
- 打开账本：投影不用重建时不会重放，所以在动任何东西之前先查一遍，有就不启动。这种账本是更新的版本写的，旧版本照普通任务给权限会让不该看的人看到。报错写明是第几条、什么写法，请使用者换回写它的版本或更新的。

工作流来源、两种新原因的账本校验也在这里做完，`add-flows` 只管算和发。

两路的事件各放自己的文件（`core/src/ledger/chat-events.ts`、`flow-events.ts`），账本校验也是（`hub/src/ledger/chat-checks.ts`、`flow-checks.ts`），照 `observation-events.ts` 的写法在 `events.ts`、`store.ts` 各接一行。这两行由本变更先接好，两路之间就没有先后。校验的入口只有 `structure(draft, ts, bound)` 一个，写入和重放共用。

收件箱的 `chat`、`flow` 两种来源默认都是要使用者马上处理的一级，和没人来领一样；事情了结时的关闭原因用现有的 `resolved`。

## 给第 3 期留的位置

- 总入口开工作流：运行的开始事件另写依据哪几句话，任务的来源仍是工作流，这里不用改。
- 拆分并行：`seat` 现在最多 8，拆出来的份数同样最多 8，用同一个字段。
- 帮手报告、请它帮忙：都发生在一次领取之内，不需要新的来源种类。
- 先后、撞车排队：任务要能"先建好、等着放行"，`refuse` 在排队时已经能把一张挡住。

## 风险

- 查历史事件找最大轮次，每次建单多一次查询，范围是同一次运行的任务，最多二十来张。
- 知识线索和审查规则以后若新增一条从任务取料的路，要记得排除只给经手人看的。守卫测试对照"读任务的地方"清单，新增一处没有登记就失败。
