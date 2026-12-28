# Tasks

## 分工与依赖

| 块 | 内容 | 要先合并 |
|---|---|---|
| 1 公共接口 | 协议、错误码、事件和试单标记的新字段、角色文件三个新字段、各块之间的类型和假实现 | `remove-managed-dispatch` |
| 2 账本 | 新事件、投影、重发号表、`queue.ts` | 1 |
| 3 登录后端 | `connect/`、令牌、专用地址、新旧两版协议、服务说明 | 1 |
| 4 领取与上报 | 领下一件、接手、名额、重发号、字数 | 2 |
| 5 通知与补发 | 请求头与正文、补发、名额空出、没来取 | 2 |
| 6 页面 | 接入页、批准页、核对码、试一试、角色页 | 1（先对着假实现做） |
| 7 收口与验收 | 文档、端到端、真实平台 | 3、4、5、6 |

1 合并后，2、3、6 同时开；2 合并后，4、5 同时开。合并次序：1 → 2 → 3 → 4 → 5 → 6 → 7。**1 到 7 之间不部署**：中间版本里角色能拿到新领取号，但通知和页面还没跟上。

开工前（第 1 块的人做一次）：本变更的 MODIFIED 已按 `remove-managed-dispatch` 归档之后的文字对齐过。它合并、归档后，在主分支上把每条 MODIFIED 与 `openspec/specs/` 的现文再核一次，再跑 `openspec validate add-bot-connect --strict`。有 MODIFIED 的能力是：delivery-tasks、hub-daemon、inbox、role-identity、role-network-entry、role-onboarding、role-session、role-visibility、role-wake、task-handoff、task-ledger、task-stage。原文里已删掉的句子不要跟着旧文抄回来。`add-platform-signoff` 还没归档，它改的"提问、报卡住与报失败"和"什么算有活"两条，本变更没有动，只另加新条目；它先归档时再核一次有没有说法冲突。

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
| `core/src/ledger/protocol.ts`、`schemas/`、`docs/hub-auth.md` 的表 | 1 一次加完，含凭据视图和撤销返回的文件位置可空、`toEventOut` 去掉 `report`、角色管理请求和返回的 `max_active`、请求头、正文样板与 `wake_cleared`。4 只把 `task_claim` 的返回换成 1 定好的 `roleClaimData`。生成物谁改了模式谁重生成 |
| `core/src/ledger/{events,task,delivery}.ts` | 1（全部新事件和字段、`trialMark.credential_id`、结束原因 `reclaimed`）；之后不改 |
| `core/src/ledger/stage.ts` | 5 独占（没来取的阶段和说明） |
| `core/src/principals/trial.ts` | 2（`trialResult` 认接手：账本重放要用它重算试单结论）；之后不改 |
| `core/src/principals/{brief,brief-layout,role-events,visibility}.ts`、`core/src/ledger/worker-report.ts` | 4 独占：凡是认 `task.claimed` 的地方都要认 `task.reclaimed`；历史去掉重发号；接手得来的号不写进说明（只放宽说明里的，领取返回的 `claim_id` 一直必填） |
| `core/src/principals/{types,load,file,write,wake}.ts` | 1（三个字段的读、查、写、保留原样）→ 5 只在 `wake.ts` 加填正文和取请求头的函数 |
| `hub/src/ledger/{schema,apply,store}.ts` | 1 只在 `store.ts` 加一处"新事件和新字段一律拒绝"→ 2 换成真正的校验，之后不改 |
| `hub/src/ledger/tasks.ts`、`hub/src/delivery/{service,routes}.ts` | 1 只在 `routes.ts` 放领下一件的占位；其余 4 独占，包括回答、退回、转给角色时写 `await_pickup` |
| `hub/src/delivery/{pickup-overdue,expiry}.ts` | 5 独占。到期的判定不用改：待取时本来就暂停 |
| `hub/src/server/tokens.ts` | 3 独占 |
| `hub/src/principals/service.ts` | 1 只接上叫醒的两个新选项和 `wake_cleared` → 3（凭据视图、有效数、撤销都认登录签发的） |
| `hub/src/principals/trial.ts` | 1 只定 `start` 的凭据编号参数和错误码 → 3（核对编号的归属和有效，在登记表队列里建试单、绑定凭据）→ 4（四步认接手；领取时核对凭据） |
| `hub/src/inbox/reactor.ts`、`hub/src/reports/daily.ts`、`core/src/reports/daily.ts` | 5 独占 |
| `hub/src/ui/app.tsx` | 1（`connect` 参数）→ 5（没来取的文字）；6 只加一行挂接入页和出错页 |
| `hub/src/ui/task-routes.tsx` | 5 独占（没来取的文字） |
| `hub/src/ui/task-actions-view.tsx` | 4 独占（"它们共用这次领取"改成新领取会让旧的停手） |
| `hub/src/app.ts` | 1（专用地址的占位、`connect` 参数）→ 3（登录接口、专用地址）；网页路由挂在 `ui/app.tsx`，6 不碰这个文件 |
| `hub/src/connect/types.ts` 的出错原因表 | 1 定死；3 只跳到表里的原因，6 画页 |
| `hub/test/connect-fake.ts` | 1 写准行为 → 3 加一份假实现和真实现都要过的约定测试 |
| `hub/src/server/run.ts` | 3（建 `ConnectService`、交给接口和网页、停机时落盘）→ 5（读叫过的记录；启动时先扫到期再看有没有活；停机清定时） |
| `hub/test/agent-text-size.test.ts` | 3（只加 `INSTRUCTIONS_MAX`）→ 4（其余登记和上限） |
| `hub/test/` 里的守卫和登记：`guard-table`、`guard-table-data`、`guard-cells`、`role-visibility-guard`、`route-registry`、`external-exit-guard`、`sample-access`、`endpoint-envelope`，和核对接口清单的 `ledger-protocol` 测试 | 1 定好期望，3、4 换成真实结果 |
| 断言 `claimed` 或"再领返回原编号"的现有测试：`cli/test/{delivery-cli,mcp-entry-parity,mcp-role,roles-e2e}`、`hub/test/{roles-e2e,delivery-expiry,delivery-handoff,delivery-role-claim,delivery-role-recheck,delivery-submit,role-trial,ui-handoff}`、`scripts/{bot-access-e2e,demo-bot}` | 4 独占。连着领多张的用例给角色设 `max_active`，不放宽断言 |
| `hub/test/ui-pages.ts` | 6 独占 |

## 1. 公共接口

改：`core/src/ledger/{protocol,events,common,task,delivery}.ts`、`hub/src/ledger/store.ts`（只加拒绝）、`core/src/principals/{types,load,file,write,wake}.ts`、`hub/src/app.ts`、守卫期望、`docs/hub-auth.md` 的表。新建：`hub/src/connect/types.ts`、`hub/test/connect-fake.ts`。接口照 design"接口"一节逐字写。

- [x] 1.1 按 design 加 `mcp-connect`、`mcp-connect-stream`、`tasks-claim-next` 三行接口、`claimNextRequest`、`roleClaimData` 和四个错误码。还没做的先诚实地拒绝：专用地址一律 404 `connect_address_invalid`；`claim-next` 返回 `not_claimable`，工具先不指过去。
- [x] 1.2 加事件 `task.reclaimed`，`task.blocked`、`task.failed` 的可选 `report: { key, digest }`，`task.pickup_overdue` 的可选 `claim_id`，`task.unblocked`、`task.returned`、`task.handed_off` 的可选 `await_pickup: { role, minutes }`；`trialMark` 的可选 `credential_id`；`CLAIM_END_REASONS` 加 `reclaimed`。`wake_plan` 和它的校验一个字不动。账本收到新事件或新字段先整批拒绝，由第 2 块打开。
- [x] 1.3 角色文件加 `max_active`、`wake.headers`、`wake.body`：检查规则按 D13、D15；改别的字段时原样保留；没写的不补写进文件。
- [x] 1.4 写 `connect/types.ts`（`ConnectService` 和全部视图类型）和它的假实现 `connect-fake.ts`：等人来接、浏览器申请、没输对和输对后的核对码申请、重新登录、换平台、拒绝、已接好、登录被重复使用、过期各一份数据。
- [x] 1.5 跑 `schemas:gen`，更新 `docs/hub-auth.md` 的表和守卫期望。

- [x] 1.6 按审查补上：断开全部、每份登录自己的试单编号、按凭据开试单的签名（给了编号先答 `not_found`）、输核对码改成异步、说明没生成出来时必带任务编号、密钥类请求头只收引用、报错不带名字、混合编码、存不住的名字；假实现按 D5、D7 改成真的一次性兑换。

验：旧角色文件读写前后逐字节相同；非法的上限、请求头、样板各一例被拒；守卫表认得三条新接口；没有一条生产路径写出新事件。

## 2. 账本

改：`hub/src/ledger/{schema,apply,store,observation-checks}.ts`、`core/src/principals/trial.ts` 的 `trialResult`、属性测试的生成器。新建：`hub/src/delivery/queue.ts`。

```ts
slots(role): { used: number; max: number | null }   // 角色文件读不出时 max 为 null
waiting(role): WaitingItem[]          // 类型见 design，按 D13 的次序
held(role): HeldItem[]                // 正在做、看得见的，不截取；slots.used 含看不见的，held 不含
```

- [x] 2.1 `task.reclaimed` 的校验和投影（D11）；`task_claims` 的约束升级标记改认 `'reclaimed'`。升级不另做备份：只重建能从事件推出来的表，事件不动，安装说明的升级步骤先复制整个数据目录。
- [x] 2.2 投影列 `tasks.await_pickup_seq`（D12）和表 `claim_reports`（D14）；旧账本启动时补建并重放。
- [x] 2.3 `await_pickup` 和带 `claim_id` 的 `task.pickup_overdue` 的校验（task-ledger"等它来取""没来取的提醒怎么核对"）；持有人用旧号上报时，同一批里先恢复计时再处理上报。带 `credential_id` 的试单只接受那份凭据的领取和接手。
- [x] 2.4 `queue.ts`：名额和待办次序只在这里算，权限过滤用现有的可见性函数，不另写一份；先筛再计数。
- [x] 2.5 属性测试加入接手、待取、旧号续报、重发号：随机序列删掉投影重建，逐行相同。

验：task-ledger、task-handoff 的场景；用升级前的真实结构夹具启动，原有事件逐条不变、旧任务能接手，含"回答后剩余时间用完而到期"的旧账本重放成功、到期时间不变；`waiting` 的次序与名额各有一张逐行对照表。

## 3. 登录后端

新建：`hub/src/connect/{store,cimd,oauth-routes,service,index}.ts`、`hub/src/mcp-entry/modern.ts`。改：`hub/src/server/{tokens,auth,run}.ts`、`hub/src/mcp-entry/{route,origin}.ts`、`hub/src/app.ts`、`core/src/ledger/redact.ts`、`packages/mcp/src/{server,http}.ts`、`hub/src/principals/{service,trial}.ts`。对页面只露出 `ConnectService`，对令牌登记表只加"加新撤旧一次写成""这份还在不在"两个函数。登记表的写入队列不能嵌套：在队列里要建角色或试单时，用不再排队的内部函数。

- [x] 3.1 `store.ts`：`state/role-logins.json` 的严格模式、原子写、0600、数量上限和清理。改地址、申请、授权码、凭据的动作全排在登记表的写入队列里；地址一变，它上面其他没走完的当场删掉（D1）。
- [x] 3.2 `cimd.ts`：可用判断、取文档、核对并固定解析结果（D4）。解析和连接都可注入，测试不连外网。
- [x] 3.3 `oauth-routes.ts`（开不了头的一律跳到 `connectProblemPath` 的一种原因）：D2 的六个接口、`Host` 与 `Origin` 检查、授权码和回跳地址（D5，拒绝停在本站）、核对码（D6，没输对前不露出申请）、续期轮换与重复使用作废（D7，令牌自带这份登录的随机串，不存用过的）。
- [x] 3.4 `service.ts`：`ConnectService`，含 `disconnectAll`（同一次排队里撤销登录的和手填的、清掉没走完的，没有凭据也照清）和 `LoginView.trial_run_id`；`TrialService.start` 收凭据编号；批准建角色；换令牌按 D7 的四步写，试单绑定这份凭据、在发令牌之前建好（D8、D17）。
- [x] 3.5 专用地址认证：401 带登录提示，令牌只在自己的地址有效，进程内转发的标记外面伪造不了；`/v1/mcp` 的 401 不变。
- [x] 3.6 新版协议三个方法和头部核对；旧版 `initialize` 加服务说明（D10）。本机连接同样带说明。
- [x] 3.7 `rda_`、`rdr_` 加进日志遮蔽；授权码、设备码、核对码、令牌不进日志。
- [x] 3.8 列出、有效凭据数、撤销用同一个判断认登录签发的凭据；文件位置为空，不拼路径、不去删文件。`raindown role show` 和两个撤销命令都照此显示。

验：
- 用开发包自带的登录客户端走通四种组合：（元数据文档、动态登记）×（新版、旧版）；核对码用自写客户端走通。
- D9 表每一行至少一个反例测试，合并请求里逐行对照。
- 假解析依次给出回环、内网、链路本地、`198.18/15`、IPv6 内网、IPv4 映射地址、公私混合、第二次解析变成内网：都没有连出去。
- 续期 150 次后再用第 1 次的续期令牌，整份作废，下一次调用 401；随便编的令牌不影响凭据；别的客户端、别的地址拿来续期被拒。
- 重新登录时分别在"令牌表写完""试单建好""登记表写完"之后强行停掉中枢再启动：前两种旧的照用、新的用不了，第三种反过来；有效数、列表、实际调用三者一致。
- 同一地址开两张申请同时批准，20 轮：每轮恰好一个成功，没有多出角色。批准后、换令牌前断开或删角色，换令牌被拒。
- 已经换过的授权码，中枢重启后再用，换出的凭据作废。
- 拒绝不自动跳；回跳地址带用户信息、片段、重复的 `code` 等参数，登记和使用时都被拒。
- 撤销后的下一次调用是 401；重启后没撤销的照常可用。
- 本机的 Claude Code 和 Codex 各在临时配置目录里真实登录一次，记录版本。

## 4. 领取与上报

改：`core/src/ledger/{delivery,worker-report}.ts`、`core/src/principals/visibility.ts`、`core/src/ops/{delivery,report,binding}.ts`、`hub/src/ledger/tasks.ts`、`hub/src/delivery/{service,routes}.ts`、`core/src/principals/{brief,brief-layout,role-events}.ts`、`hub/src/principals/trial.ts`、`hub/src/ui/task-actions-view.tsx`、字数测试和夹具。只用第 2 块的 `slots`、`waiting`，不自己查名额。

- [x] 4.1 `claim-next`：选单、查名额、换号在同一次同步写入里做完（D13）；`task_claim` 的编号改成可选，两种用法都返回 `roleClaimData`。网络入口的工具路由期望表同步登记。登录凭据做通试单前只给它的试单。
- [x] 4.2 带编号的接手、`awaiting_owner`、`claim_limit`、卡住后接着做先查名额（D11）；旧号的停手说明；接手得来的新号只在领取返回里出现，任务详情和历史都不写。
- [x] 4.3 三种上报的重发号，次序照 D14：可见、资格、领取、到期、结束原因、查键、状态；交结果的回执带 `remaining`。
- [x] 4.4 回答、退回、转给角色时由中枢写 `await_pickup`，请求里夹带就拒绝；从平台读来的答复不写。用旧号续报时先恢复计时，不查名额（D12）。
- [x] 4.5 试单按最后一次领取判四步（判定函数第 2 块已改好，这里接页面和说明）；绑定了凭据的试单只有那份凭据领得到、接得了；试单不占名额。
- [x] 4.6 工具说明改短、改准；按 D18 改上限：清单 3300、普通任务 2150、带 30 条笔记 3100、服务说明 200。登记的数字填实测值。

验：
- 20 个并发抢最后一张、抢最后一个名额，各 100 轮：每轮恰好一个得到，名额从不超。
- 每种上报带同一个号重放 100 次，账本只多一条，每次返回相同；同号换内容是 `submission_conflict`。
- 旧会话带旧号提问、报卡住、报失败、交结果，全部被拒且账本不变；旧会话读任务详情和历史，也找不到新号。
- 旧 bot 走完一张任务：不带重发号，领取 → 提问 → 回答 → 不重新领取，用原编号交结果。分两组：名额空着；期间另一张任务占满名额。都一次成功，编号不变。
- 带键提问后，分别在被接手、失去项目、到期、试单结束之后用原键重发：依次 `claim_inactive`、`not_found`、`claim_inactive`、`not_found`，不带出原结果。
- 一张看不见的任务占着名额时，`held`、`remaining`、`claim_limit` 里都没有它，数目也不含它。

## 5. 通知与补发

改：`core/src/principals/{wake,wake-result}.ts`、`core/src/ledger/stage.ts`、`core/src/ops/roles.ts`、`hub/src/wake/{sender,http,service}.ts`、`hub/src/net/direct.ts`、`hub/src/delivery/{pickup-overdue,expiry}.ts`、`hub/src/inbox/reactor.ts`、两处 `reports/daily.ts`、`hub/src/ui/{app,task-routes}.tsx`、`hub/src/server/run.ts`。新建：`hub/src/wake/state.ts`（读写 `state/wake-state.json`）。

- [x] 5.1 填正文和取请求头（D15）；没设置的角色发出的请求逐字节不变。
- [x] 5.2 `net/direct.ts` 把请求有没有发出去告诉调用方（是否触发过 `finish`），发送结果据此分三类。
- [x] 5.3 `wake/state.ts` 只存三样：叫过的轮次、每一轮累计等了多久、每个角色这次名额空出的时间（D16）。发之前先记，确定没收到、还要补的再取出来；写不进去只记日志，照发。
- [x] 5.4 补发、期间来了新事另算一次通知、名额满了不发、名额空出 60 秒后再查；启动时先扫到期和没来取，再查一次。定时只在内存，停机时清掉。
- [x] 5.5 没来取：清扫里加待取的任务，时限只算名额有空的时间，占满时停表；复查和补发先做完再提醒；只有这张任务这一轮被取走或旧号续报才停。收件箱三种标题和"要是已经在做就不用管"；补偿时"没人来领"的旧规则不碰它；任务页、看板、日报的文字一起改。
- [x] 5.6 命令行 `role add`、`role edit` 加 `--max-active`、请求头和正文样板，换地址后按 `wake_cleared` 提醒重填；密钥只从标准输入或文件读，每个新值存到密钥库里一个新位置，重新加载后再保存角色文件；保存失败时继续用旧位置旧值。请求头和正文样板同样过"不写成明文"的检查，同样只给本人看。

验：
- 假接收端依次为拒绝连接、断网后恢复、429、503：三分钟内补到，恰好一次成功；超时、连上再断、500、404：不补，且写明原因。Bun 和 Node 各跑一遍。
- 一个角色忙着，第二张不发；交了之后自动叫到并领到。
- 五张任务的通知分别是：回 200、回 404、超时、发送途中强行停掉、等补发；重启后只有最后一张再收到一次（算新通知），其余到时提醒本人。
- 升级前就在等的三张，升级后第一次启动零请求；删掉 `wake-state.json` 再启动也是零请求。
- 使用者连着回答两次（中间旧号又提问），每一轮恰好叫一次，前一轮等着的补发不发。
- 旧格式接收端的录制请求逐字节比对。
- 两个请求头各填一个密钥，收到的各是各的；换地址时保存失败，旧接收端收到旧密钥，新密钥哪里都没收到。
- 密钥不出现在角色文件、提交、日志、页面和诊断里。

## 6. 页面

新建：`hub/src/ui/{connect-routes,connect-views}.tsx`。改：`hub/src/ui/{role-routes,role-views,bot-list-views}.tsx`、`hub/src/ui/app.tsx`（一行）、`hub/test/ui-pages.ts`。动手前读 `docs/ui-design.md`，组件只从 `@raindown/ui` 取。批准页要有"页面自己再跳一次"和"批准后的中间页"，写法见 D5、D8。

| 地址 | 做什么 |
|---|---|
| `GET /ui/connect`、`POST /ui/connect` | 说明和"生成一段话" |
| `GET /ui/connect/:code` | 那段话、复制、等待、试一试的四步、手动填写的入口 |
| `GET /ui/connect/code`、`POST` 同地址 | 输入核对码 |
| `GET /ui/connect/header`、`POST` 同地址 | 填请求头接入：填名字和项目（带 `?role=` 时只确认）→ 只显示一次的地址和请求头 |
| `GET /ui/connect/requests/:id` | 批准页 |
| `POST /ui/connect/requests/:id/approve` | 批准，回中间页，再跳回客户端 |
| `POST /ui/connect/requests/:id/deny` | 拒绝，停在本站；要告诉对方时由使用者点链接 |
| `GET /ui/connect/problem/:reason` | 登录开不了头时的说明：`connect/types.ts` 原因表里的五种各一句发生了什么、接下来怎么做（重新生成一段话、重试、手动填写）；不需要登录、不读会话、不显示登录状态，防嵌入的响应头与其他页相同；表外的一律 404 |

- [x] 6.1 对着 `connect-fake.ts` 做完上表的页面和每种出错页。
- [x] 6.2 角色页（换地址后按 `wake_cleared` 提醒重填请求头和正文）：登录签发的凭据列表与撤销、"断开全部"（`disconnectAll`）、每个连接看自己的 `trial_run_id`、重跑时带它的凭据编号、"重新接入"、还没连上的提示；同时几张；通知地址的请求头与正文；通知地址有问题时的提示。
- [x] 6.3 原来的接入向导改成"手动填写"，从接入页进。
- [x] 6.4 界面文字先自己写一版，再请文案顾问改，对照功能核实后采纳。
- [x] 6.5 换成真实的 `ConnectService`，新地址进 `route-registry.test.ts`；网页上填的通知地址和密钥走 `withWakeSecrets`，`secret` 只用来取主机名；地址有没有问题用 `wakeAddressProblem`；命令行和体检的文字也统一叫"通知""试一试"。用真后端从头走一遍在 `connect-web-e2e.test.ts`。
- [x] 6.6 两个主按钮；"叫醒""试单"在网页和提醒里统一叫"通知""试一试"，加检查；网页上填的通知地址存进密钥库，只显示主机名。
- [x] 6.7 页面审查的修改：接入页写明现在没有连上（`awaiting_login`）；重复批准写已经批准过了（`approved`）；换地址时没改过的正文不带过去；重新接入、删了角色之后的说法。网页测试一律用 `browser-form.ts` 照页面上的表单提交，由 `ui-forms.test.ts` 检查；走查脚本加 `--connect`，用真的登录后端。
- [x] 6.8 填请求头接入（`connect-header-views.tsx`）：接入页和那段话页加入口，手动填写排在最后；字段与批准页共用 `bot-fields.tsx`；签发走 `PrincipalService`，试单一律绑定新凭据，没开成的在角色页这份凭据那一行补开；来源记在登记表的 `trial_first`（D17）。`connect-header.test.ts` 从页面表单走到只带固定请求头的客户端做完试一试、撤销后 401；重复提交、只给本人、出错归位、已有角色、中途失败各有测试；新地址进 `route-registry.test.ts`，七种页面样子进走查。

验：`bun run ui:build` 后用 `bun scripts/ui-walk.ts` 走查每一页，看手机与桌面、深浅色的截图；不开脚本时能完成批准；没输对核对码之前，任何页面的源码里都没有核对码和申请编号；拒绝后没有自动离开本站；取不到工具身份的说明文字是"请重试，仍然失败可以手动填写"，没有承诺会换方式；跨站提交、被别的页面嵌入、重复提交都被拒；从别的网站点进来、没登录时点进来，登录后都回到同一张批准页；页面上没有任何令牌。

## 7. 收口与验收

- [x] 7.1 文档：`docs/agent-access.md`（接入先讲登录，手填放后面；各平台通知怎么填）、`docs/hub-auth.md`、`docs/roles.md`、`docs/delivery-tasks.md`、`docs/private-network.md`、`docs/prd.md`。按改动前的说法全仓搜一遍："重复领取返回原编号""它们共用这次领取""恰好三个字段""不补发""没有登录""凭据都有文件""没人来领"（要不要带上没来取）等旧说法都改掉。写明本机登录地址不是 https 这项例外（D2）。写明挡不住什么（D9 末尾）和退回旧版要用升级步骤先复制的那份数据目录。
- [x] 7.2 不开模型的端到端测试 `scripts/bot-connect-e2e.test.ts`：生成地址 → 登录 → 批准 → 自动试单 → 收到通知 → 不带编号领 → 提问 → 回答 → 再领得到新号 → 交结果 → 撤销后被拒；中途重启一次中枢。同一个脚本里再走两段：
  - **换平台时旧连接还在**：旧连接在用、名额已满、还有两张真实任务在等，角色接到新平台。旧连接不带编号领、带试单编号领，都得不到新连接的试单；新连接第一次就得到，做通之前没有拿到真实任务，做通之后才拿到。
  - **旧 bot 照常**：用手填的凭据和旧的调用方式（先看清单、带编号领、不带重发号、看到回答后不重新领取）走完一张任务，期间提醒出现过也会自动关闭。
- [x] 7.3 真实平台验收，用临时的中枢和 `demo-bot`，至少 3 种平台各接一次、各完成一张任务，其中至少一种不是命令行工具。记录点击次数（不超过 3 次）、从复制到"接好了"的时间（不超过 3 分钟）、用的哪种登记方式。结果：四种都接上并各完成一张任务，都是 3 下；Claude Code、Codex 在 3 分钟内，Antigravity 超过 3 分钟，Orca 里的 bot 第一次约 4 分钟。
- [x] 7.4 在开着代理软件和没开的电脑状态下各登录一次。“没开”是让临时中枢改查公共域名服务模拟的，没有动系统设置。
- [x] 7.5 核对码：找得到需要它的平台就真实走一遍；找不到就在验收记录和 `docs/agent-access.md` 里如实写"只用测试客户端验过"。四种都用不到，按后一种写。
- [x] 7.6 用量：两种模型各跑五张普通任务，按服务商账单里的输入量与现在的做法对比，记下来。用的是工具自己报的输入量，不是账单。
- [ ] 7.7 部署后核实：旧凭据、`/v1/mcp`、本机连接、没改过设置的通知各实际用一次，都照常；再归档本变更。
