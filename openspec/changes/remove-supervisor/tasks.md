# Tasks

## 分工与依赖

每节一个人、一个合并请求。"难"的节由主协调人读差异、自己跑测试。

| 节 | 内容 | 难度 | 要先合并的 |
|---|---|---|---|
| 1 | 新目录不再生成主管与合并的配置（**最先合**） | 易 | — |
| 2 | 策略里不认识的档位按要本人批 | 易 | — |
| 3 | 搬走混在主管测试里的通用断言 | 难 | — |
| 4 | 评论不再唤醒主管，进收件箱 | 易 | — |
| 5 | 审查任务、父任务链层数与主管配置脱钩 | 易 | — |
| 6 | 节点的合并执行器 | 易 | 1 |
| 7 | 简报笔记 | 易 | 成效第 7 节 |
| 8 | 中枢里的主管整块删 | 难 | 3、4、5，成效第 7、9 节 |
| 9 | 节点与派工里的主管部分 | 难 | 8 |
| 10 | 账本与鉴权里的主管部分 | 难 | 8；在 9 之后合并 |
| 11 | 公共类型、体检、生成文件收口 | 难 | 2、6、7、9、10 |
| 12 | 文档、验收、归档 | 易 | 11；成效第 8 节 |

**现在就能开工**：1、2、3、4、5 同时做；6 可以同时写，在 1 之后合并。**之后**：7 与 8 同时做，9 与 10 同时写。最长一条线：3 → 8 → 9 → 10 → 11 → 12。

### 共改文件

| 文件 | 约定 |
|---|---|
| `core/src/ledger/{events,protocol,task,common}.ts`、`core/src/roles.ts`、`core/src/workspaces.ts`、`core/src/schema/`、`core/src/doctor.ts` | 只有 11 删类型和枚举。7、8 可以删自己那几个接口和事件定义，前提是全仓已无引用 |
| `core/src/index.ts`、`core/src/ops/index.ts`、`hub/src/index.ts` | 谁删文件谁同时删导出 |
| `hub/src/server/run.ts` | 4 删直通的一个参数；7 删简报路由；8 拆其余接线；10 删唤醒凭证 |
| `hub/src/ledger/tasks.ts` | 5 改审查判断与层数；8 只断开对 `supervisor/` 的引用；10 清其余 |
| `hub/src/nodes/service.ts` | 9 先去掉对 `wakeOrigin` 等读函数的调用，10 再删这些函数 |
| `node/src/claude-sdk.ts` | 5 只改审查准备；9 改其余 |
| `hub/test/{guard-table,guard-cells}.ts`、`route-registry`、`external-exit-guard`、`cli/test/{mcp-parity,user-only-guard}` | 7、8 删接口与工具的行，10 删唤醒身份的列；数字以实测为准 |
| `schemas/`、`docs/hub-auth.md` | 生成的。每节重新生成，冲突时重新生成，不手工合并 |

**不许碰**：`hub/src/wake/`、`core/src/principals/wake.ts`、`wake_plan`、`task.pickup_overdue`、`hub/src/automation/`、`node/src/precheck.ts` 的 `escapes_isolation`。

### 每节合并的条件

`bun test`、`lint`、`typecheck`、`schemas:check` 与 gitleaks 全过，合并后主分支流水线成功。删测试时在提交说明里逐个写：只测主管，或通用断言在第 3 节搬到了哪里。其余测试不删、不放宽。测试只用临时目录。

## 1. 新目录不再生成

文件：`core/src/{role-templates,templates}.ts`，`core/test/{init,roles,doctor,task-retry-contract}.test.ts`，`node/test/{role-templates,claude-sdk,pr-merge,supervisor-policy}.test.ts`，`cli/test/supervisor.test.ts`，`docs/executors.md` 讲默认配置的那段。

- [x] 1.1 删 `supervisor`、`merger` 的执行配置与提示词；`dev`、`pr-reviewer` 的 `creatable_by` 去掉 `supervisor`；`policies.yaml` 与 `schedules.yaml` 去掉主管示例，保留的示例改用现有档位
- [x] 1.2 还在用这两份模板的主管测试，改用测试目录里的一份夹具，随后面各节删除

**完成标准**：空目录 `raindown init` 后，`config/` 里搜不到 `supervisor`、`merger`、`pr-merge`；示例逐条取消注释后合法；用这个目录起中枢和节点，建一张托管任务让它卡住，条目直接给本人，没有唤醒任务。

## 2. 策略里不认识的档位

文件：`core/src/policy/{config.ts,README.md}`，`core/test/policy.test.ts`，读错误清单的 `core/src/doctor.ts` 文案。

- [x] 2.1 按 design D3 改加载；错误说明写第几条、写了什么、可用的值、现在按要本人批处理

**完成标准**：更宽的 `auto` 规则加更具体的坏档位规则，结果是要本人批；缺 `level` 相同；`scope`、`action` 或条件写错的规则仍然跳过并报错；策略版本哈希随之变化。

## 3. 搬走通用断言

只加测试文件，不改产品代码，原文件留着等后面各节删。每条搬过去的断言先在新文件里跑过。

- [x] 3.1 `core/test/policy-supervisor.test.ts` → `policy-conditions.test.ts`：`push_to`、`gh_scope`、受保护动作、串联命令；档位改用 `auto`
- [x] 3.2 `hub/test/supervisor-task-create.test.ts` → `task-create-rules.test.ts`：父任务存在与跨项目、保留身份不能由请求头或签发得到、`verify` 逐条过策略、普通身份的层数上限、审查目标由中枢写、绑定的 AI 凭证不能走节点协议、策略文件损坏时的授权依据（仓库路径核对 `checkRepoInWorkspace` 只有旧主管在用，不搬，第 10 节随 `supervisor-checks.ts` 删）
- [x] 3.3 `hub/test/supervisor-ledger.test.ts` → `ledger-managed.test.ts`：任务分支只收一次、卡住字段与脱敏、取件时间、补列
- [x] 3.4 `hub/test/supervisor-delegation.test.ts` → `delivery-question-push.test.ts`：交付任务提问实际推送、`task.replied` 的作者限制、不委托的卡住照常推送
- [x] 3.5 `node/test/supervisor-precheck.test.ts` → `precheck-env.test.ts`：推送与 gh 环境、执行目录、越界必须问本人
- [x] 3.6 `hub/test/merge-requests.test.ts` 的仓库地址与合并请求链接比较；`hub/test/{briefs,supervisor-tools,lease-slots}.test.ts` 与 `core/test/{review,brief,ws-brief-supervisor,decision,policy-mandate}.test.ts` 逐条看，通用的一并搬
- [x] 3.7 `hub/test/context-reads.test.ts` 里借主管唤醒写的分页与越界用例，补一份用普通任务和 worker 凭证的

**完成标准**：提交说明附一张表，列出上面每个文件的每条用例：搬到哪，或为什么只属于主管。每类至少挑一条，临时改坏产品代码证明新测试会失败，再还原。

## 4. 评论进收件箱

文件：`hub/src/pr/{passthrough,watcher}.ts`、`hub/src/worker-report/routes.ts`、`hub/src/server/run.ts` 一行、`core/src/policy/mandate.ts`，`hub/test/{pr-passthrough,pr-passthrough-review,pr-wake}.test.ts`。

- [x] 4.1 没有任务接收、恢复被拒、worker 交回三种情况都写 `pr_comment` 条目，按条目编号去重；不再写 `pr.wake_requested`；删 `mergePending`；文案去掉 supervisor
- [x] 4.2 恢复前只核对执行配置还在，不再看主管是否启用

**完成标准**：照 design D5 两边都验；已获准的评论交回两次只有一条条目，正文有原文、链接与理由；共享登录下交回返回 `handback_invalid`、没有条目；检查失败照常直通给任务；三种情况都没有唤醒任务。

## 5. 审查任务与层数脱钩

文件：新 `hub/src/ledger/task-rules.ts`，`hub/src/ledger/{tasks,supervisor-checks,index}.ts`、`hub/src/delivery/service.ts` 的引用、`hub/src/nodes/existing-pr.ts`、`node/src/claude-sdk.ts` 的审查准备，对应测试。

- [x] 5.1 审查的判断改为合同带 `inputs.review` 且 `reviewerRoleProblem` 通过
- [x] 5.2 层数上限改为常量 8，和 `role:` 前缀等通用规则搬进 `task-rules.ts`

**完成标准**：项目配置里没有 `supervisor` 段时，本人建的审查任务照常准备差异、由中枢写目标、产出结论；可写的执行配置在启动前 `failed(review_role_not_read)`；普通 AI 身份第 9 张链下建子任务被拒，本人不受限。

## 6. 合并执行器

文件：删 `node/src/pr-merge.ts`；改 `node/src/{github,client,index}.ts`、`cli/src/commands/node.ts`；删 `node/test/pr-merge.test.ts`，改 `node/test/{github.test,github-helpers}.ts`。

**完成标准**：节点不再声明 `executor:pr-merge`；审查准备、`codex-orca` 确认合并请求的测试全过；`gh pr merge` 仍不能被通配规则放行。

## 7. 简报笔记

文件：见 design D6，另有 `core/src/ops/{workspace,brief-fit}.ts`、`core/src/daemon/client.ts`、守卫测试。

**完成标准**：`ws_brief` 不请求中枢，预算、长日志、近期决策、看不到外部调研四项不变；`brief_update` 与两个接口不存在；`brain/` 里没有特殊的 `briefs` 目录。

## 8. 中枢里的主管

文件：见 design D6；另有 `hub/src/server/run.ts`、`hub/src/app.ts`、`hub/src/inbox/*`、`hub/src/channels/*`、`hub/src/reports/daily.ts`、`hub/src/ui/{app,page}.tsx`、`hub/src/policy/service.ts` 对委托的引用，`scripts/{observations,knowledge}-e2e-fixtures.ts` 与用到它们的测试。

- [x] 8.1 拆接线，删两个目录、其余接口、工具、命令和 Telegram `/ask`
- [x] 8.2 收件箱去掉委托标题、暂缓推送、提问、提案、合并；日报去掉代答、花费、巡检
- [x] 8.3 端到端夹具的派工计数与派工令牌改从普通托管任务取，身份矩阵去掉主管会话

**完成标准**：托管任务"卡住 → 推送 → 回复 → 继续"走通；交付任务、日报、定时规则、建议、成效的现有测试全过；删掉的接口返回未登记，帮助里没有 `ask`、`supervisor`；整天正常零打扰的端到端测试通过，且派工计数的正向对照仍会动。

## 9. 节点与派工

文件：`node/src/{node,claude-sdk,executor,precheck,claude-config,claude-read-scope,fake}.ts`、`node/src/codex-orca/executor.ts`、`hub/src/nodes/{service,protocol}.ts`、`hub/src/policy/{service,routes,approval}.ts`、`core/src/daemon/config.ts`、`core/src/isolation/*`、`core/src/ledger/adapter.ts`。

**完成标准**：节点只有一个按 `concurrency` 领取的循环；三个执行器、恢复、隔离、推送环境、回复送达的测试全过；`node.yaml` 写 `reserved` 时启动报错，写明是哪个字段。

## 10. 账本与鉴权

文件：`hub/src/ledger/{store,apply,tasks,schema,routes,scrub,index}.ts`，删 `supervisor-checks.ts`；`hub/src/server/{auth,events,start}.ts`，删 `wake-tokens.ts`；`hub/src/{delivery,inbox,worker-report}/` 的唤醒分支；`mcp/src/server.ts`、`cli/src/commands/mcp.ts` 的 `--reply-only`；`hub/test/unknown-events.test.ts`。

**完成标准**：第 3 节搬出的账本与建任务测试全过；新账本重建前后投影一致；不认识的事件仍被跳过；交付任务提问不再带 `no_delegate`，仍直接推送给本人；守卫表里没有唤醒身份这一列，其余格子不变。

## 11. 收口

文件：design D6 第 11 行所列，`core/src/doctor*.ts`、`core/src/policy/{decide,actions}.ts`、`schemas/`。

- [x] 11.1 删类型、枚举、错误码、合同字段、主管检查；清掉没人引用的导出；重新生成
- [x] 11.2 残留检查：在 `packages/*/{src,test}`、`scripts/` 里搜 `supervisor`、主管、`merger`、`pr-merge`、`fwk_`，剩下的逐处说明；不以零命中为标准（角色叫醒、`pr.merge` 是要留的）

**完成标准**：抄一份旧版的整套 `config/` 过来：坏档位按要本人批，执行配置与 `node.yaml` 各报出文件和字段，没有任何请求变成自动放行；体检没有崩溃。

## 12. 文档、验收、归档

- [ ] 12.1 删 `docs/supervisor.md`，`docs/briefs.md` 改成只讲 `ws_brief`；改 `executors`、`inbox`、`daemon`、`suggestions`、`knowledge`、`harness-setup`、`demo`、`telegram`、`agent-access`；PRD §17 改为已删除，写明合并由本人在代码托管平台上做
- [ ] 12.2 用全新目录和真实中枢、节点走一遍：建交付任务并签收；建托管任务，卡住、回复、完成；第二天的日报；定时规则；备份与恢复
- [ ] 12.3 报告实际删了多少行、多少文件；确认"不许碰"的文件没有差异
- [ ] 12.4 归档。先确认 `add-decision-outcomes` 已归档。`openspec archive` 不接受变空的规格，所以先手工删 `openspec/specs/{supervisor,task-proposal}/` 和本变更里这两份增量；手工改 `task-interaction`、`pr-subscription`、`context-pointers` 三份规格 Purpose 里提到 supervisor 的句子；之后 `openspec validate --all` 通过
