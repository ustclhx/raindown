# Tasks

## 分工与依赖

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 0 | 工具改名：`task_create` 让给交付任务，托管改 `task_create_managed`；旧名策略限制继续生效 | 难（Opus） | — |
| 1A | 约定、领取、结果单的基础类型与版本 | 难（Opus） | 0 |
| 1B | 合同、托管创建请求、任务提案草稿、节点领取、建表与读取、机械收窄、旧账本保护 | 难（Opus） | 1A |
| 1C | 事件、状态边、两套上报格式与接口协议、错误码、阶段枚举、操作与接口标记 | 难（Opus） | 1B |
| 2 | 账本：投影、种类与身份校验、脱敏 | 难（Opus） | 1C |
| 3A | 约定加载、检查器、结果单规范化、问题收集与大小判定 | 难（Opus） | 1C |
| 3B | 初始化与体检显示（旧库识别复用 1B） | 易（Sonnet） | 2、3A |
| 6 | 阶段纯函数与看板分列 | 易（Sonnet） | 1C |
| 5A | 本人专用标记、MCP 过滤、策略识别与守卫 | 难（Opus） | 1C |
| 4 | 交付服务、中枢接口、收件箱、主管与策略范围 | 难（Opus） | 2、3A、3B、6 |
| 5B | 新操作、命令行与 MCP 接线、改名提示、输出文案、使用说明 | 难（Opus，含旧载荷拒绝提示与守卫补全） | 4、5A、6 |
| 7B | 网页路由、最小可用模板与转义（含看板三种排列与切换）、会话、同源、表单转换、重复与过期请求 | 难（Opus） | 4 |
| 7A | 网页导航、看板三种排列的排版、样式与浏览器验收 | 易（Sonnet） | 7B |
| 8 | 端到端测试 | 难（Opus） | 全部 |

合并顺序：0 → 1A → 1B → 1C 依次合并，是共同前置。之后 2、3A、6、5A 四节并行；3B 等 2 与 3A；4 等 2、3A、3B、6；5B 等 4、5A、6；7B 等 4；7A 等 7B；8 等全部。5A 与 5B、7B 与 7A 各自共享文件，按顺序合并交接。

每节一个合并请求，提交前 `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过。**本节改了 schema 就在本节生成并提交**（`bun run schemas:gen`），不留给后面的节。现有测试不删、不放宽断言；因补 `kind`、改工具名而改字面量，或行为按本变更有意改变时（例如原先列出的本人专用操作改为隐藏且直接调用失败），允许把原断言等强替换为新断言。设计决策编号见 `design.md`（D0–D15）。所有测试用临时目录与临时 `RAINDOWN_HOME`，不读写真实数据目录。

### 文件归属

| 节 | 只有这一节能改（并行期间） |
|---|---|
| 0 | `packages/core/src/policy/decide.ts`、改名涉及的文件（见 0.1–0.6）、`schemas/workspace.schema.json` |
| 1A | `packages/core/src/deliverables/{index,schema,version,types}.ts`（建立子入口）、`packages/core/src/index.ts` 中对 `deliverables/index.ts` 的一行导出、`packages/core/src/ledger/delivery.ts` |
| 1B | `packages/core/src/home.ts`（账本改名）、`packages/hub/src/server/start.ts`、`packages/core/src/ledger/index.ts` 的导出与快照、`packages/core/src/ledger/{task,protocol}.ts` 的合同部分、旧账本检查函数 |
| 1C | `packages/core/src/ledger/{events,worker-report,protocol,stage}.ts`、`core/ops/operation.ts` 的类型、`packages/core/test/{ledger-events,ledger-task,task-stage}.test.ts` |
| 2 | `packages/hub/src/ledger/{schema,apply,store,scrub}.ts`、`packages/hub/test/ledger-*.test.ts`、`packages/hub/test/role-isolation.test.ts`、节点领取测试 |
| 3A | `packages/core/src/deliverables/` 下的子入口（接手 `index.ts`）与 `{checkers,load,sheet,secrets,size}.ts`、`packages/core/test/deliverables-*.test.ts` |
| 3B | `packages/core/src/init.ts`、`packages/core/src/doctor.ts`（约 78–97 行）、`packages/cli/src/commands/doctor.ts`、`packages/core/test/{init,doctor}.test.ts` |
| 6 | `packages/core/src/ledger/stage.ts` 的派生函数、`packages/core/test/task-stage.test.ts`（1C 之后） |
| 5A | `packages/core/src/ops/operation.ts`、现有本人专用操作（`ops/tasks.ts` 中的 `task_reply`、`task_unsubscribe`，`ops/proposals.ts`、`ops/workspace.ts`）、`packages/mcp/src/server.ts`、`packages/core/src/policy/actions.ts`、`packages/core/test/policy.test.ts`、`packages/node/test/precheck.test.ts`、`packages/mcp/test/*`、`packages/cli/test/{mcp-parity,mcp-stdio,task-reply}.test.ts` |
| 4 | `packages/hub/src/delivery/`、`packages/hub/src/ledger/{tasks,routes}.ts`、`packages/hub/src/worker-report/routes.ts`、`packages/hub/src/inbox/{reactor,blocked}.ts`、`packages/hub/src/supervisor/{delegation,projection,report}.ts`、`packages/hub/src/policy/service.ts`、`packages/hub/src/app.ts`、`packages/hub/src/server/run.ts`（服务组装部分）、新的 `packages/hub/test/delivery-*.test.ts` 及主管、收件箱、策略、上报路由的相应测试 |
| 5B | `packages/core/src/ops/{delivery,report,index}.ts`、`ops/tasks.ts`（5A 合并后交接）、`packages/core/src/interface.ts`（约 26–49 行，旧载荷改名提示）、`packages/cli/test/tasks-hub.test.ts`、MCP 列表与调用测试、`packages/node/test/claude-sdk.test.ts`、`packages/cli/test/supervisor-wake-e2e.test.ts`、`docs/delivery-tasks.md` |
| 7B / 7A | `packages/hub/src/ui/` 下新增的看板与任务页文件、`ui/app.tsx`、`ui/static/app.css`、`server/run.ts` 的网页接线、`packages/hub/test/ui-*.test.ts` |
| 8 | `packages/hub/test/delivery-e2e.test.ts` |

---

## 0. 工具改名（难）

目标：MCP 工具 `task_create` 改名为 `task_create_managed`，命令行 `raindown task create --file` 与 `POST /v1/tasks` 不变，不留别名；已有的旧名人工限制对托管新工具照常生效。本节结束后 `task_create` 这个名字暂时不存在，第 5B 节把它给交付任务。

- [x] 0.1 `packages/core/src/ops/tasks.ts:29` 操作名改为 `task_create_managed`，命令名仍为 `task create`（操作名与命令名分开定义，见 `core/ops/operation.ts:34–50`）；`ops/tasks.ts:28–59` 的角色检查、`core/ops/binding.ts:8–14,47–71` 的绑定与自动补 parent 继续只作用于它。
- [x] 0.2 `packages/core/src/policy/actions.ts:59` 键改为 `task_create_managed: 'task.create'`；`core/policy/README.md:107` 同步。
- [x] 0.3 旧名限制（D0）：在 `core/policy/decide.ts:187–218` 的匹配里，带 legacy_tool_action 的非自动规则匹配托管新工具 `mcp__raindown__task_create_managed` 时，亦按改名前的工具名 `mcp__raindown__task_create` 检查限制，按现有规则保守合并。不得由此授予自动权限、注册工具别名或改写用户配置；保留原规则索引与迁移警告。
- [x] 0.4 注释与说明里的工具名：`core/ops/binding.ts:10`、`core/ops/operation.ts:28,60`、`mcp/src/server.ts:44`、`cli/src/commands/mcp.ts:25`、`core/role-templates.ts:101,136`、`node/src/claude-sdk.ts:155,198,1565`。核对执行器的放行名单（`RAINDOWN_MCP_AUTO_ALLOWED`、`WORKER_MCP_AUTO_ALLOWED`、`readRoleMayUse`）里没有它，保持走审批；派工会话名单不变。
- [x] 0.5 **不改**下列统计值和事件取值（表示"主管建托管任务这一类动作"）：`core/ledger/events.ts:659`、`core/ledger/supervisor-api.ts:210`、`hub/supervisor/observe.ts:16,22`、`hub/supervisor/report.ts:75,193`、`hub/ledger/tasks.ts:981`、`cli/src/commands/supervisor.ts:242` 的统计键。只把 `cli/src/commands/supervisor.ts:242` 和 `core/schema/supervisor.ts:79` 中给人看的文字改成"建托管任务"；后者会改 `schemas/workspace.schema.json:189,445`，本节生成并提交。
- [x] 0.6 测试里被调用的工具名改为 `task_create_managed`：`mcp/test/binding.test.ts:96–145,240,286–289`、`mcp/test/lease-binding.test.ts:34`、`cli/test/mcp-parity.test.ts:28`、`cli/test/tasks-hub.test.ts:213`、`cli/test/supervisor-wake-e2e.test.ts:51–52,112,133,170,428,438`、`node/test/claude-sdk-review.test.ts:678–787`、`node/test/claude-sdk.test.ts:514,555–573,1845–1850`、`node/test/precheck.test.ts:531–550`、`node/test/supervisor-policy.test.ts:60`、`core/test/policy.test.ts:162,794–804`、`core/test/policy-supervisor.test.ts:563–566`。**保留原文不改**：`core/test/policy.test.ts:112–142` 的旧名限制配置（只把被调用的工具换成新名，期望仍为原判定）、`core/test/policy-mandate.test.ts:50–54`、`core/test/ledger-events.test.ts:326`、`hub/test/supervisor-observe.test.ts:1013`、`hub/test/supervisor-task-create.test.ts:1467–1496`。
- [x] 0.7 文档：`docs/hub-auth.md:304,309`、`docs/executors.md:177,457,659,663,714,804`、`docs/secrets.md:68`、`docs/supervisor.md:153,401`。`docs/prd.md:85` 本来就把 `task_create` 列给交付任务，不改。

**完成标准**
- 旧名搜索 `git grep -nP 'task_create(?![a-z_])' packages docs` 只剩 0.5 的统计值、0.6 保留原文的测试、专门断言旧策略与"旧工具不存在"的测试字面量、`docs/prd.md`，以及 `core/policy/actions.ts` 的改名对应表 `RENAMED_RAINDOWN_TOOLS`（只用于旧名限制：策略旧名规则匹配与角色 `disallowedTools` 补禁新名，不是别名、不用于放行）。
- 主管经 MCP 调 `task_create_managed` 能建托管任务（`supervisor-wake-e2e.test.ts` 照常通过）；本节至 5B 之前，调 `task_create` 返回 `unknown_tool`（5B 换成新接口与旧载荷拒绝测试）。
- 旧名限制（policy-engine "旧 MCP 限制继续生效"的托管部分）：三种配置——旧名 notify 加同角色 `task.create` 精确 auto（改名前后都是 notify，不能变成 auto）、只有精确 auto（`task_create_managed` 可自动放行）、旧通配限制（照旧限制）；规则索引不变、仍报迁移警告。
- 角色禁用名单：`permissions.disallowedTools` 按旧名精确禁用 `mcp__raindown__task_create` 时，传给 SDK 的禁用名单保留原项并补入 `task_create_managed`（去重，不写回角色文件，不把允许规则照搬给新名）；未设禁用时显式 `task.create auto` 仍放行（`node/test/claude-sdk.test.ts` 主管用例）。
- 执行器（executor-claude-sdk，托管部分）："worker 创建任务需要审批"：执行器收到 `task_create_managed` 不自动放行，独立验证审批回调被调用、批准前账本无新任务（不能只模拟回调）；"worker 写 journal"：派工会话的工具列表仍只有受限名单、不能写 journal，允许写 journal 的非派工会话写入后核对实际操作者。
- 改名后原样保留的场景由改过名的现有测试守住：knowledge-access "自动填 parent"（`mcp/test/binding.test.ts:96–145`，唤醒绑定）、"CLI 与 MCP 结果一致"（`cli/test/mcp-parity.test.ts:157–188`，改用非空多项结果验次序）、"中枢未运行时检索知识库"（补未绑定 MCP 会话的真实查询）；pr-acceptance "默认需要批准""开启自动合并""自主唤醒不自动合并""驳回唤醒 supervisor""批准失败不留下批准记录""合并任务挂在审查任务下"（`hub/test/merge-requests.test.ts`）与"supervisor 直接建合并任务"（补用新工具名直调得 `role_not_allowed`）；policy-engine "命令映射""策略文件的变体写法""合并永远不委托""别名不能绕过受保护动作"、"通配规则不能放行合并"（补收件箱生成条目）、"通配规则不能放行受保护的工具"（托管工具部分）。

---

## 1A. 基础类型（难）

- [x] 1A.1 新目录 `packages/core/src/deliverables/`：`schema.ts`（约定名、四种字段、检查条目、观察期、strict 全文 schema；`title`、`description`、`label`、`help`、`human_confirm.prompt` 的长度约束与缺省值在这里统一给出，见 D2；短文本上限合计 ≤20000）；`version.ts`（补缺省值、键排序规范 JSON、SHA-256 前 16 位）；`types.ts`（`CheckerDef`、`CheckOutcome`、`SheetProblem`、`PinnedDeliverable`，见 D3）；`index.ts` 子入口只导出这三个已存在的文件。
- [x] 1A.2 `packages/core/src/index.ts` 只加一行导出 `deliverables/index.ts`（`core/package.json:6–8` 只公开包入口，不提前导出不存在的文件，也不写空实现）；之后 3A 独占这个子入口追加实际实现。
- [x] 1A.3 新文件 `packages/core/src/ledger/delivery.ts`：`claimId`、`credential`（本期只有 `{ kind: 'user' }`）、`claimView`、证据引用文法、`NormalizedField`、检查结果、`submissionView`、`submissionReceipt`（不含 `submit_key`、`digest`）（D4、D5）。
- [x] 1A.4 约定文件的 JSON Schema 登记进 `core/schema/index.ts:34–65`（生成脚本不会自动发现新文件），本节生成 `schemas/config/` 并提交。

**完成标准**
- 单元测试：键顺序不同、内容相同的两份约定版本相同，内容不同版本不同；schema 拒收 `type: script`（问题含字段路径）、未知键、不合法的约定名与字段名、短文本上限合计超过 20000；字段可以叫 `summary`、`idempotency_key`；缺省的说明与提示语按 schema 补齐，超长的标题、说明、提示语被拒而不是被截断。
- `bun run schemas:check` 通过。

---

## 1B. 合同、托管入口与旧账本保护（难）

- [x] 1B.1 `core/ledger/task.ts`：从同一个**不带 `kind`、不带跨字段校验**的 `managedContractBase` 派生 `managedContract`（+ `kind: 'managed'` + `task.ts:709–717,776–785` 的跨字段校验与 fake 限制）、`deliveryContract`（strict）、按 `kind` 的联合 `taskContract`。导出 `isManagedTask`、`ManagedTaskView`。不对带校验的 schema 用 `.omit()`。
- [x] 1B.2 `core/ledger/protocol.ts:498–512`：`createTaskRequest` 从 base 派生，保留"允许 `instruction_seq`，禁 `origin_instruction`，`cwd` 可省略，否则是绝对路径或 `~/` 开头"；新增 strict 的 `createDeliveryTaskRequest`（拒收 `executor`、`role` 等托管字段与 `deliverable` 副本）。
- [x] 1B.3 任务提案：新增不带 `kind` 的 `taskProposalDraft`，`events.ts:672–682` 改用它；提案 HTTP 外层仍用受限请求（`protocol.ts:499–511,1230`），保留 `hub/supervisor-tools/task-proposals.ts:189–200` 的转换，外部不能伪造来源；提交、接受、重建、再次接受都走它，接受时中枢补 `kind: 'managed'`。
- [x] 1B.4 节点：`protocol.ts:859–889` 的 `leaseGrant.contract` 收窄为 `managedContract`；`node/src/executor.ts:149,242` 等参数同步收窄。
- [x] 1B.5 `hub/ledger/schema.ts` 的 `tasks` 表加 `kind TEXT NOT NULL`、`deliverable_json TEXT`；`apply` 的 `task.created` 写入；`hub/ledger/store.ts:558` 的 `rowToTask` 返回 `deliverable` 与 `claim`（本节都为 `null`）；store 新增 `getManagedTask`、`queuedManagedTasks`。中枢建托管任务时补 `kind: 'managed'`。
- [x] 1B.6 旧账本保护（D10）：账本改名为 `state/ledger.db`；core 导出纯文件名检查（`state/` 下的 `raindown.db`、`flow.db` 及以 `raindown.db-`、`flow.db-` 开头的条目，读目录项、不跟随链接、不打开不读取内容）。`hub/server/start.ts` 在取得单实例锁后、初始化令牌前调用，有旧文件就释放锁并返回 `ledger_incompatible`（即使 `ledger.db` 已存在），原"只有 flow.db 时提示改名"的分支并入这条拒绝；`docs/daemon.md` 的改名迁移说明同步删掉。检查函数从 `core/ledger/index.ts` 导出，3B 的体检复用。
- [x] 1B.7 机械收窄：读取托管专有字段的源码（31 个文件，`git grep -nE "contract\??\.(executor|role|requires|verify|inputs|cwd|timeout_s|retry|no_progress_minutes|origin_instruction)" -- packages`）改用 `getManagedTask` / `queuedManagedTasks` / `isManagedTask`；节点分配（`hub/nodes/service.ts:796–803,854–863`）改用 `queuedManagedTasks()`。测试夹具：18 只是读取专有字段命中的测试文件数，构造合同的夹具另按 `task.created` 字面量与公共工厂查全，补 `kind: 'managed'`。
- [x] 1B.8 `core/ledger/index.ts:35–57` 输出的视图、事件、节点响应等快照由本节自己更新；本节改动的 schema 本节生成并提交。

**完成标准**
- 四项检查全过，现有测试全过（含 `hub/test/ledger-tasks.test.ts:365` "已完成的任务不能再运行"，保留现有相对 `cwd` 合同测试）。
- 存储合同与创建请求对"相对 `cwd`、`instruction_seq`、`origin_instruction`"的接受结果与改前一致；task-ledger "交付任务带执行器"在请求 schema 与存储合同两层分别拒收，错误含字段名；任务提案提交 → 接受 → 重建 → 再次接受都成功；外部提交带伪造来源的提案被拒；节点领取结果只含托管合同。
- 旧账本（task-ledger "用旧数据目录启动"的保护部分）：下面每种情况单独出现时，启动中枢都得到 `ledger_incompatible`，`state/` 目录启动前后逐文件逐字节相同（不新增 `ledger.db`、令牌文件、`-shm`），锁能重新取得：真实的旧 `raindown.db`、零字节的 `raindown.db`、只剩 `raindown.db-wal`、只剩 `raindown.db-journal`、`raindown.db` 是指向别处旧库的符号链接（目标也不变）、悬空的符号链接、只有 `flow.db`、`ledger.db` 与 `raindown.db` 同时存在；空目录正常新建 `ledger.db` 并重启；WAL 模式写过的 `ledger.db` 只复制主文件到新目录也能正常启动。
- 合并请求说明列出改动过的主管相关文件，说明只是取任务方式的替换。

---

## 1C. 事件、接口协议与标记（难）

- [x] 1C.1 `core/ledger/events.ts`：新增 `task.claimed`、`task.submitted`、`task.checked`、`task.accepted`、`task.returned` 的载荷与规则（D5、D9）；`task.created` 加可选 `deliverable`；`TASK_TRANSITIONS.verifying` 加 `running`，只有 `task.returned` 能走；导出交付任务允许的事件集合常量（只含作用域为 task 的事件）供 store 使用。`task.blocked` 的 `no_delegate` 已在 `task.ts:621–630`，不新增字段。
- [x] 1C.2 `core/ledger/worker-report.ts`：现有 `workerReportRequest` 保持严格不变（托管路由、`task.reported`、节点待消费报告继续用它）；新增 `deliveryReportRequest`（D6，含扁平 `question`、`options`、`recommended` 到完整 `reportQuestion` 的转换函数；`question` 状态三者必填，`recommended` 必须是某个选项的标签）；定义 `raindown_report` 的合并输入（顶层仍为对象），现有 `workerReportInput` 保留严格托管语义，或把 `packages/hub/test/worker-report.test.ts:128–147` 的原断言等强迁到严格解析器。操作本身在 5B 接线。
- [x] 1C.3 `core/ledger/protocol.ts`：tasks-report 的公开请求与成功响应各为托管、交付严格格式的联合，路由按可信任务种类选对应分支，托管事件和节点只用原格式。交付请求体不含 id，由操作从文件取 id 放路径。交付新提交返回正整数 seq 与回执，重复返回 null 与回执。经真实 HubClient 核对两种响应（在第 4 节有路由后做），生成请求和响应 schema。另：交付建任务、领取、签收、退回的请求与返回；`EndpointDef`（`protocol.ts:1346–1355,1668`）加 `userOnly?` 字段，签收、退回、回复、取消订阅四个接口带 `userOnly: true`；D13 的 16 个错误码及 HTTP 状态（`idempotency_conflict` 不再落到 500；不存在或不可见沿用 `not_found`，不新造 `task_not_found`；`secret_suspected` 只作问题代码）；`showTaskData` 加 `delivery` 段，`hub/ledger/tasks.ts:351–359` 同步给出 `delivery: null`；`listTasksQuery` 加 `kind`，并在 `hub/ledger/store.ts` 的 `listTasks` 等值条件里按 `kind` 过滤、在排序分页之前生效（原属 2.4，因参数已公开而提前到本节；第 2 节再验混合任务）。此时新接口只登记，旧路由保持原校验。
- [x] 1C.4 `core/ledger/stage.ts`：`taskStageSchema` 加 `unclaimed`，阶段标签同步；新增 `BoardColumn` 类型与列名常量（派生逻辑在第 6 节）。
- [x] 1C.5 `core/ops/operation.ts`：`Operation` 加 `userOnly?: true`，新增 `requireUser(ctx)`（效果在 5A）。
- [x] 1C.6 本节改动的 schema 与 `core/ledger/index.ts` 快照本节生成并提交。

**完成标准**
- `core/test/ledger-events.test.ts:510–515,591–601,682` 的事件全集补上五个新事件，各有合法样本；`core/test/ledger-task.test.ts:182–219` 的全状态矩阵更新：保留托管 `verifying → failed`，新增 `verifying → running` 只能由 `task.returned` 触发（交付任务在 `verifying` 报失败的拒绝在第 2 节按种类验证，本节不全局拒绝）。
- `core/test/task-stage.test.ts:101` 的阶段精确列表与标签加上 `unclaimed`。
- worker-report "托管任务带结果单字段"在解析层：托管格式对只带 `fields`、`fields` 与 `deliverables` 都带、两者都没带的 `ready` 都拒收；交付格式在所有状态拒收 `deliverables` 与 `handback`，`fields`、`idempotency_key` 只在 `ready` 可用；扁平提问转换后能通过 `reportQuestion` 校验，用缺推荐项、推荐项不是任何选项的标签、合法标签三种输入验证：前两种 `invalid_arguments`，第三种转换成功。（worker-report "交付任务提问缺推荐项""交付任务提问带合法推荐项"的解析层；写入账本的部分在第 4 节验）
- 响应 schema 层面：托管 `{ seq, attempt }`、交付新提交 `{ seq: 正整数, submission }`、重复 `{ seq: null, submission }` 各有合法样本；托管格式仍拒绝空 `seq`。
- 加了 `userOnly` 的 `EndpointDef` 通过类型检查；旧路由与节点行为不变（现有 worker-report 测试全过）。

---

## 2. 账本（难）

- [x] 2.1 `hub/ledger/schema.ts`：按 D4、D5 建 `task_claims`、`task_submissions`（`UNIQUE (task_id, claim_id, submit_key)`、`checks_json` 可空）及索引；加入 `PROJECTION_TABLES`、`PROJECTION_KEYS`；`SOFT_COLUMNS`（`schema.ts:24–39`，完整 Record）给两张新表各填空数组。
- [x] 2.2 `hub/ledger/apply.ts`：五个新事件的投影；`task.claimed` 写 `started_at` 不增 `attempt`；`task.accepted` 写 `finished_at`；`task.accepted / failed / cancelled` 结束有效领取（`end_reason` 为 `done / failed / cancelled`）；`task.cancelled` 把待定提交置 `void`；`rowToTask` 填交付任务的有效领取。
- [x] 2.3 `hub/ledger/store.ts` 的 `validateAt`（D9）：对已存在的任务**先核种类再判状态**（`store.ts:689–692,1048–1064`），只对作用域为 task 的事件按种类名单核对，`inbox.item_created / closed` 等作用域为 `none` 的事件不受限，PR 订阅等托管事件照旧按种类检查；交付任务共用事件的限制（`task.blocked` 只从 `running`，允许解析器补出的 `lease_held: false`，拒绝 `true`、`prior_reason` 及其余节点字段，强制已有的 `no_delegate: true`；`task.unblocked` 必须带 `reply_id`；`task.failed` 只从 `running`；`task.requeued` 只能 `manual` 且只从 `failed`；`task.cancelled` 不带 `result`、`node_id`）；身份按 D4 的本期固定值核对（owner、领取人、凭据为本人；提交、卡住、失败来自当前领取人；签收、退回来自负责人；回复、取消、重试来自本人），不只比对自报字段；`task.checked` 的结果与固定副本的检查逐条对应；持有者不变式只对交付任务。重放走同一套校验。
- [x] 2.4 store 读取：`activeClaim`、`taskClaims`、`taskSubmissions`、`submissionByKey(taskId, claimId, key)`、`pendingSubmission`；列表按 `kind` 筛选已在 1C.3 提前完成，本节补混合两种任务的列表验证；看板完成列查询（按 `finished_at` 倒序、先按项目过滤再取 50 张）。
- [x] 2.5 `hub/ledger/scrub.ts`：D10 的自由文本加入 `FREE_TEXT_FIELDS`，并在 `scrub.ts:126–166` 的长度表登记上限；导出登记值名单的读取方式，供第 4 节注入 3A 的检查。

**完成标准**（节点测试直接用合法事件建交付任务，不依赖第 4 节；本节负责 `ledger-*`、`role-isolation` 与节点领取测试）
- task-ledger "已完成的任务不能再运行"（托管）照常；"排队中的任务只能因隔离不可用而卡住"：`role-isolation.test.ts:202,350` 正反例照常，交付任务连中枢写也全部被拒。
- "交付任务不能被派工"：对 `queued` 交付任务分别写 `task.started`、`lease.granted`，都得 `wrong_task_kind`，状态与最大序号不变；"托管任务不能被退回"得 `wrong_task_kind`；"交付任务被领取"只有 `task.claimed`、没有 `task.started`；"等验收时报失败"：交付 `verifying` 写 `task.failed` 被拒，托管照常成功。
- "交付任务的收件箱条目照常开关"：带任务编号的 `inbox.item_created`、`inbox.item_closed` 写入成功，重建成功。
- 交付提问：不带租约字段的合法 `task.blocked`（解析后 `lease_held: false`）被接受；带 `lease_held: true` 或 `prior_reason` 被拒。
- "没有领取的交付任务不能解除卡住"：故障夹具让领取失效，`task.unblocked` 被拒；另测合法的回复（`replied` + `unblocked`）同批原子写入。
- "冒名提交整批回滚"：非领取人的 `submitted`、领取人与自报 `claimant` 都伪造为 `claude`、空检查结果、与约定不对应的检查结果、非 `hub` 写 `checked`、无检查记录就 `accepted`、`self_confirmed` 与身份不符、无 `no_delegate` 的 `blocked`、无 `reply_id` 的 `unblocked`、非 `failed` 时 `requeued`，各自整批回滚。
- 同一任务连续两次 `task.claimed`：第二次被拒，只有一条有效领取。
- node-protocol "队列里只有交付任务"：等待超时返回空，交付任务仍 `queued`，无 `task.started`、无租约；"两种任务混在队列里"：交付任务先入队，fake 节点领到托管任务并完成，交付任务不变。
- `ledger-property.test.ts:527–535` 的生成器加入交付事件序列（建、领、交、查、退回、再交、签收、取消、失败重试），"增量 == 重建"对新表成立（"混合账本重建"的账本层部分）。
- 现有场景照常：task-ledger "状态变化留下事件"（`hub/test/ledger-store.test.ts:64`）、"已完成任务被评论恢复"（`hub/test/pr-passthrough.test.ts:375–426`，含关闭主管、角色撤权、已有合并任务不恢复，`pr-passthrough-review.test.ts:233`）、"取消运行中的任务"（`hub/test/nodes.test.ts:250`、`ledger-tasks.test.ts:312`）；task-assignment "查看派工"、"重跑崩溃的审查"；task-interaction "交互式任务的回复"（`hub/test/replies.test.ts:175`）、"无头任务的回复"（同文件 237）。
- 脱敏：提交的结论与文本字段含已登记密钥时，原始事件与投影里都被遮蔽，`digest` 不变。

---

## 3A. 约定加载与结果单（难）

- [x] 3A.1 接手 `core/deliverables/index.ts` 子入口。`checkers.ts`：登记表 `CHECKERS = { required_fields, human_confirm }`（D3），按 `Object.hasOwn` 查找；加载与检查函数都接受可注入的登记表。
- [x] 3A.2 `load.ts`：`loadDeliverable(home, name, { registry?, registeredSecrets })`：先确认 `config/deliverables` 本身不是链接、真实位置在本数据目录 `config/` 下，再 `lstat` 只认普通文件（链接文件、链接目录都按不存在，不读目标）；16 KiB 上限；YAML 禁用别名；schema → 检查器名 → 参数 → 交叉校验 → 至少一条 review 检查 → 密钥检查（`secrets.ts`：`core/ledger/redact.ts:318–333` 的高置信规则 + 调用方传入的、与账本写入相同的登记值名单，不回显）；`listDeliverables(home, …)` 列出每个文件是否合法。
- [x] 3A.3 `sheet.ts`：`normalizeSheet(spec, input, { registeredSecrets })` 记录全部结构问题（不在第一处退出，无效字段不丢弃），返回"结构是否合法"；`sheetDigest`、`submitKey`（`'k:'` 与 `'d:'` 分开编码）；`collectProblems` 把结构问题与 intake 检查问题按字段去重合并；`runChecks(phase, …)`。结构化值（证据、选项、键）含密钥记为 `secret_suspected` 问题。
- [x] 3A.4 `size.ts`：结果单规范 JSON 的 UTF-8 字节数，128 KiB 整体限额判定（D5）。

**完成标准**（函数层面；创建时的错误码在第 4 节再测）
- deliverable-spec "字段类型不在允许范围内"（问题含字段路径）、"约定不存在"、"引用未登记的检查器"、"检查器名是对象自带的属性名"、"必填字段引用不存在的字段"、"没有任何验收检查"、"必填字段为空白"、"数值字段填 0"、"人工确认"（`needs_human` 带原提示）、"约定是指向别处的链接"（链接文件与链接目录两种，均未读目标）、"约定里写了密钥"（用不匹配任何正则的登记测试值，错误中无该值）；超过 16 KiB、YAML 别名被拒。
- `normalizeSheet` / `collectProblems`：一单同时有未知字段、漏填必填项、证据含密钥时，三类问题一次全部返回且按字段去重；结构不合法时标记为不可查键；文本超长、选项不在列表、数值越界与非整数、三种证据写法与非法写法（`..`、绝对路径、`ftp://`）；键顺序不同的同一内容摘要相同；同一字符串作为显式键与作为摘要得到的提交键不同。
- 大小：五个各 4000 字的中文文本字段按规范 JSON 计算在限额内；20 个证据字段各 10 条、每条 2048 字的组合字段各自合法但整体超限。

---

## 3B. 初始化与体检显示（易）

- [x] 3B.1 `core/init.ts`：`REPO_FILES.config` 加 `deliverables/general.yaml`，内容逐字取 D2 的默认文件；已有同名文件不覆盖，补写时在报告里列出。补写前复用 3A 的目录检查：正常缺失的目录可创建；`config/deliverables` 是符号链接，或真实位置越出本数据目录的 `config/` 时，拒绝补写并说明路径，保留链接，不在目标中创建或改动任何文件。`config` 本身是符号链接（外部目录、悬空、自环）时，在创建任何东西之前整体拒绝，返回 `config_is_symlink`，不做部分初始化，只查 `config` 这一级。
- [x] 3B.2 `core/src/doctor.ts:78–97` 加两项报告：逐个加载约定（坏文件报文件名与原因，好文件列为合法）；旧账本——由 `cli/src/commands/doctor.ts:10–29` 注入 1B 的文件名检查（只看 `state/` 下的文件名，不打开数据库），core 不反向依赖 hub；没有 `ledger.db` 也没有旧文件时报"尚未建立"，不建库。体检报告格式与相应测试同步。

**完成标准**
- raindown-home "首次初始化"：在 `core/test/init.test.ts:20,55,68` 的基础上补 `general.yaml` 存在、能被 `loadDeliverable` 加载、两个字段且 `output` 必填。
- raindown-home "已有数据目录补齐默认约定"：在 `init.test.ts:187` 的基础上补缺失文件被补写并报告、已有约定与其他文件不变。
- raindown-home "约定目录是指向别处的链接"：临时目录中用外部空目录作链接目标，执行 init 后目标仍为空、链接保留、报告说明路径；普通目录已有的同名文件仍不覆盖。
- deliverable-spec "一份约定写错"：一好一坏，doctor 同时给出坏文件名与原因、好文件合法。
- doctor 对旧数据目录报"请换一个新的数据目录"并列出旧文件，文件逐字节不变；对没有账本的目录报"尚未建立"、不建库。
- 手工：临时数据目录 `raindown init` 后打开 `general.yaml`，注释是中文、读得懂。

---

## 6. 阶段纯函数与看板分列（易）

只改 `core/ledger/stage.ts` 的派生与纯函数测试，交付事件夹具自造。托管派生算法不改（`stage.ts:57,102–109` 的取消已请求分支与"queued 优先，否则没有活动派工时，已结束且仍有订阅为 idle，其余 queued"保持原样）。筛选联测归 5B。

- [x] 6.1 交付任务的阶段分支（D11），在托管的派工折叠**之前**判断；只看最新一份提交。
- [x] 6.2 `boardColumn(task, stage)` 纯函数。

**完成标准**
- task-stage "委托中的授权"（`core/test/task-stage.test.ts:133–160`）照常；"没人领的交付任务"为 `unclaimed` 而非 `queued`；"交付任务等验收"：最新一份待审才是等人审阅，第一份已退回、任务 `running` 时为工作中；"卡住的交付任务"：提问与其他卡住都在等你列，回答后进行中。
- 事件序列逐一断言阶段与列：建 → 待领 / 待领列；领 → 工作中 / 进行中；交 → 等人审阅 / 等你；退回 → 工作中 / 进行中；提问 → 等人回答 / 等你；签收、失败、取消 → 无阶段 / 完成。

---

## 5A. 本人专用与策略识别（难）

- [x] 5A.1 给已有的五个本人专用操作（`task_reply`、`task_unsubscribe`、`kb_proposals_accept`、`kb_proposals_reject`、`resource_transfer`）加 `userOnly: true`，`run` 开头改用 `requireUser(ctx)`。`inbox_act` 不加。`task_accept`、`task_return` 在 5B 定义时带上标记。
- [x] 5A.2 `mcp/src/server.ts`：任何会话先过滤掉 `userOnly` 操作，再建按名查找表；按名调用返回 `unknown_tool`。派工绑定的六个工具名单（`core/ops/binding.ts:47–71`）不变。
- [x] 5A.3 `core/policy/actions.ts`（D13）：命令前缀 `raindown task new` → `delivery.create`、`raindown task claim` → `delivery.claim`、`raindown task accept` / `return` → `delivery.decide`；工具映射 `task_create` → `delivery.create`、`task_claim` → `delivery.claim`、`task_accept` / `task_return` → `delivery.decide`；三个新动作进入 `GUARDED_ACTIONS`。
- [x] 5A.4 守卫（D12）：先用合法本人 CLI 输入和记录请求的临时中枢验证四个接口的实际命中及标记，必须断言四个都被命中。另从 RAINDOWN_TOOL_ACTIONS 独立检查决定类映射，5A 只核已注册操作，5B 再核新增两项。用非本人及三类会话验证拒绝和无写入。删除任一标记时守卫必须失败。本节已注册的是回复与取消订阅两个接口的操作，签收、退回的命中断言随 5B 的操作补上，5B 合并时四个都必须被命中。报错写明"新增只给本人的操作，在定义里加 `userOnly: true`"。
- [x] 5A.5 更新全量列表期望：`mcp/test/lease-binding.test.ts:67–75`（保留派工精确名单）、`cli/test/mcp-stdio.test.ts:28–35`；调整 `mcp/test/server.test.ts:74–83`、`cli/test/mcp-parity.test.ts:157–188`、`cli/test/task-reply.test.ts:153–178` 的工具等价断言，保留"命令行非本人被拒、拒绝后无副作用"。合并后把 `ops/tasks.ts` 交给 5B。

**完成标准**（只对已注册的操作断言，不要求 5B 的新工具已存在）
- knowledge-access "MCP 会话看不到本人专用操作"：三类会话都不列出且不能按名调用本人专用操作。未绑定和普通唤醒仍列出 inbox_act，派工绑定仍不列出，直接调用返回 unknown_tool。reply 唤醒仍受写操作限制。"收件箱按动作授权"：`claude` 批准别人的条目得 `user_only` 且无事件，忽略自己发起的条目成功（`cli/test/inbox.test.ts:91–108`、`hub/test/inbox-actions.test.ts:259–294`）。
- 守卫：删掉任一已注册操作的 `userOnly` 标记，守卫测试失败。
- 策略：以 `core/test/policy.test.ts:794–804`、`node/test/precheck.test.ts:531–550` 为基准，policy-engine "交付任务的命令"（四个命令不再只识别为 `tool:Bash`，`raindown task create` 仍为 `task.create`）；"通配 MCP 规则不能放行领取"（只有 `tool:mcp__*` auto 时判定为 user，不自动放行）；"经命令行签收"（断言判定交给用户，不只比动作名）；"通配规则不能放行受保护的工具"补 `task_create` 与显式 `delivery.create` 规则只放行交付、`task.create` 规则只放行托管；交付工具的同类旧名限制断言（旧名 `tool:mcp__flow__task_create` 的 notify 规则对 `task_create` 生效）。

---

## 4. 交付服务与中枢接口（难）

- [x] 4.1 `hub/delivery/service.ts`：建任务（上游检查 → `actorPolicy` → 创建防重 → 项目、父任务、保留前缀 → 读约定（注入登记值名单）→ 同步复查键与父任务 → 写，D13）、领取（`claimPolicy`）、交结果（D5 四步：先核身份、种类与领取归属，失败或取消的领取在查键前 `claim_inactive`，结构问题禁止查键，问题一次列全）、提问 / 卡住 / 失败（D6，扁平提问转完整 `reportQuestion`）、签收与退回（D8）。"只有 user"集中在 `actorPolicy`、`claimPolicy`；读、判、写之间不 `await`。
- [x] 4.2 路由：`POST /v1/delivery-tasks`、`/v1/tasks/:id/claim`、`/accept`、`/return`；`ENDPOINTS` 上带 `userOnly` 的统一挂 `userOnly()`；`hub/worker-report/routes.ts` 先认证、读种类再选格式，交付分支先过解析前硬上限再按规范 JSON 字节判 128 KiB，托管分支不改，派工令牌访问交付任务 `forbidden`；交付响应按 1C 的联合格式返回。在 `hub/app.ts` 挂载。
- [x] 4.3 托管建任务入口（`hub/ledger/tasks.ts:477–493,575–592,910–914,925–963`）：同键命中时核可见范围、项目与种类，跨种类或跨项目 `idempotency_conflict`，不返回原任务。
- [x] 4.4 `hub/ledger/tasks.ts`：`replyTask`（交付同批 `replied` + `unblocked`）、`cancelTask`、`retryTask` 按 D7 分流——重试先保留作用域校验，再分种类，`tasks.ts:1136–1165,1185–1199` 的托管角色和主管原因限制留在托管分支；`getTask` 给出 `delivery` 段；`listTasks` 的 `kind` 贯通到 store。
- [x] 4.5 收件箱（`hub/inbox/reactor.ts:387–411,501–503,647–649,715–716,751–771`、`blocked.ts:4–14`）：交付任务重试不产生派工提醒；关闭表与即时、重启两处补偿都认 `task.accepted`；交付卡住条目来源写"领取人上报"，`other` 列出缺什么、试过什么，不引用角色、执行器、节点。
- [x] 4.6 主管（D7，限于代答候选、唤醒输入、统计和报告）：`hub/supervisor/delegation.ts:262–291` 候选排除交付任务，`projection.ts:219–234,271–274` 只统计托管，`report.ts:165` 不把交付任务归为"未知执行器"。
- [x] 4.7 `hub/policy/service.ts:111–118,167–188` 只扫描托管任务。
- [x] 4.8 `hub/server/run.ts:219–230,339–383` 组装交付服务。

**完成标准**（新测试放在 `packages/hub/test/delivery-*.test.ts`；身份用 user token，冒用身份用 `X-Raindown-Actor`；新数据目录一律经 `raindown init`（3B）建立，不手造文件冒充初始化）
- 接口协议：经真实 HubClient（`core/daemon/client.ts`）核对托管与交付两种成功响应都被客户端接受，交付重复提交的 `seq` 为 `null`（worker-report "交付重复提交的响应"的中枢部分）。
- deliverable-spec：建任务层面的"字段类型不在允许范围内""约定不存在""引用未登记的检查器""检查器名是对象自带的属性名"（`constructor`）"必填字段引用不存在的字段""没有任何验收检查"都无事件；"约定是指向别处的链接"直接建任务返回 `unknown_deliverable` 且未读目标；"约定里写了密钥"用注入的登记值、给出字段路径且不回显；"人工确认"同批 `task.checked` 有 `needs_human` 与原提示；"建任务后修改约定"版本与交单判定都不同；"重放后副本不变"移走约定文件后重建仍能按副本交单；"带观察期的约定"签收后立即 `done`；"首次初始化后直接建任务"在 `raindown init` 建的新目录里不指定约定时固定 `general`。
- delivery-tasks："使用者建任务"核一次 `task.created` 与 `general` 版本；"负责人不是本人" `owner_not_allowed` 无任务；"项目不存在" `unknown_workspace` 无事件；"重复建交付任务"文件删后重试返回原任务、`task.created` 只有一条；"跨种类重复"两个方向都 `idempotency_conflict`，另测两个入口用同一键**并发**争抢只建出一张、另一个冲突且不带原任务内容；"使用者领取"；"重复领取"并发首次只有一个 `claimed: true`，已有领取后两个都为假；"不能领取的状态"；"失败重领后旧请求迟到"带旧编号与旧键的同内容、不同内容都 `claim_inactive`、探知不到旧提交，新领取复用同键成功；"冒用身份"结果单字段有误、键命中、键未命中三种回复相同；另用可见的本人请求配受控的异主历史领取读取夹具单测领取归属判定（`not_claimant`），用别的任务的领取编号测 `claim_not_found`，不可见任务与不存在都返回 `not_found`；"交齐"经真实客户端验回执；"缺两项"；"补齐后用原键重交"；"证据里有密钥"外层 `submission_rejected`（422）、问题 `secret_suspected`、不回显；"一单多种问题"一次列全且不返回旧回执；"网络重试"重复响应 `seq` 为空、签收后的那次带签收决定；"同键不同内容"串行与并发；"被退回后原样重交"两次都不带键；"换键原样再送审"；"不同任务使用相同的键"；"提问后得到回答"经收件箱真实回答、同批送达、无重排、show 可见、条目关闭；"报无需处理"含 `progress`；"需要人看"；"退回再补交再签收"；"退回不写原因"直连 HTTP 空白原因被拒；"不带提交编号"接口层 `invalid_arguments`；"对着旧编号签收或退回"两种操作分别无事件；"自己交自己签"；"冒用身份调用接口"user token 降级的 403 `user_only` 与派工令牌的 `forbidden` 分开测；"取消进行中的交付任务"无 `task.cancel_requested`；"取消等验收的交付任务"结果单 `void`；另测 `blocked` 时取消后条目关闭；"agent 取消交付任务"接口层 `user_only`；"重试失败的交付任务"旧编号的交结果、提问、卡住、失败四类上报都 `claim_inactive`。
- 大小：中文长文本在限额内能交；长证据组合整体超限返回 `submission_rejected` 且无事件。
- task-ledger "缺少 workspace""workspace 未定义"补交付入口与无事件（`ledger-tasks.test.ts:116,149` 已验托管）；"交付任务带执行器"接口层拒收，并用真实 store 追加带 `executor` 的交付 `task.created` 被拒；"两种任务同一账本"接口列表与种类过滤；"重复提交"保留托管原例（`ledger-tasks.test.ts:183–212`）；"跨 workspace 重复"冲突。
- 其他能力：task-interaction "回答交付任务的提问"（同批、无重排、show、条目关闭）；task-assignment "卡住的交付任务不能重试"；task-mandate "交付任务不收策略变化"（用同一条受影响的规则，只通知托管；现有"删除了一条代批规则"照常，保留 `verifying`，`hub/test/policy-service.test.ts:215–249`）；hub-daemon "冒用身份签收"（接口与网页两入口在 7B 补网页）、"AI 批准自己的审批请求"（明确 user token 降级与真实 403，`hub/test/replies.test.ts:415`）。
- worker-report："为别的任务上报"补 `forbidden` 码；"普通进展"启动反应器后无唤醒、无收件箱条目；"用派工令牌上报交付任务"；"无需处理"（托管）照常；"托管任务带结果单字段"路由层三种非法输入都 `invalid_arguments`、无事件、假 GitHub 客户端零次调用；"有效的托管交付物仍被核对"照常；"交付任务带网址交付物"；"交付任务提问缺推荐项"无事件、仍 `running`；"交付任务提问带合法推荐项"账本里问题、选项、推荐项原样。
- 主管："启用代答的项目里交付任务提问"同项目混合时交付条目直接推送、无 `task.reply_delegated`、无唤醒，托管照旧委托；"交付任务不进主管统计"同项目报告与投影不计交付；"reply 唤醒不能建交付任务"的直连 HTTP 部分 `reply_only_wake` 先于 `user_only`（经绑定工具的部分在 5B）。
- 收件箱："卡住条目写明缺什么"实际推送与条目正文都含缺失与尝试；"失败重试后签收不留提醒"普通情况下即时关闭，另在重启前故意让反应器漏消费签收事件，重启补偿后关闭。
- inbox "交付任务的提问推到手机"：条目来源"领取人上报"、阶段、A/B 两个按钮；托管的"结构化提问推到手机"照常（`hub/test/inbox-reactor.test.ts:93–121`），条目来源仍为 `basis`。

---

## 5B. 操作、命令行与说明（难）

- [x] 5B.1 `core/ops/delivery.ts`：`task_create`（命令 `task new <goal>`）、`task_claim`、`task_accept`（`userOnly`，`--submission-id` 必填）、`task_return`（`userOnly`，位置参数 `id reason`，`--submission-id` 必填），加入 `ops/index.ts`；只使用 1C/5A 定好的权限与格式。
- [x] 5B.2 旧载荷改名提示：`core/interface.ts:26–49` 会先验输入，带 `role`、`executor` 的托管合同发给 `task_create` 时，在解析错误处给出"改用 `task_create_managed`"的提示（不能只放在 `run` 里）。
- [x] 5B.3 `raindown_report`：接上 1C 的合并输入；`report --file result.json` 时操作从文件取 `id` 放进路径，交付请求体不含 `id`；`core/ops/report.ts:6–18` 说明改为"向中枢上报托管任务的进展，或交付任务的结果单、提问、卡住与失败"；被拒收时错误 `message` 逐行列出"字段名：问题"（失败时 `human` 不运行，`cli/output.ts:23–35`），`--json` 保留 `details.problems`。
- [x] 5B.4 `core/ops/tasks.ts`（5A 交接后）：`task_show` 交付段（约定名与版本、观察期"本版本不生效"、领取、结果单、检查、决定与"本人确认"、问题与回答），交付任务隐藏空派工表；`task_list` 加 `--kind`，`ops/tasks.ts:64–79` 的列表列加种类；`ops/tasks.ts:157` 的重试帮助写清"交付只允许本人重试失败的任务，重试后需重新领取"；`ops/tasks.ts:252–255` 的回复输出按种类分支：交付输出"回复已送达，任务继续进行"，托管保留两种。
- [x] 5B.5 守卫补全：决定类映射核新增的 `task_accept`、`task_return`；四个本人专用接口（签收、退回、回复、取消订阅）都必须被实际命中。
- [x] 5B.6 新增 `docs/delivery-tasks.md`（D13），写给不懂技术的人；`raindown task --help` 的说明同样。

**完成标准**（经临时中枢的命令行与 MCP 联测）
- delivery-tasks "使用者建任务"经 `raindown task new`；"agent 建任务"：`claude` 会话能看到 `task_create`，调用得 `user_only`、无事件；"使用者领取"经命令行；"agent 领取"：`codex` 会话 `task_claim` 得 `user_only`，仍 `queued`；"缺两项"：`raindown report --file result.json` 退出码 1、两行问题、状态不变，`--json` 有结构化问题；"一单多种问题"命令行一次列全；"提问后得到回答"经 `raindown task reply`，核输出文字"回复已送达，任务继续进行"、状态 `running`、无重排；"退回再补交再签收"经命令行；"退回不写原因"：缺参数退出码 2、空白原因被拒；"不带提交编号"：`task accept` 与 `task return` 缺编号都退出码 2、任务仍 `verifying`；"自己交自己签" show 显示"本人确认"；"列出工具"：三类会话列表与按名调用七个本人专用操作都不可用，派工精确名单不变；executor-claude-sdk "派工会话的工具名单"（`node/test/claude-sdk.test.ts`）：派工会话的 raindown 工具只有受限名单（`raindown_report`、`task_show`、`kb_search`、`kb_get`、`kb_query` 与限定本任务的 `event_get`），没有 `kb_journal`、`task_create_managed`、`task_create`；"agent 取消交付任务"：`claude` 会话 `task_cancel` 得 `user_only`。
- knowledge-access "MCP 会话看不到本人专用操作"补齐 `task_accept`、`task_return`；"旧的托管载荷发给新工具"：错误消息给出新托管名，无事件；"中枢未运行时建任务"：两个工具都 `hub_unavailable` 且 `retryable`，托管那次用合法托管角色，避免先被本地 `unknown_role` 拒绝；替换第 0 节"调 `task_create` 返回 `unknown_tool`"的临时断言。
- worker-report "交付重复提交的响应"经命令行：两次都成功退出，第二次序号为空。
- task-ledger "两种任务同一账本"：`raindown task list` 两类都有、列出种类，`--kind` 过滤；"查看已签收的交付任务"：`task show` 列出每份结果单、检查结果与签收人；"查看已完成任务的结果"：补命令行打印产物与验收命令退出码（`hub/test/ledger-tasks.test.ts:256` 只验 HTTP）。task-assignment "交付任务没有派工"：领、失败、重试、再领后 show 列出两条领取、没有派工表、`attempt` 不变。
- task-stage "只看等我的任务"：在 `cli/test/tasks-hub.test.ts:164–196` 托管三类的基础上加交付任务混排与分页；"只看待领的任务"：`--stage unclaimed` 只列交付待领，排除托管队列。
- deliverable-spec "带观察期的约定"：`task show` 注明不生效。
- executor-claude-sdk（交付部分，`node/test/claude-sdk.test.ts`）："worker 创建任务需要审批"补 `task_create`：不自动放行、审批回调被调用、批准前无任务；批准后仍由中枢返回 `user_only`；派工会话仍看不到它。
- supervisor "reply 唤醒不能建交付任务"：经绑定的 MCP 工具调用 `task_create_managed`、`task_create`、`brief_update` 都 `reply_only_wake`（`cli/test/supervisor-wake-e2e.test.ts:438` 扩到三个），与第 4 节的直连 HTTP 部分合起来覆盖两条路径；"用通用接口批准"：supervisor MCP 会话按名调 `task_reply` 得 `unknown_tool`，直连 HTTP 得 403 `user_only`；"回复未委托的卡住"：supervisor 对策略判定为 `user` 的授权请求调 `task_respond approve` 得 `not_delegated`，任务保持 `blocked`，无事件。
- 守卫：删掉 `task_accept` 或 `task_return` 的标记时守卫失败；四个本人专用接口都被命中。

---

## 7B. 网页路由与最小模板（难）

- [x] 7B.1 D14 的路由：每个路由自己检查会话；每个 `POST` 先查同源 Origin 与会话再读表单（`hub/ui/app.tsx:78–100,165–171,215–235` 全局只有 Host 与安全头，不能依赖）；身份固定 `user`、渠道 `web`。
- [x] 7B.2 最小可用模板与转义：看板卡片与链接、新建任务页、任务页（合同、约定副本、领取、结果单历史、检查、决定、按状态出现的按钮）、各表单；动态文字一律 JSX 转义并先 `redactSecrets`（含注入的登记值名单），首次提供页面时即落实。
- [x] 7B.3 表单转换：交结果表单用 `multipart/form-data`，解析前有硬上限、另限传输开销，结果单按规范 JSON 字节判 128 KiB；`field.<name>` 与控制字段 `_summary`、`_key`、`_claim`、`_submission`、`_reason` 分开；每次渲染生成新的 `_key`；成功 303 回任务页，失败 422 重渲染并保留输入、问题标在字段旁，疑似密钥的原值不写回 HTML、隐藏字段或错误详情。
- [x] 7B.4 看板取数用第 2 节的完成列查询；在 `hub/server/run.ts` 接上网页依赖。
- [x] 7B.5 看板排列（D14）：解析 `layout` 参数与 `rd_board_layout` cookie，合法值 `list`、`columns`、`projects`，缺省 `list`；带合法参数时写 cookie，不合法的值忽略且不写；三种排列各有最小可用模板（分组与卡片内容相同），页头有保留项目筛选的切换链接。

**完成标准**（带会话 cookie 与 Origin 的路由测试）
- task-board-web "刚建的交付任务"定位到待领列的实际卡片与链接，按项目筛选；"等待验收"；"进行中显示领取人"不含节点信息；"完成列取最近结束的"（两个项目各有 50 张以上已结束任务，区分先筛再截与先截再筛）；"选错约定"先渲染再改坏文件，422、错误码与具体问题、保留目标、无创建；"查看已签收的任务"两份历史、原因、签收人与本人确认、终态无按钮；"网页上缺项" 422、字段旁提示、保留输入、仍 `running`，疑似密钥的证据值不出现在返回页面；"双击提交"同一表单并发两次：一份结果单、一条 submitted 和一条 checked，两次 303；"网页退回"回 `running`、有原因与新表单；"对着旧页面签收" `stale_submission`、第二份仍待审、无新事件；"跨站提交"对建任务、领取、交结果、回答、签收、退回、取消每个写入口用有效会话跨源都 403 `origin_denied`、无事件，另测没有会话的写入；"未登录访问看板"看板与详情都不含任务内容。
- task-board-web "切换排列"三种排列下同一批任务与分组相同、地址带排列、项目筛选保留；"记住上次的排列"带 cookie 不带参数；"没选过时用清单"；"不认识的排列"不报错、不写 cookie；"按项目排列"两行、空项目不出现。上面看板的各场景在三种排列下各跑一遍（用同一组断言参数化，不是只测缺省排列）。
- delivery-tasks "换键原样再送审"的网页部分：退回后打开的新表单交同样内容得到新的提交编号；字段名叫 `summary`、`idempotency_key` 的约定能正常交。
- hub-daemon "冒用身份签收"的网页部分：网页身份固定为本人，不受请求头影响。
- deliverable-spec "带观察期的约定"页面注明不生效；"首次初始化后直接建任务"表单有两项、`output` 标必填。
- 大小：表单编码下五个各 4000 字的中文字段能交（multipart 不按百分号编码膨胀）；超过硬上限的请求在解析前被拒、无事件。

---

## 7A. 网页导航、排版与样式（易）

- [x] 7A.1 页头加"看板""需要我的"；看板三种排列（清单、四列、按项目）、排列切换入口（标出当前所选）、卡片、任务页的排版。清单排列里"等你"的卡片带直达任务页对应动作的入口。
- [x] 7A.2 样式只写进 `app.css`；不写内联脚本与样式；三种排列在手机宽度和深浅色下都可用（四列在窄屏横向滚动，按项目在窄屏每行内横向滚动）。

**完成标准**
- 7B 的路由测试复跑照常通过。
- 手工：演示已合入，按 `docs/demo.md:7–17` 在隔离的演示目录用 demo init、start、ui 全套命令，不混用默认数据目录；从看板点进去走一遍 建 → 领 → 漏填被拒 → 补齐 → 退回 → 补交 → 签收；看地址栏与页面标题；三种排列各切一遍并确认重新打开后记住上次的选择；缩到手机宽度看三种排列的看板与任务页；深浅色各看一遍；交结果后刷新不重复提交。截图附在合并请求里。

---

## 8. 端到端测试（难）

新文件 `packages/hub/test/delivery-e2e.test.ts`，只用临时数据目录，不调用任何模型。项目一律用 `ws/global`（新数据目录只有它），或在夹具里先登记项目。

- [x] 8.1 无节点全流程：`raindown init` → 起中枢 → 命令行建交付任务 → 领 → 交缺项被拒（无新事件）→ 补齐交（不带键）→ 退回（写原因）→ 不带键原样重交拿到已退回的回执 → 改后重交（不带键）→ 网页路由签收 → `done`、"本人确认"；中途一次提问并经收件箱回答。
- [x] 8.2 约定改动：建 A 后给 `general.yaml` 加必填字段，再建 B；A 不要求新字段、B 要求；版本不同。
- [x] 8.3 混合账本、重启与重建：同一中枢里排一张交付任务和一张 `executor:fake` 托管任务，模拟节点（`hub/test/nodes.test.ts` 的做法）领到托管任务并跑到 `done`，交付任务始终 `queued`、无 `task.started`；之后在同一个账本完成 8.1 的交付流程。记下两种任务的 `task show`、领取与回执 → 停止中枢 → 用同一目录重启 → 核对两种 show、领取与回执不变 → 在线执行 `raindown hub rebuild`（`cli/src/commands/hub.ts:140–142`）→ 逐表比较事件派生的列（排除心跳等软状态，见 `hub/ledger/store.ts:1798–1819,2369–2377`、`ledger-property.test.ts:527–535`）→ 两个入口的建任务重试仍返回原任务。重建不能代替重启。
- [x] 8.4 节点只领托管任务：只有交付任务在队列时，模拟节点领取等待后为空，无租约、无 `task.started`。
- [x] 8.5 两个入口等价：两张同条件交付任务，一张命令行签收、一张网页签收，比较两条 `task.accepted` 事件里的身份与本人确认（knowledge-access "命令行由本人调用"）。
- [x] 8.6 旧数据目录：在 `state/` 下放旧版本的账本文件（`raindown.db` 及其日志），经命令行起中枢时退出并提示换新目录、列出旧文件，`state/` 逐文件逐字节不变、不生成令牌。
- [x] 8.7 内核不依赖模型：`packages/core`、`packages/hub`、`packages/mcp` 的 `package.json` 依赖里没有模型开发包（已有同类检查则复用）。

**完成标准**
- 8.1–8.7 全过；合并请求说明写明覆盖了 task-ledger "混合账本重建""用旧数据目录启动"、node-protocol 两条与 delivery-tasks 主流程。
- 全部完成后 `openspec validate add-delivery-tasks --strict` 通过。
