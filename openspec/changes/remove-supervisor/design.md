# Design

路径相对 `packages/`，按名字找，不记行号。

## Decisions

### D1 没有要兼容的主管历史

已核实：使用者机器上的旧账本是老格式，文件名在 `core/src/ledger/compat.ts` 的旧名单里，新版本来就拒绝读；新版账本没有在真实环境用过；正式部署用全新目录。

所以主管的事件、字段、来源、身份、执行器、错误码**全部直接删**，不留只为重放的类型和分支，不留只能忽略的旧条目，不写升级收尾和提示。旧文件被手工抄过来时，要的是两件事：报错说得清楚，权限不会变宽。

其中 `INBOX_SOURCES` 的 `proposal` 是知识库换代留下的，不归本变更管，不动。

### D2 合并请求那条路：删（使用者 2026-12-23 决定）

合并由本人在代码托管平台上做。策略动作 `pr.merge` **留**：它拦的是托管任务里的 agent 自己执行 `gh pr merge`，删了等于放宽权限。

### D3 策略里不认识的档位按"要本人批"

现状：`core/src/policy/config.ts` 的 `loadPoliciesConfig` 遇到校验不过的规则就报错并**跳过**。这条规则原本要人批，跳过后请求可能落到更宽的自动放行规则上。

改成：只有 `level` 缺失或不认识、其余字段都合法时，这条规则按 `draft-approve` 生效，同时照旧进错误清单。其他字段写错的规则仍然跳过——范围、动作或条件看不懂时，不知道它想管什么。删掉 `supervisor` 档位之后，抄过来的 `level: supervisor` 自然落进这条通用规则，代码里不提主管。

`node.yaml` 和执行配置照现有规则：不认识的字段或类别报错，写明文件、字段和可用的值。`workspace` 配置是宽松解析，多出来的 `supervisor:` 段不起作用。

### D4 混在主管代码里、必须留下的

| 留下的 | 现在在哪 | 去哪 |
|---|---|---|
| 父任务链层数上限（普通 AI 身份建子任务也受限） | `hub/src/ledger/supervisor-checks.ts` 的 `chainDepth`，上限取自 `supervisor.limits.chain_depth` | 新文件 `hub/src/ledger/task-rules.ts`，常量 8。不加配置项 |
| 非使用者建任务时验收命令逐条过策略 | `hub/src/ledger/tasks.ts` | 不动，测试搬家 |
| 幂等键前缀 `role:`、`isTerminal`、`taskKind` | `supervisor-checks.ts` | `task-rules.ts` |
| worker 看不到 `inbox.*` 事件 | `core/src/ledger/delegation.ts` 的 `hiddenFromWorker` | `core/src/ledger/events.ts` |
| 隔离环境里要越界的命令必须问本人（`escapes_isolation`） | `node/src/precheck.ts`、`codex-orca` | 不动 |
| 交付任务提问直接给本人（现在靠 `no_delegate: true` 标明） | `hub/src/delivery/service.ts` 写、账本核对 | 和委托一起删掉这个字段。没有历史，写入和核对同一节改 |
| 只读审查任务：准备差异、结构化结论、中枢写目标 | `node/src/review-prep.ts`、`claude-sdk.ts`、`tasks.ts` | 留。判断从项目的 `reviewer_roles` 改为 `reviewerRoleProblem`（执行配置确实只读） |
| `core/src/ledger/review.ts` 里结论的规范化函数 | 同文件还有合并资格函数 | 前者留，后者删 |
| `ws_brief` | `core/src/ops/workspace.ts` | 留，去掉主管笔记和中枢数据 |
| `raindown mcp --workspace` | `cli/src/commands/mcp.ts` | 留。它只约束声明了项目绑定的写操作，文档照实写 |

**长内容分页和可见范围**：普通任务的 `task_show` 分段分页（事件、尝试、回复）、`event_get` 读直通给本任务的评论原文、越界与不存在的响应相同（`task_show` 查别的任务一律 403 `forbidden`，`event_get` 查看不到或不存在的事件一律 404 `not_found`），都留，用例从 `hub/test/context-reads.test.ts` 逐条保住。`section=instruction` 和 `origin_instruction` 则**删**：核对过全部写入处，它们的内容只来自主管唤醒里的 `user.instruction`，普通任务的合同从来不带；普通任务的目标是全文给 worker 的，不截断。

### D5 谁还在读合并请求

| 功能 | 代码 | 处理 |
|---|---|---|
| 订阅自己开出的合并请求，接收评论和检查结果 | `hub/src/pr/{watcher,subscriptions,passthrough}.ts`，自己调 GitHub 接口 | 留，去掉唤醒主管的去向 |
| 已开出合并请求时判定任务完成 | `hub/src/nodes/existing-pr.ts` | 留 |
| 审查前准备差异与代码 | `node/src/review-prep.ts`，用 `github.ts` 的 `prView`、`prDiff` | 留 |
| `codex-orca` 结束时确认合并请求 | `node/src/codex-orca/` | 留 |
| 合并状态、检查汇总、流水线、合并命令 | `node/src/github.ts` 的 `prMergeState`、`prSnapshot`、`prChecks`、`prMerge`、`prDisableAuto`、`runList`，`node/src/client.ts` 的 `showTask`、`listTasks` | 只有 `pr-merge` 在用，删 |

**评论交回怎么验**：现在的版本里 worker 与本人共用 GitHub 登录，`watcher.ts` 把所有评论都判为"只作上下文"，真实评论到不了"交回"这一步。不为验收放宽这个判断。分两边验：用测试写入一条已获准的评论（`pr.event` 的 `allowed: true`，做法照现有 `pr-wake.test.ts`），验交回、去重和恢复被拒都进收件箱；用真实的轮询代码加共享登录，验评论只作上下文、交回返回 `handback_invalid`。

### D6 清点：整块删的

| 位置 | 节 |
|---|---|
| `core/src/{role-templates,templates}.ts` 的主管、合并模板 | 1 |
| `node/src/pr-merge.ts`、`cli/src/commands/node.ts` 的注册、`node/src/{github,client}.ts` 只为合并的方法 | 6 |
| `hub/src/briefs/`、`core/src/ops/brief.ts`、`core/src/write/{brief,brief-capability}.ts`、`brain/briefs/` 保留目录（`entries.ts`、`kb/paths.ts`、`write/{policy,commit,render}.ts`、`templates.ts`） | 7 |
| `hub/src/{supervisor,supervisor-tools}/`、`core/src/ops/supervisor.ts`、`core/src/write/decision.ts`、`cli/src/commands/supervisor.ts`、Telegram `/ask`、收件箱三种来源与委托、日报三段、提案与选项页面、`core/src/daemon/client.ts` 的对应方法 | 8 |
| `node/src/wake-token.ts`、预留槽、代批复核、主管会话、`supervisor-session` 隔离、`hub/src/policy/approval.ts` | 9 |
| `hub/src/server/wake-tokens.ts`、唤醒身份（`auth.ts`、`events.ts`、各路由、`mcp/src/server.ts`）、委托与来源的账本校验、`tasks.origin` 等列 | 10 |
| 事件、请求响应、错误码、合同字段、`ROLE_KINDS` 的两类、执行器 `pr-merge`、`supervisor` 保留身份、`policyLevel` 的一档、阶段 `waiting-supervisor`、`core/src/schema/supervisor.ts`、`core/src/ledger/{supervisor-api,delegation}.ts`、`doctor` 的主管检查、`core/src/format/usd.ts`、日报的主管字段、`fwk_` 脱敏规则 | 11 |

### D7 怎么排才能早点一起做

先把**普通功能对主管的依赖**拆掉，这几件互不相干，现在就能分给六个人（1–6 节）。拆完后主管只剩自己用自己，7、8 从中枢整块删，9、10 清两头，11 收公共类型。类型和枚举留到最后一起删，前面各节只停止使用，所以每节合并后都能编译。

中间版本：第 8 节之前，已有主管配置的目录里主管还能动，只是评论不再唤醒它、合并没人执行；新目录从第 1 节起就没有主管。第 8 节之后没有任何东西会唤醒它。

## Risks / Trade-offs

- **通用断言跟着主管测试一起丢** → 第 3 节逐条搬完，后面各节才许整文件删；搬家清单写在 tasks 第 3 节。
- **和正在合并的成效各节撞文件** → 第 7、8 节等成效第 7、9 节合并；1–6 节里只有第 4 节碰到 `run.ts` 一行。
- **第 8 节很大** → 只删不改行为；行为改动都已在 1–6 节做完。
- **误伤角色叫醒** → "不许碰"的文件在每节合并前查差异为空。

## 轻量预算

不加进程、端口、定时器、表、配置项、依赖、工具或接口。减 11 个接口、7 个工具、2 个顶层命令。
