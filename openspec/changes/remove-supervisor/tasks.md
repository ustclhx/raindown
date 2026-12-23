# Tasks

## 分工与依赖

每节一个人、一个合并请求。"难"的节由主协调人读差异、自己跑测试、逐条核对。**开工前先归档 `add-reviewed-knowledge` 与 `add-decision-outcomes`。**

| 节 | 内容 | 难度 | 依赖 |
|---|---|---|---|
| 1 | 旧账本样本；搬走混在主管测试里的通用断言；端到端夹具换正向对照 | 难 | — |
| 2 | 新目录不再生成主管与合并的配置 | 易 | — |
| 3 | 关入口、拆接线、删中枢主管目录；评论与交回改进收件箱 | 难 | 1 |
| 4 | 节点与合并执行器 | 难 | 3 |
| 5 | 策略、执行配置文件的读取与体检 | 难 | 2、3 |
| 6 | 账本、建任务与鉴权 | 难 | 3 |
| 7 | 公共类型收口，重新生成 `schemas/` | 难 | 4、5、6 |
| 8 | 文档、PRD | 易 | 5（可与 6、7 同时写，在 7 之后合并） |
| 9 | 旧目录升级验收与残留检查 | 难 | 7、8 |

**能同时做**：1 与 2；4、5、6；7 与 8（写）。最长一条线是 1 → 3 → 6 → 7 → 9。

### 共改文件与收口人

| 文件 | 谁改 | 约定 |
|---|---|---|
| `hub/src/server/run.ts`、`hub/src/app.ts`、`hub/src/index.ts`、`core/src/ops/{index,binding}.ts`、`cli/src/commands/index.ts` | 3 | 3 一次拆完；4 只删 `issueWakeToken` 一处传参，6 只删 `wakeTokens` 的创建与传参 |
| `core/src/ledger/{events,protocol,task}.ts`、`core/src/roles.ts` 的枚举、`core/src/schema/`、`core/src/workspaces.ts`、`core/src/index.ts` | **7** | 4、5、6 不删这里的类型和枚举值，只停止使用；3 删掉中枢接口时可以删对应的接口登记和请求响应定义 |
| `core/src/roles.ts` 的加载提示、`core/src/doctor.ts` | 5 | 7 只删剩下的枚举 |
| `hub/src/nodes/service.ts`、`hub/src/nodes/existing-pr.ts` | 4 | 6 不碰 |
| `hub/src/ledger/{store,apply,tasks,schema,supervisor-checks,routes}.ts` | 6 | 3 只删 `tasks.ts` 对 `supervisor/observe.ts` 的引用 |
| `hub/src/inbox/*`、`hub/src/channels/*`、`hub/src/reports/daily.ts`、`hub/src/pr/passthrough.ts`、`hub/src/ui/*`、`hub/src/worker-report/routes.ts` | 3 | 6 只删 `worker-report/routes.ts` 与 `inbox/routes.ts` 里的 `kind: 'wake'` |
| `hub/test/{guard-table,guard-cells}.ts`、`route-registry`、`external-exit-guard`、`cli/test/{mcp-parity,user-only-guard}` | 3 删接口与工具的行 → 6 删唤醒身份的列 | 数字以实测为准 |
| `schemas/`（生成） | 每节跑 `bun run schemas:gen`；冲突时重新生成，不手工合并 | |
| `docs/*` | 8；`core/src/policy/README.md` 归 5 | `docs/hub-auth.md` 是生成的，3、6 改了接口就重新生成 |

**不许碰**：`hub/src/wake/`、`core/src/principals/wake.ts`、`wake_plan`、`task.pickup_overdue`、`hub/src/scheduler/`、`hub/src/automation/`。

### 每节合并的条件

- `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；`gitleaks dir --no-banner --redact packages docs scripts` 无发现；合并后主分支流水线成功。
- 第 1 节的旧账本样本测试通过，并跑过普通任务（交付与托管）、日报、定时规则、收件箱四组现有测试。
- 删测试时在提交说明里逐个文件写：整个文件只测主管，或通用断言搬到了哪里。其他测试不删、不放宽。
- 测试只用临时目录与临时 `RAINDOWN_HOME`。

## 1. 旧账本样本与留用测试

- [ ] 1.1 写一个生成脚本，用**当前**代码在临时目录跑出 v2 账本，导出事件序列和投影快照到 `hub/test/fixtures/supervisor-ledger.json`。必须含：委托后转交；策略变化撤回未送达的批准、本人再回复；主管代答；提问已答与未答；提案已接受与未处理；合并请求已批与未处理；旧决策提醒；排队中的唤醒任务与合并任务；仍在委托中且未推送的卡住；带原始指令的旧合同；带代答次数与花费的日报。不含真实项目名、路径、凭据
- [ ] 1.2 `hub/test/supervisor-history.test.ts`：装入样本、删投影重建、与快照比较。现在就要通过；字段"更新时间""最后事件序号"单独列出，不参与比较
- [ ] 1.3 把通用断言搬到不带主管字样的文件：`core/test/policy-supervisor.test.ts` 的 `push_to`、`gh_scope`；`hub/test/supervisor-task-create.test.ts` 的 `verify` 逐条过策略；`node/test/supervisor-precheck.test.ts` 的推送环境与 gh 环境；`core/test/review.test.ts` 里不涉及合并资格的部分
- [ ] 1.4 `scripts/observations-e2e-fixtures.ts`、`scripts/knowledge-e2e-fixtures.ts`：派工计数的正向对照改用普通托管任务，派工令牌也从它取；主管那一格和相关断言删掉

**完成标准**：产品代码零改动；故意删掉 `apply.ts` 里 `task.reply_escalated` 的分支时 1.2 失败（证明样本有用），验证后还原。

## 2. 新目录不再生成

- [ ] 2.1 `core/src/role-templates.ts` 删 `supervisor`、`merger` 的执行配置与提示词，`dev`、`pr-reviewer` 的 `creatable_by` 去掉 `supervisor`
- [ ] 2.2 `core/src/templates.ts`：`POLICIES_YAML` 删主管段，留 `tool:Verify`、推送、gh 示例并改为 `auto` 档位的写法与风险说明；`SCHEDULES_YAML` 只留说明和一条普通示例
- [ ] 2.3 更新 `init`、模板、演示相关测试

**完成标准**：空目录 `raindown init` 后，`config/` 里搜不到 `supervisor`、`merger`、`pr-merge`；每条示例取消注释后合法；已有文件不被改写；演示环境照常启动。

## 3. 关入口、拆接线

- [ ] 3.1 拆 `run.ts`、`app.ts` 的挂载与定时，删 `hub/src/{supervisor,supervisor-tools,briefs}/` 及只测它们的测试
- [ ] 3.2 删七个操作、11 个接口登记、`raindown supervisor`、`raindown ask`、`mcp --reply-only`、Telegram `/ask` 与选项按钮
- [ ] 3.3 收件箱：删委托标题、暂缓推送、三种来源的动作；停用来源并进 `inbox/read.ts` 的只能忽略名单
- [ ] 3.4 `pr/passthrough.ts` 与 `worker-report/routes.ts`：没有任务接收、恢复被拒、worker 交回三种情况都写 `pr_comment` 条目，按条目编号去重；删 `mergePending` 与"supervisor 当前不可唤醒"的文案
- [ ] 3.5 日报去掉代答、花费、巡检三段；网页去掉提案编辑与选项；`ws_brief` 去掉笔记与中枢数据
- [ ] 3.6 更新守卫表、接口登记、工具一致性测试

**完成标准**：旧样本启动后没有唤醒任务、没有 `supervisor.*` 新事件；未推送过的委托条目推送恰好一次，重启不重复；四种停用来源只能忽略；托管任务卡住 → 推送 → 回复 → 继续走通；命中旧 `level: supervisor` 规则的请求停下来等本人。

## 4. 节点与合并执行器

- [ ] 4.1 删 `node/src/{pr-merge,wake-token}.ts`，`node.ts` 的预留槽、代批复核，`claude-sdk.ts` 的主管会话，`github.ts` 只为合并服务的方法
- [ ] 4.2 `hub/src/nodes/service.ts` 删唤醒凭证签发、槽位与批准复核；`hub/src/policy/{service,approval}.ts` 删代批撤回
- [ ] 4.3 `core/src/daemon/config.ts`：旧 `reserved` 忽略并警告，其他未知键照旧报错
- [ ] 4.4 审查准备的触发条件改为合同带 `inputs.review` 且 `reviewerRoleProblem` 通过；`existing-pr.ts` 同样改
- [ ] 4.5 隔离与适配器里去掉 `supervisor-session`、`pr-merge`

**完成标准**：节点只有一个按 `concurrency` 领取的循环；带旧 `reserved` 的配置能启动；三个执行器、恢复、隔离、推送环境、审查准备的现有测试全过；样本里的唤醒任务 `failed(unknown_role)` 且假 `claude` 的启动标记为 0（另用一张普通任务证明标记会动），合并任务不被领取、可取消。

## 5. 策略、执行配置与体检

- [ ] 5.1 `policy/config.ts`：配置里的 `level: supervisor` 转成 `draft-approve` 并警告；`decide.ts` 去掉这一档；历史规则的解析仍收旧值
- [ ] 5.2 执行配置：`kind: supervisor`、`kind: merge`、`executor: pr-merge` 的文件不加载并给专门提示；`supervisor` 继续是保留名；`mandate.ts` 改为只看执行配置还在、且不恢复主管建的旧任务
- [ ] 5.3 `doctor.ts`：删主管检查与 `doctor-patrol.ts`，加一条"旧主管留下的配置"，覆盖 D4 表里各项
- [ ] 5.4 改 `core/src/policy/README.md`

**完成标准**：更宽的 `auto` 规则加更具体的 `supervisor` 规则时，结果是等本人批（把 5.1 改成"跳过"时该测试失败）；`gh pr merge` 仍不能被通配规则放行；旧目录体检只多一条提示、不报错；干净目录没有这条提示。

## 6. 账本、建任务与鉴权

- [ ] 6.1 `store.ts`：删委托、观察、唤醒校验和只给主管用的读函数；新写入拒绝 `task.reply_escalated`、`via: supervisor`、作者 `supervisor`，重放放行；删两处旧兜底（D2）
- [ ] 6.2 `apply.ts`：只留 `task.reply_escalated` 撤回回复的分支
- [ ] 6.3 `tasks.ts`、`supervisor-checks.ts`：删唤醒父任务、来源、数量上限、主管重试与取消；保留 `role:` 前缀和 `verify` 过策略。文件剩下的内容改成贴切的名字
- [ ] 6.4 `auth.ts`、`events.ts` 与各路由删唤醒身份，删 `wake-tokens.ts`；守卫表删这一列
- [ ] 6.5 改 `hub/test/unknown-events.test.ts`，不再依赖主管投影

**完成标准**：旧样本重建与快照一致，且被撤回的批准不会再送达；删 `task.reply_escalated` 分支时样本测试失败；三种冒用旧身份的写入都被拒、账本序号不变；`claude` 身份建带 `verify` 的任务仍要过策略；交付任务与托管任务的建、领、交、签收、退回、取消、重试测试全过。

## 7. 公共类型收口

- [ ] 7.1 按 D2 删事件定义、请求响应、错误码、合同字段；留下的旧值各写一句"只为读旧账本"
- [ ] 7.2 删 `ROLE_KINDS` 的两类、执行器 `pr-merge`、`workspace.supervisor`、`core/src/schema/supervisor.ts`、阶段 `waiting-supervisor`、节点协议的 `slots`、`no_delegate`、`wake_token`（`task.blocked` 事件里的 `no_delegate` 要留）
- [ ] 7.3 清掉没人引用的导出；`bun run schemas:gen`

**完成标准**：类型检查与 `schemas:check` 通过；旧样本里每个任务、条目、日报经真实客户端读取都能解析；四种 D2 要留的旧值各有一条读取测试。

## 8. 文档

- [ ] 8.1 删 `docs/supervisor.md`；`docs/briefs.md` 改成只讲 `ws_brief`；改 proposal "Impact" 列的其余文档，指向已删页面的链接一并去掉
- [ ] 8.2 `docs/daemon.md` 写升级说明，内容照 design"迁移与兼容"
- [ ] 8.3 `docs/prd.md` §17 那一行改为已删除，并写明托管任务的合并由本人在代码托管平台上做
- [ ] 8.4 增量改不了 Purpose，手工改 `openspec/specs/{task-interaction,pr-subscription,context-pointers}/spec.md` 开头提到 supervisor 的那句

**完成标准**：`docs/`（除 PRD §17 与升级说明）搜不到 `supervisor`、主管、`merger`；链接检查通过；示例命令在演示环境里跑过。

## 9. 升级验收

- [ ] 9.1 用第 1 节的样本加一整套旧配置（主管与合并的执行配置、`reserved`、`level: supervisor`、`supervisor_patrol`、`supervisor:` 段）组成旧目录，起真实中枢与节点：启动、体检、收件箱、任务页、日报、定时规则、重建、备份恢复各走一遍
- [ ] 9.2 在同一目录走普通流程：建交付任务并签收；建托管任务，卡住、回复、完成；worker 交回一条评论
- [ ] 9.3 残留检查：在 `packages/*/src` 搜 `supervisor`、主管、`merger`、`pr-merge`、`observe` 模式，剩下的每一处都能对上 D2 或 D4，列进回执
- [ ] 9.4 核对"不许碰"的文件相对第 1 节之前没有差异，并报告实际删了多少行、多少文件
- [ ] 9.5 归档。`openspec archive` 不接受归档后变空的规格，所以先手工删掉 `openspec/specs/{supervisor,task-proposal}/` 和本变更里这两份增量，再归档（规划时在临时副本里照此走通过）；之后 `openspec validate --all` 通过

**完成标准**：9.1、9.2 每一步都有日志或截图为证；整段没有意外的模型调用；主分支流水线成功。
