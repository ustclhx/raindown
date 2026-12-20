# Tasks

## 分工与依赖

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 1A | 去掉 `remote`；`EndpointDef.envelope`、`JsonEndpoint` 排除；新错误码；守卫表期望改成可解析的共享数据（八种调用方） | 难 | — |
| 1B | 角色文件 `wake` 的完整读写、`applyWakeEdit`、密钥检查与字节检查；叫醒引用的密钥诊断；通知数据类型、结果码、`planWake` 与 `wakeTargets` 纯函数 | 难 | 1A |
| 1C | `wake_plan` 字段与 `task.pickup_overdue` 事件、补列、账本校验、投影、重放、属性测试生成器、角色历史白名单 | 难 | 1B |
| 2 | 网络入口：角色会话拆分、`RoleBinding.channel` 类型与 `HubClient` 行为、有界读取保留原因、入口路由与格式检查、`Origin` 拒绝、两行接口与守卫、按工具的内部路由测试、真实客户端预探 | 难 | 1A |
| 3A | 纯发送器：地址方式（直连、鉴权、不跟随跳转、取消响应体）、命令方式（进程组、回收）、每角色占位与合并、最近记录；不接订阅、不接定时 | 难 | 1B |
| 4 | 没人来领的检查函数（不接定时）、阶段、收件箱 `pick` 来源与重启补偿 | 难 | 1C |
| 5 | 配置生成的网络方式与通用说明、`role_config` 的 `network` 与 `generic`、接入文档生成区与守卫 | 难（命令转义） | 1A |
| 3B | 集成并启用：入队时写 `wake_plan`、订阅发送、定时检查接入清扫、启动与停止顺序；试一次叫醒（接口、操作、命令）；`role add/edit` 的叫醒选项开放；`role_show`；策略识别；试单的叫醒观察 | 难 | 1C、2、3A、4、5 |
| 6 | 网页：向导、角色页叫醒设置与试发、试单观察、任务页与看板、新建任务页"指给谁"、跨站测试 | 难 | 3B |
| 7 | 演示与文档：`scripts/demo-bot.ts`（难，监听与凭据保管做安全复核）、`demo env`、`docs/*` 按 D19 | 难（demo-bot）/ 易（文档） | 3B、5、6 |
| 8 | 不开模型的端到端测试 | 难 | 1A–7 |
| 9 | 真实工具验收 | 难（主管亲自核对证据） | 8 |

**合并顺序**（D22）：1A → 1B → 1C；之后 2、3A、4、5 可并行开发，按 2 → 3A → 4 → 5 合并；然后 3B → 6 → 7 → 8 → 9。

**中间版本不能出的状态**：1B 合并后角色文件模式认识 `wake`、`applyWakeEdit` 可用，但**命令行和网页的叫醒选项在 3B 才开放**，之前只有测试夹具能写；1C 后账本认识 `wake_plan`，但中枢在 3B 之前不写它；3A、4 的发送器和检查函数在 3B 之前不接线。3B 在同一次合并里启用"写 `wake_plan`、订阅发送、定时检查"三件事，不会出现"会通知但没人兜底"或"没人发却开始计时"。

**每节合并的条件**：`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；改了模式就在本节 `bun run schemas:gen` 并提交；`gitleaks dir --no-banner --redact packages docs scripts` 无发现，开合并请求后看自动检查。现有测试不删、不放宽断言；行为按本变更有意改变时（去掉远程令牌、未知工具的固定文字）允许改写，提交说明逐条写明。所有测试用临时目录与临时 `RAINDOWN_HOME`，不读写 `~/raindown-home`、`~/flow-home`，不碰 `~/Library/LaunchAgents` 与任何工具的全局配置。角色标识样例用合法的 `aa`、`bb`、`cc`。

### 共改文件与后合者

| 文件 | 改它的节（按合并先后） | 规则 |
|---|---|---|
| `core/src/ledger/protocol.ts`（`ENDPOINTS`、错误码、类型） | 1A → 2（`mcp`、`mcp-stream`）→ 3B（`role-wake-test`） | 后合者在新主分支上重生成 `schemas/` 与 `docs/hub-auth.md` 的表 |
| `hub/test/{guard-harness.ts,role-visibility-guard.test.ts}`、`scripts/docs-hub-auth.test.ts`、`docs/hub-auth.md` 表 | 1A → 2 → 3B | 守卫期望是 1A 定下的共享数据；2 加两行，3B 加一行 |
| `hub/src/app.ts`（挂载） | 2 → 3B | 3B 在新主分支上加路由 |
| `hub/src/server/run.ts`（启动、停止） | 3B 独占 | 3A、4 不碰 |
| `core/src/ops/roles.ts` | 5（只改 `role_config`）→ 3B（`role_add`、`role_edit`、`role_show`、`role_wake_test`） | 按符号分开；3B 后合，在新主分支上改 |
| `core/src/principals/agent-config.ts`、`docs/agent-access.md` 生成区、`scripts/docs-agent-config.test.ts` | 5 独占 → 7、9 依次接续 | 2.10 不改这些文件 |
| `core/src/principals/{types,load,write}.ts` | 1B 独占 | 之后的节只调用 |
| `core/src/ledger/{events,task}.ts`、`hub/src/ledger/{schema,apply,store}.ts` | 1C；之后 4 只读 | 3B 只改 `hub/src/delivery/service.ts` 与 `hub/src/ledger/tasks.ts` 的写入处 |
| `core/src/ledger/stage.ts`、`hub/src/inbox/reactor.ts`、`core/src/inbox/schema.ts` | 4 独占 | |
| `hub/src/ui/*` | 6 独占 | 3B 不改网页；网页与命令行只做适配，更新规则只在 `applyWakeEdit` |
| `cli/test/user-only-guard.test.ts`、`cli/test/mcp-parity.test.ts`、`core/src/policy/{actions,decide}.ts` | 3B | 与 `role_wake_test` 同一节注册 |
| `mcp/src/server.ts`、`core/src/daemon/client.ts`、`core/src/ops/operation.ts`、`hub/src/server/body.ts`、`hub/src/mcp-entry/` | 2 独占 | |
| `hub/src/wake/` | 3A 建立（发送器），3B 接线 | |
| `hub/src/secrets/service.ts`、`core/src/doctor.ts`、`cli/src/commands/doctor.ts` | 1B 独占 | |

### 三类反复出现的问题，每节都要先防住

- **页面或文档说的与实际不符**：文档里的配置、命令、错误码和数字由守卫从代码生成或逐字比较；网页说法在真实挂载的应用上断言，第 6、7 节在浏览器里从入口点进去走一遍，手机宽度和深浅色各看一次。改了说法后按旧说法搜一遍（"九种调用方""远程令牌""58 个接口""本机""凭据文件""未实测""谁来都能领""收到通知后来领"）。
- **目标坏了断言照样通过**：每个"被拒""不出现""不变"的断言都有正向对照；固定先验状态、断言集合非空、断言预期的键存在、用可观察的完成点（不用固定睡眠）；"逐字相同"先断言两边非空并另断言期望值，长度相同不算相同；守卫类测试带一个故意违规的夹具证明它会失败。
- **失败的测试把凭据或响应原文打进公开日志**：断言只比较状态码、错误码、布尔值和计数；失败分支用故意改坏的夹具在子进程里跑一次，捕获全部输出（含异常栈），检查没有随机凭据、摘要和响应标记；不直接打印原文。凭据样例运行时拼接，不写整段字面量。截图只留本机，凭据结果页不上传。

## 1A. 去掉 remote、接口类型与守卫表（难）

- [ ] 1A.1 删 `remote`（D5 的完整清单）：`core/src/ledger/protocol.ts` 的公开令牌视图、签发条件、`issueTokenRequest.remote`、`remote_not_allowed`、`AuthInfo.bound.remote`；`hub/src/server/tokens.ts` 的字段、公开视图、签发、列表；`hub/src/server/auth.ts` 的分支；`cli/src/commands/hub.ts` 的 `--remote` 与列表列；`docs/hub-auth.md`、`docs/executors.md`、`docs/agent-access.md` 的相关段落。不写兼容解析、不改写登记表；严格校验失败时，诊断按问题路径取出已校验的记录编号写进说明。
- [ ] 1A.2 逐处处理测试：`cli/test/{hub-tokens,mcp-role,roles-cli}.test.ts`、`hub/test/{guard-harness.ts,actor-tokens,role-visibility-guard,role-visibility-reads,kb-routes,role-trial,roles-manage,supervisor-task-create}.test.ts`；靠 `remote` 造普通绑定的夹具改成直接写历史记录；新增"带 remote（true、false、已撤销）的登记表拒绝启动、文件不变、说明含编号"及删字段后能启动的正向对照。
- [ ] 1A.3 `EndpointDef` 加 `envelope: 'mcp'`，`JsonEndpoint` 排除；`schemas:check` 对它导出指向规范的说明（本节用测试夹具接口验证类型负例和导出内容）。
- [ ] 1A.4 错误码：加 `origin_not_allowed`、`method_not_allowed`、`not_acceptable`、`unsupported_media_type`、`body_too_large`、`wake_not_configured`、`wake_busy`；网页与命令行的错误说明表同步。
- [ ] 1A.5 守卫表的期望改成共享的纯数据（八种调用方），保持 `scripts/docs-hub-auth.test.ts` 能按行解析的格式；守卫测试按接口的信封取机器码。

**完成标准**：`hub-daemon`"Token 认证"的"登记表里有远程令牌""不能再签远程令牌""绑定 token 冒充用户"、"本机 HTTP API"的"网络入口不在 JSON 接口类型里"有测试；令牌语义的 `remote` 在生产代码和文档里零匹配（git 的 `--remote`、远端节点、执行配置身份模式、反例和历史记录除外）。

## 1B. 角色文件、叫醒数据与纯函数（难）

- [ ] 1B.1 `principalFile`、`load.ts` 构造、`write.ts` 的 `render` 与 `prepare` 加 `wake`（D7 的全部校验：`url`、`authorization` 只接受引用且须 https 或数字回环、`command` 单项 512 字节合计 4096 字节、`pickup_minutes` 整数）；写前按渲染后的完整文件校验 16 KiB。
- [ ] 1B.2 `applyWakeEdit(旧值, 输入)`：D7 的编辑语义（保持、显式清除、只改时长、整体替换、换地址须明确鉴权、孤立和混用拒绝）。
- [ ] 1B.3 写入时对 `wake.url` 与 `wake.command` 每一项跑 `findHighConfidenceSecrets`，说明不回显命中值；`raindown doctor` 用同一套规则查手改的文件。
- [ ] 1B.4 不新增保留名；升级回归测试：用升级前格式的夹具建角色 `wake`、签发、指派、领取，再用新代码启动、读取、重建（`role-identity`"已有叫 wake 的角色"中与命令无关的部分；命令部分在 3B 补）。
- [ ] 1B.5 叫醒引用的密钥诊断：`hub/src/secrets/service.ts` 加按查询计算的缺失清单（只看合法角色文件的 `wake.authorization`）；`raindown hub status` 输出；`raindown doctor` 另接中枢状态，区分未知、未初始化、缺少路径、解密失败。
- [ ] 1B.6 `core/src/principals/wake.ts`：通知请求体模式与常量、运行时传输头允许名单、命令环境白名单、结果码枚举、最近记录类型；纯函数 `planWake(入队事件草稿, 任务, 角色文件)`（D8 的四个条件）与 `wakeTargets(event, task, principals)`（D8 的表，持有人按有效领取），带逐行用例。

**完成标准**：`role-wake`"叫醒方式写在角色文件里""叫醒方式的编辑"（命令行部分以操作层调用代替，选项在 3B）、"叫醒引用的密钥诊断"、`role-identity`"改其他字段保留叫醒方式"有测试；密钥诊断测试等可观察的刷新结果，不用固定睡眠。

## 1C. 账本：叫醒计划与没人来领（难）

- [ ] 1C.1 三种入队事件的可选 `wake_plan`（调用方不能提供），账本校验（只在交付任务、`role` 等于合同指派或原指派、写入者 `user`、分钟整数 1–1440、对照任务不能带）。
- [ ] 1C.2 `task.pickup_overdue{ queued_seq, role }`：写入者 `hub`；按序号向前找当前事件之前最近一次入队、期限取入队事件上的分钟数、同一次入队只一条、非试单、`queued`；重放不读角色文件。
- [ ] 1C.3 投影列 `tasks.pickup_overdue_seq`（补列清单），离开待领或再次入队时清空。
- [ ] 1C.4 `ledger-property` 生成器产生非空的 `wake_plan` 与 `task.pickup_overdue` 样本，两轮重放比较；旧账本（无 `wake_plan`）启动与重建回归。
- [ ] 1C.5 角色看到的历史白名单不展示 `task.pickup_overdue` 与 `wake_plan`（本机会话断言在本节，网络入口断言在第 2 节合并后补）。

**完成标准**：`task-ledger`"入队事件的叫醒计划"全部场景、"没人来领的事件"中"不合规的写入""重放""角色看到的历史"有测试。

## 2. 网络入口（难）

- [ ] 2.1 `mcp/src/server.ts` 拆成 `createRoleMcpServer` 与两个传输入口；未知工具改为固定文字"没有这个工具"（本机会话一起改，改写相关断言）。
- [ ] 2.2 `RoleBinding.channel` 类型与 `HubClient` 行为同在本节：任何读取之前先用通道；不读凭据文件、环境变量、`config/hub.yaml`；任何模式下不读 `RAINDOWN_ROLE_TOKEN`。
- [ ] 2.3 `hub/src/server/body.ts` 的有界读取保留失败原因（`too_large`、`invalid_json`），旧调用方仍映射成 `invalid_arguments`（回归测试不变）。
- [ ] 2.4 `hub/src/mcp-entry/`：`Origin` 精确路径中间件注册在 `/v1/*` 认证之前；`POST /v1/mcp`（非角色按 `auth.kind` 403、D4 的格式检查、读完后 `roleRecheck` 取最新能力、调 `handleRoleMcpHttp`、接住异常返回 500 `internal_error`）；`GET /v1/mcp`（405 + `Allow: POST`）；`packages/hub` 加依赖 `@raindown/mcp`。
- [ ] 2.5 `ENDPOINTS` 加 `mcp`、`mcp-stream`；守卫表两行（合法 `tools/list` 请求体、双 `Accept`，角色 200 时断言清单非空且正确）；`role-visibility`"表外挂了第二个网络入口"。
- [ ] 2.6 导入守卫（带违规夹具）；按工具的内部路由期望表与运行测试（六个工具加 `task_create`、拒绝注入不改走本地、知识越界、8192 字节说明、历史游标、新工具未登记即失败）。
- [ ] 2.7 相同性测试（D6）：清单、稳定读取、固定错误逐字相同且另有期望值；成功写在两份相同数据上各做一次比较裁决与事件类型序列；两角色同时、调用中改能力、调用中撤销。
- [ ] 2.8 撤销：同一套接字（以服务端连接标识证明）前后各一次；外层认证后内部请求前撤销；上报接口读完请求体后的复核。
- [ ] 2.9 出错格式与不回显（D4 表每一行各一例，含合法 `id` 带回、-32601、开发包抛错）；在子进程里捕获全部输出检查凭据、摘要和标记。
- [ ] 2.10 真实客户端兼容性预探（不跑试单，配置手写，不依赖第 5 节，不改 `agent-config.ts`）：
  1. 在新的临时目录里：`RAINDOWN_HOME=$(mktemp -d)`，`raindown init`，建一个临时 Git 仓库作为项目并登记，建角色 `aa`，选一个空闲端口写进 `config/hub.yaml` 并显式传给所有进程，启动中枢，轮询 `/v1/health` 直到就绪，签发专用凭据到临时目录。
  2. Claude Code：在另一个临时项目目录写 `.mcp.json`（`type: "http"`、地址、`headers.Authorization` 引用 `RAINDOWN_ROLE_TOKEN`），`RAINDOWN_ROLE_TOKEN="$(cat <凭据文件>)" || exit 1` 后用非交互、`--strict-mcp-config`、不保存会话的参数让它列出 raindown 工具。
  3. Codex：临时 Git 项目里 `codex exec --ephemeral --ignore-user-config -c 'mcp_servers.raindown.url="…"' -c 'mcp_servers.raindown.bearer_token_env_var="RAINDOWN_ROLE_TOKEN"'`，不保存信任。
  4. 证据由中枢一侧记录（测试用的诊断开关，只记方法名、结果码、是否带 `Origin`，不记请求原文）：两家各有 `initialize`、`tools/list` 成功、实际工具清单、`Origin` 是否存在；不凭模型自述或"没看到 403"。
  5. 清理：停中枢、删临时目录。只用项目级配置或命令行临时参数，不改任何全局配置。**任何一家不行，就在这一节停下发回执写明现象**，不自行改成开推送流或加会话。
- [ ] 2.11 量一次网络入口与本机会话 `task_list` 的耗时差，写进合并请求描述。

**完成标准**：2.10 两家都通过（附工具版本、中枢侧记录、工具清单）；`role-network-entry` 全部场景、`role-visibility` 网络入口两行与"角色凭据默认拒绝"新增场景、`role-onboarding`"中枢不读客户端变量"有测试；每个被拒断言用读取计数和操作调用计数证明，并有正向对照。

## 3A. 纯发送器（难）

- [ ] 3A.1 地址方式（D10）：解析一次、数字回环判断（大小写、尾点、IPv6 方括号、端口独立的用例）、两种运行时明确直连、鉴权取值（取不到、空值、不合法值记 `secret_missing` 不发）、不跟随跳转、拿到状态码即取消响应体、10 秒、不重试、记录只有结果码。
- [ ] 3A.2 命令方式（D11）：不经外壳、白名单环境、主目录、空标准输入、输出丢弃、进程组、30 秒 TERM / 2 秒 KILL、组长退出后清理残留、`stop()` 的回收顺序。
- [ ] 3A.3 每角色占位与合并（D12）：同步占位、按批取走、结束时同步接续、补发前重核（重核函数由调用方注入）、不同角色并发；试发与自动发送共用占位（`busy` 与试发后补发）。
- [ ] 3A.4 最近记录：每角色 20 条、触发最多 10 个。

**完成标准**：`role-wake`"通知里只有有活和角色标识""地址方式的发送""地址方式的鉴权"中"带鉴权的地址"、"命令方式的保护""同一角色同一时间只发一条""最近的叫醒记录"有测试（直接调用发送器，用受控完成信号）；代理测试在 Bun 和 Node 下各跑一次。

## 4. 没人来领的检查、阶段与收件箱（难）

- [ ] 4.1 检查函数 `sweepPickupOverdue(clock)`：从投影找候选，写入事务内重取任务与最近入队事件、按事务内时间判期限，写 `task.pickup_overdue`；本节不接进定时（3B 接）。直接调用测试：领取先提交、超时先提交、重复扫、两次入队、停机跨期限、等待期间改角色文件或删角色、时钟回拨。
- [ ] 4.2 阶段：`core/src/ledger/stage.ts` 按 D17 顺序，复用 `waiting-human-reassign` 分组，说明写"通知后没人来领"。
- [ ] 4.3 收件箱：`pick` 来源、`pick.<seq>` 编号、无回复动作、关闭原因映射、按序号精确识别、重启补偿（缺失补开、已关不复活、旧轮次与已离开待领补关）；现有补偿不碰 `pick`。

**完成标准**：`task-ledger`"没人来领的事件"中"通知了没人来领""等待期间改了角色""先后次序""没有叫醒计划的任务"（用夹具写带 `wake_plan` 的入队事件）、`task-stage`"通知了没人来领"、`inbox`"没人来领的条目"全部场景有测试；用可注入时钟。

## 5. 配置生成的网络方式（难：命令转义）

- [ ] 5.1 `agent-config.ts` 加 `connect`、`url`；`generic` 只在网络方式的工具枚举里，本机三项输出逐字不变；按 D16 生成 Claude Code、Codex、Antigravity（占位 + ACP 结构，标未实测）与通用说明；所有路径用 `shellQuote`；读凭据失败即停；不含凭据明文。
- [ ] 5.2 `role_config` 加 `network` 与 `generic`（只改这个符号）；完整命令带角色标识和 `--credential-file`；`generic` 不带 `--network` 用法错误。
- [ ] 5.3 `docs/agent-access.md` 加网络方式生成区，`scripts/docs-agent-config.test.ts` 逐字比较且本机三项不受影响；"网络方式未实测"一节暂留，第 9 节改。

**完成标准**：`role-onboarding`"生成网络方式的配置""通用说明"、"网络方式配置的文档与变量"中"文档与生成结果不一致"有测试；带空格和单引号的凭据路径生成的命令能在 shell 里原样读到文件；文档守卫带改坏的夹具。

## 3B. 集成并启用（难）

- [ ] 3B.1 `hub/src/delivery/service.ts`、`hub/src/ledger/tasks.ts` 的入队写入处调用 `planWake`，在同一事务里写 `wake_plan`。
- [ ] 3B.2 `hub/src/wake/` 接账本订阅（只在提交后、重建不触发）→ `wakeTargets` → 3A 的发送器；补发前的重核接上账本与可见性；`server/run.ts` 的启动顺序与 D11 的停止顺序；`sweepPickupOverdue` 接进领取到期清扫。三件事在本次合并一起启用。
- [ ] 3B.3 试一次叫醒：`ENDPOINTS` 加 `role-wake-test`（守卫表一行，D3）、操作 `role_wake_test`（`userOnly`，`cli/test/user-only-guard.test.ts` 有效样例）、命令 `raindown role wake <标识>`（超时 45 秒）；只返回方式、结果码、用时、排查提示。
- [ ] 3B.4 `role add/edit` 的公开选项按 D16 显式定义（`--wake-url`、`--wake-auth`、`--wake-no-auth`、`--wake-command`、`--wake-arg`、`--wake-self`、`--pickup-minutes`），操作输入经 `applyWakeEdit`；`role_show` 输出 `wake` 与 `recent_wakes`；会话绑定视图、任务历史、工具输出不含它们。
- [ ] 3B.5 策略：`raindown role wake` 与工具 `role_wake_test` → `role.manage`，通配规则不自动放行。
- [ ] 3B.6 试单：结果加 `wake` 与观察"叫醒返回成功，之后有领取"（D16 的判定和无记录说明），四步判定不变。
- [ ] 3B.7 `role-identity`"已有叫 wake 的角色"的命令部分。

**完成标准**：`role-wake` 其余场景（"叫醒方式的编辑"命令行部分、"叫醒设置只给本人看""入队时记下叫醒计划""什么算有活""密钥不存在""中枢停止时回收叫醒""试一次叫醒""通知不影响裁决"）、`hub-daemon`"叫醒与没人来领的定时工作"、`policy-engine`"试一次叫醒的命令"、`role-onboarding`"试单里的叫醒观察"、`role-visibility` 守卫表 `wake-test` 一行有测试。

## 6. 网页（难）

- [ ] 6.1 向导：第三步选连法（网络方式的 §11.2 说明和私有网络链接）；新的第四步选叫醒方式（不预填、无隐藏旧值）、填等待时长、试一次叫醒；本机命令时的说明。
- [ ] 6.2 角色页：当前叫醒设置（只读）、编辑表单（D7 的五种选项）、缺少密钥的提示、最近记录、"试一次叫醒"按钮；表单部件上限加 21，覆盖 64 个项目加 16 个参数的提交。
- [ ] 6.3 试单结果页的叫醒情况与观察（文字写明它不证明领取由通知引起）。
- [ ] 6.4 任务页、看板："等你安排"（通知后没人来领），收件箱条目链接正确。
- [ ] 6.5 新建任务页 `/ui/tasks/new` 加可不选的"指给谁"（随所选项目列出角色，收通知的标"会收到通知"），提交走现有建任务服务；非法指派按服务原因显示并保留已填内容。
- [ ] 6.6 跨站测试（`task-board-web`"跨站提交叫醒命令"的各种被拒与正向对照，含跨站的试一次叫醒）。
- [ ] 6.7 网页路由表登记新增页面与表单；文案请 Gemini 当顾问改一遍后核对采纳。

**完成标准**：`role-onboarding`"选网络入口和叫醒方式"、`role-wake`"旧网页提交"、`task-board-web` 全部新增场景在真实挂载的应用上有测试；浏览器从角色页入口走一遍向导（网络入口 + 地址叫醒 + 试发到达测试接收端）和一遍新建任务页，手机宽度、深浅色各截图一次，截图留本机，合并请求只写结论。

## 7. 演示与文档

- [ ] 7.1（难，做安全复核）`scripts/demo-bot.ts` 与 `bun run demo bot`（D20：分页取全、只处理指给自己或自己持有的任务、`--listen`、`--expect-auth-file`、`--once`、`--ignore`、凭据只从文件读、拒绝默认数据目录）；`demo env` 输出网络入口地址。
- [ ] 7.2（易）`docs/demo.md` 加"网络入口与叫醒"一节，顺序按 D20（撤销放最后），命令块不带 `#` 说明，命令方式写全绝对路径。
- [ ] 7.3（易）新增 `docs/private-network.md`（D5：只转发并保留 `/v1/mcp` 路径、SSH 转整个端口的暴露面、转发层设读超时、不发布到公网）。
- [ ] 7.4（易）`docs/roles.md` 写叫醒方式：只叫醒使用者指给它的任务、角色建的任务不叫醒、改了叫醒方式对之后进入待领的任务生效、已经在等的任务删角色也照样转给你、`authorization` 用法（地址与密钥用占位）、只登记信任的脚本、后台工具要自行脱离；按 D19 逐处改 `docs/roles.md`、`docs/hub-auth.md`、`docs/agent-access.md`；按旧说法再搜一遍。

**完成标准**：`demo-environment` 新增与修改的场景有测试；在新建的演示目录里照新一节完整做一遍，逐步记下实际结果与文档对照。

## 8. 不开模型的端到端测试（难，倒数第二）

在临时数据目录里起真实中枢，脚本 bot（MCP 开发包的 Streamable HTTP 客户端）经网络入口：

- [ ] 8.1 接入：建收通知角色 `aa`（地址方式，接收端是测试里的本机端口）、签发凭据、按 `raindown role config aa --tool generic --network --credential-file <路径>` 的说明连上。
- [ ] 8.2 试单：通过，观察点亮。
- [ ] 8.3 指派：派一张指给 `aa` 的任务 → 接收端收到一次符合格式的通知 → bot 领取、交结果 → 使用者签收。**另一个独立窗口**（上一轮发送结束后）派一张没指派的任务，断言没有通知、bot 没领。
- [ ] 8.4 通知了不来：`pickup_minutes: 1`，bot `--ignore`，用可注入时钟推进 → 任务"等你安排"、收件箱一条；bot 随后来领成功、条目关闭。
- [ ] 8.5 命令方式：登记一条临时脚本（绝对路径），脚本以 `--once` 运行 bot 并显式传演示目录和凭据文件绝对路径，重复 8.3 的指派部分。
- [ ] 8.6 鉴权地址：地址方式加 `authorization` 引用（临时密钥库），bot 以 `--expect-auth-file` 校验；错值对照回 401。
- [ ] 8.7 跨项目：用本人可见的另一个项目的真实任务、合法的不存在编号、同项目的正例，经网络入口调 `task_show`，前两者都 `not_found` 且逐字相同，正例能读到。
- [ ] 8.8 重启：选一张普通任务，中枢重启后 bot 重连，历史非空且与重启前一致；最近记录为空、试单观察写"没有这次的叫醒记录"、四步结论不变。
- [ ] 8.9 相同性：同一时刻同一角色本机会话与网络入口的工具清单、稳定读取和固定错误逐字相同（不比较两次成功写）。
- [ ] 8.10 叫醒失败与否结果相同：两组数据，接收端分别回 200 与 500，bot 都不来，写入的 `task.pickup_overdue` 逐字段相同。
- [ ] 8.11 撤销（最后一步）：同一套接字上撤销前后各一次，后者 401。

**完成标准**：一个测试文件跑完，不调用任何模型；断言只用状态码、错误码、计数和布尔值；失败输出不含凭据和响应正文。

## 9. 真实工具验收（难，最后）

**前置条件**：本机已装 Claude Code、Codex 并已登录；`bun install` 完成。只用项目级配置或命令行临时参数、临时数据目录，不改任何全局配置，不读写 `~/raindown-home`，不动使用者的 Orca 配置（Orca bot 的候选做法留到演示阶段确认）。每一步的命令写成可复制的形式（凭据位置用占位），截图和证据留本机。

- [ ] 9.1 准备：`export RAINDOWN_HOME=$(mktemp -d)`；`raindown init`；建临时 Git 仓库作项目并登记；选空闲端口写进 `config/hub.yaml`；启动中枢，轮询 `/v1/health` 就绪；`raindown role add aa --name 验收 --kind automated --workspace ws/<项目>`；`raindown role credential issue aa` 得到凭据文件路径。
- [ ] 9.2 Claude Code（必过）：临时项目目录里写入 `raindown role config aa --tool claude --network --credential-file <路径>` 生成的 `.mcp.json` 与 `.claude/settings.json`，按生成的试用命令跑试单提示词。预期：试单通过；中枢侧记录 `initialize`、`tools/list` 成功且没有 `Origin`；记下版本号与从新建角色到试单结果的用时。
- [ ] 9.3 Codex（必过）：按 `raindown role config aa --tool codex --network --credential-file <路径>` 生成的试用命令跑试单提示词。预期同上。
- [ ] 9.4 Antigravity（可选）：经 ACP 在 `session/new` 传入 D16 的 HTTP 服务对象跑试单；不行就记下原因。只对实测的工具下结论。
- [ ] 9.5 命令方式叫醒实测一次：`raindown role edit aa --wake-command <临时脚本绝对路径>`；脚本让 9.3 的 Codex 命令脱离（新会话、关闭继承的输出）后立即返回，Codex 的提示词是"列出指给你的任务，领取编号为 <新任务编号> 的那张，按说明交结果单"（不复用已结束试单的提示词）；派一张指给 `aa` 的普通任务。预期：Codex 领取并上报，任务页显示领取人 `role:aa`、结果单入账；最近记录一条成功。
- [ ] 9.6 地址方式叫醒实测一次：把一个临时安全文件里的值写进临时数据目录的密钥库（`raindown secrets set bots/demo`）；`bun run demo bot aa --credential-file <路径> --listen <空闲端口> --expect-auth-file <同一临时安全文件>`；`raindown role edit aa --wake-url http://127.0.0.1:<端口>/wake --wake-auth secret://bots/demo`；派一张指给 `aa` 的任务。预期：bot 来领、交结果；另用错误的密钥值做一次对照，bot 回 401、最近记录为 `http_401`。
- [ ] 9.7 `docs/agent-access.md` 的"网络方式未实测"改为实测记录（版本、日期、结果），只写实测过的工具。
- [ ] 9.8 清理：停中枢、删临时目录与临时项目，确认全局配置文件的修改时间没有变化。

**证据**：每一项写进合并请求：命令（凭据位置用占位）、工具版本、开始与结束时间、试单结果页的能力列表、账本里相关事件的类型与序号、中枢侧的请求记录摘要；不贴凭据、不贴模型输出原文，截图只留本机。
