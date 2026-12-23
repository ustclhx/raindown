# Proposal

## Why

产品定义 v0.8（`docs/prd.md` §10 全节、§7"角色的经验"、§11.1、§12"知识页"、§5"知识"、§3 预算、§14 第 5 步）要求知识库分四级（规范、内部知识、技能、外部调研）另有原件层，各级谁能改、可信不可信、怎么送达、怎么保鲜都不同；改可信的三级只能由人批；规范随每个任务送达；外部调研能直接写但默认查不到；角色带着自己的经验；断链、过期这类问题由程序查。现在的知识库做不到这些——

- **只有"条目类型"，没有"级"**：`brain/` 里是 11 种平铺的条目类型（`core/src/schema/entries.ts`），可信与不可信混在一起，没有规范、技能、外部调研的概念；`data-source` 条目只是一段说明，第 4 步之后真正的数据源在 `config/sources/`，两者重名易混。
- **人审不是"批当时看到的那份"**：修改提案（`core/src/proposals/`）是 `state/` 下的 JSON 文件，收件箱条目上点"接受"就合入，看不到差异也没有指纹；提案和第 4 步的建议是两套东西。
- **规范送不到任务里**：角色领到的任务说明（`core/src/principals/brief.ts`）只有合同、约定和历史，没有当时生效的规范；旧任务也查不到当时按哪一版做的。
- **外部内容可以混进可信知识**：没有"外部调研"这一级，也就没有检索、日志、索引里的隔离；托管执行器解析合同上下文时直接读 `brain/` 文件（`node/src/codex-orca/spec.ts`）。
- **没有角色经验**：换了工具，新会话对这个角色过去交过什么一无所知。
- **巡检只有"可能过时"一项**：`raindown kb validate` 只数事实类条目的核实日期，没有断链、孤页、缺出处、规范超长，结果也不进任何地方。

不做这一步会坏什么：规范只能写在每个项目的 AGENTS.md 里、靠模型自觉；外部查来的资料一旦写进知识库就和可信知识无法区分（PRD §2 原则 7）；人批的东西和最后写进去的可能不是同一份；第 6 步 `add-decision-outcomes` 的"决策"没有一个格式确定的落脚处。

## What Changes

- **四级加原件层，级由所在目录决定**：`brain/norms/`（规范）、`brain/internal/`（内部知识：项目说明、长期规划、资源、决策、笔记）、`brain/skills/<名>/SKILL.md`（技能，通行的"一个文件夹加一个说明文件"格式）、`brain/research/<项目>/r-<12 位>.md`（外部调研）；`raw/` 仍是原件层。各级的头部字段、篇幅上限、链接写法写死在 `core/src/kb/`，导出 JSON Schema，`brain/AGENTS.md` 写全格式说明，整个 `brain/` 拿走就能单独使用。旧的 11 种条目类型、`scope: personal`、`data-source` 条目类型一并去掉，不写兼容层。
- **谁能改**：规范、内部知识、技能只能由使用者本人直接写（命令行、网页编辑器）或批准一份**知识差异**；有 `kb_propose` 能力的角色能提差异，不能直接写。外部调研由有 `kb_research` 能力的角色（必须是能读外部内容的角色）或本人直接写，写入即生效、始终标"未核实"，被引用多少次都不会自动变成别的级，升级只能经人审的差异。
- **旧知识库**：不自动改动或删除任何已有文件。已定（design D4）：中枢照常启动，四级目录以外的旧格式文件一律不读，`raindown doctor` 提示、日报列出怎么处理，第一次出现不算提醒；不做迁移命令。
- **知识差异（人审）**：用第 4 步定死的共用三处，只加成员——建议加 `kind: kb_diff`（内容是"把某个条目从基线改成这份全文"，效果是写进 `brain/` 的那次提交，指纹含基线摘要），来源标记加 `kb`，能力加 `kb_propose`（建议类）。本人批的是页面当时显示的那份差异；条目在提出后又改过，返回 `kb_base_changed`，不能再批；带外部标记的差异批准后建议上的标记照留、写进去的条目不带标记，出处由差异里的 `sources` 写明。提差异按建议的种类判能力（知识差异看 `kb_propose`，不再先要 `task_propose`），来源链最多 8 项。审阅只读，只有批准与驳回。批准在锁内先核对目标、`index.md`、`log.md` 在提交、索引、工作区三处一致，提交说明末尾带固定的批准标记行，提交之后才记账；中断后靠标记行补完，每个中断点有测试。现有提案的文件、命令、收件箱监听与网页处理在第 1B 节随格式切换**一起停用并删掉**，不留中间的两套，也不加临时拒绝表。
- **规范随任务送达**：建交付任务时，中枢把当时生效的、适用于这个项目和这份交付约定的规范**连同正文**固定进 `task.created`（单条正文不超过 1500 字节，任务说明里规范整节按最终编码不超过 3072 字节），旧任务在任务页和 `section=contract` 里仍能看到当时那一版。建任务前先异步读好一份按提交号固定的快照，同步段直接用它。适用范围只用两项可选配置：项目、交付约定；预算检查把所有已批准规范当作同时生效，组合里另算"其余项目""其余约定"。规范对能读这张任务的人公开；提交号只给本人看。规范可以写明由哪个检查器或策略动作拦住，没写的在任务说明里标"需要人核对"；不宣称模型一定遵守。
- **技能**：技能的版本是技能文件夹的 git 树编号（附件改了也算新版本），`metadata.version` 只用于显示。建任务时可以指定最多 3 个技能，中枢固定当时的版本；角色按需用 `kb_get` 读这张任务固定的那一版，经任务只能读这张任务固定的技能。Raindown 在任何路径上都不执行技能里的脚本；第一版不同步到各工具自己的目录。
- **四处隔离**：外部调研在**写入**（只有一个写入函数、路径由中枢生成）、**检索**（索引里单独的表，默认检索不碰；要的时候单独放、清洗、包住、标"未核实"）、**日志**（`log.md`、提交说明、中枢运行日志只记编号；日志、账本里没有它的文字）、**索引**（`index.md`、字段查询、项目简报、受管区块都不列它）四处隔离，按项目隔离。不能读外部内容的身份（普通角色、派工令牌、主管、本机 agent 会话）查它和查不存在的完全一样。**先验过四处隔离，才开放角色直接写外部调研**。
- **角色经验**：角色领到任务时，任务说明多一节"经验"：这个角色在**同一项目**按签收顺序最近 5 张经本人签收的交付任务（目标与结论各截短），不超过 1 KB，按当前可见范围筛选。程序现算，不用模型、不另存；按角色标识算，换凭据、换工具沿用，换项目不带；来自含外部内容任务的条目照样带标记。
- **巡检**：程序检查断链、孤页、没出处、过期、规范超长、格式错误和旧格式文件，每类有"该报的样例"和"合法的不误报"夹具。结果在知识页"需要整理"一栏和 `raindown kb validate`；并进第 4 步的日报"知识"一节，只有**新出现**的问题才让日报进收件箱，孤页、外部调研过保质期和旧格式文件只列出、不提醒；问题清单稳定排序，超出上限只说"没列全"、不判新问题。全部正常的一天，知识部分零提醒。
- **整理知识是配置**：给一份可用的"整理员"自动化角色与每周定时规则样例（第 4 步的定时规则），它只能读（`ws/demo` 与 `ws/global`）和提差异；不写专门代码。
- **网页**：顶层导航变成"项目、看板、角色、知识"；"需要我的"不再是顶层入口，看板"等你"一组的页头链接到原页面（地址不变，已定，见 design D16）。知识页浏览四级、审差异（只批或驳）、看"需要整理"，本人能新建和编辑规范、内部知识、技能，外部调研能"整理成内部知识"；任务页显示带着的规范与技能版本；角色页显示经验；日报页多"知识"一行。
- **命令行**：`raindown kb write|remove|research add|research remove`（本人）、`raindown kb validate`（含巡检）、`raindown kb search --research`；知识差异的批与驳回走第 4 步的 `raindown suggestion approve|reject`；`raindown kb proposals …` 删掉。
- **演示**：`bun run demo init` 多一条全局规范、一份内部项目说明、一个带脚本的技能、一个能写外部调研的角色和整理员角色，`aa` 能提全局规范；demo-bot 加三个开关；`docs/demo.md` 加当场演示。
- **BREAKING**：知识库目录与头部字段全部换新；`kb_propose` 从本机提案改为角色能力（经中枢提知识差异），本机未绑定的会话不再列出它；`raindown kb proposals …`、收件箱"提案"条目、`state/proposals/` 不再使用；`kb_search` 不再接受 `type` 的旧取值。

## 不做

- 决策的结构化度量、到期判定、总验收（`add-decision-outcomes`）。本变更只给"决策"在内部知识里定好位置：`type: decision` 的必填字段，以及为下一步**保留**的三个键 `measure`、`judge_on`、`verdict`（本变更的校验拒绝它们，写明"由下一步启用"），见 design D2。
- 向量库、模型摘要、模型做的任何检查或整理。
- 技能同步到各工具自己的目录；执行或"试跑"技能里的脚本。
- 把知识库单独发布成产品；公网与多人；接第三方 LLM wiki 产品。
- 旧格式知识的迁移工具；外部调研过保质期后自动删除。
- 旧主管、托管任务的行为：只按 design D14 列清它们读写知识的入口怎么跟着变或何时失效，不顺手改主管。
- 原件层（`raw/`）对角色开放读取；本变更里 `raw/` 的读写规则不变。

## Capabilities

### New Capabilities

- `knowledge-tiers`：四级与原件层的目录、各级头部字段与篇幅上限、链接写法、谁能改、写入入口、旧格式文件的处理、可单独拿走使用。
- `knowledge-review`：知识差异的提、看、批、驳回；基线与指纹；批准写入与中断后的补完；带外部标记的差异怎么摘标记、出处怎么留；替换旧提案。
- `norm-delivery`：规范与技能随任务固定和送达、篇幅预算、旧任务可追溯、"能拦住的"与"需要人核对的"。
- `research-isolation`：外部调研的写入、编号、保质期与数量上限，以及写入、检索、日志、索引四处按级与按项目隔离、"看不出存在"。
- `role-experience`：角色经验的生成规则、范围、预算和来源标记。
- `knowledge-patrol`：巡检的判定、样例、结果放在哪、何时提醒；整理员角色样例。

### Modified Capabilities

- `knowledge-base`：条目格式、类型、决策字段、出处、核实时间、索引、变更日志、写入即提交按四级重写。
- `knowledge-access`：检索与读取（外部调研单独放、技能按任务读）、修改提案与提案确认（去掉，换成知识差异）、AI 写入边界、只给本人的操作清单、角色会话经中枢读知识、项目简报。
- `resource-registry`：资源是内部知识的一种，归属字段改为 `workspace`；去掉"首批资源"。
- `agent-context-sync`：受管区块的内容按新格式，写入规则一句改为知识差异。
- `task-proposal`：主管提案接受时写的决策改为内部知识的新格式（`internal/decisions/<日期>-<提案标识>.md`）；升级前存了旧路径的提案在建任务前就拒绝；到期回看扫描停用。
- `role-identity`：能力表加 `kb_propose`（建议类）与 `kb_research`（记录类，只能给能读外部内容的角色）。
- `role-session`：开了能力时多出 `kb_propose`、`kb_research` 两个工具；任务说明多"规范""技能""经验"三节，观察移到目标之后按剩余空间放，置顶必要时收到 400 字节。
- `automation-rules`：自动化开的任务的观察按剩余空间放，放不下的说明怎么读。
- `role-visibility`：角色的知识范围加外部调研规则；守卫表加一个接口。
- `suggestions`、`provenance`、`daily-report`、`task-board-web`：在第 4 步定下的结构上加成员（知识差异、`kb` 来源、日报"知识"一节、顶层导航与知识页）。
- `delivery-tasks`：建交付任务固定规范与技能；建任务可以指定技能。
- `inbox`：知识差异走建议来源；旧的提案来源只为重放保留；条目上的操作与自动关闭去掉提案。
- `policy-engine`：受保护动作里 `proposal.decide` 换成 `kb.write`；识别知识写入命令。
- `secret-hygiene`：写入前扫描的范围按新的写入口列；密钥引用的样例不再用数据源条目。
- `executor-claude-sdk`：托管会话免审批的工具名单去掉 `kb_propose`（它只给角色）。
- `demo-environment`：演示里的知识样例与当场演示步骤。

## Impact

- 代码（路径相对 `packages/`）：新目录 `core/src/kb/`（四级格式、路径分类、链接抽取、巡检、规范选择与预算、差异内容与指纹分支、经验条目）；新增 `core/src/kb/git-read.ts`（只读的窄 git 函数）；改 `core/src/{entries,validate,templates,doctor}.ts`、`core/src/schema/{entries,search,index}.ts`、`core/src/write/*`、`core/src/search/*`、`core/src/ops/{search,workspace,proposals}.ts`、`core/src/agents-sync/*`、`core/src/suggestions/schema.ts`、`core/src/provenance/types.ts`、`core/src/principals/{types,load,write,brief}.ts`、`core/src/ledger/{events,protocol}.ts`、`core/src/policy/actions.ts`、`core/src/report/`；删 `core/src/proposals/`、`hub/src/inbox/proposals.ts`；改 `core/src/write/decision.ts`、`hub/src/supervisor-tools/task-proposals.ts`、`node/src/claude-sdk.ts`；改 `hub/src/kb/`、`hub/src/delivery/service.ts`、`hub/src/ledger/tasks.ts`、`hub/src/suggestions/`、`hub/src/report/`、`hub/src/inbox/actions.ts`、`hub/src/ui/*`；`node/src/codex-orca/spec.ts`（上下文不解析外部调研）；`cli/src/commands/kb-validate.ts`；`scripts/demo.ts`、`scripts/demo-bot.ts`。
- 接口：在第 4 步合并后的基数上加 1 项 `kb-research-write`（`POST /v1/kb/research`，按范围放行），按第 4 步规划是 79 项、按范围放行 17 项、守卫 79 × 9 = 711 格，以第 7 节实测为准；`kb-search`、`kb-get` 请求与响应加字段；`suggestions-*` 请求加 `kind: kb_diff`。新增 3 个错误码：`kb_base_changed`、`research_full`、`norm_budget_exceeded`。
- 数据：`brain/` 目录与头部字段换新；`state/index.db` 多两张外部调研专用表（可丢弃，重建即得）；账本 `task.created` 多一个可选的 `knowledge` 字段、`report.daily` 多一个可选的 `knowledge` 段；建议多一种 `kind`；能力多两项；不加新的数据库文件、进程、端口或定时器。
- 依赖：不新增外部包。
- 文档：新增 `docs/knowledge.md`；改 `docs/roles.md`、`docs/hub-auth.md`、`docs/delivery-tasks.md`、`docs/demo.md`、`docs/inbox.md`；`docs/prd.md` §6.1"按权限另开"加 `kb_research`，由五项改为六项（第 9 节）。
