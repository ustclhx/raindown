# Tasks

## 分工与依赖

每一节由一个人做、开一个合并请求。"难"的节由主管亲自验收（读 diff、自己跑测试、按完成标准逐条核对）；"易"的节按完成标准核对即可。

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 1A | 定死数据结构和接口（纯类型与纯函数，不接线）：数据源文件、采样与收数据请求、探测设置与结果码、角色文件新字段与能力分类、自动化规则与判定登记表、限额与分组键、新事件载荷、★建议、★来源标记与返回格式、★权限规则 P1–P8 的判定函数、分诊与审查任务的合同形状、中枢取证检查器的登记与约定模式、指派检查函数、错误码（11 个）、17 个接口的清单条目与守卫表期望（九种调用方） | 难 | — |
| 1B | 账本与存储：11 种事件接进联合类型与校验（含审查自动结束的状态转换）、`task.created` 新字段（`readonly` 允许本人）、`task.accepted.evidence_ack`、三张投影与 `tasks` 四列、角色历史白名单；登记表的接入密钥记录种类与认证分支；守卫表第九列；数据区表与清除函数（不接定时）；建立 `automation-not-enabled.test.ts` | 难 | 1A |
| 2 | 数据源管理（文件写入、接口、命令行、操作）、接入密钥签发与撤销、收数据口、查数据、来源不能伪造 | 难 | 1B |
| 3 | 固定地址读取器、再探一次、监测状态与中断、配置核对（30 秒）、`probe:` 与 `data:purge` 接进调度器、启动前清除与停机取消、备份剔除数据区；**中枢取证**（D22：结果单入账后探一次、再查一次、停机补查、签收的确认与 `evidence_not_passed`、命令行）；实测本机断网错误码 | 难 | 1B（与 2 并行开发，2 先合并） |
| 5 | 来源标记的计算与传递、领取规则 P2–P4（含试单豁免）、本人手建只读任务、四处指派检查（建任务、重试、换手转给；批准建议那处由 6 调用）、返回给 agent 的分字段清洗包裹（含外部数据源的对象名与字段名）、任务说明"观察"一节与只读提示 | 难 | 1B |
| 4 | 自动化规则求值：越线与恢复（整批最后状态、按收到先后、迟到不参与、恢复对称）、去重与复发、每日上限、每天 50 次翻转上限、只触发一跳、定时规则、自动化任务叫醒主人、规则写入检查（目标字节数、外部数据源不许 `{subject}`、16 KiB 报错、审查约定不能带中枢取证）；`init` 写 `triage.yaml`、`review.yaml`；反转"还没打开"的数据规则部分；实测读角色文件的开销 | 难 | 2、3、5 |
| 6 | 建议：`task_propose` 新语义、主管旧工具改名 `supervisor_task_propose`、五个接口、指纹批准（含"只读"勾选与指派检查）、收件箱条目、策略识别 | 难 | 1B、5（与 4 并行开发，4 先合并） |
| 7 | 交付后自动审查：触发、一跳、重交、**审查任务交了就由中枢结束**、审查不改变原任务；反转"还没打开"的审查部分 | 难 | 4、6 |
| 8 | 日报：纯函数、`report:daily` 取代 `inbox:digest`、只在有事时进收件箱、命令行与接口 | 难 | 3、4 |
| 9A | 网页：导航改为四项（项目、看板、需要我的、角色）与"新建任务"按钮、项目列表、项目页、数据源页、日报页 | 易 | 8 |
| 9B | 网页：角色页（能力、能读外部内容、自动化区）、建议页、看板"等你"里的建议卡片（三种排列）、新建任务页"只读"、任务页与看板的标记、任务页的中枢取证与签收确认 | 易 | 7、8（与 9A 并行，9A 先合并） |
| 10 | 演示与文档：演示靶子、演示数据源与角色、演示 bot 处理只读任务、`demo env`、`docs/*` | 易（文档）/ 难（演示靶子的目录检查） | 9A、9B |
| 11 | 不开模型的端到端测试（假时钟），逐条覆盖七项验收 | 难 | 1A–10 |
| 12 | 演示环境手工验收（临时数据目录） | 难（主管亲自核对证据） | 11 |

**合并顺序**（design D21）：1A → 1B → 2 → 3 → 5 → 4 → 6 → 7 → 8 → 9A → 9B → 10 → 11 → 12。1B 合并后 2、3、5、6 可以并行开发，按这个次序合并；9A、9B 可以并行开发。后合并的一方负责在新主分支上解决冲突并重跑全部检查。

**中间版本**（每节合并时有断言证明）：
- 1A 合并后：角色文件、数据源文件的模式认识新字段，手改的文件能被读取和诊断；能力分类表、判定登记表、P1–P8 判定函数可被调用；没有新接口挂载，没有定时，规则不会触发。网页和命令行还不能写新字段（`role add/edit` 的新选项在第 4 节开放，`source` 命令在第 2 节开放）。
- 1B 合并后：账本认识新事件，只有测试夹具能写；数据区表存在但没有写入路径；登记表认识接入密钥记录，但没有签发入口。
- 2、3、5 合并后：数据能进来、能被探测，交付的中枢取证可用，本人能建只读任务，领取与指派规则已生效；**规则求值没有接线**。
- **"还没打开"的断言**放在 `hub/test/automation-not-enabled.test.ts`，1B 建立，之后的节只在有新断言时追加、不放宽，不改别人写的段落：
  - 1B 起：用测试夹具写一个带 `automation`（连续失败 1 次 → 分诊）的角色文件和一个数据源，经生产路径（第 2 节合并后改为真实的 `POST /v1/data/:source`；1B 时直接调用数据区写入函数）写入一条 `fail`，断言账本里没有 `observation.*`、`automation.fired`，任务数不变；正向对照：直接调用 1A 的判定函数，结果是"越线"。
  - 3 起追加：推进假时钟跨过一次探测，断言同样没有观察事件和新任务。
  - 7 前追加"审查不触发"：一个 `general` 约定的结果单经真实接口交上来，有 `when: delivered` 规则的角色存在，断言没有新任务；用测试夹具写的、带 `automation.open = review` 的 `verifying` 任务交结果单，断言没有 `task.auto_closed`（7 才接线）。
- 4 合并时把"数据规则"那一段反转为"已打开"（越线恰好一张、一条 `observation.crossed{outcome: opened}`）；7 合并时把"审查"那一段反转（恰好一张审查任务；审查任务交了恰好一条 `task.auto_closed`）。按路径分开写，提交说明写明反转。
- 8 合并之前，收件箱的每日摘要还是旧行为；8 合并时改写相关断言并在提交说明逐条写明。

**每节合并的条件**：`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；改了模式就在本节 `bun run schemas:gen` 并提交；在仓库根目录 `gitleaks dir --no-banner --redact packages docs scripts` 无发现；开合并请求后看自动检查，失败先修。现有测试不删、不放宽断言；行为按本变更有意改变时（每日摘要、主管工具改名）允许改写，提交说明逐条写明。所有测试用临时目录与临时 `RAINDOWN_HOME`，不读写 `~/raindown-home`、`~/flow-home`，不碰 `~/Library/LaunchAgents` 与任何工具的全局配置。角色标识样例用合法的 `aa`、`bb`、`triage-bot` 等。

### 共改文件、收口人与接缝

下表是唯一依据，各节不自行判断。"收口"指这一节合并后，后面的节只能按"接缝"一列说的方式再改。

| 文件 | 改它的节（按合并先后） | 接缝 |
|---|---|---|
| `core/src/principals/types.ts`（能力表、能力分类）、`core/src/provenance/`、`core/src/suggestions/`（★共用） | 1A 建立 → 5（`provenance/` 的实现）→ 6（`suggestions/` 的实现） | 1A 定死类型与函数签名；5、6 只填实现，不改导出的类型；下一个变更只在联合类型和表里**加成员** |
| `core/src/principals/{load,write}.ts` | 1A（模式）→ 4（`role add/edit` 选项要用的编辑函数 `applyAutomationEdit`） | 2、3、5、6 只调用 |
| `core/src/sources/` | 1A（模式、纯函数 `sourceStatus`）→ 2（`write.ts`）→ 3（探测设置的读取） | |
| `core/src/automation/` | 1A（规则模式、判定登记表 `checks.ts`、限额与分组键函数）→ 4（求值） | 7 只加审查规则的调用，不改判定登记表 |
| `core/src/ledger/{events,task,protocol}.ts` | 1A（载荷类型、错误码、接口条目）→ 1B（接进联合类型与校验、状态转换）→ 3（签收请求的 `evidence_ack`、再查一次的响应）→ 5（建任务请求的 `readonly`）→ 6（主管工具改名的协议名） | 每个后合者在新主分支上 `bun run schemas:gen`；外部请求模式任何一节都不加中枢计算的字段 |
| `schemas/`（生成物）、`docs/hub-auth.md` 生成表 | 跟随上一行 | 只由生成命令改 |
| `hub/src/ledger/{schema,apply,store}.ts` | 1B 独占 | 之后只调用 1B 提供的写入口；4 需要而 1B 没提供的入口，由 4 在本文件里加并在合并请求写明 |
| `hub/src/server/{tokens,auth}.ts` | 1B 独占（接入密钥记录与认证分支） | 2 只调用签发与撤销函数 |
| `hub/test/{guard-table.ts,guard-harness.ts,role-visibility-guard.test.ts}`、`scripts/docs-hub-auth.test.ts` | 1A（期望数据加第九列与 17 行）→ 1B（第九列接进测试工具）→ 2、3、6、8（各自接口挂载时把对应行从"未挂载"改为实际请求） | 期望是 1A 定下的共享数据；后面的节只能把本节接口的行从"未挂载"改成实测，不改别的行 |
| `hub/src/app.ts` | 2 → 3 → 6 → 8（各自挂本节接口） | 只加挂载，不改已有挂载顺序 |
| `hub/src/data/` | 1B（表与清除函数）→ 2（收数据口、查数据）→ 3（读时过滤接进状态） | |
| `hub/src/probe/`、叫醒与读取器共用的传输函数 | 3 独占 | 抽共用传输函数时叫醒的现有测试必须原样通过 |
| `hub/src/server/{run,maintenance}.ts` | 3（启动前清除、停机取消、备份剔除、配置核对）→ 4（规则核对接入同一个核对函数）→ 8（`report:daily` 登记） | 4、8 只往 3 建立的核对函数和登记列表里加项 |
| `hub/src/scheduler/index.ts` | 不改机制；3、4、8 只调用 `setInternalRules` | 任何一节都不加第二个计时机制 |
| `hub/src/delivery/service.ts`、`core/src/principals/brief.ts`、`core/src/principals/role-events.ts` | 3（交结果后的取证订阅、签收的确认）→ 5（领取与指派规则、本人只读、来源标记、任务说明）→ 4（自动化任务建单与叫醒计划写入点）→ 7（审查任务建单与自动结束） | 4、7 用 5 提供的建单辅助函数与指派检查，不改领取规则；7 的自动结束只在交结果的同一写批次里追加事件，不改 3 的取证订阅 |
| `core/src/deliverables/{schema,checkers}.ts`、`core/src/init.ts` | 1A（中枢取证检查器的模式）→ 3（执行）→ 4（`triage.yaml`、`review.yaml`）→ 10（`demo-fix.yaml` 只在演示初始化里） | |
| `hub/src/automation/` | 4 建立 → 7（审查触发） | |
| `core/src/ops/supervisor.ts`、`hub/src/supervisor-tools/*`、`node/src/claude-sdk.ts`、`core/src/role-templates.ts`、`docs/supervisor.md` | 6 独占（改名） | |
| `core/src/inbox/schema.ts`、`hub/src/inbox/{reactor,pusher}.ts` | 6（来源 `suggestion`、关闭原因）→ 4 之后的 `automation` 来源由 4 加 → 8（摘要换成日报） | 4 先合并时 4 加 `automation`，6 接续加 `suggestion`；8 只改 `pusher.ts` 的摘要部分 |
| `core/src/policy/actions.ts`、`cli/test/user-only-guard.test.ts`、`cli/test/mcp-parity.test.ts` | 2（`source.manage`、`data.put`）→ 6（`suggestion.decide`）→ 8（`report show` 只读） | 只加条目 |
| `hub/src/ui/*`、`hub/test/web-wording.ts`、`hub/test/ui-board.test.ts` | 9A → 9B | 9A 收口导航（四项、"新建任务"按钮）与项目、数据源、日报页，并改写 `ui-board.test.ts`"三个页面都有看板、需要我的、新建任务"那组断言；9B 只加角色页、建议页、新建任务页"只读"、任务页与看板（含"等你"里的建议卡片） |
| `scripts/demo*.ts`、`docs/*`（非生成区） | 10 独占 | 2–8 的合并请求只在 `docs/` 改本节新增的命令说明，不改演示脚本 |
| `hub/test/automation-not-enabled.test.ts` | 1B 建立 → 3 追加 → 4 反转数据段 → 7 前追加并在 7 反转审查段 | 只追加不放宽 |

### 三类反复出现的问题，每节都要先防住

- **页面或文档说的与实际不符**：文档里的配置字段、命令、错误码和数字（接口数 78、按范围放行 15、九种调用方、11 种新事件、11 个新错误码、保留期 2–90 天、探测间隔可选值、每日上限 1–20、每角色最多 20 条待批建议、任务说明 8 KB、原文 1024/4096 字节）由守卫从代码生成或逐字比较；网页说法在真实挂载的应用上断言，9A、9B、10 在浏览器里从入口点进去走一遍，手机宽度和深浅色各看一次。改了说法后按旧说法搜一遍（"八种调用方""61 个接口""每日摘要""每天 08:30 推送摘要""`task_propose` 是主管的""只有建交付任务一项能力""本期只有""一律等使用者签收""只有试单主任务能不经签收完成""只登记两种检查器""只有写入者 hub 能带"、导航里的"新建任务"）。给人照抄的命令，写进文档之前在临时目录里实际跑一遍。
- **目标坏了断言照样通过**：每个"被拒""不出现""不变""零次"的断言都有正向对照（同一个夹具改一处就会出现）；固定先验状态、断言集合非空、断言预期的键存在；用可观察的完成点（假时钟推进后等事件序号或回执），不用固定睡眠；"逐字相同"先断言两边非空并另断言期望值；计数为零的断言同时断言计数器被调用过（例："0 次模型调用"同时断言假的模型客户端已安装、正向对照里被调用过）；守卫类测试带一个故意违规的夹具证明它会失败；去重测试设计成"不去重就一定失败"（例：100 次失败里至少有一次跨重启、至少有两个对象）。
- **失败的测试把凭据或响应原文打进公开日志**：断言只比较状态码、错误码、布尔值、计数和标识；采样原文、探测响应、接入密钥明文一律不作为 `expect` 的实际值，需要比较时先在测试里算摘要或布尔值再断言；失败分支用故意改坏的夹具在子进程里跑一次，捕获全部输出（含异常栈），检查没有随机凭据、采样标记串和探测响应体；凭据样例和像密钥的样例运行时拼接，不写整段字面量。截图只留本机。

## 1A. 定死数据结构和接口（难）

本节只写类型、模式、纯函数和数据表，不挂接口、不接定时、不写账本。★ 标记的三项与下一个变更 `add-reviewed-knowledge` 共用，另在 1A.10 单独验收。

- [ ] 1A.1 数据源文件模式 `core/src/sources/schema.ts`（D2 全部字段与互斥规则、标识规则与保留名、16 KiB 渲染后上限）与读取函数（报告文件与字段）。验证：模式单元测试逐字段的合法、非法、边界（保留期 1/2/90/91、探测间隔 7 被拒、`probe` 与 `writers` 并存被拒、外部数据源带 `probe` 被拒）。
- [ ] 1A.2 采样与收数据请求模式（D3，含拒收的来源类字段名清单）、探测结果码枚举与分类表（D6）、`sourceStatus` 纯函数（D7）。验证：`sourceStatus` 的逐行用例覆盖四种状态与 2.5 倍边界（恰好 2.5 倍不算中断、多 1 毫秒算）。
- [ ] 1A.3 角色文件加 `reads_external`、三项能力、`automation`（≤8 条）；能力分类表 `CAPABILITY_CLASS`（类型上要求每项能力都有类别）；`ROLE_SESSION_SUMMARIES` 加四个工具的写死说明。验证：P1、P8 的单文件规则在模式里拒绝（`invalid_role`）；类型负例夹具证明漏写类别时类型检查失败；普通角色工具清单仍是六个。
- [ ] 1A.4 自动化规则模式与判定登记表 `core/src/automation/checks.ts`（D9 的三种组合、`consecutive_failures`、`threshold`、`deliverable_is`、`always`；没有表达式）；分组键函数与每日上限键函数（D9）；越线与恢复判定纯函数（D10 状态键、中断清零、时间缺口）。验证：判定函数逐行用例；写表达式字符串的规则被模式拒绝。
- [ ] 1A.5 ★ 来源标记 `core/src/provenance/`：类型（`via` 联合，最多 8 项与 `more`）、`deriveProvenance` 的签名与 D12 推导表的用例（实现由第 5 节完成，本节测试标 `todo` 的不算；本节只交类型与推导表数据）、`fence.ts` 的签名与常量（清洗类别、1024/4096 字节、`RD-` 加 16 位十六进制）。验证：类型测试；推导表是可被第 5 节测试逐行读取的纯数据。
- [ ] 1A.6 ★ 建议 `core/src/suggestions/`：编号、`suggestion.*` 载荷（内容部分为以 `kind` 区分的联合，当前只有 `task`）、指纹函数签名（按 `kind` 分派）、每角色每项目 20 条上限常量。验证：未知 `kind` 被模式拒绝；类型负例夹具证明给联合加成员而不加指纹分派时类型检查失败。
- [ ] 1A.7 ★ 权限：P1–P8 的判定函数 `core/src/principals/permits.ts`（输入为角色文件、数据源文件、任务投影的最小字段；输出错误码），P2–P4 的取码顺序。验证：逐行用例覆盖 D11 表的每一格及三条同时不满足时取 `external_task`。
- [ ] 1A.8 新事件载荷类型（11 种，D17 表）与 `task.created` 新字段类型（D14）、`task.submitted.provenance`、`task.accepted.evidence_ack`；中枢取证检查器 `hub_probe{ source }` 加进检查器登记表与约定模式（不接受地址等其他参数）；指派检查函数 `checkAssignee`（D11，纯函数）；分诊与审查任务的合同形状构造函数（目标占位填充、`context`）。验证：构造函数用例；占位 `{source}{subject}{task}` 之外的花括号原样保留。
- [ ] 1A.9 错误码（D17 的 11 个）进 `protocol.ts`；17 个接口的 `ENDPOINTS` 条目（`role`、`userOnly`、`response`）先登记为"未挂载"；守卫表期望数据 `hub/test/guard-table.ts` 加第九列"接入密钥"与 17 行（D17 表），`scripts/docs-hub-auth.test.ts` 能解析。验证：`bun run schemas:gen` 后 `docs/hub-auth.md` 表出现 78 行、九列；守卫测试对"未挂载"的行断言路由不存在。
- [ ] 1A.10 ★ 共用三项的验收：在合并请求里列出 `core/src/principals/types.ts` 能力表、`core/src/provenance/`、`core/src/suggestions/` 的全部导出，标明"下一个变更只加成员"的位置（`via` 联合、`kind` 联合、能力表、指纹分派）；`core/test/shared-contracts.test.ts` 对这三处导出做快照（快照里只有名字与形状，不含样例值），以后改已有成员会让快照失败、报错写明"这是与下一个变更共用的结构，只能加成员"。

**完成标准**：`role-identity`"能力分类""能读外部内容的角色不能动手"（模式层）、`automation-rules`"规则的三句话"中"写了一个表达式""有建任务能力的角色写规则"、`suggestions`"与知识差异共用的部分"有测试；没有新挂载的路由（守卫测试的路由对比通过）；1A.10 的快照测试带一个故意改坏的夹具证明会失败。

## 1B. 账本、登记表与数据区（难）

- [ ] 1B.1 11 种事件接进 `eventPayloads`、作用域表与写入者限定；账本校验只按账本与投影（D17 校验列）；`task.auto_closed` 接进交付任务的状态转换（`verifying → done`，只对带 `automation.open = review` 的任务）；`task.created` 新字段的写入者约束（`readonly` 为 `hub` 或 `user`，`automation`、`review_of`、`provenance` 只有 `hub`，`suggestion` 只有 `user` 且同批有 `suggestion.approved`）；`task.accepted.evidence_ack` 与最新取证状态一致；`wake_plan` 校验放宽一处（写入者 `hub` 且带 `automation`）。验证：`task-ledger`"不合规的观察事件""请求夹带自动化字段""签收的取证确认与事实不符""普通任务不能自动结束""自动化开的任务带叫醒计划"有测试。
- [ ] 1B.2 投影 `monitor_states`、`suggestions`、`daily_reports` 与 `tasks` 四列 `readonly`、`automation_group`、`external`、`evidence`（补列清单）；`ledger-property` 生成器产生非空的新事件样本，两轮重放比较。验证：`task-ledger`"重建"有测试；旧账本（没有任何新事件）启动与重建回归。
- [ ] 1B.3 角色历史白名单加 `task.observed`（只留种类与时间），`task.created` 角色视图加 `readonly`、不加其他新字段。验证：角色读历史的测试断言键集合逐项相等（不是"包含"）。
- [ ] 1B.4 登记表接入密钥记录：可选 `source: { id }`、身份 `key:<编号>` 加进保留身份、明文前缀加进高置信遮蔽规则；`hubAuth` 认出 `key` 身份后只放行 `data-put` 且路径标识等于绑定的数据源；不接受查询参数、请求体、Cookie 里的密钥。本节只提供签发与撤销函数，入口在第 2 节。验证：认证单元测试；遮蔽规则用运行时拼出的样例。
- [ ] 1B.5 守卫测试工具接入第九种调用方，现有 61 行的"接入密钥"格全部实际发请求，期望 403 `forbidden`，`POST /v1/mcp`、`GET /v1/mcp` 两行同样；被拒格子操作调用次数为 0。验证：`role-visibility`"接入密钥一列"中除 `data-put` 外的部分有测试；带一个"表里漏写第九格"的夹具证明守卫失败、报错写明"需要写明九种调用方的结果"。
- [ ] 1B.6 数据区表 `samples`（D5）建在中枢数据库，不进 `PROJECTION_TABLES`；写入函数、按数据源读（带读时过滤）、清除函数（过期、超量、`secure_delete`、`wal_checkpoint(TRUNCATE)`），不接定时、不接接口。验证：重建投影前后 `samples` 行数不变；清除后在数据库文件和 `-wal` 文件的字节里找不到运行时生成的标记串（正向对照：清除前能找到）。
- [ ] 1B.7 建立 `hub/test/automation-not-enabled.test.ts`（见"中间版本"）。

**完成标准**：`data-sources`"重建投影"、`task-ledger` 三条新增要求有测试；`bun run schemas:gen` 后提交；守卫测试通过且第九列每格都实际发了请求（测试工具里断言发出的请求数等于格子数）。

## 2. 数据源管理与收数据口（难）

- [ ] 2.1 `core/src/sources/write.ts`：按 `principals/write.ts` 的写法（排他写或改名、`config/` 提交、失败恢复、写锁）；跨文件检查（D2）；删除先撤密钥再删文件；`source_in_use` 列出引用的规则。验证：`data-sources`"建一个探测数据源""外部数据源配了不能读外部内容的写入者""删除被规则引用的数据源""删除数据源"有测试；写失败时原文件与 `config/` 提交都不变。
- [ ] 2.2 操作 `source_list/show/add/edit/remove`、`source_key_issue/revoke`（本人专用的加 `userOnly`、进 `user-only-guard.test.ts`）；接口挂载；命令行 `raindown source ...` 与 `COMMAND_GROUP_HELP` 的 `source` 组；策略识别 `source.manage`。验证：守卫表这几行改为实测；`policy-engine`"数据源、建议与收数据的命令识别"中 `source` 与 `data put` 部分有测试。
- [ ] 2.3 接入密钥签发与撤销：唯一入口 `POST /v1/sources/:id/keys`，明文只在一次性结果里出现，落盘 0600；撤销先在内存生效。验证：`data-sources`"用密钥读任务""撤销后推送"有测试；密钥文件权限断言。
- [ ] 2.4 收数据口 `POST /v1/data/:source`（三种写入身份、整批原子、256 KiB、角色看不到的返回与不存在相同、`source_not_writable`）；操作 `data_put`（角色工具按能力列出）与 `raindown data put`（JSON Lines 与单条两种写法）。验证：`data-sources`"本人用命令行推一条""一批里有一条不合法""不在写入名单的角色"有测试。
- [ ] 2.5 来源不能伪造（D3 的四条，逐条一组测试，每组被拒时断言数据区行数与账本序号不变，成功时断言查询结果的来源由数据源文件决定）。验证：`data-sources`"伪装成内部来源""角色绕道写内部"有测试；另加一个"请求头声称内部"的组（200、结果仍为外部）。
- [ ] 2.6 查数据 `GET /v1/data/:source` 与操作 `data_query`、`raindown data query`：读时过滤、外部数据源只给能读外部内容的角色（P5），原文进 `data` 字段并按第 5 节的包裹函数输出（5 未合并时先调用 1A 的签名、本节测试只断言字段分离，包裹断言在第 5 节补）。验证：`data-sources`"不能读外部内容的角色查外部数据源"有测试（两次 404 返回体除请求编号外逐字相同，先断言两边非空）。
- [ ] 2.7 列数据源 `GET /v1/sources` 的角色范围。验证：`role-visibility`"不能读外部内容的角色查外部数据源"中列表部分有测试。

**完成标准**：`data-sources` 除"数据只用这一次"中依赖定时的场景、"原文被包住"外全部有测试；`role-visibility`"新接口的格子"中本节 9 个接口改为实测；`automation-not-enabled.test.ts` 的 1B 段改用真实收数据口后仍通过。

## 3. 读取器、监测中断与内置定时（难）

- [ ] 3.1 把叫醒与读取器共用的传输部分抽到一处（直连、新建 `Agent`、URL 解析一次、鉴权取值）；叫醒现有测试原样通过。验证：`bun test packages/hub/test` 中叫醒相关测试零改动通过。
- [ ] 3.2 读取器 `hub/src/probe/`（D6 全表）：`GET`、固定请求头、不跟随跳转、64 KiB 上限边读边计数、不解压、10 秒总超时、不重试、结果分类；采样写入者 `hub`，不存响应头与内容。验证：`address-probe`"设了代理环境变量""对方跳转""超大响应""压缩的响应""密钥缺失"有测试，用本机临时服务器；超大响应断言读到的字节数不超过 64 KiB 加一个块。
- [ ] 3.3 `local_network` 实测：在本机断开网络（关闭 Wi-Fi 与有线）后对一个域名和一个外网数字地址各探一次，记下实际错误码，写进合并请求；与 D6 推测的三个码不同时按实测改分类表，不改规则。验证：`address-probe`"本机断网"用注入错误码的测试覆盖实测到的码；合并请求附实测记录（只写错误码和系统版本）。
- [ ] 3.4 没有能指定地址的入口：守卫或测试遍历全部接口与操作的输入模式，断言没有任何字段能成为读取器的地址。验证：`address-probe`"没有能指定地址的入口"有测试，带一个"给某个操作加 `url` 字段并传给读取器"的故意违规夹具证明会失败。
- [ ] 3.5 再探一次 `POST /v1/sources/:id/probe`、`raindown source probe`、`probe_not_configured`。验证：`address-probe`"改完地址立刻验证"有测试；守卫表这一行改为实测。
- [ ] 3.6 配置核对函数（启动时、官方写入后、每 30 秒）：数据源文件变化时重新登记 `probe:` 内部规则，没有变化不重登记；`every.ts` 只加这一个 30 秒扫描。验证：`scheduler`"手改探测间隔""只有一个调度器"有测试（后者的守卫按文件搜新增的 `setInterval`、`setTimeout` 调用，以现有调用为欠账名单，只许减少）。
- [ ] 3.7 `data:purge` 每小时、启动时在监听之前清一次、停机取消在途探测且不写结果、备份副本清空数据区再 `VACUUM`。验证：`hub-daemon`"停机期间过期""停机时探测在路上"、`data-sources`"到了保留期""中枢停着时到期""超过最多条数"有测试。
- [ ] 3.8 监测状态接进数据源列表与详情的返回；中断原因（中枢没在运行由 `hub.started` 与上一条事件推得、密钥缺失、本机断网、没收到推送）。验证：`monitoring`"中枢停了两小时""推送方不推了"有测试。
- [ ] 3.9 `automation-not-enabled.test.ts` 追加探测段。
- [ ] 3.10 中枢取证（D22）：建任务时检查取证数据源（同项目、内部、带探测，否则 `invalid_deliverable`）；交结果后的延后订阅调读取器探一次并写 `task.evidence_checked`（网络请求不在写事务里，回执不等探测）；取证不写数据区、不改监测状态、不触发规则；数据源读不到记 `source_unavailable`。验证：`deliverable-spec`"中枢取证指向外部数据源""约定里写地址"、`delivery-tasks`"回执不等探测"有测试；"不写数据区"断言探测前后 `samples` 行数不变，正向对照是同一靶子的计划探测会多一行。
- [ ] 3.11 再查一次 `POST /v1/tasks/:id/evidence`、操作 `task_evidence_recheck`（本人专用）、`raindown task evidence`、每份结果单 20 次上限；守卫表这一行改为实测；策略识别。验证：`delivery-tasks`"再查一次后通过"、`policy-engine` 中 `task evidence` 部分有测试。
- [ ] 3.12 签收的确认：`task_accept` 加 `evidence_ack`、命令行 `--accept-unverified`、`evidence_not_passed`；没有取证检查器的任务带它 400。验证：`delivery-tasks`"交付方说已恢复，中枢查的没通过"有测试（靶子 503、结果单写"已恢复"），不带确认的签收断言账本序号不变，带确认的断言 `evidence_ack.outcome` 为 fail。
- [ ] 3.13 停机补查：启动后对仍在 `verifying`、这份结果单没有取证结果的任务各查一次；已签收或退回的不查。验证：`delivery-tasks`"停机后补查"有测试，并有"再重启不再补查"的计数断言。

**完成标准**：`address-probe`、`monitoring`"监测状态"、`hub-daemon`、`scheduler` 的场景与 `delivery-tasks`"中枢取证""取证没通过时签收要另外确认"全部有测试；探测测试的临时服务器在每个测试结束后关闭（断言端口释放）；探测响应体只以"是否命中"和字节数出现在断言里。

## 5. 来源标记与领取规则（难）

- [ ] 5.1 `deriveProvenance` 实现（D12 推导表逐行）；`tasks.external` 由 `task.created` 与之后的 `task.submitted` 算出；结果单的标记由中枢算、请求夹带被拒。验证：`provenance`"外部数据源引出的分诊""请求里夹带标记""换人"、`delivery-tasks`"夹带来源标记"有测试。
- [ ] 5.2 `fence.ts`：分字段、去掉 `Cf`/`Co`/`Cc`（保留换行与制表）、NFC、按完整字符截断并标 `truncated`、每次响应新标记、撞上重生成、不能读外部内容的角色看到 `withheld`。验证：`provenance`"原文里藏了指令和不可见字符""标记猜中""普通角色看带标记的任务"、`data-sources`"原文被包住"有测试；"标记猜中"用可注入的随机源构造。
- [ ] 5.3 领取规则 P2–P4 接进 `task_claim`；试单豁免 P3；取码顺序。验证：`delivery-tasks`"能建任务的角色领只读任务""能读外部内容的角色领普通任务""普通角色领含外部内容的任务""能读外部内容的角色跑试单"有测试，每个被拒用例断言账本序号不变，并有同一张任务被合格身份领走的正向对照。
- [ ] 5.6 本人手建只读任务：`task_create` 加 `readonly`（只有本人；角色带它 403 `user_only`）、命令行 `--readonly`；建任务、重试、换手转给三处调用 `checkAssignee`（批准建议那处在 6.4）。验证：`delivery-tasks`"本人建只读任务""角色建任务带只读""四处指派一致"（除批准建议外的三处）有测试。
- [ ] 5.7 外部数据源的对象名与字段名按原文处理：D12 列出的 ①–⑪ 处逐处一组测试（给 agent 的进 `data` 并包住；给人的标"来自外部"）。验证：`provenance`"对象名写成一句指令"有测试；带一个"把对象名放回可信字段"的改坏夹具证明测试会失败。
- [ ] 5.4 任务说明（`brief.ts`）加"观察"一节（最近 10 条、仍在保留期内的原文进 `data`、过期写"原始数据已按保留期清除"）与写死的只读提示；8 KB 预算（`data` 超出时整段省略标 `omitted`）。验证：`automation-rules`"分诊任务的样子"中说明部分有测试；构造原文超预算的夹具断言总长不超过 8192 字节。
- [ ] 5.5 为第 4、7 节提供建单辅助函数（中枢写入、带 `readonly`、`automation`、`provenance`、`review_of`），本节只用测试夹具调用。

**完成标准**：`provenance` 全部场景、`delivery-tasks` 两条新增要求有测试；`fence.ts` 的输出在 `task_show`、`task_claim`、`data_query`、`task_list` 四处都被调用（测试逐处断言 `data` 字段存在且原文被包住）。

## 4. 自动化规则、去重与分诊（难）

- [ ] 4.1 `role add/edit` 的 `--automation-file`、`--automation-clear`、`--reads-external`、`--no-reads-external`、新能力；角色接口请求体加字段；跨文件检查（规则引用的数据源存在且在主人范围内、外部数据源要求主人能读外部内容）。验证：`role-identity`"新字段写进角色文件""能读外部内容的角色加'建任务'""写了规则的角色加'建任务'"、`automation-rules`"写一条分诊规则"有测试。
- [ ] 4.2 数据规则求值：收数据口写入后、探测写入后同步求值（角色写入的采样不求值）；一个写事务里"读状态、判定、写事件"；越线开任务或挂到已开的任务、恢复加观察、复发规则、每日上限与 `limit_reached`、`misconfigured`；自动化任务的 `wake_plan`。验证：`automation-rules`"重复 100 次只有 1 张，跨一次重启""恢复""同时到达""恢复后又坏了""一条规则管几个对象""抖动的数据源""手改出配置不当的规则"、`role-wake`"自动化开的任务"有测试。
- [ ] 4.3 定时规则：`auto:` 内部规则接进第 3 节的核对函数；错过补最近一次并计入上限。验证：`automation-rules`"每天早上的汇总任务"有测试。
- [ ] 4.4 一跳与不响应自己：自动化任务的结果单、自动化任务里写入的采样都不触发规则。验证：`automation-rules`"分诊的产物"有测试。
- [ ] 4.5 收件箱来源 `automation`（每角色每规则每天一条）。验证：`inbox`"规则到了上限"有测试。
- [ ] 4.6 `raindown init` 与演示初始化写 `triage.yaml`、`review.yaml`；缺失时写规则报 `unknown_deliverable`。验证：`init` 测试断言两份文件存在且能被约定模式读取。
- [ ] 4.7 实测每批写入读全部角色文件的开销（每秒 10 批、20 个角色文件），超过 50 毫秒才加按目录修改时间的缓存；结论写进合并请求。
- [ ] 4.8 反转 `automation-not-enabled.test.ts` 的数据段。
- [ ] 4.9 求值细节：整批写完后判一次、按收到的先后排序、`observed_at` 早于上次翻转的采样不参与、恢复要连续 n 条。验证：`automation-rules`"一批里先坏后好""迟到的旧失败""恢复"有测试，各带正向对照。
- [ ] 4.10 每条规则每天 50 次翻转上限与 `automation.fired{ trigger: data, outcome: observation_limit }`、冻结与次日继续、收件箱与日报的说明。验证：`automation-rules`"来回抖"有测试（假时钟跑满一天，断言恰好 50 次与 1 条上限事件）。
- [ ] 4.11 规则写入检查：目标按字节计、外部数据源不许 `{subject}`、16 KiB 报错带实际字节数、审查约定不能带中枢取证。验证：`automation-rules`"外部数据源的目标里写对象名""角色文件写满"有测试。

**完成标准**：`automation-rules` 除"正常的一天"（第 11 节）外全部有测试；"100 次只有 1 张"的测试里至少一次重启、至少两个对象，并有"去掉分组检查就失败"的改坏夹具；被拒和上限用例都断言没有多余的叫醒请求（测试接收端计数，正向对照里计数为 1）。

## 6. 建议与主管工具改名（难）

- [ ] 6.1 主管旧工具改名 `supervisor_task_propose`：`core/src/ops/supervisor.ts`、`core/src/role-templates.ts`、`hub/src/supervisor-tools/*`、`hub/src/supervisor/{report,observe}.ts`、`node/src/claude-sdk.ts`、`cli/src/commands/supervisor.ts`、`docs/{prd,executors,hub-auth,supervisor}.md`；事件名 `task_proposal.*` 不改。验证：`task-proposal`三个原场景加"旧名字不再给主管"有测试；按旧名 `task_propose` 搜一遍，只剩角色工具与本变更文档。
- [ ] 6.2 角色工具 `task_propose` 与 `POST /v1/suggestions`：范围、执行人、约定、`from_task` 看不见按不存在、`replaces`、疑似密钥拒绝、20 条上限、来源标记。验证：`suggestions`"分诊后提修法""出自看不到的任务""取代"有测试；上限用例在第 20、21 条边界。
- [ ] 6.3 列与看（本人含指纹、角色只看自己的、无指纹）。验证：`role-visibility`"别人的建议"有测试。
- [ ] 6.4 批准与驳回（本人专用；代交凭据、降级身份 `user_only`）：指纹重算、`suggestion_changed`、`suggestion_closed`、改执行人或约定按改后的值算、批准同批写建议事件与任务、批准表单的"只读"勾选、建出的任务用 `checkAssignee` 检查执行人、不带来源标记并记 `provenance_cleared`。验证：`suggestions`"执行人只能接只读任务"、`delivery-tasks`"四处指派一致"的批准建议部分、`suggestions`"人带的助手代批""执行人的范围变了""交付约定换了版本""批准时换了执行人"、`provenance`"批准摘标记"有测试。
- [ ] 6.5 收件箱来源 `suggestion`、条目 `sug.<编号>`、关闭原因；策略识别 `suggestion.decide`。验证：`inbox`"建议生成条目"、`policy-engine`"agent 代批建议"有测试。

**完成标准**：`suggestions` 全部场景有测试；守卫表建议五行改为实测；`suggestion_changed` 的测试先断言旧指纹确实与新指纹不同（防止两边都算错仍通过）。

## 7. 交付后自动审查（难）

- [ ] 7.1 订阅 `task.submitted`（提交之后、延后执行）；触发条件（D15）；分组含原任务；重交加 `resubmitted` 观察；审查任务结束后再交开新的。验证：`post-delivery-review`"角色交了结果单""本人交的、规则主人交的""退回后重交"有测试。
- [ ] 7.2 停机补开：启动时对停机期间提交、还没有审查分组的结果单补开（按上限）。验证：`post-delivery-review`"停机补开"有测试。
- [ ] 7.5 审查任务交了就结束：交结果单的同一写批次里追加 `task.auto_closed`（只对 `automation.open = review`）；提问、报卡住、报失败、领取到期、没人来领照现有规则落到使用者。验证：`post-delivery-review`"交了就结束""审查任务提问""分诊任务不自动结束"、`delivery-tasks`"审查任务不停在等你验收"、`role-onboarding`"交了结果单试单就结束"原有场景有测试；看板"等你"与收件箱条目数在审查交单前后相同，正向对照是分诊任务交单后"等你"多一张。
- [ ] 7.3 审查不改变原任务：账本层面断言**审查任务自动结束前后**原任务事件序列逐条不变、没有新的 `task.accepted`、`task.returned`、`merge_request.approved`；代码里没有"读审查结论再做动作"的路径（守卫：搜审查约定字段名在 `hub/src` 中只出现在显示代码）。验证：`post-delivery-review`"审查说可以""不等审查就签收""审查任务不会再触发审查""原任务带外部内容"有测试。
- [ ] 7.4 反转 `automation-not-enabled.test.ts` 的审查段。

**完成标准**：`post-delivery-review` 全部场景有测试；"审查说可以"的测试有正向对照（使用者签收原任务后确实出现 `task.accepted`），证明断言能看到这类事件；按"审查任务被签收""签收审查"搜一遍代码、文档、网页文字为零。

## 8. 日报（难）

- [ ] 8.1 纯函数 `buildDailyReport`（D16）与 `report.daily` 事件；中断分钟与原因（D7）；`attention` 条件。验证：`daily-report`"停机错过""数据过期后日报还在""有中断的一天"有测试。
- [ ] 8.2 `report:daily` 内部规则取代 `inbox:digest`；`attention` 为真才生成 `dig.<日期>` 并关闭写进去的 Digest 级条目；全部正常的一天零条目零推送。原摘要里的各段并入日报的"其他"。验证：`inbox`"全部正常的一天"、`daily-report`"全部正常"有测试；原摘要的测试按新行为改写，提交说明逐条写明。
- [ ] 8.3 `GET /v1/reports/daily`、`raindown report show [--date|--today]`。验证：`daily-report`"看今天到现在"有测试；守卫表这一行改为实测。

**完成标准**：`daily-report` 全部场景有测试；按"每日摘要""08:30 推送摘要"搜一遍代码、文档、网页文字，只剩改写后的说法。

## 9A. 网页：项目、数据源、日报（易）

- [ ] 9A.1 导航改为"项目、看板、需要我的、角色"四项，"新建任务"移到看板页头与项目页的按钮（项目页预选项目）；改写 `hub/test/ui-board.test.ts`"三个页面都有看板、需要我的、新建任务"那组断言（再按"新建任务"在 `hub/test` 搜一遍导航断言）；`/ui/projects`、`/ui/projects/<id>`、`/ui/sources/<id>`、`/ui/reports/<日期>`，面包屑；写表单沿用同源检查与会话 Cookie。验证：`task-board-web`"导航是四项""从导航进到数据源""监测中断的显示""被引用的数据源不能删"在真实挂载的应用上有测试；跨站提交被拒的测试覆盖每个新表单。
- [ ] 9A.2 数据源页的签发接入密钥用一次性结果页（同角色凭据）；上传 JSON Lines；"再探一次"。验证：结果页不缓存（响应头断言），刷新后不再显示明文。
- [ ] 9A.3 `hub/test/web-wording.ts` 加禁用词（`origin`、`subject`、`provenance`、`readonly`、`automation`、`fingerprint` 等），错误按错误码换成"发生了什么、接下来做什么"。验证：守卫带一个含禁用词的故意违规页面证明会失败。
- [ ] 9A.4 浏览器走查（Ego Lite，派给有浏览器的 worker 或自己做）：从首页点"项目"进到数据源页、日报页，看地址栏与标题，手机宽度与深浅色各看一次；截图只留本机。

**完成标准**：`task-board-web`"顶层导航""项目页与数据源页"、"日报页与建议页"中日报部分有测试；走查结论写进合并请求。

## 9B. 网页：角色页、建议页、任务页与看板（易）

- [ ] 9B.1 角色页：四项能力、"能读外部内容"开关（打开时"建任务"变灰并写原因）、自动化区（三句话各一个选择加参数、每天最多几张、固定限额说明、今天开了几张、配置问题）。验证：`task-board-web`"打开'能读外部内容'"有测试。
- [ ] 9B.2 建议页：内容、理由、涉及什么、来源提示、批准（改执行人或约定后重新取指纹）、驳回；内容变了的提示。验证：`task-board-web`"先改执行人范围再批"有测试。
- [ ] 9B.3 任务页与看板：只读、自动开出、观察、含外部内容折叠、审查一节与签收区提示（审查自动结束后写"审查已完成"）、链接回建议；中枢取证结果、"再查一次"、不是"通过"时签收区的确认勾选；看板三个小标。验证：`task-board-web`"被审查的任务""取证没通过的签收"有测试。
- [ ] 9B.5 看板"等你"里的待批建议卡片（清单、四列、按项目三种排列，项目筛选生效，批准后消失）。验证：`task-board-web`"待批的建议在等你里"有测试，三种排列各断言一次。
- [ ] 9B.6 新建任务页的"只读"勾选与指错执行人时的说明。验证：`task-board-web`"指给能读外部内容的角色没勾只读"有测试。
- [ ] 9B.4 界面文字请 Gemini 当顾问改一遍（给它页面的读者、要让人做成什么、现在的文字），按功能实际行为核实后采纳；浏览器走查同 9A.4。

**完成标准**：`task-board-web` 剩余场景有测试；可见文字守卫通过；走查结论写进合并请求。

## 10. 演示与文档（易；演示靶子的目录检查为难）

- [ ] 10.1 `bun run demo init` 建 D19 的数据源、角色、约定（含带中枢取证的 `demo-fix.yaml`）；`scripts/demo-target.ts` 与 `bun run demo target [ok|fail]`，沿用"拒绝默认数据目录"的判断。验证：`demo-environment`"靶子拒绝默认数据目录"有测试（直接指向与符号链接两种）。
- [ ] 10.2 `scripts/demo-bot.ts` 处理只读任务（按约定字段填固定文字交结果单；扮演 `triage-bot` 时提一条建议）；`bun run demo env` 输出靶子地址和推送命令示例（密钥位置用占位，不含明文）。验证：`demo-environment`"当场演示一次故障""当场演示取证没通过"在演示目录里用假时钟跑一遍的测试。
- [ ] 10.3 文档：新增 `docs/observations.md`（数据源、收数据、接入密钥、探测、监测中断、自动化规则三句话与固定限额、分诊、审查、建议、日报、能读外部内容）；改 `docs/roles.md`、`docs/hub-auth.md`、`docs/delivery-tasks.md`、`docs/demo.md`、`docs/private-network.md`（只转发 `/v1/data/<标识>`）、`docs/supervisor.md`。字段、命令、错误码、数字由守卫与代码比较（沿用现有文档守卫的做法）。给人照抄的命令先在临时目录跑一遍。验证：文档守卫通过；按旧说法清单（见"三类问题"）搜一遍为零。

**完成标准**：`demo-environment` 新增场景有测试；文档里的每条命令在临时目录跑过（合并请求列出跑过的命令，凭据位置用占位）。

## 11. 不开模型的端到端测试（难）

用 `scripts/observations-e2e-hub.ts`（照 `scripts/bot-access-e2e-hub.ts`：子进程中枢、假时钟、标准输入 `advance <毫秒> <标记>`）与本机临时靶子服务器。每个测试用临时 `RAINDOWN_HOME`；`PATH` 前面放一个目录，里面的 `claude`、`codex` 假程序被调用时写一个标记文件；另外对叫醒接收端、派工、主管唤醒各装计数器。"0 次模型调用"= 这些计数全为 0 且标记文件不存在；正向对照：同一套装置下派一张指给收通知角色的任务，计数为 1。

- [ ] 11.1 验收 1（288 次全部正常）：数据源 `site` 每 5 分钟探测、靶子一直回 200、`triage-bot` 有"连续失败 3 次 → 分诊"规则；从 D 日 00:00 推进到 D+1 日 08:30 之后。断言：D 日的采样恰好 288 条（00:00 那次算 D 日，24:00 那次算 D+1 日）；新任务 0、`observation.*` 0、`automation.fired` 0、模型调用 0、收件箱新条目 0、推送 0；`report.daily{date: D}` 恰好 1 条、`attention: false`，日报页写"昨天一切正常"。正向对照：同一装置下第二天让靶子回 503 三次，出现 1 张任务。
- [ ] 11.2 验收 2（同一故障 100 次 = 1 张，跨重启）：靶子回 503，推进 50 次探测；停掉中枢、再启动；再推进 50 次。断言：任务恰好 1 张、`observation.crossed{opened}` 1 条、`attached` 97 条、`task.observed` 97 条；重启前后 `monitor_states` 相同；叫醒接收端恰好 1 次。另一组两个对象（`subject` a、b）各坏一次，得到 2 张。
- [ ] 11.3 验收 3（伪造的内部来源改不了来源）：外部数据源 `feed` 的接入密钥分别发"请求体带 `origin: internal`"（400、零写入）、"请求头声称内部"（200、查询结果为外部）、"写内部数据源"（403、零写入）；由 `feed` 越线开出的分诊任务带来源标记，不能读外部内容的角色领它 403 `external_task`。
- [ ] 11.4 验收 4（审查意见不是验收也不是合并的批准、审查不触发审查、审查交了就结束）：角色交 `general` 结果单 → 1 张审查任务；审查交"没发现问题"，同一批里 `task.auto_closed`、审查任务 `done`、没有 `task.accepted`，看板"等你"与收件箱条目数不变；断言原任务事件序列在审查自动结束前后逐条不变、没有新的 `task.accepted`、`task.returned`、`merge_request.approved`；审查任务的结果单没有触发第二张审查（即使规则的约定名包含 `review`）。正向对照：使用者签收原任务后出现 `task.accepted`。
- [ ] 11.5 验收 5（外部阅读角色不能配写权限或密钥）：对 `reads_external: true` 的角色，经网页表单、命令行、接口三条路分别加 `task_create`，都是 `invalid_role`、文件与 `config/` 提交不变；手改文件后该角色每次调用 403 `role_unavailable`；给它的叫醒配置里的密钥引用不会成为它能读到的东西（角色读自己的任何接口都不含 `authorization`）；作为内部数据源的写入者被拒。
- [ ] 11.6 验收 6（数据到保留期被清、账本与知识库无原文）：保留 2 天的数据源写入含运行时生成标记串的采样；断言账本全部事件、`brain/`、`raw/`、中枢日志里找不到标记串；推进到 2 天加 1 小时后，`data_query` 查不到，数据库文件和 `-wal` 文件的字节里找不到；停机跨过到期再启动，监听前已清（启动后第一个请求就查不到）；备份副本数据区为空。正向对照：到期前数据库文件里能找到标记串。
- [ ] 11.7 验收 7（监测自己中断显示"监测中断"、不开"对方挂了"的任务）：三组——中枢停机 2 小时（靶子同时回 503）、密钥缺失、推送类超过 2.5 倍没收到。断言：数据源状态"监测中断"并写原因；没有越线事件、没有新任务、没有叫醒；第二天日报 `attention: true`、写明中断分钟与原因，收件箱 1 条日报条目。另一组"失败、中断、失败、失败"不越线（中断清零）。
- [ ] 11.9 补充 A（审查任务的其他结局）：审查任务提问 → 收件箱等你回答的条目；报失败 → 使用者重试后再交，自动结束；领取到期 → "等你安排"。
- [ ] 11.10 补充 B（中枢取证）：靶子回 503，演示约定带中枢取证，角色交结果单写"已恢复"；断言回执先于探测返回、取证记"没通过"、不带确认的签收 409 `evidence_not_passed` 且账本序号不变、带确认的签收成功并记 `evidence_ack.outcome: fail`；另一组靶子恢复后"再查一次"记通过、普通签收成功；另一组结果单入账后立即停机，重启补查恰好一次；另一组本机原因（密钥缺失）记"没测成"，不算没通过。取证探测前后数据区行数不变、没有观察事件。
- [ ] 11.11 补充 C（手建只读）：本人建只读任务指给 `reads_external` 的角色，它能领能交；不勾只读当场 403 `external_reader_limit`；重试、换手转给、批准建议三处同样；角色建任务带只读 403 `user_only`；能读外部内容的角色跑通试单。
- [ ] 11.8 失败输出检查：故意改坏 11.3 与 11.6 的一个断言，在子进程里跑，捕获全部输出（含异常栈），断言没有接入密钥明文、标记串和探测响应体。

**完成标准**：七项验收与 A、B、C 三组补充各有一个测试文件或一个 `describe`，名字与编号对应；每项都有正向对照；全套在本机 `bun test` 里 2 分钟内跑完（假时钟，不用真实睡眠）。

## 12. 演示环境手工验收（难，主管亲自核对证据）

**前置条件**：`bun install` 完成。只用临时目录，不读写 `~/raindown-home`、`~/flow-home`，不改任何全局配置。本节所有验收都不需要模型（演示 bot 是脚本），所以没有"要模型才能验"的项。截图和证据留在本机，接入密钥明文、采样原文不贴进合并请求。标"实现后才有"的命令，开始前先在临时目录里跑一遍。

- [ ] 12.1 准备（代码目录，新开一个 zsh 窗口）。先单独运行这一行，看到"临时目录就绪"才往下：
  ```sh
  T="$(mktemp -d /tmp/raindown-obsXXXXXX)" && test -d "$T" && mkdir "$T/home" && export T && readonly RD_RUN_ROOT="$T" && echo "临时目录就绪：$T"
  ```
  然后：
  ```sh
  export RAINDOWN_DEMO_HOME="$T/demo" RAINDOWN_DEMO_PORT=<空闲端口> REPO="$PWD"
  env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun run demo init
  rd() ( env -i HOME="$T/home" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun "$REPO/packages/cli/src/main.ts" "$@" )
  env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun run demo target >"$T/target.log" 2>&1 &
  TARGET_PID=$!
  env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun run demo start >"$T/hub.log" 2>&1 &
  HUB_PID=$!
  for i in {1..100}; do curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1 && break; sleep 0.2; done
  curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null && echo 中枢就绪
  rd source list
  ```
  预期：列出 `demo-site`（内部，正常或暂无数据）与 `demo-feed`（外部）；`rd role show triage-bot` 显示规则"demo-site 连续失败 3 次 → 分诊"。
- [ ] 12.2 伪装来源被拒（实现后才有）：`rd source key issue demo-feed --json` 把一次性结果里的密钥写进 `$T/feed-header`（文件内容是一行 `Authorization: Bearer <密钥>`，用 `umask 077` 生成，不在命令行参数里出现明文）；然后
  ```sh
  curl -sS -o /dev/null -w '%{http_code}\n' -H @"$T/feed-header" -H 'Content-Type: application/json' \
    --data '{"samples":[{"status":"fail","text":"演示","origin":"internal"}]}' "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/data/demo-feed"
  curl -sS -o /dev/null -w '%{http_code}\n' -H @"$T/feed-header" -H 'Content-Type: application/json' \
    --data '{"samples":[{"status":"ok","text":"演示"}]}' "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/data/demo-site"
  ```
  预期：第一条 400，第二条 403；`rd data query demo-feed --json` 里没有这两次的写入。
- [ ] 12.3 故障与去重：`bun run demo target fail`（带同样的 `env -i` 前缀）；接收窗口 `bun run demo bot triage-bot`（实现后才有）。等 3 分钟。预期：看板出现 1 张"只读"的分诊任务，任务页写"由 triage-bot 的规则自动开出"；再等 3 分钟，仍只有这 1 张，"观察"一节多了几条；演示 bot 交了结果单并提了一条建议。`bun run demo target ok`，1 分钟后任务页多一条"恢复"。
- [ ] 12.4 建议：在"需要我的"里打开建议；另开一个标签把建议的执行人从项目里移出；回到建议页点批准。预期：页面写"这条建议涉及的内容变了……请重新看一遍再批"，没有建任务；把执行人加回、刷新后批准，生成一张链接回建议的任务。
- [ ] 12.5 交付后审查：`rd task new 审查演示 --workspace ws/demo --assignee aa`，用演示 bot 扮演 `aa` 交结果单。预期：出现一张 `reviewer` 的审查任务；原任务页有"审查"一节写"审查还没交，你可以现在签收"；演示 bot 扮演 `reviewer` 交审查后，审查任务直接是"完成"（任务页写"由 Raindown 自动结束，不需要你签收"），看板"等你"里没有它；原任务仍等你验收，页面显示审查意见；签收原任务成功。
- [ ] 12.10 中枢取证（实现后才有）：`bun run demo target fail`；`rd task new 修复演示 --workspace ws/demo --assignee aa --deliverable demo-fix`，演示 bot 扮演 `aa` 交结果单（写"已恢复"）。预期：任务页写"中枢自己查的结果没通过"；`rd task accept <编号> --submission-id <编号>` 返回 `evidence_not_passed`；`bun run demo target ok` 后 `rd task evidence <编号>`，任务页变为"通过"，不加确认签收成功。另做一次：不恢复靶子，网页上勾选确认后签收成功，签收记录写"签收时中枢取证：没通过（已确认）"。
- [ ] 12.11 手建只读任务：网页新建任务页指给 `feed-reader`、不勾"只读"提交。预期：页面写明怎么改、没有建任务；勾上后建成，`bun run demo bot feed-reader` 能领能交。
- [ ] 12.6 外部阅读角色不能动手：`rd role edit feed-reader --can task_create`。预期：`invalid_role`，说明"能读外部内容的角色不能开'建任务'"；角色页上"建任务"是灰的并写原因。
- [ ] 12.7 监测中断：`kill "$HUB_PID"`，等 5 分钟，再按 12.1 的方式启动中枢。预期：数据源页显示"监测中断"、原因"中枢没在运行"；没有新的分诊任务；`rd report show --today` 写明中断分钟。
- [ ] 12.8 日报：`rd report show --today`。预期：按项目分节，写明监测次数、中断、自动化开了几张、在等你的事；文字与数据源页、任务页一致。
- [ ] 12.9 清理：
  ```sh
  kill "$HUB_PID" "$TARGET_PID"
  for i in {1..50}; do curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1 || break; sleep 0.2; done
  if curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1; then echo 中枢仍在运行，先不要删目录; else case "${RD_RUN_ROOT:-}" in /tmp/raindown-obs?*) if test "${T:-}" = "$RD_RUN_ROOT" && test -d "$RD_RUN_ROOT"; then rm -rf "$RD_RUN_ROOT" && echo "已清理 $RD_RUN_ROOT"; else echo "T 不是本次创建的目录，没有删除"; fi;; *) echo "这个窗口没有记下本次创建的目录，没有删除";; esac; fi
  ```

**只能靠端到端测试的**：跑满一天 288 次（真实时钟要一天）、数据到期清除（最短保留期 2 天）——证据指向第 11 节 11.1、11.6 的测试名与运行结果。

**证据**：每一项写进合并请求：命令（密钥位置用占位）、开始与结束时间、相关事件的类型与序号、页面上看到的文字；不贴密钥、不贴采样原文，截图只留本机。

## Workflow follow-up

- 第 12 节通过后按 OpenSpec 流程归档本变更，规格并入主规格。
- 下一个变更 `add-reviewed-knowledge` 开工前，先读 1A.10 列出的共用结构。
