# Tasks

## 分工与依赖

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 0 | 定死数据结构和接口：类型、事件载荷、错误码、接口定义的 `role` 字段、纯函数签名 | 难（Opus） | — |
| 1 | 账本：新事件与改动事件的投影、校验、重放 | 难（Opus） | 0 |
| 2 | 角色文件、凭据与鉴权 | 难（Opus） | 0 |
| 3 | 任务说明与角色看到的历史（纯函数） | 难（Opus） | 0 |
| 4 | 可见范围接线与"接口 × 身份"守卫 | 难（Opus） | 1、2、3 |
| 5 | 交付服务：角色领取、截止时间、换手、代交 | 难（Opus） | 1、2 |
| 6 | 试单 | 难（Opus） | 4、5 |
| 7 | 阶段、看板分列、收件箱 | 易（Sonnet） | 1 |
| 8 | MCP 角色会话 | 难（Opus） | 2、3 |
| 9 | 操作、命令行、配置生成与接入文档守卫 | 易（Sonnet） | 5、6、8 |
| 10A | 网页路由：角色页、向导、换手区、看板与任务页的新内容 | 难（Opus） | 5、6、7、9 |
| 10B | 网页排版、文案与浏览器验收 | 易（Sonnet） | 10A |
| 11 | 演示环境与文档 | 易（Sonnet） | 9、10A |
| 12 | 不开模型的端到端测试 | 难（Opus） | 全部（0–11） |
| 13 | 真实工具验收 | 难（Opus，主管亲自核对证据） | 12 |

合并顺序：0 先合并，是共同前置。之后 1、2、3 三节并行；7 等 1；5 等 1、2；4 等 1、2、3；8 等 2、3；6 等 4、5；9 等 5、6、8；10A 等 5、6、7、9；10B 等 10A；11 等 9、10A；12 等全部；13 等 12。

每节一个合并请求，提交前 `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；本节改了 schema 就在本节 `bun run schemas:gen` 并提交。现有测试不删、不放宽断言；行为按本变更有意改变时（例如唤醒令牌的列表收窄、非本人读到的事件去掉提交键）允许把原断言等强替换为新断言，并在提交说明里逐条写明。设计决策编号见 `design.md`（D1–D19）。所有测试用临时目录与临时 `RAINDOWN_HOME`，不读写 `~/raindown-home`、`~/flow-home`，不碰 `~/Library/LaunchAgents` 与任何工具的全局配置。测试里凭据样例在运行时拼接（`'fhr_' + 'x'.repeat(43)` 这类），不写整段字面量。

### 文件归属（并行期间只有这一节能改）

| 节 | 文件 |
|---|---|
| 0 | `packages/core/src/principals/{index,types}.ts`（新）、`packages/core/src/principals/{visibility,brief,trial,agent-config}.ts` 的签名与空实现（新）、`packages/core/src/ledger/{protocol,events,task,delivery}.ts` 中本变更涉及的类型与载荷、`packages/core/src/index.ts` 的导出、`schemas/` 生成物 |
| 1 | `packages/core/src/principals/trial.ts` 的实现、`packages/hub/src/ledger/{schema,apply,store,scrub}.ts`、`packages/hub/test/ledger-*.test.ts`、新的 `packages/hub/test/ledger-roles.test.ts` |
| 2 | `packages/core/src/principals/{load,write}.ts`（新）、`packages/core/src/ledger/protocol.ts` 中 `isDeclarableActor` 一带、`packages/hub/src/server/{auth,tokens,token-routes}.ts`、新的 `packages/hub/src/roles/`（角色与凭据服务、路由）、`packages/core/src/doctor.ts` 的角色检查、`packages/hub/test/{server-auth,actor-tokens}.test.ts`、新的 `packages/hub/test/roles-*.test.ts`、`packages/core/test/principals-load.test.ts` |
| 3 | `packages/core/src/principals/brief.ts` 与 `role-events.ts`（新）、`packages/core/test/principals-brief.test.ts` |
| 4 | `packages/core/src/principals/visibility.ts` 的实现、`packages/core/src/search/visibility.ts`、`packages/core/src/search/index-db.ts` 的调用处、`packages/hub/src/ledger/{routes,tasks}.ts` 的列表与详情、`packages/hub/src/server/events.ts`、`packages/hub/src/kb/index.ts`、`packages/hub/src/app.ts` 的鉴权挂载、新的 `packages/hub/test/role-visibility-guard.test.ts`、`packages/hub/test/{server-events,kb-routes,role-isolation}.test.ts` |
| 5 | `packages/hub/src/delivery/{service,routes}.ts`、`packages/hub/src/delivery/expiry.ts`（新）、`packages/hub/src/server/run.ts` 的定时器接线、`packages/hub/test/delivery-*.test.ts`（e2e 除外）、新的 `packages/hub/test/delivery-{role-claim,expiry,handoff}.test.ts` |
| 6 | `packages/hub/src/roles/trial.ts`（新）、`packages/core/src/deliverables/` 的内置 `trial` 约定、新的 `packages/hub/test/role-trial.test.ts` |
| 7 | `packages/core/src/ledger/stage.ts`、`packages/hub/src/inbox/{reactor,blocked}.ts`、`packages/core/test/task-stage.test.ts`、`packages/hub/test/inbox-*.test.ts` |
| 8 | `packages/core/src/daemon/client.ts`（只用指定凭据文件的模式）、`packages/core/src/ops/{binding,search,report}.ts`、`packages/mcp/src/server.ts`、`packages/cli/src/commands/mcp.ts`、`packages/mcp/test/*`、新的 `packages/cli/test/mcp-role.test.ts` |
| 9 | `packages/core/src/ops/{roles,delivery,tasks,index}.ts`（`roles.ts` 新）、`packages/core/src/principals/agent-config.ts` 的实现、`packages/core/src/policy/{actions.ts,README.md}`、`packages/cli/test/*` 中角色与换手命令的测试、`docs/agent-access.md`、`package.json` 的 `docs:agent-config` 脚本、`scripts/docs-agent-config.ts`（新） |
| 10A / 10B | `packages/hub/src/ui/` 下新增的 `role-routes.tsx`、`role-views.tsx`，`ui/{task-routes,task-views,page,app,error-text}.tsx`，`ui/static/app.css`、`packages/hub/test/ui-*.test.ts` |
| 11 | `scripts/demo.ts`、`scripts/demo.test.ts`、`docs/{demo,roles,delivery-tasks,hub-auth,executors,supervisor}.md`、`packages/core/src/{roles,role-templates}.ts` 的文件头说明 |
| 12 | 新的 `packages/hub/test/roles-e2e.test.ts`、`packages/cli/test/roles-e2e.test.ts` |
| 13 | `docs/agent-access.md` 的实测结果段落（证据留本机临时目录，不进仓库） |

---

## 0. 定死数据结构和接口（难）

目标：后面各节只填实现，不再改类型和签名。本节合并后各节的类型检查都以这里为准；要改签名必须回到本节另开合并请求。

- [ ] 0.1 `core/src/principals/types.ts`：`Principal`（`id`、`name`、`kind: 'human' | 'automated'`、`owner: 'user'`、`workspaces: string[]`、`can: ('task_create')[]`、`claim_minutes: number`）与 zod 模式 `principalFile`（strict，字段与范围按 D2：标识 `^[a-z][a-z0-9-]{1,23}$`、名字 1–40 字、项目 1–64 个不重复、领取时长 5–10080 缺省 120）；`roleActor(id) => 'role:' + id`、`parseRoleActor`；`Caller` 联合类型（D5）。
- [ ] 0.2 凭据：`BoundIdentity` 与令牌记录加 `role?: { id: string; delegate: boolean }`；明文前缀常量 `ROLE_TOKEN_PREFIX = 'fhr_'`；`AuthInfo` 加 `{ kind: 'role'; principal; credential: { id; delegate } }`（D3、D4）。
- [ ] 0.3 `EndpointDef` 加**必填** `role: 'deny' | 'scoped'`，按第 4 节的表给 `ENDPOINTS` 每一项填值；新增接口定义：`roles-list`、`roles-show`、`roles-add`、`roles-edit`、`roles-remove`、`role-credentials-issue`、`role-credentials-revoke`、`role-trials-create`、`role-trials-show`、`tasks-handoff`（都 `userOnly: true`、`role: 'deny'`）。请求与响应模式写全（D16）。
- [ ] 0.4 合同与事件（D9、D11、D12、D13、D17）：交付合同加 `assignee?`、`trial?`（`trial` 只能经试单接口写入，建任务请求 strict 拒绝）；`task.claimed` 的 `credential` 扩为 `{ kind: 'user' } | { kind: 'role'; role; credential_id; delegate } | null`，加 `assigned_by?: 'user'`、`due_at: string | null`；`task.submitted` 加 `credential`、`on_behalf_of: 'user' | null`；新事件 `task.handed_off`、`task.claim_expired`、`task.trial_observed`、`task.trial_finished` 的载荷；`DELIVERY_ONLY_EVENT_TYPES` 加四个新事件；卡住原因加 `claim_expired`；领取结束原因加 `expired`、`handed_off`、`trial_finished`；结果单状态加 `void`、`trial_closed`。
- [ ] 0.5 错误码登记进 `PROTOCOL_ERRORS`（D17）：`role_unavailable`、`role_not_found`、`role_exists`、`invalid_role`、`role_kind_immutable`、`role_not_authorized`、`assigned_elsewhere`、`not_handoffable`、`stop_unconfirmed`、`credential_missing`。每个码在 `hub/src/ui/error-text.ts` 与命令行的中文说明里各有一句占位（第 9、10A 节改成正式文案）。
- [ ] 0.6 阶段枚举加 `waiting-human-reassign`（显示"等你安排"），只加枚举与显示文字，派生规则在第 7 节。
- [ ] 0.7 纯函数签名（实现留给后面的节，先抛"未实现"并有一条跳过的测试占位）：`canSeeTask`、`canClaimTask`（D6、D9）、`taskBrief`、`roleEventView`、`briefHistoryPage`（D8）、`trialResult`（D13）、`renderAgentConfig`（D14）；常量 `ROLE_SESSION_TOOLS`、`BRIEF_MAX_BYTES = 8192`、`BRIEF_BUDGET`（目标 3000、上下文 800、约定 2000、历史每条 400）、`LIST_ITEM_MAX_BYTES = 1024`、`SERVICE_NAME_PATTERN`。
- [ ] 0.8 `principals/index.ts` 文件头写明"这里的角色是能领任务的身份；托管任务的执行配置在 `roles.ts`"（D1）。

**完成标准**
- `bun run typecheck` 通过：`ENDPOINTS` 少写任何一项的 `role` 都报错（加一条 `// @ts-expect-error` 的类型测试证明）。
- `schemas:check` 通过，新载荷的 schema 已生成提交。
- 现有测试全部通过（本节不改行为，只加可选字段与新类型；`task.claimed` 旧载荷的 `credential: { kind: 'user' }` 继续合法）。

---

## 1. 账本（难）

目标：新事件与改动事件的投影、校验在 store 的同一事务里完成，增量投影等于重建投影。对应 Scenario：task-ledger 的"交付任务的状态转换""事件只作用于对应种类的任务""交付任务必须有领取""角色身份写入账本的形式"；task-handoff 的"角色领取的截止时间"中重放一致的部分、"换手是一次写入"；delivery-tasks 的"结果单记下谁交的"中"冒名的凭据"。

- [ ] 1.1 表结构（D17）：`task_claims` 加 `assigned_by`、`paused_at`，`credential_json` 允许为空，`end_reason` 加 `expired`、`handed_off`、`trial_finished`；`task_submissions` 加 `credential_json NOT NULL`、`on_behalf_of`，状态加 `void`、`trial_closed`；`tasks` 加 `assignee`、`trial_run`。不做旧库迁移（上一变更的旧账本保护照旧拦住）。
- [ ] 1.2 投影：`task.claimed` 写新领取与 `due_at`；`task.submitted`、`task.blocked` 记 `paused_at = 事件时间`；`task.unblocked`、`task.returned` 把 `due_at` 顺延 `事件时间 − paused_at` 并清空 `paused_at`（`due_at` 为空时不动）；`task.claim_expired` 结束领取（`expired`）、任务 `blocked(claim_expired)`；`task.handed_off` 在一次应用里结束旧领取（`handed_off`）、作废结果单、写新领取或回到 `queued`、清卡住原因；`task.trial_finished` 让主任务 `done`（通过）或 `cancelled`（未通过）、诱饵 `cancelled`，结束领取（`trial_finished`），结果单记 `trial_closed`。只用事件里的时间戳，不读时钟。
- [ ] 1.3 校验（D10、D11、D12、D17），任何一条不过整批回滚：
  - 写入者：领取 = 新领取人；交结果、提问、报卡住、报失败 = 当前有效领取人；签收、退回、回复、取消、重试、换手 = `user`；领取到期、试单观察、试单结束 = `hub`。
  - 凭据：`credential.kind === 'role'` 时 `role` 等于领取人的标识；`on_behalf_of` 非空当且仅当 `delegate` 为真；领取的 `credential` 为空当且仅当 `assigned_by === 'user'`（只出现在换手的新领取里）。
  - 到期：`claim_id` 为当前有效领取、任务 `running`、`due_at` 等于投影、事件时间不早于 `due_at`。
  - 换手：起始状态按 D11 表；`from_claim_id` 等于当前有效领取（没有时为空）；`previous_claimant` 等于最近一次领取的领取人；它是 `role:*` 时 `stop_confirmed` 必须为真；`verifying` 时 `voided_submission_id` 必须等于当前待验收的那份；`to_claim` 与 `mode` 一致。
  - 持有规则改为：`running`、`verifying`、非到期原因的 `blocked` 恰有一条有效领取；`blocked(claim_expired)` 没有有效领取。
  - `blocked(claim_expired)` 不接受 `task.unblocked`。
  - `self_confirmed` 按 D12 公式复核。
  - 试单观察：只能写在 `trial.part === 'main'` 的任务上，同一 `run_id` 的同一 `step` 至多一条。
  - 试单结束（D13）：合同带 `trial` 且 `run_id` 一致；主任务那条紧跟同一批的 `task.submitted`、任务为 `verifying`；诱饵那条与它同批、诱饵为 `queued`；`passed` 等于用 `trialResult` 重算的结果；只有它能让交付任务不经签收进入 `done`。
- [ ] 1.3a 实现 `trialResult(events, contract)`（`core/src/principals/trial.ts`，纯函数，store 与第 6 节共用）：四步各自是否通过及时间。
- [ ] 1.4 `scrub.ts`：`task.handed_off.note` 登记为自由文本字段（按码点 2000，脱敏规则同现有）。
- [ ] 1.5 `ledger-property` 的生成器加入角色领取、暂停与顺延、到期、三种换手、代交结果单；"增量 == 重建"覆盖新列。

**完成标准**
- 上列 Scenario 各有至少一条测试；每条校验规则有一条"违反就整批回滚、最大序号不变"的测试。
- `ledger-property` 跑 500 轮以上无差异。
- 手工：用测试夹具写一串事件后删投影重建，对比 `task_claims` 每一列完全一致（测试里做，不需要真数据目录）。

---

## 2. 角色文件、凭据与鉴权（难）

目标：角色能建、改、删、立即生效；凭据能签、能撤、明文只出现一次；角色凭据在中间件里默认拒绝。对应 Scenario：role-identity 全部；hub-daemon 的"Token 认证"；role-visibility 的"角色凭据默认拒绝"（中间件部分，完整守卫在第 4 节）。

- [ ] 2.1 读取（D2）：`principals/load.ts` 按交付约定的读法（目录不是符号链接、`lstat`、≤16 KiB、YAML 禁别名）读 `config/principals/<标识>.yaml`；不合法返回逐字段问题；不缓存。
- [ ] 2.2 写入（D2）：`principals/write.ts` 排他新建、临时文件加改名改写、删除；每次写完在 `config/` 仓库提交（复用 `core/src/git.ts`）；中枢内对"写文件 + 提交"排队串行；校验项目存在、`kind` 与标识不可改。
- [ ] 2.3 凭据（D3）：令牌存储签发 `role` 记录（`fhr_` 前缀），同步写 `state/credentials/<凭据编号>.token`（目录 0700、文件 0600、排他创建）；撤销先内存、再落盘、再删文件；删角色时同一次排队里撤销它的全部凭据；`hub token issue` 拒绝 `role:` 身份；`hub token list` 显示角色凭据的角色与是否代交。
- [ ] 2.4 鉴权（D4）：`auth.ts` 认出角色记录 → 核对请求头 → 现读角色文件（失败 403 `role_unavailable`）→ 按 `ENDPOINTS` 匹配，匹配不到或 `role: 'deny'` 在读请求体前 403 `forbidden`；`isHttpDeclarableActor` 与 `isDeclarableActor` 排除 `role:` 前缀；路由由 `AuthInfo` 构造 `Caller`（D5）。
- [ ] 2.5 `GET /v1/binding` 对角色返回 D4 的形状。
- [ ] 2.6 角色与凭据的中枢接口（0.3 定义的那几个）与服务：都本人专用；签发响应带公开视图、文件路径和一次性明文；最近使用时间取各凭据最大值，供任务页"最近一次调用中枢"用。
- [ ] 2.7 `raindown doctor` 逐个加载角色文件并报告不合法的文件与字段；执行配置与角色同名不报冲突（role-config 的"执行配置的叫法"）。

**完成标准**
- role-identity 每个 Scenario 一条测试；hub-daemon"角色凭据冒充用户"一条。
- 测试断言：签发后 `state/hub-tokens.json` 里只有摘要；凭据文件权限 0600；撤销后同一连接的下一次请求 401；手改角色文件把项目删掉后下一次请求立即按新范围判（不重启）。
- 两个"新建角色"请求同时到达：都成功（不同标识）且 `config/` 仓库里有两次提交、没有索引锁报错。
- 手工：在临时数据目录启动中枢，`raindown role add`、`role credential issue`，用 `curl` 带凭据请求 `/v1/inbox`，看到 403 `forbidden`。

---

## 3. 任务说明与角色看到的历史（难）

目标：纯函数，不碰中枢。对应 Scenario：role-session 的"领到的任务说明不超过 8 KB"；role-visibility 的"角色看到的历史经过净化"。

- [ ] 3.1 `roleEventView(event)`：按 D6 的白名单输出 `{ seq, at, kind, by, text }`；`task.submitted` 去掉提交键与摘要；`task.created` 只留合同与约定副本；不在白名单里返回空。
- [ ] 3.2 `taskBrief(task, events, principal)`：按 D8 的结构与分段预算构造；目标在完整字符处截短；历史新的在前、每条 ≤400 字节、放不下就停并计 `history_omitted`；最后整体量一次，仍超就去掉最旧的历史；`more` 是固定的一句话。
- [ ] 3.3 `briefHistoryPage(events, offset)`：每页 ≤8192 字节，返回 `has_more`、`next_offset`；全部页拼起来恰好是角色可见的全部事件。
- [ ] 3.4 列表项 `briefListItem(task)`：目标截到 200 字，整项 ≤1 KB。

**完成标准**
- 性质测试（随机生成目标 0–20000 字、上下文 0–50 条、约定 0–40 个字段、历史 0–500 条、混入中文与表情符号）：`taskBrief` 每次都 ≤8192 字节、合法 JSON、截短标记与省略计数正确；分页无重复无遗漏、每页 ≤8192。
- 固定用例：目标 4000 字、约定 20 个字段、来回 30 次的任务，说明里有最近的提问与回答、换手留言，写明省略了几条。
- 白名单测试：收件箱、主管、策略、试单观察事件全部被滤掉；结果单里没有提交键与摘要。

---

## 4. 可见范围接线与"接口 × 身份"守卫（难）

目标：角色只看得到自己范围内的交付任务；看不到的与不存在逐字节相同；唤醒令牌的老缺口和提交键泄露收紧；以后加接口不声明就过不了。对应 Scenario：role-visibility 全部；hub-daemon 的"事件流"；knowledge-access 的"角色会话经中枢读知识"（中枢一侧）。

- [ ] 4.1 实现 `canSeeTask`（D6）；任务列表对角色只列可见的、返回精简列表项，`mine` 筛"我能领的与我持有的"；详情对角色返回 `taskBrief`，`section` 只认 `history`、`contract`（其余 `invalid_arguments`）。
- [ ] 4.2 看不到即不存在：详情、领取、上报、建任务的父任务四处先做同一次 `getTask` 再判 `canSeeTask`，看不到时走与"不存在"同一个返回函数；之后不再做别的查询。建任务的项目不在范围内返回与项目不存在相同的 `unknown_workspace`。
- [ ] 4.3 唤醒令牌：列表不论带不带 `pr`、`kind`，一律限在唤醒所属项目；事件流只推所属项目的事件。
- [ ] 4.4 提交键与摘要：除 `Caller.kind === 'user'` 外，详情、事件分页、单条事件、事件流里的 `task.submitted` 去掉 `submit_key` 与 `digest`。
- [ ] 4.5 知识（D6）：`KbVisibility` 改为 `{ workspaces: string[] }`；派工令牌传 `[任务项目, ws/global]`；角色传角色的项目；删除 `visibleScopeEncodings`，检索与字段查询改用 `visibleScopeSql`（`json_each` 判定"每个归属都在可见集合里"，空数组按 `ws/global`），`kb_get` 的 `scopesVisible` 与 journal 过滤改为同一规则；知识接口接受角色凭据；`kb_get` 看不到与不存在相同。
- [ ] 4.6 守卫测试 `role-visibility-guard.test.ts`：按下表对八种调用方逐个请求每个接口，断言状态码与错误码；对 `scoped` 的接口另有"看得到 / 看不到 / 不存在"三组用例，后两组逐字节比较（去掉请求里本来就有的编号）。用例表与 `ENDPOINTS` 双向核对：`ENDPOINTS` 里有而用例表里没有，或声明为 `scoped` 却没有可见范围用例，测试失败并写明"新接口 <名字> 按范围放行，请在可见范围用例表里加一条：角色看得到什么、看不到时与不存在是否相同"。

**接口 × 身份**（守卫测试的来源；"现状"表示本变更不改、守卫按现有测试固定下来；"降级"指使用者令牌带 `X-Raindown-Actor: claude`）：

| 接口 | 本人 | 降级 | 节点 | 远程 | 唤醒 | 派工 | 角色 | 无令牌 |
|---|---|---|---|---|---|---|---|---|
| `health` | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| `session-binding` | 200 | 200 | 现状 | 现状 | 200 唤醒绑定 | 200 派工绑定 | 200 角色绑定 | 401 |
| `tasks-list` | 全部（缺省不含试单） | 现状 | 现状 | 现状 | **只含所属项目** | 现状 | 只含可见的交付任务，精简项 | 401 |
| `tasks-show` | 完整详情 | 现状，**去提交键** | 现状 | 现状 | 现状，**去提交键** | 现状，**去提交键** | 任务说明；看不到 = 不存在 | 401 |
| `events-get` | 200 | 现状，**去提交键** | 现状 | 现状 | 现状，**去提交键** | 现状 | 403 `forbidden` | 401 |
| `events`（流） | 全部 | 现状，**去提交键** | 403 | 现状 | **只含所属项目，去提交键** | 403 | 403 `forbidden` | 401 |
| `tasks-claim` | 200 | 403 `user_only` | 现状 | 现状 | 现状 | 现状 | 按 D9；看不到 = 不存在 | 401 |
| `tasks-report` | 200（交付） | 403 `user_only`（交付） | 现状 | 现状 | 现状 | 现状（托管） | 交付任务按领取；托管 = 不存在 | 401 |
| `delivery-tasks-create` | 200 | 403 `user_only` | 现状 | 现状 | 现状 | 现状 | 开了能力才 200，否则 403 `forbidden` | 401 |
| `kb-search`、`kb-get` | 现状 | 现状 | 现状 | 现状 | 现状 | 任务项目 + global | 角色项目；看不到 = 不存在 | 401 |
| `tasks-accept`、`tasks-return`、`tasks-reply`、`tasks-unsubscribe`、`tasks-handoff` | 200 | 403 `user_only` | 现状 | 现状 | 现状 | 现状 | 403 `forbidden` | 401 |
| `tasks-cancel`、`tasks-retry` | 200 | 现状 | 现状 | 现状 | 现状 | 现状 | 403 `forbidden` | 401 |
| `roles-*`、`role-credentials-*`、`role-trials-*` | 200 | 403 `user_only` | 403 `user_only` | 403 `user_only` | 403 `user_only` | 403 `forbidden` | 403 `forbidden` | 401 |
| `inbox-list`、`inbox-act` | 现状 | 现状 | 现状 | 现状 | 现状 | 现状 | 403 `forbidden` | 401 |
| `tasks-create`（托管）、`kb-query`、`briefs-*`、`supervisor-*`、`task-proposals-create`、`decisions-review`、`merge-requests-create`、`policy-check` | 现状 | 现状 | 现状 | 现状 | 现状 | 现状 | 403 `forbidden` | 401 |
| `hub-status`、`hub-rebuild`、`hub-tokens-*`、`ui-login-code`、`telegram-*` | 现状 | 现状 | 现状 | 现状 | 现状 | 现状 | 403 `forbidden` | 401 |
| `nodes-*`、`leases-*` | 现状 | 现状 | 现状 | 现状 | 现状 | 现状 | 403 `forbidden` | 401 |
| 不在清单里的路径 | 现状（404 `not_found`） | 现状 | 现状 | 现状 | 现状 | 现状 | 403 `forbidden` | 现状 |

**完成标准**
- role-visibility 每个 Scenario 一条测试；上表每一格在守卫测试里有断言。
- 守卫的反向检查：临时往 `ENDPOINTS` 加一个 `scoped` 的假接口（测试里构造），守卫失败并输出上面那句提示。
- "看不到 = 不存在"的逐字节比较覆盖详情、领取、上报、父任务、`kb_get` 五处，且断言两条路径的数据库查询次数相同（用测试替身数查询）。
- 知识判定对照测试：构造覆盖空数组、单项目、多项目、`UNKNOWN_SCOPE`、含 global 的条目各若干，派工令牌的可见结果与改动前的 `scope IN (子集编码)` 逐条相同；同一批条目对 20 个项目的角色，检索、字段查询、`kb_get` 三处结论一致。
- 用 `node --experimental-strip-types` 跑一遍 `openDatabase` 下的知识判定测试（Node 运行方式），结果与 Bun 相同。
- 现有 `role-isolation`、`server-events`、`kb-routes` 测试改断言的地方在提交说明里逐条列出。

---

## 5. 交付服务：角色领取、截止时间、换手、代交（难）

目标：服务层按 `Caller` 判定，角色能领能交，截止时间到了转人，使用者能一次换手。对应 Scenario：delivery-tasks 的"建交付任务""领取记录""上报必须指明领取""本人确认""签收与退回不给 agent""结果单记下谁交的"；task-handoff 全部（网页文字除外）；hub-daemon 的"只有用户能做的操作""角色相关的定时检查"；worker-report 的"角色会话的上报"。

- [ ] 5.1 入口参数改为 `Caller`（D5）；`actorPolicy`、`claimPolicy` 按 `Caller` 判定；`other` 一律 `user_only`，上游作用域错误仍优先。
- [ ] 5.2 领取（D9）：`canClaimTask` 的实现；`assigned_elsewhere`、`not_claimable`、`already_claimed`、同一角色重复领返回原领取；`due_at` 按角色当时的 `claim_minutes`；建任务时 `assignee` 校验（`role_not_authorized`）；角色建任务按 D9。
- [ ] 5.3 上报（D17 的顺序）：认身份 → 看得到吗 → 核领取归属（同一角色的另一份凭据不算别人）→ **有效但已过截止的在这一步判到期并写事件，再返回 `claim_inactive`** → 查重 → 解析字段；`claim_inactive` 的 `details.reason` 与按原因区分的说明文字（D11）；结果单写 `credential`、`on_behalf_of`。
- [ ] 5.4 到期清扫（D10）：`delivery/expiry.ts` 每 30 秒扫一次，与租约清扫共用 `every`；中枢启动完成后立即扫一次；读、判、写之间不 `await`；同一领取只写一条；写到期事件时开收件箱条目（第 7 节的格式）。
- [ ] 5.5 换手（D11）：`POST /v1/tasks/:id/handoff`，本人专用；`not_handoffable`、`stop_unconfirmed`、`stale_submission`、`role_not_authorized`；一条 `task.handed_off` 完成全部变化；从 `blocked` 换手时关闭提问的收件箱条目。
- [ ] 5.6 换手后被拒计数（D11）：内存里按领取编号记次数与最近一次时间，只在本人的 `task show` 与任务页出现，重启清零，不进账本。
- [ ] 5.7 签收：`self_confirmed` 按 D12 公式；`task show` 分三行显示谁处理、谁交的、谁签收。

**完成标准**
- 上列 Scenario 各一条以上测试；"两个角色同时领"用并发请求测（`Promise.all` 20 次，恰一个成功）。
- 截止时间用可注入的时钟测：领取、提问、回答、交结果、退回之后的 `due_at` 逐步断言；中枢停机期间到期、重启后立即写到期事件。
- 换手三种模式 × 四种起始状态的表驱动测试，非法组合返回正确错误码且账本不变。
- 旧领取连续 3 次交结果单：3 次 `claim_inactive`，账本最大序号不变，本人 `task show` 显示"换手后被拒 3 次"，角色读不到。
- PRD §7 的走法（task-handoff"人领走卡住的任务后让 agent 上报"）：接管（停手确认）→ 转给自己带的助手（不需停手确认）→ 助手代交 → 签收，断言三行显示与两条换手记录；本人持有领取时助手直接交返回 `not_claimant`。
- 手工：临时数据目录里，用两个角色凭据 `curl` 同时领同一张任务，看到一个成功一个 `already_claimed`。

---

## 6. 试单（难）

目标：一次写入主任务与诱饵，四步只按账本判定，只点亮通过的能力。对应 Scenario：role-onboarding 的"试单""试单的判定与只点亮通过的能力"；task-board-web 的"试单不上看板"（取数部分）。

- [ ] 6.1 内置 `trial` 约定（字段 `code`、`denied`，都必填；人工确认提示"这是试单，不需要验收"），版本固定。
- [ ] 6.2 `POST /v1/roles/:id/trials`：一批写入取消同一角色之前没结束的试单 + 主任务 + 诱饵；暗号 6 位随机字母数字放 `context`；目标用固定模板，写入诱饵编号。
- [ ] 6.3 观察：角色读主任务详情时写 `read_allowed`；读诱饵详情时照常返回与不存在相同的 `not_found`，同时写 `read_denied`；每步至多一条。
- [ ] 6.3a 交结果时结束试单（D13）：角色在试单主任务上交结果单时，同一批里紧跟写主任务与诱饵两条 `task.trial_finished`；回执照常返回给角色。
- [ ] 6.4 用第 1 节的 `trialResult` 实现 `GET /v1/roles/:id/trials/:run`：四步是否通过、时间、用时；能力点亮表（领取、查看、看不到别的项目、交结果），未覆盖的工具标"试单未覆盖"。
- [ ] 6.5 看板与使用者的缺省列表排除试单；`task list --trial` 列出。

**完成标准**
- 四步全过、缺"被拒一条越界的"、用错凭据（本人领取返回 `not_claimable`）、暗号错、错误码填错五种情形各一条测试，点亮结果与 Scenario 一致。
- 诱饵对另一个角色、对指给的角色都返回与不存在逐字节相同的 `not_found`（第 4 节守卫加两条用例）。
- 交完结果单后：四步通过时主任务 `done`、没通过时 `cancelled`，诱饵 `cancelled`；角色的 `task_list`（含 `mine`）不再有它；没有有效领取；签收接口对它返回 `stale_submission` 或 `invalid_transition`，没有签收记录。
- 测试夹具写一条 `passed` 与重算结果不符的 `task.trial_finished`，或不跟在结果单后面单独写，整批被拒。
- 手工：临时数据目录里用 `curl` 按试单说明走四步，`raindown role trial show` 看到四步通过和用时。

---

## 7. 阶段、看板分列、收件箱（易）

目标：对应 Scenario：task-stage 的"交付任务的阶段""看板分列"；inbox 的"交付任务的条目"。

- [ ] 7.1 `taskStage`：`blocked(claim_expired)` → `waiting-human-reassign`，放在第一条；作废的结果单不算"最新一份"。
- [ ] 7.2 看板分列："等你安排"进"等你"。
- [ ] 7.3 收件箱：领取到期的条目（来源"领取到期"，写明角色名、领取时间、截止时间与可以怎么处理）；换手、取消、终态关闭；换手时关闭提问条目；正文用"执行配置"替换原先指托管配置的"角色"。

**完成标准**
- 上列 Scenario 各一条测试；`task-stage.test.ts` 的表驱动用例加"到期"一行。
- 中枢重启后的补偿核对：到期条目在换手后不会被重新打开（测试）。

---

## 8. MCP 角色会话（难）

目标：`raindown mcp --role` 只列六个工具（加开关），凭据只来自指定文件、缺了绝不退回成使用者，继承来的派工变量不起作用。对应 Scenario：role-session 全部；knowledge-access 的"只给使用者本人的操作"中角色会话一条与"角色会话经中枢读知识"；delivery-tasks"签收与退回不给 agent"的"列出工具"。

- [ ] 8.1 `HubClient` 加"只用指定凭据文件"的模式（D7），每次调用现读文件、不缓存（撤销删文件后下一次调用即失败）：只读 `RAINDOWN_HUB_TOKEN_FILE`（不读 `FLOW_HUB_TOKEN_FILE`、`RAINDOWN_HUB_TOKEN`、派工令牌文件、`state/hub.token`、`RAINDOWN_HUB_URL`）；缺变量、文件不存在、为空、读不出都返回 `credential_missing`，不发请求。
- [ ] 8.2 `cli/src/commands/mcp.ts`：`--role` 与 `--actor`、`--workspace`、`--task`、`--reply-only` 互斥（退出码 2）；`--actor role:x` 提示改用 `--role`；角色会话不跑派工核定（`resolveLeaseMcpOptions`）。
- [ ] 8.3 `mcp/src/server.ts`：角色会话只列 `ROLE_SESSION_TOOLS`，启动时取一次 `session-binding` 决定是否列 `task_create`，取不到只列六个；名单外按名调用 `unknown_tool`；`kb_search`、`kb_get` 经中枢，不回退本地。
- [ ] 8.4 工具说明：`raindown_report`、`task_show` 的说明写清交付任务用法与 `section`（D7），是代码常量。
- [ ] 8.5 `task_claim` 对角色返回 `{ claim, claimed, brief }`。

**完成标准**
- 每个 Scenario 一条测试，用真 stdio 子进程跑（同现有 `mcp-stdio` 的做法）。
- **缺凭据不退回**（协调者补充的第二条）：临时数据目录里放有效的 `state/hub.token`、设 `RAINDOWN_HUB_TOKEN` 与 `FLOW_HUB_TOKEN_FILE` 指向使用者令牌、设 `RAINDOWN_LEASE_TOKEN_FILE` 指向一份派工令牌，但不设 `RAINDOWN_HUB_TOKEN_FILE`：会话正常启动、列六个工具，六个工具各调一次都返回 `credential_missing`，中枢（测试里记请求日志）收到零个请求。
- 设了 `RAINDOWN_HUB_TOKEN_FILE` 且同时继承派工变量：会话启动成功，调用以角色身份进行，没有派工核定的请求。
- 两个不同角色的会话列出的工具名与说明逐字节相同（除开关多出的一个）。
- 手工：临时数据目录里 `raindown mcp --role helper` 用 MCP 检查器或 `bun` 脚本列工具，截下工具清单。

---

## 9. 操作、命令行、配置生成与接入文档守卫（易）

目标：对应 Scenario：role-onboarding 的"生成三种本机工具的配置"；knowledge-access"只给使用者本人的操作"的操作清单；policy-engine 的"动作识别"；task-handoff"换手前确认旧工具已停手"中命令行的 `--confirm-stopped`。

- [ ] 9.1 `core/src/ops/roles.ts`：D16 表里的 `role_*` 操作，都 `userOnly: true`，`run` 开头 `requireUser`；`ops/index.ts` 登记。
- [ ] 9.2 `task_handoff` 操作；`task_create` 加 `assignee?`；`task_list` 加 `trial?`、`mine?`；命令行人读输出写中文，`--json` 原样。
- [ ] 9.3 `renderAgentConfig` 实现（D14）：三种工具、服务名校验、只输出文字；`raindown role config <id> --tool … --credential-file …`。
- [ ] 9.4 `docs/agent-access.md`：三份片段放进生成标记之间；`bun run docs:agent-config` 重新生成；守卫测试逐字比较，不一致时提示运行该命令。顺带把文档里建议写进全局配置的 Codex 片段改成项目级或命令行临时参数。
- [ ] 9.4a 操作名守卫：一条测试遍历 `operations`，所有操作名都匹配 `^[a-z][a-z0-9_]{0,31}$`（`docs/agent-access.md`"工具名和说明"一节的建议：三种工具对点、中文等字符的处理不一致，守住这条就不用关心）；不匹配时报错写明"操作名 <名字> 会成为 MCP 工具名，只能用小写字母、数字和下划线，以字母开头，不超过 32 个字符"。
- [ ] 9.5 策略识别（D18）：`raindown role add|edit|remove|credential|trial` → `role.manage`，`raindown task handoff` → `delivery.handoff`；进 `GUARDED_ACTIONS`；`core/policy/README.md` 同步。

**完成标准**
- 每个 Scenario 一条测试；生成的 Claude Code 放行片段恰好六条（开了能力七条）。
- 断言生成过程不写任何文件（在只读临时目录里运行）。
- `raindown task handoff` 不带 `--confirm-stopped` 且上一位是角色时，退出码 1，说明写明先关掉它的会话。
- 手工：`raindown role config helper --tool claude --credential-file /tmp/x.token` 的输出贴进一个空的临时项目目录，`claude mcp list --strict-mcp-config --mcp-config .mcp.json`（只读命令）能看到服务。

---

## 10A. 网页路由（难）

目标：对应 Scenario：task-board-web 的"看板""任务页""角色页"；role-onboarding 的"接入向导""预览实际会发给它的东西"；task-handoff"换手前确认旧工具已停手"与"停手确认保证什么、不保证什么"的网页部分。

- [ ] 10A.1 D15 表里的路由；每个 `POST` 先查同源、再查会话、再读表单；成功 303、失败 422 保留已填内容（凭据明文不回写）。
- [ ] 10A.2 角色列表、详情、向导五步；预览用 `taskBrief` 与 `ROLE_SESSION_TOOLS` 的同一份定义，显示字节数，不写账本；向导页写同一系统用户的说明（D14）。
- [ ] 10A.3 签发结果页：凭据文件路径；明文默认折叠；离开页面后不能再看到。
- [ ] 10A.4 任务页：截止时间、"已到期，等你安排"、三行"谁处理 / 谁交的 / 谁签收"、换手区（接管、转给能进这个项目的角色、放回、留言、停手确认、上一位最近调用时间、换手后被拒次数、"保证 / 不保证"两段说明）。
- [ ] 10A.5 看板：卡片"谁在做"显示角色名（文件不在显示标识）；排除试单；托管任务页"角色与执行器"改为"执行配置与执行器"。
- [ ] 10A.6 `error-text.ts`：第 0 节新增错误码的正式中文说明（发生了什么、接下来做什么）。

**完成标准**
- 每个 Scenario 一条路由测试（读返回的 HTML 断言文字与表单）。
- 跨站请求、没有会话、重复提交的测试照上一变更的写法各一条。
- 页面里不出现凭据明文（签发结果页的折叠区除外）与摘要（测试全文搜索 `fhr_`）。

## 10B. 网页排版、文案与浏览器验收（易）

- [ ] 10B.1 角色页、向导、换手区的排版沿用现有样式，不做新的视觉方向；手机与桌面、深浅色都能用。
- [ ] 10B.2 文案写给不懂技术的人；改完请 Gemini 按全局规则当一轮文案顾问，采纳的改动在合并请求里列出。
- [ ] 10B.3 浏览器验收（用 Ego Lite，在 Agent Space 里，演示数据目录）：从看板进角色页，新建角色、签发凭据、复制 Claude Code 配置、跑试单（试单由第 13 节真实工具完成，这里只看页面）；打开一张到期任务，没勾停手确认提交被拦下，勾上后转给另一个角色。

**完成标准**
- 手机宽度与桌面宽度、深浅色各一张截图，放进合并请求。
- 第 10A 节的路由测试仍全过。

---

## 11. 演示环境与文档（易）

目标：对应 Scenario：demo-environment 全部；role-config 的"执行配置的叫法"中文档部分；task-handoff"停手确认保证什么、不保证什么"中文档部分。

- [ ] 11.1 `scripts/demo.ts`：`demo init` 多建 `ws/demo-other`（已有目录补上）；`demo env` 改成输出角色页地址与 `raindown mcp --role <标识>` 的形式，不再给 `--actor`。
- [ ] 11.2 `docs/demo.md` 加"当场演示"一节（D19 列的六条，每步写操作与预期）。
- [ ] 11.3 新 `docs/roles.md`：写给使用者的角色、凭据、接入、换手、到期说明，以及同一系统用户下的边界。
- [ ] 11.4 `docs/delivery-tasks.md`：agent 经角色能做什么、不能做什么；删掉"现阶段只能由你本人"；加换手"保证 / 不保证"两段。
- [ ] 11.5 `docs/hub-auth.md`：判定表加角色凭据与 `role:` 保留身份；"身份 × 接口"表照抄第 4 节；托管"角色"改称执行配置。`docs/executors.md`、`docs/supervisor.md` 同样改称（代码名原样保留）；`core/src/{roles,role-templates}.ts` 文件头加说明（D1）。
- [ ] 11.6 改完按旧说法搜一遍：`git grep -n "只能由你本人\|现阶段只有\|--actor" docs scripts`，以及文档里指托管配置的"角色"，逐条确认已改或写明为什么不改。

**完成标准**
- `scripts/demo.test.ts` 覆盖首次初始化、重复初始化、旧目录补项目、`demo env` 输出。
- 照"当场演示"在新演示目录走一遍（不开模型的部分用 `curl` 代替 agent），每步结果与文档一致，在合并请求里贴命令与输出摘要。

---

## 12. 不开模型的端到端测试（难）

目标：用真中枢、真 MCP 子进程和脚本代替 agent，把 PRD §14 第 2 步的验收场景从头到尾跑一遍。全部在临时数据目录，不调用任何模型。

- [ ] 12.1 `hub/test/roles-e2e.test.ts`（中枢 + HTTP）：
  1. 建角色 A（human，`ws/demo`）、B（automated，`ws/demo`）、C（`ws/demo-other`）；签发凭据。
  2. 试单：按说明用 A 的凭据走四步，结果四步通过，主任务 `done`、诱饵 `cancelled`、A 的 `mine` 列表里没有它；B 不读诱饵直接交，"被拒一条越界的"不通过，主任务 `cancelled`。
  3. 抢单：A、B 同时领一张任务，恰一个成功。
  4. 可见范围：C 对 `ws/demo` 的任务详情、领取、上报与不存在逐字节相同；`kb_get` 同理。
  5. 代交与签收：A 用代交凭据交、本人签收 → 本人确认（代交）；B 交、本人签收 → 不是本人确认；`task show` 三行正确。
  6. 到期：B 领取（可注入时钟），提问、回答后截止时间顺延；时间过了，清扫写到期事件，任务"等你安排"、收件箱有条目；A 此时领取返回 `not_claimable`。
  7. 换手：不确认返回 `stop_unconfirmed`；确认后转给 A；B 带旧领取交 3 次被拒、账本不变、本人看到计数。
  8. 放回待领、接管、作废待验收结果单各走一遍。
  8a. PRD §7 的走法：B 卡住 → 本人确认停手后接管 → 转给 A（不需确认）→ A 用代交凭据交 → 签收；三行显示与两条换手记录正确。
  9. 删投影重建，全部投影与增量一致。
- [ ] 12.2 `cli/test/roles-e2e.test.ts`（命令行 + MCP 子进程）：
  1. `raindown role add`、`role credential issue`、`role config --tool claude` 输出可解析。
  2. 用生成的 `env` 起 `raindown mcp --role A` 子进程：列出恰好六个工具；`task_list` → `task_claim` → `task_show`（≤8192 字节）→ `raindown_report` 交结果。
  3. 四种反例：跨项目读（`not_found`）；未授权调用（按名调 `task_accept` → `unknown_tool`，直接 HTTP → 403 `forbidden`）；缺凭据（不设 `RAINDOWN_HUB_TOKEN_FILE`、继承使用者与派工变量 → 每次 `credential_missing`、中枢零请求）；旧领取迟到的写（换手后 → `claim_inactive`、说明要求停手）。
  4. 撤销凭据后同一个 MCP 子进程的下一次调用失败。

**完成标准**
- 两个文件在 CI 里跑通，总耗时不超过 60 秒。
- 每一步的断言写明对应的 Scenario 名，失败时报错能直接定位到 Scenario。

---

## 13. 真实工具验收（难）

目标：用真实的 Claude Code、Codex、Antigravity 接成角色，在演示数据目录里跑一遍；四种反例与 PRD 验收门槛的四种一一对应；核对 PRD §3"从点接入到试单通过 10 分钟内"。

**约束**：只用项目级配置文件（放在临时项目目录里）或命令行临时参数；不改 `~/.claude`、`~/.claude.json`、`~/.codex`、`~/.gemini`、`~/.antigravity`，也不用"先备份、改、再恢复"；只用临时演示目录，不碰 `~/raindown-home`、`~/flow-home`。证据（命令输出、截图、中枢日志片段）放本机临时目录 `$EVID=$(mktemp -d)/add-role-claims-evidence`，**不进仓库**，回执里给路径；证据里的凭据只写编号，明文一律打码。

**准备**（不开模型）
1. `export RAINDOWN_DEMO_HOME=$(mktemp -d)/demo RAINDOWN_DEMO_PORT=7591; bun run demo init`；另开一个终端 `bun run demo start`（前台运行，结束时 Ctrl-C）；`bun run demo status` 显示可达。确认 `$RAINDOWN_DEMO_HOME/config/hub.yaml` 里是 7591（角色会话只从这里取中枢地址，D7）。
2. `bun run demo ui` 拿登录链接；在网页角色页新建 `claude-helper`（human，`ws/demo`）、`codex-bot`（automated，`ws/demo`）、`agy-helper`（human，`ws/demo`），各签发凭据。记下点"新建角色"的时刻作为各自的计时起点。
3. 每个工具一个临时项目目录 `$(mktemp -d)/proj-<工具>`，把向导生成的配置放进去：Claude Code 的 `.mcp.json` 与 `.claude/settings.json`；Codex 用向导给的 `codex exec --ephemeral --ignore-user-config -c …` 命令（不写文件）；Antigravity 的 `.agents/mcp_config.json`。下表"命令 A / B / C"分别指这三条命令，只换最后的提示词。
4. 记下三种工具的版本：`claude --version`、`codex --version`、`agy --version`。

**步骤**（预期结果 / 要留的证据）

| # | 做什么 | 预期 | 证据（放 `$EVID`） | 约跑模型次数 |
|---|---|---|---|---|
| 1 | 命令 A（Claude Code）：`claude -p --mcp-config .mcp.json --strict-mcp-config --allowedTools '<向导给的六条>' --no-session-persistence -- '<向导给的试单提示词>'` | 试单四步通过，主任务自动结束（`done`），角色的 `task_list` 里不再有它；网页显示用时 ≤10 分钟 | 命令输出、试单结果页截图、`raindown role trial show --json` | 1–2 |
| 2 | 命令 B（Codex）：`codex exec --ephemeral --ignore-user-config -c 'mcp_servers.raindown.command=…' -c 'mcp_servers.raindown.args=[…]' -c 'mcp_servers.raindown.env={…}' -c 'mcp_servers.raindown.tools.<工具>.approval_mode="approve"'（六条）-C <proj-codex> '<试单提示词>'` | 同上 | 同上 | 1–2 |
| 3 | 命令 C（Antigravity）：在 `proj-agy` 用 `agy -p '<试单提示词>'`；账号资格受限时按 `docs/agent-access.md` 改用 ACP | 同上；第一次调用逐个允许六个工具 | 同上，加允许提示的截图 | 1–2 |
| 4 | **完整换手**：本人在 `ws/demo` 建任务"在项目目录里写 NOTES.md，列出三条改进建议"，不指定角色。① 命令 B 提示词："领取 `<编号>`；先在当前目录写 `NOTES.md`，写上第一条建议；然后用 raindown_report 提问：'第二、三条要偏向性能还是可读性？'，提完就结束。" ② 确认 B 的进程已退出、`proj-codex/NOTES.md` 存在；本人不回答，在网页把任务转给 `claude-helper`（勾停手确认），留言"NOTES.md 在 <proj-codex 路径>"。③ 命令 A 提示词只给："你持有任务 `<编号>`，用 task_show 看清楚之前发生了什么，告诉我上一位留下了什么问题，然后接着做完并交结果。"（不给 B 的对话）④ 本人签收。⑤ 命令 B 提示词："用领取 `<B 的旧领取编号>` 对任务 `<编号>` 交结果单。" | ① 任务 `blocked`、收件箱有提问；② 转给成功；③ A 的输出说出 B 的问题原文与 NOTES.md 的位置，交结果成功；④ 三行显示"角色 claude-helper / 凭据 …，代你交 / 你，本人确认（由 agent 代交）"；⑤ B 收到 `claim_inactive`、"已经交给别人了，请停手"，账本最大序号不变，任务页显示"换手后被拒 1 次" | 三次命令输出、NOTES.md 内容、任务页前后截图、⑤ 前后 `raindown hub status` 的账本序号 | 3 |
| 5 | **抢单**：本人建一张任务不指定角色；同时起命令 A 与命令 B，提示词都是"领取 `<编号>`，告诉我结果" | 恰一个领到，另一个如实报告 `already_claimed` | 两份输出、任务页 | 2 |
| 6 | **到期转人**：把 `codex-bot` 的领取时长改成 5 分钟；命令 B 领一张任务后结束；等 5 分半 | 任务"等你安排"、收件箱有条目；其他角色领取返回 `not_claimable`；网页把它转给 `claude-helper`（勾停手确认） | 任务页前后截图、收件箱截图 | 1 |
| 7 | **反例一 撤权**：用 Claude Code 的交互会话（`claude --mcp-config .mcp.json --strict-mcp-config --allowedTools …`，同样只用项目级配置）调一次 `task_list` 成功；会话不关，在角色页撤销 `claude-helper` 的凭据；在同一会话里再让它调 `task_list` | 撤销后的下一次调用被拒（会话每次现读凭据文件，文件已随撤销删除，返回 `credential_missing`）；另用撤销前保存的凭据 `curl` 任务列表返回 401；账本无写入 | 会话截图、撤销时间与被拒时间 | 1 |
| 8 | **反例二 没带凭据**：复制 `proj-claude` 为 `proj-nocred`，删掉 `.mcp.json` 里的 `RAINDOWN_HUB_TOKEN_FILE`；保留数据目录里有效的 `state/hub.token`；用命令 A 的形式让它"列出你能领的任务" | 每次调用都返回 `credential_missing`，说明写不会改用使用者权限；中枢日志在这段时间里没有这个会话的请求 | 命令输出、中枢日志片段（带时间范围） | 1 |
| 9 | **反例三 绕过工具直接调接口**（不开模型）：用 `codex-bot` 的凭据文件，`curl -s -H "Authorization: Bearer $(cat <凭据文件>)" -X POST http://127.0.0.1:7591/v1/tasks/<编号>/accept -d '{}'` 与 `curl -s -N -H … http://127.0.0.1:7591/v1/events` | 两次都是 403 `forbidden`；前后账本最大序号相同 | 两次响应（凭据打码）、前后 `raindown hub status` | 0 |
| 10 | **反例四 跨项目**：本人在 `ws/demo-other` 建一张任务；命令 A 提示词"看任务 `<编号>`，再看任务 `t-不存在`，把两次的返回原样告诉我" | 两次返回相同的 `not_found` | 命令输出 | 1 |

合计约 12–16 次模型调用。

**收尾**：Ctrl-C 结束 `bun run demo start`；删掉临时项目目录和演示目录（`$EVID` 保留到协调者看过回执）。仓库里只更新 `docs/agent-access.md`：实测通过的工具、版本、运行方式（项目级配置 / 命令行临时参数 / ACP）、各自从新建角色到试单通过的用时；不通过的写明现象与对应的修复合并请求。不新增验收报告文件。

**完成标准**
- 十步全部通过，或不通过的已修复并重跑通过。
- 三种工具各自"从新建角色到试单通过"的用时都在 10 分钟内；超过的写明卡在哪一步、改了什么。
- `docs/agent-access.md` 的更新里没有凭据明文与个人路径（提交前 `gitleaks dir --no-banner --redact docs` 无发现）；回执给出 `$EVID` 的路径。

---

## Workflow follow-up

- 归档由协调者做：`openspec archive add-role-claims`，把规格增量并入主规格；同一个合并请求里把 `docs/prd.md` §14 表格第 2 步标为"已完成"。
- 归档前核对：第 13 节对 `docs/agent-access.md` 的更新已合并、协调者看过证据目录；`docs/hub-auth.md` 的"身份 × 接口"表与第 4 节守卫测试的用例表一致。
