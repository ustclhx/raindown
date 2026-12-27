# Tasks

## 分工与依赖

| 块 | 内容 | 要先合并 |
|---|---|---|
| 1 公共接口 | 来源类型、按来源定的规矩、版本、新原因、接入点的空实现、两路的接线位置 | `add-bot-connect` 第 3 到 6 块 |
| 2 账本与可见范围 | 投影列、校验、轮次查重、可见性、历史过滤、经验 | 1 |
| 3 上报、结算与通知 | 必带重发号、旧号、只认运行页、四个接入点、真的发出通知、自动规则和线索 | 1 |

1 合并后 2、3 同时开。`add-conversation` 和 `add-flows` 都只依赖本变更，三块全部合并后两路同时开工，哪一路先好哪一路先上线。

### 每块合并的条件

- `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过，云端检查为准；本机只跑相关的测试文件。
- 只要求本块能验的 Scenario，各块末尾写明是哪些；第 1 块账本还在拒绝新字段，只验类型和"旧行为没变"。最后一块合并时全部 Scenario 都要有对照。
- **现有测试一条不改**，已写明的例外除外（2.6）。需要改写才能过，说明行为变了，先停下查。
- 示例只用 `demo-bot`、`aa`、`bb`、`cc`、`ws/demo-app`。

### 共改文件

没列在这里的文件，只有一块会改。

| 文件 | 谁改什么 |
|---|---|
| `core/src/ledger/events.ts`、`schemas/` | 1 独占，含接 `chat-events.ts`、`flow-events.ts` 的两行 |
| `core/src/principals/visibility.ts` | 1 加两个字段并填值 → 2 改 `canSeeTask` |
| `core/src/principals/role-events.ts` | 1 核白名单 → 2 加按人过滤 |
| `core/src/principals/wake.ts` | 3 独占 |
| `core/src/ledger/task.ts` | 1 独占：任务视图加 `basis`、`last_claimant` |
| `core/src/ledger/protocol.ts`、`core/src/principals/{brief,brief-layout}.ts` | 1 加错误码 → 3 给说明里两路要加的键开口、算剩余字节，`ROLE_CLIENT_PROTOCOL` 加一 |
| `hub/src/ledger/unopened.ts` | 1 列出还不收的写法 → 2 删来源和两种新原因 → 两路各删自己的收件箱来源 |
| `hub/src/ledger/store.ts` | 1 写入、重放、打开账本时都照 `unopened.ts` 拒绝，接 `chat-checks.ts`、`flow-checks.ts` 的两行 → 2 换成真正的校验 |
| `hub/src/ledger/tasks.ts` | 2 改经验；3 改 `cancelTask`、`retryTask` 和接说明的口子。两块改的函数不同，2 先合 |
| `hub/src/delivery/{service,routes,queue}.ts` | 3 独占 |
| `hub/src/wake/service.ts`、`hub/src/automation/index.ts`、`hub/src/kb/{signals,missed}.ts` | 3 独占 |
| `hub/src/ui/{task-views,task-actions-view}.tsx` | 3 独占：不会通知的那句只对没有来源的显示；归运行页管的不给按钮 |
| `hub/src/server/run.ts` | 3 装空的接入点 |

## 1. 公共接口

改：`core/src/ledger/{events,index,task,protocol}.ts`、`core/src/inbox/{schema,config}.ts`、`core/src/principals/{visibility,role-events}.ts`、`hub/src/ledger/{store,scrub}.ts`、`hub/src/ui/inbox-views.tsx`（只加两种来源的叫法）。新建：`core/src/ledger/{basis,chat-events,flow-events}.ts`（后两个先是空表）、`hub/src/ledger/{chat-checks,flow-checks}.ts`（先是空的）、`hub/src/ledger/unopened.ts`（还不收的写法）、`hub/src/delivery/hooks.ts`。

- [x] 1.1 按 design D1、D2、D3 写 `basis.ts`：`taskBasis`、`basisRules`、`taskRev` 和标识的格式。
- [x] 1.2 `task.created` 加 `basis`；`task.requeued` 加两种原因和 `round`、`inputs`、`missing`；收件箱来源加 `chat`、`flow`；错误码 `use_run_page`。账本收到先整批拒绝。
- [x] 1.3 写 `hooks.ts` 的四个接口和空实现。
- [x] 1.4 核对角色读到的历史里没有 `basis`、`inputs`、`missing`。
- [x] 1.5 跑 `schemas:gen`。

验：旧事件逐条重放，投影逐字节相同；没有一条生产路径写出新字段；`basisRules(null)` 与现在的规矩逐项相同。对应 Scenario：请求里夹带来源、没有来源的任务、有人在别处另写一遍、数版本。

## 2. 账本与可见范围

改：`hub/src/ledger/{schema,apply,store,observation-checks,tasks}.ts`、`core/src/principals/{visibility,role-events}.ts`、`hub/test/role-visibility-guard.test.ts`、属性测试的生成器。

- [x] 2.1 投影加两列；重建后相同。
- [x] 2.2 `basis` 的校验：互斥、写入者、轮次恰好接着最大的、只能接在最新一张后面、两种新原因的前后状态和写入者、中枢取消工作流的任务、工作流的领取人是角色；对话来源放开 `readonly` 和 `provenance`。
- [x] 2.3 叫醒计划的校验按 D7 放宽。
- [x] 2.4 `canSeeTask`、列表查询、经验（截取之前）按 D4 改；历史按 `past` 过滤；守卫测试加上来源和最近领取人两个维度，另加"读任务的地方"清单。
- [x] 2.5 属性测试的随机事件里加上三种来源、重做、换人、取消后新建。
- [x] 2.6 打开来源：校验和可见范围都好了以后，从 `hub/src/ledger/unopened.ts` 的 `UNOPENED` 删掉对应的行，写入、重放、打开账本三处一起放开。`hub/test/ledger-basis.test.ts` 里读来源的正例随之自动启用，`UNSUPPORTED` 里同样删掉这几行。`hub/test/wake-plan-legacy.test.ts` 的 `added` 期望值可以多出 `basis_kind`、`flow_run` 两列，这个文件只许改这一处。`hub/test/ledger-connect-upgrade.test.ts`、`hub/test/ledger-knowledge.test.ts` 同样逐列比对投影，只在它忽略新列的那一处加上这两列，并断言旧任务上都是空。
- [x] 2.7 读任务时，没有来源的不再查建单事件、最近重做和最近领取人：按 `basis_kind` 用条件表达式跳过，只有工作流的查重做；权限查询直接读 `basis_kind`。

验：同项目第三人对对话和工作流的任务，在列表、计数、详情、历史、领取、上报、经验、父任务八处各试 100 次，看到 0 次；重做到第 2 轮后再插第 1 轮、取消后新建重复的轮次、上一张没结束就新建、对旧的一张换人都被拒，重放后仍被拒。

## 3. 上报、结算与通知

改：`hub/src/delivery/{service,routes,queue,hub-task}.ts`、`hub/src/ledger/tasks.ts`、`hub/src/wake/service.ts`、`hub/src/automation/index.ts`、`hub/src/kb/{signals,missed}.ts`、`hub/src/server/run.ts`、`core/src/principals/wake.ts`、`hub/src/ui/{task-views,task-actions-view}.tsx`。

- [ ] 3.1 上报时按 `basisRules` 要求重发号、拒绝待取时的旧领取号。
- [ ] 3.2 归运行页管的任务，本人直接领、取消、重试、换手、接管、放回、签收、退回、平台签收九个入口都返回 `use_run_page`。
- [ ] 3.3 接上四个接入点，说明的格式给两路要加的键开口，先按编码后的字节数给必填内容（使用者的话、各份编号、缺谁和原因）留出空间，再缩别的；排队和通知选单都问 `refuse`。
- [ ] 3.4 `planWake`、`arrangedFor` 按 D7 改；中枢重新排队时也能带计划。
- [ ] 3.5 只给经手人看的任务不触发审查规则、不进知识线索。
- [ ] 3.6 `hub-task.ts` 分成两种：按规则开的（必带 `automation`）和按来源开的（带 `basis`）。

验：总入口派的、别处交代的、自己起而名额满的、工作流的各一张，本机接收端**真的收到**通知，空出名额后和重启后各再验一次；没有来源的角色建单仍零请求。装一个测试用的接入点，让它在两份都完成时多写一张：同时交 100 轮恰好多一张；写到一半出错一张都没有，重发后恰好一张。已有的审查规则对私有任务 0 次触发。没装接入点时，领取和上报的返回逐字节不变，`agent-text-size` 的数字不变。
