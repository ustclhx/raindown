# Tasks

## 分工与依赖

每节一个人、一个合并请求。"难"的节主管亲自验收（读 diff、自己跑测试、逐条核对完成标准）。

| 节 | 内容 | 难度 | 依赖（必须先合并） |
|---|---|---|---|
| 1A | 定死数据结构和接口（类型、模式、纯函数，不接线）：数据源与采样、探测结果码、角色文件新字段的类型与能力分类、规则与三态判定、条件摘要与分组键、采样引用（库标识，行号）与数据源快照比较函数、新事件载荷（逐类型示例）、★建议、★来源标记、★P1–P9 判定函数、合同形状、中枢取证检查器的类型、指派检查、13 个错误码、17 个接口的预期表；**通用清洗与切片、包裹函数实现完** | 难 | — |
| 1B | 账本与存储：11 种事件与校验（写入收口与重放分开，经现有 `appendMany` 加 `check`）、拒绝伪造配对、`task.auto_closed` 状态转换与两处约束（两张表在一个事务里重建）、三张投影与 `tasks` 四列、角色历史白名单（改 `core/src/principals/role-events.ts`）；`observations.db` 的建库、写读与读时过滤；登记表的接入密钥记录与认证分支、`reads_external` 证据字段；守卫第九列；建立 `automation-not-enabled.test.ts` | 难 | 1A |
| 2 | 数据源管理、接入密钥签发与撤销、收数据口、查数据、列数据源、来源不能伪造；角色文件接受 `data_put`、`data_query`；**启动前清除与 `data:purge`** | 难 | 1B |
| 3 | 固定地址读取器、再探一次、监测状态、配置核对、`probe:` 登记、停机取消；**中枢取证**（约定接受 `hub_probe`、两步记录、再查一次、签收门槛、命令行、现有任务页的签收确认表单）；隔离环境采集断网错误码 | 难 | 1B |
| 5 | 来源标记与累计、出口函数与守卫、P2–P4/P9 每次动作都核、本人手建只读、四处指派检查、任务说明"观察"一节；角色文件接受 `reads_external`（首次签发起固定）；现有页面的外部内容折叠与持有人不合格提示 | 难 | 1B |
| 4 | 规则求值（只接受数据与定时规则）：三态判定、逐对象判定、去重与复发、限额与配置不当不改状态、50 次翻转上限只停写、一跳、定时规则（必须写项目）、自动化任务叫醒、规则写入检查、`group_busy`；`init` 写 `triage.yaml`、`review.yaml`；反转数据段 | 难 | 2、3、5 |
| 6 | 建议：新 `task_propose`、主管工具改名、五个接口、按范围再核、指纹（候选组合）批准、收件箱条目、策略识别、现有页面上建议的保护 | 难 | 5、4 |
| 7 | 交付后审查：开放审查规则的生产入口、触发与 `automation.fired`、同事务取代旧审查、P9、交了就结束；反转审查段 | 难 | 4、6 |
| 8 | 日报：纯函数、`report:daily` 取代 `inbox:digest`、同批条目与关闭、命令行与接口 | 难 | 7 |
| 9A | 网页：导航四项与"新建任务"按钮、项目列表、项目页、数据源页、日报页 | 易 | 8 |
| 9B | 网页：新建角色表单与角色页、建议页、看板"等你"的建议卡片、新建任务页"只读"；任务页与看板只做排版（3、5、6 已上线的部分不重做） | 易 | 8（与 9A 并行开发，9A 先合并） |
| 10 | 演示与文档统稿：演示靶子、演示数据源与角色、`demo-roles.env`、演示 bot `--task`、`docs/observations.md` | 易（文档）/ 难（靶子目录检查） | 9A、9B |
| 11 | 不开模型的端到端测试，逐条覆盖七项验收与 A、B、C | 难 | 1A–10 |
| 12 | 演示环境手工验收（从全新临时目录开始） | 难（主管亲自核对证据） | 11 |

**合并顺序**（design D21）：1A → 1B → 2 → 3 → 5 → 4 → 6 → 7 → 8 → 9A → 9B → 10 → 11 → 12。1B 合并后只有 2、3、5 并行开发；之后一节接一节，只有 9A、9B 可以并行开发。后合并的一方解决冲突并重跑全部检查。

**中间版本**见 design D21，每节合并时有断言证明；2 合并后外部数据源只有本人和接入密钥能写、只有本人能查（第 5 节之前没有能读外部内容的角色）。2、3、5 合并后**规则求值没有接线**：
- **"还没打开"的断言**放在 `hub/test/automation-not-enabled.test.ts`，1B 建立，之后只追加、不放宽：
  - 1B 起：测试夹具写一个带规则（连续失败 1 次 → 分诊）的角色文件和一个数据源，经生产路径（1B 时调用 `observations.db` 的写入函数，2 起改为真实 `POST /v1/data/:source`）写一条 `fail`，断言没有 `observation.*`、`automation.fired`，任务数不变；正向对照：直接调用 1A 的判定函数结果是越线。
  - 3 起追加：推进假时钟跨过一次探测，同样没有观察事件和新任务。
  - 7 前追加：一份 `general` 结果单经真实接口交上来、有 `when: delivered` 规则的角色存在，断言没有新任务；测试夹具写的带 `automation.open = review` 与 `review_of` 的任务交合格结果单，先断言回执成功、检查已入账，再断言没有 `task.auto_closed`。
- 4 合并时反转数据段（越线恰好一张、一条 `observation.crossed{opened}`）；7 合并时反转审查段。提交说明写明反转。
- 8 合并之前每日摘要是旧行为；8 合并时改写相关断言并在提交说明逐条写明。

**每节合并的条件**：`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过（改了模式先 `bun run schemas:gen`）；`gitleaks dir --no-banner --redact packages docs scripts` 无发现；自动检查与合并后主分支流水线成功。现有测试不删、不放宽；有意改变的行为（每日摘要、主管工具改名、导航）改写断言并在提交说明逐条写明。测试只用临时目录与临时 `RAINDOWN_HOME`，不碰 `~/raindown-home`、`~/flow-home`、`~/Library/LaunchAgents` 与全局配置。

### 共改文件、收口人与接缝

下表是唯一依据，没有例外。

| 文件 | 改它的节（按合并先后） | 接缝 |
|---|---|---|
| `core/src/principals/types.ts`、`core/src/provenance/`、`core/src/suggestions/`（★共用） | 1A 建立（含清洗、切片、包裹的实现）→ 5（`deriveProvenance` 与出口函数的实现）→ 6（`suggestions/` 的实现） | 1A 定死类型与签名；后面只填实现，不改导出的类型；下一个变更只在联合类型和表里**加成员** |
| `core/src/principals/{load,write}.ts` | 1A（类型）→ 2（接受 `data_put`、`data_query`）→ 5（接受 `reads_external`，官方入口建后不能改，手改从首次签发起核对）→ 4（已启用的 `automation` 与编辑函数）→ 6（建议能力）→ 7（开放审查规则） | 每节接受字段的同时，`write.ts` 的手拼输出与读回逐项相同（不丢字段的往返测试） |
| `core/src/principals/role-events.ts`、`core/src/principals/brief.ts` | 1B（历史白名单）→ 5（出口函数、"观察"一节） | |
| `core/src/sources/` | 1A（模式、`sourceStatus`、身份快照比较）→ 2（`write.ts`）→ 3（探测设置读取） | |
| `core/src/automation/` | 1A（规则模式、`checks.ts` 三态、条件摘要、分组键）→ 4（求值） | 7 只加审查规则的调用 |
| `core/src/ledger/{events,task,protocol}.ts` | 1A（载荷、错误码、预期接口表）→ 1B（联合类型、校验、状态转换）→ 2、3、5、6、8（各自接口挂载时从预期表移进 `ENDPOINTS`）→ 3（`evidence_ack`）→ 5（`readonly`）→ 6（主管协议名） | 每个后合者在新主分支 `bun run schemas:gen`；外部请求模式不加中枢计算的字段 |
| `hub/src/ledger/{schema,apply,store}.ts`、`core/src/ledger/delivery.ts` | 1B 独占 | 后面的节只调用 1B 的写入口；缺入口回 1B 的接缝补，在合并请求写明 |
| `hub/src/server/{tokens,auth}.ts` | 1B（三种凭据）→ 5（角色凭据外读属性与认证核对） | 2 只调用签发与撤销函数 |
| `hub/src/data/`（`observations.db`） | 1B（建库、写读、读时过滤、清除函数）→ 2（收数据口、查数据、清除接定时） | |
| `hub/test/{guard-table.ts,guard-harness.ts,role-visibility-guard.test.ts}`、`hub/test/external-exit-guard.test.ts`、`scripts/docs-hub-auth.test.ts` | 1A（预期表 17 行与第九列）→ 1B（第九列接进测试工具）→ 2、3、6、8（挂载时把本节行从预期表移进实测）→ 5（建立出口守卫）→ 6、7、8（新出口各自声明） | 只改本节的行 |
| `hub/src/app.ts`、`hub/src/server/run.ts`（组装、启动、退出、订阅） | 2（收数据与数据源接口、启动前清除、`data:purge`）→ 3（`probe:`、停机取消、取证订阅、再查一次接口）→ 4（`auto:`、求值接线）→ 6（建议接口）→ 7（审查订阅）→ 8（`report:daily`、日报接口） | 只加挂载和登记，不改已有顺序 |
| `hub/src/probe/`、叫醒与读取器共用的传输函数 | 3 独占 | 叫醒现有测试原样通过 |
| `hub/src/delivery/expiry.ts`（30 秒清扫里的配置核对） | 3（建立核对函数）→ 4（加 `auto:`） | 4 只往核对函数里加一组 |
| `hub/src/scheduler/index.ts`、`hub/src/scheduling/every.ts` | 不改机制 | 只调用 `setInternalRules`；`every()` 的调用方是登记名单，新加要改名单 |
| `hub/src/delivery/service.ts` | 3（取证订阅、签收门槛）→ 5（`permits` 每次动作、指派检查、本人只读、来源标记）→ 4（自动化建单与叫醒计划）→ 7（审查建单、取代、自动结束） | 4、7 用 5 的建单辅助函数，不改领取规则 |
| `core/src/deliverables/{schema,load,checkers}.ts`、`core/src/init.ts` | 1A（`hub_probe` 类型，加载器不接受）→ 3（加载器接受、执行）→ 4（`triage.yaml`、`review.yaml`）→ 10（`demo-fix.yaml` 只在演示初始化） | |
| `hub/src/automation/` | 4 建立 → 7（审查触发） | |
| `core/src/ops/supervisor.ts`、`mcp/src/server.ts`（按会话种类过滤）、`hub/src/supervisor-tools/*`、`hub/src/ledger/tasks.ts` 的提示文字、`node/src/claude-sdk.ts`、`core/src/role-templates.ts` | 6 独占 | |
| `core/src/inbox/schema.ts`、`hub/src/inbox/{reactor,pusher}.ts` | 1B（事件模式与投影）→ 5（收件箱出口）→ 4（`automation`）→ 6（`suggestion`）→ 7（审查相关条目关闭）→ 8（摘要换成日报） | 固定 5 → 4 → 6 → 7 → 8 |
| `core/src/policy/actions.ts`、`cli/test/user-only-guard.test.ts`、`cli/test/mcp-parity.test.ts` | 2 → 3 → 6 → 8 | 只加条目 |
| `hub/src/ui/*`、`hub/test/web-wording.ts`、`hub/test/ui-board.test.ts` | 3（签收）→ 5（外部内容与持有人提示）→ 6（建议保护）→ 9A → 9B | 9A 收口导航与项目、数据源、日报页，改写 `ui-board.test.ts` 第 246 行"三个页面都有看板、需要我的、新建任务"那组断言；9B 只加其余页面 |
| `docs/*`（非生成区） | 2–8 各自写本节新增命令的说明 → 10 统稿 | 10 不改行为说明的事实，只合并和校对 |
| `hub/test/automation-not-enabled.test.ts` | 1B 建立 → 3 追加 → 4 反转数据段 → 7 前追加并在 7 反转 | 只追加不放宽 |

### 三类反复出现的问题，每节都要先防住

- **页面或文档说的与实际不符**：文档里的字段、命令、错误码和数字（接口 78、按范围放行 16、九种调用方、守卫 702 格、11 种新事件、13 个新错误码、保留期 2–90 天、探测间隔可选值、每日上限 1–20、每角色每项目 20 条待批建议、任务说明 8 KB、原文 1024/4096 字节）由守卫从代码生成或逐字比较；网页说法在真实挂载的应用上断言。改了说法后按旧说法搜一遍（"八种调用方""61 个接口""每日摘要""每天 08:30 推送摘要""`task_propose` 是主管的""只有建交付任务一项能力""一律等使用者签收""只有试单主任务能不经签收完成""只登记两种检查器""只有写入者 hub 能带"、导航里的"新建任务"、"一个 SQLite 文件"）。给人照抄的命令，写进文档前在全新临时目录里实际跑一遍。
- **目标坏了断言照样通过**：每个"被拒""不出现""不变""零次"都有正向对照；断言集合非空、预期的键存在；等可观察的完成点（事件序号、写入队列清空、延后订阅完成），不用固定睡眠；"逐字相同"先断言非空并另断言期望值；守卫带故意违规的夹具；去重测试设计成"不去重就一定失败"。
- **失败的测试把凭据或原文打进公开日志**：断言只比较状态码、错误码、布尔值、计数和标识；原文与明文要比较先算摘要或布尔值；像密钥的样例运行时拼接。

## 1A. 定死数据结构和接口（难）

本节只写类型、模式、纯函数和数据表，不挂接口、不接定时、不写账本，文件模式不接受新字段。★ 三项与下一个变更共用。

- [x] 1A.1 数据源文件模式 `core/src/sources/schema.ts`（D2 全部字段、互斥、标识规则与保留名、16 KiB、探测类 `max_samples` 下限）与读取函数（报告文件与字段）。验证：逐字段合法、非法、边界（保留期 1/2/90/91、间隔 7 被拒、`probe` 与 `writers` 并存被拒、外部带 `probe` 被拒、每 5 分钟探测时 `max_samples` 575 被拒 576 通过）。
- [x] 1A.2 采样与收数据请求模式（D3，严格、未知键整批拒绝、错误说明不回显动态键和值）、探测结果码与分类表（D6）、`sourceStatus`（D7，只算快照一致的采样，"自 <时间> 起没收到新数据"，只有采样自带的本机原因）。数据源快照比较函数 `sameSourceIdentity`（只比开始与结束，A→B→A 算没变），供 2、3、4 共用。验证：`sourceStatus` 逐行用例覆盖四种状态与 2.5 倍边界（恰好 2.5 倍不算中断、多 1 毫秒算）；`sameSourceIdentity` 对改项目、改来源、改标识各返回不同；同名同项目同来源重建与 A→B→A 均返回相同，已撤销密钥仍拒绝；`fields` 键名带标记串时的错误说明里找不到它。
- [x] 1A.3 角色文件新字段的**类型**、能力分类表 `CAPABILITY_CLASS`、四个工具的写死说明。验证：漏写类别时类型检查失败（负例夹具）；手改出新字段的文件仍按未知键报出。
- [x] 1A.4 规则模式与判定登记表 `core/src/automation/checks.ts`：三态 `crossed | recovered | hold`、窗口过滤（同源、快照一致、同对象、触发资格、上次翻转边界（收到时间，库标识，行号）之后、迟到不参与），顺序固定为先在 unknown 与时间缺口处截断、再去掉缺字段的、最后取 n；条件摘要、状态键、分组键（定时含项目、审查含提交编号）、每日上限键；占位只认 `{source}`、`{task}`，按最长展开检查 4000 字节；不可能凑齐的条件判断。验证：判定逐行用例（含 n=3 已越线收到一条 ok 为 hold；反例：n=2，fail、unknown、fail 应保持（先丢无效状态会误越线），fail、缺 status 的文本、fail 在无缺口时应越线（先取 n 会漏开）；另验带耗时的 unknown 不能触发 threshold；库标识不同的边界视为没有）；表达式字符串被模式拒绝；`{subject}` 被拒。
- [x] 1A.5 ★ 来源标记 `core/src/provenance/`：类型、`deriveProvenance` 签名与推导表数据（D12，含带自由文字的上报）；**清洗与切片 `sanitize.ts`、包裹 `fence.ts` 完整实现**（去掉 `Cf`/`Co`/`Cc` 保留换行制表、NFC、按完整字符切成稳定的片、每次响应新标记、撞上重生成、预算含包裹、放不下换页）；出口函数签名 `exit.ts`。验证：清洗与切片逐例（双向控制、零宽、标签字符、代理对、在多字节字符和转义引号处切）；同一原文两次切片相同、两次标记不同；可注入随机源构造"标记猜中"；剩余空间小于一个包裹时换页且游标前进。
- [x] 1A.6 ★ 建议 `core/src/suggestions/`：编号、载荷（内容与 `effect` 都以 `kind` 区分，任务编号只在 `kind: task` 里）、指纹函数（规范 JSON 覆盖最终任务全部内容含只读，执行人明确 `none`）、上限常量。验证：未知 `kind` 被拒；给联合加成员而不加指纹分派时类型检查失败（穷尽检查）；改只读、改执行人、改约定版本各让指纹变化。
- [x] 1A.7 ★ 权限：`core/src/principals/permits.ts`（P1–P9，输入为角色文件、数据源文件、任务投影的最小字段，输出错误码；取码顺序 P4 → P3 → P2 → P9）与 `checkAssignee`。验证：逐行用例覆盖 D11 表每一格；P4 与 P2 同时不满足取 `external_task`；P2 与 P3 互斥。
- [x] 1A.8 新事件载荷（11 种，按 D17 载荷表逐类型严格模式，每类型一个合法示例与一个缺字段反例；参与当日计数的带 `day`；`task.observed.ref_seq`；`task.evidence_checked` 的开始与完成两种载荷）、`task.created` 新字段（D14，含取证快照）、`task.checked` 的取证专用 pending、`inbox.item_created.provenance`、`task.submitted`、`task.blocked`、`task.failed` 的可选 `provenance`、`task.accepted.evidence_ack{ attempt, outcome }`；中枢取证检查器 `{ checker: hub_probe, params: { source } }` 的类型（约定加载器本节不接受）；分诊、审查、定时任务的合同形状构造函数。验证：每个事件的各分支给出可被严格模式解析的完整夹具（含日报各段、三类 fired、来源及两种取证阶段），反例覆盖跨分支串字段；构造函数用例；只有分诊可用 `{source}`，只有审查可用 `{task}`，其他占位（含 `{subject}`）在保存规则时拒绝。
- [x] 1A.9 13 个错误码进 `protocol.ts`；17 个接口放进**独立的预期表**（方法、路径、角色、`userOnly`、请求、响应、错误模式，含查询游标、返回预算、建议候选参数、取证确认），不进 `ENDPOINTS`；守卫期望数据加第九列与 17 行。双向守卫：预期表里的行不能挂载、`ENDPOINTS` 里的行必须挂载，没有"待做"标记能让测试通过。验证：故意把一行同时放两处、或挂载预期表里的路由，守卫失败并写明怎么改。
- [x] 1A.10 ★ 共用三项的验收：合并请求列出三处导出与"只能加成员"的位置；`core/test/shared-contracts.test.ts` 用旧调用方的可编译夹具、联合分派穷尽检查和实际协议样例守住。验证：改一个已有成员的形状让夹具编译失败、报错写明"只能加成员"。

**完成标准**：`role-identity`"能力分类"、`automation-rules`"写了一个表达式""目标里写对象名"（模式层）、`suggestions`"与知识差异共用的部分"有测试；没有新挂载的路由；1A.9、1A.10 各带故意违规的夹具。

## 1B. 账本、登记表与数据文件（难）

- [x] 1B.1 同步接入 1A 的取证快照、检查结果 pending、收件箱来源标记及对应投影和新来源与关闭原因（收件箱已有的 superseded 复用），生产入口仍按 D21 分节开放。11 种事件接进 `eventPayloads`、作用域与写入者限定；**同批配对只在写入收口检查**（照 `trialBatch`，缺配对整批回滚），**重放只验此前的固定事实**（D17 表）；不新增入口，判定与日报用现有 `appendMany(events, { check })`；双向拒绝伪造配对（D17 列的五种）；取证开始与完成的编号规则，开始了没完成的尝试在下一条 `hub.started` 时按投影规则作废；签收的取证确认与签收汇合点共用一个判断函数；`task.auto_closed` 两种原因的状态转换，领取结束原因与结果单状态的 `CHECK` 加 `auto_closed`，领取结束原因另加 `superseded`，`apply.ts` 与 `core/src/ledger/delivery.ts` 把试单结束与审查结束分开；`task.created` 新字段的写入者约束及三种带自由文字上报的来源字段与投影累计；`evidence_ack` 双向一致；`wake_plan` 放宽一处（hub 且带 `automation` 的 `task.created`）。验证：`task-ledger`"不合规的观察事件""伪造的配对""取证在途时停机""重放不依赖写入时的检查""请求夹带自动化字段""签收的取证确认与事实不符""普通任务不能自动结束""不合规的叫醒计划""自动化开的任务带叫醒计划"有测试；重放测试的账本超过 1000 行，配对跨过分页边界。
- [x] 1B.2 投影 `monitor_states`、`suggestions`、`daily_reports`，`tasks` 四列；领取与结果单两张表 `CHECK` 变了：升级时在一个事务里删表、按新定义重建表与索引、从账本重放，失败整体回滚、中枢不启动（现有重建只清行，不够）；`ledger-property` 生成器产生非空的新事件样本。验证：`task-ledger`"重建""旧数据目录升级"有测试：用升级前的数据目录（含已结束领取与已签收结果单）升级后，经写入收口写一组审查自动结束事件（夹具），领取与结果单真的记为 `auto_closed`；重启一次、再重建一次，**全部**投影逐行相同；验另一张进行中审查被取代后领取为 superseded，注入重放失败时旧定义与数据均保留。反例：只清行不改表时这组事件被 `CHECK` 拒绝，测试必须失败。
- [x] 1B.3 角色历史白名单（`core/src/principals/role-events.ts`）加 `task.observed`（只留种类与时间），`task.created` 角色视图加 `readonly`。验证：键集合逐项相等（不是"包含"）。
- [x] 1B.4 登记表三种互斥记录（普通、角色、接入密钥 `source{ id, workspace, origin }`）、身份前缀与种类双向一致、`protocol.ts` 身份模式；`tokens.ts` 专认角色凭据的四处（记录校验、启动清理孤立明文文件、撤销删文件、认证返回）按种类处理；`fhk_` 进高置信遮蔽规则；登记表的角色记录与领取、结果单的凭据快照加可选 `reads_external`，证据函数（`principals/service.ts`，与 `kind` 同一入口）返回它，缺字段按 false；`auth.ts` 认出 `key` 身份后保留身份头、预期角色头与唯一模板判定，只放行 `data-put` 且路径等于快照里的数据源，只读 `Authorization: Bearer`。验证：`hub-daemon`"普通令牌冒用接入密钥身份"、`data-sources`"重启后密钥仍有效"（用测试夹具写的记录）有测试；遮蔽规则用运行时拼出的样例。
- [x] 1B.5 守卫测试工具接入第九种调用方：现有 61 行的接入密钥格全部实际发请求，健康检查 200，其余 403 `forbidden`；被拒格子操作调用次数为 0。验证：`role-visibility`"接入密钥一列"中 `data-put` 以外部分有测试；"漏写第九格"的夹具证明守卫失败。
- [x] 1B.6 `hub/src/data/`：`state/observations.db` 经 `openDatabase` 打开，D5 的表与索引（`AUTOINCREMENT`）与 `meta.library_id`（建库时随机生成）与 `meta.created_at`（建库时刻，供日报识别中途重建）；写入函数存身份快照与 `expires_at`；读取带 `expires_at > now` 与快照一致；清除函数（过期、超量、连接一直开 `secure_delete`、零删除也 `wal_checkpoint(TRUNCATE)` 并检查返回行，忙就留到下次，维护期忙等 100 毫秒）；只在文件不存在或 `SQLITE_CORRUPT`/`SQLITE_NOTADB` 时删掉旧文件（含 `-wal`、`-shm`）按空库重建并记一行日志，忙、无权限、磁盘满照常报错。不接定时、不接接口。验证：无长读者时清除后主文件与 `-wal` 里找不到运行时标记串（清除前能找到）；有长读者时截断返回忙、下一次清掉；删掉文件后重开为空库且库标识变了，随后同源同对象新采样重占旧行号时，旧引用仍不可用、旧游标仍返回 400；`hub-daemon`"采样文件损坏与被占用"有测试（反例：无权限时若删了文件测试失败）；改保留期后已过期的行仍读不到。
- [x] 1B.7 建立 `hub/test/automation-not-enabled.test.ts`。

**完成标准**：`task-ledger` 新增要求、`data-sources`"重建投影"有测试；`bun run schemas:gen` 后提交；守卫测试里断言发出的请求数等于格子数。

## 2. 数据源管理与收数据口（难）

- [x] 2.1 `core/src/sources/write.ts`：照 `principals/write.ts`（排他写或改名、`config/` 提交、失败恢复、写锁）；跨文件检查（D2）；`workspace`、`origin` 官方入口不能改；删除先撤密钥再删文件；`source_in_use`。验证：`data-sources`"建一个探测数据源""外部数据源配了不能读外部内容的写入者"（用测试夹具写的外读角色文件）、"删除被规则引用的数据源""删除数据源""官方入口改项目"有测试；写失败时原文件与 `config/` 提交都不变。
- [x] 2.2 操作 `source_list/show/add/edit/remove`、`source_key_issue/revoke`（本人专用加 `userOnly`）；接口挂载（`POST /v1/sources/:id`、`POST /v1/sources/:id/remove`、`POST /v1/source-keys/:key/revoke`），预期表的行移进 `ENDPOINTS`；命令行 `raindown source …`；策略 `source.manage`；`docs/` 写本节命令。验证：守卫这几行实测；`policy-engine` 中 `source`、`data put` 部分有测试。
- [x] 2.3 接入密钥签发与撤销：唯一入口 `POST /v1/sources/:id/keys`，记下快照，明文只在一次性结果里出现、落盘 0600；`--json` 返回编号与凭据文件路径；撤销先在内存生效。验证：`data-sources`"用密钥读任务""撤销后推送""重启后密钥仍有效"有测试；文件权限断言。
- [x] 2.4 收数据口 `POST /v1/data/:source`：三种写入身份、开始时记下写入者种类与数据源快照、读完请求体再核（撤销、删源、改来源、移出项目；用 `sameSourceIdentity`）、整批原子、256 KiB、看不到 404、`source_not_writable`；采样写身份快照；同步判定入口留空（4 接线）。操作 `data_put` 与 `raindown data put`；角色文件接受 `data_put`、`data_query`（`write.ts` 往返不丢字段）。验证：`data-sources`"本人用命令行推一条""一批里有一条不合法""不在写入名单的角色"有测试；慢请求途中撤销密钥、改来源各一例，整批拒绝、行数不变；反例：途中改了又改回（A→B→A）照常写入。
- [x] 2.5 来源不能伪造（D3 四条，逐条一组，被拒时断言行数与账本序号不变）。验证：`data-sources`"伪装成内部来源""角色绕道写内部"（外读角色用测试夹具文件）、"手改来源""删掉后换项目同名重建"有测试。
- [x] 2.6 查数据 `GET /v1/data/:source`、`data_query`、`raindown data query`：读时过滤、快照一致、P5、游标带（库标识，行号）且库标识变了返回 400、原文进 `data` 并用 1A 的清洗与包裹输出、每页 50 条与 64 KiB 含包裹。验证：`data-sources`"不能读外部内容的角色查外部数据源"（两次 404 返回体除请求编号外逐字相同，先断言非空）、"原文被包住"（本人查）有测试。
- [x] 2.7 列数据源 `GET /v1/sources` 的角色范围。验证：`role-visibility`"不能读外部内容的角色查外部数据源"列表部分有测试。
- [x] 2.8 启动前清除（`run.ts` 里监听之前）与 `data:purge` 每小时登记（零删除也截断）。验证：`data-sources`"到了保留期""中枢停着时到期""超过最多条数"、`hub-daemon`"停机期间过期""采样文件被删"有测试；"到了保留期"的备份断言：备份文件存在、能打开、含一条已知账本事件、搜不到标记串；监听之前直接查表确认已删；`data-sources`"长读者不拖住签收"有测试（反例：维护期用默认忙等时签收超时，测试必须能区分）。

**完成标准**：`data-sources` 本节上线的场景有测试（探测归 3、判定失败归 4、真实外读角色归 5）；守卫表本节接口实测；`automation-not-enabled.test.ts` 改用真实收数据口后仍通过。

## 3. 读取器、监测状态与中枢取证（难）

- [x] 3.1 叫醒与读取器共用传输函数（D6）；心跳不碰。验证：叫醒测试零改动通过。
- [x] 3.2 读取器 `hub/src/probe/`（D6 全表），探测采样写入者 `hub`，不存响应头与内容。验证：`address-probe`"设了代理环境变量""对方跳转""超大响应""压缩的响应""密钥缺失"有测试；64 KiB 用两例证明：期望文字恰好在界外 1 字节开始（`text_missing`），期望文字跨两个块、结束于界内（命中）；另断言实际参与匹配的字节数不超过 65536 且到界后停止读取（服务器端看到连接被断开）。
- [x] 3.3 `local_network`：在容器或虚拟机里断网，对域名和外网数字地址各探一次，记下系统错误码写进合并请求（只写错误码和系统版本），不断开开发机网络；按实测改分类表。验证：`address-probe`"本机断网"用注入同样错误码的测试覆盖。
- [x] 3.4 只读登记的地址：起两台本地靶子，A 登记在数据源里、B 不登记；分别走计划探测、"再探一次"、中枢取证，并尝试经每个接受文字的接口和约定字段塞进 B 的地址。断言 B 收到的连接数为 0、A 每条路径都收到。验证：`address-probe`"没有能指定地址的入口"有测试；正向对照：把 B 登记进另一个数据源后，探它时 B 收到连接。
- [x] 3.5 再探一次 `POST /v1/sources/:id/probe`、`raindown source probe`（客户端 15 秒超时）、`probe_not_configured`。验证：`address-probe`"改完地址立刻验证"有测试；守卫实测。
- [x] 3.6 配置核对函数（启动、官方写入后、`delivery/expiry.ts` 30 秒清扫里同步读文件），变化才 `setInternalRules`。验证：`scheduler`"手改探测间隔""四个命名空间都登记并真实触发"有测试；同一配置反复核对 10 次，触发次数不变、没有多出的重复计时（统计 `every()` 的调用次数）；`every()` 调用方名单守卫：新增调用方不在名单里即失败。
- [x] 3.7 停机取消在途探测、不写结果；`probe:` 停机错过不补。验证：`hub-daemon`"停机时探测在路上"有测试。
- [x] 3.8 监测状态接进数据源列表与详情（只写"自 <时间> 起没收到新数据"，只用采样自带的本机原因）。验证：`monitoring`"中枢停了两小时""密钥缺失""推送方不推了"有测试；"安静运行 10 小时后停 1 分钟"不显示中断超过 1 分钟的推断。
- [x] 3.9 `automation-not-enabled.test.ts` 追加探测段。
- [x] 3.10 中枢取证（D22）：约定加载器接受 `hub_probe`（每份最多一项，参数只有 `source`）；建任务时检查并固定快照（否则 `invalid_deliverable`）；`task.checked` 里记 `pending`（代表第 1 次的开始）；延后订阅只在第 1 次没完成、没作废、没有更高编号时探一次；计划、手动和取证在出发时固定快照与判据摘要、返回时再比（不一致记 `source_changed`，计划和手动探测不一致则丢弃，测试挂起请求改地址后才响应）；网络请求不在写事务里；不写采样、不改监测状态、不触发规则。验证：`deliverable-spec`"中枢取证指向外部数据源""约定里写地址"、`delivery-tasks`"回执不等探测"有测试（靶子暂停响应，先拿到回执再放行）；"不写采样"断言探测前后行数不变，正向对照是同一靶子的计划探测会多一行（测试里关掉同一时刻的计划探测）。
- [x] 3.11 再查一次 `POST /v1/tasks/:id/evidence`、`task_evidence_recheck`（本人专用）、`raindown task evidence`；首次 pending 已入账但未出发时点再查也只返回第 1 次；之后每次先写递增的开始再发请求，同一份结果单串行，没有次数上限；策略识别。验证：`delivery-tasks`"再查一次后通过""停机时还没查""手动查过后自动的不再发""旧尝试晚到"有测试（反例：首次自动请求发出前点再查不新开；重查中停机后旧完成到达，必须被拒）（真实乱序：S1 的靶子请求挂住，重交 S2 并完成，再放行 S1）。
- [x] 3.12 签收门槛：`evidence_ack{ attempt, outcome }` 编号与状态都要等于当前、命令行 `--accept-unverified --evidence-attempt <n> --evidence-outcome <状态>`（不替人读）、`evidence_not_passed`；在 `delivery/service.ts` 签收汇合点用 1B 的同一判断函数，网页、接口、命令行三个入口都经过；**现有任务页**加取证状态与签收确认勾选（带页面所见的编号与状态），9B 只排版。验证：`delivery-tasks`"交付方说已恢复，中枢查的没通过""确认之后状态变了""在途时确认签收，之后结果才到"、`task-board-web`"取证没通过的签收"有测试，三个入口各跑一次；不带确认断言账本序号不变；没有取证检查器的任务带它 400；反例：只带编号不带状态被拒。

**完成标准**：`address-probe`、`monitoring`"监测状态"、`hub-daemon`"停机时探测在路上"、`scheduler` 的探测场景（定时规则归 4，四命名空间集成归 8）与 `delivery-tasks`"中枢取证""取证没通过时签收要另外确认"有测试；临时服务器每个测试结束后关闭（断言端口释放）；探测响应体只以"是否命中"和字节数出现在断言里。

## 5. 来源标记、出口函数与领取规则（难）

- [x] 5.1 `deriveProvenance` 实现（D12），带自由文字的上报（结果单与证据、提问、报卡住、报失败）按写入者打标并累计到 `tasks.external`；请求夹带被拒。验证：`provenance`"外部数据源引出的分诊""只提问不交结果""请求里夹带标记""换人"、`delivery-tasks`"夹带来源标记"有测试。
- [x] 5.2 出口函数 `core/src/provenance/exit.ts` 接到任务详情与说明、历史、事件流（实时、补发、单条）、收件箱条目与推送；建立 `hub/test/external-exit-guard.test.ts`：按 `ENDPOINTS` 响应模式里的文本字段列出全部返回自由文字的接口，每项声明"走出口"或"不含自由文字"，未声明即失败。范围含收件箱选项、派生的 `inbox.item_created`、推送、错误细节、网络入口外层、重复提交的原回执；对每个真实出口注入标记串，去掉任何一处出口调用都让守卫失败；原回执等没有原文字段的路径另验出口调用与返回字段白名单，不虚构无权者能拿回执；观察里的采样按读者此刻的查询权显示。建议、日报的出口由 6、8 各自声明并测试。验证：`provenance`"从历史和事件流绕""新接口没声明""原文里藏了指令和不可见字符""标记猜中"、`provenance`"去掉一处出口调用"、`role-visibility`"角色看到的历史经过净化"有测试；降级身份、普通绑定、主管、普通角色各读一遍，正向对照是本人能看到原文。
- [x] 5.3 `permits` 接进首次领取、重复领取、代交、提问、报卡住、报失败、交结果、`data_put`；P9；试单豁免 P3；不合格时任务页给本人的提示。验证：`delivery-tasks`"能建任务的角色领只读任务""能读外部内容的角色领普通任务""普通角色领含外部内容的任务""领取之后加了动手能力""能读外部内容的角色跑试单"有测试；P4 用例：用 5.8 的夹具构造带外部标记的分诊任务（此阶段规则未启用，真实开单由 11.3 验证），领取者能看见这张任务、能进项目、没有动手能力，只因不能读外部内容被拒，正向对照换成外读角色成功。
- [x] 5.4 本人手建只读任务：`task_create` 加 `readonly`、命令行 `--readonly`；角色会话的 `task_create` 工具输入模式由操作模式去掉本人专用字段生成，直接调接口带它 403 `user_only`（`role-session`"开了建任务"）；建任务、重试、换手转给三处调用 `checkAssignee`（批准建议在 6.4）。验证：`delivery-tasks`"本人建只读任务""角色建任务带只读""四处指派一致"（除批准建议外）有测试。
- [x] 5.5 角色文件接受 `reads_external`（`role add --reads-external`；`role edit` 改它 `invalid_role`）；首次签发起经 1B 的证据函数固定，新增、修改、签发、认证、`doctor`、自动化执行都核；P1、P8 写入检查。验证：`role-identity`"想把能读外部内容的角色改成普通角色""手改 reads_external""手改后重签""删掉后同名重建""旧领取续交与旧库升级""能读外部内容的角色加'建任务'""手改出冲突的文件""密钥只给对方地址"有测试（密钥值与引用名都不在成功返回里，接收端正向核对收到密钥）。
- [x] 5.6 对象名只存摘要：账本、投影、事件只有 `subject_key`；给有资格者的原文进 `data`。验证：`provenance`"对象名写成一句指令"中账本与任务说明部分有测试；网页、日报、建议各出口由 9A、9B、8、6 各自验收。
- [x] 5.7 任务说明（`brief.ts`）"观察"一节（最近 10 条，对象写"某个对象"加短摘要，有效采样原文进 `data`，过期写"原始数据已按保留期清除"）与只读提示；8 KB 含包裹。验证：`automation-rules`"分诊任务的样子"中说明部分、`role-session`"带观察和外部原文的分诊任务"有测试；本机会话与网络入口对比时先把成对的随机标记换成同一占位（`role-network-entry` 修改后的场景）。
- [x] 5.8 为 4、7 提供建单辅助函数（中枢写入、带 `readonly`、`automation`、`provenance`、`review_of`），本节只用测试夹具调用。
- [x] 5.9 现有任务页与看板：含外部内容的折叠与标记、持有人不合格时对本人的提示（"当前角色已不能继续处理这张任务，请在下方接管或转给别的角色。"），9B 只排版。验证：真实挂载的应用上断言无资格读者看不到原文、本人看到提示。

**完成标准**：`provenance` 中本节负责的场景、`delivery-tasks` 两条新增要求、`role-identity` 外读相关场景有测试；出口守卫带一个"新增文字接口未声明"的故意违规夹具，并按 5.2 逐出口验收（去掉任一处出口调用即失败）。

## 4. 自动化规则、去重与分诊（难）

- [x] 4.1 `role add/edit` 的 `--automation-file`、`--automation-clear`；本节只接受已经上线的组合（`on: data`、`on: schedule`），`on: delivered` 在第 7 节才接受（之前只用夹具）；角色接口请求体加自动化字段（`task_propose` 能力留到 6.1）；角色文件接受 `automation`（往返不丢字段）；写入检查（D9：定时必须写项目且主人能进、占位与 4000 字节最坏展开、不可能凑齐的条件、外部源主人能读外部内容、审查约定不带取证、缺约定 `invalid_role` 指出 `deliverable`、16 KiB 报实际字节数）。验证：`role-identity`"新字段写进角色文件""写了规则的角色加'建任务'"、`automation-rules`"写一条分诊规则""目标里写对象名""凑不齐的条件""角色文件写满"有测试。
- [x] 4.2 数据规则求值接进收数据口与探测写入后的同一段同步代码（写采样 → 取窗口 → 按对象首次出现顺序逐个判定、每判一个更新本批的分组占用与当日计数 → 一次 `appendMany(…, { check })`，中间没有 `await`；角色写的不求值）；账本写失败时返回 200 `judged: false`"数据已收下，判定没有完成"；越线开任务或挂到已开的任务、恢复加观察、复发；自动化任务的 `wake_plan`。验证：`automation-rules`"重复 100 次只有 1 张，跨一次重启""恢复""同时到达""恢复后又坏了""一条规则管几个对象"（n=1）、`role-wake`"自动化开的任务"有测试；在写采样与写账本之间注入崩溃，该对象下一次有采样时照常判定，别的对象不被扫；反例：一批里 a 开单后 b 也越线，若不更新本批分组占用会开两张，测试必须失败；另验第 49 次后同批两对象只有第一个能翻转、同毫秒两批按行号推进。
- [x] 4.3 上限与配置不当：不写越线、状态仍正常，每规则每天每种原因一条 `automation.fired`；三种受阻原因合成一个收件箱条目 `auto.<角色>.<规则>.<日期>`，后来的原因只对仍开放的条目用 `inbox.item_updated`，已忽略则只记原因事件；验证当天忽略后又受阻不回滚，次日不重复关已关条目；次日照常判定。验证：`automation-rules`"抖动的数据源""手改出配置不当的规则""同一天两种受阻原因"、`inbox`"规则到了上限"有测试。
- [x] 4.4 50 次翻转上限：第 51 次起只停写，一条 `observation_limit`，不冻结；次日各对象在自己下一次有采样时按窗口判定。验证：`automation-rules`"来回抖"有测试（恰好 50 次与 1 条上限事件；次日若仍越线不重开）。
- [x] 4.5 失败任务重试查分组：写事务里同分组有没结束的任务就 409 `group_busy`。验证：`automation-rules`"重试撞上同一故障"、`delivery-tasks`"失败的分诊任务重试撞上新故障"有测试。
- [x] 4.6 定时规则：`auto:` 接进 3.6 的核对函数；停机错过不补；分组键 `task:<角色>:<规则>:<项目>`，占用时跳过。验证：`automation-rules`"每天早上的汇总任务"、`scheduler`"停机错过定时规则"有测试。
- [x] 4.7 一跳与不响应自己。验证：`automation-rules`"分诊的产物"有测试。
- [x] 4.8 `raindown init` 与演示初始化写 `triage.yaml`、`review.yaml`。验证：两份文件能被约定加载器读取。
- [x] 4.9 求值细节：整批写完后判一次、按收到先后、迟到不参与、恢复对称。条件改了按新条件从头开始、窗口仍用没过期的采样，改回沿用旧状态。验证：`automation-rules`"一批里先坏后好""迟到的旧失败""改条件后"有测试，各带正向对照。
- [x] 4.10 实测每批读全部角色文件的开销（每秒 10 批、20 个文件），超过 50 毫秒才按内容摘要缓存。
- [x] 4.11 反转 `automation-not-enabled.test.ts` 的数据段。

**完成标准**：`automation-rules` 除正常日与审查规则生产入口外全部有测试；同批两对象越线带"去掉分组检查就失败"的改坏夹具；被拒和上限用例断言叫醒接收端计数为 0，正向对照为 1。

## 6. 建议与主管工具改名（难）

- [x] 6.1 主管旧工具改名 `supervisor_task_propose`：只改工具名，历史动作值、统计键、`task_proposal.*` 事件与收件箱来源不动；`mcp/src/server.ts` 按会话种类过滤（主管看不到新 `task_propose`）；`core/src/ops/binding.ts` 的能力与操作同节启用；`hub/src/ledger/tasks.ts` 的提示文字。验证：`task-proposal` 原场景加"旧名字不再给主管"有测试；旧账本（含主管动作值 `task_propose`）照常重放；按旧名搜一遍，只剩角色工具、历史动作值和本变更文档。
- [x] 6.2 角色工具 `task_propose` 与 `POST /v1/suggestions`：范围、执行人、约定、`from_task` 与 `replaces` 同项目且非试单、看不见按不存在、疑似密钥拒绝、20 条上限（同项目替换按净增量）、来源标记、`digest` 按入账内容。验证：`suggestions`"分诊后提修法""出自看不到的任务""取代"有测试；上限在第 20、21 条边界。
- [x] 6.3 列与看按当前范围再核；`GET /v1/suggestions/:id` 接受候选 `assignee`、`deliverable`、`readonly`，本人返回该组合的指纹；标题与理由走出口并在出口守卫里声明。提议人被移出项目后本人仍能看能批，详情写"提议的角色已不在这个项目"，指纹只给本人。验证：`suggestions`"移出项目后"、`role-visibility`"别人的建议"有测试。
- [x] 6.4 批准与驳回（本人专用；代交 `forbidden`、降级 `user_only`）：按同一组合重算指纹、`suggestion_changed`、批准与取代只有一个成功、同批写批准与任务、`checkAssignee`、`provenance_cleared`、`effect` 按 `kind`。验证：`suggestions`"人带的助手代批""执行人的范围变了""交付约定换了版本""执行人只能接只读任务""拿不勾只读的指纹批只读""批准时换了执行人"、`delivery-tasks`"四处指派一致"批准部分、`provenance`"批准摘标记"有测试；`suggestion_changed` 的测试先断言新旧指纹确实不同。
- [x] 6.5 收件箱来源 `suggestion`、`sug.<编号>`、关闭原因；策略 `suggestion.decide`。验证：`inbox`"建议生成条目"、`policy-engine`"agent 代批建议"有测试。
- [x] 6.6 现有页面上建议的保护："等你"里的建议卡片与条目只经出口显示目标、执行对象与自由文字，9B 只排版。验证：无资格读者在现有看板上看不到外部建议的原文。

**完成标准**：`suggestions` 全部场景有测试；守卫表建议五行实测。

## 7. 交付后自动审查（难）

- [x] 7.1 角色文件接受 `on: delivered`（审查规则的生产入口在本节开）；订阅 `task.submitted`（延后执行，`run.ts` 里组装与退出时取消）；触发条件（D15）；每次判定写 `automation.fired{ trigger: delivered }`；不补扫。验证：`post-delivery-review`"角色交了结果单""本人交的、规则主人交的""停机时没来得及审"有测试。
- [x] 7.2 一份结果单一张：新结果单入账的同一事务里，原任务所有没结束的旧审查 `task.auto_closed{ reason: superseded }` → `cancelled`（连同领取、提醒、待叫醒，与规则在不在、谁交的无关）；新审查由订阅触发、建单前核结果单仍是最新；失败的旧审查不能重试（`invalid_transition`）；旧持有人再交 409 `claim_inactive`；到上限不新开，原任务页写明。验证：`post-delivery-review`"退回后重交""规则删了也会取代""失败的旧审查不能再试"有测试，含到上限的一组；反例：暂停订阅并在原提交事务返回时直接读旧审查、领取、提醒和待叫醒，漏取代任一项即失败；再验两个提交回调倒序时只开最新审查。
- [x] 7.3 P9：审查持有人不能是被审结果单的交单人，领取及之后每次动作都核。验证：`post-delivery-review`"交单人来审自己"有测试。
- [x] 7.4 交了就结束：同一写批次 `task.submitted` → `task.checked` → `task.auto_closed{ review_submitted }`；领取与结果单 `auto_closed`；同一份重交返回原回执；关闭提醒；其他结局照现有规则。验证：`post-delivery-review`"交了就结束""审查任务提问""分诊任务不自动结束"、`delivery-tasks`"审查任务不停在等你验收""审查自动结束后网络重交"、`role-onboarding` 原场景有测试；只是约定名叫 `review` 的普通任务不自动结束。
- [x] 7.5 审查不改变原任务：等订阅完成后比较原任务事件序列与实际批准记录（`merge_request.approved` 等）前后逐条相同；代码里没有"读审查结论再做动作"的路径（守卫：审查约定字段名在 `hub/src` 只出现在显示代码）。验证：`post-delivery-review`"审查说可以""不等审查就签收""审查任务不会再触发审查"（用第二名独立审查者 r2 匹配 `review`，避免"不响应自己"掩盖二跳）、"原任务带外部内容"有测试；正向对照：签收原任务后出现 `task.accepted`。
- [x] 7.6 反转 `automation-not-enabled.test.ts` 的审查段。

**完成标准**：`post-delivery-review` 全部场景有测试；"签收审查"之类说法搜一遍为零。

## 8. 日报（难）

- [x] 8.1 纯函数 `buildDailyReport`（D16）：日期取计划时刻前一天；计划与手动分列、没测成单列、统计到当天结束（补末端空档、跨日空档按当天裁剪）、应有次数只在能证明时写、空档"几点到几点没有数据"（含前一天最后一条，最多 5 段）、连续没有数据超过 2.5 倍才算理由、不推算原因、资料不足（没样本、建库时间晚于统计日零点、晚补超过保留期）；对象写摘要。验证：`daily-report`"停机错过""跨过午夜才补""数据过期后日报还在""有空档的一天""资料不足"有测试；零星一次没测成只计数不进收件箱；新数据源半天、当天改间隔、从未推过、手动探测挤掉最早的计划采样各一例，都不写错误的应有次数。
- [x] 8.2 `report:daily` 取代 `inbox:digest`；`attention` 为真时同批写 `report.daily` 与 `rpt.<日报日期>`（新前缀；日报自己的旧条目不算理由），只关策略、巡检、重试三类，不关仍卡住的任务；全部正常的文案另判；日报出口在出口守卫里声明。验证：`inbox`"全部正常的一天"、`daily-report`"全部正常"有测试；`scheduler` 的四命名空间集成通过；旧摘要不再发送（推送计数）；原摘要测试按新行为改写，提交说明逐条写明；升级用例：数据目录里已有当天的旧 `dig.` 条目时，新日报照常生成、不撞号。
- [x] 8.3 `GET /v1/reports/daily`、`raindown report show [--date|--today]`。验证：`daily-report`"看今天到现在"有测试；守卫实测。

**完成标准**：`daily-report` 全部场景有测试；按"每日摘要""08:30 推送摘要"搜一遍只剩改写后的说法。

## 9A. 网页：项目、数据源、日报（易）

- [x] 9A.1 导航四项与"新建任务"按钮（项目页预选项目），改写 `hub/test/ui-board.test.ts` 第 246 行那组断言并按"新建任务"在 `hub/test` 搜一遍；`/ui/projects`、`/ui/projects/<id>`、`/ui/sources/<id>`、`/ui/reports/<日期>`、面包屑；写表单沿用同源检查与会话 Cookie。验证：`task-board-web`"导航是四项""从导航进到数据源""监测中断的显示""被引用的数据源不能删"在真实挂载的应用上有测试；每个新表单的跨站提交被拒。
- [x] 9A.2 数据源页：接入密钥一次性结果页（同角色凭据，不缓存、刷新后不再显示明文）、上传 JSON Lines、"再探一次"；对象名只在有效采样里显示。
- [x] 9A.3 `hub/test/web-wording.ts` 加禁用词（`origin`、`subject`、`provenance`、`readonly`、`automation`、`fingerprint`），错误按错误码换成"发生了什么、接下来做什么"。验证：含禁用词的故意违规页面证明守卫会失败。
- [x] 9A.4 浏览器走查（Ego Lite）：从首页点进数据源页、日报页，看地址栏与标题，手机宽度与深浅色各一次。

**完成标准**：`task-board-web`"顶层导航""项目页与数据源页"与日报页部分有测试；走查结论写进合并请求。

## 9B. 网页：角色、建议、任务页与看板（易）

- [x] 9B.1 新建角色表单的"能读外部内容"（选中时"建任务"变灰）；保存时服务端核组合，被拒不改文件；角色页只显示、不能改；自动化区。验证：`task-board-web`"新建能读外部内容的角色"有测试，断言真实浏览器发出的请求体与文件结果（变灰的复选框不随表单提交，不能静默关掉已有能力：编辑页不出现这种组合）。
- [x] 9B.2 建议页：改执行人、约定或只读后重新取指纹；内容变了的提示。验证：`task-board-web`"先改执行人范围再批"有测试（刷新后先被拒，恢复项目或换人后才成功）。
- [x] 9B.3 任务页与看板：只读、自动开出、观察、审查一节（按结果单显示六种状态与"没有审查记录"）、链接回建议、看板三个小标；取证与签收确认、外部折叠、持有人提示已在 3、5 上线，这里只排版。验证：`task-board-web`"被审查的任务"有测试；3、5 的断言不改仍通过。
- [x] 9B.4 看板"等你"里的待批建议卡片（三种排列、项目筛选、批准后消失）。验证：`task-board-web`"待批的建议在等你里"三种排列各断言一次。
- [x] 9B.5 新建任务页"只读"与指错执行人的说明。验证：`task-board-web`"指给能读外部内容的角色没勾只读"有测试。
- [x] 9B.6 浏览器走查同 9A.4。

**完成标准**：`task-board-web` 剩余场景有测试；可见文字守卫通过；走查结论写进合并请求。

## 10. 演示与文档统稿（易；靶子目录检查为难）

- [x] 10.1 `bun run demo init` 建 D19 的数据源、角色（含 `aa`）、约定（含 `demo-fix.yaml`），签发各角色凭据与 `demo-feed` 的一把接入密钥，路径写进 `state/demo-roles.env`（不含明文）；`scripts/demo-target.ts` 与 `bun run demo target [ok|fail]`，沿用"拒绝默认数据目录"。验证：`demo-environment`"靶子拒绝默认数据目录"有测试（直接指向与符号链接两种）；`demo-roles.env` 里没有任何明文（按凭据文件内容逐个搜）。
- [x] 10.2 `scripts/demo-bot.ts` 加 `--task <编号>`（只领这一张，避免领走别的），按约定字段交固定文字（`general`、`demo-fix`、只读的分诊与审查）；扮演 `triage-bot` 时提一条建议；`bun run demo env` 输出靶子地址和推送示例（只给文件位置）。验证：`demo-environment`"当场演示一次故障""当场演示取证没通过"在演示目录用假时钟跑一遍的测试。
- [x] 10.3 文档统稿：`docs/observations.md`（数据源、收数据、接入密钥、探测、监测中断、规则三句话与固定限额、分诊、审查、建议、日报、能读外部内容）；合并 2–8 各节写的命令说明；`docs/prd.md` §3 改为"账本一个数据库文件，搜索索引和临时数据各一个可以随时丢弃的文件"；`docs/private-network.md`（只转发 `/v1/data/<标识>`）；迁移说明（升级时两张投影表在一个事务里重建）。验证：文档守卫通过；按旧说法清单搜一遍为零；照抄命令在全新临时目录跑过。

**完成标准**：`demo-environment` 新增场景有测试；合并请求列出跑过的命令。

## 11. 不开模型的端到端测试（难）

用 `scripts/observations-e2e-hub.ts`（照 `scripts/bot-access-e2e-hub.ts`：子进程中枢、假时钟）与本机临时靶子。**推进规则**：无预热时从目标日前一天 23:59:59 起逐个计划时刻推进，每步等采样入库、写入队列与延后订阅清空（读事件序号与队列长度）再读数，不靠固定睡眠。计数器：`PATH` 前放 `claude`、`codex` 两个假程序（被调用时写标记文件）、叫醒接收端、派工、主管唤醒；"0 次模型调用"= 全部为 0 且标记文件不存在；**每个计数器各有一次正向对照**（两个假程序各被一张对应任务触发一次）。

- [x] 11.1 验收 1（纯探测的正常一天）：只有一个每 5 分钟探测的数据源 `site`（靶子一直 200）和 `triage-bot` 的分诊规则；没有主管、定时规则和遗留条目；从 D 前两日 23:59:59 开始，先运行满前一整天再取 D，前置日产生的旧日报自身不触发新提醒。断言（按日期过滤）：D 日计划采样 288 条；新任务、`observation.*`、`automation.fired`、收件箱新条目、推送、模型调用各 0；D 日账本里只有前一天的 `report.daily`、备份和启动类事件（逐类列出）；D+1 08:30 后 `report.daily{date: D}` 恰好 1 条、`attention: false`，日报页"这一天一切正常"。正向对照：次日让靶子回 503 三次，出现 1 张任务。
- [x] 11.2 验收 2（同一故障 100 次 = 1 张，跨重启）：n=3，靶子回 503；推进 50 次探测、停中枢、启动、再推进 50 次（停机期间与重启后第一次真实 503 分开记，控制下一计划时刻）。断言：第 3 次开 1 张，之后 97 次保持；`opened` 1、`attached` 0、`task.observed` 0；失败采样 100 条；重启前后 `monitor_states` 相同；叫醒接收端恰好 1 次（接收端已配置）。再让靶子恢复 3 次、任务未结束时再坏 3 次：`attached` 1、观察 2（恢复、又出现）。另一组推送规则 n=1、对象 a、b 各坏一次：1 张任务、1 次 opened、1 次 attached。
- [x] 11.3 验收 3（伪造的内部来源改不了来源）：`feed` 的接入密钥发三种伪造（400 零写入、200 仍为外部、写内部 403 零写入）；再给足有效失败采样让外部规则越线开单；安排一个能看见这张任务、能进项目、没有动手能力、只是不能读外部内容的角色领取 → 403 `external_task`；正向对照：外读角色领取成功。
- [x] 11.4 验收 4（审查意见不是验收也不是合并的批准）：aa 交 `general` 结果单 → reviewer 的 1 张审查；第二名审查者 r2 的规则匹配 `review`；等订阅完成；reviewer 交"没发现问题"：同批 `task.auto_closed`、审查 `done`、没有 `task.accepted`、"等你"与收件箱条目数不变；原任务事件序列与批准记录前后逐条相同；r2 没有收到二跳审查。正向对照：签收原任务后出现 `task.accepted`；r2 对一份普通 `review` 约定任务的结果单会开审查。
- [x] 11.5 验收 5（外部阅读角色不能配写权限或密钥）：feed-reader 经网页、命令行、接口三条路加 `task_create` 都 `invalid_role`、文件与提交不变；改 `reads_external` 被拒；手改后 `role_unavailable`；叫醒密钥值与引用名不在它任何成功返回里，接收端正向确认收到密钥；作为内部数据源写入者被拒。
- [x] 11.6 验收 6（到期被清、账本与知识库无原文）：保留 2 天的数据源写入运行时标记串；到期前主文件或 `-wal` 命中标记串（正向对照），账本全部事件、账本备份、`brain/`、`raw/`、中枢日志里找不到；推进 2 天加 1 小时后 `data_query` 查不到、下一次定时清除并成功截断后两个文件都找不到；停机跨过到期再启动，监听前直接查底表已删；备份文件存在、能打开、含一条已知账本事件。
- [x] 11.7 验收 7（监测中断不开"对方挂了"的任务）：三组——中枢停机 2 小时（靶子同时回 503）、连续 4 次计划探测密钥缺失、推送类有过采样后超过 2.5 倍没收到。断言：状态"监测中断"并写"自 <时间> 起没收到新数据"（密钥缺失组写原因）；没有越线、新任务、叫醒；第二天日报 `attention: true`，真实空档写"几点到几点没有数据"，密钥缺失组只列没测成的次数和原因、不虚构空档，收件箱 1 条日报条目。另一组"失败 2、停机 1 小时、失败 1"不越线，再失败 2 次越线。
- [x] 11.8 补充 A（审查任务的其他结局）：提问 → 等你回答；报卡住；有叫醒却没人领 → 到时转给你；领取到期 → 等你安排后重领；报失败 → 重试后再交、自动结束。
- [x] 11.9 补充 B（中枢取证）：靶子暂停响应，交结果单后先拿到回执再放行；关掉同一时刻的计划探测；记"没通过"；三个签收入口不带确认都 409 且账本不变，带所见尝试与状态成功；恢复后再查一次通过、普通签收成功；真实乱序（S1 挂住、S2 完成、再放 S1）不改 S2 的状态；结果单入账后立即停机、重查中停机各一次，重启后第 1/第 2 次作废、显示"没测成（Raindown 检查中途停了）"、不自动补查；密钥缺失记"没测成"。取证前后采样行数不变、没有观察事件。
- [x] 11.10 补充 C（手建只读）：本人建只读任务指给外读角色，它能领能交；不勾只读当场 403 `external_reader_limit`；重试、换手转给、批准建议三处同样；角色直接调接口带只读 403 `user_only`；角色会话里没有能带只读的工具；带叫醒密钥的外读角色跑通试单；每个失败用例断言没有任务和文件变化。
- [x] 11.11 失败输出检查：让一个靶子返回含独立标记的响应体并确认读取器真的收到了它；故意改坏 11.3 与 11.6 的一个断言在子进程里跑，先断言子进程非零退出，再在捕获的全部输出（含异常栈）里搜不到接入密钥明文、采样标记串和响应体标记。

**完成标准**：七项验收与 A、B、C 各一个 `describe`、各有正向对照；全套 2 分钟内跑完。

## 12. 演示环境手工验收（难，主管亲自核对证据）

**前置**：`bun install` 完成。只用新建的临时目录，不碰 `~/raindown-home`、`~/flow-home` 和全局配置；不需要模型。全部命令在仓库根目录、同一个 zsh 窗口里按顺序执行。

- [x] 12.1 准备。先单独运行这一行，看到"临时目录就绪"才往下：
  ```sh
  T="$(mktemp -d /tmp/raindown-obsXXXXXX)" && test -d "$T" && mkdir "$T/home" && export T && readonly RD_RUN_ROOT="$T" && echo "临时目录就绪：$T"
  ```
  然后：
  ```sh
  export REPO="$PWD" RAINDOWN_DEMO_HOME="$T/demo" RAINDOWN_DEMO_PORT=17487
  dm() ( env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun run --cwd "$REPO" demo "$@" )
  rd() ( env -i HOME="$T/home" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun "$REPO/packages/cli/src/main.ts" "$@" )
  stopall() {   # 只停本次启动的进程，每个最多等 10 秒
    for p in "${HUB_PID:-}" "${TARGET_PID:-}"; do
      test -n "$p" || continue
      kill "$p" 2>/dev/null || true
      for i in {1..50}; do kill -0 "$p" 2>/dev/null || break; sleep 0.2; done
      kill -0 "$p" 2>/dev/null && { echo "进程 $p 10 秒内没有退出，保留 $RD_RUN_ROOT 供排查"; return 1; }
    done; return 0
  }
  cleanup() {
    stopall || return 1
    case "${RD_RUN_ROOT:-}" in /tmp/raindown-obs?*) test "${T:-}" = "$RD_RUN_ROOT" && test -d "$RD_RUN_ROOT" && rm -rf "$RD_RUN_ROOT" && echo "已清理 $RD_RUN_ROOT";; *) echo "没有记下本次创建的目录，没有删除";; esac
  }
  if lsof -nP -iTCP:"$RAINDOWN_DEMO_PORT" -sTCP:LISTEN || lsof -nP -iTCP:"$((RAINDOWN_DEMO_PORT+1))" -sTCP:LISTEN; then
    echo "端口被占用，换端口再初始化"
  else
    dm init && . "$RAINDOWN_DEMO_HOME/state/demo-roles.env" && echo 初始化完成 || echo "初始化失败，到此为止，目录保留在 $T"
  fi
  ```
  看到"初始化完成"才继续：
  ```sh
  # 靶子和中枢直接启动、不经上面的函数：经函数启动时记下的是外层 shell，停掉它中枢还在跑。
  env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun "$REPO/scripts/demo.ts" target >"$T/target.log" 2>&1 & TARGET_PID=$!
  env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun "$REPO/scripts/demo.ts" start >"$T/hub.log" 2>&1 & HUB_PID=$!
  for i in {1..100}; do curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1 && break; kill -0 "$HUB_PID" 2>/dev/null || break; sleep 0.2; done
  kill -0 "$TARGET_PID" 2>/dev/null && kill -0 "$HUB_PID" 2>/dev/null && curl -fsS "http://127.0.0.1:$((RAINDOWN_DEMO_PORT+1))/healthz" >/dev/null && curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null && echo 中枢就绪 || { stopall; echo "中枢没起来，到此为止，日志在 $T/hub.log"; }
  ```
  看到"中枢就绪"才继续：`rd source list && rd role show triage-bot`。
  端口被占用时把 `17487` 换成另一个空闲端口（同时检查下一个端口）再从头来。预期：列出 `demo-site`（内部）与 `demo-feed`（外部）；`triage-bot` 显示规则"demo-site 连续失败 3 次 → 分诊"。网页：运行 `dm ui`，把输出的一次性链接在浏览器打开（60 秒内有效）。
- [x] 12.2 伪装来源被拒：
  ```sh
  (umask 077; printf 'Authorization: Bearer %s\n' "$(cat "$FEED_KEY_FILE")" >"$T/feed-header")
  curl -sS -o /dev/null -w '%{http_code}\n' -H @"$T/feed-header" -H 'Content-Type: application/json' \
    --data '{"samples":[{"status":"fail","text":"演示","origin":"internal"}]}' "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/data/demo-feed"
  curl -sS -o /dev/null -w '%{http_code}\n' -H @"$T/feed-header" -H 'Content-Type: application/json' \
    --data '{"samples":[{"status":"ok","text":"演示"}]}' "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/data/demo-site"
  rd data query demo-feed
  ```
  预期：400、403；查询里没有这两次的写入。
- [x] 12.3 故障与去重：`dm target fail`，等 3 分钟。预期：看板出现 1 张"只读"的分诊任务，任务页写"由 triage-bot 的规则自动开出"。记下编号 `TASK=<编号>`，然后 `dm bot triage-bot --credential-file="$CRED_TRIAGE_BOT" --once --task "$TASK"`。预期：结果单交上、有一条建议。再等 3 分钟：仍只有这 1 张，"观察"一节不增加，数据源页多了失败采样。`dm target ok`，等 3 次计划探测成功后任务页多一条"恢复"。
- [x] 12.4 建议：在"需要我的"里打开建议，在"换一种建法"里选执行人 `aa`、点"按这个重新看"；另开一个标签把执行人 `aa` 的项目从 `ws/demo` 换成 `ws/demo-other`（保留至少一个项目）；回到建议页点批准。预期：页面写明"刚才点击批准时，所选角色或交付约定已经变了，这次没有批准，也没有建任务"和原因；刷新后没有批准按钮，写明执行人不能进这个项目；把 `ws/demo` 加回 `aa`、刷新后批准成功，生成一张链接回建议的任务。
- [x] 12.5 交付后审查：`rd task new 审查演示 --workspace ws/demo --assignee aa`，记下 `T2=<编号>`；`dm bot aa --credential-file="$CRED_AA" --once --task "$T2"`。预期：出现一张 `reviewer` 的审查任务，记下 `R=<编号>`；原任务页"审查"一节写"审查还没交，你可以现在签收"。`dm bot reviewer --credential-file="$CRED_REVIEWER" --once --task "$R"`。预期：审查任务直接"完成"，任务页写"由 Raindown 自动结束，不需要你签收"，看板"等你"里没有它；原任务仍等你验收、显示审查意见；签收原任务成功。
- [x] 12.6 中枢取证：`dm target fail`；`rd task new 修复演示 --workspace ws/demo --assignee aa --deliverable demo-fix`，记下 `T3`；`dm bot aa --credential-file="$CRED_AA" --once --task "$T3"`。预期：任务页写"自动检查：没通过（第 1 次）"；`rd task accept "$T3" --submission-id <页面上的提交编号>` 返回 `evidence_not_passed`；`rd task accept "$T3" --submission-id <提交编号> --accept-unverified --evidence-attempt 1 --evidence-outcome fail` 成功，签收记录写"签收时中枢取证：没通过（已确认）"（网页上写"签收时自动检查：没通过（已确认）"）。再建一张同样的任务走到"没通过"，`dm target ok` 后 `rd task evidence <编号>`，页面变为"通过（第 2 次）"，不加确认签收成功。
- [x] 12.7 手建只读：网页新建任务页指给 `feed-reader`、不勾"只读"提交。预期：页面写明怎么改、没有建任务；勾上后建成，记下 `T4`；`dm bot feed-reader --credential-file="$CRED_FEED_READER" --once --task "$T4"` 能领能交。
- [x] 12.8 外部阅读角色不能动手：`rd role edit feed-reader --can task_create`、`rd role edit feed-reader --reads-external false`。预期：都是 `invalid_role` 并写明原因；角色页上"能读外部内容"只显示不能改。
- [x] 12.9 监测中断：`kill "$HUB_PID"; for i in {1..50}; do kill -0 "$HUB_PID" 2>/dev/null || break; sleep 0.2; done; kill -0 "$HUB_PID" 2>/dev/null && echo "中枢没停下，到此为止"`（没出现这句才继续），`lsof -nP -iTCP:"$RAINDOWN_DEMO_PORT" -sTCP:LISTEN` 没有输出，等 5 分钟，用 12.1 里启动中枢的那一行再启动（`HUB_PID` 换成新的），按 12.1 第二段的循环等到"中枢就绪"后立刻运行 `dm ui` 重新登录（重启后要重新登录）、打开数据源页，要赶在下一个整分钟的探测之前。预期：显示"监测中断"和"自 <时间> 起没收到新数据"，不写原因；没有新的分诊任务；`rd report show --today` 写出这段没有数据的时间。
- [x] 12.10 日报：`rd report show --today`。预期：按项目分节，写明监测次数、没有数据的时段、自动化开了几张、在等你的事；与数据源页、任务页一致。
- [x] 12.11 清理：`cleanup`。预期："已清理 /tmp/raindown-obs…"；`lsof` 两个端口都没有监听。

**只能靠端到端测试的**：跑满一天、数据到期清除——证据指向 11.1、11.6。

**证据**：每项写进合并请求：命令（密钥位置用占位）、时间、相关事件的类型与序号、页面文字；不贴密钥和采样原文。

## Workflow follow-up

- 第 12 节通过后归档本变更；下一个变更开工前先读 1A.10 列出的共用结构。
