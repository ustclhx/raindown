# Tasks

## 分工与依赖

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 1 | 定死数据结构和接口 | 难 | — |
| 2 | 账本：投影、校验、节点排除 | 难 | 1 |
| 3 | 交付约定与检查器 | 易 | 1 |
| 4 | 交付服务与中枢接口 | 难 | 2、3 |
| 5 | 操作、命令行与"本人专用"标记 | 易 | 1（经中枢的命令行测试等 4 合并后补，见 5.6） |
| 6 | 阶段与看板分列 | 易 | 1 |
| 7 | 网页 | 易 | 4、6 |
| 8 | 端到端测试 | 难 | 2–7 全部 |

第 1 节合并后，2、3、5、6 四节可以并行；4 等 2、3；7 等 4、6；8 最后。每节一个合并请求，提交前 `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过。设计决策编号见 `design.md`（D1–D14）。

所有测试用临时目录与临时 `RAINDOWN_HOME`；不读写真实数据目录。

---

## 1. 定死数据结构和接口（难）

目标：所有 schema、事件、接口定义、错误码一次定死，仓库照常编译、现有测试全过，行为不变。之后各节只实现、不改这里的形状（要改须回到本节的规划再议）。

- [ ] 1.1 `packages/core/src/ledger/task.ts`：按 D1 拆出 `managedContract`（现有字段 + `kind: 'managed'`）与 `deliveryContract`，`taskContract` 改为按 `kind` 的联合；导出 `ManagedContract`、`DeliveryContract`、`ManagedTaskView`、`isManagedTask`；`taskView` 增加 `deliverable`（固定副本或 `null`）与 `claim`（有效领取摘要或 `null`）。
- [ ] 1.2 新目录 `packages/core/src/deliverables/`：`schema.ts`（约定名、四种字段、检查条目、观察期、约定全文 strict schema，见 D2）；`version.ts`（规范 JSON 与 `deliverableVersion`）；`types.ts`（`CheckerDef`、`CheckOutcome`、`SheetProblem`、`pinnedDeliverable = { name, version, spec }`，见 D3）。检查器实现不在本节。
- [ ] 1.3 新文件 `packages/core/src/ledger/delivery.ts`：`claimId`、`credential`（本节只有 `{ kind: 'user' }`）、`claimView`、证据引用文法、结果单输入、`NormalizedField`、检查结果、`submissionView`、`submissionReceipt`（D4、D5）。
- [ ] 1.4 `packages/core/src/ledger/events.ts`：新增 `task.claimed`、`task.submitted`、`task.checked`、`task.accepted`、`task.returned` 的载荷、作用域与 `TASK_EVENT_RULES`；`task.created` 载荷加可选的 `deliverable`；`TASK_TRANSITIONS.verifying` 加 `running`，`checkTaskEvent` 规定只有 `task.returned` 能走这条边（D9）。
- [ ] 1.5 `packages/core/src/ledger/worker-report.ts`：`ready` 的 `deliverables` 与新增 `fields`、`idempotency_key` 都改为可选，二者恰好有一个；返回数据改为 `{ seq: number | null, attempt?, submission? }`（D6）。
- [ ] 1.6 `packages/core/src/ledger/protocol.ts`：`createTaskRequest` = 托管合同去掉 `kind`；新增 `createDeliveryTaskRequest`、领取 / 签收 / 退回的请求与返回 schema、`ENDPOINTS`（`tasks-create-delivery`、`tasks-claim`、`tasks-accept`、`tasks-return`，见 D13）、12 个新错误码及其 HTTP 状态；`showTaskData` 加 `delivery` 段；`listTasksQuery` 加 `kind`；发给节点的领取结果改用 `ManagedTaskView`。
- [ ] 1.7 `packages/core/src/ledger/stage.ts`：`taskStageSchema` 加 `unclaimed`（"待领"）；新增类型 `BoardColumn = 'waiting_you' | 'todo' | 'doing' | 'done'` 与列名常量。派生逻辑不在本节（第 6 节），本节 `taskStage` 对交付任务先返回现有结果即可。
- [ ] 1.8 `packages/core/src/ops/operation.ts`：`Operation` 加 `userOnly?: true`；新增 `requireUser(ctx)`。效果不在本节（第 5 节）。
- [ ] 1.9 `packages/hub/src/ledger/`：`tasks` 表加 `kind`、`deliverable_json` 两列（直接改建表语句，不写列迁移）；`apply` 的 `task.created` 写入这两列；store 新增 `getManagedTask(id)`、`queuedManagedTasks()`。中枢建托管任务时在合同里补 `kind: 'managed'`。
- [ ] 1.10 机械收窄：所有读取托管专有字段的代码（`packages/hub`、`packages/node`、`packages/core` 约 30 个文件，用 `rg "contract\??\.(executor|role|requires|verify|inputs|cwd|timeout_s|retry|no_progress_minutes|origin_instruction)"` 找全）改用 `getManagedTask` / `queuedManagedTasks` / `isManagedTask`；节点服务的 `tryGrant`、`refreshRoles` 改用 `queuedManagedTasks()`。测试里直接构造的合同与事件补 `kind: 'managed'`。只做类型收窄，不改行为。
- [ ] 1.11 `bun run schemas:gen` 更新 `schemas/`（新事件、约定、新接口）。

**完成标准**
- 四项检查全过；现有测试不删、不放宽断言（因补 `kind` 而改字面量的除外）。
- 新增单元测试：交付合同拒收 `executor`（task-ledger "交付任务带执行器"）；`checkTaskEvent` 只允许 `task.returned` 走 `verifying → running`、`task.claimed` 只能从 `queued` 来；`deliverableVersion` 对键顺序不同但内容相同的两份约定给出同一版本、内容不同给出不同版本；`workerReportRequest` 对 `ready` 同时给 `deliverables` 与 `fields` 拒收。
- 合并请求说明里列出 1.10 改动过的主管相关文件，并说明只是取任务方式的机械替换。

---

## 2. 账本：投影、校验、节点排除（难）

- [ ] 2.1 `packages/hub/src/ledger/schema.ts`：按 D4、D5 建 `task_claims`、`task_submissions` 及索引；加入 `PROJECTION_TABLES`、`PROJECTION_KEYS`、`SOFT_COLUMNS`。
- [ ] 2.2 `packages/hub/src/ledger/apply.ts`：五个新事件的投影；`task.accepted`、`task.failed`、`task.cancelled` 结束该任务的有效领取（`end_reason` 取 `done / failed / cancelled`）；`task.cancelled` 把待定提交置为 `void`；`rowToTask` 填 `deliverable` 与 `claim`。
- [ ] 2.3 `packages/hub/src/ledger/store.ts` 校验（D9）：按种类拒收（`wrong_task_kind`）；把"有活动租约"的判断换成"有持有者"（托管看租约、交付看领取）；交付任务上共用事件的额外限制；`task.claimed` 不能有已有效的领取；`task.submitted` 的 `claim_id` 必须是有效领取、`submit_key` 本任务未用过；`task.checked / accepted / returned` 的 `submission_id` 必须是本任务的待定提交；交付任务的 `task.created` 必须带固定的约定副本。
- [ ] 2.4 store 读取：`activeClaim(taskId)`、`taskClaims(taskId)`、`taskSubmissions(taskId)`、`submissionByKey(taskId, key)`、`pendingSubmission(taskId)`。
- [ ] 2.5 `packages/hub/src/ledger/scrub.ts`：按 D10 补 `FREE_TEXT_FIELDS`。
- [ ] 2.6 节点排除的测试（`packages/hub/test/nodes.test.ts` 或新文件）：node-protocol 两个 Scenario。

**完成标准**
- Scenario：task-ledger "交付任务不能被派工""托管任务不能被退回""没有领取的交付任务不能解除卡住""两种任务混合重放"；node-protocol "队列里只有交付任务""两种任务混在队列里"。
- `ledger-property.test.ts` 的事件生成器加入交付任务的事件序列（建、领、交、查、退回、再交、签收、取消、失败重试），"增量 == 重建"对新表成立。
- 同一张任务连续两次追加 `task.claimed`：第二次被拒，表中只有一条有效领取。
- 提交的自由文本含疑似密钥时，入账后被遮蔽，`digest` 不变。

---

## 3. 交付约定与检查器（易）

- [ ] 3.1 `packages/core/src/deliverables/checkers.ts`：登记表 `CHECKERS`，实现 `required_fields`（intake）与 `human_confirm`（review）（D3）。加载与检查函数都接受可注入的登记表参数（缺省为 `CHECKERS`），供测试注入假检查器。
- [ ] 3.2 `packages/core/src/deliverables/load.ts`：`loadDeliverable(home, name, registry?)` → `Result<PinnedDeliverable>`（`unknown_deliverable`、`invalid_deliverable` 带逐条问题，含 `unknown_checker`、`invalid_check_params`、交叉校验、`no_review_check`、16 KiB 上限）；`listDeliverables(home)` 列出每个文件是否合法。
- [ ] 3.3 `packages/core/src/deliverables/sheet.ts`：`normalizeSheet(spec, input)`（D5 的规范化与结构问题）、`sheetDigest`、`runChecks(phase, sheet, spec, registry?)`。
- [ ] 3.4 `packages/core/src/init.ts`：`REPO_FILES.config` 加 `deliverables/general.yaml`（D2 的内容）。`packages/cli/src/commands/doctor.ts`：逐个加载约定并报告。
- [ ] 3.5 `schemas/config/` 增加约定文件的 JSON Schema。

**完成标准**
- Scenario（在加载与检查函数层面测）：deliverable-spec "字段类型不在允许范围内""约定不存在""引用未登记的检查器""必填字段引用不存在的字段""没有任何验收检查""必填字段为空白""人工确认""一份约定写错"；raindown-home "首次初始化""已有数据目录补齐默认约定"。
- `normalizeSheet` 覆盖：未知字段、文本超长、选项不在列表、数值越界与非整数、三种证据写法与非法写法（`..`、绝对路径、`ftp://`）。
- 手工：在临时数据目录 `raindown init` 后打开 `config/deliverables/general.yaml`，内容可读、注释是中文；把参数改错后 `raindown doctor` 指出问题。

---

## 4. 交付服务与中枢接口（难）

- [ ] 4.1 新目录 `packages/hub/src/delivery/`：`service.ts` 实现建任务、领取、交结果单（D5 九步）、提问 / 卡住 / 失败、签收、退回（D8）。本变更"只有 user"的判断集中在 `actorPolicy` 与 `claimPolicy` 两个函数。读、判、写之间不 `await`；检查器登记表可注入。
- [ ] 4.2 路由：`POST /v1/delivery-tasks`、`/v1/tasks/:id/claim`、`/v1/tasks/:id/accept`、`/v1/tasks/:id/return`（后两者挂 `userOnly()`）；`packages/hub/src/worker-report/routes.ts` 先读任务再按种类分流，托管路径（派工令牌、PR 核对、限额、`task.reported`）不改；用派工令牌调交付任务返回 `forbidden`。在 `packages/hub/src/app.ts` 挂载，确认 `packages/hub/src/server/auth.ts` 的默认拒绝对绑定令牌、派工令牌仍然生效。
- [ ] 4.3 `packages/hub/src/ledger/tasks.ts`：`replyTask`、`cancelTask`、`retryTask` 按 D7 分流；`getTask` 返回 `delivery` 段；`listTasks` 支持 `kind`。
- [ ] 4.4 `packages/hub/src/inbox/reactor.ts`：关闭表加 `task.accepted`；交付任务卡住条目的标题与正文不引用角色、执行器、节点。

**完成标准**
- Scenario：delivery-tasks 全部（MCP 相关的三条"agent 建任务""agent 领取""列出工具"留给第 5 节；这里用 user token 声明 `X-Raindown-Actor: claude` 走接口验证 `user_only`）；worker-report "用派工令牌上报交付任务""托管任务带结果单字段""交付任务带网址交付物"，以及原有 Scenario 仍过；deliverable-spec "建任务后修改约定""重放后副本不变""带观察期的约定""首次初始化后直接建任务"。
- 用注入的假检查器各测一次：review 检查 `fail` → 中枢写 `task.returned`、任务回 `running`；全部 `pass` → 中枢写 `task.accepted`、`self_confirmed` 为假。
- 并发：`Promise.all` 同时发两次领取，只有一条 `task.claimed`，另一次得到现有领取；同时发两份不同内容、同一幂等键的结果单，一份成功、一份 `submission_conflict`。
- 提问 → 收件箱出现条目 → 经收件箱回复 → 任务回 `running`、条目关闭、领取仍有效。

---

## 5. 操作、命令行与"本人专用"标记（易）

- [ ] 5.1 新文件 `packages/core/src/ops/delivery.ts`：`task_create_delivery`（`task new`，位置参数为目标）、`task_claim`、`task_accept`（`userOnly`）、`task_return`（`userOnly`，位置参数 `id reason`），加入 `ops/index.ts`。
- [ ] 5.2 `raindown_report`：透传 `fields`、`idempotency_key`；被拒收时人类可读输出逐行列出字段名与问题。`task_show` 的人类可读输出按 D13 显示交付段；`task_list` 加 `--kind`。
- [ ] 5.3 给 D12 名单上的八个操作加 `userOnly`，`run` 开头改用 `requireUser(ctx)`（替换各自手写的判断）。
- [ ] 5.4 `packages/mcp/src/server.ts`：所有会话的工具列表过滤掉 `userOnly`，按名字调用也拒绝。
- [ ] 5.5 守卫测试（`packages/mcp/test/`）：三种会话列工具都没有 `userOnly` 操作；带标记的操作集合恰好等于 D12 的名单，不等时报错说明"新增本人专用操作要加 `userOnly: true` 并更新这份名单"。
- [ ] 5.6 第 4 节合并后补：经临时中枢的命令行测试——`task new`、`task claim`、`report ready --file`（缺项时退出码 1、逐行输出问题）、`task return`、`task accept`、`task show`。

**完成标准**
- Scenario：knowledge-access "MCP 会话看不到本人专用操作""命令行由本人调用"；delivery-tasks "agent 建任务""agent 领取""列出工具"；task-stage "只看待领的任务"（命令行过滤）。
- `raindown task --help` 列出 `new / claim / accept / return`，说明文字写给不懂技术的人。

---

## 6. 阶段与看板分列（易）

- [ ] 6.1 `packages/core/src/ledger/stage.ts`：交付任务的阶段分支（D11），只看该任务的事件；托管任务逻辑不动。
- [ ] 6.2 `boardColumn(task, stage)` 纯函数与列名。
- [ ] 6.3 `task_list` 的 `--stage unclaimed` 与 `waiting-human` 过滤对交付任务生效（排序沿用现有）。

**完成标准**
- Scenario：task-stage "没人领的交付任务""交付任务等验收""卡住的交付任务""只看等我的任务"（含交付任务），以及原有"委托中的授权"仍过。
- 用事件序列逐一断言：建 → 待领 / 待领列；领 → 工作中 / 进行中；交（等人看）→ 等人审阅 / 等你；退回 → 工作中 / 进行中；提问 → 等人回答 / 等你；签收 → 无阶段 / 完成。

---

## 7. 网页（易）

- [ ] 7.1 `packages/hub/src/ui/`：按 D14 新增看板、新建任务、任务页与各表单路由；`UiAppDeps` 加交付服务、任务服务与约定列表。页头加"看板""需要我的"两个链接。
- [ ] 7.2 交结果表单按约定副本生成（四种字段），带渲染时生成的 `idempotency_key`；签收 / 退回表单带 `submission_id`；失败时 422 重渲染并保留已填内容、问题标在字段旁。
- [ ] 7.3 `app.css` 只加分列布局需要的类；不写内联脚本与样式；动态文字转义并先 `redactSecrets`。
- [ ] 7.4 测试（`packages/hub/test/ui.test.ts` 风格，带会话 cookie 与 Origin）。

**完成标准**
- Scenario：task-board-web 全部。
- 手工：用临时数据目录起中枢（若 `add-local-demo` 已合并则用 `bun run demo`），`raindown ui` 登录，从看板点进去走一遍 建 → 领 → 漏填被拒 → 补齐 → 退回 → 补交 → 签收；看地址栏与页面标题；把浏览器窗口缩到手机宽度再看一遍看板和任务页；交结果后在同一页刷新不重复提交。截图附在合并请求里。

---

## 8. 端到端测试（难）

新文件 `packages/hub/test/delivery-e2e.test.ts`（或仓库已有的端到端位置），只用临时数据目录，不启动节点、不调用任何模型。

- [ ] 8.1 全流程：`raindown init` → 起中枢 → 经命令行操作建交付任务 → 领 → 交缺项被拒（账本无新事件）→ 补齐交 → 退回（写原因）→ 原样重交拿到已退回的回执 → 改后重交 → 经网页路由签收 → 任务 `done`、"本人确认"；中途一次提问并经收件箱回答。
- [ ] 8.2 约定改动：建任务 A 后改 `general.yaml` 加必填字段，再建 B；A 不要求新字段、B 要求；两者版本不同。
- [ ] 8.3 重启一致：记下全部投影与 `task show` 输出 → 停中枢 → 重新打开同一数据目录 → 执行重建 → 投影逐表相等、`task show` 输出相同。
- [ ] 8.4 模拟节点只领托管任务：同一中枢里排一张交付任务和一张 `executor:fake` 托管任务，用测试里的模拟节点（现有 `packages/hub/test/nodes.test.ts` 的做法）领取：领到托管任务并跑到 `done`；再次领取等待后为空；交付任务始终 `queued`、账本里没有它的 `task.started`。
- [ ] 8.5 内核不依赖模型：断言 `packages/core`、`packages/hub`、`packages/mcp` 的 `package.json` 依赖中没有任何模型开发包（若仓库已有同类检查则复用）。

**完成标准**
- 8.1–8.5 全过，并在合并请求说明里写明本节覆盖了 task-ledger "两种任务混合重放"、node-protocol 两条与 delivery-tasks 主流程。
- 全部完成后执行 `openspec validate add-delivery-tasks` 通过（`--strict` 只会报一条警告：task-ledger "状态机" 的现有正文已超过 500 字，修改它时按规矩保留原文，不能为此删减）。
