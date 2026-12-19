# Tasks

## 分工与依赖

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 0 | 工具改名：`task_create` 让给交付任务，托管改 `task_create_managed` | 难（Opus） | — |
| 1A | 约定、领取、结果单的基础类型与版本 | 难（Opus） | 0 |
| 1B | 合同、托管创建请求、任务提案草稿、节点领取、建表与读取、机械收窄 | 难（Opus） | 1A |
| 1C | 事件、状态边、两套上报解析器、接口与错误码、阶段枚举、操作标记、生成文件 | 难（Opus） | 1B |
| 2 | 账本：投影、种类与身份校验、旧账本识别、脱敏 | 难（Opus） | 1C |
| 3A | 约定加载、检查器、结果单规范化与摘要 | 难（Opus） | 1C |
| 3B | 初始化、体检与默认约定 | 易（Sonnet） | 2、3A |
| 6 | 阶段纯函数与看板分列 | 易（Sonnet） | 1C |
| 5A | 本人专用标记、MCP 过滤、策略识别与守卫 | 难（Opus） | 1C |
| 4 | 交付服务、中枢接口、收件箱、主管与策略范围 | 难（Opus） | 2、3A、6 |
| 5B | 新操作、命令行文案、命令行联测、使用说明 | 易（Sonnet） | 4、5A、6 |
| 7B | 网页路由：会话、同源、表单转换、重复与过期请求 | 难（Opus） | 4 |
| 7A | 网页模板与样式 | 易（Sonnet） | 7B |
| 8 | 端到端测试 | 难（Opus） | 全部 |

合并顺序：0 → 1A → 1B → 1C 依次合并，是共同前置。之后 2、3A、6、5A 四节并行；3B 等 2 与 3A；4 等 2、3A、6；5B 与 7B 在 4 之后并行（5B 还等 5A）；7A 等 7B；8 最后。

每节一个合并请求，提交前 `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；现有测试不删、不放宽断言（因补 `kind` 或改工具名而改字面量的除外）。设计决策编号见 `design.md`（D0–D15）。所有测试用临时目录与临时 `RAINDOWN_HOME`，不读写真实数据目录。

### 独占文件（并行的几节不改同一个文件）

| 节 | 只有这一节能改 |
|---|---|
| 2 | `packages/hub/src/ledger/{schema,apply,store,scrub}.ts`、`packages/hub/test/ledger-*.test.ts`、`packages/hub/test/role-isolation.test.ts` |
| 3A | `packages/core/src/deliverables/{checkers,load,sheet,secrets}.ts` 与 `packages/core/test/deliverables-*.test.ts` |
| 3B | `packages/core/src/init.ts`、`packages/cli/src/commands/doctor.ts`、`packages/core/test/init.test.ts` |
| 6 | `packages/core/src/ledger/stage.ts`、`packages/core/test/task-stage.test.ts` |
| 5A | `packages/core/src/ops/operation.ts`、现有的本人专用操作（`ops/tasks.ts` 中的 `task_reply`、`task_unsubscribe`，`ops/proposals.ts`、`ops/workspace.ts`）、`packages/mcp/src/server.ts`、`packages/core/src/policy/actions.ts`、`packages/core/test/policy.test.ts`、`packages/node/test/precheck.test.ts`、`packages/mcp/test/*` |
| 4 | `packages/hub/src/delivery/`、`packages/hub/src/ledger/{tasks,routes}.ts`、`packages/hub/src/worker-report/routes.ts`、`packages/hub/src/inbox/{reactor,blocked}.ts`、`packages/hub/src/supervisor/{delegation,projection,report}.ts`、`packages/hub/src/policy/service.ts`、`packages/hub/src/app.ts`、`packages/hub/src/server/run.ts`（服务组装部分） |
| 5B | `packages/core/src/ops/{delivery,report,index}.ts`、`ops/tasks.ts` 中的 `task_show`、`task_list`、`packages/cli/test/tasks-hub.test.ts`、`docs/delivery-tasks.md` |
| 7B / 7A | `packages/hub/src/ui/` 下新增的看板与任务页文件、`ui/app.tsx`、`ui/static/app.css`、`server/run.ts` 的网页接线、`packages/hub/test/ui-*.test.ts` |

`packages/core/src/index.ts`、`core/schema/index.ts`、`core/ledger/index.ts` 的导出由 1A–1C 一次预留好，之后各节不再改。

---

## 0. 工具改名（难）

目标：MCP 工具 `task_create` 改名为 `task_create_managed`，命令行 `raindown task create --file` 与 `POST /v1/tasks` 不变，不留别名。本节结束后 `task_create` 这个名字暂时不存在，第 5B 节把它给交付任务。行为不变，主管照样能建托管任务。

- [ ] 0.1 `packages/core/src/ops/tasks.ts:29` 操作名改为 `task_create_managed`，命令名仍为 `task create`（操作名与命令名分开定义，见 `core/ops/operation.ts:34–50`）；`ops/tasks.ts:28–59` 的角色检查、`core/ops/binding.ts:8–14,47–71` 的绑定与自动补 parent 继续只作用于它。
- [ ] 0.2 `packages/core/src/policy/actions.ts:59` 键改为 `task_create_managed: 'task.create'`；`core/policy/README.md:107` 同步。
- [ ] 0.3 注释与说明里的工具名：`core/ops/binding.ts:10`、`core/ops/operation.ts:28,60`、`mcp/src/server.ts:44`、`cli/src/commands/mcp.ts:25`、`core/role-templates.ts:101,136`（supervisor 模板里"用 task_create 建任务"改为新名）、`node/src/claude-sdk.ts:155,198,1565`。核对执行器的工具放行名单（`RAINDOWN_MCP_AUTO_ALLOWED`、`readRoleMayUse`）里没有它，保持走审批。
- [ ] 0.4 **不改**下列内部统计值和事件取值，它们表示"主管建托管任务这一类动作"，不是工具名：`core/ledger/events.ts:659` 的 `observed_action.action` 枚举、`core/ledger/supervisor-api.ts:210`、`hub/supervisor/observe.ts:16,22`、`hub/supervisor/report.ts:75,193`、`hub/ledger/tasks.ts:981`、`cli/src/commands/supervisor.ts:242` 的统计键；只把 `cli/src/commands/supervisor.ts:242` 和 `core/schema/supervisor.ts:79` 中给人看的文字改成"建托管任务"。
- [ ] 0.5 测试里的工具名改为 `task_create_managed`：`packages/mcp/test/binding.test.ts:96–145,240,286–289`、`mcp/test/lease-binding.test.ts:34`、`cli/test/mcp-parity.test.ts:28`、`cli/test/tasks-hub.test.ts:213`、`cli/test/supervisor-wake-e2e.test.ts:51–52,112,133,170,428,438`、`node/test/claude-sdk-review.test.ts:678–787`、`node/test/claude-sdk.test.ts:514,555–573,1845–1850`、`node/test/precheck.test.ts:531–550`、`node/test/supervisor-policy.test.ts:60`、`core/test/policy.test.ts:129–162,794–804`、`core/test/policy-supervisor.test.ts:563–566`。**不改**：`core/test/policy-mandate.test.ts:50–54`（测旧名 `mcp__flow__task_create` 归一，保留）、`core/test/ledger-events.test.ts:326`、`hub/test/supervisor-observe.test.ts:1013`、`hub/test/supervisor-task-create.test.ts:1467–1496`（统计值）。
- [ ] 0.6 文档：`docs/hub-auth.md:304,309`、`docs/executors.md:177,457,659,663,714,804`、`docs/secrets.md:68`、`docs/supervisor.md:153,401`。`docs/prd.md:85` 本来就把 `task_create` 列给交付任务，不改。

**完成标准**
- `git grep -nP 'task_create(?![a-z_])' packages docs` 只剩 0.4 列出的统计值、0.5 列出的不改测试与 `docs/prd.md`。
- 主管经 MCP 调 `task_create_managed` 能建托管任务（`supervisor-wake-e2e.test.ts` 改名后照常通过）；调 `task_create` 返回 `unknown_tool`。
- 策略：`mcp__raindown__task_create_managed` 识别为 `task.create`，`tool:*` 不能放行，显式 `task.create` 规则可以。
- 改名后原样保留的场景由改过名的现有测试守住：knowledge-access "自动填 parent"（`mcp/test/binding.test.ts`）、"CLI 与 MCP 结果一致""中枢未运行时检索知识库"；executor-claude-sdk "worker 写 journal""worker 创建任务需要审批"（`node/test/claude-sdk.test.ts:563–573`，托管工具部分）；pr-acceptance "默认需要批准""开启自动合并""自主唤醒不自动合并""驳回唤醒 supervisor""批准失败不留下批准记录""合并任务挂在审查任务下""supervisor 直接建合并任务"（调 `task_create_managed` 得 `role_not_allowed`）；policy-engine "命令映射""通配规则不能放行合并""通配规则不能放行受保护的工具"（托管部分）"策略文件的变体写法""合并永远不委托""别名不能绕过受保护动作""旧 MCP 限制继续生效"（`policy-mandate.test.ts:50–54` 的旧名归一不改）。

---

## 1A. 基础类型（难）

- [ ] 1A.1 新目录 `packages/core/src/deliverables/`：`schema.ts`（约定名、四种字段、检查条目、观察期、strict 全文 schema、短文本上限合计 ≤20000，见 D2）；`version.ts`（补缺省值、键排序规范 JSON、SHA-256 前 16 位）；`types.ts`（`CheckerDef`、`CheckOutcome`、`SheetProblem`、`PinnedDeliverable = { name, version, spec }`，见 D3）。
- [ ] 1A.2 新文件 `packages/core/src/ledger/delivery.ts`：`claimId`、`credential`（本期只有 `{ kind: 'user' }`）、`claimView`、证据引用文法、`NormalizedField`、检查结果、`submissionView`、`submissionReceipt`（不含 `submit_key`、`digest`）（D4、D5）。
- [ ] 1A.3 导出与配置 schema 一处登记：`core/src/index.ts`、`core/schema/index.ts:34–65`、`core/ledger/index.ts:34–57` 预留 deliverables 与 delivery 的全部导出（之后 3A、5B 不再改这三个文件）；约定文件的 JSON Schema 登记进 `core/schema/index.ts` 由生成脚本输出到 `schemas/config/`（生成脚本不会自动发现新文件，须登记）。

**完成标准**
- 单元测试：键顺序不同、内容相同的两份约定版本相同，内容不同版本不同；schema 拒收 `type: script`（问题含字段路径）、未知键、不合法的约定名与字段名、短文本上限合计超过 20000；字段可以叫 `summary`、`idempotency_key`。
- `bun run schemas:check` 通过，`schemas/config/` 里有约定文件的 schema。

---

## 1B. 合同与托管入口（难）

- [ ] 1B.1 `core/ledger/task.ts`：从**同一个不带 `kind`、不带跨字段校验**的 `managedContractBase` 派生：`managedContract` = base + `kind: 'managed'` + 现有跨字段校验（`task.ts:709–717,776–785`）与 fake 限制；`deliveryContract`（strict，`kind: 'delivery'`，固定副本由中枢写入）；`taskContract` 为按 `kind` 的联合。导出 `isManagedTask`、`ManagedTaskView`。不能对带校验的 schema 用 `.omit()`（会抛错）。
- [ ] 1B.2 `core/ledger/protocol.ts:498–512`：`createTaskRequest` 也从 base 派生，保留"不能提交 `origin_instruction`、可以带 `instruction_seq`、`cwd` 限制"三条；新增 strict 的 `createDeliveryTaskRequest`（拒收 `executor`、`role` 等托管字段与 `deliverable` 副本）。
- [ ] 1B.3 任务提案：新增不带 `kind` 的 `taskProposalDraft`，`events.ts:672–682` 的 `task_proposal.created.draft` 改用它；`hub/supervisor-tools/task-proposals.ts:189–199,262–272,340–357` 的提交、接受、重建、再次接受都走它，接受时由中枢补 `kind: 'managed'`。
- [ ] 1B.4 节点：`protocol.ts:859–889` 的 `leaseGrant.contract` 收窄为 `managedContract`，令牌、租约、恢复信息不动；`node/src/executor.ts:149,242` 等参数同步收窄。
- [ ] 1B.5 `hub/ledger/schema.ts` 的 `tasks` 表加 `kind TEXT NOT NULL`、`deliverable_json TEXT`（直接改建表语句）；`apply` 的 `task.created` 写入；`hub/ledger/store.ts:558` 的 `rowToTask` 同时返回 `deliverable` 与 `claim`（托管任务都为 `null`，交付任务本节先返回 `null` 的领取）；store 新增 `getManagedTask`、`queuedManagedTasks`。中枢建托管任务时补 `kind: 'managed'`。
- [ ] 1B.6 机械收窄：读取托管专有字段的源码（31 个文件，用 `git grep -nE "contract\??\.(executor|role|requires|verify|inputs|cwd|timeout_s|retry|no_progress_minutes|origin_instruction)" -- packages` 找全）改用 `getManagedTask` / `queuedManagedTasks` / `isManagedTask`；节点分配（`hub/nodes/service.ts:796–803,854–863` 两处遍历队列）改用 `queuedManagedTasks()`。测试里直接构造的合同与事件补 `kind: 'managed'`（18 个测试文件）。

**完成标准**
- 四项检查全过，现有测试全过（含 `hub/test/ledger-tasks.test.ts:365` "已完成的任务不能再运行"）。
- 新增：存储合同与创建请求对"相对 `cwd`、`instruction_seq`、`origin_instruction`"的接受结果与改前一致（存储/请求依次为 接受/拒绝、拒绝/接受、接受/拒绝）；task-ledger "交付任务带执行器"在请求 schema 与存储合同两层分别拒收，错误含字段名；任务提案提交 → 接受 → 重建 → 再次接受都成功且建出托管任务；节点领取结果只含托管合同。
- 合并请求说明列出改动过的主管相关文件，说明只是取任务方式的替换。

---

## 1C. 事件与接口（难）

- [ ] 1C.1 `core/ledger/events.ts`：新增 `task.claimed`、`task.submitted`、`task.checked`、`task.accepted`、`task.returned` 的载荷与规则（D5、D9）；`task.created` 加可选 `deliverable`；`task.blocked` 加可选 `no_delegate`；`TASK_TRANSITIONS.verifying` 加 `running`，只有 `task.returned` 能走；导出交付任务允许的事件集合常量供 store 使用。
- [ ] 1C.2 `core/ledger/worker-report.ts`：现有 `workerReportRequest` **保持严格不变**（托管路由、`task.reported`、节点待消费报告继续用它）；新增 `deliveryReportRequest`（D6）；`raindown_report` 的操作输入为两者字段的并集、只做基本类型校验。
- [ ] 1C.3 `core/ledger/protocol.ts`：交付建任务、领取、签收、退回的请求与返回；`ENDPOINTS` 加四个接口并带 `userOnly` 标记（签收、退回、回复、取消订阅）；D13 的 16 个错误码及 HTTP 状态（`idempotency_conflict` 不再落到 500）；`showTaskData` 加 `delivery` 段，`hub/ledger/tasks.ts:351–359` 的 show 组装同步给出 `delivery: null`；`listTasksQuery` 加 `kind`。
- [ ] 1C.4 `core/ledger/stage.ts`：`taskStageSchema` 加 `unclaimed`；新增 `BoardColumn` 类型与列名常量（派生逻辑在第 6 节）。
- [ ] 1C.5 `core/ops/operation.ts`：`Operation` 加 `userOnly?: true`，新增 `requireUser(ctx)`（效果在 5A）。
- [ ] 1C.6 `bun run schemas:gen` 更新 `schemas/`。

**完成标准**
- `packages/core/test/ledger-events.test.ts:510–515,591–601,682` 的事件全集补上五个新事件，各有合法样本，非法变迁（如 `task.claimed` 不从 `queued`、`task.failed` 从 `verifying`）被拒。
- worker-report "托管任务带结果单字段"在解析层：托管解析器对只带 `fields`、`fields` 与 `deliverables` 都带、两者都没带的 `ready` 都拒收；交付解析器在所有状态拒收 `deliverables` 与 `handback`，`fields`、`idempotency_key` 只在 `ready` 可用。
- 旧路由与节点行为不变（现有 worker-report 测试全过）。

---

## 2. 账本（难）

- [ ] 2.1 `hub/ledger/schema.ts`：按 D4、D5 建 `task_claims`、`task_submissions`（`UNIQUE (task_id, claim_id, submit_key)`、`checks_json` 可空）及索引；加入 `PROJECTION_TABLES`、`PROJECTION_KEYS`。
- [ ] 2.2 旧账本识别（D10）：打开账本、写入任何东西之前检查 `tasks` 表缺 `kind` 列或 `events` 里有不带 `kind` 的 `task.created`，返回 `ledger_incompatible` 与"请换一个新的数据目录"的提示，不删、不改（`schema.ts:101` 的 `IF NOT EXISTS` 与 `store.ts:343–368` 的打开流程都要在它之后）；导出检查函数供 3B 的 doctor 使用。
- [ ] 2.3 `hub/ledger/apply.ts`：五个新事件的投影；`task.claimed` 写 `started_at` 不增 `attempt`；`task.accepted` 写 `finished_at`；`task.accepted / failed / cancelled` 结束有效领取；`task.cancelled` 把待定提交置 `void`；`rowToTask` 填交付任务的有效领取。
- [ ] 2.4 `hub/ledger/store.ts` 的 `validateAt`（D9）：对已存在的任务**先核种类再判状态**（`store.ts:689–692,1048–1064`），交付任务只接受允许集合内的事件，其余及托管任务上的五个交付事件一律 `wrong_task_kind`；交付任务共用事件的额外限制（`task.blocked` 只从 `running` 且必须 `basis: reported`、`no_delegate: true`、不带节点字段；`task.unblocked` 必须带 `reply_id`；`task.failed` 只从 `running`；`task.requeued` 只能 `manual` 且只从 `failed`；`task.cancelled` 不带 `result`、`node_id`）；身份与关联（`claimed` 的 actor 等于 `claimant` 且无有效领取；`submitted` 的 actor 等于领取人、领取有效、版本等于副本、键未用过；`checked` 只能 `hub` 写；`accepted / returned` 的 actor 是负责人、提交待定且已有检查、`self_confirmed` 与身份一致）；持有者不变式只对交付任务，`task.unblocked` 按种类核验；交付任务的 `task.created` 必须带副本且版本可复算。
- [ ] 2.5 store 读取：`activeClaim`、`taskClaims`、`taskSubmissions`、`submissionByKey(taskId, claimId, key)`、`pendingSubmission`；列表查询贯通 `kind`（`store.ts:1907–1938`）；看板完成列查询（按 `finished_at` 倒序、先按项目过滤再取 50 张）。
- [ ] 2.6 `hub/ledger/scrub.ts`：D10 的自由文本加入 `FREE_TEXT_FIELDS`，并在 `scrub.ts:126–166` 的长度表登记上限。

**完成标准**（节点测试直接用合法事件建交付任务，不依赖第 4 节）
- task-ledger "已完成的任务不能再运行"（托管）照常；"排队中的任务只能因隔离不可用而卡住"：`role-isolation.test.ts:202,350` 正反例照常，交付任务连中枢写也被拒。
- "交付任务不能被派工"：对 `queued` 交付任务分别写 `task.started`、`lease.granted`，都得 `wrong_task_kind`（不是 `invalid_transition`），状态与最大序号不变。"托管任务不能被退回"：托管 `verifying` 写 `task.returned` 得 `wrong_task_kind`。
- "没有领取的交付任务不能解除卡住"：用故障夹具让领取失效，`task.unblocked` 被拒，状态与序号不变；另测合法的回复（`replied` + `unblocked`）同批原子写入。
- "冒名提交整批回滚"：合法 `claimed` 加非领取人的 `submitted` 同批，整批回滚；另测非 `hub` 写 `checked`、无检查记录就 `accepted`、`self_confirmed` 与身份不符、无 `no_delegate` 的 `blocked`、无 `reply_id` 的 `unblocked`、`verifying` 时 `failed`、非 `failed` 时 `requeued`，各自被拒。
- 同一任务连续两次 `task.claimed`：第二次被拒，只有一条有效领取。task-ledger "交付任务被领取"：只有 `task.claimed`、没有 `task.started`；"等验收时报失败"：`verifying` 写 `task.failed` 被拒；"用旧数据目录启动"见下面的旧账本一条。
- 现有场景照常：task-ledger "状态变化留下事件"（托管）"已完成任务被评论恢复""取消运行中的任务""查看已完成任务的结果"、task-assignment "查看派工""重跑崩溃的审查"、task-interaction "交互式任务的回复""无头任务的回复"。
- node-protocol "队列里只有交付任务"：等待超时返回空，交付任务仍 `queued`，无 `task.started`、无租约；"两种任务混在队列里"：交付任务先入队，fake 节点领到托管任务并完成，交付任务不变。
- `ledger-property.test.ts:527–535` 的生成器加入交付事件序列（建、领、交、查、退回、再交、签收、取消、失败重试），"增量 == 重建"对新表成立（task-ledger "混合账本重建"的账本层部分）。
- 旧账本：用旧建表语句造一个账本，打开时得到 `ledger_incompatible`，文件内容（哈希）不变。
- 脱敏：提交的结论与文本字段含已登记密钥时，原始事件与投影里都被遮蔽，`digest` 不变。

---

## 3A. 约定加载与结果单（难）

- [ ] 3A.1 `core/deliverables/checkers.ts`：登记表 `CHECKERS = { required_fields, human_confirm }`（D3），按 `Object.hasOwn` 查找；加载与检查函数都接受可注入的登记表（测试用）。
- [ ] 3A.2 `core/deliverables/load.ts`：`loadDeliverable(home, name, registry?)`：`lstat` 只认普通文件，符号链接、目录按不存在；16 KiB 上限；YAML 禁用别名；schema → 检查器名 → 参数 → 交叉校验 → 至少一条 review 检查 → 密钥检查（`secrets.ts`，按 `core/ledger/redact.ts:318–333` 查已登记值与高置信疑似值，不回显）；`listDeliverables(home)` 列出每个文件是否合法。
- [ ] 3A.3 `core/deliverables/sheet.ts`：`normalizeSheet(spec, input)`（结构问题不丢弃，D5）、`sheetDigest`、`submitKey`（`'k:'` 与 `'d:'` 两类分开编码）、`runChecks(phase, …)`；结构化值（证据、选项、键）含密钥给 `secret_suspected`。

**完成标准**（函数层面；创建时的错误码在第 4 节再测）
- deliverable-spec "字段类型不在允许范围内"（拒 `script`，问题含字段路径）、"约定不存在"、"引用未登记的检查器"（`run_shell`）与"检查器名是对象自带的属性名"（`constructor`）、"必填字段引用不存在的字段"（指出 `report`）、"没有任何验收检查"（只有 intake 检查时报缺验收）、"必填字段为空白"（空白 `output` 报缺；"数值字段填 0"通过）、"人工确认"（`needs_human` 带原提示）、"约定是指向别处的链接"、"约定里写了密钥"（错误中无该值）；超过 16 KiB、YAML 别名被拒。
- `normalizeSheet`：未知字段、文本超长、选项不在列表、数值越界与非整数、三种证据写法与非法写法（`..`、绝对路径、`ftp://`）都报结构问题，不会被丢掉后得到"干净"的结果；键顺序不同的同一内容摘要相同；同一字符串作为显式键与作为摘要得到的提交键不同。

---

## 3B. 初始化与体检（易）

- [ ] 3B.1 `core/init.ts`：`REPO_FILES.config` 加 `deliverables/general.yaml`，内容逐字取 D2 的默认文件；已有同名文件不覆盖，补写时在报告里列出。
- [ ] 3B.2 `cli/src/commands/doctor.ts`：逐个加载约定，坏文件报文件名与原因，好文件列为合法；调用第 2 节的旧账本检查，报"请换一个新的数据目录"。

**完成标准**
- raindown-home "首次初始化"：在 `core/test/init.test.ts:20,55,68` 已验目录与仓库的基础上，补 `general.yaml` 存在、能被 `loadDeliverable` 加载、两个字段且 `output` 必填（deliverable-spec "首次初始化后直接建任务"的文件部分）。
- raindown-home "已有数据目录补齐默认约定"：在 `init.test.ts:187` 旧初始化回归的基础上，补缺失文件被补写并报告、已有约定与其他文件不变。
- deliverable-spec "一份约定写错"：一好一坏，doctor 同时给出坏文件名与原因、好文件合法。
- 手工：临时数据目录 `raindown init` 后打开 `general.yaml`，注释是中文、读得懂。

---

## 6. 阶段纯函数与看板分列（易）

只改 `core/ledger/stage.ts` 与纯函数测试。`--stage` 过滤枚举随 1C 自动扩展，`core/ops/tasks.ts:68–69` 直接转发，`hub/ledger/tasks.ts:1035–1075` 已按阶段筛选，命令行联测归 5B。

- [ ] 6.1 交付任务的阶段分支（D11），在托管的派工折叠**之前**判断；只看最新一份提交。
- [ ] 6.2 `boardColumn(task, stage)` 纯函数。

**完成标准**
- task-stage "委托中的授权"（`core/test/task-stage.test.ts:133–160`）照常；"没人领的交付任务"为 `unclaimed` 而非 `queued`；"交付任务等验收"：最新一份待审才是等人审阅，第一份已退回、任务 `running` 时为工作中；"卡住的交付任务"：提问与其他卡住都在等你列，回答后进行中。
- 事件序列逐一断言阶段与列：建 → 待领 / 待领列；领 → 工作中 / 进行中；交 → 等人审阅 / 等你；退回 → 工作中 / 进行中；提问 → 等人回答 / 等你；签收、失败、取消 → 无阶段 / 完成。

---

## 5A. 本人专用与策略识别（难）

- [ ] 5A.1 给已有的五个本人专用操作（`task_reply`、`task_unsubscribe`、`kb_proposals_accept`、`kb_proposals_reject`、`resource_transfer`）加 `userOnly: true`，`run` 开头改用 `requireUser(ctx)` 替换手写判断。`inbox_act` 不加（按动作授权）。`task_accept`、`task_return` 在 5B 定义时带上标记。
- [ ] 5A.2 `mcp/src/server.ts`：任何会话先过滤掉 `userOnly` 操作，再建按名查找表；按名调用返回 `unknown_tool`。
- [ ] 5A.3 `core/policy/actions.ts`（D13）：命令前缀 `raindown task new` → `delivery.create`、`raindown task claim` → `delivery.claim`、`raindown task accept` / `return` → `delivery.decide`；工具映射 `task_create` → `delivery.create`、`task_claim` → `delivery.claim`、`task_accept` / `task_return` → `delivery.decide`；三个新动作进入 `GUARDED_ACTIONS`。
- [ ] 5A.4 守卫测试（D12）：用记录调用的假中枢客户端，以 MCP 身份逐个调用所有操作，凡调用带 `userOnly` 接口的操作必须带标记；`RAINDOWN_TOOL_ACTIONS` 中映射到 `task.reply`、`proposal.decide`、`resource.transfer`、`delivery.decide` 的工具必须带标记；报错写明"新增只给本人的操作，在定义里加 `userOnly: true`"。

**完成标准**
- knowledge-access "MCP 会话看不到本人专用操作"：未绑定、唤醒绑定、任务绑定三种会话列工具都没有带标记的操作，按名调用返回 `unknown_tool`，`inbox_act` 仍在；"收件箱按动作授权"：`claude` 批准别人的条目得 `user_only` 且无事件，忽略自己发起的条目成功（沿用 `cli/test/inbox.test.ts:91–108`、`hub/test/inbox-actions.test.ts:259–292`）。
- 调整 `mcp/test/server.test.ts:74–83`、`cli/test/mcp-parity.test.ts:157–188`、`cli/test/task-reply.test.ts:153–178` 的工具等价断言，保留"命令行非本人被拒、拒绝后无副作用"。
- 策略：以 `core/test/policy.test.ts:794–804`、`node/test/precheck.test.ts:531–550` 为基准，`raindown task new / claim / accept / return` 不再只识别为 `tool:Bash`；`raindown task create` 仍是 `task.create`；policy-engine "交付任务的命令"、"通配 MCP 规则不能放行领取"、"经命令行签收"；"通配规则不能放行受保护的工具"补 `task_create` 与显式 `delivery.create` 规则；"旧 MCP 限制继续生效"对两个新工具名都成立。

---

## 4. 交付服务与中枢接口（难）

- [ ] 4.1 `hub/delivery/service.ts`：建任务（上游检查 → `actorPolicy` → 创建防重 → 项目、父任务、保留前缀 → 读约定 → 同步复查键与父任务 → 写，D13）、领取（`claimPolicy`）、交结果（D5 四步）、提问 / 卡住 / 失败（D6）、签收与退回（D8）。"只有 user"集中在 `actorPolicy`、`claimPolicy`；读、判、写之间不 `await`；检查器登记表可注入。
- [ ] 4.2 路由：`POST /v1/delivery-tasks`、`/v1/tasks/:id/claim`、`/accept`、`/return`；`ENDPOINTS` 上带 `userOnly` 的统一挂 `userOnly()`；`hub/worker-report/routes.ts` 先认证、读种类再选解析器，交付分支体积上限 128 KiB，托管分支（派工令牌、分支与 PR 核对、32 KiB、`task.reported`）不改，派工令牌访问交付任务 `forbidden`。在 `hub/app.ts` 挂载。
- [ ] 4.3 托管建任务入口（`hub/ledger/tasks.ts:477–493,575–592,910–914,925–963`）：同键命中时核可见范围、项目与种类，跨种类或跨项目 `idempotency_conflict`，不返回原任务。
- [ ] 4.4 `hub/ledger/tasks.ts`：`replyTask`、`cancelTask`、`retryTask` 按 D7 分流（交付分支在上游错误之后统一查本人）；`getTask` 给出 `delivery` 段；`listTasks` 的 `kind` 贯通到 store。
- [ ] 4.5 收件箱（`hub/inbox/reactor.ts:387–411,501–503,647–649,715–716,751–771`、`blocked.ts:4–14`）：交付任务重试不产生派工提醒；关闭表与即时、重启两处补偿都认 `task.accepted`；交付卡住条目来源写"领取人上报"，`other` 列出缺什么、试过什么，不引用角色、执行器、节点。
- [ ] 4.6 主管只看托管任务（D7）：`hub/supervisor/delegation.ts:262–291` 候选排除交付任务，`projection.ts:219–234,271–274` 只统计托管，`report.ts:165` 不把交付任务归为"未知执行器"。
- [ ] 4.7 `hub/policy/service.ts:111–118,167–188` 只扫描托管任务。
- [ ] 4.8 `hub/server/run.ts:219–230,339–383` 组装交付服务。

**完成标准**（经中枢接口测；身份用 user token，冒用身份用 `X-Raindown-Actor`）
- deliverable-spec：建任务层面的"字段类型不在允许范围内""约定不存在""引用未登记的检查器""必填字段引用不存在的字段""没有任何验收检查"都无事件；"人工确认"：交齐后同批 `task.checked` 有 `needs_human` 与原提示；"建任务后修改约定"：A、B 版本不同、交单判定不同；"重放后副本不变"：临时目录里移走约定文件后重建，A 仍能按副本交单；"带观察期的约定"：签收后立即 `done`；"首次初始化后直接建任务"：不指定约定时固定 `general`。
- delivery-tasks："负责人不是本人" `owner_not_allowed` 无任务；"使用者领取" `claimed`、`running`、show 里有领取人、凭据与有效标记；"重复领取"串行与 `Promise.all` 并发都返回原编号、`claimed: false`、只有一条事件；"不能领取的状态" `done` 后 `not_claimable` 不复活；"交齐"提交与检查同批，逐条核 `pass` 与 `needs_human`；"冒用身份"（声明 `claude` 带正确领取编号交结果）返回 `user_only`、响应不含字段问题、无事件，另用受控身份夹具（注入允许第二个身份领取的 `claimPolicy`）测 `not_claimant`、用别的任务的领取编号测 `claim_not_found`；"缺两项"两条逐字段问题、状态与序号不变；"补齐后用原键重交"修正后成功（被拒的请求不占键）；"证据里有密钥"返回 `secret_suspected`、不回显、无事件；"网络重试"在 `verifying` 与 `done` 时重试都返回同编号、`duplicate`、无事件；"同键不同内容"串行与并发都只有一份成功、另一份 `submission_conflict`；"被退回后原样重交"两次不带键返回原编号与退回原因、任务仍 `running`，"换键原样再送审"成为新提交；"不同任务使用相同的键"两张都成功，且与建任务的幂等键互不影响；"提问后得到回答"选项、回答、领取不变、show 可见、条目关闭；"报无需处理"返回 `report_status_unsupported` 并说明可用做法，`progress` 同样；"需要人看"状态与阶段；"退回再补交再签收"两份历史、退回理由与决定人；"不带提交编号"在接口层是 `invalid_arguments`；"对着旧编号签收或退回"签收与退回都 `stale_submission`、第二份仍待验收；"自己交自己签"事件 `self_confirmed` 与 show；"冒用身份调用接口"声明 `claude` 的签收、退回都 403 `user_only` 且不写；"取消进行中的交付任务"直接 `cancelled`、无 `task.cancel_requested`；"取消等验收的交付任务"结果单 `void`；另测 `blocked` 时取消后条目关闭；"agent 取消交付任务"在接口层（声明 `claude`）`user_only`；"重试失败的交付任务"回 `queued`、新领取编号不同、旧编号请求 `claim_inactive`；"失败重领后旧请求迟到"返回 `claim_inactive`，新一轮仍 `running`。
- 身份与可见性：唤醒令牌、派工令牌、节点、声明他人身份的 user token 调用领取、交结果、取消、重试，上游作用域错误优先、其后 `user_only`；不可见与不存在返回相同；授权前不泄露字段问题、版本或键是否存在。
- 创建防重："重复建交付任务"同种同项目返回原任务（约定文件删掉后仍成功）；"跨种类重复"先交付后托管、先托管后交付两个方向都 `idempotency_conflict`（409）且不返回原任务；task-ledger "跨 workspace 重复"冲突；"项目不存在" `unknown_workspace`；父任务不存在与跨项目；保留前缀；请求伪造 `deliverable` 副本被拒；`task.created` 记下创建者、来源与策略版本。
- 其他能力的新场景：task-interaction "回答交付任务的提问"；task-assignment "卡住的交付任务不能重试"；task-mandate "交付任务不收策略变化"（现有"删除了一条代批规则"照常）；hub-daemon "冒用身份签收"（现有"AI 批准自己的审批请求"照常）。
- task-ledger "缺少 workspace""workspace 未定义"补交付入口（`ledger-tasks.test.ts:116,149` 已验托管）；"交付任务带执行器"在接口层拒收；"两种任务同一账本"接口列表两类都有并标种类，按种类过滤。
- worker-report："为别的任务上报"补 `forbidden` 码（`worker-report.test.ts:149–165`）；"普通进展"启动反应器后无唤醒、无条目；"用派工令牌上报交付任务"真实派工令牌跨到交付任务 `forbidden` 无事件；"无需处理"（托管）照常；"托管任务带结果单字段"在路由层 `invalid_arguments`、无事件、假 GitHub 客户端记录零次调用；"交付任务带网址交付物"拒 `deliverables` 与 `handback`、提示改用字段、序号不变；"有效的托管交付物仍被核对"：有效托管 `ready` 的分支核对与并发复查照常。
- 主管："启用代答的项目里交付任务提问"无 `task.reply_delegated`、无唤醒、条目直接推送，托管任务照旧委托；"reply 唤醒不能建交付任务" `reply_only_wake`。
- 收件箱："卡住条目写明缺什么"；"失败重试后签收不留提醒"包括重启中枢后的补偿。
- 密钥与大小：`context`、证据、选项、`idempotency_key` 含密钥被拒且不回显；自由文本在事件、投影、失败回显中都被遮蔽，原文重交仍命中；三个各 4000 字的中文文本字段能交，超过 128 KiB 被拒；托管 32 KiB 不变。

---

## 5B. 操作、命令行与使用说明（易）

- [ ] 5B.1 `core/ops/delivery.ts`：`task_create`（命令 `task new <goal>`）、`task_claim`、`task_accept`（`userOnly`，`--submission-id` 必填）、`task_return`（`userOnly`，位置参数 `id reason`，`--submission-id` 必填），加入 `ops/index.ts`。
- [ ] 5B.2 `core/ops/report.ts:6–18`：说明改为"向中枢上报托管任务的进展，或交付任务的结果单、提问、卡住与失败"；被拒收时错误 `message` 逐行列出"字段名：问题"（失败时 `human` 不运行，见 `cli/output.ts:23–35`），`--json` 保留 `details.problems`。命令写法一律 `raindown report --file result.json`。
- [ ] 5B.3 `task_show` 人类可读输出显示交付段（约定名与版本、观察期"本版本不生效"、领取、结果单、检查、决定与"本人确认"）；`task_list` 加 `--kind`。
- [ ] 5B.4 新增 `docs/delivery-tasks.md`（D13），写给不懂技术的人；`raindown task --help` 的说明同样。

**完成标准**（经临时中枢的命令行与 MCP 联测）
- delivery-tasks "使用者建任务"：`raindown task new` 真实创建一次，核合同、固定副本、`queued`；"agent 建任务"：`claude` 会话能看到 `task_create`，调用得 `user_only`、无事件；"使用者领取"经命令行；"agent 领取"：`codex` 会话 `task_claim` 得 `user_only`，任务仍 `queued`；"缺两项"：`raindown report --file result.json` 退出码 1、两行问题、状态不变，`--json` 有结构化问题；"提问后得到回答"经 `raindown task reply`；"退回再补交再签收"经命令行；"退回不写原因"：缺参数退出码 2、空白原因被拒、状态不变；"不带提交编号"：`raindown task accept <id>` 退出码 2、任务仍 `verifying`；"agent 取消交付任务"：`claude` 会话 `task_cancel` 得 `user_only`；"自己交自己签" show 显示"本人确认"；"列出工具"：三种会话列表与按名调用 `task_accept`、`task_return` 都不可用。
- knowledge-access "MCP 会话看不到本人专用操作"补齐 `task_accept`、`task_return`；"旧的托管载荷发给新工具"：带 `role`、`executor` 调 `task_create` 得 `invalid_arguments` 并提示 `task_create_managed`；"中枢未运行时建任务"两个工具都 `hub_unavailable`。
- task-ledger "两种任务同一账本"：`raindown task list` 两类都有并标种类，`--kind` 过滤；"查看已签收的交付任务"：`raindown task show` 列出每份结果单、检查结果与签收人。task-assignment "交付任务没有派工"：领、失败、重试、再领后 show 列出两条领取、没有派工、`attempt` 不变。
- executor-claude-sdk "worker 创建任务需要审批"补 `task_create`（交付）：进入审批，批准前不建任务。
- task-stage "只看等我的任务"：在 `cli/test/tasks-hub.test.ts:164–196` 托管三类的基础上加交付任务混排与分页；"只看待领的任务"：`--stage unclaimed` 只列交付待领，排除托管队列。
- 守卫测试（5A.4）对新操作照常通过。

---

## 7B. 网页路由（难）

- [ ] 7B.1 D14 的路由：每个路由自己检查会话；每个 `POST` 先查同源 Origin 与会话再读表单（`hub/ui/app.tsx:78–100,165–171,215–235` 全局只有 Host 与安全头，不能依赖）；身份固定 `user`、渠道 `web`。
- [ ] 7B.2 表单转换：`field.<name>` 与控制字段 `_summary`、`_key`、`_claim`、`_submission`、`_reason` 分开；每次渲染生成新的 `_key`；体积上限 128 KiB；成功 303 回任务页，失败 422 重渲染并保留输入、问题标在字段旁。
- [ ] 7B.3 看板取数用第 2 节的完成列查询；在 `hub/server/run.ts` 接上网页依赖。

**完成标准**（带会话 cookie 与 Origin 的路由测试）
- task-board-web "刚建的交付任务"定位到待领列的实际卡片与链接，按项目筛选；"等待验收"等你列与等人审阅同卡；"进行中显示领取人"不含节点信息；"完成列取最近结束的"（60 张、旧任务刚完成在前、失败与取消在列、切项目）；"选错约定"先渲染再改坏文件，422、具体问题、保留目标、无创建；"查看已签收的任务"两份历史、原因、签收人与本人确认、终态无按钮；"网页上缺项" 422、字段旁提示、保留输入、仍 `running`；"双击提交"同一表单并发两次，两次 303 到同一地址、只有一条事件；"网页退回"回 `running`、有原因与新表单；"对着旧页面签收" `stale_submission`；"跨站提交"带有效会话跨源，对建任务、领取、交结果、回答、签收、退回、取消每个写入口都 403 `origin_denied`、无事件；"未登录访问看板"看板与任务页都只见登录提示。
- delivery-tasks "被退回后原样重交"的网页部分：退回后打开的新表单交同样内容算新提交；字段名叫 `summary`、`idempotency_key` 的约定能正常交。
- deliverable-spec "带观察期的约定"页面注明不生效；"首次初始化后直接建任务"表单有两项、`output` 标必填。

---

## 7A. 网页模板与样式（易）

- [ ] 7A.1 看板、新建任务、任务页的模板；页头加"看板""需要我的"。
- [ ] 7A.2 `app.css` 只加分列布局的类；不写内联脚本与样式；动态文字转义并先 `redactSecrets`。

**完成标准**
- 7B 的路由测试照常通过。
- 手工：临时数据目录起中枢（`add-local-demo` 已合并则用 `bun run demo`），`raindown ui` 登录，从看板点进去走一遍 建 → 领 → 漏填被拒 → 补齐 → 退回 → 补交 → 签收；看地址栏与页面标题；缩到手机宽度看看板与任务页；深浅色各看一遍；交结果后刷新不重复提交。截图附在合并请求里。

---

## 8. 端到端测试（难）

新文件 `packages/hub/test/delivery-e2e.test.ts`，只用临时数据目录，不调用任何模型。项目一律用 `ws/global`（新数据目录只有它），或在夹具里先登记项目。

- [ ] 8.1 无节点全流程：`raindown init` → 起中枢 → 命令行建交付任务 → 领 → 交缺项被拒（无新事件）→ 补齐交 → 退回（写原因）→ 不带键原样重交拿到已退回的回执 → 改后重交 → 网页路由签收 → `done`、"本人确认"；中途一次提问并经收件箱回答。
- [ ] 8.2 约定改动：建 A 后给 `general.yaml` 加必填字段，再建 B；A 不要求新字段、B 要求；版本不同。
- [ ] 8.3 模拟节点与重建：同一中枢里排一张交付任务和一张 `executor:fake` 托管任务，模拟节点（`hub/test/nodes.test.ts` 的做法）领到托管任务并跑到 `done`，交付任务始终 `queued`、无 `task.started`；之后在**同一个账本**完成 8.1 的交付流程，再执行真正的 `raindown hub rebuild`，逐表比较事件派生的列（排除心跳等软状态，见 `hub/ledger/store.ts:1798–1819,2369–2377`、`ledger-property.test.ts:527–535`），两种任务的 `task show` 输出与重建前相同，两个入口的建任务重试仍返回原任务。
- [ ] 8.4 节点只领托管任务：只有交付任务在队列时，模拟节点领取等待后为空。
- [ ] 8.5 两个入口等价：两张同条件交付任务，一张命令行签收、一张网页签收，决定人与"本人确认"一致（knowledge-access "命令行由本人调用"）。
- [ ] 8.6 旧数据目录：用旧版本的建表语句造一个数据目录，起中枢时退出并提示换新目录，账本文件不变。
- [ ] 8.7 内核不依赖模型：`packages/core`、`packages/hub`、`packages/mcp` 的 `package.json` 依赖里没有模型开发包（已有同类检查则复用）。

**完成标准**
- 8.1–8.7 全过；合并请求说明写明覆盖了 task-ledger "混合账本重建""旧账本拒绝启动"、node-protocol 两条与 delivery-tasks 主流程。
- 全部完成后 `openspec validate add-delivery-tasks --strict` 通过。
