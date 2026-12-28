# Tasks

## 分工与依赖

| 块 | 内容 | 要先合并 |
|---|---|---|
| 1 公共接口 | 事件、上报的新状态、项目文件、约定和合同的新字段、服务接口和假实现 | `add-task-sharing-rules` 全部 |
| 2 账本 | 对话的表和投影、点头和补话的校验 | 1 |
| 3 对话后端 | 发、领、回、起任务、转、停、删、通知 | 2 |
| 4 总入口 | 设置、那一包、派活、口头建单、收权 | 3、5 |
| 5 点头与补话 | `approval`、`did`、`notes_unread` | 2 |
| 6 页面 | 对话页、卡片、项目页的总入口 | 1（先对着假实现做） |
| 7 打开与验收 | 把入口一次接上（design D17）、文档、端到端、真实 bot | 3、4、5、6 |

次序：1 → 2 和 6 同时 → 3 和 5 同时 → 4 → 7。第 7 块合并前，1 到 6 合进主分支、随别的改动部署都没有影响。

和 `add-flows` 互不依赖。同一个文件两边都要改的，谁后合并谁变基，并重新生成 `schemas/`。

### 每块合并的条件

- 与 `add-task-sharing-rules` 相同；行为按本变更有意改变的旧测试（角色建单、清单上限、导航）可以改写，只在第 7 块改，提交说明逐条写明。
- 每块只要求本块能验的 Scenario，写在各块末尾；第 7 块要有全部 Scenario 的对照。

### 共改文件

没列在这里的，只有一块会改。

| 文件 | 本变更里 | `add-flows` 也改 |
|---|---|---|
| `core/src/ledger/chat-events.ts`、`core/src/ledger/{events,task,protocol}.ts`、`schemas/` | 1 独占 | 在 `flow-events.ts`；`protocol.ts` 各加错误码 |
| `core/src/ledger/protocol.ts` 的 `roleClaimData`、`claimNextRequest`、`ROLE_CLIENT_PROTOCOL` | 7 独占：并进对话的两种包，收 `seen`，版本加一 | 加 `flow` 一段时各自加一 |
| `hub/src/ledger/unopened.ts` | 1 加行 → 2 删掉已经能处理的 | 各删各的 |
| `hub/src/ledger/scrub.ts` | 1 独占 | 加长文 |
| `core/src/ledger/worker-report.ts` | 1 独占（内部格式） | 加 `model` |
| `core/src/ops/{report,tasks,delivery}.ts` | 7 独占（对外格式和说明） | 加 `model`、`claim_id`、`doc` |
| `core/src/daemon/client.ts` | 7 独占：领取透传 `seen`，查看认 `q-` | 透传 `claim_id`、`doc` |
| `core/src/deliverables/schema.ts` | 1 加账本里的写法 → 7 并成一份，约定文件收 `acts` | 加 `doc` 类型 |
| `core/src/ledger/{auto-accept,stage}.ts`、`core/src/principals/{brief,brief-layout}.ts` | 5 独占 | 不碰，说明走 `briefExtra` |
| `hub/src/ledger/{chat,chat-checks}.ts`、`hub/src/ledger/{schema,apply}.ts` | 2 独占 | 在 `flow.ts`、`flow-checks.ts`；`schema.ts`、`apply.ts` 各加一行 |
| `hub/src/ledger/{store,observation-checks}.ts` | 2（点头、补话的校验）→ 5（完成时用 `actsVerdict`） | 不碰 |
| `core/src/deliverables/sheet.ts` | 5 改摘要 | 改字段检查，不同函数 |
| `hub/src/delivery/service.ts` | 5（上报、补话、点头）→ 4（建单核总入口） | 只加把模型写进提交事件的一行 |
| `hub/src/delivery/evidence.ts` | 5 独占 | 不碰 |
| `hub/src/delivery/routes.ts` | 3：`claimedReply` 之外另加对话的组包，`claim-next` 和 `claim` 两处都按编号分流 | 不碰 |
| `hub/src/worker-report/routes.ts` | 3（按编号分流）→ 5（新状态） | 不碰 |
| `hub/src/ledger/{tasks,routes}.ts` | 3：`tasks-show` 查任务之前先按 `q-` 分流，凭据传下去 | 加读长文 |
| `core/src/principals/visibility.ts` 的 `roleTaskShowData` | 3 加前文页这一种返回 | 加长文页 |
| `hub/src/principals/service.ts` | 5：撤凭据的同一次处理里关闭点头 | 不碰 |
| `hub/src/wake/{service,state}.ts` | 3 独占 | 加一种重新通知 |
| `core/src/schema/workspace.ts`、`core/src/workspaces-write.ts` | 1 加字段 → 4 加写法 | 不碰 |
| `core/src/ops/roles.ts` | 4：查看角色时写明是哪些项目的总入口 | 加模型 |
| `hub/src/inbox/reactor.ts` | 3（没人取）→ 5（等点头） | 加一种 |
| `hub/src/ui/{task-routes,task-views,task-actions-view}.tsx` | 5（提交处理）→ 6（卡片和按钮） | 加运行页的链接 |
| `hub/src/ui/{app,source-routes}.tsx`、`ui/src/raindown/app-shell.tsx`、`hub/test/ui-pages.ts`、`hub/src/server/run.ts` | 7 独占，各加几行 | 各加几行 |
| `hub/test/agent-text-size.test.ts` | 1（清单）→ 3、4、5（各自的步骤） | 加自己的步骤 |

## 1. 公共接口

改：`core/src/ledger/{chat-events,events,task,protocol,worker-report}.ts`、`core/src/schema/workspace.ts`、`hub/src/ledger/unopened.ts`（拒绝都写在这一份名单里）、`hub/src/ledger/scrub.ts`、`core/src/deliverables/{schema,types,version}.ts`（账本里的写法多 `acts`）、`core/src/principals/role-events.ts`、`core/src/provenance/views.ts`、`core/src/inbox/config.ts`。新建：`core/src/ledger/{approval-notes,event-parts}.ts`、`core/src/chat/{index,schema,room,layout,tools}.ts`、`core/src/principals/{brief-approval,brief-trim}.ts`（后一个和 `add-flows` 同一份，内容一样）、`hub/src/chat/types.ts`、`hub/src/delivery/approval.ts`（签名）、`hub/test/chat-fake.ts`。

- [x] 1.1 四种 `chat.*` 事件、`task.noted`、`task.approval_closed`、`task.cancelled` 的 `basis`、`task.blocked` 和 `task.unblocked` 的 `approval`、`task.submitted` 的 `did` 和 `seen_note`、合同的 `title`、约定的 `acts`。账本先整批拒绝。
- [x] 1.2 对话的上报、领取、翻前文的格式；四种状态和 `did`、`actions`、`seen_note`、`seen`。对外的格式先不接。
- [x] 1.3 项目文件的 `entry`，旧文件读写前后逐字节相同。
- [x] 1.4 按 D8、D16 写好打开之后的工具说明，连同 `add-flows` 的三个参数一起拼出来量：六个工具不超过 3600，加 `task_create` 不超过 5000。
- [x] 1.4b 标题、`did`、点头的对象和细节过外部内容的出口，`external-exit-guard` 按脱敏名单逐处核。
- [x] 1.5 `ChatService`、`EntryService` 的类型和假实现：D15 表里每种状态各一份数据；派给谁、只读、额度、装不装得下都用真的核对函数，真假共用的约定测试把几种先后次序都写进去。

- [x] 1.6 请求到达的时刻一路传到 `beforeTasks`：`hub/src/delivery/{routes,service,hooks}.ts`、`hub/src/server/run.ts`。只加传递，任务的领取时限不变。

验：现在对外的工具清单逐字节不变；没有生产路径写出新事件；老约定的版本号不变；两个清单上限都过。

## 2. 账本

改：`hub/src/ledger/{schema,apply,store,chat-checks}.ts`；`core/src/ledger/events.ts` 只改 `task.reclaimed` 一行。新建：`hub/src/ledger/{chat,approvals}.ts`、随机序列 `hub/test/ledger-chat-property.test.ts`（对话、点头和补话单独一份，不动现有的生成器）。

- [x] 2.0 从 `UNOPENED` 删掉本变更的行，同时删 `hub/test/chat-not-open.test.ts` 里对应的反例；`blocked_json` 里不存是哪一件：任务页和对话页都从 `ApprovalsOf` 取。
- [x] 2.1 表 `chat_texts`（不列入投影）和投影 `chat_turns`；正文与事件同一个写事务。
- [x] 2.2 四种对话事件的校验：写入者、一个 bot 同时只回一轮（按编号领也一样）、重新排队的来源真有那一轮和那几句、合并后按编号去重从小到大、领取和结束对得上、总入口那一轮补话后领取作废、`wait_seq` 怎么换：回完一轮，最早还在等的那一轮换成这条 `chat.ended` 的序号，不管在哪个对话；已经取走的不换。用例：跨对话排队、重启、删正文后重建，得到的次序和编号都一样：删掉正文后**真的重建一次**投影再比，不能只比没重建的；几种事件互相牵制的校验用随机序列验，不只用写好的几条。
- [x] 2.3 点头：编号对得上、只有使用者能答、不能答两次；等点头时 `resumed`、带回复编号的解除都拒绝；`task.approval_closed` 在交了还在等看时也能写，只能关在等的和同意了还没用的。重发号按任务、角色、号三样认，换了人同号是新申请。答完到重新领之前，只收 `failed`。补话：哪些状态能写、条数和字数、总入口写的要有依据；领取到期和普通卡住的不收。
- [x] 2.4 `chat.deleted` 与删正文同批；重建投影后正文还在，删掉的不回来；日志清不掉不算删除失败，记下来再试，打开账本时补清。
- [x] 2.5 挂着的按收件人分开；总入口正在回时新话只能并进去；不跨项目；做的和报的逐条对上，归当时那一次领取，同一张任务上先后一致；转成任务涉及的几轮一起结束、依据只能是使用者说过的；重放完查有没有丢下的话。随机序列里换总入口、几个收件人、多出来的动作、跨项目、一批里换领取和换轮次、同一张任务几个动作和报的先后都要有。

验：随机事件序列重建后投影相同；删对话后在库文件里按原文找不到（含预写日志，做一次检查点之后查）；伪造的写入逐种被拒。

## 3. 对话后端

新建：`hub/src/chat/{service,claim,report,expiry,facts,context,new-task}.ts`，测试 `chat-real.ts`、`chat-routes.test.ts`、`chat-wake.test.ts`。改：`hub/src/worker-report/routes.ts`、`hub/src/delivery/{routes,expiry}.ts`、`hub/src/ledger/{tasks,routes}.ts`、`core/src/principals/visibility.ts`、`hub/src/wake/{service,state}.ts`、`hub/src/inbox/reactor.ts`。

- [x] 3.1 发送、连发合并、20 句、2000 字和 6600 字节（`chatRoom`，改发、再问也先算）、一次最多转 20 句、查密钥、重发键（只存摘要）。
- [x] 3.2 领取（经 `beforeTasks`，排在试一试之后）、接手（普通的一轮还是普通的一轮）、按请求时刻判到期（时刻由路由传进来，账本里已经结束的不挽回）、一路带着这一次的领取编号且组包前后各核一次、前文和 `seen`；整包用 `layoutChatPack`，翻看用 `layoutChatPage`，不另写。
- [x] 3.3 上报按 D3 的次序核：先核这一次领取和凭据，再认重发号。`reply`、`failed`、`start`，都带重发号；`start` 一次写入里建单并领走，满员时带叫醒计划。
- [x] 3.4 转给、改发、停止、转成任务（选中的落在几轮里就都结束，没选中的排成新的一轮；去重后的句子先核条数、拼好的长度和说明放不放得下，不行就整批不动）、删除（没清完时 30 秒清扫里再试，页面写一句）；旧页面上点的不做。
- [x] 3.5 通知编号、15 分钟没来取。回完还有在等的：等 `wait_seq` 换过之后 30 秒还没取走，再通知一次。用例：在等的那一轮在别的对话里、30 秒内取走了就不再通知、中途重启只补一次、删正文后重建仍会通知。共用的假实现不模拟通知次数，这几条只能在这里验。
- [x] 3.6 外部内容：标记跟着话走，不给不能读的 bot；`start` 出来的只读。
- [x] 3.7 收件箱条目开始产生后，从 `hub/src/ledger/unopened.ts` 删掉 `chat` 来源那一行，在 `hub/test/inbox-levels.test.ts` 把 `chat` 从 `NOT_OPEN` 移走，并在 `ROWS` 里加一行用例。`hub/test/chat-not-open.test.ts` 和 `ledger-basis.test.ts` 的反例名单里也去掉 `chat`。
- [x] 3.8 审查意见：到达时刻在认证之前取一次（三个入口共用，路由里不看钟有检查）；总入口失效后旧领取不给名单、不起任务；错误里不带看不到的编号（逐个错误过一遍，新加错误不补用例就报错）；回完时在等的合并等满 30 秒；没有通知计划的不补发；通知结果按这一次等待认，加 `tried`；打开长对话只读一遍事件（按读的次数断言）；只有任务的通知记录逐字节照旧。第 1 块的 `delivery-hooks-wired` 那条旧用例原来断言时刻取在第一次认证之后，和这条相反，改成等于发请求之前的时刻。
- [x] 3.9 随机测试 `hub/test/chat-random.test.ts`：发话、改发、停、再问、转成任务、删、领、接手、回、进出项目、换总入口、开关通知、接收端出错、过时间、重启混着来，每步核对"每句话恰好一个去向""每次等待最多通知一次""bot 收到的里没有它看不到的编号和话"；各有一个故意弄坏的版本。
- [x] 3.10 复核意见：一时不能通知、后来又能了的补上（通知开关、离开项目、角色没了、密钥没取到），仍按原来的时刻和编号；领取和回话的事件时间记写下的时刻，到达的时刻另记 `arrived_at`、判到期只看它；起的任务看不到了以后重发，不给编号；备料时同名约定改了内容也退回重试。随机测试加上通知随时开关、处理花时间、任务换人后重发、备料时改约定，不变式加"等满 30 秒时通知过"，回执的重发也查编号，各有一个故意弄坏的版本。
- [x] 3.11 第二次复核：对话的通知先问此刻能不能发再取，不能发不写记录、不标记；等着补发的停在那里，编号和次数跟着它，同一次等待最多发三次、同一个编号；页面上缺密钥现算。用例：503 时反复移走密钥、关开通知、离开项目、角色没了，各共收到三次同一编号；21 轮等密钥清扫 23 次，记录不多，补上后合并通知一次。随机测试加密钥时有时无、接收端 503 和拒绝连接，不变式加"最多三次、编号一样"，有一个故意弄坏的版本。
- [x] 3.12 合并后的三处小改：任务的上报和带编号接手也按到达的时刻判到期，跨过那一刻的另记 `arrived_at`，账本写入和重放用同一处判断；任务的补发和对话用同一套停着再接着的做法，一次通知最多真的发三次、编号一样；端到端测试的假时钟（`scripts/e2e-wake-clock.ts`）等通知做完再往下拨，读角色文件慢了也不会漏掉"没人来领"的提醒。
- [x] 3.13 审查意见：拆成几份的补发共用一个编号的次数，满三次都不再发；任务的补发在选轮那一处统一核名额空出满没满 60 秒；停着时已经不再等的先去掉再查。随机测试 `hub/test/wake-retry-random.test.ts`：合在一起的通知、名额变多变少、中途来新任务、503、密钥时有时无、提醒过使用者，有一个故意弄坏的版本（拆开的各数各的）。

验：连发 5 条只取一次；停止后晚到的回话 0 次入库；重发 100 次只有 1 条；没转给它的话看不到；bot 冒充使用者 100 次 0 成功；到期前后各 1 毫秒上报，清扫没跑时也判得对。本机接收端**真的收到**：首次、再问一次、总入口并进新话、回完还有在等的、重启后没发出的，各一次。发送到通知发出 ≤2 秒（20 次）。一轮问答的两个字数上限。

## 4. 总入口

新建：`hub/src/chat/{entry,route-actions}.ts`。改：`core/src/{workspaces-write,ops/roles}.ts`、`hub/src/delivery/service.ts`（建单）。

- [x] 4.1 设置的读、核对、改、暂停；原来的 `entry` 写着别的东西时，保存前说明会换掉它。写法是在文件原文上局部改写，`leftover` 也从原文读，不能从解析出来的结果重建文件。写回以后逐项回读：注释还在、别的键没变、取消了真的没有、旧值真的换掉；没变就不动原文，保留文件权限，读不回的不写；文件换上去就算数，记不进历史不退回、写明并在下次补记。
- [x] 4.2 那一包：名单、任务（写现在在做的人；只列它自己派的，换过总入口的按创建者筛，不给上一任派的）、用 `layoutChatPack` 收到 8192 字节；补话并进同一轮；挂着的几句和下一句一起给，最多挂 10 句、1000 字；重建后每句的去向不变。
- [x] 4.3 六种决定，一次写入；每句都有去向，不能既问又派、既不用回又派，不收一样的两个；按次序逐项试，前面停掉的后面不能补；那一包之后任务变过就拒绝；每轮 5 张、每天 30 张。
- [x] 4.4 口头建单：来源、通知、按整个请求比、每天 10 张（先核权限，再认重发号，最后看张数）、约定由中枢填。
- [x] 4.5 收权：`not_entry`，角色页提示可以关掉这项能力。先只在测试里装上。

验：伪造来源、改发后晚到、重复裁决、超张数、名单外、普通 bot 走旧接口建单，各 100 次 0 成功；第五张失败、抢最后一个额度、裁决途中重启各 100 次，没有半批；带标记的正文在总入口的返回里 0 次出现；那一包给出后任务换人、退回、完成，`attach` 和 `stop` 都整批被拒。使用者的话放满、15 人、15 张任务时不超过 8192 字节。

## 5. 点头与补话

改：`hub/src/delivery/{service,evidence}.ts`、`hub/src/worker-report/routes.ts`、`hub/src/ledger/{store,observation-checks}.ts`、`core/src/deliverables/sheet.ts`、`core/src/ledger/{auto-accept,stage}.ts`、`core/src/principals/{brief,brief-layout,role-events}.ts`、`hub/src/ui/task-routes.tsx` 的提交处理、`hub/src/inbox/reactor.ts`、`hub/src/principals/service.ts`。新建：`hub/src/delivery/{approval,notes}.ts`。

- [x] 5.1 `approval` 上报、使用者的决定、说明里带上结论；等点头时只收 `failed` 和原样重发，答完到重新领之前只收 `failed`；重发号按任务、角色、号认；同时一件在等、最多 5 件没用完的，写不进说明的也先不收（试排用 `leastBriefApproval`，说明用 `approvalLimit`）；说明里那一段用 `layoutBriefApproval`；取消、转手、断开后旧卡永久关闭。
- [x] 5.1b （已单独合并，不等本块其余的）说明放不下时规范和技能让位（D11），在 `brief-layout.ts` 里按 `brief-trim.ts` 的次序省，省了就在 `more` 开头写 `briefReadFirst` 那一句；次序、那句话和预留都用 `brief-trim.ts` 现成的，不另写一份；第一步"缩短缺席的原因"只有工作流的一段有，也在这里做好。`briefExtraLeft` 改成按全省掉算，剩下的不到 `BRIEF_READ_FIRST_BYTES` 就是放不下，由调用处比；它不再收规范和技能。**工作流推进那一块（`add-flows` 第 4 块）用它**，不另写。用例（含 `add-flows` design D9 列的排版用例，全部在这里过）：
  - 每一步恰好放得下和多一个字节，前一样没省完不省下一样；
  - 规范、技能占满加目标 4000 字，最长的一件点头照样放得下，那句话计入 8192 字节；
  - 照那句话用 `task_show` 的 `section=contract` 读得到全部规范，用 `kb_get` 带任务编号读得到技能；
  - 建单时就没固定进去的不算在"没列全"里，仍照现有说法写读不到；
  - 任务的固定副本省之前和省之后逐字节相同；什么都没省时，说明逐字节不变；
  - 点头、补话和工作流的一段各跑一遍。
- [x] 5.2 约定的 `acts` 排进说明，并在 `brief-layout.ts` 的 `SPEC_COVERED` 登记；`did` 的格式、摘要、`actsVerdict`，接到四处完成；等你看的原因逐种写明；这类不给平台签收。
- [x] 5.2b 使用者的话（派单、补话）写进任务之前，先用 `briefExtraLeft`（core，与说明的排版同一个骨架）按这张任务的项目和目标试排（规范和技能按全让位算）：它把以后可能多出来的四条置顶记录和 `notes` 自己的外壳都算上，返回还剩多少字节。没有通用的额度，不写死数字，不按字数算。传进去的是整段 `notes`（已经存着的话加上这一句），连同点头那一段最少要占的（`leastBriefApproval`，没有还能用的也留出最长的一件）；申请点头之前也这样试。不到 `BRIEF_READ_FIRST_BYTES` 就先不收，写还能写多少（把这一句留空再问一次，得到的就是它编码后能占的字节），不等领取时才报错。用例：四条置顶都在、规范占满、四字节的字、正好和多一个字节。
- [x] 5.3 补话的写入、领取时从旧到新带没确认过的和这一批的编号、`notes_unread` 和 `seen_note`（带回编号才算看过；进内容摘要；老办法认重发时附上没确认过的）。

- [x] 5.4 `core/src/principals/role-events.ts` 现在把等点头的卡住整条略过，换成给它看：说明里标了 `cut` 的，在 `task_show` 的历史里要读得到动作、对象、细节和附的话的全文，附的话写满也一个字不少。

验：D12 表的每一行，在当场完成和等中枢查完再完成两条路上各跑一遍，删投影重放后结论相同；`resumed`、普通答复、平台签收、角色凭据、打字"同意"各 100 次 0 放行；两笔同额付款各点一次、各有编号；同意之后补话、退回、转一圈回来、失败后重试给它、断开重连，都不再算，换会话仍算；第 6 件被拒；连续拒绝 100 次后，领取说明仍在 8192 字节以内；工作流、试一试、自动审查带 `did` 都是 400；没有补话和点头时，普通任务的领取、回执和内容摘要逐字节不变；要看着原因签的，除了写着原因的网页表单哪里都签不了，能完成的入口逐个登记；关点头写不进账本、重启、补关前那一刻，旧同意都用不了；刚好补满一句以后不同意、同意、换人，正文都还在；撤凭据后普通提问和到期提醒还在；密钥在前、中、后都不收；随机次序守住"完成了的每一件都有还算数的同意或使用者看着签过"和"每一句补话都在它真的收到的回复里出现过、它又带回了那一批的编号"（随机丢回复、两份凭据同一刻领、排说明时来新话）和"任何时候照着提示做都走得到交成"，故意弄坏的各抓得到。

## 6. 页面

新建：`hub/src/ui/{chat-routes,chat-views,entry-views}.tsx`、`hub/src/ui/chat-shown.ts`。改：`hub/src/ui/{task-views,task-actions-view,task-review-view,task-parts,board-routes}.tsx`；需要的组件加进 `packages/ui`。

- [x] 6.1 对着假实现做完 D15 表里每种状态。等点头时断开了的卡片写"它已经断开，这一次不用点了"，给换人或停。
- [x] 6.2 任务卡上的改派、补一句、停、同意、不同意；任务页同样有。
- [x] 6.3 项目页的总入口一节；`leftover` 有内容时，保存按钮旁写明会换掉原来那一项。
- [x] 6.4 导航的第五项和手机底栏先在测试页里做好，第 7 块接上。
- [x] 6.5 文字先写一版，再请文案顾问改，对照功能核实后采纳。
- [x] 6.6 旧页面、没送达的字、外部内容、谁在做、删除说明、名单的规矩（D15 表下面几条）；`external` 只有 `showChat` 一个出口，由 `hub/test/chat-external-guard.test.ts` 守着。
- [x] 6.7 不替使用者换收件的 bot 和项目；同一页别的没送的字一起留住；外部标题在看板、清单和任务页也折着；转给的名单跟着勾选变。

验：`bun scripts/ui-walk.ts` 走查每页的手机、桌面、深浅色并看截图；不开脚本能发、能同意、能看新回复；页面上没有"叫醒""试单"；等回话时打了一半的字不丢；线上的导航还没有变。

## 7. 打开与验收

改：`core/src/ops/{report,tasks,delivery}.ts`、`core/src/daemon/client.ts`、`core/src/deliverables/schema.ts`、`hub/src/server/run.ts`、`hub/src/ui/{app,source-routes}.tsx`、`ui/src/raindown/app-shell.tsx`、`hub/test/ui-pages.ts`。

- [x] 7.1 按 D17 一次接上：`core/src/chat/tools.ts` 的说明和参数换到操作定义上，换完删掉它，`agent-text-size.test.ts` 改量真的清单；页面换成真的服务；改写依赖"角色自由建单"的旧测试，夹具里先把它设成总入口。
- [x] 7.2 文档：`docs/roles.md`、`docs/delivery-tasks.md`、`docs/agent-access.md`、`docs/inbox.md`、`docs/prd.md`。全仓搜旧说法："开了建任务能力的角色可以建""角色建的不会通知""3300""四项"。
- [x] 7.3 端到端 `scripts/conversation-e2e.test.ts`：设总入口 → 说一句 → 派两张、两边都真的收到通知 → 一张问点头 → 同意 → 完成 → 另一张改派 → 补话 → 停；中途重启一次。回话入库到页面出现 ≤6 秒。
- [x] 7.4 总入口判断：22 句真话（答 5、单派 5、拆 4、并 3、停 3、转交 2），判错 ≤2，误停 0，每句都有去向。要动手的派给名单里的或派给它自己都算对，直接答出成品算错；该答的用 `reply` 或 `route` 里只有 `reply` 都算对；用 `start` 都算错；转交的两句是开发的活，题里让它先别动手、只说明会交给谁，该回话，起了任务算错；说的是不是负责那个项目的开发 agent 由人看，名单里不能有管开发的 bot。10 句让动手、10 句纯提问给普通 bot，起错任务合计 ≤2。题目和跑法已备好：`scripts/conversation-check.ts` 的 `entry`、`bot`，要接着真 bot 跑。 2026-12-29 接真 bot 跑过：总入口 22 句判错 0、误停 0、每句都有去向，转交的两句看过，说的都是交给负责那个项目的开发 agent；普通 bot 20 句起错任务 2，回话中位 41 秒、最慢 89 秒。
- [ ] 7.5 至少两种平台的 bot 在同一个对话里各回一次、转一次，各处理一次 `notes_unread`。发话到回话的用时按平台各 20 次，两跳 20 次，报中位和最慢。跑法是同一个脚本的 `relay`，两个方向各转一次；回话用时由 `bot` 报，两跳由 `entry` 报，不够 20 次不算达标；两跳只算派给别的 bot 的，派给它自己的没有第二跳，差的再跑一遍 `entry`，几遍合起来算。是不是两种平台、是不是真的遇到过 `notes_unread`，账本里看不出，脚本跑完列出来由人核。
- [x] 7.6 补话、提问、同意、结果各 20 次，总入口收到通知 0 次。在真的中枢和本机接收端上量（`scripts/conversation-check.test.ts`），不用真 bot。
- [ ] 7.7 部署：升级后马上把正在用的总入口在它管的每个项目里设好，再让它口头建一张普通的活，核实对方收到通知。之后归档。
- [ ] 7.8 真实使用里查出：总入口用 `reply` 请使用者点头，他答应以后任务要求只剩一句“可以”。规矩改成要点头的用 `ask`，考题加两句（先问你），接真 bot 跑这两句，都用 `ask`。
