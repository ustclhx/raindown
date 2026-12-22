# Tasks

## 分工与依赖

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 1A | 去掉 `remote`（含恢复说明与旧凭据对照）；`EndpointDef.envelope`、`JsonEndpoint` 排除；新错误码；守卫表期望改成可解析的共享数据（八种调用方） | 难 | — |
| 1B | 角色文件 `wake` 的完整读写、`applyWakeEdit`、密钥检查与字节检查；叫醒引用的密钥诊断（本人视图）；通知数据类型、结果码；`planWake` 与 `wakeTargets` 纯函数及它们需要的最小输入类型 | 难 | 1A |
| 1C | `wake_plan` 接进事件联合类型、`task.pickup_overdue` 事件、补列、账本校验（含重放上界）、投影、属性测试生成器、角色历史白名单；写事务内重读的入口 | 难 | 1B |
| 2 | 网络入口：角色会话拆分、`RoleBinding.channel` 与 `HubClient` 网络通道（含 5 秒竞速）、有界读取保留原因、入口路由与消息检查、出错映射、`Origin` 拒绝、两行接口与守卫、按工具的内部路由测试、双入口历史测试、真实客户端预探 | 难 | 1C |
| 3A | 纯发送器：地址方式、命令方式、每角色占位与合并、最近记录与设置指纹；不接订阅、不接定时 | 难 | 1B |
| 4 | 没人来领的检查函数（不接定时）、阶段、收件箱 `pick` 来源与按轮次的重启补偿 | 难 | 1C |
| 5 | 配置生成的网络方式与通用说明、`role_config` 的 `network` 与 `generic`、接入文档生成区与守卫 | 难（命令转义） | 2 |
| 3B-1 | 试一次叫醒（接口、操作、命令）、`role add/edit` 叫醒选项、`role_show`、策略识别、守卫表 `wake-test` 一行 | 难 | 2、3A、5 |
| 3B-2 | 全部入队写入点写 `wake_plan`（含试单）、订阅发送、定时检查接入清扫、启动与停止顺序、试单的叫醒观察 | 难 | 1C、3A、4 |
| 6 | 网页：向导、角色页叫醒设置与试发、试单观察、任务页与看板、新建任务页"指给谁"、跨站测试 | 难 | 3B |
| 7 | 演示与文档：`scripts/demo-bot.ts`（难，监听与凭据保管做安全复核）、`demo env`、`docs/*` 按 D19 | 难（demo-bot）/ 易（文档） | 3B、5、6 |
| 8 | 不开模型的端到端测试 | 难 | 1A–7 |
| 9 | 真实工具验收 | 难（主管亲自核对证据） | 8 |

**合并顺序**（D22）：1A → 1B → 1C → 2 → 3A → 4 → 5 → 3B → 6 → 7 → 8 → 9。2、3A、4、5 可并行开发，按这个次序合并。**3B-1 与 3B-2 由两个人分做**，3B-2 在 3B-1 的分支上接续（3B-1 先收口它独占的文件），两人的提交在**同一个合并请求**里一起合并；3B 之前任何一节都不打开叫醒。

**中间版本**：
- 1B 合并后，手改的角色文件可以含 `wake`，能读取、诊断；命令行的叫醒选项在 3B-1 开放，网页的叫醒表单在第 6 节才开放。
- 1C、4 合并后，账本认识 `wake_plan` 与 `task.pickup_overdue`，只有测试夹具能写；生产代码不写计划。
- 3A 的发送器、4 的检查函数在 3B-2 之前不接线。5 依赖 2，所以生成的网络配置合并时就能连上。
- **"还没打开"的断言**放在 `hub/test/wake-not-enabled.test.ts`，1B 建立，之后的节只在有新断言时追加、不放宽，不改别人写的段落：
  - 1B 起：用生产路径（本人命令行建单、本人失败后重试、本人放回、真实 `trials.start`）给一个手写了 `wake` 的角色建任务，断言账本里没有 `wake_plan`、测试接收端零请求。
  - 4 起追加"不扫"：生产路径没有计划，光推进时钟验不出有没有接上定时扫描。所以给启动时与周期清扫里的 `sweepPickupOverdue` 加调用计数，断言真实启动并推进一个周期后调用次数为 0；或者用一份**带计划、已经到期**的夹具账本跑真实启动和一个周期，断言没有 `task.pickup_overdue`。正向对照：同一份夹具直接调用检查函数，写出一条。
- 3B-2 合并时把这个文件改成"已打开"的版本，**每条路径单独一组数据**，不能统一写成"到期写一条"：
  - 普通创建、失败后重试、放回：各自本轮有计划、恰好一次发送、到期后写一条 `task.pickup_overdue`；
  - 试单主任务：有计划、恰好一次发送、**零超时事件**；试单对照任务：计划、发送、超时全为零；
  - 角色建单（含代交凭据）：始终计划、发送、超时全为零。
  提交说明写明反转。

**每节合并的条件**：`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；改了模式就在本节 `bun run schemas:gen` 并提交；`gitleaks dir --no-banner --redact packages docs scripts` 无发现，开合并请求后看自动检查。现有测试不删、不放宽断言；行为按本变更有意改变时（去掉远程令牌、未知工具的固定文字）允许改写，提交说明逐条写明。所有测试用临时目录与临时 `RAINDOWN_HOME`，不读写 `~/raindown-home`、`~/flow-home`，不碰 `~/Library/LaunchAgents` 与任何工具的全局配置。角色标识样例用合法的 `aa`、`bb`、`cc`。

### 共改文件、收口人与接缝

下表是唯一依据，各节不自行判断。"收口"指这一节合并后，后面的节只能按"接缝"一列说的方式再改。

| 文件 | 改它的节（按合并先后） | 接缝 |
|---|---|---|
| `core/src/ledger/protocol.ts` | 1A（错误码、令牌视图、`envelope`）→ 1B（`hubStatusData` 顶层加本人视图字段 `wake_secrets`；`secretsStatus` 不动）→ 2（`mcp`、`mcp-stream`）→ 3B-1（`role-wake-test`、角色操作输入输出，**以及试单结果 `showRoleTrialData` 里叫醒情况与观察的响应模式**，提前交付给 3B-2） | 每个后合者在新主分支上 `bun run schemas:gen`，重生成 `schemas/` 与 `docs/hub-auth.md` 的表；三个外部请求模式（建任务、重试、换手）任何一节都不加 `wake_plan`；3B-2 不碰 |
| `schemas/`（生成物） | 跟随上一行；另外 1C（事件模式变了）、4（收件箱模式变了）各自在本节重生成 | 只由生成命令改，谁改了模式谁重生成 |
| `cli/src/commands/hub.ts` | 1A（删 `--remote` 选项与列表里的"（远程）"）→ 1B（`raindown hub status` 显示本人的 `wake_secrets`） | 2 之后的节不碰 |
| `core/src/daemon/client.ts` | 1A（第 95 行 `JsonEndpoint` 排除 `envelope: 'mcp'`）→ 2（网络通道、竞速、`hub_unavailable` 的网络说明） | 2 在 1A 的类型上接续 |
| `hub/test/{guard-harness.ts,role-visibility-guard.test.ts}`、`scripts/docs-hub-auth.test.ts`、`docs/hub-auth.md` 表 | 1A → 2 → 3B-1 | 守卫期望是 1A 定下的共享数据；2 加两行，3B-1 加一行 |
| `hub/src/server/run.ts` | 1B（状态接口的本人视图）→ 3B-2（启动、订阅、定时、停止顺序） | 2、3A、4、3B-1 不碰 |
| `hub/src/app.ts` | 2（挂载入口、`Origin` 中间件）→ 3B-1（`wake-test` 路由、会话绑定视图不含叫醒字段的断言） | 3B-2 不碰 |
| `hub/src/secrets/service.ts`、`core/src/doctor.ts`、`cli/src/commands/doctor.ts` | 1B 独占 | |
| `core/src/principals/{types,load,write}.ts` | 1B 独占 | 之后只调用 |
| `core/src/principals/wake.ts` | 1B 建立（最小输入类型 `WakePlan`；`planWake`、`wakeTargets` 的输入只用 1B 自己定义的字段，**不引用** 1C 才有的事件类型）→ 1C（把 `WakePlan` 接进事件联合类型，只加类型导出，不改函数行为） | |
| `core/src/ledger/{events,task}.ts`、`hub/src/ledger/{schema,apply}.ts` | 1C 独占 | 4、3B-2 只读 |
| `hub/src/ledger/store.ts` | 1C（重放上界、写事务内按序号重读任务与最近入队的入口 `withTaskSnapshot`、可注入时钟）→ 4（只调用 1C 的入口写 `task.pickup_overdue`） | 4 需要但 1C 没提供的写入口，由 4 在本文件里加并在合并请求写明；3B-2 不碰 |
| `hub/src/ledger/tasks.ts` | 3B-2 独占（`retryDelivery` 先读后写、回答同批事件的叫醒） | |
| `hub/src/delivery/service.ts`、`hub/src/delivery/expiry.ts` | 3B-2 独占（建单、换手与放回；把 `sweepPickupOverdue` 接进清扫） | |
| `hub/src/principals/trial.ts`、`hub/src/principals/routes.ts` | 3B-2 独占（试单主任务写计划、按 3B-1 定好的类型填叫醒观察的值） | 3B-1 不碰；`routes.ts` 第 98–99 行按 `showRoleTrialData` 解析输出，模式里没有的字段会被丢掉，所以模式必须先由 3B-1 加好 |
| `core/src/ops/roles.ts` | 5（只改 `role_config`）→ 3B-1（`role_add`、`role_edit`、`role_show`、`role_wake_test`，以及第 367–399 行试单结果的命令行显示里叫醒情况与观察的文字） | 按符号分开；3B-2 用真实接口和命令测这些显示，不改它们 |
| `core/src/principals/agent-config.ts`、`docs/agent-access.md` 生成区、`scripts/docs-agent-config.test.ts` | 5 独占 → 7、9 依次接续 | 2.10 不改这些文件 |
| `docs/agent-access.md` 非生成区 | 1A（远程令牌的历史实测改为"已移除"）→ 7（网络方式与叫醒的说明，按 D19）→ 9（"网络方式未实测"改为实测记录） | 5 只动生成区 |
| `core/src/ledger/stage.ts`、`hub/src/inbox/reactor.ts`、`core/src/inbox/schema.ts` | 4 独占 | |
| `mcp/src/server.ts`、`core/src/ops/operation.ts`、`hub/src/server/body.ts`、`hub/src/mcp-entry/` | 2 独占 | |
| `hub/src/wake/` | 3A 建立（发送器、占位、记录、指纹）→ 3B-2（订阅接线、重核注入）；3B-1 只调用发送器的"试发"入口 | |
| `cli/test/user-only-guard.test.ts`、`cli/test/mcp-parity.test.ts`、`core/src/policy/{actions,decide}.ts` | 3B-1 | 与 `role_wake_test` 同一节注册 |
| `hub/src/ui/*` | 6 独占 | 现在没有单独的网页或命令行错误说明表（`actor_mismatch` 等只出现在 `protocol.ts`），1A 不改网页；若 1A 实现时发现必须改 `hub/src/ui/role-routes.tsx` 里的错误文字，1A 先改、6 接续，并在 1A 的合并请求写明 |
| `hub/test/wake-not-enabled.test.ts` | 1B 建立 → 4 追加"不扫"（其他并行节只在有新断言时追加）→ 3B-2 按路径分开反转 | 只追加不放宽 |

### 三类反复出现的问题，每节都要先防住

- **页面或文档说的与实际不符**：文档里的配置、命令、错误码和数字由守卫从代码生成或逐字比较；网页说法在真实挂载的应用上断言，第 6、7 节在浏览器里从入口点进去走一遍，手机宽度和深浅色各看一次。改了说法后按旧说法搜一遍（"九种调用方""远程令牌""58 个接口""本机""凭据文件""未实测""谁来都能领""收到通知后来领""删掉这个字段""16 个参数""约 8 KiB"）。给人照抄的命令，写进文档之前在临时目录里实际跑一遍。
- **目标坏了断言照样通过**：每个"被拒""不出现""不变"的断言都有正向对照；固定先验状态、断言集合非空、断言预期的键存在、用可观察的完成点（不用固定睡眠）；"逐字相同"先断言两边非空并另断言期望值，长度相同不算相同；守卫类测试带一个故意违规的夹具证明它会失败；合并、换值这类测试要设计成"没做这件事就一定失败"（例：合并测试一个窗口里至少放两张）。
- **失败的测试把凭据或响应原文打进公开日志**：断言只比较状态码、错误码、布尔值和计数；失败分支用故意改坏的夹具在子进程里跑一次，捕获全部输出（含异常栈），检查没有随机凭据、摘要和响应标记；不直接打印原文。凭据样例运行时拼接，不写整段字面量。截图只留本机，凭据结果页不上传。

## 1A. 去掉 remote、接口类型与守卫表（难）

- [x] 1A.1 删 `remote`（D5 的完整清单）：`core/src/ledger/protocol.ts` 的公开令牌视图、签发条件、`issueTokenRequest.remote`、`remote_not_allowed`、`AuthInfo.bound.remote`；`hub/src/server/tokens.ts` 的字段、公开视图、签发、列表；`hub/src/server/auth.ts` 的分支；`cli/src/commands/hub.ts` 的 `--remote` 与列表列；`docs/hub-auth.md`、`docs/executors.md`、`docs/agent-access.md`（远程令牌的历史实测改为"已移除"）。不写兼容解析、不改写登记表；严格校验失败时，诊断按问题路径取出已校验的记录编号，说明写"先备份登记表，再把这几条记录整条删掉；确实还需要的，按现在的规则重新签发"，**不写"删掉字段"**。
- [x] 1A.2 逐处处理测试：`cli/test/{hub-tokens,mcp-role,roles-cli}.test.ts`、`hub/test/{guard-harness.ts,actor-tokens,role-visibility-guard,role-visibility-reads,kb-routes,role-trial,roles-manage,supervisor-task-create}.test.ts`；靠 `remote` 造普通绑定的夹具改成直接写历史记录。新增恢复测试（D5）：登记表里一条原先因 `remote: true` 被拒的有效记录加一条无关节点令牌记录 → 拒绝启动、文件逐字节不变、说明含前者编号 → 照说明备份并删掉整条 → 启动成功，**前者的值仍 401**，节点令牌照常 200；`remote: false`、已撤销且带 `remote` 的记录各验拒绝启动与文件不变。
- [x] 1A.3 `EndpointDef` 加 `envelope: 'mcp'`，`core/src/daemon/client.ts` 第 95 行的 `JsonEndpoint` 排除它；`schemas:check` 对它导出指向规范的说明（本节用测试夹具接口验证类型负例和导出内容）。
- [x] 1A.4 错误码：加 `origin_not_allowed`、`method_not_allowed`、`not_acceptable`、`unsupported_media_type`、`body_too_large`、`wake_not_configured`、`wake_busy`（只在 `protocol.ts`；现在没有单独的网页或命令行错误说明表）。
- [x] 1A.5 守卫表的期望改成共享的纯数据（八种调用方），保持 `scripts/docs-hub-auth.test.ts` 能按行解析的格式；守卫测试按接口的信封取机器码。

**完成标准**：`hub-daemon`"Token 认证"的"登记表里有远程令牌""照说明恢复后旧凭据仍无效""不能再签远程令牌""绑定 token 冒充用户"、"本机 HTTP API"的"网络入口不在 JSON 接口类型里"有测试；令牌语义的 `remote` 在生产代码和文档里零匹配（git 的 `--remote`、远端节点、执行配置身份模式、反例和历史记录除外）；按"删掉这个字段"搜一遍为零。

## 1B. 角色文件、叫醒数据与纯函数（难）

- [x] 1B.1 `principalFile`、`load.ts` 构造、`write.ts` 的 `render` 与 `prepare` 加 `wake`（D7 的全部校验：`url`、`authorization` 只接受引用且须 https 或数字回环、`command` 程序加最多 15 个参数、单项 512 字节、合计 4096 字节、`pickup_minutes` 整数）；写前按渲染后的完整文件校验 16 KiB。测试：普通上限（15 个参数、合计 4096 字节的可打印文字）写入后读回相等；D7 那组控制字符参数（程序 1 字节加 8 个各 500 字节的 U+0001）输入合法、转义后超限被拒，原文件和 `config/` 提交都不变；第 16 个参数被拒。
- [x] 1B.2 `applyWakeEdit(旧值, 输入)`：D7 的编辑语义（保持、显式清除、只改时长、整体替换、换地址须明确鉴权、孤立和混用拒绝）。本节只测这个函数和文件读写；真正的命令行选项与操作输入在 3B-1。
- [x] 1B.3 写入时对 `wake.url` 与 `wake.command` 每一项跑 `findHighConfidenceSecrets`，说明不回显命中值；`raindown doctor` 用同一套规则查手改的文件。
- [x] 1B.4 不新增保留名；升级回归测试：用升级前格式的夹具建角色 `wake`、签发、指派、领取，再用新代码启动、读取、重建（`role-identity`"已有叫 wake 的角色"中与命令无关的部分；命令部分在 3B-1 补）。
- [x] 1B.5 叫醒引用的密钥诊断（D17）：共享的 `secrets` 字段不变；`hubStatusData` **顶层**加只给本人的可选 `wake_secrets`（库是否初始化、上次加载结果、缺失的 `{ role, path }`；不放进 `secretsStatus`，那会成为 `secrets.wake_secrets`），由 `hub/src/server/run.ts` 的状态接口只在本人分支组装（网页走已认证会话，接口按 `callerFrom` 同时看认证种类和实际身份）；`raindown hub status`、`raindown doctor` 读它，`doctor` 另接中枢状态区分未知、未初始化、缺少路径、解密失败。测试：负例用只被角色引用的独立路径，降级身份、部分绑定身份的状态响应没有 `wake_secrets`、没有这个路径，且与登记引用之前相同，本人作正对照；原来就因别的配置出现在共享缺失清单里的路径照旧出现；引用变化、中枢没运行也在本节测；只有角色引用、没有密钥库时报"未初始化"；首次加载失败时引用全算缺失。真实换值的接收端测试在 3B-2（要用发送）。
- [x] 1B.6 `core/src/principals/wake.ts`：通知请求体模式与常量、运行时传输头允许名单、命令环境白名单、结果码枚举、最近记录类型；最小输入类型 `WakePlan`；纯函数 `planWake(入队草稿, 调用方类别, 任务, 角色文件)`（D8 的四个条件；调用方类别显式传入，取值来自 `callerFrom`）与 `wakeTargets(event, task, principals)`（D8 的表，持有触发带领取编号），带逐行用例。
- [x] 1B.7 建立 `hub/test/wake-not-enabled.test.ts`（见上文"中间版本"）。

**完成标准**：`role-wake`"叫醒方式写在角色文件里""叫醒方式的编辑"（函数层）、"叫醒引用的密钥诊断"中"别人看不到"与"只有角色引用、没有密钥库"、`role-identity`"改其他字段保留叫醒方式""命令的极限"有测试；密钥诊断测试等可观察的刷新结果，不用固定睡眠。

## 1C. 账本：叫醒计划与没人来领（难）

- [x] 1C.1 把 1B 的 `WakePlan` 接进三种入队事件（调用方不能提供）；账本校验（D8"夹带与校验"：只在交付任务、`role` 等于合同指派或原指派、写入者 `user`、分钟整数 1–1440、对照任务不能带、`takeover`/`reassign` 不能带）。校验器不要求旧事件补字段。
- [x] 1C.2 `task.pickup_overdue{ queued_seq, role }`：写入者 `hub`；校验函数多收**序号上界**（写入时是即将分配的序号，重放时是本条序号），"最近一次入队"与"这次入队之后有没有超时事件"都只看上界之前；期限取入队事件上的分钟数；非试单；`queued`；重放不读角色文件。
- [x] 1C.3 投影列 `tasks.pickup_overdue_seq`（补列清单），离开待领或再次入队时清空。
- [x] 1C.4 `hub/src/ledger/store.ts` 提供写事务内按序号重读任务与最近入队的入口（`withTaskSnapshot`）和可注入时钟，供 4 写超时事件、3B-2 写计划。
- [x] 1C.5 `ledger-property` 生成器产生非空的 `wake_plan` 与 `task.pickup_overdue` 样本，两轮重放比较；旧账本（无 `wake_plan`）启动与重建回归；**重放上界专测**（D13：同一任务两轮超时、中间领取放回、删角色文件后重建两次，中间事件与最终投影一致，角色文件读取与发送都为 0）。
- [x] 1C.6 角色看到的历史白名单不展示 `task.pickup_overdue` 与 `wake_plan`（本机会话断言在本节；网络入口的断言由第 2 节补）。

**完成标准**：`task-ledger`"入队事件的叫醒计划"中账本校验的场景、"没人来领的事件"中"不合规的写入""重放""重放只看之前的事件""角色看到的历史"有测试。

## 2. 网络入口（难）

- [x] 2.1 `mcp/src/server.ts` 拆成 `createRoleMcpServer` 与两个传输入口；未知工具改为固定文字"没有这个工具"（本机会话一起改，改写相关断言）。
- [x] 2.2 `RoleBinding.channel` 类型与 `HubClient` 行为同在本节：任何读取之前先用通道；不读凭据文件、环境变量、`config/hub.yaml`；任何模式下不读 `RAINDOWN_ROLE_TOKEN`。网络通道里 `channel.fetch` 与读响应体都和 5 秒超时信号竞速（D2），超时与抛错返回 `hub_unavailable` 和网络通道的固定说明；内部 500 转成固定说明的 `internal_error`（D4 出错映射 ①②）。
- [x] 2.3 `hub/src/server/body.ts` 的有界读取保留失败原因（`too_large`、`invalid_json`），旧调用方仍映射成 `invalid_arguments`（回归测试不变）。
- [x] 2.4 `hub/src/mcp-entry/`：`Origin` 精确路径中间件注册在 `/v1/*` 认证之前；`POST /v1/mcp`（非角色按 `auth.kind` 403、D4"消息检查"六步、读完后 `roleRecheck` 取最新能力、调 `handleRoleMcpHttp`、出错映射 ③）；`GET /v1/mcp`（405 + `Allow: POST`）；`packages/hub` 加依赖 `@raindown/mcp`。
- [x] 2.5 `ENDPOINTS` 加 `mcp`、`mcp-stream`；守卫表两行（合法 `tools/list` 请求体、双 `Accept`，角色 200 时断言清单非空且正确）；`role-visibility`"表外挂了第二个网络入口"。
- [x] 2.6 导入守卫（带违规夹具）；按工具的内部路由期望表与运行测试（六个工具加 `task_create`、拒绝注入不改走本地、知识越界、8192 字节说明、历史游标、新工具未登记即失败）。
- [x] 2.7 相同性测试（D6）：清单、稳定读取、固定错误逐字相同且另有期望值；成功写在两份相同数据上各做一次比较裁决与事件类型序列；两角色同时、调用中改能力、调用中撤销；**双入口的历史**：带 `wake_plan` 与 `task.pickup_overdue` 的夹具账本上，两个入口看到的历史都不含它们且逐字相同。
- [x] 2.8 撤销：同一套接字（以服务端连接标识证明）前后各一次；外层认证后内部请求前撤销；上报接口读完请求体后的复核。
- [x] 2.9 消息检查与出错映射（D4）：开发包实测表的每一行经过入口后的结果各一例（`params` 为数组或 `null` → 400 信封；`cursor`、`name` 为数字 → 200 -32602 固定文字带 `id`；未知方法 → -32601 固定文字；批量 → 400；不支持的版本头 → 400 不回显）；`notifications/initialized` 202 空体；恰好 2 MiB 的合法 `task_list`（空白补齐）**执行一次且返回预期清单**；三种信封的标记串测试；受控挂起：外层 5 秒内只返回一次、内部请求只发一次、挂起结束后没有第二个响应；内部 500 与开发包抛错不带底层文字；子进程里捕获全部输出，日志只比较"是否含标记、凭据、摘要"的布尔值。
- [x] 2.10 真实客户端兼容性预探（不跑试单，配置手写，不依赖第 5 节，不改 `agent-config.ts`）。第 1 步的命令规划时已在临时目录里按原样跑过（`zsh -f`，另开的 bash、zsh 窗口 `source` 环境文件后能读到凭据路径；`rd` 只在中枢窗口里有，客户端窗口不用它）。预探时在代码目录里开一个**新的 zsh 窗口**（"中枢窗口"）：
  1. 先**单独**运行这一行，看到"临时目录就绪"才往下；没看到就停下，不要运行后面的命令：
     ```sh
     T="$(mktemp -d /tmp/raindown-probeXXXXXX)" && test -d "$T" && export T && readonly RD_RUN_ROOT="$T" && echo "临时目录就绪：$T"
     ```
     然后准备演示目录、启动中枢、建角色、写环境文件：
     ```sh
     export RAINDOWN_DEMO_HOME="$T/demo" RAINDOWN_DEMO_PORT=<空闲端口> REPO="$PWD"
     bun run demo init
     rd() ( env -i HOME="$HOME" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun "$REPO/packages/cli/src/main.ts" "$@" )
     RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_ENTRY_TRACE="$T/entry.jsonl" \
       bun "$REPO/packages/hub/test/fixtures/mcp-entry-trace-hub.ts" >"$T/hub.log" 2>&1 &
     HUB_PID=$!
     for i in {1..100}; do curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1 && break; sleep 0.2; done
     curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null && echo 中枢就绪
     rd role add aa --name 预探 --kind automated --workspace ws/demo
     CRED="$(rd role credential issue aa --note 预探 --json | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).data.credential.file)')"
     test -r "$CRED" && test -s "$CRED" && echo 凭据文件就绪
     printf 'export T=%q RAINDOWN_DEMO_HOME=%q RAINDOWN_DEMO_PORT=%q REPO=%q CRED=%q\n' "$T" "$RAINDOWN_DEMO_HOME" "$RAINDOWN_DEMO_PORT" "$REPO" "$CRED" > "$T/env.sh"
     echo "其他窗口先运行：source $T/env.sh"
     ```
  2. 中枢侧证据：用测试用的诊断开关（本节实现，只在测试和预探时打开；先开开关再启动中枢；两家分时做，每家开始前清零计数）让中枢对每个 `/v1/mcp` 请求记下方法名（只记固定枚举，未知方法不记原文）、结果码、是否带 `Origin`，以及 `tools/list` 返回的工具名集合**是否等于**预期集合（布尔值）；不记请求原文。
  3. Claude Code（**单独开一个"Claude 窗口"**，用户自己平时已登录的环境）：先 `source <中枢窗口打印的环境文件>`，再 `cd "$(mktemp -d)"` 进一个临时项目目录；写 `.mcp.json`（`type: "http"`、`http://127.0.0.1:<端口>/v1/mcp`、`headers.Authorization` 为 `Bearer ${RAINDOWN_ROLE_TOKEN}`），用 D16 的"读凭据的固定写法"（`CRED` 已由环境文件给出）包住 `claude -p --mcp-config .mcp.json --strict-mcp-config --allowedTools … -- '列出 raindown 的工具'`；不保存会话；读凭据失败就不运行。
  4. Codex（**另开一个"Codex 窗口"**，同样先 `source` 环境文件，再进一个 `git init` 过的临时项目目录）：用同一写法包住 `codex exec --ephemeral --ignore-user-config -c 'mcp_servers.raindown.url="http://127.0.0.1:<端口>/v1/mcp"' -c 'mcp_servers.raindown.bearer_token_env_var="RAINDOWN_ROLE_TOKEN"' -- '列出 raindown 的工具'`，不保存信任。
  5. 每家通过的标准：中枢侧记录里有 `initialize` 与 `tools/list` 成功、"工具集合等于预期"为真、没有 `Origin`；不凭模型自述或"没看到 403"。客户端输出、凭据路径和原始响应不贴进公开日志。
  6. 清理（中枢窗口。`RD_RUN_ROOT` 是创建时在这个窗口里记下的只读值，不写进 `env.sh`；只有 `T` 仍等于它时才删，`T` 为空、被改成别的目录（哪怕前缀相同）都不删）：
     ```sh
     kill "$HUB_PID"
     for i in {1..50}; do curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1 || break; sleep 0.2; done
     if curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1; then echo 中枢仍在运行，先不要删目录; else case "${RD_RUN_ROOT:-}" in /tmp/raindown-probe?*) if test "${T:-}" = "$RD_RUN_ROOT" && test -d "$RD_RUN_ROOT"; then rm -rf "$RD_RUN_ROOT" && echo "已清理 $RD_RUN_ROOT"; else echo "T 不是本次创建的目录，没有删除"; fi;; *) echo "这个窗口没有记下本次创建的目录，没有删除";; esac; fi
     ```
     只用项目级配置或命令行临时参数，不改任何全局配置。**任何一家不行，就在这一节停下发回执写明现象**，不自行改成开推送流或加会话。
- [x] 2.11 量一次网络入口与本机会话 `task_list` 的耗时差，写进合并请求描述。

**完成标准**：2.10 两家都通过（附工具版本、中枢侧记录、工具集合比较结果）；`role-network-entry` 全部场景、`role-visibility` 网络入口两行与"角色凭据默认拒绝"新增场景、`role-onboarding`"中枢不读客户端变量"有测试；每个被拒断言用读取计数和操作调用计数证明，并有正向对照。

## 3A. 纯发送器（难）

- [x] 3A.1 地址方式（D10）：解析一次、数字回环判断（大小写、尾点、IPv6 方括号、端口独立的用例）、两种运行时明确直连、鉴权取值（取不到、空值、不合法值记 `secret_missing` 不发）、不跟随跳转、拿到状态码即取消响应体、10 秒、不重试、记录只有结果码。
- [x] 3A.2 命令方式（D11）：不经外壳、白名单环境、主目录、空标准输入、输出丢弃、进程组、30 秒 TERM / 2 秒 KILL、`stop()` 的回收顺序；**分别测"组长退出"与"输出管道关闭"**：组长退出但子进程握着管道时，仍在 30 秒内结束整组并回收。
- [x] 3A.3 每角色占位与合并（D12）：同步占位、按批取走、结束时同步接续、补发前重核（重核函数由调用方注入；入队触发按入队序号、持有触发按领取编号）、不同角色并发；试发与自动发送共用占位（`busy` 与试发后补发）。合并测试：一个在途窗口放入至少两张，释放后只补一轮且两张都在；补发中再来一组、结束边界再来一张；核对启动次数、最后一轮触发集合、同一角色最大并发为 1。
- [x] 3A.4 最近记录：每角色 20 条、触发最多 10 个；**设置指纹**只在内存、不出现在任何返回结构里（类型测试加运行时断言）；发送进行中改设置，这条记录的指纹是发送开始时的设置。

**完成标准**：`role-wake`"通知里只有有活和角色标识""地址方式的发送""地址方式的鉴权"中"带鉴权的地址"、"命令方式的保护""同一角色同一时间只发一条""最近的叫醒记录"有测试（直接调用发送器，用受控完成信号）；代理测试在 Bun 和 Node 下各跑一次。`role show`、试发接口、停止顺序的证据不在本节（3B-1、3B-2、6）。

## 4. 没人来领的检查、阶段与收件箱（难）

- [x] 4.1 检查函数 `sweepPickupOverdue(ledger, logger?)`：从投影找候选，用 1C 的写事务入口重取任务与最近入队事件、按事务内时间（`snap.now`，账本时钟，不另取时钟）判期限，写 `task.pickup_overdue`；本节不接进定时（3B-2 接）。直接调用测试：领取先提交、超时先提交、重复扫、两次入队、停机跨期限、等待期间改角色文件或删角色、时钟回拨。
- [x] 4.2 阶段：`core/src/ledger/stage.ts` 按 D17 顺序，复用 `waiting-human-reassign` 分组，说明写"通知后没人来领"。
- [x] 4.3 收件箱：`pick` 来源、`pick.<seq>` 编号、无回复动作、关闭原因映射、按序号精确识别；**按轮次的重启补偿**（D15：当前轮缺失补开、已关不复活；旧轮按"之后第一条结束这一轮的事件"补关、缺失不补建）；现有补偿不碰 `pick`。D15 列出的每个场景各一例，断言编号、关闭原因、条目数量；补偿连跑两次结果相同；其他来源不变。

**完成标准**：`task-ledger`"没人来领的事件"中"通知了没人来领""等待期间改了角色""先后次序""没有叫醒计划的任务"（用夹具写带 `wake_plan` 的入队事件）、`task-stage`"通知了没人来领"、`inbox`"没人来领的条目"全部场景有测试；用可注入时钟。

## 5. 配置生成的网络方式（难：命令转义）

- [x] 5.1 `agent-config.ts` 加 `connect`、`url`；`generic` 只在网络方式的工具枚举里，本机三项输出逐字不变；按 D16 生成 Claude Code、Codex（都以"读凭据的固定写法"开头）、Antigravity（占位 + ACP 结构，仅工作区文件写法标未实测）与通用说明（先确认文件可读非空再取头）；所有路径用 `shellQuote`；不含凭据明文。
- [x] 5.2 `role_config` 加 `network` 与 `generic`（只改这个符号）；完整命令带角色标识和 `--credential-file`；`generic` 不带 `--network` 用法错误。
- [x] 5.3 `docs/agent-access.md` 加网络方式生成区，`scripts/docs-agent-config.test.ts` 逐字比较且本机三项不受影响；"网络方式未实测"一节暂留，第 9 节改。

**完成标准**：`role-onboarding`"生成网络方式的配置""通用说明"、"网络方式配置的文档与变量"中"文档与生成结果不一致"有测试；生成的试用命令在 `zsh -f` 与 `bash` 里各实际跑一次（客户端命令换成 `printenv RAINDOWN_ROLE_TOKEN | wc -c`）：带空格和单引号的凭据路径能读到、子进程看得到变量；文件为空、不存在时退出码 1 且不运行客户端命令；文档守卫带改坏的夹具。

## 3B-1. 试一次叫醒、编辑选项与展示（难，与 3B-2 同次合并）

- [x] 3B1.1 试一次叫醒：`ENDPOINTS` 加 `role-wake-test`（守卫表一行，D3）、操作 `role_wake_test`（`userOnly`，`cli/test/user-only-guard.test.ts` 有效样例）、命令 `raindown role wake <标识>`（超时 45 秒）；只返回方式、结果码、用时、排查提示；路由挂在 `hub/src/app.ts`。
- [x] 3B1.2 `role add/edit` 的公开选项按 D16 显式定义（`--wake-url=`、`--wake-auth=`、`--wake-no-auth`、`--wake-command=`、`--wake-arg=`、`--wake-self`、`--pickup-minutes`），操作输入经 `applyWakeEdit`。真实命令行测试：`--wake-arg=--mode=a`、`--wake-arg='two words'`、`--wake-arg="it's"` 原样写进文件并原样交给进程；分开写的 `--wake-arg --mode=a` 报用法错误；地址切换不写鉴权选项报用法错误、写了能保存；第 16 个 `--wake-arg` 被拒。
- [x] 3B1.3 `role_show` 输出 `wake` 与 `recent_wakes`（不含设置指纹）；会话绑定视图、任务历史、工具输出不含它们。
- [x] 3B1.4 策略：`raindown role wake` 与工具 `role_wake_test` → `role.manage`，通配规则不自动放行。
- [x] 3B1.5 `role-identity`"已有叫 wake 的角色"的命令部分。
- [x] 3B1.6 **先于 3B-2 交付**：试单结果 `showRoleTrialData`（`core/src/ledger/protocol.ts` 第 2113–2153 行）加叫醒情况与观察的响应模式（D16 五个分支的枚举与字段），重生成 `schemas/`；`core/src/ops/roles.ts` 第 367–399 行试单结果的命令行显示加这两项的文字。用固定值的夹具测模式和显示；真实的值由 3B-2 填。

## 3B-2. 写入点、接线与启用（难，与 3B-1 同次合并）

- [x] 3B2.1 全部入队写入点（D8 写入点表）：普通建单（`delivery/service.ts` 第 708–753 行）、本人重试（`ledger/tasks.ts` 第 576–614 行，先读后写）、放回（`delivery/service.ts` 第 1111–1227 行，先读后写）、**试单**（`principals/trial.ts` 第 282–333 行自己的 `appendMany`，只给主任务）；调用方类别显式传入 `planWake`，取自 `callerFrom`；同步事务里不 `await`。
- [x] 3B2.2 写入点测试：本人建单正例；降级身份、主管不写计划；代交凭据的角色建单获准但没有计划；`aa`、`bb` 互建若干张零通知零计时，随后本人转给 `bb` 恰好一次；三个外部请求夹带 `wake_plan` 被拒、序号不变；试单接口传入的外部值不起作用；**真实 `trials.start`** 的账本只有主任务带计划、对照没有、接收端恰好一次、上一轮试单的结束事件不触发；放回：原指派 `aa` → 转给 `bb` → 本人放回 `aa`，时长用此刻 `aa` 的值；原来没有指派的放回没有计划；读文件失败后重试成功；读文件期间任务被领走。`role-wake` 里"`aa` 零次"的计数从第一次建单的发送结束后开始。
- [x] 3B2.3 `hub/src/wake/` 接账本订阅（只在提交后、重建不触发）→ `wakeTargets` → 3A 的发送器；补发前的重核接上账本与可见性；回答同批 `replied`/`unblocked` 与退回只在本人操作时叫醒；`server/run.ts` 的启动顺序与 D11 的停止顺序；`sweepPickupOverdue` 接进 `delivery/expiry.ts` 的清扫。三件事在本次合并一起启用，`hub/test/wake-not-enabled.test.ts` 反转。
- [x] 3B2.4 试单观察（D16 的五步顺序）：按 3B1.6 定好的类型填值，用真实接口和 `raindown role trial show` 测；每个分支一例；地址 A 换 B 后不点亮；同一毫秒；领取早于响应返回；四步判定不变，不向账本写发送结果。
- [x] 3B2.5 密钥真实换值（D17）：保留引用，临时接收端只记"`Authorization` 是否等于期望值"：初值、新值、解密失败仍是最后成功值；每次换值后用密钥服务现有的 `onChange` 回调确认加载完成再派单，不用状态字段判断。另测"不再用这个引用"的三种做法：改 `--wake-no-auth` 一次请求无 `Authorization`、改 `--wake-self` 零请求、保留引用而库里没值记 `secret_missing`。
- [x] 3B2.6 中枢停止时回收叫醒（`hub-daemon` 场景），用真实停止。

**3B 完成标准**（两人合在一起）：`role-wake` 其余场景（"叫醒方式的编辑"命令行部分、"叫醒设置只给本人看""入队时记下叫醒计划"（本节验事件、通知和到期；其中"角色建的任务"与"角色建的任务被本人放回"两个场景里任务页上的提示归第 6 节）"什么算有活""密钥不存在""换值真的生效""中枢停止时回收叫醒""试一次叫醒""通知不影响裁决"）、`task-ledger`"入队事件的叫醒计划"中写入点的场景、`hub-daemon`"叫醒与没人来领的定时工作"、`policy-engine`"试一次叫醒的命令"、`role-onboarding`"试单里的叫醒观察"、`role-visibility` 守卫表 `wake-test` 一行有测试；`trial.ts`、`run.ts`、`app.ts`、协议与生成物各只由上表写的那一人改过。

## 6. 网页（难）

- [x] 6.1 向导：第三步选连法（网络方式的 §11.2 说明和私有网络链接）；新的第四步选叫醒方式（不预填、无隐藏旧值）、填等待时长、试一次叫醒；本机命令时的说明。
- [x] 6.2 角色页：当前叫醒设置（只读）、编辑表单（D7 的五种选项）、缺少密钥的提示（读 `wake_secrets`）、最近记录、"试一次叫醒"按钮；表单部件上限加 21（6 个固定部件加 15 个参数）；按实际表单提交测 64 个项目加 15 个参数成功，第 16 个参数被明确拒绝。
- [x] 6.3 试单结果页的叫醒情况与观察（五个分支的文字；写明它不证明领取由通知引起）。
- [x] 6.4 任务页、看板："等你安排"（通知后没人来领），收件箱条目链接正确；提示"这张任务是<角色>建的，不是你本人建的：Raindown 不会通知指给的角色，到时间没人领也不会转给你"按**最近一次入队**判断，只在本轮由角色建单、且仍在首轮待领时显示；测试同一张任务先看到提示，本人放回（另一组本人重试）后提示消失，期限过后显示"等你安排"。
- [x] 6.5 新建任务页 `/ui/tasks/new` 加可不选的"指给谁"（随所选项目列出角色，收通知的标"已设为收通知"），提交走现有建任务服务；非法指派按服务原因显示并保留已填内容。
- [x] 6.6 跨站测试（`task-board-web`"跨站提交叫醒命令"的各种被拒与正向对照，含跨站的试一次叫醒）。
- [x] 6.7 网页路由表登记新增页面与表单；文案请 Gemini 当顾问改一遍后核对采纳。

**完成标准**：`role-onboarding`"选网络入口和叫醒方式"、`role-wake`"旧网页提交"，以及"角色建的任务""角色建的任务被本人放回"在真实任务页上的提示（含本人重试一组；首轮提示在领取之前看，放回或重试后提示消失）、`task-board-web` 全部新增场景在真实挂载的应用上有测试；浏览器从角色页入口走一遍向导（网络入口 + 地址叫醒 + 试发到达测试接收端）和一遍新建任务页，手机宽度、深浅色各截图一次，截图留本机，合并请求只写结论。

## 7. 演示与文档

- [x] 7.1（难，做安全复核）`scripts/demo-bot.ts` 与 `bun run demo bot`（D20：分页取全、只处理指给自己或自己持有的任务、`--listen`、`--expect-auth-file`、`--once`、`--ignore`、凭据只从文件读、拒绝默认数据目录；`--listen` 就绪后打印一行固定文字供人和脚本等待）；`demo env` 输出网络入口地址。
- [x] 7.2（易）`docs/demo.md` 加"网络入口与叫醒"一节，顺序按 D20（撤销放最后），沿用"当场演示"的临时 `RAINDOWN_DEMO_HOME`、`RAINDOWN_DEMO_PORT` 与 `rd`；命令块不带 `#` 说明，命令方式写全绝对路径，参数写成 `--wake-arg=<值>`。
- [x] 7.3（易）新增 `docs/private-network.md`（D5：只转发并保留 `/v1/mcp` 路径、SSH 转整个端口的暴露面、转发层设读超时、不发布到公网）。
- [x] 7.4（易）`docs/roles.md` 写叫醒方式：只叫醒使用者指给它的任务、**角色建给别的角色的任务在首轮待领时不叫醒也不到时转给你，本人放回或重试之后照常通知和转人**、用本人令牌运行的程序算本人、改了叫醒方式对之后进入待领的任务生效、已经在等的任务删角色也照样转给你、`authorization` 用法（地址与密钥用占位）、只登记信任的脚本、后台工具要自行脱离、命令最多 15 个参数；按 D19 逐处改 `docs/roles.md`、`docs/hub-auth.md`、`docs/agent-access.md`；按旧说法再搜一遍。

**完成标准**：`demo-environment` 新增与修改的场景有测试；在新建的演示目录里照新一节完整做一遍，逐步记下实际结果与文档对照。

## 8. 不开模型的端到端测试（难，倒数第二）

在临时演示目录里起真实中枢（与 9.1 相同的准备方式，`HOME` 指向临时目录），脚本 bot（MCP 开发包的 Streamable HTTP 客户端）经网络入口：

- [x] 8.1 接入：建收通知角色 `aa`（地址方式，接收端是测试里的本机端口，等它的就绪信号）、签发凭据、按 `raindown role config aa --tool generic --network --credential-file <路径>` 的说明连上。
- [x] 8.2 试单：通过，观察点亮。
- [x] 8.3 指派：派一张指给 `aa` 的任务 → 接收端收到一次符合格式的通知 → bot 领取、交结果 → 使用者签收。**另一个独立窗口**（上一轮发送结束后）派一张没指派的任务，断言没有通知、bot 没领。
- [x] 8.4 通知了不来：`pickup_minutes: 1`，bot `--ignore`，用可注入时钟推进 → 任务"等你安排"、收件箱一条；bot 随后来领成功、条目关闭。
- [x] 8.5 命令方式：在同一个临时演示目录里登记一条临时脚本（绝对路径），脚本以 `--once` 运行 bot 并显式传演示目录和凭据文件绝对路径，重复 8.3 的指派部分。
- [x] 8.6 鉴权地址：地址方式加 `authorization` 引用（临时密钥库，`HOME` 指向临时目录），bot 以 `--expect-auth-file` 校验；错值对照回 401。
- [x] 8.7 跨项目：准备两份数据，用**同一个**任务编号，一份里它是本人可见的另一个项目的真实任务、一份里它不存在，经网络入口调 `task_show`，两次完整工具正文逐字相同、都是 `not_found`；同项目的正例能读到。（现场演示时两个编号不同，只对照错误码，以及除这个已校验编号以外的文字。）
- [x] 8.8 重启：重启前**新跑一轮**试单，确认最近记录非空、观察已点亮；中枢重启后 bot 重连，同一轮试单的历史非空且与重启前一致、最近记录为空、观察写"没有这次的叫醒记录"、四步结论不变。
- [x] 8.9 相同性：同一时刻同一角色本机会话与网络入口的工具清单、稳定读取和固定错误逐字相同（不比较两次成功写）。
- [x] 8.10 叫醒失败与否结果相同：从**同一个初始账本快照**、用**同一个固定时钟**分别跑两次，接收端分别回 200 与 500（先断言两次确实各收到一次请求、结果码分别是 `ok` 与 `http_500`），bot 都不来；比较两次写入的 `task.pickup_overdue`、任务投影和收件箱条目逐字段相同；失败时只输出不相同的字段名，不打印原文。
- [x] 8.11 撤销（最后一步）：同一套接字上撤销前后各一次，后者 401。

**完成标准**：一个测试文件跑完，不调用任何模型；断言只用状态码、错误码、计数和布尔值；失败输出不含凭据和响应正文。

## 9. 真实工具验收（难，最后）

**前置条件**：本机已装 Claude Code、Codex 并已登录；`bun install` 完成。只用项目级配置或命令行临时参数、临时目录，不改任何全局配置，不读写 `~/raindown-home`，不动使用者的 Orca 配置（Orca bot 的候选做法留到演示阶段确认）。截图和证据留在本机，客户端输出、凭据路径和原始响应不贴进公开日志。9.1 的两个命令块、环境文件和 9.8 的清理规划时已在临时目录里按原样跑过（另开的 bash、zsh 窗口 `source` 环境文件后 `rd hub status`、`rd role trial start` 正常）；标"实现后才有"的命令，第 9 节开始前先在临时目录里跑一遍再执行。

**窗口与环境**（每一步都写明在哪个窗口）：
- **中枢窗口**：代码目录，`HOME` 指向临时目录 `$T/home`（中枢、密钥库、age 私钥都在这里）；建角色、签发、生成配置、开试单、派单、查结果都在这里做。
- **项目窗口**（Claude、Codex 各一个）：使用者平时已登录的环境，`source` 环境文件后 `cd` 进 `mktemp -d` 得到的临时项目目录；只放中枢窗口生成的文件、运行客户端，不在这里生成配置。
- **接收窗口**：代码目录，`source` 环境文件后用与中枢相同的临时 `HOME`、演示目录、端口和凭据路径运行 `demo bot`。
- 叫醒命令由中枢以临时 `HOME` 启动；需要已登录客户端时，由可信的临时脚本**只为客户端**把 `HOME` 恢复成使用者的主目录、在隔离的临时项目目录里运行（9.5），密钥库和中枢仍留在临时目录。

- [ ] 9.1 准备（中枢窗口：在代码目录里开一个新的 zsh 窗口）。演示脚本的目录、端口和演示标记不能用普通 `init` 代替。先**单独**运行这一行，看到"临时目录就绪"才往下：
  ```sh
  T="$(mktemp -d /tmp/raindown-accXXXXXX)" && test -d "$T" && mkdir "$T/home" && export T && readonly RD_RUN_ROOT="$T" && echo "临时目录就绪：$T"
  ```
  然后：
  ```sh
  export RAINDOWN_DEMO_HOME="$T/demo" RAINDOWN_DEMO_PORT=<空闲端口> REPO="$PWD"
  env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun run demo init
  rd() ( env -i HOME="$T/home" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun "$REPO/packages/cli/src/main.ts" "$@" )
  rd secrets init
  ( umask 077; head -c 24 /dev/urandom | base64 > "$T/wake-secret" )
  rd secrets set bots/demo < "$T/wake-secret"
  env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" bun run demo start >"$T/hub.log" 2>&1 &
  HUB_PID=$!
  for i in {1..100}; do curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1 && break; sleep 0.2; done
  curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null && echo 中枢就绪
  rd role add aa --name 验收 --kind automated --workspace ws/demo
  rd role add cc --name 命令叫醒验收 --kind automated --workspace ws/demo
  CRED_AA="$(rd role credential issue aa --note 验收 --json | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).data.credential.file)')"
  CRED_CC="$(rd role credential issue cc --note 验收 --json | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).data.credential.file)')"
  test -s "$CRED_AA" && test -s "$CRED_CC" && echo 凭据就绪
  {
    printf 'export T=%q RAINDOWN_DEMO_HOME=%q RAINDOWN_DEMO_PORT=%q REPO=%q CRED_AA=%q CRED_CC=%q\n' \
      "$T" "$RAINDOWN_DEMO_HOME" "$RAINDOWN_DEMO_PORT" "$REPO" "$CRED_AA" "$CRED_CC"
    echo 'rd() ( env -i HOME="$T/home" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun "$REPO/packages/cli/src/main.ts" "$@" )'
  } > "$T/env.sh"
  echo "其他窗口先运行：source $T/env.sh"
  ```
  规划时的实测结果：每步成功；`rd hub status --json` 的密钥 1 个、无错误；使用者自己的 age 私钥文件修改时间不变；`rd role trial start aa --json` 的本轮编号和提示词在 `.data.run_id`、`.data.prompt`；`rd task new <目标> --workspace ws/demo --assignee cc --json` 的任务编号在 `.data.task.id`；临时目录没建成时 `T` 不会被导出，后面也不会按空变量拼路径。
- [ ] 9.2 Claude Code（必过）。中枢窗口：`rd role config aa --tool claude --network --credential-file "$CRED_AA"`（实现后才有）生成 `.mcp.json`、`.claude/settings.json` 和试用命令，再 `rd role trial start aa --json` 取**本轮的** `run_id` 和 `prompt`。Claude 窗口：`source` 环境文件，进临时项目目录，放入生成的两个文件，按生成的试用命令（以"读凭据的固定写法"开头）跑这一轮的提示词。中枢窗口：`rd role trial show aa <run_id>` 查结果。预期：试单通过；中枢侧记录 `initialize`、`tools/list` 成功、工具集合等于预期、没有 `Origin`；记下版本号与从新建角色到试单结果的用时。
- [ ] 9.3 Codex（必过）。中枢窗口为 `aa` **另开一轮**试单，并用 `rd role config aa --tool codex --network --credential-file "$CRED_AA"` 生成试用命令；Codex 窗口（`source` 环境文件、`git init` 过的临时项目目录）照它跑这一轮的提示词；中枢窗口按这一轮的 `run_id` 查结果。预期同上。
- [ ] 9.4 Antigravity（可选）：另开一轮试单，经 ACP 在 `session/new` 传入 D16 的 HTTP 服务对象跑；不行就记下原因。只对实测的工具下结论。
- [ ] 9.5 命令方式叫醒实测一次，用**空队列的专用角色 `cc`**（登记脚本时新任务编号还没生成：`delivery/service.ts` 第 741 行建单时才分配）。中枢窗口写一个可信的临时脚本 `$T/wake-cc.sh`（`chmod 700`），它：第一条 `set +x`；进 `mktemp -d` 得到的临时项目目录；按 D16 的固定写法读 `cc` 的凭据文件进 `RAINDOWN_ROLE_TOKEN` 并导出——凭据文件的**绝对路径在写脚本时就写进脚本**（取下面生成结果里已转义的那个路径，不写凭据明文），因为叫醒命令只拿到 D11 的白名单环境，中枢不会把 `CRED_CC`、`T`、`REPO` 传给它；**只为客户端**把 `HOME` 设回使用者的主目录（脚本里写绝对路径）；用一个小的 perl 片段让客户端调用 `setsid` 脱离中枢的进程组、关闭继承的输入输出，等它脱离完成后脚本才以 0 退出（规划时用 `sh -c` 代替客户端实测过：中枢模拟进程在组长退出后整组强杀，脱离出去的进程仍在运行，看到的是恢复后的 `HOME`、临时项目目录和凭据变量）。客户端命令在中枢窗口用 `rd role config cc --tool codex --network --credential-file "$CRED_CC"` 为 `cc` 另生成（调用形式与 9.3 相同，不复用 `aa` 的命令和凭据），提示词"列出指给你的任务，领取唯一的那张，按说明交结果单"。不为验收放宽叫醒命令的环境白名单。然后 `rd role edit cc --wake-command="$T/wake-cc.sh"`（实现后才有）；确认 `cc` 名下没有待领任务后，`rd task new 命令叫醒验收 --workspace ws/demo --assignee cc --json` 记下返回的编号。预期：Codex 领取并上报**这个编号**（在任务页和账本里核对），领取人 `role:cc`、结果单入账；最近记录里按这张任务的编号和触发类型找到一条成功（最近记录最多 20 条，试发多了总数不再增长，不按条数判断）。登录环境是否可用只以实际成功的调用和中枢记录为准。
- [ ] 9.6 地址方式叫醒实测一次。接收窗口：`source` 环境文件、`cd "$REPO"`，运行 `env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun run demo bot aa --credential-file "$CRED_AA" --listen <空闲端口> --expect-auth-file "$T/wake-secret"`（实现后才有），等它打印就绪那行。中枢窗口：`rd role edit aa --wake-url=http://127.0.0.1:<端口>/wake --wake-auth=secret://bots/demo`（实现后才有），再 `rd task new 地址叫醒验收 --workspace ws/demo --assignee aa`。预期：bot 来领、交结果，最近记录 `ok`。**错值对照**：确认前一张已经到达并领取之后，在中枢窗口 `( umask 077; head -c 24 /dev/urandom | base64 > "$T/wrong-secret" )`、`rd secrets set bots/demo < "$T/wrong-secret"`；**不用状态判断是否刷新**（换值前后状态一样），而是反复 `rd role wake aa`，直到试发结果是 `http_401`（接收端按预期拒绝了新值）；然后记下此刻最近记录的条数，再派唯一一张，预期接收端回 401、任务没被领、新增的那条记录为 `http_401`。
- [ ] 9.7 `docs/agent-access.md` 的"网络方式未实测"改为实测记录（版本、日期、结果），只写实测过的工具。
- [ ] 9.8 清理：先在接收窗口停掉 bot，再在中枢窗口运行（只删这个窗口创建时记下的 `RD_RUN_ROOT`，且 `T` 仍等于它；它不写进 `env.sh`）：
  ```sh
  kill "$HUB_PID"
  for i in {1..50}; do curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1 || break; sleep 0.2; done
  if curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1; then echo 中枢仍在运行，先不要删目录; else case "${RD_RUN_ROOT:-}" in /tmp/raindown-acc?*) if test "${T:-}" = "$RD_RUN_ROOT" && test -d "$RD_RUN_ROOT"; then rm -rf "$RD_RUN_ROOT" && echo "已清理 $RD_RUN_ROOT"; else echo "T 不是本次创建的目录，没有删除"; fi;; *) echo "这个窗口没有记下本次创建的目录，没有删除";; esac; fi
  ```
  各项目窗口的临时项目目录同样只删 `mktemp -d` 返回的那个；确认使用者全局配置文件和自己的 age 私钥文件的修改时间都没有变化。

**证据**：每一项写进合并请求：命令（凭据位置用占位）、工具版本、开始与结束时间、试单结果页的能力列表、账本里相关事件的类型与序号、中枢侧的请求记录摘要；不贴凭据、不贴模型输出原文，截图只留本机。
