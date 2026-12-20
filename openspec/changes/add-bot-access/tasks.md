# Tasks

## 分工与依赖

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 1 | 定死数据结构和接口：网络入口路径与协议、角色文件 `wake`、事件与投影列、错误码、接口清单与"身份 × 接口"结果表、通知格式、叫醒目标纯函数；删 `remote` | 难 | — |
| 2 | 网络入口：角色会话拆分、`HubClient` 网络通道、路由与 `Origin` 拒绝、守卫表、结构守卫、与本机会话逐字相同；Claude Code、Codex 连入口的兼容性预探 | 难 | 1 |
| 3 | 叫醒发送：订阅、地址与命令两种发送、合并、最近记录、试一次叫醒（接口、操作、命令）、角色管理的 `wake` 参数、策略识别 | 难 | 1 |
| 4 | 没人来领：定时检查、账本校验与投影、阶段、收件箱 | 难 | 1 |
| 5 | 配置生成的网络方式与通用说明、`raindown role config --network`、接入文档生成区与守卫 | 易 | 1 |
| 6 | 网页：向导选连法与选叫醒方式、角色页叫醒设置与最近记录、试单结果的叫醒情况、任务页与看板的"没人来领"、新建任务页"指给谁"、角色页跨站提交测试 | 易 | 2、3、4、5 |
| 7 | 演示与文档：`bun run demo bot`、`demo env`、`docs/demo.md`、`docs/private-network.md`、`docs/roles.md`、`docs/hub-auth.md`、`docs/agent-access.md` 按 D18 改 | 易 | 2、3、5、6 |
| 8 | 不开模型的端到端测试 | 难 | 1–7 |
| 9 | 真实工具验收 | 难（主管亲自核对证据） | 8 |

**合并顺序**（D21）：1 → 2、3、4、5 并行 → 6 → 7 → 8 → 9。一个 OpenSpec 变更，每节一个合并请求，不建长期集成分支。第 1 节合并后角色文件已能写 `wake`，但第 3 节合并前没有任何发送；第 2 节一合并，网络入口只接受已有的角色凭据、经过已有的全部守卫；所以中途任何一次合并的主分支都是安全的。

**每节合并的条件**：`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；改了模式就在本节 `bun run schemas:gen` 并提交；`gitleaks dir --no-banner --redact packages docs scripts` 无发现，开合并请求后看自动检查。新增的本人专用接口和调用它的操作、命令在同一节注册。现有测试不删、不放宽断言；行为按本变更有意改变时（去掉远程令牌的各处断言）允许改写，提交说明逐条写明。所有测试用临时目录与临时 `RAINDOWN_HOME`，不读写 `~/raindown-home`、`~/flow-home`，不碰 `~/Library/LaunchAgents` 与任何工具的全局配置。

### 三类反复出现的问题，每节都要先防住

- **页面或文档说的与实际不符**：文档里的配置、命令、错误码和数字由守卫从代码生成或逐字比较（`scripts/docs-agent-config.test.ts`、`scripts/docs-hub-auth.test.ts` 已有的做法）；网页的说法在真实挂载的应用上请求页面断言，第 6、7 节另在浏览器里从入口点进去走一遍，看地址栏和标题，手机宽度和深浅色各看一次。改了说法后按旧说法搜一遍（"九种调用方""远程令牌""58 个接口""本机""凭据文件""未实测"）。
- **目标坏了断言照样通过**：每个"被拒""不出现""不变"的断言都配一个正向对照（同一请求换成合法凭据确实成功、标记串确实写进了任务、账本序号在合法写入时确实增加）；守卫类测试带一个故意违规的夹具证明它会失败；比较"逐字相同"时先断言两边都非空。
- **失败的测试把凭据或响应原文打进公开日志**：断言只比较状态码、错误码、布尔值和计数；需要比较文字时比较摘要或长度，失败信息里不带响应正文、请求头和凭据；凭据样例运行时拼接（`'fhr_' + 'x'.repeat(43)` 这类），不写整段字面量。

## 1. 定死数据结构和接口（难）

- [ ] 1.1 `core/src/ledger/protocol.ts`：`EndpointDef` 加可选 `envelope: 'mcp'`，`JsonEndpoint` 类型排除它，`schemas:check` 对它导出指向 MCP 规范的说明；三个新接口（`mcp`、`mcp-stream`、`role-wake-test`）的定义在本节写成导出的常量并加类型测试，但**不放进 `ENDPOINTS`**——挂载守卫要求清单与实际路由双向一致，它们随路由在第 2、3 节加入（加入后共 61 项）。
- [ ] 1.2 错误码：加 `origin_not_allowed`(403)、`method_not_allowed`(405)、`wake_not_configured`(409)、`wake_busy`(409)，删 `remote_not_allowed`；网页与命令行的错误说明表同步。
- [ ] 1.3 角色文件模式（`core/src/principals/types.ts`）加 `wake`（D7 的全部校验，含 `authorization` 只能是 `secret://` 引用、只能和 `url` 一起写、写了它时地址须为 `https:` 或回环地址）；`PRINCIPAL_RESERVED_IDS` 加 `wake`；`raindown doctor` 报告 `wake` 的问题。
- [ ] 1.3a 写入角色文件时（`core/src/principals/write.ts`，网页、命令行、接口共用）对 `wake.url` 和 `wake.command` 每一项跑 `findHighConfidenceSecrets`，命中 `invalid_role`，说明不回显命中的值；`raindown doctor` 用同一套规则检查手改的文件。
- [ ] 1.3b `hub/src/secrets/service.ts` 的缺失引用扫描扩到 `config/principals/*.yaml`，`raindown hub status`、`raindown doctor` 能报出叫醒引用的密钥不存在。
- [ ] 1.4 通知格式：`core/src/principals/wake.ts` 导出请求体的 zod 模式与常量、命令方式的环境变量白名单、结果码枚举（`ok`、`http_<码>`、`redirect_refused`、`timeout`、`unreachable`、`secret_missing`、`exit_<码>`、`signal_<名>`、`spawn_failed`）与最近记录的类型。
- [ ] 1.5 纯函数 `queuedWakeRoles(task, principals)`、`wakeTargets(event, task, principals)`（D8 的表：进入待领只叫醒收通知的 `assignee`，没指定不叫醒任何人；含"不叫醒写事件的角色"、试单诱饵不叫醒），带逐行用例；叫醒发送与超时检查只调这两个函数（D8 末尾：这条规则可能改回，改动只限这里）。
- [ ] 1.6 事件 `task.pickup_overdue` 的模式、账本校验（D13 五条）、投影列 `tasks.pickup_overdue_at`（补列清单）、离开待领时清空；`ledger-property` 生成器加入它；阶段枚举加"待领且没人来领 → 等你安排"的判定位置。
- [ ] 1.7 `RoleBinding.channel` 类型（D2）；`HubClient` 在本节只加类型，不加行为。
- [ ] 1.8 删 `remote`：签发请求与命令行 `--remote`、登记表字段（出现即 `invalid_hub_tokens` 拒绝启动，说明列编号）、`AuthInfo.bound.remote`、`hubAuth` 分支；守卫表去掉"远程"一列（九种 → 八种调用方），`docs/hub-auth.md` 生成表随之变化。
- [ ] 1.9 守卫表的结果按 D3 的表写成导出的期望数据（八种调用方 × 三个新接口），第 2、3 节挂路由时直接引用，不再另写。

**完成标准**：上面各项的类型、模式、纯函数测试全过；`role-identity`"角色对象"、`task-ledger`"没人来领的事件"里"不合规的写入""重放"、`hub-daemon`"Token 认证"里"登记表里有远程令牌""不能再签远程令牌"各场景有对应测试；`git grep -n remote_not_allowed` 与 `--remote` 在代码、文档里为零。

## 2. 网络入口（难）

- [ ] 2.1 `mcp/src/server.ts` 拆成 `createRoleMcpServer`（工具清单与调用处理）和两个传输入口：`connectStdio`、`handleRoleMcpHttp(request, { role, can, home, channel, parsedBody })`（无状态、只回 JSON、不开开发包的主机名与来源校验）。本机会话行为不变。
- [ ] 2.2 `HubClient.sendAsRole` 支持 `channel`：凭据取 `channel.bearer`，请求经 `channel.fetch`，基地址固定 `http://127.0.0.1`，仍只带预期角色头；不读凭据文件、环境变量、`config/hub.yaml`。断言：任何模式下 `HubClient` 都不读 `RAINDOWN_ROLE_TOKEN`。
- [ ] 2.3 `hub/src/mcp-entry/`：`Origin` 拒绝中间件挂在 `/v1/*` 认证之前（只作用于 `/v1/mcp`）；路由 `POST /v1/mcp`（非角色 403 `forbidden`、`readLimitedJson` 2 MiB、固定错误文字、调用 `handleRoleMcpHttp`，`channel.fetch` 为 `app.fetch`）、`GET /v1/mcp`（405 + `Allow: POST`）；`packages/hub` 加依赖 `@raindown/mcp`。
- [ ] 2.4 结构守卫 `hub/test/mcp-entry-imports.test.ts`（允许的导入清单、报错文字、违规夹具）。
- [ ] 2.5 守卫表的两行实发请求断言；`role-visibility`"表外挂了第二个网络入口"的用例。
- [ ] 2.6 逐字相同测试：同一角色、同一份数据，本机会话（真实子进程）与网络入口的 `tools/list`、六个工具的返回逐字节相同（先断言非空）；开建任务能力后网络入口下次清单变化。
- [ ] 2.7 撤销：keep-alive 连接上撤销前后各调一次；调用进行中撤销（注入点在第一次内部请求之后）。
- [ ] 2.8 出错不回显：四种请求带随机标记串；凭据明文与摘要不出现在响应、日志、账本。
- [ ] 2.9 量一次网络入口与本机会话 `task_list` 的耗时差，写进合并请求描述。
- [ ] 2.10 真实客户端兼容性预探（不跑试单，配置手写，不依赖第 5 节）：入口挂好后，用 `RAINDOWN_HOME=$(mktemp -d)` 起中枢、签一份角色凭据、建一个临时项目目录。Claude Code 在临时目录写 `.mcp.json`（`type: "http"`、地址、`headers.Authorization` 引用环境变量），启动时从凭据文件读进变量，用 `--mcp-config .mcp.json --strict-mcp-config` 让它列出 raindown 的工具；Codex 用 `codex exec --ephemeral --ignore-user-config -c mcp_servers.raindown.url=… -c mcp_servers.raindown.bearer_token_env_var=…` 同样列出工具。确认：两家都接受无会话、只回 JSON 的入口（`initialize`、`tools/list` 成功），都不带 `Origin`（中枢侧没有出现 403 `origin_not_allowed`）。只用项目级配置或命令行临时参数，不改任何全局配置。**任何一家不行，就在这一节停下发回执写明现象**，不要自行改成开推送流或加会话。

**完成标准**：2.10 两家都通过（附工具版本与列出的工具名单）；`role-network-entry` 全部场景、`role-visibility`"接口与身份的守卫""角色凭据默认拒绝"新增场景都有测试；每个被拒断言有正向对照；结构守卫的违规夹具确实让检查失败。

## 3. 叫醒发送（难）

- [ ] 3.1 `hub/src/wake/`：账本提交订阅 → `wakeTargets` → 每角色待发队列（单发 + "还要再发一次"）；发送异步，异常只记日志。
- [ ] 3.2 地址方式（D10）：固定请求、`redirect: 'manual'`、读 ≤64 KiB 丢弃、10 秒、不重试、不经代理；`authorization` 每次发送时经中枢的 `secret://` 解析取值，解析不出来不发、记 `secret_missing`；值不进最近记录、试一次的返回、日志和错误说明。
- [ ] 3.3 命令方式（D11）：不经外壳、环境白名单、主目录、标准输入为空、输出丢弃、进程组、30 秒 SIGTERM/2 秒 SIGKILL、中枢停止时结束。
- [ ] 3.4 最近记录：每角色 20 条内存环；`role_show` 输出 `wake` 与 `recent_wakes`；角色凭据读不到。
- [ ] 3.5 试一次叫醒：`POST /v1/roles/:id/wake-test`、操作 `role_wake_test`、命令 `raindown role wake <标识>`（命令行超时 45 秒）、`wake_busy`、`wake_not_configured`、标准错误前 2 KB 遮蔽后返回。
- [ ] 3.6 `role_add`、`role_edit` 的 `--wake-url`、`--wake-auth`、`--wake-command`、`--wake-arg`、`--wake-self`、`--pickup-minutes`；网页表单留给第 6 节。
- [ ] 3.7 策略：`raindown role wake` → `role.manage`，`role_wake_test` 进 `RAINDOWN_TOOL_ACTIONS`。
- [ ] 3.8 试单：试单结果加 `wake` 字段与"收到通知后来领"的判定（D15），重启后写明看不到。

**完成标准**：`role-wake` 全部场景（登记里的鉴权与密钥检查四条、"什么算有活"三条、内容两条、地址三条、地址鉴权三条（含"密钥不存在"后写入密钥不重启即生效）、命令两条、合并、最近记录、试一次两条、不影响裁决两条）、`policy-engine`"试一次叫醒的命令"、`role-onboarding`"试单测到收到通知后来领"有测试；测试里的接收端是临时本机端口与临时脚本（写进临时目录）；"内容只有这些"的断言同时有正向对照（标记串确实在任务目标里）。

## 4. 没人来领（难）

- [ ] 4.1 `hub/src/delivery/expiry.ts` 的 30 秒清扫加没人来领检查（启动时先扫）：现读角色文件、`queuedWakeRoles`（本变更里只返回收通知的 `assignee`；没指定的任务不计）、取 `pickup_minutes`（多个时最短）、写 `task.pickup_overdue`。
- [ ] 4.2 阶段：`core/src/ledger/stage.ts` 按 D16 顺序；看板"等你"一列。
- [ ] 4.3 收件箱 `pick.<seq>`：生成、三种关闭原因、重启补偿、试单不生成。
- [ ] 4.4 "叫醒失败与否结果相同"：两组数据，叫醒结果不同，写入的事件逐字段相同。

**完成标准**：`task-ledger`"没人来领的事件"、`task-stage`"通知了没人来领"、`inbox`"没人来领的条目"全部场景有测试；用可注入时钟，不靠真实等待。

## 5. 配置生成的网络方式（易）

- [ ] 5.1 `core/src/principals/agent-config.ts` 加 `connect`、`url` 与工具 `generic`，按 D15 生成四种输出；不含凭据明文。
- [ ] 5.2 `raindown role config --network`、`--tool generic`（不带 `--network` 用法错误）；地址从 `config/hub.yaml` 算出。
- [ ] 5.3 `docs/agent-access.md` 加四段生成区，`scripts/docs-agent-config.test.ts` 逐字比较；"网络方式未实测"一节暂留，第 9 节改。

**完成标准**：`role-onboarding`"生成网络方式的配置""网络方式配置的文档与变量"全部场景有测试；文档守卫带一个改坏的夹具证明它会失败。

## 6. 网页（易）

- [ ] 6.1 向导：第三步选连法（网络方式加 D15 的说明和私有网络链接）；新的第四步选叫醒方式、填等待时长、试一次叫醒；本机命令时的说明。
- [ ] 6.2 角色页：叫醒设置、最近记录、"试一次叫醒"按钮；试单结果页的叫醒情况与新能力项。
- [ ] 6.3 任务页、看板显示"等你安排"（没人来领），收件箱条目链接正确。
- [ ] 6.4 新建任务页 `/ui/tasks/new` 加可不选的"指给谁"（`assignee` 加进 `CREATE_FORM_FIELDS`），选项是能进所选项目的角色，收通知的标"会收到通知"；提交走现有建任务服务，不另写校验。
- [ ] 6.5 跨站测试：带有效会话、以跨站 `Origin`（和不带 `Origin`）提交角色编辑表单（内容是改 `wake.command`），403 `origin_denied`、角色文件逐字节不变、`config/` 无新提交；同源提交确实写入作为正向对照。
- [ ] 6.6 叫醒设置里的地址方式可填 `authorization` 引用；缺少密钥时角色页指出路径；向导和角色页写明"地址或命令里不要放密钥"。
- [ ] 6.7 网页路由表登记新增页面与表单；文案请 Gemini 当顾问改一遍后核对采纳。

**完成标准**：`role-onboarding`"选网络入口和叫醒方式"、`task-board-web`"指给一个收通知的角色""指给看不到这个项目的角色""跨站提交叫醒命令"在真实挂载的应用上有测试；浏览器从角色页入口走一遍向导（网络入口 + 地址叫醒）和一遍角色页，手机宽度、深浅色各截图一次，附在合并请求里。

## 7. 演示与文档（易）

- [ ] 7.1 `scripts/demo-bot.ts` 与 `bun run demo bot`（`--listen`、`--once`、`--ignore`；凭据只从文件读进内存；拒绝默认数据目录）；`demo env` 输出网络入口地址。
- [ ] 7.2 `docs/demo.md` 加"网络入口与叫醒"一节（命令块不带 `#` 说明，`rd`/`ag` 写法沿用）。
- [ ] 7.3 新增 `docs/private-network.md`（D5）。
- [ ] 7.3a `docs/roles.md` 写叫醒方式：只叫醒指给它的任务、`authorization` 引用的用法（以 Grok Bot routine 触发为例，地址与密钥用占位）、新写进密钥库的值不用重启即生效、写入时会拒绝带密钥的地址和命令。
- [ ] 7.4 按 D18 的表逐处改 `docs/roles.md`、`docs/hub-auth.md`（加"网络入口"一节，删远程令牌）、`docs/agent-access.md`；按旧说法再搜一遍。

**完成标准**：`demo-environment` 新增与修改的场景有测试（`demo bot` 拒绝默认数据目录、`demo env` 输出）；在一个新建的演示目录里照新一节完整做一遍，逐步记下实际看到的结果与文档对照，附在合并请求里。

## 8. 不开模型的端到端测试（难，倒数第二）

在临时数据目录里起真实中枢，用脚本 bot（MCP 开发包的 Streamable HTTP 客户端）经网络入口完成：

- [ ] 8.1 接入：建收通知角色（地址方式，接收端是测试里的本机端口）、签发凭据、按 `raindown role config --tool generic --network` 的说明连上。
- [ ] 8.2 试单：通过，"收到通知后来领"点亮。
- [ ] 8.3 通知后来领：派一张指给它的任务（另派一张没指定的，断言它不被叫醒）→ 接收端收到一次符合格式的通知 → bot 领取、交结果单 → 使用者签收。
- [ ] 8.4 通知了不来：`pickup_minutes: 1`，bot 不动（可注入时钟推进）→ 任务"等你安排"、收件箱一条；bot 随后来领成功、条目关闭。
- [ ] 8.5 命令方式：换成登记一条临时脚本，脚本以 `--once` 方式跑 bot，重复 8.3。
- [ ] 8.6 撤销：bot 在同一条 keep-alive 连接上撤销前后各调一次，后者 401。
- [ ] 8.7 跨项目：bot 拿另一个项目的任务编号调 `task_show`，与随机不存在的编号返回逐字相同。
- [ ] 8.8 重启：中枢重启后 bot 重连，历史（`task_show` 的 `history`）与重启前一致；最近叫醒记录为空、试单结果写明看不到。
- [ ] 8.9 等同：同一时刻同一角色本机会话与网络入口的工具清单和六个工具返回逐字节相同。

**完成标准**：一条命令跑完（`bun test` 里一个文件），不调用任何模型；每一步断言只用状态码、错误码、计数和布尔值；任何一步失败时输出不含凭据和响应正文。

## 9. 真实工具验收（难，最后）

只用项目级配置或命令行临时参数、临时数据目录（`RAINDOWN_HOME=$(mktemp -d)` 起中枢），不改任何全局配置，不读写 `~/raindown-home`。不动使用者的 Orca 配置（Orca bot 的两项未核实留到演示阶段由使用者和协调者一起确认）。

- [ ] 9.1 Claude Code（必过）：在临时项目目录里写入 `raindown role config --tool claude --network` 生成的 `.mcp.json` 与 `.claude/settings.json`，按生成的试用命令（`--strict-mcp-config`）跑试单提示词。预期：试单通过；记下用时、版本号。
- [ ] 9.2 Codex（必过）：按生成的试用命令（`--ephemeral --ignore-user-config` 加 `-c` 临时参数）跑试单提示词。预期同上。
- [ ] 9.3 Antigravity（可选）：经 ACP 在 `session/new` 传入网络方式配置跑试单；不行就记下原因。
- [ ] 9.4 命令方式叫醒实测一次：角色登记一条临时脚本，脚本在后台起 9.2 的 Codex 命令后立即返回；派一张指给它的任务。预期：Codex 被叫醒后来领、交结果单；最近记录一条成功。
- [ ] 9.5 地址方式叫醒实测一次：`bun run demo bot --listen` 作为接收端，登记时带 `authorization: secret://…`（临时数据目录里的密钥库），脚本 bot 校验收到的 Bearer；派一张指给它的任务。预期：bot 来领、交结果单。
- [ ] 9.6 三家客户端都不带 `Origin`（从中枢侧确认没有 403 `origin_not_allowed`）。
- [ ] 9.7 `docs/agent-access.md` 的"网络方式未实测"一节改为实测记录（版本、日期、结果）。

**证据**：每一项写进合并请求：命令（凭据位置用占位）、工具版本、开始与结束时间、试单结果页的能力列表、账本里相关事件的类型与序号；不贴凭据、不贴模型输出原文。
