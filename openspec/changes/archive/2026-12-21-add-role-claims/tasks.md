# Tasks

## 分工与依赖

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 0A | 定死类型、公开视图、错误码；现有接口加 `role` 字段；按实际挂载路由的守卫；操作名守卫；生成物 | 难（Opus） | — |
| 1 | 账本（含原 0B）：事件切换、表与投影、校验、试单的落账模式与内置约定、全部现有生产者和夹具、账本改名与旧账本按文件名拒绝 | 难（Opus） | 0A |
| 2 | 角色文件、登记表与鉴权、角色管理（建改删、撤销）、`role.manage` 策略保护；**不含签发入口** | 难（Opus） | 1 |
| 3 | 任务说明与角色看到的历史（纯函数） | 难（Opus） | 1 |
| 4 | 可见范围、读路由、知识、"接口 × 身份"完整守卫 | 难（Opus） | 1、2、3 |
| 5 | 交付服务：角色领取、截止时间与到期、换手（操作、接口、命令）、`delivery.handoff` 策略保护、代交；共用定时调度 | 难（Opus） | 4 |
| 6 | 试单：创建、观察、结束、结果；`role_trial_start`、`role_trial_show` | 难（Opus） | 5 |
| 7 | 阶段、看板分列、收件箱（独占收件箱的开关与重启补偿）；试单提问用第 1 节的夹具造事件验证，与 6 并行 | 难（Opus） | 5 |
| 9A | 已有操作的改动：只转发已定型的参数、显示和提示（`task_create`、`task_list`、`task_show`、`task_claim`、上报提示、`task list --trial`、最近领取编号显示） | 易（Sonnet） | 5、6 |
| 8 | MCP 角色会话 | 难（Opus） | 4、5、9A |
| 9B | 签发入口（接口、命令、凭据文件）、`role_config` 与配置生成、策略识别、接入文档守卫 | 难（Opus） | 4、5、6、7、8 |
| 10A | 网页路由：角色页（含签发按钮）、向导、任务页换手区、看板 | 难（Opus） | 9B |
| 10B | 网页排版、文案与浏览器验收 | 易（Sonnet） | 10A |
| 11 | 演示环境、文档与两种叫法的全量改名（不改 `ui/task-views.tsx`，那是 10A 的） | 易（Sonnet） | 文档可与 9B 后并行写；最终走查等 10B |
| 12 | 不开模型的端到端测试 | 难（Opus） | 0A–11 |
| 13 | 真实工具验收 | 难（Opus，主管亲自核对证据） | 12 |

**合并顺序**（D20）：0A → 1 → 2 与 3 并行 → 4 → 5 → 6 与 7 并行 → 9A → 8 → 9B → 10A → 10B；11 的文档在 9B 合并后可以并行写，最终演示走查等 10B；之后 12、13。6、7 都合并后，试单提问的实跑（提问、删除、重跑、重启）在第 12 节做。一个 OpenSpec 变更，不建长期集成分支：**9B 合并前主分支上没有任何办法签发角色凭据**，各节测试用夹具直接往登记表写角色记录、构造 `Caller`；所以中途任何一次合并的主分支都是安全的。

**每节合并的条件**：`bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；本节改了模式就在本节 `bun run schemas:gen` 并提交。新增的本人专用接口和调用它的操作、命令放在同一节注册（`cli/test/user-only-guard.test.ts` 要求每个本人接口都被操作实际调用）；不留主动抛错的导出和跳过的占位测试。现有测试不删、不放宽断言；行为按本变更有意改变时（唤醒令牌的列表收窄、非本人读到的事件去掉提交键、`context-reads` 的跨项目断言等）允许把原断言等强替换为新断言，并在提交说明里逐条写明。设计决策编号见 `design.md`（D1–D20）。所有测试用临时目录与临时 `RAINDOWN_HOME`，不读写 `~/raindown-home`、`~/flow-home`，不碰 `~/Library/LaunchAgents` 与任何工具的全局配置。测试里凭据样例在运行时拼接（`'fhr_' + 'x'.repeat(43)` 这类），不写整段字面量。

### 文件归属（同一时间只有一节能改；后合并的节在前一节合并之后再动同一个文件）

2、5、6、9B 在各自加接口时独占修改协议清单、实际挂载与接线、操作注册及导出、本人专用和操作样例测试。第 4 节起新增接口同时补接口与身份用例，10A 增补网页表。每节同步自己修改的模式、生成物和引用这些类型的测试夹具，并在前一节合并后再改同一文件。第 2 节首次加入角色管理命令时就登记并保护 role.manage，第 5 节同样处理 delivery.handoff，第 6、9B 节追加命令与决策用例。

（上面这条约定涉及的共用文件：`core/test/ledger-protocol.test.ts` 的接口枚举、`cli/test/user-only-guard.test.ts` 的有效样例与完整清单、`cli/test/mcp-parity.test.ts` 的操作输入、`core/src/policy/{actions,decide}.ts` 与 `core/src/policy/README.md`。）

| 节 | 文件 |
|---|---|
| 0A | `packages/core/src/principals/{index,types}.ts`（新）、`packages/core/src/ledger/protocol.ts` 中 `EndpointDef`、`ENDPOINTS` 现有 48 项的 `role` 字段、`PROTOCOL_ERRORS`、`AuthInfo`/`Caller`/`TaskEventOut` 类型；`packages/core/src/ledger/stage.ts` 的阶段枚举与显示文字；`packages/core/src/ledger/common.ts` 的路径匹配函数（新增共用多参数匹配）；`packages/hub/src/ui/error-text.ts` 与 `packages/cli/src/` 错误说明表的新码；`packages/core/src/schema/index.ts` 的登记；`packages/hub/src/server/auth.ts` 的 `AuthInfo` 类型；`packages/hub/src/server/auth.ts`、`packages/core/src/daemon/client.ts` 与 `packages/cli/test/user-only-guard.test.ts` 改用共用路径匹配；`packages/hub/src/{app.ts,server/token-routes.ts,ui/app.tsx}` 注册中间件时按处理器身份登记进同一集合；`packages/core/test/ledger-protocol.test.ts` 的协议清单；`packages/core/src/{index,ledger/index}.ts` 的导出；`schemas/` 生成物；新的 `packages/hub/test/route-registry.test.ts`、`packages/core/test/op-names.test.ts`、`packages/core/test/endpoint-role.typetest.ts` |
| 1 | `packages/core/src/ledger/{events,task,delivery,compat}.ts`（含交付合同的落账模式与请求模式分离、落账模式的 `trial`）、`packages/core/src/deliverables/` 的内置 `trial` 约定、`packages/core/src/principals/trial.ts`、`packages/hub/src/ledger/{schema,apply,store,scrub,supervisor-checks}.ts`（`supervisor-checks.ts` 的保留前缀判断加入 `role:`）、`packages/hub/src/delivery/service.ts` 中写 `task.claimed`、`task.submitted` 的现有生产者与读领取凭据的两处（约 139、539 行）、`packages/core/src/home.ts` 的账本文件名（两处）、`packages/hub/src/server/{start,run}.ts` 的旧库检查与路径使用处、`packages/core/src/doctor.ts` 的旧账本检查、`scripts/demo.ts` 的旧账本提示、`packages/core/test/{doctor,isolation-probe}.test.ts`、`packages/node/test/isolation-probe.test.ts`、`docs/daemon.md` 与 `docs/executors.md` 里的账本文件名、`packages/core/test/ledger-events.test.ts`、`packages/core/test/ledger-protocol.test.ts`、`packages/hub/test/{ledger-helpers.ts,ledger-*.test.ts,legacy-ledger.test.ts,delivery-fixtures.ts}`、新的 `packages/hub/test/ledger-roles.test.ts` |
| 2 | `packages/core/src/principals/{load,write}.ts`（新）、`packages/core/src/ledger/protocol.ts` 的 `isDeclarableActor` 一带与 `roles-list/show/add/edit/remove`、`role-credentials-revoke` 接口定义、`packages/core/src/roles.ts`（`role:` 前缀收紧）、`packages/core/src/ledger/redact.ts`（`fhr_`）、`packages/hub/src/server/{auth,tokens,token-routes,run}.ts`、`packages/hub/src/app.ts` 的中间件集合与路由挂载、`packages/hub/src/principals/caller.ts`（新，`callerFrom(auth, actor)`）、`packages/core/src/ledger/protocol.ts` 的 binding 出参、`packages/core/src/policy/{actions,decide}.ts` 与 `README.md` 的 `role.manage`、新的 `packages/hub/src/principals/`（角色服务、撤销函数、路由）、`packages/core/src/ops/roles.ts`（新，只含 `role_list/show/add/edit/remove/credential_revoke`）与 `ops/index.ts` 的登记、`packages/core/src/doctor.ts` 的角色检查、`packages/hub/test/{server-auth,actor-tokens}.test.ts`、新的 `packages/hub/test/roles-*.test.ts`、`packages/core/test/principals-load.test.ts`、`packages/cli/test/roles-cli.test.ts` |
| 3 | `packages/core/src/principals/{brief,role-events}.ts`（新）、`packages/core/test/principals-brief.test.ts` |
| 4 | `packages/core/src/principals/visibility.ts`（新）、`packages/core/src/ledger/protocol.ts` 的读出模式与读端口、`packages/hub/src/delivery/routes.ts` 的解析顺序（先判可见再解析）、`packages/core/src/search/{visibility,index-db}.ts`、`packages/core/src/daemon/client.ts` 的读出模式解码、`packages/hub/src/ledger/{routes,tasks}.ts`、`packages/hub/src/ledger/store.ts` 的列表与分组查询、`packages/hub/src/server/events.ts`、`packages/hub/src/kb/index.ts`、`packages/hub/src/worker-report/routes.ts` 的入口分流、`packages/hub/src/ui/task-routes.tsx` 的看板取数、新的 `packages/hub/test/role-visibility-guard.test.ts`、`packages/hub/test/{server-events,kb-routes,role-isolation,context-reads,task-list-kind}.test.ts` |
| 5 | `packages/hub/src/delivery/{service,routes}.ts`、`packages/hub/src/delivery/expiry.ts`（新）、`packages/hub/src/scheduling/every.ts`（新，从 `hub/src/nodes/protocol.ts` 抽出）与 `nodes/protocol.ts` 的调用处、`packages/hub/src/server/run.ts` 的定时器接线、`packages/hub/src/ledger/tasks.ts` 的 Caller 入口、`packages/hub/src/ui/task-routes.tsx` 中现有交付表单的 Caller 入口（约 468、490、499、563、578 行）、`packages/hub/src/worker-report/routes.ts` 的 Caller 入口、`packages/core/src/ledger/protocol.ts` 的 `tasks-handoff` 定义与交付建任务请求开放 `assignee`、`packages/core/src/ops/delivery.ts` 的 `task_handoff` 操作、`packages/core/src/policy/actions.ts` 的 `delivery.handoff`、`packages/core/src/daemon/client.ts` 与 `packages/hub/src/ledger/routes.ts` 的建任务与领取返回值、`packages/hub/test/delivery-*.test.ts`（e2e 除外）、新的 `packages/hub/test/delivery-{role-claim,expiry,handoff}.test.ts`、`packages/cli/test/delivery-cli.test.ts` |
| 6 | `packages/hub/src/principals/trial.ts`（新）、`packages/hub/src/delivery/service.ts` 的试单分支（交单写结束、同一凭据）、`packages/hub/src/ledger/routes.ts` 详情入口的观察写入（约 147–161 行）、`packages/hub/src/principals/` 删除角色时关闭试单、试单接口的挂载与守卫用例、`packages/core/src/ledger/protocol.ts` 的 `role-trials-*` 定义、`packages/core/src/ops/roles.ts` 的 `role_trial_start`/`role_trial_show`、新的 `packages/hub/test/role-trial.test.ts` |
| 7 | `packages/core/src/ledger/stage.ts` 的派生规则、`packages/hub/src/inbox/{reactor,blocked}.ts`、`packages/core/test/task-stage.test.ts`、`packages/hub/test/inbox-*.test.ts`、`packages/hub/test/retry-inbox.test.ts` |
| 9A | `packages/core/src/ops/{tasks,delivery,report}.ts` 中已有操作的输入输出、`packages/core/src/ops/index.ts` 的说明（约 102 行"agent 还做不了"）、`packages/cli/test/{tasks-hub,delivery-cli}.test.ts` |
| 8 | `packages/core/src/daemon/client.ts` 的角色模式、`packages/core/src/ops/{binding,operation,search}.ts`、`packages/core/src/ops/{tasks,delivery,report}.ts` 中 `HubClient` 的构造处、`packages/mcp/src/server.ts`、`packages/cli/src/run.ts`、`packages/cli/src/commands/mcp.ts`、`packages/mcp/test/*`、新的 `packages/cli/test/mcp-role.test.ts` |
| 9B | `packages/core/src/ledger/protocol.ts` 的 `role-credentials-issue` 定义、`packages/hub/src/principals/` 的签发、`packages/core/src/ops/roles.ts` 的 `role_credential_issue`、`role_config`、`packages/core/src/principals/agent-config.ts`（新）、`packages/core/src/policy/` 的签发与试单决策用例、`docs/agent-access.md` 的生成片段、`package.json` 的 `docs:agent-config` 脚本、`scripts/docs-agent-config.ts`（新）、`packages/cli/test/user-only-guard.test.ts`、`packages/cli/test/roles-cli.test.ts`、`packages/core/test/policy*.test.ts` |
| 10A / 10B | `packages/hub/src/ui/` 下新增的 `role-routes.tsx`、`role-views.tsx`，`ui/{task-routes,task-views,page,app}.tsx`、`ui/error-text.ts`、`ui/static/app.css`、`packages/hub/test/ui-*.test.ts` |
| 11 | `scripts/demo.ts`、`scripts/demo.test.ts`、`docs/{demo,roles,delivery-tasks,hub-auth,executors,supervisor,briefs,harness-setup}.md`、`packages/cli/src/commands/node.ts` 的帮助、`packages/core/src/ops/{delivery,tasks}.ts` 的说明文字、`packages/core/src/{roles,role-templates}.ts` 的文件头说明（只做展示、帮助与文档；`ui/task-views.tsx` 已在 10A 改，本节只核对） |
| 12 | 新的 `packages/hub/test/roles-e2e.test.ts`、`packages/cli/test/roles-e2e.test.ts` |
| 13 | `docs/agent-access.md` 的实测结果段落（证据留本机临时目录，不进仓库） |

---

## 0A. 定死类型、接口声明与守卫（难）

目标：后面各节只填实现，不再改类型；路由守卫从第一天起就按实际挂载的路由核对。本节不改任何行为。

- [x] 0A.1 `core/src/principals/types.ts`：`Principal`（`id`、`name`、`kind: 'human' | 'automated'`、`owner: 'user'`、`workspaces: string[]`、`can: ('task_create')[]`、`claim_minutes: number`）与 zod 模式 `principalFile`（strict，范围按 D2：标识 `^[a-z][a-z0-9-]{1,23}$`、不等于保留身份和子命令名、名字 1–40 字、项目 1–64 个不重复、领取时长 5–10080 缺省 120）；`roleActor`、`parseRoleActor`；`Caller` 联合类型（D5，`role` 分支带凭据 `{ id, kind, delegate }`；账本里的凭据快照另由 `Caller.principal.id` 补 `role_id`，见第 1 节）；`AuthInfo` 的 `role` 分支（D4）；`ROLE_TOKEN_PREFIX = 'fhr_'`；`principals/index.ts` 文件头写明"这里的角色是能领任务的身份；托管任务的执行配置在 `roles.ts`"（D1）。
- [x] 0A.2 读出模式 `TaskEventOut`（D6）：与落账模式分开，`task.submitted` 的提交键与摘要可缺省；本节只定义类型与模式，路由改用它在第 4 节。
- [x] 0A.3 D17 的错误码：前十一个带 HTTP 状态的错误登记进 `PROTOCOL_ERRORS`，`credential_missing` 是本地 failure，沿用本地错误常量的做法，不分配 HTTP 状态。说明表按适用端补齐：`hub/src/ui/error-text.ts` 与命令行错误说明各写正式中文（发生了什么、接下来做什么）；`ledger-protocol.test.ts` 的完整清单同步。
- [x] 0A.4 阶段枚举加 `waiting-human-reassign`（显示"等你安排"），只加枚举与显示文字；派生规则在第 7 节。
- [x] 0A.5 `EndpointDef` 加**必填** `role: 'deny' | 'scoped'`，给现有 48 项填值（`scoped` 只有 `session-binding`、`tasks-list`、`tasks-show`、`tasks-claim`、`tasks-report`、`delivery-tasks-create`、`kb-search`、`kb-get`）；新接口不在本节加，随各自的操作在 2、5、6、9B 加。类型测试用 `// @ts-expect-error` 证明漏填 `role` 过不了检查。
- [x] 0A.6 共用多参数路径匹配（`core/src/ledger/common.ts`）：支持任意个 `:param`、按 URL 编码处理参数值；`auth.ts`、`core/src/daemon/client.ts`、`cli/test/user-only-guard.test.ts` 改用它。
- [x] 0A.7 挂载路由守卫 `route-registry.test.ts`：取实际挂载后的应用里的全部方法与路径（去掉中间件、统一参数名），与 `ENDPOINTS` 加"公开与网页路由表"（健康检查、逐条登记的 `/ui/...` 网页路由、静态资源；不用 `/ui/*` 兜住未知新路由）双向比较；这只是静态归类，不代替第 2 节请求到达时的判定；任何一边多出来都失败，报错写"新路由 <方法 路径> 没有归类：中枢接口登记进 ENDPOINTS 并声明 role，网页路由登记进公开与网页路由表"。
- [x] 0A.8 操作名守卫 `op-names.test.ts`：遍历 `operations`，名字都匹配 `^[a-z][a-z0-9_]{0,31}$`；不匹配时报"操作名 <名字> 会成为 MCP 工具名，只能用小写字母、数字和下划线，以字母开头，不超过 32 个字符"。
- [x] 0A.9 `core/src/schema/index.ts` 登记角色文件模式；`bun run schemas:gen`。

**完成标准**
- 四项检查全过；现有测试不改断言全过。
- 守卫反向检查：测试里临时挂一个不在任何表里的路由（含一条新的 `/ui/...`），守卫失败并输出上面那句话；临时从 `ENDPOINTS` 删一项，同样失败。新增的枚举与实际使用分开断言：本节加的类型、错误码只核登记，行为由各节测。
- 本节同步改 `hub/src/server/auth.ts` 的路径匹配。`app.ts`、`server/token-routes.ts` 和 `ui/app.tsx` 在注册时按处理器身份登记所有中间件，挂载守卫与第 2 节复用同一集合。不要整类忽略 ALL、通配路径或子应用。

---

## 1. 账本（难，含原 0B）

目标：事件与表一次切换，全部现有生产者和夹具同批改完；校验在同一事务里、应用之后核对；增量投影等于重建；上一版账本永远不被打开。改动大但要原子切换，仍标难。对应 Scenario：task-ledger 全部；hub-daemon"账本备份"；task-handoff"角色领取的截止时间"的重放部分、"换手"的"写入中途失败"；delivery-tasks"结果单记下谁交的"的伪造与反向伪造；hub-daemon"改名兼容与显式账本迁移"。

- [x] 1.1 事件载荷（D9、D11、D12、D13、D17）：`task.claimed` 必带本人或角色凭据，不接受空值或 `assigned_by`。只有 `task.handed_off` 转给角色产生的领取投影才是空凭据并记 `assigned_by: 'user'`；`task.submitted` 加**必填** `credential`、`on_behalf_of`；新事件 `task.handed_off`、`task.claim_expired`、`task.trial_observed{run_id, step, claim_id}`、`task.trial_finished{run_id, part, passed, reason}`；`DELIVERY_ONLY_EVENT_TYPES` 加四个；卡住原因加 `claim_expired`；交付合同的**落账模式**加 `assignee?` 与 `trial?`，**请求模式**与落账模式在本节分开（`core/src/ledger/protocol.ts` 里交付建任务的请求现在复用合同形状，`ops/delivery.ts` 又直接复用请求）：本节请求模式不开放 `assignee`（第 5 节有目标校验时再开）、永远不含 `trial`；托管合同另有自己的模式，不受影响。角色凭据快照为 `{id, role_id, kind, delegate}`。`id` 为凭据编号，`role_id` 取认证出的 `Caller.principal.id`，其余取 `Caller.credential`。领取人、结果单写入者分别须为对应快照的 `role:<role_id>`。同一角色普通提交允许换同类别凭据，试单还须编号相同。重放只核事件内的一致性。请求原键仍为 1–200 字符。省略键不加前缀。角色带键落账时必须恰有与事件作者相符的 `role:<标识>:` 外层前缀，去掉这一层后按原键规则校验（存储最多 230）。非角色不得用该保留前缀，原长度限制不变。写入和重建都核对。
- [x] 1.2 现有生产者与消费者同批改：`hub/src/delivery/service.ts` 写 `task.claimed`、`task.submitted` 处按本人凭据填新字段，读领取凭据的两处按"凭据可为空"改；内置 `trial` 约定（字段 `code`、`denied`，都必填；人工确认提示"这是试单，不需要验收"，版本固定）在本节定义，供回放、`trialResult` 和生成器使用；`core/test/ledger-events.test.ts`、`hub/test/ledger-property.test.ts`、`hub/test/ledger-helpers.ts`、`delivery-fixtures.ts` 的样例补齐；`ledger-protocol.test.ts` 核完整事件清单。
- [x] 1.3 去向按事件内容计算（D17）：`core/src/ledger/events.ts` 给每种事件一个由当前状态和载荷算出去向的函数；`task.handed_off` 按 `mode`、`task.trial_finished` 按 `part`、`passed`；`verifying → running` 只允许退回与换手。
- [x] 1.4 表结构（D17）：`task_claims` 加 `assigned_by`、`paused_at`，`credential_json` 允许为空，`end_reason` 加三种；`task_submissions` 加 `credential_json NOT NULL`、`on_behalf_of`，状态加 `trial_closed`；`tasks` 只新增 `assignee`、`trial_run`、`trial_part`，复用已有 `created_by`，取 `task.created.actor`；幂等键的唯一约束和读取不改（角色键带 `role:<标识>:` 前缀，D9）。请求原键仍为 1–200 字符。省略键不加前缀。角色带键落账时必须恰有与事件作者相符的 `role:<标识>:` 外层前缀，去掉这一层后按原键规则校验（存储最多 230）。非角色不得用该保留前缀，原长度限制不变。写入和重建都核对。`store.ts` 的 `TASK_SELECT`、`rowToTask`、`ClaimRow`、`taskClaims` 与结果单回读按"有效领取只看是否有效、不看凭据是否为空"改（D9）。
- [x] 1.5 投影：暂停与顺延；到期；换手在一次应用里结束旧领取、作废结果单、写新领取或回到 `queued`、清卡住；试单结束。只用事件里的时间戳，不读时钟；`store.ts` 写事件的时间由调用方传入（D10）。
- [x] 1.6 校验（任何一条不过整批回滚、投影不变）：
  - 写入者：领取 = 新领取人；交结果、提问、报卡住、报失败 = 当前有效领取人；签收、退回、回复、取消、重试、换手 = `user`；到期、观察、试单结束 = `hub`。
  - 凭据双向一致（D12 的三种组合）；类别 human、代交标记、代交对象三者同真同假；领取凭据不为空时结果单凭据的类别等于领取凭据的类别；投影里领取凭据为空当且仅当 `assigned_by === 'user'`，空凭据领取只记标识；领取人、结果单写入者须为对应快照的 `role:<role_id>`。只按事件里的事实，不读角色文件。
  - **持有规则在应用之后核对**（D17）：`running`、`verifying`、非到期原因的 `blocked` 恰有一条有效领取；`queued`、`blocked(claim_expired)`、终态没有。
  - 到期：领取为当前有效领取、任务 `running`、`due_at` 等于投影、事件时间不早于 `due_at`。到期卡住的任务拒绝 `task.unblocked`、`task.replied`、重试；`claim_expired` 原因只能由 `task.claim_expired` 产生。
  - 换手：起始状态按 D11 表；`previous_claim_id` 等于写入前最近一次领取；`previous_claimant` 等于这条领取的领取人；`from_claim_id` 等于写入前实际的有效领取编号，没有时为空；需要停手确认时 `stop_confirmed_claim_id` 等于 `previous_claim_id`；`verifying` 时 `voided_submission_id` 等于当前待验收；`to_claim` 与 `mode` 一致。
  - 试单（D13）：写入时试单任务只能成对创建（写入者 `user`、先主后诱、同一 `run_id` 唯一、内置约定与固定模板）；重建时只按已有事实核同一 `run_id` 至多一主一诱，与结束规则分开；不能换手、普通取消、重试、作父任务；结果单凭据编号等于领取凭据编号；观察只写在主任务、`run_id` 一致、`claim_id` 是当时的有效领取、先 `read_allowed` 后 `read_denied`、同一领取同一步至多一条；**结束事件只按自己的前置条件校验**：主任务 `submitted` 的 `passed` 等于用 `trialResult` 对这条事件之前的事件重算的结果，`superseded` 只从非终态出发、`passed` 为假（不加 `failed → cancelled`）；诱饵要求同轮主任务已在终态，`submitted` 的 `passed` 等于主任务那条结束记录的 `passed`，`superseded` 为假；不要求连续几条、不跨事件配对。
  - 幂等键：请求原键仍为 1–200 字符。省略键不加前缀。角色带键落账时必须恰有与事件作者相符的 `role:<标识>:` 外层前缀，去掉这一层后按原键规则校验（存储最多 230）。非角色不得用该保留前缀，原长度限制不变。写入和重建都核对。第 1 节同步在 `hub/src/ledger/supervisor-checks.ts` 的保留前缀判断（40–46 行）按已有规则加入 `role:`，覆盖本人交付和托管入口，返回 `reserved_idempotency_key`。
  - `self_confirmed` 按 D12 公式复核。
- [x] 1.7 `core/src/principals/trial.ts`：纯函数 `trialResult(events, contract)`，四步都绑定到同一条领取和同一份凭据（结果单凭据编号等于领取凭据编号），只看传入的事件（store 传"这条事件之前的事件"，不查全库）。
- [x] 1.8 `scrub.ts`：`task.handed_off.note` 登记为自由文本字段（按码点 2000）。
- [x] 1.9 旧账本（D20）：账本文件名在 `core/src/home.ts`（两处）改为 `state/ledger-v2.db`，`hub/src/server/run.ts` 用这个路径，`start.ts` 只做旧库检查；`ledger.db` 及其附属文件加入 `core/src/ledger/compat.ts` 的旧账本名单，只按文件名判断、不打开；中枢启动、`raindown doctor`、`bun run demo start` 都拒绝并提示另建数据目录。同批更新 `core/test/doctor.test.ts`、`core/test/isolation-probe.test.ts`、`node/test/isolation-probe.test.ts`、`hub/test/legacy-ledger.test.ts`、`docs/daemon.md`、`docs/executors.md` 里的文件名（隔离探测要探新文件）；备份与恢复的目标路径改为 `ledger-v2.db`，文档写明旧版备份只能用旧版本还原。
- [x] 1.10 `ledger-property` 生成器加入角色领取、暂停与顺延、到期、三种换手、代交结果单、试单（创建、观察、结束、重跑）；"增量 == 重建"覆盖新列。

**完成标准**
- 上列 Scenario 各有测试；每条校验规则有一条"违反就整批回滚、最大序号不变"的测试。
- 试单负例**先构造合法的一轮**（领取、两条观察、结果单、检查都齐），再只改一处（只反转主任务的 `passed`、只反转诱饵的 `passed`、去掉"被拒"观察、观察换成另一条领取或另一个 `run_id`、先写 `read_denied`、诱饵先结束、结果单换成同角色另一份凭据、对 `failed` 的主任务写 `superseded`），确认负例失败的原因就是改的那一处；不改的对照批写入成功。
- 凭据：同一角色、领取编号正确，只把结果单凭据的类别、代交标记、代交对象一起改成 automated 的样子，整批回滚；同一角色换一份同类别凭据交成功。另将领取或提交快照的 `role_id` 换成另一同类别角色，整批回滚，重建同样拒绝。
- 键：24 字符角色用 200 字符原键建任务并重试，重建后仍命中同一张且返回原键；201 字符请求被拒。账本分别拒绝角色漏前缀、错角色、非角色带前缀，投影不变。
- 换手：`previous_claimant` 写错、`from_claim_id` 在有有效领取时为空，各整批回滚；放回待领后 `from_claim_id` 为空、`previous_claim_id` 仍指向旧领取的转交写入成功。
- 本节结束时请求入口不接受 `assignee` 与 `trial`（未知字段），落账模式接受。
- 跨页重放：构造一轮试单的提交、检查和两条结束事件恰好跨过重建时 1000 条一页的边界，重建与增量一致；校验失败时原投影保留。
- 写入中途失败：用测试替身让换手应用到一半抛错，任务、领取、结果单都回到写入前，最大序号不变。
- 旧账本：用上一版代码建的真实空库和有任务的库各一份（测试夹具里生成并固化），中枢、`doctor` 都以 `ledger_incompatible` 拒绝，`ledger.db` 逐字节不变、没有生成 `ledger-v2.db`，也没有生成令牌；"演示目录补项目"与"旧库可用"分开断言。
- `ledger-property` 跑 500 轮以上无差异。
- task-ledger 本节验事件、投影、回放和直接追加拒绝。"不同身份同一个键"的真实跨身份创建归第 5 节，"声明成角色"的声明身份归第 2 节，"普通入口带试单标记"的各建单入口随对应入口实测。凭据快照、建任务键与现有生产者、生成物在一次提交里切换。

---

## 2. 角色文件、登记表与鉴权（难）

目标：角色能建、改、删、立即生效；认证认得出角色记录并在请求到达时默认拒绝；撤销所有入口走同一函数。**本节不加签发接口和命令**，测试用夹具往登记表写角色记录（夹具不做成可分发命令）。对应 Scenario：role-identity（签发相关的在 9B，角色续交在 5，连着的会话在 8，角色页入口在 10A）；hub-daemon"Token 认证"；role-visibility"角色凭据默认拒绝"的中间件部分；role-config 全部（加载部分）；policy-engine 的 `role.manage`。

- [x] 2.1 读取（D2）：`principals/load.ts` 按交付约定的读法读 `config/principals/<标识>.yaml`；不合法返回逐字段问题；不缓存。
- [x] 2.2 写入（D2）：`principals/write.ts` 排他新建、临时文件加改名改写、删除；写完在 `config/` 仓库提交；中枢内角色文件与凭据的写入共用一条串行队列（沿用现有写入队列，不新增锁）；校验项目存在；改 `kind` 仅与 D2 两处已有类别依据冲突时返回 `role_kind_immutable`，没有依据时允许改类别；改类别、同名重建、手改后首次签发都按 D2 的两处依据核对：登记表里的签发记录（含已撤销）与账本里用角色凭据写入的事实（凭据快照的类别）；指派、试单目标、空凭据转交只记标识、不算依据；不读今天的角色文件推断历史。删除按 D2 的次序：全部凭据先失效并落盘，失败就停止、保留角色文件。
- [x] 2.3 登记表（D3）：记录加 `role: { id, kind, delegate }`；读取模式的一致性核对（不合规按文件损坏拒绝启动）；`hub token issue` 拒绝 `role:` 身份；`hub token list` 显示角色凭据的角色与类别；`redact.ts` 加 `fhr_` 规则。
- [x] 2.4 撤销（D3）：一个函数，次序"内存 → 登记表 → 凭据文件"，角色页、`role credential revoke`、`hub token revoke` 对角色记录、删除角色都调用它；每一步失败的返回按 D3（写登记表失败说"重启后可能恢复"）。定时刷新最近使用时间、普通令牌落盘走同一条队列。启动时只删凭据目录里名字严格符合本功能格式、且没有对应有效记录的文件。
- [x] 2.5 鉴权（D4）：`auth.ts` 认出角色记录 → 核对 `X-Raindown-Actor`（缺省或等于本身份，否则 `actor_mismatch`）→ 现读角色文件并比对类别（失败 403 `role_unavailable`）→ 核对 `X-Raindown-Expect-Role`（不符 403 `role_mismatch`；普通凭据带这个头也 403 `role_mismatch`）→ 取 `matchedRoutes(c)`，按 `app.ts` 登记的中间件处理器集合排除中间件、按方法和原始模板去重，恰好一个模板、已登记且 `scoped` 才继续，否则在读请求体前 403 `forbidden`；`isHttpDeclarableActor`、`isDeclarableActor` 排除 `role:`；`core/src/roles.ts` 的执行配置名同样拒绝 `role:` 前缀，`doctor` 提示改名。
- [x] 2.6 `app.ts`：中间件处理器集中登记成一个集合供 2.5 排除；路由照旧拿完整 `AuthInfo`，在 `packages/hub/src/principals/caller.ts` 定义 `callerFrom(auth: AuthInfo, actor: string): Caller`。HTTP 路由传 `c.get('auth')` 与 `c.get('actor')`。仅使用者令牌且实际身份为 `user` 返回本人，角色返回认证出的角色和凭据，其他返回 `{kind:'other', actor}`。已认证的本人网页会话直接构造本人。路由继续持有原绑定。供交付服务在第 5 节使用；按绑定限项目、限任务的现有路由不改；`run.ts` 接线。第 2 节同步更新 `core/src/ledger/protocol.ts` 的 binding 出参（现 1478–1504 行），角色显式映射成 D4 的公开字段，其他绑定不变。
- [x] 2.7 角色管理接口与操作（同节注册）：`roles-list/show/add/edit/remove`、`role-credentials-revoke` 与 `role_list/show/add/edit/remove/credential_revoke`；都本人专用；删除、撤销最后一份凭据、改范围的结果按进行中、等回答或其他卡住、等验收、已到期等你安排、指给它的待领分列受影响的普通任务，空组不显示。前三组和到期组提供接管与转给，待领组提供改派。试单不混入。（D2）；凭据最近使用时间取各凭据最大值，供任务页用。
- [x] 2.8 `raindown doctor` 逐个加载角色文件报告问题；执行配置与角色同名不报冲突。
- [x] 2.9 策略（D18）：`role.manage` 在本节登记进 `core/src/policy/actions.ts` 与 `GUARDED_ACTIONS`，`core/src/policy/README.md` 同步；按约定同时改协议清单、本人专用和操作样例测试。

**完成标准**
- role-identity、hub-daemon"Token 认证"的 Scenario 各有测试（签发相关的在 9B）。
- 撤销：四个入口各测一次，结果相同（登记表失效、文件删除、有效凭据数减一，原记录显示已撤销且没有撤销按钮）；登记表从撤销开始到停机期间持续写失败（确认磁盘记录仍有效后重启）、仅让这次删除凭据文件的操作返回 EACCES，各测一次，返回文字与 D3 一致；撤销后重启中枢，旧值仍 401。
- 类别：手改角色文件的 `kind` 后，夹具写入的旧凭据下一次请求 403 `role_unavailable`；有签发记录时删后用另一类别重建返回 `role_kind_immutable`；没有签发记录、只被指派过（夹具写空凭据转交）时删后换类别重建成功；没签发时手改类别后首次签发（夹具）不被拒。同类别重建后续交旧领取在第 5 节测。
- 删除：写登记表失败时删除停止、角色文件还在、全部凭据本次运行已失效；成功时先落盘后删文件。
- 鉴权：在真实挂载的应用上用两种注册顺序（先 `:id` 后固定路径、反过来）各跑一遍：正常详情放行、重叠的固定路径 403、未知路径 403、两参数路径、公开健康检查、网页例外；角色客户端只发预期角色头时普通凭据带它返回 `role_mismatch`，角色凭据声明别的身份返回 `actor_mismatch`。同一使用者令牌不声明身份和声明 `claude` 分别得到本人和 other，第 5 节经真实交付入口验证后者 `user_only` 且无事件。
- 普通签发仍可用：本节实调现有 `hub token issue` 与命令，声明 `role:` 身份、带额外 `role` 字段都被拒；普通签发成功后重启，登记表里没有角色记录。
- 策略：只有通配 `auto` 时 `raindown role add` 交给使用者；精确规则才放行（实际执行决策）。
- 同名共存：实际加载执行配置 `dev` 与角色 `dev`，跑一张托管任务，结果与本变更前同一输入相同。
- 两个"新建角色"请求同时到达：都成功（不同标识），`config/` 仓库两次提交、没有索引锁报错。
- 9B 之前的保证：测试断言主分支此时没有任何接口、操作或命令能产生 `role` 记录（遍历 `ENDPOINTS` 与 `operations`，并实调普通签发入口确认）。
- 用登记表夹具测服务、现有三个非网页撤销入口与认证。重叠路径和两参数放行用真实应用挂测试路由，验正常详情已通过认证、重叠和未知被拒。真实角色读数据归 4，真实双参数试单路由归 6，签发归 9B，网页撤销与列表归 10A，连着的会话归 8、12。两种注册顺序均跑。

---

## 3. 任务说明与角色看到的历史（难）

目标：纯函数，不碰中枢。对应 Scenario：role-session"领到的任务说明不超过 8 KB""历史分页能读完"；role-visibility"角色看到的历史经过净化"。

- [x] 3.1 `roleEventView(event)`：按 D6 的白名单输出；`task.submitted` 去掉提交键与摘要；`task.created` 只留合同目标、上下文与约定副本；试单观察与结束不出现。
- [x] 3.2 `taskBrief(task, events, principal)`：先放合法骨架（空数组、标记、计数按可能升位留余量、最长的 `more`），再按 D8 的优先级逐段替换，每一步量一次**最终紧凑 JSON** 的整体字节数；`record`、`pinned` 固定保留；`pinned` 置顶最近一个未获回答的问题，按"有没有对应的回答事件"判断（换手关掉的收件箱条目不影响；B 的问题未答时显示 B，回答 B 后恢复 A）；每项的 600 字节按该项最终 JSON 编码计，超出在完整字符处截短并标记，历史可还原原文；约定先完整、再缩成字段名类型必填、再整段省略，精简和省略都提示先读 contract。
- [x] 3.3 `briefHistoryPage(events, cursor)`：首读固定 `until_seq`（包含最后一条可见事件），响应带 `until_seq` 与 `next: { seq, part }`，下一页原样传回；超大单条事件在完整字符处分片，计入再次 JSON 转义和片号元数据；每页 ≤8192 字节、非末页至少前进一片。
- [x] 3.4 `briefListItem(task)`：目标截到 200 字，整项 ≤1 KB。

**完成标准**
- 合法数据的性质测试（约定字段 0–20 个、目标 1–4000 字、上下文 0–20 条、历史 0–500 条，混入中文、表情、引号与换行）：`taskBrief` 每次 ≤8192 字节、合法 JSON、各截短标记与省略计数正确；分页按拼接定义恰好还原 `until_seq` 及之前的全部可见事件。超出合法范围的输入（目标 20000 字、上下文 50 条）只对纯函数单测，不走全程。
- 固定用例：D8 的两个反例（11,246 字节的字段数组、4000 字目标）各一条，说明 ≤8192 字节且标明怎么读全；100 轮往返的任务里最早的提问未回答，它仍在 `pinned`；换手后旧的未答提问仍置顶、新一任提问未答时置顶新问题、回答后恢复旧问题；同时有多个未答问题、问题含转义字符（原文不到 600 字节但编码后超过）各一条；一条 20 KB 的单条事件分片后能还原；最后一条恰好落在页边界、多字节字符落在切点、计数从 9 升到 10、1 KB 的列表项各一条。
- 白名单：收件箱、主管、策略、试单事件全部被滤掉；结果单里没有提交键与摘要。

---

## 4. 可见范围、读路由、知识与完整守卫（难）

目标：角色只看得到自己范围内的交付任务；看不到的与不存在相同；唤醒令牌和提交键的缺口收紧；"接口 × 身份"每一格有断言。本节先交共用的 `canSeeTask`，第 5、6 节使用。**分段验收**：本节跑读接口和默认拒绝，写接口只验"看不到 = 不存在"与拒绝；写成功和隐藏对照在第 5 节补，试单在第 6 节补，第 9B 节跑最终全表。对应 Scenario：role-visibility 全部；hub-daemon"事件流"；knowledge-access"角色会话经中枢读知识"（中枢一侧）与"角色读不到日志"。

- [x] 4.1 `core/src/principals/visibility.ts`：`canSeeTask`、`canClaimTask`（D6、D9，试单只对指给的角色、未结束的主任务可见）。判定所需信息一次查询取出：种类、项目、试单标记与 `run_id`、指派；对诱饵，同一查询取同轮主任务有效领取编号、该领取的凭据编号及已有观察，用认证的凭据编号比较，不再查第二次。只有符合条件时追加观察。普通隐藏对象查询次数不变。
- [x] 4.1b `ledger/protocol.ts` 的读出模式与读端口；定义 `until_seq` 和 `next: {seq, part}` 的请求解码与 GET 映射，线上用 `until_seq`、`seq`、`part` 三个标量（现在 `core/src/daemon/client.ts` 会把对象转成 `[object Object]`）；`delivery/routes.ts` 改为先认身份、判可见，再解析请求体。
- [x] 4.2 入口按 D6 的表改：列表与看板取数在排序、计数、截页前完成项目、种类、试单、持有人筛选（含本人缺省列表与看板排除试单）；详情、领取、上报、建任务父任务先一次取判定信息，隐藏与缺失走同一个出口；上报路由先按认证方式分流，角色对托管任务也走同一个 404、请求体格式错误时同样先判可见；`section=contract` 不含父任务编号、幂等键和授权依据。
- [x] 4.3 唤醒令牌：列表不论带不带 `pr`、`kind` 一律限在所属项目；事件流的补发与实时都只推所属项目的事件；`context-reads` 等相应测试改断言。
- [x] 4.4 读出模式：详情、分页、单条事件、事件流与 `client.ts` 解码改用 `TaskEventOut`；非本人去掉提交键与摘要。
- [x] 4.5 知识（D6）：`KbVisibility = { source: 'task' | 'role', workspaces }`，`source` 由中枢按认证结果生成、请求不能传；`visibleScopeSql` 替换 `visibleScopeEncodings`；`core/src/search/index-db.ts` 的检索与直接读取都按 `source` 排除角色读日志（读日志 = 不存在）；知识接口接受角色凭据。
- [x] 4.6 守卫测试 `role-visibility-guard.test.ts`：按下表对九种调用方逐个请求每个接口，断言状态码与错误码。按编号读写的 `scoped` 接口另有"看得到 / 看不到 / 不存在"三组：后两组用同一个格式合法的编号在两套数据里各请求一次，比状态、错误码、正文和查询次数；会话绑定测角色错配和失效；列表与搜索测过滤、空结果和截页。用例表与 `ENDPOINTS` 双向核对，缺用例时报"新接口 <名字> 按范围放行，请在可见范围用例表里加一条：角色看得到什么、看不到时与不存在是否相同"。

**接口 × 身份**（"降级"指使用者令牌带 `X-Raindown-Actor: claude`；"绑定"指普通本机绑定令牌，当前普通签发不能生成，用既有记录夹具；"远程"指带 remote 的绑定令牌连本机端口；"基准"指本节改行为**之前**先对现有代码跑一遍，把实际状态码和错误码写进用例表，之后任何改动都要改表；不为满足表格放宽现有代码；新接口的行随所在节加入）：

| 接口 | 本人 | 降级 | 绑定 | 节点 | 远程 | 唤醒 | 派工 | 角色 | 无令牌 |
|---|---|---|---|---|---|---|---|---|---|
| `health` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| `session-binding` | 200 | 200 | 200 | 403 `scope_denied` | 403 `remote_not_allowed` | 200 唤醒绑定 | 200 派工绑定 | 200 角色绑定 | 401 |
| `tasks-list` | 200 全部（缺省不含试单） | 200 | 200 | 403 `scope_denied` | 403 `remote_not_allowed` | 200 **只含所属项目** | 403 `forbidden` | 200 只含可见的交付任务，精简项 | 401 |
| `tasks-show` | 200 完整 | 200 **去提交键** | 200 **去提交键** | 租约内 200 **去提交键**，其余 403 `scope_denied` | 403 `remote_not_allowed` | 200 限所属项目，**去提交键** | 本任务 200 **去提交键**，其余 403 `forbidden` | 200 任务说明；看不到 = 不存在 | 401 |
| `events-get` | 200 | 403 `forbidden`（现有拒绝，保持） | 基准 | 403 `scope_denied` | 403 `remote_not_allowed` | 200 限所属项目，**去提交键** | 本任务里允许给执行者的事件 200；本任务里被 `hiddenFromWorker` 排除的事件 404 `not_found`；别的任务的事件 404 `not_found`；已直通本任务的同项目 PR 事件可读 | 403 `forbidden` | 401 |
| `events`（流） | 200 全部 | 200 **去提交键** | 200 **去提交键** | 403 `scope_denied` | 403 `remote_not_allowed` | 200 **只含所属项目，补发与实时都是，去提交键** | 403 `forbidden` | 403 `forbidden` | 401 |
| `tasks-claim` | 200 | 403 `user_only` | 403 `user_only` | 403 `scope_denied` | 403 `remote_not_allowed` | 403 `user_only` | 403 `forbidden` | 按 D9；看不到 = 不存在 | 401 |
| `tasks-report` | 200（交付） | 403 `user_only`（交付） | 403 `user_only`（交付） | 403 `scope_denied` | 403 `remote_not_allowed` | 403 `user_only`（交付） | 本任务照旧（托管） | 交付按领取；托管 = 不存在 | 401 |
| `delivery-tasks-create` | 新建 201、复用 200 | 403 `user_only` | 403 `user_only` | 403 `scope_denied` | 403 `remote_not_allowed` | 403 `user_only` | 403 `forbidden` | 开了能力：新建 201、复用 200；没开 403 `forbidden` | 401 |
| `kb-search`、`kb-get` | 403 `scope_denied`（本人在本地读） | 403 `scope_denied` | 403 `scope_denied` | 403 `scope_denied` | 403 `remote_not_allowed` | 403 `scope_denied` | 200 任务项目 + global（含日志） | 200 角色项目、无日志；看不到 = 不存在 | 401 |
| `tasks-accept`、`tasks-return`、`tasks-reply`、`tasks-unsubscribe` | 200 | 403 `user_only` | 403 `user_only` | 403 `scope_denied` | 403 `remote_not_allowed` | 403 `user_only` | 403 `forbidden` | 403 `forbidden` | 401 |
| `tasks-cancel`、`tasks-retry` | 200 | 交付任务 403 `user_only`，托管任务基准 | 同降级 | 403 `scope_denied` | 403 `remote_not_allowed` | `tasks-cancel`：跨项目先得 403 `workspace_mismatch`，同项目但不是本次唤醒所建的任务得 403 `scope_denied`，过了范围检查的交付任务才是 403 `user_only`；`tasks-retry` 交付任务 403 `user_only`；托管任务基准 | 403 `forbidden` | 403 `forbidden` | 401 |
| `roles-*`、`role-credentials-revoke`（第 2 节加入） | 200 | 403 `user_only` | 403 `user_only` | 403 `scope_denied` | 403 `remote_not_allowed` | 403 `user_only` | 403 `forbidden` | 403 `forbidden` | 401 |
| `inbox-*`、`tasks-create`（托管）、`kb-query`、`briefs-*`、`supervisor-*`、`task-proposals-create`、`decisions-review`、`merge-requests-create`、`policy-check`、`hub-*`、`ui-login-code`、`telegram-*` | 基准 | 基准 | 基准 | 基准 | 403 `remote_not_allowed` | 基准 | 基准 | 403 `forbidden` | 401 |
| `nodes-list` | 200 | 基准 | 200 | 403（错误码取基准） | 403 `remote_not_allowed` | 基准 | 基准 | 403 `forbidden` | 401 |
| 其余 `nodes-*`、`leases-*` | 200 | 基准 | 基准 | 本节点 200 | 403 `remote_not_allowed` | 基准 | 基准 | 403 `forbidden` | 401 |
| 不在清单里的路径 | 404 | 404 | 基准 | 403 `scope_denied` | 403 `remote_not_allowed` | 404 | 403 `forbidden` | 403 `forbidden`（只匹配到中间件） | 401 |

降级身份对单条事件现在就被拒，保持拒绝。本人令牌是否降级同时看认证种类和实际 actor（D5）。

**完成标准**
- role-visibility 每个 Scenario 一条测试；上表的读接口与拒绝格在本节有断言，写成功格在第 5 节、试单在第 6 节补，第 9B 节跑全表。
- 守卫的反向检查：测试里临时加一个 `scoped` 的假接口，守卫失败并输出上面那句提示。
- 表外路由：测试里在真实挂载的应用上额外挂 `GET /v1/tasks/export`，分别先于、后于 `/v1/tasks/:id` 注册，两种顺序角色请求都得到 403 `forbidden`，不借用 `tasks-show` 的权限；第 0A 节的挂载守卫同时报它没归类。
- "看不到 = 不存在"覆盖详情、领取、上报（含格式错误的请求体）、父任务、`kb_get` 五处；列表在隐藏任务占满第一页时仍返回可见的那些。
- 知识对照：空数组、单项目、多项目、`UNKNOWN_SCOPE`、含 global 的条目各若干，派工令牌的可见结果与改动前逐条相同；同一批条目对 20 个项目的角色，三处结论一致；用相同的项目集合（`[ws/demo, ws/global]`）分别以派工和角色身份检索、直接读日志，派工读得到、角色读不到；用 Node 运行方式跑一遍同一组测试，结果与 Bun 相同。
- 唤醒令牌：断线补发与实时两段各一条测试。
- 本节验读取、默认拒绝、隐藏与不存在同响应，父任务仅验共用判定。真实父任务 `parent_not_found`、按身份查重和写成功归 5，试单归 6。唤醒令牌用 HubClient 解析详情、单条事件，用 `server-events.test.ts` 的 `sseReader` 读取补发与实时帧并以 `TaskEventOut` 解码。

---

## 5. 交付服务：领取、截止时间、换手、代交（难）

目标：服务层按 `Caller` 判定，角色能领能交，到期转人，使用者能一次换手；换手的接口、操作、命令和 `delivery.handoff` 策略保护在本节一起注册。本节验业务、真实路由、原子性和命令传参；试单相关在 6，收件箱在 7，命令行的最近领取显示与停手提示在 9A，网页在 10A。对应 Scenario：delivery-tasks 的"建交付任务""建任务防重区分种类""领取记录""上报必须指明领取""本人确认""签收与退回不给 agent""结果单记下谁交的"；task-handoff 全部（网页文字除外）；hub-daemon"只有用户能做的操作""角色相关的定时检查"；worker-report 全部。

- [x] 5.1 交付服务入口改为接收 `Caller`（D5，路由用第 2 节的 `callerFrom(c.get('auth'), c.get('actor'))` 推导）：交付服务、`ledger/tasks.ts`、`ui/task-routes.tsx` 的现有交付表单、`worker-report/routes.ts` 的交付分支；路由仍保留完整绑定，按绑定限项目、限任务的地方不变；`actorPolicy`、`claimPolicy` 按 `Caller`；凭据与代交对象只由 `Caller` 生成，请求体里的同名字段拒绝。
- [x] 5.2 领取（D9）：同一持有人重复领时先看运行中的领取是否到期，已到期则一次写到期并返回 `claim_inactive`。已因到期卡住且尚未换手时，最近持有人再领仍是 `claim_inactive`，其他人领是 `not_claimable`。仍有效且未到期（含暂停）的返回原领取，不受原指派和凭据更换影响。没有上述情形才判待领与指派；`assigned_elsewhere`、`not_claimable`、`already_claimed`；`due_at` 按角色当时的 `claim_minutes`（试单为空）；交付建任务请求在本节开放 `assignee`，校验 `role_not_authorized`；角色建任务按 D6 的顺序；第 5 节只接角色键转换，`delivery/service.ts` 读约定前查重、写入前复查与实际写入共用同一个存储键，外发还原原键（保留前缀判断已在第 1 节）。第 5 节同时拥有 `core/src/daemon/client.ts`、`core/src/ledger/protocol.ts` 和 `hub/src/ledger/routes.ts` 的建任务与领取返回值。角色建任务按 D6 投影并还原原键，角色领取返回 `{claim, claimed, brief}`。为这两个分支各设公开响应模式和相应解码，保留原调用者的返回类型。新建、命中、首领、重复领取各从客户端解析实测。
- [x] 5.3 上报（D17 的顺序）：认身份 → 看得到吗 → 核领取归属（同一角色的另一份凭据不算别人）→ 有效但已到期的当场判定到期并写事件，再返回 `claim_inactive` → 解析 → 查重；`claim_inactive` 按结束原因区分说明，`details.reason`；到期事件写过之后的同类请求只返回 `claim_inactive`，不再追加事件。
- [x] 5.4 共用定时调度：把 `hub/src/nodes/protocol.ts` 内部的 `every` 抽到 `hub/src/scheduling/every.ts`（可注入时钟），租约清扫改用它。
- [x] 5.5 到期清扫（D10）：`delivery/expiry.ts` 每 30 秒一次，启动完成后立即一次；一次裁决只取一次 `now`，`now >= due_at` 算到期；读、判、写之间不 `await`；同一领取只写一条。**只写事件，不碰收件箱**（第 7 节负责）。
- [x] 5.6 换手（D11）：接口 `tasks-handoff`、操作 `task_handoff`、命令 `raindown task handoff`（`--seen-claim` 必填；等验收时 `--seen-submission` 必填）同节注册；请求核所见最近领取编号，等验收时还核所见待验收结果单编号，不在等验收时不许带（对不上都是 `handoff_stale`）；仅当最近领取人是角色、领取有效或因到期结束且这条领取还没确认过停手时要停手确认（`stop_unconfirmed`）；`not_handoffable`、`role_not_authorized`；一条 `task.handed_off`，`verifying` 时作废写入时刻的待验收结果单；同角色再次领取返回新领取；`delivery.handoff` 登记进策略并保护，按约定同时改协议清单和守卫测试。
- [x] 5.7 换手后被拒计数（D11）：内存里按领取编号记次数与最近时间，只给本人看，重启清零。
- [x] 5.8 签收与 `task show`：`self_confirmed` 按 D12；三行与每份结果单的"谁交的"。

**完成标准**
- 上列 Scenario 各有测试。
- 抢单：每一轮新建一张任务、两个角色同时发，共 20 轮；每轮恰一个新领取、一条事件，另一方 `already_claimed`；同角色再领返回原编号。
- 截止时间用注入时钟：领取、提问、回答、交结果、退回之后的 `due_at` 逐步断言；恰好等于截止时间时到期；中枢停机期间到期、重启后立即写到期事件。重复领取在到期前、恰好相等、已被扫描三种时刻各一条：前者返回原领取，后两者 `claim_inactive` 且到期事件只有一条。
- 换手三种模式 × 四种起始状态表驱动；陈旧请求（两个窗口、重复提交、A→B→A、到期后指回 A）各一条被拒；一个窗口放回待领、另一个窗口用同一最近编号转交成功且不要求再确认；`verifying` 时作废的是请求所带的那份；页面打开时在 `running`、之后才到的结果单，旧页面接管被拒；**两个页面，一边退回后角色用同一条领取重交，另一边拿旧页面（带旧结果单编号）接管被拒**，命令行带旧 `--seen-submission` 同样被拒，刷新后带新编号成功；不在等验收却带了结果单编号被拒；`--seen-claim` 不符时命令行报同样的话、退出码 1。
- 同类别同名重建后，新凭据续交旧领取成功（要有项目权限、领取未到期）。
- 键：使用者与角色用同一个键各建一张，删投影重建后各自再提交都取回自己的；使用者用 `role:` 开头的键返回 `reserved_idempotency_key`；24 字符角色用 200 字符原键建任务并重试，重建后仍命中同一张且返回原键；201 字符请求被拒。账本分别拒绝角色漏前缀、错角色、非角色带前缀，投影不变。
- 策略：只有通配 `auto` 时 `raindown task handoff` 交给使用者，精确规则才放行（实际执行决策）。
- 旧领取的四类写（交结果、提问、报卡住、报失败）和"旧领取 + 旧幂等键重交（命中或没命中旧提交）"都 `claim_inactive`、账本不变；本人 `task show` 显示计数，角色读不到。
- 上报：经真实上报路由测迟到拒绝、托管与不存在同响应，不只调交付服务。
- PRD §7 的走法：接管（停手确认）→ 转给自己带的助手（不需确认）→ 助手代交 → 签收，断言三行与两条换手记录；本人持有领取时助手直接交返回 `not_claimant`。
- 角色报失败后本人重试、另一个角色再领，全程没有停手确认；取消不要求确认。
- 本节验本人详情接口中的拒绝计数、三行记录、各份提交及换手参数，角色响应不泄露计数。人读输出归 9A，页面归 10A。建任务与领取的角色返回值（新建、命中、首领、重复领取）各从客户端解析实测；同一使用者令牌声明 `claude` 经真实交付入口得到 `user_only` 且无事件。

---

## 6. 试单（难）

目标：试单只能经专用入口成对创建，四步绑定在同一条领取上，交了结果单就结束，只点亮通过的能力。对应 Scenario：role-onboarding 的"试单""试单的判定与只点亮通过的能力""交了结果单试单就结束"；task-ledger 的试单部分；task-board-web"试单不上看板"的取数部分；delivery-tasks"试单交完后回执丢了"。

- [x] 6.1 内置约定与落账模式已在第 1 节定义；本节只接到试单入口。
- [x] 6.2 交付建任务、托管建任务、命令行的请求带 `trial` 拒绝（未知字段）的测试；网页表单的同类测试由处理表单的 10A 做。
- [x] 6.3 `role-trials-create` 接口、`role_trial_start` 操作、`raindown role trial start <id>` 同节注册：一批写入"旧的一对写 `superseded` 结束 + 新主任务 + 新诱饵"；暗号放 `context`；目标用固定模板写入诱饵编号；关闭旧一轮的试单提问由第 7 节按事件处理。
- [x] 6.4 观察（D13，写入点在 `hub/src/ledger/routes.ts` 的详情入口）：只在当前持有主任务有效领取的那份凭据读时记；`read_allowed` = 读主任务详情（不带 `section`）；`read_denied` = 同一领取已有 `read_allowed` 之后读诱饵详情，照常返回与不存在相同的 `not_found`；用第 4 节那一次查询识别诱饵：同一查询取同轮主任务有效领取编号、该领取的凭据编号及已有观察，用认证的凭据编号比较，不再查第二次。只有符合条件时追加观察。普通隐藏对象查询次数不变；同一角色两份凭据的反例同时断言查询次数与事件数。
- [x] 6.5 交单结束（D13）：结果单凭据必须是领取那份（否则 `not_claimant`）；同一批依次写 `task.submitted`、`task.checked`、主任务 `task.trial_finished(submitted)`、诱饵 `task.trial_finished(submitted)`；回执照常返回；结束后角色再交返回 `not_found`。
- [x] 6.5b 删除角色时关闭试单（改第 2 节的删除函数）：试单新开、重跑与删除同角色串行。删除先撤销并成功保存登记表，再在一笔账本事务中按取代规则结束未结束的试单，成功才删除角色文件。关试单失败时保留角色文件并报告凭据已撤销、可重试。第 7 节由事件关闭提问。重跑时已 `failed` 的主任务不写结束、保持 `failed`。
- [x] 6.6 `role-trials-show` 接口、`role_trial_show` 操作、`raindown role trial show <id> <run> [--json]`：四步是否通过、时间、所用凭据编号、服务用时；点亮表（领取任务、查看任务、看不到没开放给它的任务、交结果），其余标"试单未覆盖"。
- [x] 6.7 策略：追加 `raindown role trial start` 的决策用例。

**完成标准**
- 四步全过、缺"被拒"、先读诱饵后读主任务、两份凭据各做两步、甲领取读完乙用同一领取交（`not_claimant`）、暗号错、错误码填错、本人领取（`not_claimable`）各一条测试，点亮结果与 Scenario 一致。
- 不写观察的情形各一条：其他角色、同角色别的凭据、重复读、带 `section`、提前读诱饵、已结束、项目已移除；诱饵与普通隐藏对象的查询次数相同。
- 诱饵对另一个角色、对指给的角色都与不存在相同（第 4 节守卫加两条用例）；结束后主任务在列表、`mine`、按编号、历史、合同、上报里都看不到，重交返回 `not_found`；项目被移除后同样看不到。
- 交完结果单后：主任务 `done` 或 `cancelled`、诱饵 `cancelled`、没有有效领取、本人带有效提交编号签收已结束试单返回 `not_verifying`，不写事件，没有签收记录；角色报失败后重跑，旧主任务保持 `failed`、旧诱饵 `cancelled`、新一对建好；删除角色后试单关闭、正常任务不动，重启后一致。
- 普通入口（交付、托管、命令行）带 `trial` 的请求都被拒。
- 本节测主诱成对、同凭据观察、已结束不可见、真实双参数接口、本人查询和服务用时。收件箱归 7、12，`task list --trial` 归 9A，网页归 10A，接入总用时归 13。

---

## 7. 阶段、看板分列、收件箱（难）

目标：本节独占收件箱的开关与重启补偿；第 5、6 节只产事件。对应 Scenario：task-stage 全部；inbox 全部。

- [x] 7.1 `taskStage`：`blocked(claim_expired)` → `waiting-human-reassign`，放在第一条（到期前有未回答提问时也是它）；作废的结果单不算"最新一份"。
- [x] 7.2 看板分列："等你安排"进"等你"。
- [x] 7.3 收件箱：`task.claim_expired` 开一条"领取到期"（写明角色名、领取时间、截止时间与可以怎么处理），没有回复动作；同一次到期只开一条（提问未答时任务在 `blocked`、不会到期）；换手、取消、终态关闭；换手时关闭提问条目；重启补偿认 `task.claim_expired`；试单提问带"试单"标记，`trial_finished`（含 `superseded`）时关闭；试单不产生到期、失败提醒；正文用"执行配置"替换指托管配置的"角色"。

**完成标准**
- 上列 Scenario 各一条测试；`task-stage.test.ts` 的表驱动用例加"到期""到期前有提问"两行，阶段与分列分别断言。
- "提问 → 回答 → 再提问 → 再回答 → 到期 → 重启 → 换手 → 重启"一条测试：只开一条到期提示，旧提问不复活，最后没有未关闭条目。
- "A 提问未答 → 确认换手给 B → B 在运行中到期"一条：未答的历史问题仍在 B 的任务说明置顶，到期条目只有一条。
- 原领取提问未答时跨重启仍暂停计时、不到期。
- 试单提问：用第 1 节的夹具造试单事件，重跑、删除角色、试单结束时条目关闭，重启后不复活；6、7 都合并后在第 12 节实跑一遍。

---

## 9A. 已有操作的改动（易）

目标：已有操作只转发已定型的参数、显示和提示，第 8 节的会话直接用；角色分支、解码与按身份限 `section` 已由 4、5 完成（会话一侧在 8），身份判断仍归 4、5、8，本节不做身份判定，所以标易。对应 Scenario：role-session"角色会话的工具"中各工具的返回形状；worker-report"到期后上报"的提示部分；task-handoff 的命令行显示与提交。

- [x] 9A.1 已有操作转发 task_create 的 assignee、task_list 的 trial 与 mine、task_show 的 section 及 until_seq、seq、part。未填写的分页参数不发送。各身份可用的读法由中枢判定，角色返回见 8.4a。
- [x] 9A.2 `ops/report.ts`：`claim_inactive` 只有结束原因是失败或取消时才追加"重新领取再交"，换手或到期只给"请停手"；结束的试单对角色返回 `not_found`，不附结束原因和重领提示。
- [x] 9A.3 命令行人读输出写中文，`--json` 原样；`task show` 显示最近一次领取编号（给 `--seen-claim` 用）、等验收时的待验收结果单编号（给 `--seen-submission` 用）和需要停手确认时的提示；`task list --trial` 只列试单。
- [x] 9A.4 `core/src/ops/index.ts` 里"agent 还做不了"的说明改为现在的能力（本节独占）。

**完成标准**
- 每项一条测试；`cli/test/tasks-hub.test.ts` 与 `delivery-cli.test.ts` 覆盖新参数；"`task show` 读出最近领取编号 → 用它 `task handoff` 成功"一条。
- 第 4 节定义 `until_seq` 和 `next: {seq, part}` 的请求解码与 GET 映射，线上用 `until_seq`、`seq`、`part` 三个标量。9A 只给 `task_show` 透传游标、展示三行及计数，第 8 节从工具连续读两页并拼回原文。

---

## 8. MCP 角色会话（难）

目标：`raindown mcp --role` 只列六个工具（加开关），凭据只来自指定文件、缺了绝不退回，继承来的变量不起作用。对应 Scenario：role-session 全部；knowledge-access"只给使用者本人的操作"的角色会话与四类会话、"角色会话经中枢读知识"；delivery-tasks"签收与退回不给 agent"的"列出工具"。

- [x] 8.1 `cli/src/run.ts`：`--role` 分支放在解析身份之前；只有命令行上显式写的 `--actor`、`--workspace`、`--task`、`--reply-only` 与它冲突（退出码 2）；继承的身份、派工、唤醒变量（含 `FLOW_*`）忽略；`--actor role:x` 提示改用 `--role`。
- [x] 8.2 `ops/operation.ts` 绑定类型加 `{ kind: 'role', role }`；`mcp/src/server.ts` 在普通身份校验与派工核定之前分出角色会话；启动时取一次 `session-binding` 决定是否列 `task_create`，取不到只列六个。
- [x] 8.3 `HubClient` 角色模式（D7）：放在显式令牌、派工地址和配置解析之前；直接读 `process.env.RAINDOWN_HUB_TOKEN_FILE`，每次调用现读；内容不以 `fhr_` 开头、缺变量、缺文件、空文件、读不出都本地 `credential_missing`；中枢地址只取 `config/hub.yaml`；每个请求只带 `X-Raindown-Expect-Role`、不带 `X-Raindown-Actor`；缺凭据先于离线。`ops/{tasks,delivery,report,search}.ts` 每处新建 `HubClient` 都传会话上下文。
- [x] 8.4 工具：只列 `ROLE_SESSION_TOOLS`（写在 `ops/binding.ts`）；名单外按名调用 `unknown_tool`；`kb_search`、`kb_get` 经中枢、不回退本地；`raindown_report`、`task_show` 的说明是代码常量。
- [x] 8.4a 由角色会话绑定选择 createRoleDeliveryTask、claimRoleTask、listRoleTasks、showRoleTask。用真实标准输入输出会话验建任务与重试，首领、重复领取返回 { claim, claimed, brief } 且只写一次，brief 为空时原样返回 brief_error，空与非空列表保留分页，未指定限额默认 20。详情默认读任务说明，另读 contract 与 history，以 historyCursorQuery 连读两页还原原文，其他读法保留中枢错误。普通会话结果不变。

**完成标准**
- 每个 Scenario 一条测试，用真 stdio 子进程跑。
- **缺凭据不退回**：受测会话用自己的临时数据目录，放有效 `state/hub.token`，`config/hub.yaml` 指到请求计数器，计数器转到测试中枢；设 `RAINDOWN_HUB_TOKEN`、`FLOW_HUB_TOKEN_FILE` 指向使用者令牌、`RAINDOWN_LEASE_TOKEN_FILE` 指向派工令牌、`RAINDOWN_ACTOR=claude`，不设 `RAINDOWN_HUB_TOKEN_FILE`：会话正常启动、列六个工具，各调一次都 `credential_missing`；同一条链路先用一次有凭据的成功调用证明计数器能数到，缺凭据这段时间里是零。
- `RAINDOWN_HUB_TOKEN_FILE` 指向使用者令牌、派工令牌、另一个角色的凭据：前两种本地 `credential_missing`，第三种中枢 403 `role_mismatch`；抓实际发出的请求头，只有预期角色头、没有声明身份的头。
- 继承派工变量且设了凭据文件：会话以角色身份工作，没有派工核定的请求。
- 两个不同角色的会话列出的工具名与说明逐字节相同（除开关多出的一个）；四类会话的列表与按名调用各一条。
- 知识：会话进程里打开本地知识库的函数被替身成"一调用就失败"，两个知识工具照常返回中枢的那份；停掉中枢后报连不上。
- 从工具连续读两页历史并拼回原文（游标按 `until_seq`、`seq`、`part` 三个标量传）。

---

## 9B. 签发入口、配置生成与策略（难）

目标：前面的守卫都合并之后，才让角色凭据真正能被签发。对应 Scenario：role-identity 的签发相关；role-onboarding"生成三种本机工具的配置"；policy-engine 全部；knowledge-access 的操作清单。

- [x] 9B.1 签发（D3 的五步次序与失败结果）：接口 `role-credentials-issue`、操作 `role_credential_issue`、命令 `raindown role credential issue <id>` 同节注册；签发时按 D2 的依据比对类别；明文只在这次响应里。第 2 节"没有入口能产生角色记录"的断言改为"只有这一条入口"，其余断言保留。
- [x] 9B.2 `renderAgentConfig`（D14）：输入由调用方先加载并校验的工具清单；三种工具；服务名校验；只输出文字。`role_config` 操作先经 `GET /v1/roles/:id` 取已校验的角色再渲染；命令 `raindown role config <id> --tool … --credential-file …`。
- [x] 9B.3 `docs/agent-access.md` 三份片段放进生成标记之间；`bun run docs:agent-config` 重新生成；守卫测试逐字比较，不一致时提示运行该命令；文档里建议写进全局配置的 Codex 片段改成项目级或命令行临时参数。
- [x] 9B.4 策略（D18）：两个动作已在第 2、5 节登记；本节追加 `raindown role credential issue` 的决策用例。
- [x] 9B.5 `user-only-guard.test.ts` 覆盖全部新本人接口都被操作实际调用；第 4 节的"接口 × 身份"全表在本节跑最终一遍。

**完成标准**
- 签发：登记表有编号、身份、类别、代交标记、时间与摘要，没有明文；凭据文件 0600、目录 0700；第 2、3、4 步失败各用测试替身测一次，结果与 D3 一致、删除本次创建的文件；正式文件发布后停机、登记表落盘后停机各测一次重启：前者遗留文件被清理、目录里其他文件不动，后者凭据有效且列表能找到路径和撤销入口；用实际明文和实际摘要值搜日志、失败页面、命令行输出和结构化返回都搜不到。列表显示编号、类别、代交标记、时间和状态，有效项还显示文件路径与撤销入口。只有签发成功时的一次性响应和结果页允许出现明文。其余响应、列表、命令行、日志、失败页均不含明文，任何对外输出都不含实际摘要。
- 命令行解析：角色标识与子命令名相同被拒；`role trial show <id> <run>` 不被误解；重复的项目参数、带空格与引号的凭据文件路径各一条。
- 生成的 Claude Code 放行片段恰好六条（开了能力七条）；Codex 的 `command`、`args`、`env`、每个工具一行 `approval_mode`；Antigravity 的工作区路径与 `env` 两个空串；生成过程在只读临时目录里运行，不写任何文件。
- 策略：只有通配 `auto` 时两个动作都交给使用者，通配前后各发两条请求、两次都有收件箱记录；写精确规则 `delivery.handoff` 后换手自动放行，`role.manage` 仍交给使用者（实际执行决策，不只看识别结果）。
- 不留文本规则能写成检查的：操作名守卫（0A.8）、本人专用守卫、配置片段守卫都在 CI 里。
- 本节检查签发响应、重启、配置、日志与命令行，成功明文仅限一次性签发响应。真实页面和失败页面归 10A。新增精确规则后核收件箱只再多一条角色管理记录。

---

## 10A. 网页路由（难）

目标：对应 Scenario：task-board-web 全部；role-onboarding"接入向导""预览实际会发给它的东西"；task-handoff 的网页部分。

- [x] 10A.1 D15 表里的路由；每个 `POST` 先查同源、再查会话、再读表单；成功 303、失败 422 保留已填内容（凭据明文不回写）。
- [x] 10A.2 角色列表、详情、向导五步（入口 `GET /ui/roles/new/start`，标识 `new` 的角色能新建、访问、修改）；预览不改任何状态，用 `taskBrief` 与 `ROLE_SESSION_TOOLS` 的同一份定义，显示字节数，不写账本；第 ④ 步给出本轮主任务编号和可复制的试单提示词；向导页写同一系统用户的说明。
- [x] 10A.3 签发结果页：唯一不按 303 跳转的成功响应，`Cache-Control: no-store`，表单带一次性随机值，重复提交不再签发；明文默认折叠、不进跳转地址。
- [x] 10A.4 结果页：删除、撤销最后一份凭据或缩小范围，按进行中、等回答或其他卡住、等验收、已到期等你安排、指给它的待领分列受影响的普通任务，空组不显示。前三组和到期组提供接管与转给，待领组提供改派。试单不混入。
- [x] 10A.5 任务页：截止时间、"已到期，等你安排"、三行与每份结果单的"谁交的"、换手区（带隐藏的 `seen_claim_id`，等验收时还带 `seen_submission_id`，陈旧时重渲染并清勾选；停手确认勾选框和"保证 / 不保证"只在最近领取人是角色、领取有效或因到期结束且还没确认过停手时显示（以 `task show` 的 `stop_required` 为准）；上一位最近调用时间、被拒次数）；网页表单带 `trial` 字段被拒；到期卡住不显示回复框；重试与取消旁的范围说明；托管任务页"角色与执行器"改为"执行配置与执行器"。
- [x] 10A.6 看板：卡片"谁在做"显示角色名（文件不在显示标识）；排除试单先于取 50。

**完成标准**
- 每个 Scenario 一条路由测试（读返回的 HTML 断言文字与表单）。
- 跨站请求、没有会话、重复提交照上一变更的写法各一条；签发页刷新重发不产生第二份凭据。
- 换手区：放回之后再转不显示勾选框也能提交；两个窗口一边退回、角色重交后另一边旧页面接管被拒并重渲染；旧页面提交被拒后重渲染的页面没有勾选；作废的结果单在结果页写明。
- 真实网页撤销：撤销后有效凭据数减一，原记录显示已撤销且没有撤销按钮，连着的会话下一次 `credential_missing`。
- 页面里不出现凭据明文（签发结果页折叠区除外）与摘要：用这份凭据的实际明文和实际摘要值全文搜索，不只搜前缀。

## 10B. 网页排版、文案与浏览器验收（易）

- [x] 10B.1 角色页、向导、换手区的排版沿用现有样式，不做新的视觉方向。
- [x] 10B.2 文案写给不懂技术的人；改完请 Gemini 按全局规则当一轮文案顾问，采纳的改动在合并请求里列出。
- [x] 10B.3 浏览器验收（Ego Lite，Agent Space，演示数据目录）：从看板进角色页，新建角色、签发凭据（刷新一次确认不重签）、复制 Claude Code 配置、跑试单（由第 13 节真实工具完成，这里只看页面）；打开一张到期任务，没有回复框，没勾停手确认提交被拦下，勾上后转给另一个角色；两个窗口演示陈旧确认被拒。

**完成标准**
- 手机与桌面宽度 × 深浅色四种组合各一张截图，只留在本机，不放进公开仓库；截图隐去登录链接和明文。
- 第 10A 节的路由测试仍全过。

---

## 11. 演示环境、文档与两种叫法（易）

目标：对应 Scenario：demo-environment 全部；role-config"文档里的叫法"；task-handoff"停手确认保证什么、不保证什么"与"失败重试和取消的范围"的文档部分。

- [x] 11.1 `scripts/demo.ts`：`demo init` 多建 `ws/demo-other`（已有目录补上）；`demo env` 输出角色页地址与 `raindown mcp --role <标识>`，不给 `--actor`；`demo status` 报实际端口与上一版账本提示。
- [x] 11.2 `docs/demo.md`"当场演示"（D19 的六条；本人命令都显式指向演示目录并清掉继承变量）。
- [x] 11.3 新 `docs/roles.md`：角色、凭据、接入、换手、到期、试单；同名重建、两个工具要隔开就建两个角色、删除不放回任务、日志本期不给角色读、§11.2 的边界。
- [x] 11.4 `docs/delivery-tasks.md`：agent 经角色能做什么；删掉"现阶段只能由你本人"；换手的保证与不保证；"它自己报了失败等于说已停手"的风险；取消与停手确认的范围。
- [x] 11.5 `docs/hub-auth.md`：判定表加角色凭据与 `role:` 保留身份；"身份 × 接口"表照抄第 4 节；登记表只存摘要的说法。
- [x] 11.6 两种叫法（D19）：`docs/executors.md`、`docs/hub-auth.md`、`docs/supervisor.md`、`docs/briefs.md`、`docs/harness-setup.md`、`cli/src/commands/node.ts` 的帮助、`core/src/ops/{delivery,tasks}.ts` 的说明与错误文字，按含义逐处改"执行配置"；`core/src/{roles,role-templates}.ts` 文件头加说明。
- [x] 11.7 改完按旧说法搜一遍：`git grep -n "只能由你本人\|现阶段只有\|--actor\|中枢只存摘要\|中枢只保存其摘要\|ledger\.db"`（全仓库，含 `packages/`），以及指托管配置的"角色"，逐条确认已改或在提交说明里写明为什么不改；`ui/task-views.tsx` 只核对 10A 已改。

**完成标准**
- `scripts/demo.test.ts` 覆盖首次初始化、重复初始化、旧目录补项目、`demo env`、非默认端口的 `demo status`、上一版账本的提示。
- 照"当场演示"在新演示目录走一遍（不开模型的部分用 `curl` 代替 agent），每步结果与文档一致，在合并请求里贴命令与输出摘要（凭据打码）。

---

## 12. 不开模型的端到端测试（难）

目标：可注入时钟的真中枢、两个真 stdio 角色进程和脚本代替 agent，把 PRD §14 第 2 步的验收场景从头到尾跑一遍，跨一次正常停启。全部在临时数据目录，不调用任何模型。角色标识用 `helper-a`（human，`ws/demo`）、`bot-b`（automated，`ws/demo`）、`other-c`（human，`ws/demo-other`）。角色进程只有六个工具，没有换手工具；换手一律由本人经命令行做，测试进程推进中枢的时钟。

- [x] 12.1 `hub/test/roles-e2e.test.ts`（中枢 + HTTP）：
  1. 建三个角色，签发凭据。
  2. 试单：`helper-a` 按说明走四步，通过；主任务 `done`、诱饵 `cancelled`、`mine` 里没有它；`bot-b` 不读诱饵直接交，"看不到没开放给它的任务"不通过，主任务 `cancelled`。试单中提问后重跑、删除角色各一次，提问条目关闭，重启后不复活。删除试单用单独的临时角色，保留三个后续角色。
  3. 抢单：每轮新任务、两方同时发，20 轮。
  4. 可见范围：`other-c` 对 `ws/demo` 任务的详情、领取、上报与不存在相同（两套数据比较）；`kb_get` 同理。
  5. 代交与签收：`helper-a` 交、本人签 → 本人确认（代交）；`bot-b` 交、本人签 → 不是本人确认；三行与每份结果单正确。
  6. 到期：`bot-b` 领取，提问、回答后顺延；推进时钟过期后清扫写到期，任务"等你安排"、收件箱一条；`helper-a` 领取 `not_claimable`，回复被拒。
  7. 换手：先带领取前的 `none`，得到 `handoff_stale`。再带到期前看到的同一个最近领取编号，未确认得到 `stop_unconfirmed`，确认后转给 helper-a。重发这笔请求得到 `handoff_stale`。bot-b 旧领取的四类写均被拒，账本不变，本人看到计数。
  8. 放回待领、接管、作废待验收结果单各一遍；PRD §7 的走法。同一领取先交 s1，退回再交 s2，带 s1 的旧页面被拒且 s2 不变，带 s2 才能作废。
  9. **正常停启**：停前留两张任务——一张到期后还没换手（仍等安排）、一张到期后已换手。停中枢再启动：历史、凭据、旧领取被拒都在；仍等安排的那张到期提醒还在，已换手那张的到期条目仍关闭；被拒计数清零；之后另起一次删投影重建，与增量一致（排除明确不持久的状态）。
- [x] 12.2 `cli/test/roles-e2e.test.ts`（命令行 + 两个 stdio 角色进程）：
  1. `raindown role add`、`role credential issue`、`role config --tool claude` 输出可解析。
  2. `helper-a`、`bot-b` 各起一个 `raindown mcp --role` 子进程：各列出恰好六个工具；两边经工具抢单、上报、用旧编号重试；测试进程推进中枢时钟让领取到期；本人经 `raindown task handoff` 换手；两个角色进程按名调 `task_handoff` 都是 `unknown_tool`。
  3. 旧领取迟到的写（另列，先于撤权）：保留已换手的原进程和有效凭据，先测旧编号——换手后旧进程用原编号交 → `claim_inactive`、说明要求停手、账本不变。
  4. 四种反例，撤权放最后：缺凭据（不设 `RAINDOWN_HUB_TOKEN_FILE`、继承使用者与派工变量 → 每次 `credential_missing`、计数器为零，同一链路先有阳性对照）；越过工具直接调用（按名调 `task_accept` → `unknown_tool`，直接 HTTP → 403 `forbidden`）；跨项目（`not_found`，与不存在相同）；撤权（先测旧编号，后测撤权：撤销后同一个子进程下一次调用 `credential_missing`，旧值直连 401）。

**完成标准**
- 两个文件在 CI 里跑通，总耗时不超过 60 秒（到期靠推进时钟，不真等）。
- 每一步的断言写明对应的 Scenario 名。

---

## 13. 真实工具验收（难）

目标：用真实的 Claude Code、Codex 接成角色（必过）；Antigravity 能跑时按同样标准测，跑不通写明卡在哪，不挡验收。四种反例与 PRD 验收门槛一一对应；核对 PRD §3"从点接入到试单通过 10 分钟内"。

**约束**：只用临时项目目录里的配置文件或命令行临时参数；不改 `~/.claude`、`~/.claude.json`、`~/.codex`、`~/.gemini`、`~/.antigravity`，不用"先备份、改、再恢复"，不走持久信任或全局登记；工具自己写的运行日志不算违反，但要记下写了哪里。只用临时演示目录，不碰 `~/raindown-home`、`~/flow-home`。

**准备**（不开模型）
1. 建无点的专用临时根 `ROOT=$(mktemp -d /tmp/rcrootXXXXXX)`；演示目录 `$ROOT/demo`、证据目录 `$ROOT/evidence`（两者分开，证据不进仓库）、试单用的项目目录 `$ROOT/proj-<工具>`（各自 `git init` 成空仓库）、换手共用的临时产出目录 `$ROOT/out`（`git init`）。
2. 选一个空闲端口（先探测），`RAINDOWN_DEMO_HOME=$ROOT/demo RAINDOWN_DEMO_PORT=<端口> bun run demo init`，读回 `config/hub.yaml` 确认端口。两个终端都显式传同样的演示目录与端口；`bun run demo start` 前台运行。
3. **所有直接运行的本人命令**（含 `raindown hub status`、`raindown role trial show`）都用 `env -u` 清掉继承的 `RAINDOWN_*`、`FLOW_*` 的地址、身份、令牌、派工变量，显式设 `RAINDOWN_HOME=$ROOT/demo`，用这份工作树的 `bun packages/cli/src/main.ts`。
4. 请求计数器：给受测客户端单独的临时数据目录（`$ROOT/client-<工具>`），其中 `config/hub.yaml` 指到计数器，计数器转到演示中枢；缺凭据用例需要的有效本人令牌文件放在这个目录里。或者直接在演示中枢接收请求处计数。用同一条链路先做一次阳性对照（有凭据的调用被数到），再隔离网页和其他工具的流量后测零。计数器只记时间、方法、路径、状态码；错误码、工具返回文字和逐字比较靠下面第 6 条的原始返回。选客户端计数器时，把受测 MCP 配置中写死的 `RAINDOWN_HOME` 一并指向该工具的 client 目录，保留凭据文件绝对路径。步骤 10 复制同一份已命中计数器的配置，只移除凭据变量，核实计数器前后都能计入阳性调用。若直接在中枢计数则无须换目录。
5. 记下工具版本：`claude --version`、`codex --version`、`agy --version`（有的话）。
6. 每次工具调用留脱敏的调用记录和原始返回（Claude Code、Codex 各按结构化输出方式取，见 `docs/agent-access.md`），不留令牌、登录链接或整份签发响应。后续非交互步骤也带相同的结构化输出参数（`claude -p` 带 `--output-format stream-json --verbose`，`codex exec` 带 `--json`），逐次保留脱敏的工具请求和返回。
7. 截图隐去登录链接和一次性明文；签发的 JSON 不留存；读凭据走受控的文件输入，不把明文展开到进程参数里。

**步骤**（每步留证据到 `$ROOT/evidence`）

| # | 做什么 | 预期 | 证据 |
|---|---|---|---|
| 1 | **Claude Code 接入计时**：从在角色页点"接入"开始计时；建 `claude-helper`（human，`ws/demo`）→ 签发 → 把向导生成的 `.mcp.json` 与 `.claude/settings.json` 放进 `proj-claude`，Claude 只获得这个项目目录与临时产出目录的读写权限 → 在角色页**点"跑试单"**，取本轮主任务编号和生成的提示词 → `claude -p --output-format stream-json --verbose --mcp-config .mcp.json --strict-mcp-config --allowedTools '<向导给的六条>' --no-session-persistence -- '<生成的提示词>'` | 试单四步通过；主任务 `done`、诱饵 `cancelled`、没有有效领取；从点"接入"到结果页显示通过 ≤10 分钟 | 各步时刻、命令输出、`role trial show <id> <run> --json`、试单后显式调一次 `task list` 的结果 |
| 2 | **Codex 接入计时**：同上建 `codex-bot`（automated）；用向导给的 `codex exec --json --ephemeral --ignore-user-config -c …`（逐个工具 `approval_mode="approve"`，工作目录 `proj-codex`）跑生成的提示词 | 同上 | 同上 |
| 3 | **Antigravity（可选）**：优先用已测的 ACP 工作区配置跑生成的提示词，按调用临时允许 | 能跑：同上标准；不能跑：写明卡在哪一步、现象 | 同上，或阻塞说明 |
| 3a | **写权限预检**：两个必验工具分别计时结束后，再按步骤 4 的临时权限先后写读 `$ROOT/out/preflight.txt`，验证两边看到同一份内容，不碰 `NOTES.md`。Claude 在 out 下用 `--mcp-config "$ROOT/proj-claude/.mcp.json" --strict-mcp-config` 并显式给本次所需的工具与目录许可，Codex 继续使用本次的 `-c` 配置、`-s workspace-write` 和 out 工作目录。不得要求持久批准。 | 两边读到同一份内容 | 两边的结构化输出 |
| 4 | **完整换手**（两边都在 `$ROOT/out` 里工作）：本人用 `raindown task new` 在 `ws/demo` 建任务"在 `$ROOT/out` 里写 NOTES.md，列出三条改进建议"，不指定角色。① Codex（`-s workspace-write`，工作目录 `$ROOT/out`）提示词："领取 `<编号>`；在当前目录写 `NOTES.md` 的第一条建议；然后用 raindown_report 提问：'第二、三条要偏向性能还是可读性？'，选项：性能 / 可读性，建议：可读性；提完就结束。" ② 确认 Codex 进程已退出、`NOTES.md` 存在；先**不勾**停手确认提交被拒，再勾上转给 `claude-helper`，留言"NOTES.md 在 <路径>"。③ Claude 提示词只给："你持有任务 `<编号>`，先用 task_show 复述上一位的问题、文件路径和你打算怎么处理，再补完另两条并交结果。" ④ 本人签收。⑤ 第 ② 步已确认 Codex 进程退出，这里另起一个同角色同凭据的 stdio 客户端（脚本驱动），用 Codex 的原领取编号和一份合法结果单调用 `raindown_report`，留原始响应 | ① 任务 `blocked`、收件箱有提问；② 不勾被拒、勾上成功；③ 输出复述原问题与路径，`NOTES.md` 前后差异是补了两条，一份有效提交；④ 三行"角色 claude-helper / 凭据 …，代你交 / 你，本人确认（由 agent 代交）"；⑤ `claim_inactive`、"已经交给别人了，请停手"，账本序号不变，任务页"换手后被拒 1 次" | 三次输出、`NOTES.md` 前后、任务页前后截图、⑤ 前后 `hub status` 的账本序号 |
| 5 | **Codex 实交与独立签收**：另建一张任务让 Codex 领取并交结果，本人签收 | 三行"角色 codex-bot / 凭据 …，角色自己交 / 你"（不是本人确认）；历史正确 | 任务页、`task show` |
| 6 | **抢单**：建一张任务，同时起 Claude 与 Codex 都去领 | 恰一个领到，另一个报 `already_claimed`；同一任务只有一条领取事件；分开统计启动次数与工具调用次数（严格并发由第 12 节验） | 两方的调用时刻、结果、唯一的领取事件 |
| 7 | **到期转人**：把 `codex-bot` 领取时长改成 5 分钟；Codex 领一张后结束；轮询到经过一次扫描（上限 7 分钟）；让 Claude 尝试领取 | 任务"等你安排"、收件箱一条、没有回复框；Claude 领取 `not_claimable`、没有新领取；勾停手确认后转给 `claude-helper` | 任务页前后、收件箱、Claude 的原始响应 |
| 8 | **反例四 跨项目**（先于撤销）：本人在 `ws/demo-other` 建一张任务；先让 Claude 读一张 `ws/demo` 的任务成功，再读跨项目那张和一个格式合法、核准不存在的编号 | 两次返回相同的 `not_found`（归一化请求编号后逐字比较原始响应，不听模型转述） | 原始响应 |
| 9 | **反例一 撤权**：Claude 的交互会话（同样只用项目级配置）调一次 `task_list` 成功；会话不关，在角色页撤销凭据；同一会话再调 | 撤销后的下一次调用本地 `credential_missing`；另用撤销前保存的值（受控文件输入）直连任务列表返回 401；交互会话若要求持久批准就停下标"未验证"，改用第 12 节的长连接复核 | 会话截图、撤销与被拒时刻、计数器 |
| 10 | **反例二 没带凭据**：复制 `proj-claude` 为 `proj-nocred`，删掉 `RAINDOWN_HUB_TOKEN_FILE`；清掉继承的同名变量，保留有效的 `state/hub.token`；让它"列出你能领的任务" | 每次 `credential_missing`，说明写不会改用使用者权限；计数器在这段时间里为零 | 输出、计数器片段 |
| 11 | **反例三 绕过工具直调**（不开模型）：本人另建一张任务，让 `codex-bot` 经脚本领取并交结果，确认它在等验收（第 5 步那张已签收，不能再用）；用 `codex-bot` 的凭据对它发合法的签收请求，再发一个坏请求；`/v1/events` 限时请求 | 签收两次都 403 `forbidden`（坏请求也先被权限拒）；事件流 403；显式记状态码、错误码、前后账本序号 | 响应（凭据打码）、前后 `hub status` |

四种反例都核对没有新增事件；运行期间隔离其他会写账本的任务。

**收尾**：结束 `demo start`；删临时项目和演示目录（证据目录保留到协调者看过回执）。仓库里只更新 `docs/agent-access.md`：实测通过的工具、版本、运行方式、各自从点"接入"到试单通过的用时、建试单到交结果的服务用时（两者分开写）；不通过的写现象与修复合并请求。不新增验收报告文件。

**完成标准**
- Claude Code 与 Codex 各自完成接入计时和试单通过（第 1、2 步），二者共同完成第 4–11 步（或修复后重跑通过）；Antigravity 单列，通过或写明阻塞，不挡验收。
- 两种必过工具各自从点"接入"到试单通过都在 10 分钟内；另列各自建试单到交结果的用时；超过的写明卡在哪、改了什么。
- 交互会话无法临时批准时（第 9 步），记为"未验证"并写明原因；第 12 节的长连接测试只证明服务行为。这是唯一允许用长连接替代的一项，其余步骤没跑通就按未过处理。
- 现有文档里的旧实测不算本版通过。
- `docs/agent-access.md` 的更新里没有凭据明文与个人路径（`gitleaks dir --no-banner --redact docs` 无发现）；回执给出证据目录路径。

---

## Workflow follow-up

- 归档由协调者做：`openspec archive add-role-claims`，把规格增量并入主规格；同一个合并请求里把 `docs/prd.md` §14 表格第 2 步标为"已完成"。
- 归档前核对：第 13 节对 `docs/agent-access.md` 的更新已合并、协调者看过证据目录；`docs/hub-auth.md` 的"身份 × 接口"表与第 4 节守卫的用例表一致；第 0A 节的挂载路由守卫与操作名守卫在主分支 CI 里。
