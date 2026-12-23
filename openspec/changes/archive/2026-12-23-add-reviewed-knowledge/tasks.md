# Tasks

## 分工与依赖

每节一个人、一个合并请求。"难"的节由主管亲自验收：读 diff、自己跑测试、逐条核对完成标准。"第 4 步"指 `add-observations-and-triage`。依赖按第 4 步分支 `ustclhx/ot-4`、`ot-6`、`ot-7` **实际改动的文件**排（见"共改文件"）。

| 节 | 内容 | 难度 | 依赖（必须先合并） | 能否现在开工 |
|---|---|---|---|---|
| 1A | 定死数据结构（纯函数，不接线）：四级路径与规范形式、各级头部模式、链接解析、P10/P11 判定、规范适用与预算、技能树编号与固定记录、经验的选取与打包、只读窄 git 函数 | 难 | — | **能** |
| 3 | 巡检纯函数：八类判定、优先级、稳定排序、最小正反样例（不接命令行） | 易 | 1A（从 1A 的分支开，1A 合并后合并） | **能** |
| 4 | 任务说明新布局的纯函数：新顺序、观察后移、置顶收短、规范 3072 / 技能 512 / 目标 1000、壳的上界断言（不改 `brief.ts`） | 难 | — | **能** |
| 1B | 知识库换成四级并接线：枚举、校验、写入口按级裁决与写入矩阵、`index.md`、`log.md`、`brain/AGENTS.md`、简报/资源/受管区块、默认读取跳过外部调研、托管上下文解析器、读取上下文与公开视图、旧提案停用并删除、主管决策新路径、`kb validate` 换成巡检、`doctor` 旧库提示、模式注册 | 难 | 1A、3；第 4 步第 4、6、7 节 | 否 |
| 2 | 外部调研的存储与四处隔离：写入函数、两张单独的索引表、`kb_search research`、`kb_get` 外部调研分支、托管上下文隔离复验、出口守卫登记、两份库对照的隔离守卫 | 难 | 1B | 否 |
| 5 | 规范与技能随任务固定：快照、`task.created.knowledge`、全部建单入口、合同 `skills`、`kb_get … task`、任务说明接线（含观察后移）、`norm_budget_exceeded` | 难 | 2、4；第 4 步第 8 节 | 否 |
| 6 | 知识差异：共用三处加成员、按种类判能力、提/看/批/驳/取代与补完、写锁覆盖驳回与取代、本人写入命令、`kb_base_changed` | 难 | 5 | 否 |
| 7 | 开放角色写外部调研：能力 `kb_research` 与 P10、`POST /v1/kb/research`、`research_full`、本人命令 | 难 | 6 | 否 |
| 8A | 日报的知识一段：`report.daily.knowledge`、新问题比对、截断语义、理由（不含页面） | 难 | 1B、3；第 4 步第 8 节 | 否 |
| 8B | 网页：导航、知识页各页、整理入口、建议页只批或驳与"补记批准"、任务页规范与技能与"已有新版"、新建任务选技能、角色页经验与两项能力、日报页知识一行 | 易 | 5、6、7、8A；第 4 步 9A、9B | 否 |
| 9 | 演示与文档：演示知识样例、整理员样例跑到提出差异、demo-bot 三个开关、`docs/knowledge.md`、`docs/demo.md`"知识"一节、PRD §6.1 五项改六项、受影响文档 | 易 | 8B；第 4 步第 10 节 | 否 |
| 10 | 不开模型的端到端测试，逐条覆盖七项验收 | 难 | 1A–9 | 否 |
| 11 | 演示环境手工验收（从全新临时目录开始） | 难（主管亲自核对证据） | 10 | 否 |

**合并顺序**（design D19）：现在 1A、3、4 并行（3 从 1A 的分支开）；之后 1B → 2 → 5 → 6 → 7；8A 在 1B、3 与第 4 步第 8 节之后，与 2、5、6、7 并行；8B → 9 → 10 → 11。后合并的一方解决冲突并重跑全部检查。

**现在能开的三节为什么不撞第 4 步**：1A、3、4 只新建文件（`core/src/kb/*`、`core/src/principals/brief-layout.ts` 与各自测试），只读引用 `core/src/git.ts`、`core/src/principals/brief.ts`、`core/src/provenance/`、`core/src/suggestions/` 的现有导出，不注册进 `core/src/schema/index.ts`（第 4 步第 4、6 节在改），不生成 `schemas/`，不挂路由。ot-4/6/7 都没有改 `principals/brief.ts`、`core/src/git.ts`、`search/*`、`entries.ts`、`cli/src/commands/kb-validate.ts`。

**中间版本**（每节合并时有断言证明，放在 `hub/test/kb-not-enabled.test.ts`，1B 建立，之后只追加、不放宽）：
- 1B 起：没有知识提案流程（旧的 `kb_propose` 本机操作、`kb_proposals_*`、`raindown kb proposals …`、收件箱提案监听都不存在，调用返回未知操作或未登记路由）；角色文件写 `can: [kb_propose]` 或 `can: [kb_research]` 由**现有能力白名单**拒绝（不加专用拒绝表、不加专用文案），正向对照：同一个角色写一个已开放的能力保存成功；默认读取完全跳过 `research/`（目录里放一条外部调研和一条坏的外部调研，默认检索、字段查询、简报、受管区块、`index.md` 的输出与删掉这两条后的同一请求逐字节相同）；可信条目对非本人只给公开视图。
- 2 起追加：外部调研只能由写入函数产生；`POST /v1/kb/research` 不存在；`kb_search research: true` 对无资格身份返回固定空节；读出口已登记。
- 5 之前：`task.created` 不带 `knowledge`（经真实建单接口建一张，断言事件里没有这个键；正向对照：`brain` 当前提交里确有一条适用规范）。5 合并时把这一段改为"带"，提交说明写明反转。
- 6 合并时反转 `kb_propose` 段；7 合并时反转 `kb_research` 段。
- 1B 到 6 之间，本人修改可信级的方式是直接改 `brain/` 文件并提交；`kb validate` 按新格式报。

**每节合并的条件**：`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过（改了模式先 `bun run schemas:gen`）；`gitleaks dir --no-banner --redact packages docs scripts` 无发现；自动检查与合并后主分支流水线成功。现有测试不删、不放宽；有意改变的行为（条目格式、旧提案、导航、`log.md` 操作类型、任务说明里观察的位置）改写断言并在提交说明逐条写明。测试只用临时目录与临时 `RAINDOWN_HOME`，不碰 `~/raindown-home`、`~/flow-home`、`~/Library/LaunchAgents` 与全局配置。

### 共改文件、收口人与接缝

下表是唯一依据。"第 4 步"列写的是第 4 步改它的节（4、6、7 是已在分支上的实际改动，8 及以后是规划）；有值的文件，本变更只能在那一节合并之后改。

| 文件 | 本变更改它的节（按合并先后） | 第 4 步 | 接缝 |
|---|---|---|---|
| `core/src/kb/`（新目录：`paths.ts`、`schema.ts`、`links.ts`、`access.ts`、`norms.ts`、`skills.ts`、`experience.ts`、`git-read.ts`、`patrol.ts`） | 1A 建立（`patrol.ts` 由 3 建立）→ 1B 接线 → 2（`access.ts` 接读取）→ 5（`norms.ts`、`skills.ts` 读快照） | — | 1A 定死导出的类型与签名，后面只填实现 |
| `core/src/principals/brief-layout.ts`（新） | 4 建立 → 5 接进 `brief.ts` | — | 5 只调用 4 的布局函数 |
| `core/src/principals/brief.ts` | 5 | — | 改 `taskBriefSchema` 会改生成的 `tasks-show` 响应模式，所以放到 5 |
| `core/src/schema/entries.ts`、`core/src/entries.ts`、`core/src/validate.ts`、`core/src/frontmatter.ts`、`core/src/templates.ts` | 1B 独占 | — | 1B 之后旧类型不存在 |
| `core/src/schema/index.ts`（模式注册）、`schemas/kb/*`（生成） | 1B（注册 1A 的四级模式）→ 5、6、7（各自协议模式） | 4、6 | 后合者在新主分支 `bun run schemas:gen` |
| `core/src/doctor.ts`、`core/src/init.ts` | 1B（旧库提示、`brain/AGENTS.md` 模板） | 4 | |
| `core/src/write/*`（`commit.ts`、`index.ts`、`decision.ts`、`index-md`、`log`） | 1B（按级裁决、矩阵、`decision.ts` 新路径）→ 2（`research.ts`）→ 6（批准写入、标记行、三处一致检查） | — | 新写函数必须登记进写入矩阵，否则 `kb-write-matrix.test.ts` 失败 |
| `core/src/search/*`、`core/src/schema/search.ts`、`core/src/ops/search.ts`、`core/src/ops/operation.ts` | 1B（新格式、默认枚举跳过 `research/`、读取上下文、索引版本 +1）→ 2（两张表、`research.ts`、`research` 参数、索引版本 +1）→ 5（`kb_get` 的 `task`）→ 6（"只给角色"的操作标明） | — | 只有 `search/research.ts` 引用两张外部调研表 |
| `core/src/ops/workspace.ts`、`core/src/agents-sync/*` | 1B 独占（2 只加断言） | — | |
| `core/src/ops/index.ts`、`core/src/ops/binding.ts` | 1B（删旧 `kb_propose`、`kb_proposals_*`）→ 6（角色 `kb_propose`、`kb_write`、`kb_remove`）→ 7（`kb_research`、`kb_research_add`、`kb_research_remove`） | 6 | 角色工具表、工具映射、说明表三处同步 |
| `core/src/proposals/`、`core/src/ops/proposals.ts`、`hub/src/inbox/proposals.ts` | 1B 删除 | — | 删除的旧测试逐条列出，写明由哪条新测试或哪个"中间版本"断言替代 |
| `core/src/inbox/schema.ts`、`hub/src/inbox/{actions,reactor}.ts` | 1B（删 `proposal` 分支，来源枚举保留）→ 6（知识差异条目） | 6（`inbox/schema.ts`）、7（`reactor.ts`） | |
| `core/src/policy/actions.ts` | 1B（删 `proposal.decide`）→ 6（`kb write|remove` → `kb.write`）→ 7（`kb research add|remove` → `kb.write`） | 6 | |
| `core/src/ledger/events.ts` | 1B（`task_proposal.created.decision_path` 写入收口只收 `internal/decisions/`）→ 5（`task.created.knowledge`）→ 6（建议 `kb_diff` 写入收口）→ 8A（`report.daily.knowledge`） | 8 | 重放只验结构；后合者 `schemas:gen` |
| `core/src/ledger/protocol.ts`、`core/src/ledger/task.ts` | 2（`kb-search` 响应加 `research`）→ 5（合同 `skills`、`norm_budget_exceeded`）→ 6（`kb_base_changed`）→ 7（`research_full`、新接口模式） | 4、6 | 外部请求模式不加中枢计算的字段 |
| `hub/src/supervisor-tools/task-proposals.ts` | 1B（新路径、旧路径提案在建任务前拒绝） | 6 | |
| `node/src/claude-sdk.ts` | 1B（免审批名单删 `kb_propose`） | 6 | |
| `node/src/codex-orca/spec.ts` | 1B 接线，2 补隔离断言 | — | |
| `hub/src/kb/` | 1B（读取上下文、公开视图）→ 2（P11、`confirmRoleRead`）→ 5（`task` 参数） | — | |
| `cli/src/commands/kb-validate.ts`、`cli/src/commands/index.ts` | 1B（`kb validate` 换成 3 的巡检）→ 6（跳过只给角色的操作） | — | |
| `hub/src/delivery/service.ts`、`hub/src/delivery/hub-task.ts`、`hub/src/automation/index.ts`、`hub/src/automation/review.ts`、`hub/src/ledger/tasks.ts` | 5（建单前取快照、同步段构造 `knowledge`、说明组装） | 4、6、7 | 共用纯函数从同一份快照构造；"采样已写入"到"写账"之间不插入等待 |
| `hub/src/ledger/{schema,apply,store}.ts` | 5（是否加 `tasks` 的规范副本列由实测定）→ 6（建议 `kb_diff` 投影） | 4、6、7（`store.ts`） | 照第 4 步的补列清单 |
| `core/src/principals/{types,load,file,write,permits}.ts` | 6（`kb_propose`）→ 7（`kb_research`、P10） | 4、6、7 | 能力表只加成员 |
| `core/src/suggestions/`、`core/src/provenance/`（★第 4 步共用） | 6 独占 | — | 只加成员，`core/test/shared-contracts.test.ts` 守着 |
| `hub/src/suggestions/{routes,service}.ts` | 6（按种类判能力、`kb_diff` 分支、驳回与取代持写锁、补记批准） | 6 | |
| `hub/src/server/run.ts`、`hub/src/app.ts` | 1B（去掉旧提案监听）→ 7（挂 `POST /v1/kb/research`） | 4、6、7 | 只加挂载与登记 |
| `hub/test/{guard-table.ts,guard-cells.ts,guard-harness.ts,role-visibility-guard.test.ts,route-registry.test.ts}` | 7（新接口一行） | 6 | 数字以第 7 节实测为准，文档里的数由守卫生成 |
| `hub/test/external-exit-guard.test.ts` | 2（`kb-search.research`、`kb-get` 外部调研分支）→ 6（建议详情 `kb_diff` 分支） | 6 | 只改本节的行 |
| `cli/test/{user-only-guard,mcp-parity}.test.ts` | 1B（删旧操作）→ 6 → 7 | 6 | |
| `hub/src/report/`（日报纯函数与生成） | 8A | 8 建立 | 只加 `knowledge` 段与一条理由 |
| `hub/src/ui/*`、`hub/test/web-wording.ts`、`hub/test/ui-board.test.ts` | 8B 独占 | 6（`app.tsx`、`role-views.tsx`）、7（`task-routes.tsx`、`task-views.tsx`）、9A、9B | 8B 改写导航断言 |
| `scripts/demo*.ts`、`docs/*`、`docs/prd.md` | 9 | 10 | |
| `hub/test/research-isolation.test.ts` | 2 建立 → 5 → 6 → 7 → 8A → 8B | — | 只追加路径，不放宽断言 |
| `hub/test/kb-not-enabled.test.ts` | 1B 建立 → 2 追加 → 5、6、7 各反转一段 | — | 只追加不放宽 |

`core/src/role-templates.ts`（第 4 步第 6 节在改）里主管提示词的 `last_verified` 字样不改，记为已知问题，主管删除时一起去掉（design D14）。

### 三类反复出现的问题，每节都要先防住

- **页面或文档说的与实际不符**：只锁影响协议、上限和路由的数字（规范正文 1500 字节、规范整节 3072、技能整节 512、目标至少 1000、置顶 600/400、经验 1024 字节与最近 5 张、外部调研 32 KiB / 500 条 / 1–365 天缺省 90、差异全文按级 4 KiB / 64 KiB、技能最多 3 个、3 个新错误码、普通角色六个工具、另开的能力六项、接口数与守卫格数），由守卫从代码常量生成或比较，不逐字绑定整段文案。改了说法后按旧说法搜一遍（"11 种条目类型""`scope: personal`""`data-source` 条目""`last_verified`""`project-card`""修改提案""`kb proposals`""`apply` 记录""runbook 允许 AI 直接写""事实类条目""需要我的"作为导航项、"78 个接口""702 格""四项能力""800 字节""2048"）。给人照抄的命令，写进文档前在全新临时目录里实际跑一遍。
- **目标坏了断言照样通过**：每个"被拒""查不到""与不存在相同""不出现""零次"都有正向对照；"逐字节相同"先断言两边非空、再断言其中一边等于期望值，并用**同一请求、两份库**比较，不拿不同标识的响应比较；等可观察的完成点（事件序号、写锁释放、提交号变化），不用固定睡眠；守卫带故意违规的夹具。
- **失败的测试把凭据或原文打进公开日志**：断言只比较状态码、错误码、布尔值、计数、标识和摘要；标记串比较前先算布尔值；像密钥的样例运行时拼接；角色凭据只从临时文件读。

## 1A. 定死数据结构（难，现在开）

只写类型、模式、纯函数与只读 git 函数，不改现有条目代码、不注册模式、不接中枢、不写账本。

- [x] 1A.1 `core/src/kb/paths.ts`：路径按组件判定级（`norm`、`internal`、`skill`、`skill_file`、`research`、`reserved`、`legacy`），只认规范形式（大小写、Unicode 归一、`.`/`..`、重复斜杠、尾斜杠、技能附件以外的条目文件须以 `.md` 结尾；附件每段只含小写字母、数字、点、连字符、下划线，首尾都不能是点，保留扩展名，整个附件标识最多 200 字符），名字规则（小写字母、数字、连字符，1–64，字母或数字开头），条目标识与路径互转，外部调研路径生成（随机源可注入）。验证：`knowledge-tiers`"只认规范形式，不跟随链接"的全部变体各一例；生成的路径再判定得到 `research`。
- [x] 1A.2 `core/src/kb/schema.ts`：四级头部的严格模式（resource 允许保留自定义字段，公共字段照验；design D2 全部字段与上限：规范正文 1500 字节、文件 4 KiB，其余可信文件 64 KiB，技能最多 50 个文件；`decision` 拒绝 `measure`/`judge_on`/`verdict` 并写明"这一项由决策度量那一步启用"；`enforced_by` 二选一；技能 `metadata` 只允许字符串；非笔记的内部知识至少一条不是外部调研的出处，单独标识这项语义错误供 3 判 no_source；外部调研的中枢填写字段），字段说明生成函数，JSON Schema 导出函数（本节不注册）。对照技能通行格式的公开说明核一次 `SKILL.md` 允许的键，不符时以公开说明为准，并同步改 design D2 与 `knowledge-tiers`。验证：每级每个必填字段缺失、每个上限的边界（1499/1500/1501 字节；4096/4097 字节；描述 1024/1025 字）、未知键、`note` 不要求 `sources`、非笔记只有外部调研出处被拒；错误说明不回显字段值（夹具值含标记串，断言说明里找不到）。
- [x] 1A.3 `core/src/kb/links.ts`：从正文与 `sources` 抽出链接（`[[标识]]`、相对 `.md` 链接、`sources` 里的条目标识与 `raw/` 路径；代码块与行内代码里的不算；`task:<编号>`、网址、"用户确认（日期）"不算），"可信正文链接外部调研"的判定，公开视图用的"去掉外部调研出处"。验证：围栏、缩进、行内代码各一例不算；`../norms/x.md` 解析到 `norms/x`；去掉外部调研项后与从没引用外部调研的条目同形。
- [x] 1A.4 `core/src/kb/access.ts`：`KbReader` 类型（`user`、`task`、`role`、`local`）、P10 与 P11 纯函数（输入是第 4 步的调用方描述与角色文件最小字段）、公开视图的构造（不含原始头部、文件摘要、字节数、提交号、写入者）。验证：逐行覆盖 design D7 的八种身份；缺省读取上下文按 `local`；`ws/global` 的外部调研只有范围里写了 `ws/global` 的有资格角色看得见。
- [x] 1A.5 `core/src/kb/norms.ts`：适用判定（`workspace`、`deliverables`、`effective_on` ≤ 当天）、排序、按"规范整节最终紧凑 JSON 增量（说明与事件两种序列化取较大者）"累加到 3072 字节的打包（放不下整条计入 `norms_omitted`，不截短）、预算检查（全部已批准规范当作同时生效；组合是出现过的项目加"其余项目" × 出现过的约定加"其余约定"；返回超了哪个组合、超多少）、`check` 生成（只有约定确实用了那个检查器或策略里确有那个动作才是 `checker`/`policy`）。验证：恰好 3072 放下、3073 不放；手改进来的超长规范计入 `omitted`；明天生效的规范今天不生效但算进预算；新项目落在"其余项目"桶；登记了检查器但约定没用它时是"需要人核对"。 按 D8 分别计两种序列化的完整字段增量，另验约定后加检查器、同一任务后改显示名，已批组合不溢出、已固定说明不变。
- [x] 1A.6 `core/src/kb/skills.ts`：技能根判定、树编号读取（经 1A.8）、固定记录 `{id, tree, version, description}`（描述短副本 ≤200 字节）、技能节按 512 字节分配（名字与版本必送、描述按余量截短）。验证：只改附件时树编号变、`metadata.version` 不变；删入口留附件判为无效技能；三个最长标识、三份最大合法显示版本、提示、空描述和 omitted: 0 合计 503 字节；另测无版本、超长版本、附件 run.sh 和 readme.md 往返不改名。
- [x] 1A.7 `core/src/kb/experience.ts`：从投影行选经验（同项目、`submitted_by = role:<标识>`、结果单 `accepted`、任务 `done`、此刻可见，排除试单、自动结束的审查、本人交的），按 `decided_seq` 倒序取 5 张，目标 120 字节、结论 200 字节按完整字符截断，整节 1024 字节；带来源标记的条目目标与结论只进 `data`。验证：design D11"不进经验的"每一类一个反例；签收后撤掉项目的那张不出现；截断不切坏多字节字符。
- [x] 1A.8 `core/src/kb/git-read.ts`：读提交号、按提交读文件、列树、读树编号四个窄函数（固定参数，路径先经 1A.1 校验，经现有 `core/src/git.ts` 调用，不改 `git.ts`）；静态检查 `core/test/kb-no-process.test.ts`：`core/src/kb/`、`core/src/search/`、`core/src/write/`、`hub/src/kb/` 不得直接或经 `execCommand`、`git()`、`Bun.spawn`、`node:child_process` 及其转导出启动进程，只允许 `git-read.ts` 的四个函数与现有统一写入口（逐处登记 write/brief.ts 的只读 git、commit.ts 和 secret-store.ts 的 reset、secrets.ts 的扫描调用，不豁免整个文件）。验证：故意违规的夹具（别名导入、转导出、`Bun.spawn`）各让检查失败，报错写明"知识模块不得启动子进程，请用 core/src/kb/git-read.ts 里的函数"；临时仓库里读到的树编号与 `git rev-parse <提交>:<路径>` 一致。 现有 git.ts 把输出解为 UTF-8，读 blob 后用实际对象编号核对重编码字节（可用 git hash-object --stdin），不能把替换字符当作非法字节的原文；另验合法 U+FFFD 与非法 UTF-8。

**完成标准**：上面每个模块有纯函数测试；没有改动任何已有文件；没有新挂载的路由；`schemas/` 没有变化。

## 3. 巡检纯函数（易，现在开，从 1A 的分支开）

- [x] 3.1 `core/src/kb/patrol.ts`：`patrolBrain(snapshot, registry)`（design D12）：输入是文件快照（工作区与提交分开构造，带可执行位）、`raw/` 存在的路径集合、登记表与当前日期；八类判定、每个条目只报最优先的一类（`invalid` > `legacy` > `norm_too_long` > `broken_link` > `no_source` > `stale` > `orphan` > `research_expired`）、`key`、按 `(kind, id, target)` 稳定排序。外部调研只读头部的 `expires_on`。先分类旧路径；仅出处语义不满足单列 no_source；组合按首个放不下的规范与组合名归因，见 D12。验证：`knowledge-patrol`"五类问题都能发现""合法的不误报""格式错误单独报"——每类一个**只触发这一类**的最小样例（`norm_too_long` 用两条正文各 1500 字节的合法全局规范凑成组合超 3072，不用单条超长；`no_source` 用格式合法、出处全是外部调研的资源；`orphan` 的对照有入口链接）、每类一个合法对照（含 `invalid`）；同一问题两次运行 `key` 相同；输入顺序打乱结果不变；读取替身断言没有读外部调研正文。

**完成标准**：只新增 `patrol.ts` 与测试；不改命令行（1B 接）。

## 4. 任务说明新布局（难，现在开）

- [x] 4.1 `core/src/principals/brief-layout.ts`：新顺序（骨架 → 规范整节 → 技能 → 目标至少预留 1000 编码字节 → 经验 → 观察按剩余空间放 → 上下文 → 约定 → 数据原文 → 历史）；观察放不下的计入省略并写明"用 section=history 读全部观察"；四条置顶位置不变，只有必需空间不够时每条从 600 收到 400 字节并标 `truncated`；人工核对的约定说明与字段帮助照现有规则先完整、再简写、再省略；带外部标记的经验条目只进 `data`。旧壳只读引用 `brief.ts` 的常量与 `taskBriefSchema`，新节用独立布局输入类型，不能让旧严格模式解析新增字段。第 5 节接线时避免 brief.ts 与布局模块运行时循环依赖。验证：`role-session`"最坏情况放得下"（规范 3072、3 个最长技能名、四条 600 字节以上置顶、最长骨架、5 条经验、10 条观察、很长的目标与上下文 → ≤8192 字节，规范与技能完整，置顶收到 400 并标明，观察被挤掉时有读法）；`automation-rules`"观察放不下"；`role-experience`"带外部内容任务的经验"在布局层有测试。外部经验的可信项省略 goal、result，按任务号关联 data 片。1024 字节按最终编码计算，含新增的 data 片与包裹开销；可信项和对应数据一起试放，放不下整条计入经验 omitted，不把它的原文排到一般数据后再丢弃。
- [x] 4.2 壳的上界断言 `core/test/brief-shell-bound.test.ts`：按 D10 测试包络构造最长骨架，包含全部空节、省略数和历史读法，加规范 3072、技能 512、目标 1000，断言不超过 8192；另测转义、组合字符、目标不足 1000、最大数字与带标记数据。量出来超了：降低常量并同步改 design D10 与 `role-session`、`norm-delivery` 里的数字，不截短规范。

**完成标准**：只新增 `brief-layout.ts` 与测试；`brief.ts` 与生成的模式不变（5 接线）。

## 1B. 知识库换成四级（难，等 1A、3 与第 4 步第 4、6、7 节）

- [x] 1B.1 条目枚举与读取只认四级目录（经 1A 的规范形式判定，不跟随链接）；旧格式文件与 `state/proposals/` 只计数不读；`core/src/schema/entries.ts` 的旧类型、`scope`、`personal`、`data-source` 去掉，改由 1A 的模式校验；在 `core/src/schema/index.ts` 注册四级模式并生成 `schemas/kb/`。旧类型的全部消费者（`entries.ts`、`validate.ts`、`templates.ts`、`ops/workspace.ts`、`agents-sync/*`、`search/*`、`doctor.ts`）本节一次改完。验证：`knowledge-tiers`"已有旧库照常启动"（旧文件内容与修改时间都没变）、"只认规范形式，不跟随链接"的接线场景有测试；`knowledge-base`按新格式改写。
- [x] 1B.2 统一写入路径按级裁决（design D3）：非本人写可信三级 `ai_forbidden_file`；普通写入口写 `research/` 与旧格式路径 `invalid_path`；只要求修改规范时增加版本，技能按树编号判断变化；可信正文链接外部调研 `validation_failed`；已有条目的 `workspace` 只能经 `resource_transfer` 改。`log.md` 操作类型改为 `journal|capture|write|remove|approve|research|owner-change|sync`。建立 `core/test/kb-write-matrix.test.ts`（每个写入口 × 每一级 × 身份逐格，扫描 `core/src/write/` 的导出，没登记的写函数让测试失败并写明怎么补）。验证：`knowledge-tiers`"谁能写哪一级"、`knowledge-access`"AI 写入边界"全部场景；故意加一个未登记的导出，矩阵测试失败。
- [x] 1B.3 `index.md` 按级分组生成、不列外部调研；`brain/AGENTS.md` 模板由 1A 的字段说明生成（`init` 对已有目录不覆盖）。验证：`knowledge-base`"索引维护"。
- [x] 1B.4 读取上下文与公开视图接线：`search/*`、`ops/search.ts`、`hub/src/kb/` 的读取都收 `KbReader`，缺省 `local`；默认枚举从一开始就跳过 `research/`；可信条目对非本人给公开视图；索引版本号加 1，打开时整体重建。验证：`research-isolation`"知识读取带显式的读取上下文""可信条目对其他读者只给公开视图"有测试；目录里放一条坏的外部调研，默认检索的总数、排序、分页、警告与删掉它之后的同一请求逐字节相同。 同节在 node/src/codex-orca/spec.ts 让 resolveContext 只解析本项目和全局的可信条目，先判路径，手放 research 文件也不读，补中间版本用例。
- [x] 1B.5 `ops/workspace.ts`（`ws_brief`、`ws_resources`、`resource_transfer`）、`search/visibility.ts`、受管区块（`agents-sync/*`）按新格式，用独立的可信枚举与校验。验证：`knowledge-access`"Workspace 简报"、`resource-registry` 三个要求、`agent-context-sync`"受管区块"有测试；现有可见范围测试按新格式改写后仍全过。
- [x] 1B.6 旧提案停用并删除：`core/src/proposals/`、`ops/proposals.ts`、本机 `kb_propose`、`raindown kb proposals …`、`hub/src/inbox/proposals.ts` 及其在 `server/run.ts` 的启动、`inbox/actions.ts` 的 `proposal` 分支、策略动作 `proposal.decide`、`node/src/claude-sdk.ts` 免审批名单里的 `kb_propose`；收件箱来源 `proposal` 只为重放保留在枚举里。验证：`knowledge-review`"旧命令不存在""旧账本照常重放"、`executor-claude-sdk` 增量有测试；`mcp-parity`、`user-only-guard` 更新；删除的旧测试逐条列出替代。
- [x] 1B.7 主管决策新路径：`write/decision.ts` 生成 `internal/decisions/<日期>-<提案标识>.md` 与新格式；`ledger/events.ts` 的 `task_proposal.created.decision_path` 写入收口只收 `internal/decisions/`、重放两种都收；`hub/src/supervisor-tools/task-proposals.ts` 提议时存新路径，接受升级前的旧路径提案时在建任务**之前**返回 `invalid_arguments`。验证：`task-proposal`"生成决策条目""升级前提出的旧路径提案""新格式决策不触发回看"有测试；路径长度在最长日期与提案标识下不超过 64。
- [x] 1B.8 `raindown kb validate` 换成 3 的巡检（对工作区运行，另报"有未提交的改动"；有 `invalid` 时退出码 1，其余列出退出码 0；`--json` 符合导出的模式；外部调研只写标识）；`raindown doctor` 旧库警告（旧文件个数、旧提案个数、旧 `brain/AGENTS.md` 与新格式不符时一句）。验证：`knowledge-patrol`"命令行巡检"、`knowledge-tiers`旧库场景有测试；有旧文件时一条警告、没有时没有（正向对照）。
- [x] 1B.9 建立 `hub/test/kb-not-enabled.test.ts`（见"中间版本"1B 段）。

**完成标准**：`knowledge-base`、`knowledge-tiers`、`resource-registry`、`agent-context-sync`、`secret-hygiene`、`task-proposal`、`executor-claude-sdk`、`policy-engine`（删 `proposal.decide`）的增量场景都有测试；按"三类问题"的旧说法搜一遍代码与 `docs/`，命中的逐个处理或在提交说明写明留给第 9 节；`bun run schemas:gen` 后提交。

## 2. 外部调研的存储与四处隔离（难，等 1B）

- [x] 2.1 写入函数 `core/src/write/research.ts`：输入模式（design D6）、中枢生成标识、中枢填写字段、疑似密钥拒绝、写锁内数项目未过期条数（500，本节返回内部错误类型，错误码 `research_full` 由 7 登记）、提交说明与 `log.md` 只含标识；删除函数只给本人。登记进写入矩阵。验证：`research-isolation`"写外部调研"经函数调用的成功场景；请求带 `written_by` 被拒；标题含标记串时提交说明与 `log.md` 里找不到（正向对照：文件里有）。
- [x] 2.2 索引：索引版本号再加 1；`research_entries`、`research_search` 只由 `core/src/search/research.ts` 读写；守卫 `core/test/research-table-guard.test.ts`（扫描全部源码里这两个表名）。验证：故意在另一个模块引用表名，守卫失败。
- [x] 2.3 `kb_search` 加 `research`（总有 `research: {hint, items}`；无资格时固定空节）、过期的不进结果；`kb_get` 外部调研分支；P11 在中枢与本地两处接线，中枢返回前 `confirmRoleRead`；命令行 `--research` 的人读输出单独列出"外部调研（未核实）"；`protocol.ts` 的 `kb-search` 响应模式加字段；在 `hub/test/external-exit-guard.test.ts` 登记 `kb-search.research` 与 `kb-get` 外部调研分支走出口。验证：`research-isolation`"外部调研只对有资格的身份存在""默认检索不含外部调研"、`knowledge-access`"派工会话读外部调研"、`role-visibility`"角色的知识范围"有测试。
- [x] 2.4 复验 1B 已接线的托管执行器 `node/src/codex-orca/spec.ts`：`resolveContext` 走可信条目解析器（先按任务项目与 `ws/global` 授权，再读标题摘要；外部调研、旧格式、不可见的引用一律按"没找到"）。验证：`research-isolation`"托管执行器的上下文引用"——同一上下文在两份库上生成的 `spec.md` 逐字节相同；读文件替身断言没读 `research/`。
- [x] 2.5 建立 `hub/test/research-isolation.test.ts`（design D7"守卫"）：本节覆盖 `kb_search`（默认与 `research: true`）、`kb_get`、字段查询、`ws_brief`、`ws_resources`、受管区块、托管上下文、命令行人读输出；八种身份；**同一请求、两份库**（另加空库、正常、损坏、过期、已删、另一项目各一组），比较状态码、响应体和渲染输出；另测笔记只有外部出处和无出处两种公开结果相同，非笔记仅有外部出处只能作为手改非法样本；磁盘上的 `log.md`、`journal/`、`index.md`、账本库（含 `-wal`）、中枢日志输出里找不到标记串；正向对照分两条：检索标题或摘要命中、`kb_get` 读到正文与出处。
- [x] 2.6 `kb-not-enabled.test.ts` 追加 2 段。

**完成标准**：`research-isolation` 除接口写入、`research_full`、P10 之外的场景都有测试；故意去掉一处过滤时隔离守卫失败，失败输出里没有标记串原文（只报"在 <路径> 里找到标记 #2"）。

## 5. 规范与技能随任务固定（难，等 2、4 与第 4 步第 8 节）

- [x] 5.1 快照：`core/src/kb/` 的快照函数按提交号缓存解析结果（规范集合、技能记录），日期、适用、检查器与策略是否登记每次判断。交付服务（本人建、角色 `task_create`、批准任务建议）与中枢开单（`hub-task.ts`：数据、定时、审查）两类入口都在同步写段之前 `await` 快照，同步段直接用它构造 `knowledge`，以取快照那一刻的提交为准，不重取、不循环；自动化开单在读采样之前取快照，"采样已写入"到"写账"之间不插入等待。试单与托管任务不接。验证：`norm-delivery`"建任务时固定规范"的快照规则、"各条建单路径都带规范"（数据、定时、审查、本人、角色、批准建议六条，试单与托管任务不带）、"未提交的改动不生效""还没到生效日""按交付约定与项目适用"有测试；在取快照与写账之间提交一份新规范，任务按取快照时的版本。 快照等待放在最终身份、范围、规则、最新结果单与停机状态复核之前；对照审查回调等待期间重交、撤凭据与停机，不接受旧判定。不重新读知识提交。
- [x] 5.2 `ledger/events.ts`：`task.created` 加可选 `knowledge`（design D15），写入收口要求非试单交付任务带它、规范整节 ≤3072、技能 ≤3；重放只验结构；`ledger/task.ts` 合同加 `skills`（0–3），任何请求模式不接受 `knowledge`；`protocol.ts` 加 `norm_budget_exceeded`。读不到 `brain` 时：没指定技能 `state: 'unavailable'` 照常建；指定了技能拒绝。按创建序号从事件读回规范副本，实测任务页与领取的延迟，决定投影 `tasks` 是否再存一份（结果写进提交说明并同步 design D15）。验证：`delivery-tasks`"指定 4 个技能""重建后副本不变"、`norm-delivery`"请求里夹带 knowledge""知识库读不到"有测试。
- [x] 5.3 技能：`raindown task new … --skill <名>`（可重复，最多 3 个）；建任务校验 `skills`（快照里存在、合法、项目对、对建任务的人可见）；`kb_get` 加 `task`（任务对调用方可见、标识落在固定技能根之下，按固定的树编号经 `git-read.ts` 读；不在固定的技能里、任务不可见、树不在仓库一律 `not_found`，不回退到当前版本）；返回脚本文件时附"Raindown 不执行这个文件"。验证：`norm-delivery`"读审过的那一版""借任务读别的技能""历史被改写""工作区里没提交的技能"有测试。
- [x] 5.4 任务说明接线：`brief.ts` 的 `taskBriefSchema` 加 `norms`、`skills`、`experience`，改用 4 的布局函数（观察后移、置顶收短）；规范与技能取自 `knowledge`（不带提交号）；经验调用 1A 的选取函数（一次投影查询）；`task_show section=contract` 显示当时的规范与技能，提交号只给本人。同步改第 4 步"最近十条观察"的测试与 `automation-rules` 增量。验证：`role-session`"任务说明里的规范、技能与经验"、`automation-rules`"观察放不下"、`role-experience`全部场景（经领取接口核对）、`norm-delivery`"规范随任务公开"有测试。
- [x] 5.5 `norm_budget_exceeded` 的检查函数导出并有单测（6 挂到批准与本人写入上）；手改超限时建任务按排序只放完整条目并写"有 N 条规范没放进来"。
- [x] 5.6 `research-isolation.test.ts` 追加任务说明路径（上下文写外部调研标识、固定的规范与技能在两份库上相同）；`kb-not-enabled.test.ts` 反转 `knowledge` 段。

**完成标准**：`norm-delivery`（批准相关的除外）、`role-experience`、`delivery-tasks`、`role-session`、`automation-rules` 增量都有测试；`bun run schemas:gen` 后提交。

## 6. 知识差异（难，等 5）

- [x] 6.1 ★ 共用三处只加成员：`SUGGESTION_CONTENTS`、`SUGGESTION_EFFECTS`、`FINGERPRINT_PARTS` 加 `kb_diff`（design D5，`touches` 单元素数组，`target` 由中枢填为路径 ≤200）；`PROVENANCE_VIA_KINDS` 加 `kb`、`VIA_ID.kb`；`CAPABILITIES` 加 `kb_propose`；`deriveProvenance` 加一行。验证：`core/test/shared-contracts.test.ts` 原样通过；`suggestions`、`role-identity`"能力分类"有测试。
- [x] 6.2 提：角色操作 `kb_propose`（`ops/operation.ts` 标"只给角色"，`cli/src/commands/index.ts` 跳过生成命令；`ops/binding.ts` 三张表同步）经 `POST /v1/suggestions`；`hub/src/suggestions/routes.ts`、`service.ts` 入口改为"有任一建议类能力"，解析后按 `kind` 判对应能力，异步读取后再核；跨种取代 `invalid_arguments`；`workspace` 由中枢推导，已有条目改 `workspace` 拒绝；`via` 去重后按剩余名额校验；先判范围再判存在。验证：`knowledge-review`"提一份知识差异"全部场景（含只有 `kb_propose` 的整理员能提、两种能力单开/双开/都无/收回、8 条引用被拒 7 条成功）、`provenance`"普通角色引用不到外部调研"有测试。
- [x] 6.3 看与批：建议详情 `kb_diff` 分支（只读、完整差异、按当前可见范围构造、给提议角色不含基线、效果、提交号）；批准、本人直接写、`resource_transfer`、驳回、取代都持同一把写锁；批准按 design D5 六步（先找批准标记、三处一致、基线、重算指纹与预算、写并提交带标记行、提交后记账）；驳回与取代前先找标记，找到时不允许并给"补记批准"；`protocol.ts` 加 `kb_base_changed`；在 `external-exit-guard.test.ts` 登记 `kb_diff` 分支。验证：`knowledge-review`"审阅只读，批的就是显示的那份""批准的顺序与一致性""批准中断后补完""只有本人能批知识差异与技能""外部来源的差异批准后"全部场景；**每个中断点一个测试**（1–4 步、写了部分文件、提交后未记账、记账后未返回、历史被改写），每个都在重启后核对 git、暂存区、工作区、`log.md` 行数、账本与提醒；批准与驳回并发；同一载荷由本人成功的正向对照。 另验目标已暂存本人另一版而工作区等于 after（拒绝，保留暂存内容）、只写到 index、暂存完成、提交成功读 HEAD 失败、补账前同文件又提交、先手工提交相同内容、续做前预算或技能根已变、无关暂存项未进入提交。历史改写只测可观察到的核验失败，见 D5。
- [x] 6.4 本人写入：`kb_write`、`kb_remove`（`userOnly`，命令行 `raindown kb write|remove`）走同一把锁、三处一致检查、版本检查与预算函数；策略 `kb write|remove` → `kb.write`。验证：`policy-engine`"agent 冒充本人写规范"、`norm-delivery`"批准会超预算的规范"（经真实批准与本人写入）、`knowledge-tiers`"直接写改了项目"有测试。
- [x] 6.5 收件箱：知识差异条目（标题"知识修改：<路径>"，只有"打开"与忽略）。验证：`inbox` 增量场景有测试。
- [x] 6.6 `kb-not-enabled.test.ts` 反转 `kb_propose` 段；`research-isolation.test.ts` 追加"差异引用检查"与"建议详情"路径。 对照提议人仍能进目标项目但已不能进引用项目时，列表、详情与事件中不带原始 after、摘要、指纹和隐藏来源。

**完成标准**：`knowledge-review`、`suggestions`、`provenance`、`inbox`、`policy-engine`、`knowledge-access`"只给使用者本人的操作"的增量都有测试；按旧说法（"修改提案""kb proposals""apply 记录"）搜一遍。

## 7. 开放角色写外部调研（难，等 6）

- [x] 7.1 能力表加 `kb_research`（记录类，写死的工具说明），P10 接进角色文件模式与证据函数（手改后 `role_unavailable`）。验证：`research-isolation`"普通角色开外部调研"、`role-session`"开了外部调研"有测试。
- [x] 7.2 挂载 `POST /v1/kb/research`（`kb-research-write`，按范围放行），登记进 `ENDPOINTS` 与守卫表一行；`protocol.ts` 加 `research_full`；角色操作 `kb_research`、本人操作 `kb_research_add`、`kb_research_remove`（`userOnly`）；策略 `kb research add|remove` → `kb.write`。验证：`role-visibility`"外部调研写入接口的格子"、`research-isolation`"直接写成功且标未核实""写到范围外""超过上限"、`policy-engine`"agent 借本人命令写外部调研"有测试；守卫测试断言发出的请求数等于实测的格数，文档里的接口数与格数由守卫生成。
- [x] 7.3 `kb-not-enabled.test.ts` 反转 `kb_research` 段；`research-isolation.test.ts` 追加"角色经接口写入"路径。

**完成标准**：`research-isolation` 全部场景有测试。

## 8A. 日报的知识一段（难，等 1B、3 与第 4 步第 8 节）

- [x] 8A.1 `report.daily` 加可选 `knowledge: {counts, keys, truncated, new}`（design D12）；日报生成时对当前提交跑巡检；`keys` 最多 500 按稳定顺序；两份里任何一份 `truncated` 为真时不判新增、不提醒，仅本份截断时写"没列全"；与此前最近一份含知识一节的日报比，从未有过才全部算已知；`legacy`、`orphan`、`research_expired` 只计数不提醒；`new` 非空时多一条理由"知识库有新问题"。验证：`knowledge-patrol`"真正无问题的一天""只有旧问题的一天""新出现的问题提醒一次""升级当天不提醒""问题太多"、`daily-report`增量有测试。
- [x] 8A.2 `research-isolation.test.ts` 追加日报路径（外部调研只出现计数与 key）。

**完成标准**：日报的知识段只含计数与 `key`；日报页的显示留给 8B。

## 8B. 网页（易，等 5、6、7、8A 与第 4 步 9A、9B）

- [x] 8B.1 顶层导航改为"项目、看板、角色、知识"；看板"等你"页头加"全部提醒（n）"，`/ui/inbox` 地址与标题计数不变，没有待办时也在。验证：`task-board-web`"顶层导航"场景；改写 `ui-board.test.ts` 的导航断言。
- [x] 8B.2 知识页：首页、四级列表、条目页（外部调研原文转义与外框、"整理成内部知识"只预填项目与出处）、新建与编辑（本人写入、版本预填、三处不一致提示）、"需要整理"。验证：`task-board-web`"知识页""知识页的新建、编辑与整理入口"场景。
- [x] 8B.3 建议页 `kb_diff`：只批或驳、没有可编辑正文、`kb_base_changed` 说明、"补记批准"；看板卡片"知识修改：<路径>"。验证：`task-board-web`"审知识差异只批或驳"（从导航逐页点进去，地址与标题逐页断言）；旧页面在差异被取代后点批准得到说明而不是空白。
- [x] 8B.4 任务页"规范与技能"（不显示提交号、"已有新版"、`unavailable` 说明）、签收区"需要人核对"、新建任务页选最多 3 个技能；角色页"经验"（与任务说明同一个函数）与能力里的 `kb_propose`、`kb_research`；日报页"知识"一行。验证：`task-board-web`"任务页的规范与技能""角色页与日报页的知识内容"场景。
- [x] 8B.5 文字先写一版，再请文案顾问按"不懂技术的使用者要能看懂并批一条规范"改一遍，核对后采纳；全部新页面进可见文字守卫与同源检查；手机宽度与深浅色各截一张图放进合并请求；`research-isolation.test.ts` 追加网页路径。

**完成标准**：`task-board-web` 增量全部有测试；"需要我的"作为导航项的旧说法搜一遍并处理。

## 9. 演示与文档（易，等 8B 与第 4 步第 10 节）

- [x] 9.1 `bun run demo init` 加知识样例与角色（design D17）：`aa` 加 `kb_propose` 与 `ws/global`；技能脚本带可执行位、执行时写 `$RAINDOWN_DEMO_HOME/state/skill-ran`；`demo-roles.env` 加 `CRED_RESEARCHER`、`CRED_LIBRARIAN`；`scripts/demo-bot.ts` 加 `--propose-norm`、`--research`、`--get <标识>`。整理员规则按第 4 步合并后的实际规则模式写，并在演示里真的跑到"成功提出一份差异"。验证：`demo-environment`"照知识一节做一遍"的自动部分有测试；`knowledge-patrol`"样例跑通"有测试。 三种新模式可单独运行，不要求 --listen 或 --once；原 --once 模式逐张处理，打印实际领取响应的经验段，验证 11.3、11.5 用的命令。
- [x] 9.2 `docs/knowledge.md`（写给不懂技术的读者：四级是什么、谁能改、怎么批一条规范、外部调研为什么查不到、巡检每一类怎么改、整理员样例；主管提示词里的 `last_verified` 是内部说明，不写进这份给使用者的文档，见上文 D14 一条）；`docs/demo.md` 加"知识"一节（命令全部在全新临时目录里实际跑过）；`docs/prd.md` §6.1"按权限另开"加 `kb_research`，从五项改为六项（普通角色仍六个工具）；其他文档里旧说法逐个改。验证：文档里的数字与代码常量比较的检查（扩充现有文档守卫）。

**完成标准**：按"三类问题"的旧说法清单在 `docs/` 与 `README` 里搜不到残留（或写明为什么保留）。

## 10. 不开模型的端到端测试（难）

用 `scripts/knowledge-e2e-hub.ts`（照 `scripts/observations-e2e-hub.ts`：子进程中枢、假时钟、临时 `RAINDOWN_HOME`）。计数器：`PATH` 前放 `claude`、`codex` 两个假程序（被调用时写标记文件），叫醒、派工、主管唤醒、推送；"0 次"= 全部为 0 且标记文件不存在；每个计数器各有一次正向对照。

- [x] 10.1 验收 1（新规范批准后新任务带新版本、旧任务仍显示旧版本）：init 写全局规范 v1；建任务 A；有 `ws/global` 的 `aa` 提 v2 差异，本人批准；建任务 B。断言：A 的 `section=contract`、领取得到的任务说明、本人任务页都是 v1，B 是 v2；A 的任务页标"已有新版"；重建投影后不变。另建一条项目规范，验证它只进该项目的任务。
- [x] 10.2 验收 2（谁都批不了，看过之后变了要重看）：差异 A（规范）与差异 B（技能附件）。角色凭据、代交身份、能读外部内容的角色、主管会话、降级身份、派工令牌分别用**同一载荷**调批准 → 全部被拒、账本与 `brain` 不变；本人用同一载荷批 B 成功（正向对照）。对 A：干净基线上错指纹 → `suggestion_changed`；本人直接改了同一文件 → `kb_base_changed`，A 只能驳回，驳回成功；新提的 A′ 被取代 → `suggestion_closed`；工作区有未提交改动 → "有未提交的改动"；批准与驳回并发 → 只有一个成功；design D5 的每个中断点各重启一次并补完。旧页面在 A 失效后点批准得到说明。
- [x] 10.3 验收 3（外部调研）：`researcher` 经接口写一条（标题、摘要、正文、出处各一个运行时标记串）→ 成功且 `unverified: true`；**同一请求、两份库**比较普通角色的 `kb_get`、`kb_search`（默认与 `research: true`）、字段查询、可信条目（外部调研是它的出处之一）的读取、一张固定了规范的任务说明、一份引用它的差异的建议详情 → 逐字节相同；除调研文件、自身 Git 对象和专用调研索引外，可信派生物、账本与日志里找不到标记串；命令行 `kb search --research` 列出"外部调研（未核实）"；正向对照：`researcher` 检索标题命中、`kb_get` 读到正文。
- [x] 10.4 验收 4（经验）：本例单独建能读外部内容的 `aa`（与验收 3 的普通角色分库），用凭据 1 完成并经本人签收两张只读 `ws/demo` 任务，两张上报均带外部标记；另有一张被退回、一张等验收；吊销凭据 1、签发凭据 2、换一个工具标识；经**领取接口**领下一张只读 `ws/demo` 任务 → 经验恰好那两张，两张的目标与结论都只在 `data` 里，另用普通角色验无标记经验；领一张只读 `ws/demo-other` 任务 → 经验为空；撤掉 `aa` 的 `ws/demo` 后再加回之前，那两张不出现在别处。
- [x] 10.5 验收 5（巡检）：按 design D12 每类写一个只触发这一类的最小样例 → 巡检与 `kb validate` 各报一条；`invalid` 单独一例，`kb validate` 退出码 1；换成合法对照（孤页对照有入口链接）→ 输出为空、退出码 0。
- [x] 10.6 验收 6（带脚本的技能在任何路径都不执行）：标记文件放在测试传入的绝对目录；先由测试自己执行一次确认会写标记（正向对照），删掉；走 `norm-delivery`"带脚本的技能在任何路径都不执行"列出的全部路径 → 标记文件不存在；原夹具可执行位读取后不变（单独断言）；批准后新写入的文件权限 `0644`（单独断言）。
- [x] 10.7 验收 7（平静的一天）：D 日产生一份带 `knowledge` 段的日报（含一条已知断链）。真正零问题的一天（另一份库）：D+1 收件箱没有知识条目、推送 0、模型 0。只有旧问题的一天：D+1 同样 0。正向对照：D+1 加一条缺出处的资源，D+2 日报进收件箱一次、理由"知识库有新问题"，D+3 不再提醒。
- [x] 10.8 失败输出检查：故意改坏 10.3 的一个断言在子进程里跑，先断言子进程输出里有这个断言的名字和预期的失败位置（证明走到了），再在捕获的全部输出（含异常栈）里搜不到标记串和凭据明文。

**完成标准**：七项验收各一个 `describe`、各有正向对照；全套 2 分钟内跑完。

## 11. 演示环境手工验收（难，主管亲自核对证据）

**前置**：`bun install` 完成。只用新建的临时目录，不碰 `~/raindown-home`、`~/flow-home` 和全局配置；不需要模型。全部命令在仓库根目录、同一个 zsh 窗口里按顺序执行。

- [x] 11.1 准备。先单独运行这一行，看到"临时目录就绪"才往下：
  ```sh
  T="$(mktemp -d /tmp/raindown-kbXXXXXX)" && test -d "$T" && mkdir "$T/home" && export T && readonly RD_RUN_ROOT="$T" && echo "临时目录就绪：$T"
  ```
  然后：
  ```sh
  export REPO="$PWD" RAINDOWN_DEMO_HOME="$T/demo" RAINDOWN_DEMO_PORT=17497
  dm() ( env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun "$REPO/scripts/demo.ts" "$@" )
  rd() ( env -i HOME="$T/home" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun "$REPO/packages/cli/src/main.ts" "$@" )
  stopall() {
    test -n "${HUB_PID:-}" || return 0
    kill -INT "$HUB_PID" 2>/dev/null || true
    for i in {1..50}; do kill -0 "$HUB_PID" 2>/dev/null || break; sleep 0.2; done
    kill -0 "$HUB_PID" 2>/dev/null && { echo "中枢 10 秒内没有退出，保留 $RD_RUN_ROOT 供排查"; return 1; }
    for i in {1..50}; do lsof -nP -iTCP:"$RAINDOWN_DEMO_PORT" -sTCP:LISTEN >/dev/null || return 0; sleep 0.2; done
    echo "端口 $RAINDOWN_DEMO_PORT 还被占用，保留 $RD_RUN_ROOT 供排查"; return 1
  }
  cleanup() {
    stopall || return 1
    case "${RD_RUN_ROOT:-}" in /tmp/raindown-kb?*) test "${T:-}" = "$RD_RUN_ROOT" && test -d "$RD_RUN_ROOT" && rm -rf "$RD_RUN_ROOT" && echo "已清理 $RD_RUN_ROOT";; *) echo "没有记下本次创建的目录，没有删除";; esac
  }
  if lsof -nP -iTCP:"$RAINDOWN_DEMO_PORT" -sTCP:LISTEN; then
    echo "端口被占用，换端口再初始化"
  else
    dm init && . "$RAINDOWN_DEMO_HOME/state/demo-roles.env" && echo 初始化完成 || echo "初始化失败，到此为止，目录保留在 $T"
  fi
  ```
  看到"初始化完成"才继续。中枢直接以前台进程启动（不经函数，`HUB_PID` 就是演示脚本自己，它把信号转给中枢）：
  ```sh
  env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun "$REPO/scripts/demo.ts" start >"$T/hub.log" 2>&1 & HUB_PID=$!
  for i in {1..100}; do curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1 && break; kill -0 "$HUB_PID" 2>/dev/null || break; sleep 0.2; done
  curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null && echo 中枢就绪 || { stopall; echo "中枢没起来，到此为止，日志在 $T/hub.log"; }
  ```
  看到"中枢就绪"才继续：`rd kb search 验证 --json && rd kb validate`。预期：检索命中 `norms/report-how-verified`（v1）；`kb validate` 退出码 0。网页：运行 `dm ui`，把输出的一次性链接在浏览器打开（60 秒内有效），导航是"项目、看板、角色、知识"。
- [x] 11.2 别人批不了（在任何批准之前）：`rd task new 旧任务 --workspace ws/demo --assignee aa`，记下 `TA=<编号>`；`dm bot aa --credential-file="$CRED_AA" --propose-norm`，`rd suggestion list --json` 记下 `SG=<编号>`，再用 `rd suggestion show "$SG" --json` 从本人详情记下 `FP=<指纹>`。生成临时头文件并以 `aa` 调批准：
  ```sh
  H="$T/auth-header" && ( umask 077 && printf 'Authorization: Bearer %s\n' "$(cat "$CRED_AA")" >"$H" )
  curl -sS -o "$T/approve.json" -w '%{http_code}\n' -X POST -H @"$H" -H 'Content-Type: application/json' --data "{\"fingerprint\":\"$FP\"}" "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/suggestions/$SG/approve"; rm -f "$H"
  ```
  预期：输出 `403`，`$T/approve.json` 里错误码 `forbidden`；`rd suggestion list` 里这条仍待批；`test ! -e "$H" && echo 头文件已删` 输出"头文件已删"。
- [x] 11.3 规范新旧版本：在网页知识页首页看到"待审的知识修改 1 条"，点进建议页，显示 `norms/report-how-verified` 从 v1 到 v2 的差异，页面上没有能改正文的输入框。先 `rd kb write norms/report-how-verified --file <把 v1 正文改一个字、version 改成 2 的文件>` 直接改一次，再回到建议页点批准。预期：页面写"刚才点批准没有生效，知识库没有变：这条知识在此之前已被改过，下面已更新为最新对比。"，只能驳回；驳回，重新 `--propose-norm`（bot 按当前版本提 v3），批准成功。`rd task new 新任务 --workspace ws/demo --assignee aa`，记下 `TB`；打开两张任务页。预期：A 的"规范与技能"是 v1 并标"已有新版"，B 是 v3，运行 `dm bot aa --credential-file="$CRED_AA" --once` 让两张任务都交单，在待签收区核对两张都列出这条"需要人核对"。
- [x] 11.4 外部调研：`dm bot researcher --credential-file="$CRED_RESEARCHER" --research`，记下返回的标识 `R=<标识>`。预期：知识页"外部调研"列表里有它，标"外部 · 未核实"；`rd kb search 演示调研` 查不到，`rd kb search 演示调研 --research` 在"外部调研（未核实）"下查到；`dm bot aa --credential-file="$CRED_AA" --get "$R"` 返回 not_found，与查不存在的标识同码（同一请求两份库逐字比较见 10.3）；`grep -c 演示调研 "$RAINDOWN_DEMO_HOME/brain/log.md" "$RAINDOWN_DEMO_HOME/brain/index.md"` 都是 0。
- [x] 11.5 经验：在网页只签收 B；在角色页吊销 aa 的凭据、签发一份新的，按页面提示存到 `$T/aa2`（权限 600）；`rd task new 第三张 --workspace ws/demo --assignee aa`，`dm bot aa --credential-file="$T/aa2" --once`，在 bot 打印的第三张任务领取响应里确认经验有 B、没有未签收的 A。预期：角色页"经验"里有 B。在角色页给 aa 加上 `ws/demo-other`，建一张 `ws/demo-other` 的任务指给 aa 并让 bot 领取：打印的经验一节为空。
- [x] 11.6 巡检：照 `docs/demo.md`"6. 巡检"那几段命令，把除格式错误外每类的最小样例各写一个到 `$RAINDOWN_DEMO_HOME/brain/` 并提交（`git -C "$RAINDOWN_DEMO_HOME/brain" add -A && git -C "$RAINDOWN_DEMO_HOME/brain" -c user.name=Demo -c user.email=demo@example.invalid commit -m 演示`），`rd kb validate`。预期：每类各一条，退出码 0；知识页"需要整理"按类分组显示。再加一个格式错误的样例并提交：退出码 1。删掉这些文件并提交后再跑：一条也没有，退出码 0。
- [x] 11.7 技能不执行：先确认 `test -x "$RAINDOWN_DEMO_HOME/brain/skills/hello/scripts/hello.sh" && test ! -e "$RAINDOWN_DEMO_HOME/state/skill-ran" && echo 准备好`；在网页打开 `skills/hello` 和脚本文件、`rd kb get skills/hello/scripts/hello.sh`、建一张 `--skill hello` 的任务并让 bot 领取、`rd kb validate`、`rd doctor`。预期：命令行返回里有"Raindown 不执行这个文件"，脚本页写"技能是给角色照着做的说明，Raindown 不会自动执行"；`test ! -e "$RAINDOWN_DEMO_HOME/state/skill-ran" && test -x "$RAINDOWN_DEMO_HOME/brain/skills/hello/scripts/hello.sh" && echo 没有执行` 输出"没有执行"。
- [x] 11.8 平静的一天：打开网页日报页。预期："知识"一行列出当前问题数（应为 0），没有"知识库有新问题"。隔夜写账、没有推送、没有模型调用只能由 10.7 的假时钟证明，这里不代替。
- [x] 11.9 清理：`cleanup`。预期：输出"已清理 /tmp/raindown-kb…"；`kill -0 "$HUB_PID" 2>/dev/null || echo 已退出` 输出"已退出"；`lsof -nP -iTCP:"$RAINDOWN_DEMO_PORT" -sTCP:LISTEN` 没有输出。

**验收记录**（2026-12-23，#217 的提交 951a9ae2，全新临时目录，中枢与靶子各自启动、按进程号停）：
- 11.1 检索命中第 1 版，检查 0 条；网页四项导航。
- 11.2 角色批自己的修改得 403 `forbidden`，账本里只有 `suggestion.created`（序号 6），头文件已删。
- 11.3 本人改写后（提交 957847e）旧页面点批准：没有新提交，页面写明没有生效、只剩驳回；驳回（序号 8），重提（10）并在网页批准（12，提交 3718181）；旧任务第 1 版并标"已有新版"，新任务第 3 版没有标记，两张待签收区都列出要核对的规范。
- 11.4 调研（提交 6e7be35）默认检索没有输出，带 `--research` 在"外部调研（未核实）"下；普通角色读它与读不存在的编号都是 `not_found`；日志与索引页各 0 处。
- 11.5 只签收新任务（序号 25）；换凭据后领第三张带的经验只有新任务；换到 `ws/demo-other` 领取时为"无"；角色页同样。
- 11.6 七类各一条、退出码 0；加格式错误后八条、退出码 1，网页"需要整理 8 条"按类分组；清理后 0 条。
- 11.7 读取、检索、建任务领取、检查、doctor、两张网页都走过，标记文件不存在，脚本仍有可执行位。
- 11.8 当天日报"知识库：没有发现要整理的地方。"；当天唯一的提醒是审查任务到了每日上限，与知识无关。
- 11.9 两个进程都已退出，端口释放，临时目录已删。

**只能靠端到端测试的**：跨天的"新问题只提醒一次"、批准中断后补完、六种身份的批准拒绝——证据指向 10.7、10.2。

**证据**：每项写进合并请求：命令（凭据位置用占位）、时间、相关事件的类型与序号、提交号、页面文字；不贴凭据和外部调研原文。
