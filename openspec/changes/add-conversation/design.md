# Design

代码位置以 2026-12-27 的主分支为准。标"推测"的没有核实过。

## D1 一轮

一个对话属于一个项目，里面可以有几个 bot。一句话只有一个收件人。使用者对同一个 bot 连着说的话合成**一轮**，被取走之前都往这一轮里加。

```
chat.sent    { chat_id, turn_id, to, msgs:[n…], refs:[n…], key, wake_plan? }   写入者 user
chat.claimed { chat_id, turn_id, claim_id, role, credential, due_at, entry }   写入者 role
chat.ended   { chat_id, turn_id, how, reply?, tasks?, report? }                写入者 role | user | hub
chat.deleted { chat_id }                                                       写入者 user
```

- `how`：`replied`、`started`、`routed`、`asked`、`failed`（bot 写），`stopped`、`moved`（使用者写），`expired`（中枢写）。
- 投影 `chat_turns`：`turn_id, chat_id, workspace, role, state(waiting|claimed|ended), msgs, claim_id, due_at, how, sent_seq`。同一个对话、同一个 bot 最多一轮在回、一轮在等。
- 四种事件都带项目、不带任务编号。事件里只有编号、谁发给谁、时间，没有正文。

正文在 `chat_texts(chat_id, n, from, to, text, external, at)`，与账本同一个库文件，和事件同一个写事务写入。它**不是投影**，重建时不清；删对话时真的删行。事件表有触发器禁止改删（`hub/src/ledger/schema.ts`），所以正文不能放进事件。

- 编号 `h-`、`q-`、`c-`，写法与领取编号相同。话的编号 `n` 在一个对话里从 1 递增。
- 写入前按现有的高置信规则和登记名单查密钥，查到就不收，告诉使用者。
- 任务的要求里有原话的副本，删对话不影响已经起的任务。删除前写明这一点。

## D2 领取

不带编号的 `task_claim` 先看有没有等着的对话，再按原来的次序给任务，经共用规矩的 `beforeTasks` 接入。

- **对话总在前面**，不和任务轮流。方案写的是轮流；使用者正在等回话，而且一轮只占一个问答名额、一次只能一轮，人打字也快不过它，任务不会一直排不上。
- 对话不占任务名额。每个角色同时只回一轮，不管有几个对话。第二份会话来领时，正在回的那一轮不给，照常给任务。
- 领取有效 10 分钟。到期由现有的 30 秒清扫写 `expired`，页面给"再问一次"。
- 带编号 `q-…` 再领是接手：换新领取编号，旧的作废，和任务一致。

返回：

```json
{"kind":"chat","id":"q-…","claim_id":"c-…","chat":"h-…","project":"ws/demo-app",
 "owner":[{"n":11,"text":"昨天退款多少？"}],
 "before":[{"n":9,"from":"owner","text":"…"},{"n":10,"from":"me","text":"…"}],
 "material":[{"n":8,"from":"bb","text":"…"}]}
```

- 使用者还没得到回话的话合计最多 2000 字，超过时页面先不收并写还能写多少。这样一轮总放得进一个包，任务要求（上限 4000 字，`ledger/task.ts`）也总放得下，不用做"取一半再翻页"。方案写的是单条 2000 字、超出翻页取。
- `before` 是它和使用者在这个对话里最近 3 轮，合计最多 1500 字；整包超过 8192 字节时先缩它，再缩 `material`，使用者的话一个字不缩。更早的用 `task_show` 带 `q-…` 编号按需翻。
- `seen`：回执里给 `h-…:13`，领取时原样带上。对话、角色、凭据都对得上，才省掉那之前的前文；对不上照常给，不报错。

## D3 回话

用现有的 `raindown_report`，编号是 `q-` 开头就交给对话处理，不进任务上报。

| 状态 | 谁能用 | 要带 |
|---|---|---|
| `reply` | 任何 bot | `summary`（≤2000 字） |
| `failed` | 任何 bot | `summary`、`reason` |
| `start` | 任何 bot | `summary` 当标题（≤30 字） |
| `route` | 这一轮是总入口 | `actions` |

回执 `{ seq, more, seen }`，`start` 另带 `task_id` 和 `claim_id`。`more` 是还有几轮在等。都能带重发号，规则和任务上报相同：同号同内容回原结果，同号异文是 `submission_conflict`。`question`、`ready`、`blocked` 用在对话上，或对话的四种用在任务上，返回 400 并写明这个编号能用哪几种。

## D4 自己起任务

`start` 在一次写入里：结束这一轮、建任务、由它领走。

- 要求 = 这一轮里使用者的原话，按次序拼起来，bot 改不了。标题来自 `summary`。来源 `chat`、`via: self`。
- 约定取项目 `entry.deliverable`，没设就是 `general`。
- 每轮最多一张，只能指给自己。
- 名额满了：任务照建，停在待领、指给它自己，回执里没有领取编号，写"手上的交了再领"。
- 这一轮里有外部内容、或者它是能读外部内容的角色：任务只读，并带上来源标记。它不能接只读任务时拒绝，写明请使用者自己派。

为什么不再要使用者点一次：方案 §13 已定。能这么做的前提是重要动作另要点头，所以两件事同一次上线。

## D5 转给别的 bot、改发、停

- **转给**：使用者选几句，选 bot，写一句话。写一条 `chat.sent`，`refs` 是那几句。新 bot 在 `material` 里看到它们并写明是谁说的，只有使用者新写的那句在 `owner` 里。它看不到对话里别的话。
- **改发给**：还没回的一轮换收件人。同一次写入里旧轮写 `moved`、新轮带同样几句。旧的领取编号作废，晚到的回话返回 `claim_inactive`。
- **停止等待**：写 `stopped`，等着的补话一起撤掉。
- bot 看得到的话 = 它写的、写给它的、转给它的。带外部标记的话，转给不能读外部内容的 bot 时不收，写明原因；出现在前文里时换成一句"这里有外部内容，没有给你"。

## D6 总入口的设置

写在项目文件 `config/workspaces/<id>.yaml`：

```yaml
entry:
  role: demo-bot
  can_send_to: [aa, bb]     # 不写就是这个项目里全部在用的角色
  deliverable: general      # 不写就是 general
  paused: false
```

- 放在项目上，不放在角色上：一个角色可以是几个项目的总入口，在这个项目有权不等于在别的项目有权。文件只容得下一个 `role`，"最多一个"不用另外检查。
- 约定放在这里的理由：派活时中枢要替总入口选约定，全用 `general` 的话，使用者没法让一个项目的活都要点头。
- 设的时候核对：角色能进这个项目、开了建任务能力、不能读外部内容。之后哪一条不再满足，按没有总入口处理并在项目页写明。
- 项目文件现在只能新建（`core/src/ops/workspaces-write.ts`），要加一个改 `entry` 的写法：保留文件里其他内容原样，排进现有的写入队列，提交到配置仓库。
- 暂停后：它领不到新的总入口轮次、不能建单；对话页改为默认选上次用的 bot；已经派出去的不受影响。

## D7 总入口看到什么

轮次的收件人就是项目的总入口时，返回 `kind: "entry"`，在 D2 的基础上加：

```json
{"roster":[{"id":"aa","does":"查订单","busy":"0/1"}],
 "tasks":[{"id":"t-…","to":"bb","st":"在做","title":"改价格表"}]}
```

- 名单最多 15 人，`does` 取角色的一句话说明、截到 40 字。任务是这个对话里派出去的、还没结束或 24 小时内结束的，最多 15 张；多了写 `tasks_more`。
- 整包不超过 8192 字节。先保使用者的话，再保任务和名单，最后是前文。
- 不给任务全文、过程、结果正文。它对这些任务也没有别的查看办法（`add-task-sharing-rules` D4），超过 15 张的，请使用者在卡片上操作。
- 使用者在它回之前又说了话：**并进同一轮**，当前领取作废，它再领一次拿到全部。否则"发公告""先别发"会只看到前一句。普通 bot 不这样，补的话进下一轮。

## D8 总入口怎么派

```json
{"id":"q-…","claim_id":"c-…","status":"route","summary":"派给 aa 核对","idempotency_key":"r18",
 "actions":[{"op":"dispatch","msgs":[21],"to":"aa","title":"核对昨日退款"},
            {"op":"stop","msgs":[22],"task":"t-…"}]}
```

| 决定 | 必带 | 中枢核什么 |
|---|---|---|
| `reply` | `text` | 最多一个 |
| `ask` | `text` | 最多一个。这几句先挂着，使用者下一句话来时并在一起给它 |
| `dispatch` | `to`、`title`（≤30 字）；可带 `readonly: true`、`sign_off: true` | 在名单里、不是它自己、对方此刻能接 |
| `attach` | `task` | 这个对话派出去的、还没结束 |
| `stop` | `task` | 同上 |
| `ignore` | — | — |

- 每个动作都带 `msgs`。这一轮的每一句 MUST 至少被一个动作引用，漏了退回并列出漏了哪几句。
- 全部生效或全部不生效。最多派 5 张。它自己能做的用 `start`，不和 `route` 混用。
- 任务要求 = `msgs` 指的那几句整句原话。它不能改字、不能选约定、不能写"不用亲自看"。
- `stop` 用现有的 `task.cancelled`，写入者是总入口，带可选的 `basis` 指出是哪几句；账本核对它停的是同一个对话派出去的任务。角色现在不能取消任务，只为这一种放开。
- `readonly` 现在只有使用者能写（`hub/src/delivery/service.ts`），因为角色拿它没有别的用处；这里只会更严，所以放开给派单，`task_create` 仍不收。
- 有先后的整句话：这一期没有 `after`，说明里写明"交给一个 bot 做完整件，或者把没派的部分用 `ask` 问回来"。
- `actions` 在工具清单里只写一句"总入口用，写法见 `task_create`"，六种写法放在 `task_create` 的说明里。只有总入口才会开这个工具，普通 bot 不用多读一个字，工具说明也仍是写死的一份，不随角色变。

## D9 在别处交代的

总入口用 `task_create` 建。来源 `relayed`，带叫醒计划，照样通知对方。卡片写"demo-bot 说是你在别处交代的"。

- 必须带重发号；同号时按整个请求比（现在只比项目和要不要亲自看，`service.ts` 的 `idempotencyHit`），不同就是 `idempotency_conflict`。
- 必须写 `assignee`，在名单里。约定由中枢按项目设置填，请求里带 `deliverable` 被拒。
- 每个项目每天最多 10 张；对话里派的每天最多 30 张。超过的拒绝，写"请使用者直接派"。计数从账本数当天的事件。
- 不要求使用者放行的理由：它在自己平台上本来就能直接指挥别的 bot，在这里多点一次挡不住什么。中枢核实不了是不是使用者说的，所以重要动作一律另要点头。

## D10 收权

`task_create` 之外再核：调用者就是这个项目此刻的总入口，否则 403 `not_entry`，写"只有这个项目的总入口能建任务。请使用者在项目页把你设为总入口，或用 `task_propose` 提建议"。写入前同步段里再核一次。

- 能力表、动手类的判定、角色文件都不动：总入口仍然要开这项能力，规则 P1、P2、P8 照旧成立。方案里说的"重定能动手的判定、迁移旧角色配置"因此都不需要。
- 已经开了这项能力、又不是总入口的角色，工具还在清单里，调用会被拒。角色页提示可以关掉，省 835 个字符。
- 总入口带有动手类能力，所以不能接只读任务（P2）。它也就不会成为第一批工作流里的一员。

## D11 点头

等点头就是一种卡住，不另起一套：

```
task.blocked   { reason:'approval', message, approval:{ approval_id, action, target, detail } }
task.unblocked { approval:{ approval_id, decision:'agreed'|'declined', note? }, await_pickup }
```

- 停计时、让出名额、进"等你"、答完等它来取、再领拿到新编号，全部是现有的提问那条路。领取的说明里多一段 `approval`。
- `action` 只有六种：`publish`、`pay`、`message`、`delete`、`access`、`rules`。`target` ≤100 字，`detail` ≤500 字，写构建号、金额、收件人这类会变的东西。
- bot 拿到确认链接，指向任务页的卡片。链接本身不放行，要使用者登录后点。
- **同意管到哪**：同一张任务、同一版、同一个经手的角色，动作、对象、细节逐字相同（去掉首尾空白）。任何一样变了就不算。版本从 `taskRev` 取，任务结束或转手后也不算。全部从账本算，不写"作废"事件。
- 隔了一会儿原样再问：同意还有效就直接回 `approval: "valid"`，不写账本、不打扰使用者。
- 使用者在 `question` 里回答"同意"不产生同意书；输入框里打字也不产生。

## D12 交结果时怎么对

`ready` 多一个可选的 `did: { action, target, detail }`。

- 约定文件加可选的 `acts: [publish, …]`，写明这类活会做哪几种重要动作。没写的旧约定版本号不变（空值不进规范 JSON，`deliverables/version.ts`）。
- **要对的条件**：约定写了 `acts`，或者这一版里它问过点头。这时 `did` 必须与一份有效的同意相符，才能自动完成；没带、不符、没问过就做了、被拒绝了还做了，都等使用者看，写明是哪一种。
- 相符时，"我要亲自看"也算看过，不再要第二次。约定里另有人工确认检查的仍然要。
- **要说清楚**：约定没写 `acts`、bot 也没问、交结果时也没说的，中枢不知道，会照常自动完成。

## D13 补话

事件 `task.noted { note_id, text, basis? }`，写入者是使用者（卡片上写的）或总入口（`attach`，要求 `basis` 指出是哪几句，正文是原话）。

- 只能对没结束的任务写。最多 10 条没看过的，每条 ≤2000 字。
- 还没被领走：随领取的说明一起给。
- 正在做：下一次上报的回执里带上。**交结果时还有没看过的补话，这次不收**，返回 409 `notes_unread` 和补话全文，同一个领取编号接着做，看完再交。这样不用打断它，也不会漏。
- 看过的标记从账本算：最近一次领取、或最近一次带出补话的上报之后的才算没看过。为此那次被退回的交结果要留一笔：`task.notes_read { claim_id, upto }`，写入者 `hub`。

## D14 通知和没人来取

- `chat.sent` 带 `wake_plan`，走现有的通知流程；去重的键是 `turn_id`，同一轮再补话不重复通知。
- 回完一轮还有一轮在等：`more` 告诉它；30 秒后还没来取，再通知一次。
- 15 分钟没来取：收件箱加一条，来源 `chat`，标识是 `turn_id`；取走、停止、改发后自动关闭。在现有的 30 秒清扫里查。
- 不能通知的 bot：发送前写"它要自己来取"。

## D15 页面

给使用者本人用。样子做的时候照 `docs/ui-design.md`。

| 地址 | 要做成什么 |
|---|---|
| `/ui/chats` | 找到一个对话，或者开一个新的 |
| `/ui/chats/:id` | 说一句话，看到它去了哪、谁在做、要不要我点 |
| `/ui/projects/:id` 加一节 | 设总入口、能派给谁、用哪份约定、暂停；今天派了几张 |

对话页的状态和主要文字：

| 状态 | 写什么 |
|---|---|
| 一句话也没有 | "想让谁做什么，直接说。" |
| 没设总入口 | "这个项目还没有总入口。先选一个 bot 直接说，或去项目页设一个。" |
| 发出去了 | "已发出，等 aa 来取" |
| 不能通知 | "aa 要自己来取，不会收到通知" |
| 通知没发出去 | "通知没发出去：<原因>" |
| 取走了 | "aa 取走了，正在回" |
| 90 秒没来取 | 上一句旁边的"改发给…"突出显示 |
| 15 分钟没来取 | "15 分钟了，aa 还没来取"，另进"等你" |
| 没回成 | "这次没回成：<原因>"和"再问一次" |
| 停止等待 | "已停止等待。它在自己平台上可能还在跑。" |
| 派出去了 | 一组卡片：谁、做什么、到哪一步；卡上有"改派""补一句""停" |
| 等点头 | 卡片写动作、对象、细节，"同意""不同意"，可以附一句 |
| 有卡片在等点头 | 输入框上写"要同意请点上面的卡片，打字不算" |
| 口头交代来的 | "demo-bot 说是你在别处交代的" |

- 输入框上方始终写"发给：aa"，能换。
- 没人在等回话时不刷新。等着时每 5 秒取一次新的，只换新增的部分，不动正在打的字。不开脚本时有"看看有没有新回复"。
- 手机底栏由四项变五项，对话排第二。
- 从卡片进任务页是同一张任务，数据只有一份。

## D16 字数

| 量什么 | 上限 |
|---|---|
| 六个基本工具的清单 | 3600 字符（现 3300） |
| 总入口：六个加 `task_create` | 5000 字符 |
| 一轮问答，问答各 20 字、没有前文 | 领取加回话共 700 字符 |
| 同上，前文放满 | 2300 字符 |
| 总入口一包 | 8192 字节 |

第 1 期的普通任务上限 2150 不变：没有补话、没有点头时，领取和回执一个字符也不多。

## 接口（第 1 块定死）

```ts
// packages/hub/src/chat/types.ts
export interface ChatService {
  send(i: { workspace: string; chat_id?: string; to: string; text: string; refs?: number[]; key: string }): Promise<Result<{ chat_id: string; turn_id: string; n: number }>>
  move(i: { turn_id: string; to: string; key: string }): Promise<Result<{ turn_id: string }>>
  stop(turn_id: string): Result<null>
  toTask(i: { chat_id: string; msgs: number[]; to: string; key: string }): Promise<Result<{ task_id: string }>>
  remove(chat_id: string): Result<null>
  list(filter?: { workspace?: string }): ChatSummary[]
  view(chat_id: string, after?: number): Result<ChatView>
  // 给 bot 用
  claimNext(caller: RoleCaller, at: number, seen?: string): Result<RoleClaimData> | null
  claim(caller: RoleCaller, turn_id: string, seen?: string): Promise<Result<RoleClaimData>>
  report(caller: RoleCaller, turn_id: string, body: unknown): Promise<Result<ChatReportData>>
  page(caller: RoleCaller, turn_id: string, before: number): Result<ChatPage>
}
// packages/hub/src/chat/entry.ts
export interface EntryService {
  setting(workspace: string): Promise<EntrySetting | null>     // 不合格的按没有，带原因
  save(workspace: string, i: EntryInput): Promise<Result<EntrySetting>>
  pack(turn: ChatTurn): Promise<EntryExtra>
  route(caller: RoleCaller, turn: ChatTurn, actions: EntryAction[]): Promise<Result<EventInput[]>>
  mayCreate(caller: RoleCaller, workspace: string): Result<null>
}
// packages/hub/src/delivery/approval.ts
export function consentFor(events: LedgerEvent[], act: ActionRef, holder: string): 'valid' | 'none' | 'declined'
```

网页直接调服务，和现在的任务页一样。对话不加 `/v1` 接口和命令行：没有人要用，少一处要守的入口。

## 安全

- 谁说的只看登录和凭据。bot 写的正文自称是使用者，没有用。
- 别的 bot 的话只在 `material` 里；转述、转发的旧话都算资料。
- 只有使用者在网页里新写的那句算他的指令。

拦不住的，写进文档：bot 在自己平台上直接动手；总入口听错；它谎称使用者口头交代过。

## 给第 3 期留的位置

- 总入口开工作流：`actions` 加一种 `run`。名单旁边加一份工作流清单，占 8192 字节里的名额。
- `after`、撞车排队：`dispatch` 加可选字段，任务加"等放行"的条件。
- `handback`：上报加一种状态，`task.noted` 已经有编号可以指。
- bot 之间转发：来源是工作流，走 `add-flows` 的运行，不走对话。
- 默认工作流：在 `dispatch` 和 `mayCreate` 两处核，都只有一个入口。

## 风险

- 总入口判错多少没有数据。第 7 块用 20 句真话测，超过 2 句错就先改说明再上线。
- 两跳的等待推测 1 到 1.5 分钟，上线后量。
- `notes_unread` 会让 bot 多交一次。推测它们都能照着返回的话做，第 7 块用三个平台实测。
