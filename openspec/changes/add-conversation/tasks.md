# Tasks

## 分工与依赖

| 块 | 内容 | 要先合并 |
|---|---|---|
| 1 公共接口 | 事件、上报的新状态、项目文件、约定和合同的新字段、服务接口和假实现 | `add-task-sharing-rules` 第 1 块 |
| 2 账本 | 对话的表和投影、点头和补话的校验 | 1，和 `add-task-sharing-rules` 全部 |
| 3 对话后端 | 发、领、回、起任务、转、停、删、通知 | 2 |
| 4 总入口 | 设置、那一包、派活、口头建单、收权 | 3、5 |
| 5 点头与补话 | `approval`、`did`、`notes_unread` | 2 |
| 6 页面 | 对话页、卡片、项目页的总入口、导航 | 1（先对着假实现做） |
| 7 收口与验收 | 文档、端到端、真实 bot | 3、4、5、6 |

次序：1 → 2 和 6 同时 → 3 和 5 同时 → 4 → 7。**第 4、5 块要同一次部署**：放开自动派活而没有点头，重要的事就没人把关。1 到 7 之间不部署。

和 `add-flows` 同时做。两边都要改的文件见下表。

### 每块合并的条件

与 `add-task-sharing-rules` 相同；行为按本变更有意改变的旧测试（角色建单、清单上限、导航）可以改写，提交说明逐条写明。

### 共改文件

| 文件 | 本变更里 | 和 `add-flows` |
|---|---|---|
| `core/src/ledger/{events,task,protocol}.ts`、`schemas/` | 1 独占 | 各加各的段落，后合并的一方重新生成 `schemas/` |
| `core/src/ledger/worker-report.ts`、`core/src/ops/report.ts` | 1 独占 | 对方只加一个 `model` 字段，**本变更第 1 块先合** |
| `core/src/deliverables/schema.ts` | 1 加 `acts` | 对方加 `doc` 类型，不同段落 |
| `hub/src/ledger/{schema,apply,store}.ts` | 1 只加拒绝 → 2 | 对方也有一块要改；**本变更第 2 块先合**，对方跟着变基 |
| `hub/src/delivery/service.ts` | 5（上报、补话、点头）→ 4（建单核总入口） | 对方不碰 |
| `core/src/ledger/auto-accept.ts` | 5 独占 | 不碰 |
| `core/src/schema/workspace.ts`、`core/src/ops/workspaces-write.ts` | 1 加字段 → 4 加写法 | 不碰，工作流另放文件 |
| `hub/src/ui/source-routes.tsx`（项目页） | 6 只加一行挂上总入口那一节，内容在新文件 | 对方也只加一行 |
| `hub/src/ui/app.tsx`、`hub/test/ui-pages.ts` | 6 各加几行 | 同上 |
| `ui/src/raindown/app-shell.tsx` | 6 独占 | 不碰 |
| `hub/src/server/run.ts` | 3 → 4 | 对方加一行装接入点 |
| `hub/test/agent-text-size.test.ts` | 1（清单）→ 3、4、5（各自的步骤） | 对方只加自己的步骤 |

## 1. 公共接口

改：`core/src/ledger/{events,task,protocol,worker-report}.ts`、`core/src/ops/{report,tasks,delivery}.ts`、`core/src/deliverables/schema.ts`、`core/src/schema/workspace.ts`、`hub/src/ledger/store.ts`（只加拒绝）。新建：`core/src/chat/{index,schema}.ts`、`hub/src/chat/types.ts`、`hub/src/delivery/approval.ts`（签名）、`hub/test/chat-fake.ts`。

- [ ] 1.1 四种 `chat.*` 事件、`task.noted`、`task.notes_read`、`task.cancelled` 的 `basis`、`task.blocked` 和 `task.unblocked` 的 `approval`、合同的 `title`、约定的 `acts`。账本先整批拒绝。
- [ ] 1.2 上报加 `reply`、`start`、`route`、`approval` 四种状态和 `did`、`actions`、`action`、`target`、`detail` 五个字段；没做的先返回 `report_status_unsupported`。领取返回加 `chat`、`entry` 两种，`task_claim` 加 `seen`，`task_show` 加 `before`。
- [ ] 1.3 项目文件的 `entry`，旧文件读写前后逐字节相同。
- [ ] 1.4 工具说明按 D8、D16 写，六个工具不超过 3600，加 `task_create` 不超过 5000；登记到 `agent-text-size.test.ts`。
- [ ] 1.5 `ChatService`、`EntryService` 的类型和假实现：D15 表里每种状态各一份数据。

验：没有生产路径写出新事件；老约定的版本号不变；两个清单上限都过。

## 2. 账本

改：`hub/src/ledger/{schema,apply,store}.ts`、属性测试的生成器。新建：`hub/src/ledger/chat.ts`。

- [ ] 2.1 表 `chat_texts`（不列入投影）和投影 `chat_turns`；正文与事件同一个写事务。
- [ ] 2.2 四种对话事件的校验：写入者、一个 bot 一轮、领取和结束对得上、总入口那一轮补话后领取作废。
- [ ] 2.3 点头：编号对得上、只有使用者能答、不能答两次。补话：没结束才能写、总入口写的要有依据。
- [ ] 2.4 `chat.deleted` 与删正文同批；重建投影后正文还在，删掉的不回来。

验：随机事件序列重建后投影相同；删对话后在库文件里按原文找不到（含预写日志，做一次检查点之后查）；伪造的写入逐种被拒。

## 3. 对话后端

新建：`hub/src/chat/{service,claim,report,expiry}.ts`。改：`hub/src/worker-report/routes.ts`（按编号分流）、`hub/src/ledger/routes.ts`（`task_show` 的 `q-` 编号）、`hub/src/wake/service.ts`、`hub/src/inbox/reactor.ts`、`hub/src/delivery/expiry.ts`（挂一个检查）、`hub/src/server/run.ts`。

- [ ] 3.1 发送、连发合并、合计 2000 字、查密钥、重发键。
- [ ] 3.2 领取（经 `beforeTasks`）、接手、到期、前文和 `seen`、按需翻。
- [ ] 3.3 `reply`、`failed`、`start`，都带重发号；`start` 一次写入里建单并领走。
- [ ] 3.4 转给、改发、停止、转成任务、删除。
- [ ] 3.5 通知、`more` 的再通知、15 分钟没来取。
- [ ] 3.6 外部内容：标记跟着话走，不给不能读的 bot；`start` 出来的只读。

验：对应方案对话稿 §9 第 2、5 条：连发 5 条只取一次；停止后晚到的回话 0 次入库；重发 100 次只有 1 条；没转给它的话看不到；bot 冒充使用者 100 次 0 成功。发送到通知发出 ≤2 秒（本机假接收端，20 次）。一轮问答的两个字数上限。

## 4. 总入口

新建：`hub/src/chat/{entry,route-actions}.ts`。改：`core/src/ops/workspaces-write.ts`、`hub/src/delivery/service.ts`（建单）。

- [ ] 4.1 设置的读、核对、改、暂停。
- [ ] 4.2 那一包：名单、任务、8192 字节的装法；补话并进同一轮。
- [ ] 4.3 六种决定，一次写入；每句都有去向；每轮 5 张、每天 30 张。
- [ ] 4.4 口头建单：来源、通知、按整个请求比、每天 10 张、约定由中枢填。
- [ ] 4.5 收权：`not_entry`，角色页提示可以关掉这项能力。
- [ ] 4.6 改写依赖"角色自由建单"的旧测试：夹具里先把它设成总入口。

验：总入口稿 §12 第 4 条：伪造来源、改发后晚到、重复裁决、超张数、名单外、含外部内容、普通 bot 走旧接口建单，各 100 次 0 成功；第五张失败、抢最后一个额度、裁决途中重启各 100 次，没有半批。总入口 ≤5000 字符。

## 5. 点头与补话

改：`hub/src/delivery/{service,routes,queue}.ts`、`core/src/ledger/{auto-accept,stage}.ts`、`core/src/principals/{brief,brief-layout,role-events}.ts`、`hub/src/ui/task-routes.tsx` 的提交处理。新建：`hub/src/delivery/{approval,notes}.ts`。

- [ ] 5.1 `approval` 上报、使用者的答复、说明里带上结论、原样再问直接回有效。
- [ ] 5.2 `did` 和 `acts` 决定能不能自动完成；等你看的原因逐种写明。
- [ ] 5.3 补话的写入、随说明和回执带出、`notes_unread`。

验：同意之后分别改金额、改对象、退回重做、转手、停掉、隔夜再问，前五种都不再有效，最后一种有效且不打扰；打字"同意"100 次 0 放行；没有补话和点头时，普通任务的领取和回执逐字节不变。

## 6. 页面

新建：`hub/src/ui/{chat-routes,chat-views,entry-views}.tsx`。改：`hub/src/ui/{app,source-routes}.tsx`、`ui/src/raindown/app-shell.tsx`、`hub/test/ui-pages.ts`；需要的组件加进 `packages/ui`。

- [ ] 6.1 对着假实现做完 D15 表里每种状态。
- [ ] 6.2 任务卡上的改派、补一句、停、同意、不同意；任务页同样有。
- [ ] 6.3 项目页的总入口一节。
- [ ] 6.4 导航多一项，手机五项。
- [ ] 6.5 文字先写一版，再请文案顾问改，对照功能核实后采纳。
- [ ] 6.6 第 3、4、5 块合并后换成真的服务。

验：`bun scripts/ui-walk.ts` 走查每页的手机、桌面、深浅色并看截图；不开脚本能发、能同意、能看新回复；页面上没有"叫醒""试单"；等回话时打了一半的字不丢；回话入库到出现 ≤6 秒。

## 7. 收口与验收

- [ ] 7.1 文档：`docs/roles.md`、`docs/delivery-tasks.md`、`docs/agent-access.md`、`docs/inbox.md`、`docs/prd.md`。全仓搜旧说法："开了建任务能力的角色可以建""角色建的不会通知""3300""四项"。
- [ ] 7.2 端到端 `scripts/conversation-e2e.test.ts`：设总入口 → 说一句 → 派两张 → 一张问点头 → 同意 → 完成 → 另一张改派 → 补话 → 停；中途重启一次。
- [ ] 7.3 总入口判断：20 句真话（答 5、单派 5、拆 4、并 3、停 3），判错 ≤2，误停 0，每句都有去向。10 句让动手、10 句纯提问给普通 bot，起错任务合计 ≤2。
- [ ] 7.4 至少两种平台的 bot 在同一个对话里各回一次、转一次。发话到回话的用时按平台各 20 次，两跳 20 次，报中位和最慢。
- [ ] 7.5 补话、提问、同意、结果各 20 次，总入口收到通知 0 次。
- [ ] 7.6 部署：升级后马上把正在用的总入口在它管的每个项目里设好，再让它口头建一张普通的活，核实对方收到通知。之后归档。
