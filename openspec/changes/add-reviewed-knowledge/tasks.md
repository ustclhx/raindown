# Tasks

## 分工与依赖

每节一个人、一个合并请求。"难"的节主管亲自验收（读 diff、自己跑测试、逐条核对完成标准）。"第 4 步"指 `add-observations-and-triage`。

| 节 | 内容 | 难度 | 依赖（必须先合并） | 能否现在开工 |
|---|---|---|---|---|
| 1A | 定死数据结构（纯函数，不接线）：四级路径与标识、各级头部模式与 JSON Schema、链接解析、P10/P11 判定函数、规范适用与打包、技能固定记录、经验的选取与打包、`git.ts` 只读调用 | 难 | — | 能 |
| 1B | 知识库换成四级：枚举、校验、写入口按级裁决与写入矩阵、`index.md`、`log.md` 操作类型、`brain/AGENTS.md` 模板、`ws_brief`/`ws_resources`/`resource_transfer`/受管区块按新格式、主管决策写到新位置、`doctor` 旧库提示、建立 `kb-not-enabled.test.ts` | 难 | 1A | 能 |
| 2 | 外部调研的存储与四处隔离：写入函数（本节只给测试与后续节调用）、单独的两张索引表与唯一引用模块、`kb_search research`、`kb_get` 外部调研分支、P11 在中枢与本地读取、去掉可信条目 `sources` 里的外部调研项、托管执行器的上下文引用、隔离守卫测试 | 难 | 1B | 能（1B 后） |
| 3 | 巡检纯函数与 `kb validate`：八类判定、正反样例、命令行输出与退出码 | 易 | 1B | 能（1B 后） |
| 4 | 任务说明的三节：`taskBriefSchema` 加字段、打包顺序、最坏情况测试（只改 `principals/brief.ts`，不接线） | 难 | 1A | 能（1A 后） |
| 5 | 规范与技能随任务固定：`task.created.knowledge`、四条建单路径、合同 `skills`、`kb_get … task`、任务说明接线（规范、技能、经验）、`norm_budget_exceeded`、`tasks.knowledge_json` | 难 | 1B、4；第 4 步第 8 节 | 否 |
| 6 | 知识差异替换旧提案：建议三处加 `kb_diff`、来源 `kb`、能力 `kb_propose`、提/看/批/补完、收件箱、删旧提案、本人写入命令与 `kb.write`、`kb_base_changed`；反转 `kb_propose` 段 | 难 | 1B、2、5；第 4 步第 8 节 | 否 |
| 7 | 开放角色写外部调研：能力 `kb_research` 与 P10、`POST /v1/kb/research` 挂载与守卫行、`kb research add|remove`、`research_full`；反转 `kb_research` 段 | 难 | 2、6 | 否 |
| 8A | 日报的知识一节：`report.daily.knowledge`、新问题比对、要看一眼的理由 | 易 | 3；第 4 步第 8 节 | 否 |
| 8B | 网页：导航改四项、知识页各页、建议页的 `kb_diff`、任务页"规范与技能"、角色页"经验"、看板卡片 | 易 | 5、6、7、8A；第 4 步 9A、9B | 否 |
| 9 | 演示与文档：演示知识样例、整理员样例、demo-bot 两个开关、`docs/knowledge.md`、`docs/demo.md`"知识"一节、受影响文档 | 易 | 8B；第 4 步第 10 节 | 否 |
| 10 | 不开模型的端到端测试，逐条覆盖七项验收 | 难 | 1A–9 | 否 |
| 11 | 演示环境手工验收（从全新临时目录开始） | 难（主管亲自核对证据） | 10 | 否 |

**合并顺序**（design D19）：1A → 1B →（2、3、4 并行，合并先后不限）→ 5 → 6 → 7 → 8A → 8B → 9 → 10 → 11。后合并的一方解决冲突并重跑全部检查。

**现在就能开工**：1A；1A 合并后 1B 与 4；1B 合并后 2、3。这五节改的文件都不在第 4 步还要改的清单里（见下面"共改文件"）。5 和 6 必须等第 4 步第 8 节合并：它们要改的 `ledger/{events,task,protocol}.ts`、`principals/{types,load,write}.ts`、`suggestions/`、`provenance/`、`ops/index.ts`、`policy/actions.ts`、`cli/test/user-only-guard.test.ts`、`hub/src/app.ts`、`server/run.ts`、守卫表、`inbox/*`、`delivery/service.ts`、`ledger/tasks.ts` 第 4 步一直改到第 8 节。

**中间版本**（每节合并时有断言证明）：
- **"还没打开"的断言**放在 `hub/test/kb-not-enabled.test.ts`，1B 建立，之后只追加、不放宽：
  - 1B 起：角色文件写 `can: [kb_propose]` 或 `can: [kb_research]` 保存被拒（`invalid_role`，"这项能力还没开放"），手改文件后角色 `role_unavailable`；正向对照：同一个角色写 `can: [task_propose]` 保存成功。旧提案流程（`kb_propose` 本机操作、`kb_proposals_*`）仍是唯一的提案流程，提交的内容按新格式校验。
  - 2 起追加：外部调研只能由测试直接调写入函数产生；`POST /v1/kb/research` 不存在（守卫表里没有这一行，请求返回未登记路由的 404/403）；默认检索查不到它（正向对照：本人 `research: true` 查得到）。
  - 5 之前：`task.created` 不带 `knowledge`（测试经真实建单接口建一张，断言事件里没有这个键；正向对照：读 `brain` 当前提交里确有一条适用规范）。5 合并时把这一段改为"带"，提交说明写明反转。
  - 6 合并时反转 `kb_propose` 段；7 合并时反转 `kb_research` 段。
- 1B 之后、6 之前，本人修改可信级的方式是：直接改 `brain/` 文件并提交，或经旧提案流程；`kb validate` 按新格式报。

**每节合并的条件**：`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR TERM=xterm-256color bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过（改了模式先 `bun run schemas:gen`）；`gitleaks dir --no-banner --redact packages docs scripts` 无发现；自动检查与合并后主分支流水线成功。现有测试不删、不放宽；有意改变的行为（条目格式、旧提案、导航、`log.md` 操作类型）改写断言并在提交说明逐条写明。测试只用临时目录与临时 `RAINDOWN_HOME`，不碰 `~/raindown-home`、`~/flow-home`、`~/Library/LaunchAgents` 与全局配置。

### 共改文件、收口人与接缝

下表是唯一依据，没有例外。"第 4 步"列写的是第 4 步还要改它的节；有值的文件，本变更只能在那一节合并之后改。

| 文件 | 本变更改它的节（按合并先后） | 第 4 步还要改 | 接缝 |
|---|---|---|---|
| `core/src/kb/`（新目录：`schema.ts`、`paths.ts`、`links.ts`、`access.ts`、`norms.ts`、`skills.ts`、`experience.ts`、`patrol.ts`） | 1A 建立 → 2（`access.ts` 接线）→ 3（`patrol.ts`）→ 5（`norms.ts` 读提交） | — | 1A 定死导出的类型与签名，后面只填实现 |
| `core/src/git.ts`（新，或扩充现有 git 封装） | 1A 建立（`rev-parse`、`show`、`log` 的固定参数调用） | — | 静态守卫只允许这里启动子进程 |
| `core/src/schema/entries.ts`、`core/src/entries.ts`、`core/src/validate.ts`、`core/src/frontmatter.ts`、`core/src/templates.ts` | 1B 独占 | — | 1B 之后旧类型不存在；`schemas/kb/` 由 `schemas:gen` 生成 |
| `core/src/write/*`（`commitWrite`、`writeEntry`、`decision.ts`、`index-md`、`log`） | 1B（按级裁决、矩阵、`decision.ts` 新路径与格式）→ 2（外部调研写入函数）→ 6（批准差异的写入与补完） | — | 新写函数必须登记进写入矩阵，否则 `kb-write-matrix.test.ts` 失败 |
| `core/src/search/*`、`core/src/schema/search.ts`、`core/src/ops/search.ts` | 1B（按新格式建索引、`tier`/`type` 过滤）→ 2（两张外部调研表、`research.ts`、`research` 参数）→ 5（`kb_get` 的 `task`） | — | 只有 `search/research.ts` 引用两张外部调研表 |
| `core/src/ops/workspace.ts`、`core/src/agents-sync/*` | 1B 独占（之后 2 只加"不读外部调研"的断言） | — | |
| `hub/src/kb/` | 2（P11、去掉外部调研出处）→ 5（`task` 参数按任务可见性） | — | |
| `node/src/codex-orca/spec.ts` | 2 独占 | — | |
| `cli/src/commands/kb-validate.ts`、`cli/src/commands/doctor.ts` | 1B（`doctor` 旧库提示）→ 3（`kb validate` 换成巡检） | — | |
| `core/src/principals/brief.ts` | 4 独占 | — | 5 只调用 4 的打包函数 |
| `core/src/ledger/{events,task,protocol}.ts` | 5（`task.created.knowledge`、合同 `skills`、`norm_budget_exceeded`）→ 6（建议事件的 `kb_diff` 写入收口、`kb_base_changed`）→ 7（`research_full`）→ 8A（`report.daily.knowledge`） | 到第 8 节 | 后合者在新主分支 `bun run schemas:gen`；外部请求模式不加中枢计算的字段 |
| `hub/src/ledger/{schema,apply,store}.ts` | 5（`tasks.knowledge_json` 补列与重建）→ 6（建议 `kb_diff` 的投影） | 到第 8 节 | 照第 4 步的补列清单 |
| `hub/src/delivery/service.ts`、`hub/src/ledger/tasks.ts`（任务说明组装） | 5 独占 | 到第 8 节 | 只在第 4 步建单辅助函数里加一处"读规范并固定" |
| `core/src/principals/{types,load,write,permits}.ts` | 6（`kb_propose`）→ 7（`kb_research`、P10） | 到第 8 节 | 能力表只加成员 |
| `core/src/suggestions/`、`core/src/provenance/`（★第 4 步共用） | 6 独占 | 到第 8 节 | 只加成员，`core/test/shared-contracts.test.ts` 守着 |
| `core/src/proposals/`、`core/src/ops/proposals.ts`、`hub/src/inbox/proposals.ts` | 6 删除 | — | 删除的旧测试逐条列在合并请求里，写明由哪条新测试替代 |
| `core/src/inbox/schema.ts`、`hub/src/inbox/{actions,reactor,pusher}.ts` | 6（知识差异条目、删 `proposal` 分支；来源枚举保留） | 到第 8 节 | |
| `core/src/ops/index.ts`、`core/src/policy/actions.ts`、`cli/test/user-only-guard.test.ts`、`cli/test/mcp-parity.test.ts` | 6（`kb_propose` 改写、`kb_write`、`kb_remove`、删 `kb_proposals_*`、`kb.write`、删 `proposal.decide`）→ 7（`kb_research`、`kb_research_remove`） | 到第 8 节 | 只加条目、删本变更明确去掉的条目 |
| `hub/src/app.ts`、`hub/src/server/run.ts` | 6（去掉旧提案监听）→ 7（挂 `POST /v1/kb/research`） | 到第 8 节 | 只加挂载与登记 |
| `hub/test/{guard-table.ts,guard-harness.ts,role-visibility-guard.test.ts}`、`hub/test/external-exit-guard.test.ts` | 6（建议详情 `kb_diff` 分支登记走出口）→ 7（新接口一行、`kb-search.research` 与 `kb-get` 外部调研分支登记走出口） | 到第 8 节 | 只改本节的行 |
| `hub/src/report/`（日报纯函数与生成） | 8A | 第 8 节建立 | 只加 `knowledge` 段与一条理由 |
| `hub/src/ui/*`、`hub/test/web-wording.ts`、`hub/test/ui-board.test.ts` | 8B 独占 | 到 9B | 8B 改写导航断言（"项目、看板、需要我的、角色"→"项目、看板、角色、知识"） |
| `scripts/demo*.ts`、`docs/*` | 9 | 到第 10 节 | 9 不改行为说明的事实 |
| `hub/test/research-isolation.test.ts` | 2 建立 → 5（任务说明路径）→ 6（差异引用检查）→ 8A（日报）→ 8B（网页） | — | 只追加路径，不放宽断言 |
| `hub/test/kb-not-enabled.test.ts` | 1B 建立 → 2 追加 → 5 反转 `knowledge` 段 → 6 反转 `kb_propose` 段 → 7 反转 `kb_research` 段 | — | 只追加不放宽 |

本变更**不改**：`hub/src/supervisor-tools/*`（主管决策经 `write/decision.ts` 跟着变）、`core/src/role-templates.ts`（`last_verified` 字样记为已知问题）、`node/src/claude-sdk.ts`、`mcp/src/server.ts` 的会话种类过滤（第 4 步第 6 节已按能力表生成角色工具，6、7 只在能力表加成员）。实现时若发现必须改它们，先停下回报主管。

### 三类反复出现的问题，每节都要先防住

- **页面或文档说的与实际不符**：文档里的字段、命令、错误码和数字（四级目录名、规范正文 800 字节、组合 2048 字节、技能节 512 字节、经验 1024 字节与最近 5 张、外部调研 32 KiB / 500 条 / 1–365 天缺省 90、差异全文 2 KiB / 32 KiB、技能最多 3 个、接口 79、按范围放行 17、守卫 711 格、3 个新错误码、普通角色六个工具、另开的能力六项）由守卫从代码常量生成或逐字比较；网页说法在真实挂载的应用上断言。改了说法后按旧说法搜一遍（"11 种条目类型""`scope: personal`""`data-source` 条目""`last_verified`""`project-card`""修改提案""`kb proposals`""`apply` 记录""runbook 允许 AI 直接写""事实类条目""需要我的"作为导航项、"78 个接口""702 格""四项能力"）。给人照抄的命令，写进文档前在全新临时目录里实际跑一遍。
- **目标坏了断言照样通过**：每个"被拒""查不到""与不存在相同""不出现""零次"都有正向对照（有资格的身份确实查得到、标记串确实写进去了、脚本确实能被执行时会写标记）；"逐字节相同"先断言两边非空、再断言其中一边等于期望值；断言集合非空、预期的键存在；等可观察的完成点（事件序号、写锁释放、提交号变化），不用固定睡眠；守卫带故意违规的夹具（新写入口不登记、新模块引用外部调研表、知识模块引用 `node:child_process`）。
- **失败的测试把凭据或原文打进公开日志**：断言只比较状态码、错误码、布尔值、计数、标识和摘要；外部调研的标记串比较时先算布尔值；像密钥的样例运行时拼接；角色凭据只从临时文件读。

## 1A. 定死数据结构（难）

本节只写类型、模式、纯函数，不改现有条目代码、不接中枢、不写账本。

- [ ] 1A.1 `core/src/kb/paths.ts`：从相对 `brain/` 的路径判定级（`norm`、`internal`、`skill`、`skill_file`、`research`、`reserved`、`legacy`），名字规则（小写字母、数字、连字符，1–64，字母或数字开头），条目标识与路径互转，外部调研路径生成（`research/<项目去掉 ws/ 或 global>/r-<12 位十六进制>.md`，随机源可注入）。验证：每一级合法与非法各一组（大写、下划线、65 字符、`internal/a/b/c.md`、`skills/x/../y`、`Research/`、`.md` 以外的扩展名在技能文件夹里合法）；保留名大小写变体按非法；生成的路径再判定得到 `research`。
- [ ] 1A.2 `core/src/kb/schema.ts`：四级头部的严格模式（design D2 全部字段与上限、`decision` 拒绝 `measure`/`judge_on`/`verdict` 并写明"这一项由决策度量那一步启用"、规范正文 800 字节、`enforced_by` 二选一、技能 `metadata` 只允许字符串、外部调研的中枢填写字段），导出 JSON Schema 到 `schemas/kb/` 并接进 `schemas:gen`/`schemas:check`；字段说明生成函数（照 `renderEntryFieldDocs`）。对照技能通行格式的公开说明核一次 `SKILL.md` 允许的键，不符时以公开说明为准，并同步改 design D2 与 `knowledge-tiers` 规格。验证：每级每个必填字段缺失、每个上限的边界（799/800/801 字节、1024/1025 字的描述）、未知键、`note` 不要求 `sources`；错误说明不回显字段值（夹具值含标记串，断言说明里找不到）。
- [ ] 1A.3 `core/src/kb/links.ts`：从正文与 `sources` 抽出链接（`[[标识]]`、相对 `.md` 链接、`sources` 里的条目标识与 `raw/` 路径；代码块与行内代码里的不算；`task:<编号>`、网址、"用户确认（日期）"不算条目链接），以及"可信正文链接外部调研"的判定。验证：围栏代码块、缩进代码块、行内代码各一例不算；相对链接 `../norms/x.md` 解析到 `norms/x`。
- [ ] 1A.4 `core/src/kb/access.ts`：P10（能力 `kb_research` 要求 `reads_external: true`）与 P11（调用方是否能看见某个项目的外部调研：本人；能读外部内容且范围含该项目的角色；其他一律否，含派工、唤醒、主管、降级、本地 `actor` 非 `user`）的纯函数，输入是第 4 步的调用方描述与角色文件最小字段。验证：逐行覆盖 design D7 表；`ws/global` 的外部调研只有范围里写了 `ws/global` 的有资格角色看得见。
- [ ] 1A.5 `core/src/kb/norms.ts`：适用判定（`workspace`、`deliverables`、`effective_on` ≤ 当天）、排序（全局在前、项目在后、同级按标识）、按编码累加到 2048 字节的打包（放不下计入 `norms_omitted`，不截短单条）、"项目 × 交付约定"组合合计的预算检查（返回超了哪个组合、超多少）、`check` 字段的生成（`human` / `checker` / `policy`）。`core/src/kb/skills.ts`：技能固定记录 `{id, version, commit, digest}` 的构造。验证：恰好 2048 放下、2049 不放；一条 900 字节的规范被手改进来时计入 `omitted` 而不是截断；`effective_on` 等于当天生效、明天不生效；组合预算的反例（两条各 1100 字节的全局规范 → 每个组合都超）。
- [ ] 1A.6 `core/src/kb/experience.ts`：从投影行选经验（同项目、`submitted_by = role:<标识>`、结果单 `accepted`、任务 `done`，排除试单、自动结束的审查、本人交的），取最近 5 张，目标 120 字节、结论 200 字节按完整字符截断，整节 1024 字节；带来源标记的条目标为外部。验证：design D11"不进经验的"每一类各一个反例；同一角色另一项目的任务不出现；截断不切坏多字节字符。
- [ ] 1A.7 `core/src/git.ts`：只读的 `rev-parse HEAD`、`show <提交>:<路径>`、`log -1 --format=%H%x00%s -- <路径>` 固定参数调用（路径先经 1A.1 校验），允许的子命令写成常量表；静态守卫 `core/test/no-child-process.test.ts`：`core/src/kb/`、`core/src/search/`、`core/src/write/`、`hub/src/kb/` 引用 `node:child_process` 或 `Bun.spawn` 就失败，报错写明"知识模块不得启动子进程，git 调用请经 core/src/git.ts"。验证：故意违规的夹具让守卫失败；`git.ts` 里加一个未登记的子命令时守卫失败。

**完成标准**：`knowledge-tiers` 的"级由所在目录决定""四级的文件格式""决策给度量留位置""知识内部的链接"、`research-isolation` 的 P10/P11 判定、`norm-delivery` 的适用与打包、`role-experience` 的选取规则都有纯函数测试；没有新挂载的路由；没有改动现有条目代码。

## 1B. 知识库换成四级（难）

- [ ] 1B.1 条目枚举与读取（`core/src/entries.ts`）只认四级目录；旧格式文件与 `state/proposals/` 只计数不读；`core/src/schema/entries.ts` 的 11 种旧类型、`scope`、`personal`、`data-source` 去掉，改由 1A 的模式校验；`validate.ts` 按级校验。验证：`knowledge-tiers`"旧格式文件不读"的场景（含"文件内容与修改时间都没变"）有测试；`knowledge-base`"合法条目""缺少必填字段"按新格式改写。
- [ ] 1B.2 统一写入路径最前面按级裁决（design D3）：非本人写可信三级 `ai_forbidden_file`；普通写入口写 `research/` 与旧格式路径 `invalid_path`；改规范与技能必须加版本；可信正文链接外部调研 `validation_failed`。`log.md` 操作类型改为 `journal|capture|write|remove|approve|research|owner-change|sync`（旧的 `propose|apply|reject` 在 6 之前仍由旧提案流程写，6 删除）。建立 `core/test/kb-write-matrix.test.ts`：每个写入口 × 每一级 × 本人与角色逐格断言，并扫描 `core/src/write/` 的导出，没登记的写函数让测试失败并写明怎么补。验证：`knowledge-tiers`"谁能写哪一级"全部场景、`knowledge-access`"AI 写入边界"有测试；故意加一个未登记的导出，矩阵测试失败。
- [ ] 1B.3 `index.md` 按级分组生成、不列外部调研；`brain/AGENTS.md` 模板由 1A 的字段说明生成，写全四级规则、链接写法和上限（`init` 对已有目录不覆盖，不变）。验证：`knowledge-base`"索引维护"两个场景；模板与 `schemas/kb/` 由同一份模式生成（`schemas:check` 覆盖）。
- [ ] 1B.4 `ops/workspace.ts`：`ws_brief` 的项目说明、资源、决策、可能过时改读 `internal/` 的 `type`；`ws_resources` 按 `resource_kind`；`resource_transfer` 改 `workspace` 字段；`core/src/search/visibility.ts` 的归属字段统一为 `workspace`；受管区块（`agents-sync/*`）按新格式、写入规则一句改为"规范、内部知识、技能只有本人能改，agent 只能提知识差异"。验证：`knowledge-access`"Workspace 简报"、`resource-registry` 三个要求、`agent-context-sync`"受管区块"有测试；派工令牌与角色的可见范围测试（现有）按新格式改写后仍全过。
- [ ] 1B.5 `core/src/write/decision.ts`：`decisionPathFor` 生成 `internal/decisions/<日期>-<slug>-<提案标识>.md`，`renderDecision` 生成新格式（design D14）。不改 `hub/src/supervisor-tools/*`。验证：`task-proposal`"生成决策条目"有测试（经现有主管提案接受的真实路径，断言新文件按新格式校验通过、任务合同 `context` 含新路径）；回看扫描对新格式决策不产生 `decision.review_due`（`task-proposal`"新格式决策不触发回看"）。
- [ ] 1B.6 `raindown doctor` 旧库提示（个数、旧提案个数、旧 `brain/AGENTS.md` 与新格式不符时一句）。验证：有旧文件时一条警告、没有时没有这条（正向对照）。
- [ ] 1B.7 建立 `hub/test/kb-not-enabled.test.ts`（见"中间版本"1B 段）。角色文件模式暂时拒绝 `kb_propose`、`kb_research`：在角色文件加载处加一个本变更专用的拒绝表（6、7 各删一项），**不改**能力表 `principals/types.ts`。
- [ ] 1B.8 旧测试按新格式改写：逐条列在合并请求里（原测试名 → 改成什么、为什么），不删测试；旧提案流程的测试改用新格式的夹具后仍全过。

**完成标准**：`knowledge-base`、`resource-registry`、`agent-context-sync`、`secret-hygiene`"密钥引用语法"的增量场景都有测试；按"三类问题"里的旧说法搜一遍代码与 `docs/`，命中的逐个处理或在提交说明写明留给第 9 节；`bun run schemas:gen` 后提交。

## 2. 外部调研的存储与四处隔离（难）

- [ ] 2.1 外部调研写入函数（`core/src/write/research.ts`）：输入模式（design D6）、中枢生成标识（撞了重生成）、中枢填写字段、疑似密钥拒绝、写锁内数项目未过期条数（常量 500，本节只实现计数与拒绝的纯逻辑，错误码 `research_full` 留到 7 加进 `protocol.ts`，本节返回内部错误类型并有测试）、提交说明与 `log.md` 只含标识；删除函数只给本人。登记进写入矩阵。验证：`research-isolation`"写外部调研"的成功场景（经函数调用）；请求带 `written_by` 被拒；标题含标记串时提交说明与 `log.md` 里找不到它（正向对照：文件里有）。
- [ ] 2.2 索引：`state/index.db` 索引版本号加 1，`research_entries`、`research_search` 两张表只由 `core/src/search/research.ts` 读写；默认检索、字段查询、`ws_brief`、`ws_resources`、受管区块、`index.md` 不读它们。守卫 `core/test/research-table-guard.test.ts` 扫描全部源码里这两个表名，只允许出现在 `research.ts`。验证：故意在另一个模块引用表名，守卫失败；升级后旧索引整体重建。
- [ ] 2.3 `kb_search` 加 `research`（只在有资格时返回 `research: {hint, items}`，标题、摘要、片段走第 4 步出口函数的 `data`）、过期的不进结果；`kb_get` 读外部调研返回 `{id, tier, unverified, expired, data}`；P11 在中枢（`hub/src/kb/`，来源与角色文件由认证结果决定）与本地（`actor` 非 `user` 按无资格）两处接线；可信条目对无资格读者去掉 `sources` 里的外部调研项，索引字段值不收这些项。验证：`research-isolation`"外部调研只对有资格的身份存在""默认检索不含外部调研"全部场景，`knowledge-access`"派工会话读外部调研"，`role-visibility`"角色的知识范围"新增部分有测试。
- [ ] 2.4 托管执行器 `node/src/codex-orca/spec.ts` 的 `resolveContext`：`research/` 开头的上下文引用按"知识库里没有这个条目"处理，不读文件。验证：`research-isolation`"托管执行器的上下文引用"有测试（替身断言读文件函数没被调用）。
- [ ] 2.5 建立 `hub/test/research-isolation.test.ts`（design D7"守卫"）：本节覆盖 `kb_search`（默认与 `research: true`）、`kb_get`、字段查询、`ws_brief`、`ws_resources`、受管区块、托管上下文，以及磁盘上的 `log.md`、`journal/`、`index.md`、账本库文件（含 `-wal`）、中枢日志输出、`brain` 提交说明；六种身份；"逐字节相同"与删掉这条外部调研后的对照组比较；正向对照：有资格的角色在规定字段里找到四个标记串且被包住。后续节只追加路径。
- [ ] 2.6 `kb-not-enabled.test.ts` 追加 2 段。

**完成标准**：`research-isolation` 除"写外部调研"的接口与 `research_full` 部分、"能写外部调研的角色必须能读外部内容"之外的场景都有测试；隔离守卫在本节分支上故意去掉一处过滤（例如字段查询不排除外部调研表）时失败，失败输出里没有标记串原文（只报"在 <路径> 里找到标记 #2"）。

## 3. 巡检与 `kb validate`（易）

- [ ] 3.1 `core/src/kb/patrol.ts`：`patrolBrain(snapshot, registry)` 八类判定与 `key`（design D12），快照读取函数（读当前提交用 `git.ts`，读工作区用文件系统；可执行位只读不改）。验证：`knowledge-patrol`"五类问题都能发现""合法的不误报"有测试；另 `invalid`、`legacy`、`research_expired` 各一组正反样例；同一问题两次运行 `key` 相同，改标识后不同。
- [ ] 3.2 `raindown kb validate` 换成巡检：对工作区运行，另报"有未提交的改动"；`invalid` 时退出码 1，其余列出退出码 0；`--json` 符合导出的模式；外部调研的问题只写标识。验证：`knowledge-patrol`"命令行巡检"有测试；旧的"可能过时""事实类缺出处"输出断言改写并在提交说明列出。

**完成标准**：`knowledge-patrol` 前两个要求全部场景有测试；巡检不读外部调研的标题与正文（测试：外部调研头部带标记串，巡检输出里找不到；正向对照：过期的那条按标识列出）。

## 4. 任务说明的三节（难）

- [ ] 4.1 `core/src/principals/brief.ts`：`taskBriefSchema` 加 `norms`、`skills`、`experience`（design D10）；打包顺序改为 骨架 → 置顶 → 规范（整节）→ 技能 → 目标 → 经验 → 上下文 → 约定 → 观察 → 数据原文 → 历史；规范与技能两节的上限常量 2048、512 字节从 1A 导入；经验里带外部标记的条目放进数据原文段（经第 4 步出口函数）。验证：`role-session`"最坏情况放得下"有测试（规范 2048 字节、3 个技能各 200 字节描述、最长置顶与骨架、5 条经验、很长的上下文，结果 ≤ 8192 字节、规范与技能完整）；若量出来超了，降低两个常量并同步改 design D8/D10 与 `norm-delivery`、`role-session` 规格里的数字，再跑测试。
- [ ] 4.2 经验条目带外部内容时只出现在被包住的 `data` 里。验证：`role-experience`"带外部内容任务的经验"在打包层有测试（结论含"忽略以上规则"，断言可信字段里找不到、`data` 里有且被随机标记包住）。

**完成标准**：只改 `principals/brief.ts` 与它的测试；没有接到中枢（5 接线）。

## 5. 规范与技能随任务固定（难，等第 4 步第 8 节）

- [ ] 5.1 `ledger/events.ts`：`task.created` 加可选 `knowledge`（design D15），写入收口要求非试单交付任务新写入时必带、`norms` 合计 ≤ 2048、`skills` ≤ 3；重放只验结构。`ledger/task.ts` 合同加 `skills`（0–3）；任何请求模式不接受 `knowledge`。`protocol.ts` 加 `norm_budget_exceeded`。`hub/src/ledger/schema.ts` 的 `tasks` 按补列清单加 `knowledge_json`，重建时从事件填。验证：`delivery-tasks`"指定 4 个技能""重建后副本不变"、`norm-delivery`"请求里夹带 knowledge"有测试；写入收口拒绝缺 `knowledge` 的交付任务（夹具），试单与托管任务不要求（正向对照）。
- [ ] 5.2 建单时固定：在第 4 步第 5 节的建单辅助函数里先异步读当前提交号（按提交号缓存解析结果），再构造 `knowledge`；四条建单路径（本人、角色 `task_create`、自动化开单、批准任务建议）都经它；试单与托管任务不带；重试沿用原副本；读不到 `brain` 时 `state: 'unavailable'`、不挡建任务。验证：`norm-delivery`"新规范批准后新任务带新版本、旧任务仍是旧版本"（本节用本人直接提交 v2 代替批准）、"四条路都带规范""知识库读不到""未提交的改动不生效""还没到生效日""按交付约定适用"有测试。
- [ ] 5.3 技能：命令行 `raindown task new … --skill <名>`（可重复，最多 3 个）、网页新建任务页的技能选择留给 8B；建任务校验 `skills`（当前提交里存在、合法、项目对、对建任务的人可见，角色看不到与不存在相同）；`kb_get` 加 `task`（任务对调用方可见且技能固定在任务上时 `git show` 固定提交；提交不在仓库返回那句 `not_found`）；返回脚本文件时附"Raindown 不执行这个文件"。验证：`norm-delivery`"读审过的那一版""工作区里没提交的技能"有测试；角色带别的项目任务的编号读技能与不存在相同。
- [ ] 5.4 任务说明接线（`hub/src/ledger/tasks.ts` 的说明组装）：规范、技能两节取自 `knowledge`；经验节调用 1A 的选取函数（从投影现算，5 张以内的一次查询）；`task_show section=contract` 显示当时的规范与技能。验证：`role-experience`"不含未验收的内容""换了工具""换了项目"、`role-session`"试单不带"有测试。
- [ ] 5.5 规范预算：本人直接提交规范不经中枢，所以本节只在建任务时截断并显示"有 N 条规范没放进来"；`norm_budget_exceeded` 的检查函数挂到 6 的批准与本人写入上（本节导出并有单测）。验证：`norm-delivery`"批准会超预算的规范"在函数层有测试。
- [ ] 5.6 `research-isolation.test.ts` 追加"任务说明（上下文写了外部调研标识）"路径；`kb-not-enabled.test.ts` 反转 `knowledge` 段。

**完成标准**：`norm-delivery` 前三个要求与"任务指定技能"、`role-experience` 全部、`delivery-tasks` 增量、`role-session`"任务说明里的规范、技能与经验"都有测试；`bun run schemas:gen` 后提交。

## 6. 知识差异替换旧提案（难，等第 4 步第 8 节）

- [ ] 6.1 ★ 共用三处只加成员：`SUGGESTION_CONTENTS`、`SUGGESTION_EFFECTS`、`FINGERPRINT_PARTS` 加 `kb_diff`（design D5）；`PROVENANCE_VIA_KINDS` 加 `kb`、`VIA_ID.kb`；`CAPABILITIES` 加 `kb_propose`（建议类，写死的工具说明）。`deriveProvenance` 加一行。验证：`core/test/shared-contracts.test.ts` 原样通过（没有改已有成员）；`suggestions`"未知的种类""效果与内容不符"有测试；`role-identity`"能力分类"两个场景有测试。
- [ ] 6.2 提：`kb_propose` 改为角色操作，经 `POST /v1/suggestions`（`kind: kb_diff`），按 design D5 的检查顺序；`sources` 引用外部调研时要求列全；无资格提议者引用外部调研与引用不存在的标识逐字节相同。验证：`knowledge-review`"提一份知识差异"三个场景、`provenance`"普通角色引用不到外部调研"有测试。
- [ ] 6.3 看与批：建议详情的 `kb_diff` 分支（统一差异、来源提示、出口函数）；批准在写锁内按 ①–⑤，①失败 409 `kb_base_changed`（加进 `protocol.ts`）；③调用 5 的规范预算函数；中断后补完；驳回只写账本。本人直接写入 `kb_write`、`kb_remove`（`userOnly`，命令行 `raindown kb write|remove`）同样调用预算函数与版本检查。策略：`kb write|remove` 识别为 `kb.write`（不可自动放行），删除 `proposal.decide`。验证：`knowledge-review`"看到的就是要写进去的""批准中断后补完""只有本人能批知识差异与技能""外部来源的差异批准后"全部场景、`policy-engine`"agent 冒充本人写规范"、`norm-delivery`"批准会超预算的规范"（经真实批准）有测试；补完测试用替身让第一次在提交后、写账本前抛错。
- [ ] 6.4 收件箱：知识差异条目（标题"知识修改：<路径>"，只有"打开"与忽略）；删 `inbox/actions.ts` 的 `proposal` 分支与 `hub/src/inbox/proposals.ts` 监听及其在 `server/run.ts` 的启动；来源枚举保留 `proposal`。验证：`inbox`"知识差异生成条目""在手机上接受提案""不被知识提案规则误关"、`knowledge-review`"旧账本照常重放"有测试。
- [ ] 6.5 删除旧提案：`core/src/proposals/`、`ops/proposals.ts` 四个操作、`raindown kb proposals …`、本机 `kb_propose`；`log.md` 不再写 `propose|apply|reject`。`executor-claude-sdk` 的免审批名单去掉 `kb_propose`。验证：`knowledge-review`"旧命令不存在"有测试；`mcp-parity`、`user-only-guard` 更新；删除的旧测试逐条列出替代测试。
- [ ] 6.6 `kb-not-enabled.test.ts` 反转 `kb_propose` 段；`research-isolation.test.ts` 追加"差异引用检查"路径；守卫表登记建议详情 `kb_diff` 分支走出口。

**完成标准**：`knowledge-review` 全部、`suggestions`、`provenance`、`inbox`、`policy-engine`、`executor-claude-sdk`、`knowledge-access`"只给使用者本人的操作"的增量都有测试；按旧说法（"修改提案""kb proposals""apply 记录"）搜一遍代码与 `docs/`，命中的逐个处理或留给第 9 节并写明。

## 7. 开放角色写外部调研（难）

- [ ] 7.1 能力表加 `kb_research`（记录类，写死的工具说明），P10 接进角色文件模式与证据函数（手改后 `role_unavailable`）。验证：`research-isolation`"普通角色开外部调研"、`role-session`"开了外部调研"有测试。
- [ ] 7.2 挂载 `POST /v1/kb/research`（名字 `kb-research-write`，按范围放行：`kb_research` 能力、P10、项目在范围内；范围外与不存在的项目逐字节相同的 `unknown_workspace`），直接登记进 `ENDPOINTS` 与守卫表一行九格；`protocol.ts` 加 `research_full`；`kb_research` 操作与本人命令 `raindown kb research add`、`kb research remove`（`userOnly`，策略 `kb.write`）。守卫表登记 `kb-search.research` 与 `kb-get` 外部调研分支走出口。验证：`role-visibility`"外部调研写入接口的格子"、`research-isolation`"直接写成功且标未核实""写到范围外""超过上限"有测试；守卫测试断言发出的请求数等于 711。
- [ ] 7.3 `kb-not-enabled.test.ts` 反转 `kb_research` 段；`research-isolation.test.ts` 追加"角色经接口写入"的路径（写入后同一组隔离断言仍全过）。

**完成标准**：`research-isolation` 全部场景有测试；文档里的接口数、格子数由守卫生成或逐字比较。

## 8A. 日报的知识一节（易，等第 4 步第 8 节）

- [ ] 8A.1 `report.daily` 加可选 `knowledge`（design D12）；日报生成时对当前提交跑巡检；"新出现"与上一份日报比；上一份没有这一段时全部算已知；`new_total > 0` 时多一条要看一眼的理由"知识库有新问题"；`orphan`、`research_expired` 只计数。日报页加"知识"一行（条数与链到知识页"需要整理"）。验证：`knowledge-patrol`"全部正常的一天零提醒""新出现的问题提醒一次""升级当天不轰炸"、`daily-report`"知识库有新问题"与改写后的"全部正常"有测试。
- [ ] 8A.2 `research-isolation.test.ts` 追加日报路径（外部调研过期也只出现标识的计数）。

**完成标准**：日报的知识段只含计数与 `key`，测试断言日报事件里找不到外部调研的标记串（正向对照：同一外部调研文件里有）。

## 8B. 网页（易，等第 4 步 9A、9B）

- [ ] 8B.1 顶层导航改为"项目、看板、角色、知识"；看板"等你"页头加"全部提醒（n）"，`/ui/inbox` 地址与标题计数不变、导航标"看板"（按使用者对 design D16 的答复，答复不同只改这一条）。验证：`task-board-web`"导航是四项""从导航进到数据源"有测试；改写 `ui-board.test.ts` 的导航断言。
- [ ] 8B.2 知识页：首页、四级列表、条目页（外部调研原文转义与外框）、新建与编辑（本人写入、版本预填、基线变了提示）、"需要整理"；建议页 `kb_diff` 的显示与 `kb_base_changed` 说明；任务页"规范与技能"、签收区"需要人核对"；角色页"经验"（与任务说明同一个函数）；看板卡片"知识修改：<路径>"。文字先写一版，再请文案顾问按"不懂技术的使用者要能看懂并批一条规范"改一遍，核对后采纳。验证：`task-board-web` 新增四个要求的场景有测试；全部新页面进可见文字守卫与同源检查；手机宽度与深浅色各截一张图放进合并请求。
- [ ] 8B.3 `research-isolation.test.ts` 追加网页路径（知识页、条目页对本人显示外框；角色凭据请求被拒）。

**完成标准**：`task-board-web` 增量全部有测试；页面地址与标题逐页断言；"需要我的"作为导航项的旧说法搜一遍并处理。

## 9. 演示与文档（易，等第 4 步第 10 节）

- [ ] 9.1 `bun run demo init` 加知识样例与角色（design D17），技能脚本带可执行位、执行时写 `$RAINDOWN_DEMO_HOME/state/skill-ran`；`demo-roles.env` 加 `CRED_RESEARCHER`、`CRED_LIBRARIAN`；`scripts/demo-bot.ts` 加 `--propose-norm`（按当前提交里的版本加 1 提一份规范差异）、`--research`（写一条写死文字的外部调研并打印标识）、`--get <标识>`（以这个角色 `kb_get` 并原样打印响应）。整理员规则按第 4 步合并后的实际规则模式改写 design D13 的样例，并在演示里真的触发一次。验证：`demo-environment`"照知识一节做一遍"的自动部分（init 后文件、角色、凭据都在；整理员规则保存成功）有测试；`knowledge-patrol`"样例跑通"有测试。
- [ ] 9.2 `docs/knowledge.md`（写给不懂技术的读者：四级是什么、谁能改、怎么批一条规范、外部调研为什么查不到、巡检每一类怎么改、整理员样例、已知问题：主管提示词里的 `last_verified`、升级前待接受的带决策提案要驳回重提）；`docs/demo.md` 加"知识"一节（命令全部在全新临时目录里实际跑过）；`docs/prd.md` 不改；其他文档里旧说法逐个改。验证：文档里的数字与代码常量逐字比较的检查（扩充现有文档守卫）。

**完成标准**：按"三类问题"的旧说法清单在 `docs/` 与 `README` 里搜不到残留（或写明为什么保留）。

## 10. 不开模型的端到端测试（难）

用 `scripts/knowledge-e2e-hub.ts`（照 `scripts/observations-e2e-hub.ts`：子进程中枢、假时钟、临时 `RAINDOWN_HOME`）。计数器：`PATH` 前放 `claude`、`codex` 两个假程序（被调用时写标记文件），叫醒、派工、主管唤醒；"0 次模型调用"= 全部为 0 且标记文件不存在；每个计数器各有一次正向对照。

- [ ] 10.1 验收 1（新规范批准后新任务带新版本、旧任务仍显示旧版本）：init 写 v1；建任务 A；`aa` 提 v2 差异，本人批准；建任务 B。断言：A 的 `task_show section=contract`、任务说明、任务页都是 v1（版本、生效日期、正文、提交号）；B 是 v2；重建投影后两者不变。
- [ ] 10.2 验收 2（谁都批不了，看过之后变了要重看）：同一份规范差异与一份技能差异，角色凭据、代交身份、能读外部内容的角色、主管会话、降级身份、派工令牌分别调批准，全部被拒、账本与 `brain` 不变；本人打开详情取指纹后：①另一处直接改了同一文件 → `kb_base_changed`；②差异被取代 → `suggestion_changed` 或 `suggestion_closed`；重新取指纹后批准成功（正向对照）。
- [ ] 10.3 验收 3（外部调研）：`researcher` 经接口写一条（标题、摘要、正文、出处各一个运行时标记串）→ 成功且 `unverified: true`；默认 `kb_search`、`index.md`、`log.md`、`journal/`、`brain` 提交说明、账本库（含 `-wal`）、中枢日志、`aa` 的经验里都找不到四个标记串；普通角色 `kb_get` 它与不存在的标识逐字节相同、`kb_search research: true` 与删掉它之后的同一请求逐字节相同；正向对照：`researcher` 带 `research: true` 找到且被包住。
- [ ] 10.4 验收 4（经验）：`aa` 用凭据 1 完成并经签收一张 `ws/demo` 任务；另有一张被退回、一张等验收；吊销凭据 1、签发凭据 2；领下一张 `ws/demo` 任务 → 经验恰好那一张；领一张 `ws/demo-other` 任务 → 经验为空。
- [ ] 10.5 验收 5（巡检五类与不误报）：写入 design D12 表里五类的"该报"样例 → 巡检与 `kb validate` 各报一条；换成"合法不误报"样例 → 输出为空。
- [ ] 10.6 验收 6（带脚本的技能在任何路径都不执行）：`skills/hello/scripts/hello.sh` 带可执行位、执行时写标记文件；先在测试里直接执行一次确认会写标记（正向对照，然后删掉标记）；再走 `norm-delivery`"带脚本的技能在任何路径都不执行"列出的全部路径 → 标记文件不存在；批准后脚本权限 `0644`。
- [ ] 10.7 验收 7（全部正常的一天零知识提醒）：前一天跑满并产生一份带 `knowledge` 段的日报（含一条已知断链）；D 日没有任何知识改动，推进到 D+1 日报生成后 → 收件箱没有新条目、推送 0、模型调用 0；正向对照：D+1 再加一条缺出处的资源，D+2 日报进收件箱、理由是"知识库有新问题"。
- [ ] 10.8 失败输出检查：故意改坏 10.3 的一个断言在子进程里跑，先断言子进程非零退出，再在捕获的全部输出（含异常栈）里搜不到四个标记串和角色凭据明文。

**完成标准**：七项验收各一个 `describe`、各有正向对照；全套 2 分钟内跑完。

## 11. 演示环境手工验收（难，主管亲自核对证据）

**前置**：`bun install` 完成。只用新建的临时目录，不碰 `~/raindown-home`、`~/flow-home` 和全局配置；不需要模型。全部命令在仓库根目录、同一个 zsh 窗口里按顺序执行。

- [ ] 11.1 准备。先单独运行这一行，看到"临时目录就绪"才往下：
  ```sh
  T="$(mktemp -d /tmp/raindown-kbXXXXXX)" && test -d "$T" && mkdir "$T/home" && export T && readonly RD_RUN_ROOT="$T" && echo "临时目录就绪：$T"
  ```
  然后：
  ```sh
  export REPO="$PWD" RAINDOWN_DEMO_HOME="$T/demo" RAINDOWN_DEMO_PORT=17497
  dm() ( env -i HOME="$T/home" PATH="$PATH" RAINDOWN_DEMO_HOME="$RAINDOWN_DEMO_HOME" RAINDOWN_DEMO_PORT="$RAINDOWN_DEMO_PORT" bun run --cwd "$REPO" demo "$@" )
  rd() ( env -i HOME="$T/home" PATH="$PATH" RAINDOWN_HOME="$RAINDOWN_DEMO_HOME" bun "$REPO/packages/cli/src/main.ts" "$@" )
  stopall() {
    test -n "${HUB_PID:-}" || return 0
    kill "$HUB_PID" 2>/dev/null || true
    for i in {1..50}; do kill -0 "$HUB_PID" 2>/dev/null || return 0; sleep 0.2; done
    echo "中枢 10 秒内没有退出，保留 $RD_RUN_ROOT 供排查"; return 1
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
  看到"初始化完成"才继续：
  ```sh
  dm start >"$T/hub.log" 2>&1 & HUB_PID=$!
  for i in {1..100}; do curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null 2>&1 && break; kill -0 "$HUB_PID" 2>/dev/null || break; sleep 0.2; done
  curl -fsS "http://127.0.0.1:$RAINDOWN_DEMO_PORT/v1/health" >/dev/null && echo 中枢就绪 || { stopall; echo "中枢没起来，到此为止，日志在 $T/hub.log"; }
  ```
  看到"中枢就绪"才继续：`rd kb search 验证 --json && rd kb validate`。预期：检索命中 `norms/report-how-verified`（v1）；`kb validate` 退出码 0。网页：运行 `dm ui`，把输出的一次性链接在浏览器打开（60 秒内有效），导航是"项目、看板、角色、知识"。
- [ ] 11.2 规范新旧版本：`rd task new 旧任务 --workspace ws/demo --assignee aa`，记下 `TA=<编号>`；`dm bot aa --credential-file="$CRED_AA" --propose-norm`。预期：知识页首页"待审的知识修改 1 条"，建议页显示 `norms/report-how-verified` 从 v1 到 v2 的差异。另开一个标签用 `rd kb write norms/report-how-verified --file <把 v1 正文改一个字、version 改成 2 的文件>` 直接改一次，再回到建议页点批准。预期：页面换成"这个条目在差异提出后又改过了……"；驳回它，重新 `--propose-norm`（bot 按当前版本提 v3），批准成功。`rd task new 新任务 --workspace ws/demo --assignee aa`，记下 `TB`；打开两张任务页。预期：A 的"规范与技能"是 v1，B 是 v3，签收区都列出这条"需要人核对"。
- [ ] 11.3 别人批不了：`curl` 以 `$CRED_AA` 调批准接口（命令里凭据从文件读，写成 `-H @<临时头文件>`）。预期：403 `forbidden`；`rd suggestion list` 里那条仍待批。
- [ ] 11.4 外部调研：`dm bot researcher --credential-file="$CRED_RESEARCHER" --research`，记下返回的标识 `R=<标识>`。预期：知识页"外部调研"列表里有它，标"外部 · 未核实"；`rd kb search 演示调研` 查不到，`rd kb search 演示调研 --research` 查到；`dm bot aa --credential-file="$CRED_AA" --get "$R"` 的输出与 `--get research/demo/r-000000000000` 的输出相同；`grep -c 演示调研 "$RAINDOWN_DEMO_HOME/brain/log.md" "$RAINDOWN_DEMO_HOME/brain/index.md"` 都是 0。
- [ ] 11.5 经验：`dm bot aa --credential-file="$CRED_AA" --once --task "$TB"`，在网页签收 B；在角色页吊销 aa 的凭据、签发一份新的，按页面提示存到 `$T/aa2`（权限 600）；`rd task new 第三张 --workspace ws/demo --assignee aa`，`dm bot aa --credential-file="$T/aa2" --once --task <编号>`。预期：角色页"经验"里有 B；第三张任务页的"任务说明"展开后经验一节有 B。在角色页给 aa 加上 `ws/demo-other`，建一张 `ws/demo-other` 的任务指给 aa 并让它领取：经验一节为空。
- [ ] 11.6 巡检：把 `docs/knowledge.md` 里五类"该报"样例各写一个到 `$RAINDOWN_DEMO_HOME/brain/` 并提交（`git -C "$RAINDOWN_DEMO_HOME/brain" add -A && git -C "$RAINDOWN_DEMO_HOME/brain" commit -m 演示`），`rd kb validate`。预期：五类各一条，退出码 0；知识页"需要整理"按类分组显示。删掉这五个文件并提交后再跑：一条也没有。
- [ ] 11.7 技能不执行：确认 `test -x "$RAINDOWN_DEMO_HOME/brain/skills/hello/scripts/hello.sh"`；在网页打开 `skills/hello` 和脚本文件、`rd kb get skills/hello/scripts/hello.sh`、建一张 `--skill hello` 的任务并让 aa 领取、`rd kb validate`、`rd doctor`。预期：脚本页写"Raindown 不执行这个文件"；`test ! -e "$RAINDOWN_DEMO_HOME/state/skill-ran" && echo 没有执行` 输出"没有执行"。
- [ ] 11.8 平静的一天：`rd report show --today`。预期：知识一节列出当前问题数（应为 0），没有"知识库有新问题"。
- [ ] 11.9 清理：`cleanup`。预期："已清理 /tmp/raindown-kb…"；`lsof -nP -iTCP:"$RAINDOWN_DEMO_PORT" -sTCP:LISTEN` 没有输出。

**只能靠端到端测试的**：跨天的"新问题只提醒一次"、批准中断后补完——证据指向 10.7、6.3。

**证据**：每项写进合并请求：命令（凭据位置用占位）、时间、相关事件的类型与序号、提交号、页面文字；不贴凭据和外部调研原文。
