# Tasks

## 分工与依赖

| 块 | 内容 | 要先合并 |
|---|---|---|
| 1 公共接口 | 协议、错误码、角色文件三个新字段、各块之间的类型和假实现 | `remove-managed-dispatch` |
| 2 账本 | 新事件、投影、重发号表、`queue.ts` | 1 |
| 3 登录后端 | `connect/`、令牌、专用地址、新旧两版协议、服务说明 | 1 |
| 4 领取与上报 | 领下一件、接手、名额、重发号、字数 | 2 |
| 5 通知与补发 | 请求头与正文、补发、名额空出、没来取 | 2 |
| 6 页面 | 接入页、批准页、核对码、试一试、角色页 | 1（先对着假实现做） |
| 7 收口与验收 | 文档、端到端、真实平台 | 3、4、5、6 |

1 合并后，2、3、6 同时开；2 合并后，4、5 同时开。合并次序：1 → 2 → 3 → 4 → 5 → 6 → 7。**1 到 7 之间不部署**：中间版本里角色能拿到新领取号，但通知和页面还没跟上。

开工前（第 1 块的人做一次）：在合并了 `remove-managed-dispatch` 的主分支上，把本变更里每条 MODIFIED 与 `openspec/specs/` 的现文重新对齐，再跑 `openspec validate add-bot-connect --strict`。`add-platform-signoff` 还没归档，它改的"提问、报卡住与报失败"和"什么算有活"两条，本变更没有动，只另加新条目；它先归档时再核一次有没有说法冲突。

### 每块合并的条件

- `env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；改了模式就在本块 `bun run schemas:gen` 并提交。
- `gitleaks dir --no-banner --redact packages docs scripts` 无发现；样例里像密钥的字符串运行时拼出来。
- 对应规格的每个 Scenario 都有测试，合并请求里列出对照。
- 现有测试不删、不放宽。行为按本变更有意改变的（重复领取换新号、领取返回去掉 `claimed`、字数上限改低）可以改写，提交说明逐条写明。
- 测试只用临时目录和临时 `RAINDOWN_HOME`；登录客户端的测试另用临时配置目录和存文件的假钥匙串，不碰任何工具的真实配置。
- 示例角色只用 `demo-bot`、`aa`、`bb`、`cc`。

### 共改文件

没列在这里的文件，只有一块会改。

| 文件 | 谁改什么 |
|---|---|
| `core/src/ledger/protocol.ts`、`schemas/`、`docs/hub-auth.md` 的表 | 1 一次加完。4 只把 `task_claim` 的返回换成 1 定好的 `roleClaimData`。生成物谁改了模式谁重生成 |
| `core/src/ledger/events.ts` | 1（全部新事件和字段）；之后不改 |
| `core/src/principals/{types,load,file,write,wake}.ts` | 1（三个字段的读、查、写、保留原样）→ 5 只在 `wake.ts` 加填正文和取请求头的函数 |
| `hub/src/ledger/{schema,apply,store}.ts` | 2 独占 |
| `hub/src/ledger/tasks.ts`、`hub/src/delivery/{service,routes}.ts` | 4 独占，包括回答、退回、转给角色时写 `wake_plan` |
| `hub/src/delivery/pickup-overdue.ts` | 5 独占 |
| `hub/src/delivery/expiry.ts` | 4 独占 |
| `hub/src/app.ts` | 1（两条新接口的挂载位、`connect` 参数）→ 3（登录接口、专用地址）→ 6（只加一行挂网页路由） |
| `hub/src/server/run.ts` | 3（建 `ConnectService`、停机时落盘）→ 5（启动后查一次有没有活） |
| `hub/test/agent-text-size.test.ts` | 3（只加 `INSTRUCTIONS_MAX`）→ 4（其余登记和上限） |
| `hub/test/{guard-table,guard-table-data.test,role-visibility-guard.test,route-registry.test}.ts` | 1 定好期望，3、4 换成真实结果 |
| `hub/test/ui-pages.ts` | 6 独占 |

## 1. 公共接口

改：`core/src/ledger/{protocol,events,common}.ts`、`core/src/principals/{types,load,file,write,wake}.ts`、`hub/src/app.ts`、守卫期望、`docs/hub-auth.md` 的表。新建：`hub/src/connect/types.ts`、`hub/test/connect-fake.ts`。接口照 design"接口"一节逐字写。

- [ ] 1.1 按 design 加 `mcp-connect`、`mcp-connect-stream`、`tasks-claim-next` 三行接口、`claimNextRequest`、`roleClaimData` 和四个错误码。还没做的先诚实地拒绝：专用地址一律 404 `connect_address_invalid`；`claim-next` 返回 `not_claimable`，工具先不指过去。
- [ ] 1.2 加事件 `task.reclaimed`，`task.blocked`、`task.failed` 的可选 `report: { key, digest }`，`task.pickup_overdue` 的可选 `claim_id`，`task.unblocked`、`task.returned`、`task.handed_off` 的可选 `wake_plan`；`CLAIM_END_REASONS` 加 `reclaimed`。账本收到新事件或新字段先整批拒绝，由第 2 块打开。
- [ ] 1.3 角色文件加 `max_active`、`wake.headers`、`wake.body`：检查规则按 D13、D15；改别的字段时原样保留；没写的不补写进文件。
- [ ] 1.4 写 `connect/types.ts`（`ConnectService` 和全部视图类型）和它的假实现 `connect-fake.ts`：等人来接、浏览器申请、核对码申请、重新登录、已接好、登录被重复使用、过期各一份数据。
- [ ] 1.5 跑 `schemas:gen`，更新 `docs/hub-auth.md` 的表和守卫期望。

验：旧角色文件读写前后逐字节相同；非法的上限、请求头、样板各一例被拒；守卫表认得三条新接口；没有一条生产路径写出新事件。

## 2. 账本

改：`hub/src/ledger/{schema,apply,store}.ts`、属性测试的生成器。新建：`hub/src/delivery/queue.ts`。

```ts
slots(role): { used: number; max: number; freed_at: string | null }
waiting(role): WaitingItem[]          // 类型见 design，按 D13 的次序
```

- [ ] 2.1 `task.reclaimed` 的校验和投影（D11）；`task_claims` 的约束升级标记改认 `'reclaimed'`，升级前照旧自动备份。
- [ ] 2.2 投影列 `tasks.await_pickup_seq`（D12）和表 `claim_reports`（D14）；旧账本启动时补建并重放。
- [ ] 2.3 `task.pickup_overdue` 带 `claim_id` 时的校验（task-ledger"等它来取"）。
- [ ] 2.4 `queue.ts`：名额和待办次序只在这里算，权限过滤用现有的可见性函数，不另写一份。
- [ ] 2.5 属性测试加入接手、待取、重发号：随机序列删掉投影重建，逐行相同。

验：task-ledger、task-handoff 的场景；用升级前的真实结构夹具启动，备份在、旧任务能接手；`waiting` 的次序与名额各有一张逐行对照表。

## 3. 登录后端

新建：`hub/src/connect/{store,cimd,oauth-routes,service,index}.ts`、`hub/src/mcp-entry/modern.ts`。改：`hub/src/server/{tokens,auth,run}.ts`、`hub/src/mcp-entry/{route,origin}.ts`、`hub/src/app.ts`、`core/src/ledger/redact.ts`、`packages/mcp/src/{server,http}.ts`。对页面只露出 `ConnectService`，对令牌登记表只加"加一份登录凭据""这份还在不在"两个函数。

- [ ] 3.1 `store.ts`：`state/role-logins.json` 的严格模式、原子写、0600、数量上限和清理；与登记表在同一个写入队列（D7）。
- [ ] 3.2 `cimd.ts`：可用判断、取文档、核对并固定解析结果（D4）。解析和连接都可注入，测试不连外网。
- [ ] 3.3 `oauth-routes.ts`：D2 的六个接口、`Host` 与 `Origin` 检查、授权码（D5）、核对码（D6）、续期轮换与重复使用作废（D7）。
- [ ] 3.4 `service.ts`：`ConnectService`；批准建角色、换令牌加凭据、第一次换到令牌后自动开试单（D8、D17）。
- [ ] 3.5 专用地址认证：401 带登录提示，令牌只在自己的地址有效，进程内转发的标记外面伪造不了；`/v1/mcp` 的 401 不变。
- [ ] 3.6 新版协议三个方法和头部核对；旧版 `initialize` 加服务说明（D10）。本机连接同样带说明。
- [ ] 3.7 `rda_`、`rdr_` 加进日志遮蔽；授权码、设备码、核对码不进日志。
- [ ] 3.8 `raindown role show` 和撤销命令认得登录签发的凭据。

验：
- 用开发包自带的登录客户端走通四种组合：（元数据文档、动态登记）×（新版、旧版）；核对码用自写客户端走通。
- D9 表每一行至少一个反例测试，合并请求里逐行对照。
- 假解析依次给出回环、内网、链路本地、`198.18/15`、IPv6 内网、IPv4 映射地址、公私混合、第二次解析变成内网：都没有连出去。
- 续期令牌用第二次，整份作废，下一次调用 401；写令牌文件失败时，登记表里没有多出凭据。
- 撤销后的下一次调用是 401；重启后没撤销的照常可用。
- 本机的 Claude Code 和 Codex 各在临时配置目录里真实登录一次，记录版本。

## 4. 领取与上报

改：`core/src/ledger/{delivery,worker-report}.ts`、`core/src/principals/visibility.ts`、`core/src/ops/{delivery,report,binding}.ts`、`hub/src/ledger/tasks.ts`、`hub/src/delivery/{service,routes,expiry}.ts`、`hub/src/principals/trial.ts`、字数测试和夹具。只用第 2 块的 `slots`、`waiting`，不自己查名额。

- [ ] 4.1 `claim-next`：选单、查名额、换号在同一次同步写入里做完（D13）；`task_claim` 的编号改成可选，两种用法都返回 `roleClaimData`。
- [ ] 4.2 带编号的接手、`awaiting_owner`、`claim_limit`、卡住后接着做（D11）；旧号的停手说明。
- [ ] 4.3 三种上报的重发号，查键在判断状态之前（D14）；交结果的回执带 `remaining`。
- [ ] 4.4 回答、退回、转给角色时写 `wake_plan`；从平台读来的答复不写。
- [ ] 4.5 试单接受接手后的新号；试单不占名额。
- [ ] 4.6 工具说明改短、改准；按 D18 改上限：清单 3300、普通任务 2150、带 30 条笔记 3100、服务说明 200。登记的数字填实测值。

验：
- 20 个并发抢最后一张、抢最后一个名额，各 100 轮：每轮恰好一个得到，名额从不超。
- 每种上报带同一个号重放 100 次，账本只多一条，每次返回相同；同号换内容是 `submission_conflict`。
- 旧会话带旧号提问、报卡住、报失败、交结果，全部被拒且账本不变。
- 不带重发号、直接用原编号接着报的旧 bot，走完提问、回答、交结果，行为不变。

## 5. 通知与补发

改：`core/src/principals/{wake,wake-result}.ts`、`core/src/ops/roles.ts`、`hub/src/wake/{sender,http,service}.ts`、`hub/src/net/direct.ts`、`hub/src/delivery/pickup-overdue.ts`、`hub/src/inbox/`（没来取的条目）、`hub/src/server/run.ts`。

- [ ] 5.1 填正文和取请求头（D15）；没设置的角色发出的请求逐字节不变。
- [ ] 5.2 `net/direct.ts` 把请求有没有发出去告诉调用方（是否触发过 `finish`），发送结果据此分三类。
- [ ] 5.3 补发、期间来了新事就合并、名额满了不发、名额空出 60 秒后再查、启动后查一次（D16）。计时器只在内存，停机时清掉。
- [ ] 5.4 没来取：清扫里加待取的任务，看名额空出的时间和凭据最近使用时间；收件箱条目三种标题。
- [ ] 5.5 命令行 `role add`、`role edit` 加 `--max-active`、请求头和正文样板；密钥只从标准输入或文件读，存进密钥库，存完主动重新加载。

验：
- 假接收端依次为拒绝连接、断网后恢复、429、503：三分钟内补到，恰好一次成功；超时、连上再断、500、404：不补，且写明原因。Bun 和 Node 各跑一遍。
- 一个角色忙着，第二张不发；交了之后自动叫到并领到。
- 等补发时重启中枢：启动后叫到，没有丢。
- 旧格式接收端的录制请求逐字节比对。
- 密钥不出现在角色文件、提交、日志、页面和诊断里。

## 6. 页面

新建：`hub/src/ui/{connect-routes,connect-views}.tsx`。改：`hub/src/ui/{role-routes,role-views,bot-list-views}.tsx`、`hub/src/app.ts`（一行）、`hub/test/ui-pages.ts`。动手前读 `docs/ui-design.md`，组件只从 `@raindown/ui` 取。批准页要有"页面自己再跳一次"和"批准后的中间页"，写法见 D5、D8。

| 地址 | 做什么 |
|---|---|
| `GET /ui/connect`、`POST /ui/connect` | 说明和"生成一段话" |
| `GET /ui/connect/:code` | 那段话、复制、等待、试一试的四步、手动填写的入口 |
| `GET /ui/connect/code`、`POST` 同地址 | 输入核对码 |
| `GET /ui/connect/requests/:id` | 批准页 |
| `POST /ui/connect/requests/:id/{approve,deny}` | 批准、拒绝，回中间页 |

- [ ] 6.1 对着 `connect-fake.ts` 做完上表的页面和每种出错页。
- [ ] 6.2 角色页：登录签发的凭据列表与撤销、"重新接入"、还没连上的提示；同时几张；通知地址的请求头与正文；通知地址有问题时的提示。
- [ ] 6.3 原来的接入向导改成"手动填写"，从接入页进。
- [ ] 6.4 界面文字先自己写一版，再请文案顾问改，对照功能核实后采纳。
- [ ] 6.5 第 3 块合并后换成真实的 `ConnectService`，删掉只为过渡写的东西（测试用的假实现留着）。

验：`bun run ui:build` 后用 `bun scripts/ui-walk.ts` 走查每一页，看手机与桌面、深浅色的截图；不开脚本时能完成批准；跨站提交、被别的页面嵌入、重复提交都被拒；从别的网站点进来、没登录时点进来，登录后都回到同一张批准页；页面上没有任何令牌。

## 7. 收口与验收

- [ ] 7.1 文档：`docs/agent-access.md`（接入先讲登录，手填放后面；各平台通知怎么填）、`docs/hub-auth.md`、`docs/roles.md`、`docs/delivery-tasks.md`、`docs/private-network.md`、`docs/prd.md`。按改动前的说法全仓搜一遍："重复领取返回原编号""恰好三个字段""不补发""没有登录"等旧说法都改掉。写明挡不住什么（D9 末尾）和退回旧版要用升级前的备份。
- [ ] 7.2 不开模型的端到端测试 `scripts/bot-connect-e2e.test.ts`：生成地址 → 登录 → 批准 → 自动试单 → 收到通知 → 不带编号领 → 提问 → 回答 → 再领得到新号 → 交结果 → 撤销后被拒；中途重启一次中枢。
- [ ] 7.3 真实平台验收，用临时的中枢和 `demo-bot`，至少 3 种平台各接一次、各完成一张任务，其中至少一种不是命令行工具。记录点击次数（不超过 3 次）、从复制到"接好了"的时间（不超过 3 分钟）、用的哪种登记方式。
- [ ] 7.4 在开着代理软件和没开的电脑状态下各登录一次。
- [ ] 7.5 核对码：找得到需要它的平台就真实走一遍；找不到就在验收记录和 `docs/agent-access.md` 里如实写"只用测试客户端验过"。
- [ ] 7.6 用量：两种模型各跑五张普通任务，按服务商账单里的输入量与现在的做法对比，记下来。
- [ ] 7.7 部署后核实：旧凭据、`/v1/mcp`、本机连接、没改过设置的通知各实际用一次，都照常；再归档本变更。
