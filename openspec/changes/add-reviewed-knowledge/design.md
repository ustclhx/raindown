# Design

## Context

本变更接在 `add-observations-and-triage`（下称"第 4 步"）后面，用它在 D11–D13 定死的共用三处：建议（`core/src/suggestions/`）、来源标记（`core/src/provenance/`）、能力分类与权限（`core/src/principals/types.ts`、`permits.ts`）。这三处**只加成员**，`core/test/shared-contracts.test.ts` 守着。前几步的这些决定是约束，不重做：看不到与不存在相同、错误说明不回显请求里的键和值、工具名与说明写死在代码里、知识访问操作只在 `core/src/ops/` 定义一次、到达中枢的路径都经接口登记与"身份 × 接口"守卫表、普通角色只有六个工具、任务说明不超过 8 KB、账本只追加事件、写入收口与重放分开校验、外部内容只有一个出口函数（第 4 步 D12）。

第 4 步进度：1A、1B、2、3、5 已合并（主分支 `c66c7881`）；4、6、7 在各自分支上（`ustclhx/ot-4`、`ot-6`、`ot-7`）；8、9A、9B、10–12 未开始。本变更的分节按这几个分支**实际改动的文件**排（D19、tasks.md"共改文件"）。

现状（路径相对 `packages/`）：

| 现有的东西 | 现在做什么 | 本变更怎么处理 |
|---|---|---|
| `core/src/schema/entries.ts` | 11 种条目类型、`scope: work\|personal`、事实类要出处 | 换成四级各自的格式（D2），旧类型、`personal`、`data-source` 去掉 |
| `core/src/entries.ts`、`validate.ts`、`write/*`（`commit.ts` 经 `core/src/git.ts` 做 `add`、按路径 `commit`、失败时 `reset`） | `brain/` 下任意路径都是条目；AI 能直接写 runbook，事实类走提案 | 级由所在目录决定；可信三级只有本人能直接写（D1、D3）；批准差异的写入有可核对的提交标记（D5） |
| `core/src/proposals/`、`ops/proposals.ts`、`hub/src/inbox/proposals.ts`、`inbox/actions.ts` 的 `proposal` 分支、策略动作 `proposal.decide` | `state/proposals/*.json`，收件箱 `prop.<id>` 条目，点"接受"合入，看不到差异、没有指纹 | 第 1B 节与格式切换**同批删除**；第 6 节起换成建议 `kind: kb_diff`（D5） |
| `core/src/search/index-db.ts`（`state/index.db`）、`search/visibility.ts`、`hub/src/kb/`（只收派工令牌与角色凭据） | 全文索引与字段查询，字段值既进 `fields` 又进全文；本地三个调用不带身份 | 默认枚举就排除外部调研；外部调研进单独的表（D7）；读取带显式的读取上下文（D7） |
| `brain/journal/`、`brain/briefs/` | 按天日志；旧主管笔记 | 不变；外部调研不写进日志 |
| `raw/` | 原件层，随手记写 `raw/inbox/`，只追加 | 不变，角色仍读不到（D1） |
| `core/src/principals/brief.ts` | 8 KB 任务说明：骨架里放四条置顶（每条 600 字节）与十条观察，之后放目标、上下文、约定、采样、历史 | 观察移到目标之后按剩余空间放，置顶必要时收到 400 字节，加"规范""技能""经验"三节（D10） |
| `core/src/ops/workspace.ts`、`agents-sync/` | 读项目卡片、资源、决策、日志；先全库校验再筛 | 跟着新格式读可信三级，独立枚举与校验，不碰外部调研（D7、D14） |
| `cli/src/commands/kb-validate.ts` | 格式错误、事实类缺出处、可能过时 | 换成巡检（D12） |
| 旧主管的提案接受（`hub/src/supervisor-tools/task-proposals.ts`，提议时就存好 `decision_path`）、`ledger/events.ts` 的 `decisionPath`（只收 `decisions/`）、`decision.review_due` 扫描、`decision_review` | 写、扫、改 `brain/decisions/` | 新写入改到 `internal/decisions/`，旧事件照常重放（D14） |
| `node/src/codex-orca/spec.ts` 的 `resolveContext` | 归一后拼文件名直接读 `brain/` 并写进任务说明，不核项目 | 换成可信条目解析器，按任务项目与 global 授权（D7、D14） |
| `node/src/claude-sdk.ts` | 托管会话免审批名单写死了 `kb_propose` | 去掉（D14） |
| 第 4 步的日报（`report.daily`，第 8 节） | 每天一份，只在有事时进收件箱 | 加"知识"一节（D12） |

## Goals / Non-Goals

**Goals**
- 四级加原件层落成目录、格式和校验；整个 `brain/` 能单独拿走用。
- 可信三级只经本人改；本人批的就是写进去的那份；外部调研能直接写但永远"未核实"，升级只经人审。
- 新任务带着当时生效的规范正文和技能版本，旧任务查得到当时那一版。
- 外部调研在写入、检索、日志、索引四处按级、按项目隔离；不能读外部内容的身份看不出它存在。
- 角色带着自己在这个项目里通过验收的经验，换工具不丢，换项目不带。
- 巡检由程序做，正常的一天零提醒。

**Non-Goals**
- 保证模型真的读了、照做了规范或技能（PRD §11.2）。
- 挡住同一台电脑上直接读写 `brain/` 文件的本机程序（PRD §11.2）；外部编辑器不遵守应用的写锁，本变更只承诺"发现不一致就停下并保留双方内容"。
- 决策的度量与判定（第 6 步）。

## Decisions

### D1 四级与原件层：级由所在目录决定

```
brain/
  AGENTS.md            格式说明（init 写入；本人可改，不被覆盖）
  index.md             生成：只列规范、内部知识、技能
  log.md               只追加
  journal/  briefs/    不变（不是条目）
  norms/<名>.md                      规范
  internal/<名>.md 或 internal/<子目录>/<名>.md   内部知识
  skills/<名>/SKILL.md（及文件夹里的其他文件）     技能
  research/<项目>/r-<12 位十六进制>.md             外部调研
raw/                    原件层（独立 git 仓库，不变）
```

- **一条规则**：一个文件属于哪一级只看它在 `brain/` 下的第一层目录，头部字段里不写级；改级就是换目录（走新增与删除）。不加会坏什么：级写在头部字段里时，手改一个字段就能把外部调研"改成"内部知识。
- `<名>`、技能文件夹名、`internal/` 下的子目录名：小写字母、数字、连字符，以字母或数字开头，1–64 字符；技能文件夹名另不以连字符结尾、不含连续连字符（技能通行格式）。技能文件夹里其他文件的每一段路径：小写字母、数字、点、连字符、下划线，**首尾都不能是点**（这样不会带进 `.gitattributes`、`.git*` 之类的属性或配置文件），整条标识不超过 200 字符（与建议的 `target` 上限一致）。外部调研的路径由中枢生成，`<项目>` 是项目标识去掉 `ws/`（`global` 表示全局）。
- **只认规范形式**：从工作区和从 git 树读取时都逐段核对——名字必须是上面的规范形式（大小写、Unicode 兼容字符变体一律不认）、真实类型必须是普通文件或目录（**不跟随符号链接**，拒绝嵌套仓库与其他对象）、保留名（`AGENTS.md`、`index.md`、`log.md`、`journal`、`briefs`）的大小写变体不是条目。写入同样拒绝。技能文件夹里 `SKILL.md` 是唯一允许大写的文件名。不加会坏什么：大小写不敏感的文件系统上 `Norms/x.md` 与 `norms/x.md` 是同一个文件，链接能把读取带出 `brain/`。
- **条目标识**仍是相对 `brain/` 的路径去掉 `.md`：`norms/commit-checks`、`internal/demo-plan`、`skills/deploy`（指向 `SKILL.md`）、`skills/deploy/scripts/run.sh`（技能里的其他文件，保留扩展名）、`research/demo/r-0123456789ab`。技能里的其他文件必须有一个合法的技能根（同文件夹有合法的 `SKILL.md`），否则不可读。
- **旧格式文件**：保留名与四个目录以外的 `.md`，以及四个目录里路径不合规的文件，都叫旧格式文件，一律不读（D4）。
- **原件层**：`raw/` 的规则不变。原件不是知识，要进知识库由本人直接写或批准一份差异。不加"角色读原件"：原件里可能有本机 agent 记下的外部文字，开放读取需要另一套来源规则。

### D2 四级的文件格式

全部写死在 `core/src/kb/schema.ts`，第 1B 节接进 `core/src/schema/index.ts` 导出 JSON Schema 到 `schemas/kb/`，`brain/AGENTS.md` 由同一处生成字段说明。所有头部字段都是严格的键集合，标题 1–200 字、摘要 1–500 字。篇幅上限按"整个文件的 UTF-8 字节"（规范另限正文）。

| 级 | 必填 | 可选 | 篇幅 |
|---|---|---|---|
| 规范 `norms/` | `title`、`summary`、`version`（≥1 的安全整数）、`effective_on`（日期）、`owner: user` | `workspace`（不写 = 所有项目）、`deliverables`（1–20 个交付约定名，不写 = 所有约定）、`enforced_by`（`{checker: <检查器标识>}` 或 `{policy: <策略动作>}`，不写 = 需要人核对） | 正文去掉首尾空白后不超过 **1500 字节**；整个文件不超过 **4 KiB** |
| 内部知识 `internal/` | `type`（`project`、`plan`、`resource`、`decision`、`note`）、`title`、`summary` | 见下 | 整个文件不超过 64 KiB |
| 技能 `skills/<名>/SKILL.md` | `name`（等于文件夹名）、`description`（1–1024 字） | `license`、`compatibility`（1–500 字）、`allowed-tools`（空格分隔的字符串，Raindown 不读它）、`metadata`（字符串到字符串的映射，每个值不超过 200 字；Raindown 读 `metadata.version` 只用于显示，若提供，必须是无前导零的十进制正安全整数字符串（最多 16 位且不大于 9007199254740991），未提供时固定记录与说明里的 `version` 为 `null`；`metadata.workspace`） | `SKILL.md` 与文件夹里其他文件每个不超过 64 KiB，必须是 UTF-8 文本；整个文件夹不超过 50 个文件 |
| 外部调研 `research/` | `title`、`summary`、`workspace`（与路径一致）、`sources`（1–20 项）、`written_by`、`written_at`、`expires_on` | — | 整个文件不超过 32 KiB |

内部知识按 `type`：

- 共同：`workspace`（`project`、`plan`、`resource`、`decision` 必填；`note` 不写按全局）、`sources`、`verified_on`（日期或空；`note` 以外必有这个键，空表示从未核实）。
- **出处**：`note` 以外 `sources` 至少一项，而且**至少一项不是外部调研**（URL、`raw/` 路径、项目仓库内路径、另一条可信条目的标识、任务编号 `task:<编号>` 或"用户确认（YYYY-MM-DD）"）。外部调研的标识也可以列在 `sources` 里作为出处。不加会坏什么：唯一出处是外部调研时，对不能读外部内容的读者去掉它之后 `sources` 变成空数组，形状就泄露了"有一条看不到的来源"。规范和技能没有 `sources`。
- `resource`：`resource_kind`（`domain`、`service`、`repo`、`account`、`other`），其余自定义字段允许保留，公共字段仍按共同规则校验。不再有 `data-source`：数据源只在 `config/sources/`。
- `decision`：`status`（`proposed`、`approved`、`rejected`、`superseded`）、`expected_outcome`（1–2000 字）、`decided_on`（`proposed` 以外必填）。**给第 6 步留的位置**：键 `measure`、`judge_on`、`verdict` 在本变更里**被拒绝**（"这一项由决策度量那一步启用"）；第 6 步只需在 `decision` 的模式里加这三个键。

**技能的版本**：附件标识保留所有扩展名（含 `.md`），`SKILL.md` 只通过根标识寻址。技能的内容版本是 git 里这个技能文件夹的**树编号**（`git rev-parse <提交>:skills/<名>`）。附件改了、`SKILL.md` 没改，树编号也会变，所以"已有新版"的判断与固定记录都用它；`metadata.version` 只用来显示，改技能时不要求它递增。

**链接**：正文里的 `[[<条目标识>]]` 和指向 `.md` 的相对 Markdown 链接、`sources` 里形如条目标识或 `raw/` 路径的项，都算知识内部的链接（围栏代码块、缩进代码块、行内代码里的不算）。可信三级的**正文**不能链接到外部调研（校验报错）；`sources` 可以列外部调研的标识。

**可单独拿走**：格式只依赖 Markdown、YAML 头部和目录约定；`brain/AGENTS.md` 写全四级规则、字段、链接写法和篇幅上限；技能文件夹按通行格式写（第 1A 节对照通行格式的公开说明核一次 `SKILL.md` 允许的键，不符时以公开说明为准并改本表）。

### D3 谁能改，经哪个入口

| 入口 | 谁 | 能写什么 | 记录 |
|---|---|---|---|
| `raindown kb write <标识> --file`、`kb remove`、网页知识页的新建与编辑 | 只有本人（本人专用操作，策略动作 `kb.write` 只由显式规则放行） | 规范、内部知识、技能 | 提交作者 `Raindown (user)`，`log.md` 一行 `write` / `remove` |
| 批准一份知识差异（D5） | 只有本人 | 同上 | 提交说明末尾一行批准标记，`log.md` 一行 `approve`，账本 `suggestion.approved` |
| `kb_research`（角色工具）、`raindown kb research add`、`kb research remove` | 有 `kb_research` 能力的角色（必须能读外部内容）、本人；删除只有本人 | 只有外部调研 | `log.md` 一行 `research` / `remove`，只有编号（D7） |
| `kb_journal`、`capture` | 任何操作者（不变） | 日志、原件 | 不变 |
| `resource_transfer` | 只有本人（不变） | 改内部知识里资源的 `workspace` | `log.md` 一行 `owner-change`，写明原归属与新归属 |

- 统一写入路径（`core/src/write/`）最前面按目标的级裁决：非本人写可信三级 → `ai_forbidden_file`；任何人经普通写入口写 `research/` → `invalid_path`；外部调研写入函数只写它自己生成的路径。不加会坏什么：多一个写入口就多一处能把外部文字写进可信级。
- **已有条目的 `workspace` 只能经 `resource_transfer` 改**：本人直接写和知识差异改一个已有条目时，`workspace` 必须与当前提交里的相同（否则 `validation_failed`，"换项目请用 resource transfer"）；`resource_transfer` 只对 `type: resource` 开放，其他类型要换项目就删掉重建。不加会坏什么：一份差异同时改了归属，审的人看到的是正文差异，项目变了却没有 `owner-change` 记录。
- **改规范要改版本**：本人直接写或差异修改一条已有规范时，`version` 必须比当前提交里的大（否则 `validation_failed`，"规范改了正文要把 version 加 1"）；新建从 1 开始。技能不要求（版本是树编号，D2）。
- `log.md` 的操作类型：`journal`、`capture`、`write`、`remove`、`approve`、`research`、`owner-change`、`sync`。

### D4 旧知识库（已定：照常启动，不读、不改、不删）

本变更**不自动改动或删除**数据目录里的任何已有文件。中枢和命令行照常启动；旧格式文件、`state/proposals/` 里的旧提案一律不读（不进检索、索引、简报、受管区块，不能 `kb_get`）；`raindown doctor` 报一条警告，列出个数和"新格式见 `brain/AGENTS.md`，旧文件可按新目录手动挪，或删掉"；巡检把它记为 `legacy`，日报列出但**不提醒**（D12）。不做迁移命令（那等于为 11 种旧类型写兼容层，使用者不在用旧库）。`raindown init` 对已有目录不覆盖 `brain/AGENTS.md`；旧说明与新格式不符时 `doctor` 的同一条警告里提一句。

### D5 知识差异（人审）：共用三处只加成员

建议接口按已存种类解释批准参数。任务建议没写执行人或只读时分别按不指派、可改动核指纹，任一选择不同就返回 `suggestion_changed`。知识差异只需能看见 `from_task`，可以跨项目。其提出和批准在建议接口把 `validation_failed` 映射为 400。409 `conflict` 的 `details.reason` 为 `uncommitted_changes`、`approval_pending` 或 `history_mismatch`。规范预算计入随任务交付的标题和摘要，正文不计。

提议者用一个新名字撞上范围外已有的条目时返回 `unknown_workspace`，与目标项目不存在逐字相同：它能推断出这个名字用不了，看不出在哪个项目、是什么内容。不为此另造"先收下、批准时再失败"的流程，否则使用者会收到一份永远批不了的差异。

**建议加 `kind: kb_diff`**（`SUGGESTION_CONTENTS`、`SUGGESTION_EFFECTS`、`FINGERPRINT_PARTS` 各加一项；外层字段与 `task` 分支不动）：

```ts
// 内容：把一个文件从基线改成这份全文（一份差异只改一个文件）
kb_diff: { tier: 'norm' | 'internal' | 'skill', path: <条目标识或技能内文件路径，≤200 字符>,
           base: <当前提交里这份文件内容的 sha256> | null /* 新建 */,
           after: <新全文，已清洗；上限等于这一级的文件上限（规范 4 KiB，其余 64 KiB）>,
           after_digest: <after 的 UTF-8 字节 sha256> }
// 公共外层照第 4 步：workspace 由中枢从目标推导（已有条目取当前提交里的 workspace；新建取 after 里的；
// 技能附件取技能根 SKILL.md 的 metadata.workspace，没有为全局）；touches 是单元素数组：规范 [spec]、
// 技能 [skill]、内部知识 [other]；target 由中枢填为 path
// 效果
kb_diff: { kind: 'kb_diff', path, commit: <写进 brain 的那次提交，40 位>, after_digest }
// 指纹
kb_diff: { id, tier, path, workspace, base, after_digest, skill_root: <技能根的树编号> | null }
```

**来源标记加 `kb`**（`PROVENANCE_VIA_KINDS` 加 `kb`，`VIA_ID.kb` 是外部调研标识的格式）。`via` 仍最多 8 项、不重复：去重后按剩余名额校验，`sources` 里的外部调研超过剩余名额时提议返回 `validation_failed`（"一份差异最多引用 N 条外部调研"）。

**能力加 `kb_propose`**（建议类）。

- **提**（`kb_propose`，角色工具；经中枢 `POST /v1/suggestions`，请求体 `kind: kb_diff`，不新增接口）。第 4 步的建议接口现在在解析请求体之前就要求 `task_propose`（`hub/src/suggestions/routes.ts`、`service.ts` 各一次）：改为入口先要求"有任一建议类能力"，解析后**按 `kind` 判对应能力**（`task` 要 `task_propose`，`kb_diff` 要 `kb_propose`），异步读取之后再核一次；跨种取代（用 `kb_diff` 取代 `task` 或反之）返回 `invalid_arguments`。中枢依次检查：路径属于可信三级且合规（外部调研、旧格式路径、保留名一律 `invalid_path`）；推导出的 `workspace` 在角色范围内（全局要求范围里有 `ws/global`），已有条目改 `workspace` 拒绝（D3）；`after` 按目标级的模式校验（`validation_failed`，逐字段说明，不回显值）；疑似密钥（`secret_detected`）；`sources` 里引用的条目对提议者存在——**先判范围再判存在**，外部调研只对能读外部内容的提议者算存在，其他提议者引用外部调研与引用不存在的标识返回相同的错误码与固定说明（不带标识）；基线取当前 `brain` 提交里这个文件内容的摘要。内容先按第 4 步的清洗规则处理（去不可见字符、NFC），提议、显示、写入用同一份 UTF-8 字节。待批上限与 `task` 共用。
- **来源标记**（`deriveProvenance` 加一行）：提议者能读外部内容、`from_task` 带标记、或 `sources` 里结构化地列了外部调研时，差异带标记。`sources` 里列的外部调研只从结构化字段校验；正文里没列出的外部文字，由"提议者能读外部内容就带标记"这一条覆盖。
- **看**（只读）：第 4 步的建议详情接口与页面加 `kb_diff` 分支：显示目标级、路径、当前提交到 `after` 的完整差异（新增、删改、末尾换行都能看出来）、理由、来源提示。详情**只能批准或驳回**，不能在审的时候改正文；批准请求只带编号与指纹。返回内容按**当前**可见范围构造：给本人看全部；给提议的角色看时，基线、效果、提交号不给，引用里它看不见的项按 D7 去掉。带标记的差异全文按第 4 步出口函数处理。
- **批**（只有本人；降级与主管唤醒凭证 `user_only`，角色含代交及派工令牌 `forbidden`）。批准、本人直接写、`resource_transfer`、驳回、取代**都持同一把写锁**（第 4 步第 6 节的驳回与取代现在没有拿文件锁，本变更第 6 节补上）。锁内按顺序：
  1. **先找已完成的提交**：从当前提交往回找提交说明末尾的批准标记行 `Raindown-Approval: sg-<编号> <指纹>`（固定格式，写在提交说明最后一行）。找到且标记里的指纹等于这条建议的指纹、目标文件在那次提交里的摘要等于 `after_digest`、父提交里的摘要等于 `base`：直接用那次提交补写⑥，返回成功（这一步先于基线判断）。找到标记但核对不上：拒绝并说明"知识库历史与这条批准记录对不上，请人工核对"，不猜测成功。
  2. **三处一致**：目标文件、`index.md`、`log.md` 在当前提交、暂存区、工作区三处必须一致（新建时三处都不存在，含未跟踪文件）。不一致：拒绝，说明"有未提交的改动，先提交或还原"，不碰任何文件。**续做例外**：三处比较包括缺失、内容和文件模式。待提交的目标、索引、日志分别检查，暂存区和工作区各自只允许等于 HEAD 或本次完整预期值，任何第三种状态都拒绝并保留；已写成预期值的不重复写。中断续做也必须先过③④，不能跳过指纹、权限或预算。日志用建议编号识别已写的本次行，只接受同一基线日志加一条匹配记录。只暂存、提交这三个路径，不包含无关暂存项。
  3. 当前提交里这个文件的摘要不等于 `base`：409 `kb_base_changed`（"这条知识在角色提出修改之后又被改过，不能再直接批准；请驳回，或让角色按现在的内容重新提一份"）。
  4. 按当前文件重算指纹（含技能根的树编号：正文没变但技能根的 `SKILL.md` 改了项目或内容，指纹也变），与请求不同：409 `suggestion_changed`；再按当前文件校验一次（引用的条目还在、交付约定还在、`workspace` 没变、规范预算 D8）。
  5. 写目标文件、按"当前提交 + 这一处变更"重生成 `index.md`、追加 `log.md` 一行 `approve`，`git add` 这三个路径并提交，说明 `approve(user): sg-<编号> <路径>` 加末尾标记行。提交成功后即使读回 HEAD 失败，也不按未提交回滚（下次走第 1 步补完）。
  6. **提交成功后才记账**：账本写 `suggestion.approved{effect, provenance_cleared?}` 并关收件箱条目。
  驳回、取代之前同样先做第 1 步的只读查找和核验，不代替本人执行批准：找到这条建议的批准标记时不允许驳回或取代，页面给出"补记批准"按钮（走第 1 步）。驳回只写账本。
- **中断点与恢复**（逐点有测试）：1–4 步任何一步中断：没有写文件，重来即可。第 5 步写了部分文件、没提交：第 2 步的例外接住（逐处匹配则经第 3、4 步后补齐缺项；不匹配，按"有未提交的改动"拒绝，由本人处理）。第 5 步提交了、第 6 步没记账：第 1 步补完。第 6 步写了账本、返回前中断：重复批准返回已入账的原结果。正常提交和恢复都核验实际提交对象、唯一父提交和末行标记，不能把读回时碰巧处于 HEAD 的另一提交当作效果。对技能还核验父树与批准指纹绑定的技能根版本。补记使用当时提交而非后来改过的文件，禁止第二次写文件；已入账按相同指纹返回原效果。读取历史失败时暂停并提示重试。没有标记时，手工提交相同内容也不算批准，仍走普通基线检查。仅凭标记无法区分从未批准与标记已被彻底移除且基线已恢复，不承诺检测这种历史改写。不另存写入意图文件：标记行在提交里，未提交的状态由第 2 步的"三处一致或恰好是这次的内容"判定，不把历史丢失等同于普通进程中断。
- **带外部标记的差异批准后**：建议本身和它的历史照旧带标记；`suggestion.approved` 记 `provenance_cleared: true`；写进 `brain/` 的是可信条目，**文件里不带任何标记**。出处由差异自己写的 `sources` 留下；外部调研条目本身不变、仍是"未核实"。被引用多少次都不升级。
- **替换旧提案**：旧提案在第 1B 节随格式切换一起删掉（D19）；本节只新增。收件箱来源 `proposal` 只为重放历史保留在枚举里。

### D6 外部调研

- **写**：`kb_research`（角色工具，`POST /v1/kb/research`；本人用 `raindown kb research add`），输入 `workspace`、`title`、`summary`、`body`、`sources`（1–20 项）、可选 `expires_in_days`（1–365，缺省 90）。中枢生成标识 `r-<12 位随机十六进制>`（撞了重生成），头部的 `written_by`、`written_at`、`expires_on` 由中枢填，请求带这些键按格式错误拒绝。疑似密钥拒绝。写入即生效，不经审，不进账本。
- **未核实**：这一级本身就是"未核实"，没有可以改的"核实"字段。
- **保质期**：过了 `expires_on` 的不进任何检索结果，`kb_get` 仍能读到并带 `expired: true`；不自动删除（删数据要本人做）。
- **数量上限**：每个项目未过期的最多 500 条，超出 409 `research_full`。这只限制活跃结果的规模，历史和 git 仍会增长。
- **整理成内部知识**：本人在外部调研的条目页有一个"整理成内部知识"入口，打开新建页并预填项目与出处（这条调研的标识），不预填标题、摘要、正文；保存仍是本人直接写入，走全部校验。

### D7 四处隔离与"看不出存在"

**两条权限**（接第 4 步 P1–P9 编号，写在 `core/src/kb/access.ts`）：

| 编号 | 规则 | 在哪裁决 | 被拒时 |
|---|---|---|---|
| P10 | 开 `kb_research` 的角色必须 `reads_external: true` | 角色文件模式与证据函数 | `invalid_role`；手改后 `role_unavailable` |
| P11 | 外部调研只对本人、以及能读外部内容且项目范围包含它所在项目的角色"存在" | 读取上下文、检索、引用检查、写入 | 读：与没有这条时同一请求的结果相同；写进范围外：与不存在的项目相同（`unknown_workspace`） |

"不是本人也不是有资格的角色"包括：普通角色、派工令牌、唤醒令牌、主管、降级身份、本机未绑定的 agent 会话。

**显式的读取上下文**：知识读取函数（检索、读取、字段查询、简报、受管区块）都收一个 `KbReader`：`{kind: 'user'}`（只来自本人命令行 `actor=user` 或已核实的本人网页会话）、`{kind: 'task', workspace}`、`{kind: 'role', principal}`、`{kind: 'local'}`（本机其他调用）。**缺省不给本人权限**：没传读取上下文的调用按 `local` 处理。中枢读完外部调研、返回给角色之前用 `principals/caller.ts` 的 `confirmRoleRead` 再核一次。角色主动检索外部调研或按外部调研标识读取时，无论是否命中都要复核。资格变化时丢弃原结果，按原凭据取得此刻的角色重读一次，返回前再次复核。凭据已撤销返回 `unauthorized`，角色不可用或再次变更返回 `role_unavailable`，不得返回先前读到的内容。

**公开视图**：本人以外的读者读可信条目，一律拿到同一种公开视图：标识、级、标题、摘要、正文、按 D2 去掉外部调研项后的 `sources`、`verified_on` 等格式字段；**不返回**原始头部文本、文件摘要、字节数、提交号、写入者。因为 D2 要求非笔记的可信条目至少有一条非外部调研的出处，去掉之后与从没引用外部调研的条目同形。`note` 无出处或过滤后为空时统一省略 `sources`。按标识类型过滤，不依赖引用对象是否存在，检索与字段查询使用同一公开视图。

**四处**：

1. **写入**：D3 的入口表；`research/` 只有一个写入函数，路径由中枢生成；可信正文不能链接外部调研。守卫：`core/test/kb-write-matrix.test.ts`（每个写入口 × 每一级 × 身份逐格，扫描 `core/src/write/` 的导出，新增写函数没登记就失败）。
2. **检索**：默认路径**从枚举开始**就跳过 `research/`（第 1B 节起；坏文件、同步失败、总数、排序、分页、索引统计都不受外部调研影响）。外部调研在 `state/index.db` 单独的 `research_entries`、`research_search` 两张表（第 2 节），只有 `core/src/search/research.ts` 引用它们。可信条目的字段值与全文都不收 `sources` 里的外部调研项。`kb_search` 带 `research: true` 时，响应**总有**一个单独的字段 `research: {hint, items}`：有资格时每项只有标识、项目、`expires_on`，标题、摘要、片段放进第 4 步的 `data` 结构；没资格时是固定的 `{hint, items: []}`。`kb_get` 读外部调研：有资格返回 `{id, tier: 'research', unverified: true, expired, hint, data}`，`hint` 与检索的未核实提示相同；没资格返回与"这条不存在"时同一请求相同的 `not_found`。
3. **日志**：`log.md`、`brain` 的提交说明、中枢运行日志、扫描与 git 的错误输出里只出现外部调研的标识与错误码，没有标题、摘要、正文和出处；外部调研从不写进 `journal/`；写外部调研不产生账本事件。`log.md` 与提交历史只给本人审计，不经普通条目读取。
4. **索引**：`index.md` 只列规范、内部知识、技能；`ws_resources`、`ws_brief`、受管区块、字段查询都不列外部调研；巡检和日报里外部调研只给本人看计数与标识。

**提交号只给本人**：外部调研的提交会改变 `brain` 的 HEAD。任务说明、角色能读的任务详情、建议详情里**不带提交号**；规范的固定记录对角色只显示标识、版本、生效日期、正文和"由程序检查/需要人核对"。提交号只在 `section=contract` 的本人视图里出现；任务页不显示（对使用者没有用处，每条规范已带版本号与"已有新版"）。

**派生物不洗白**：项目简报、受管区块用独立的可信枚举与校验（一条坏的外部调研不会让它们中止或改变警告数）；托管执行器的 `resolveContext` 换成可信条目解析器：先按任务项目与 `ws/global` 授权，再读标题摘要，外部调研、旧格式、不可见的引用一律按"没找到"；角色经验从结果单生成，带外部内容任务的条目照样带标记（D11）；知识差异引用外部调研就带标记（D5）；巡检和日报只记计数与 key（D12）。

**守卫**（`hub/test/research-isolation.test.ts`）：
- **同一请求、两份库**：准备两份只差"有没有这条外部调研"的临时库（另各放一份空库、正常、损坏、过期、已删、另一项目的外部调研作为附加组），固定请求与时钟，以本人、能读外部内容的角色、普通角色、派工令牌、唤醒令牌、主管、降级身份、本机未绑定会话八种身份逐一走 `kb_search`（默认与 `research: true`）、`kb_get`、字段查询、`ws_brief`、`ws_resources`、受管区块、托管上下文、知识差异的引用检查、任务说明、建议详情、日报、网页知识页与条目页、命令行人读输出；比较状态码、响应体和渲染输出——无资格身份在两份库上**逐字节相同**。随机包裹只在有资格的正向组出现。
- **磁盘**：标题、摘要、正文、出处各一个运行时标记串；`journal/`、`index.md`、账本库文件（含 `-wal`）、中枢日志输出里都找不到（`log.md` 与提交说明只含标识）。
- **正向对照**：有资格的角色检索标题或摘要里的标记能命中（在被包住的 `data` 里），`kb_get` 读到正文与出处的标记。

### D8 规范随任务送达

- **生效**：中枢读 `brain` 的**当前提交**（未提交的改动不生效；知识页标"有改动还没保存进知识库，还没生效"）。一条规范在 `effective_on` ≤ 当天（中枢本地日期）且格式合法时生效。
- **适用**：规范没写 `workspace` 或写的等于任务的项目，并且没写 `deliverables` 或包含任务的交付约定名。**不按角色过滤**：规范在建任务时固定，那时还不知道谁来领。
- **建单时取一份快照**：建交付任务的入口有两类——交付服务（`hub/src/delivery/service.ts`：本人建、角色 `task_create`、批准任务建议）与中枢开单（`hub/src/delivery/hub-task.ts`：自动化的数据、定时、审查三处）。两类入口都在进入同步写段之前 `await` 一份**知识快照**（当前提交号、按提交解析好的规范集合与技能记录；按提交号缓存，只缓存解析结果，日期、适用、检查器与策略是否登记每次判断），同步段直接用这份快照构造 `knowledge`，**以取快照那一刻的提交为准**，不重取、不循环核对。自动化开单里"采样已写入"到"写账"之间**不得插入等待**：快照在读采样之前取好。手工提交（本人在磁盘上提交）在下一张任务取快照时生效。试单（`principals/trial.ts`）与托管任务（`ledger/tasks.ts` 的托管建单草稿）不接。 知识快照只固定知识内容，等待结束后仍按现行规则复核身份、任务和最新结果单。
- **固定进任务**：`task.created.knowledge`（D15）：适用规范按"全局在前、项目在后、同级按标识"排序逐条放入；按**规范整节的最终紧凑 JSON 增量**（任务说明与事件两种序列化取较大者）不超过 **3072 字节**，放不下的整条计入 `norms_omitted`，不截短单条。重试是同一张任务，沿用原副本。
- **预算在写入时守住**：批准一份规范差异、或本人直接写规范时，把**全部已批准的规范当作同时生效**来算（一条规则，不看生效日期）；组合是规范里出现过的每个项目与"其余项目"桶 × 出现过的每个交付约定与"其余约定"桶；每个组合的合计超过 3072 字节返回 409 `norm_budget_exceeded`，说明是哪个项目和约定、超了多少。手改文件绕过时，建任务按排序只放完整条目，任务页写"有 N 条规范没放进来"，巡检报 `norm_too_long`。说明增量计整个 `norms` 字段，事件增量计 `norms`、`norms_omitted` 两字段，均含前导逗号。写入预算与巡检按每条在人工核对和已声明程序检查两种形态中编码较长的一种预留，说明、事件分别求和再取较大值，不能因今天约定尚未使用该检查器少算。建单固定实际采用的检查类型及显示文字，不用后来的登记表重算旧说明。
- **旧任务可追溯**：副本在账本里，任务页"规范与技能"一节和 `task_show section=contract` 显示当时的标识、版本、生效日期、正文；带着的规范或技能后来有了新版时，任务页标"已有新版，这张任务仍按建立时的版本"。
- **谁能读**：规范副本随任务公开——能读这张任务的人都能在任务说明与 `section=contract` 里看到它，不需要另外的知识读权。
- **读不到知识库时**（`brain` 不是 git 仓库、`git` 不可用）：没指定技能的任务照常建，`knowledge.state: 'unavailable'`，任务页写"建任务时读不到知识库，这张任务没带规范"，`doctor` 与巡检报错。指定了技能却核不了：拒绝建任务（400 `invalid_arguments`，"现在读不到知识库，核不了指定的技能"）。
- **能拦住的与需要人核对的**：规范写了 `enforced_by`、而且这张任务的交付约定确实用了那个检查器（或策略里确有那个动作）时，任务说明与任务页写"由程序检查：<中文名>"；否则写"需要人核对"，签收区列出来供本人对照（不加确认步骤）。不在任何地方说"模型会遵守"。

### D9 技能

- **格式**：D2；技能是一个文件夹，`SKILL.md` 是说明，其他文件只作为文本存放。
- **任务指定**：交付合同加可选 `skills`（0–3 个技能名）。建任务时每个技能必须在快照里存在、格式合法、全局或属于任务的项目、对建任务的人可见，否则 400 `invalid_arguments`（对角色而言看不到与不存在相同）。中枢把 `{id, tree, version, description}` 固定进 `task.created.knowledge.skills`（`tree` 是树编号，`version` 是显示用的 `metadata.version`，`description` 是不超过 200 字节的短副本）。自动化开单与批准任务建议不带技能。
- **按需读审过的版本**：任务说明里"技能"一节列名字、版本和短描述，附一句"按需用 kb_get 读，带上 task；Raindown 不执行技能里的任何脚本"。`kb_get` 加 `task`：每次核对任务对调用方可见、请求的标识落在这张任务**固定的某个技能根**之下，然后按固定的树编号读（`git cat-file` 读这棵树里的对象）；不在固定的技能里、任务不可见、树已不在仓库里，一律 `not_found`，**不回退到当前版本**，不借同名重建的新技能；"这张任务固定的技能版本已不在知识库里"这句只给能读这张任务的调用方。本人命令行带 `--task` 时，先经已有的任务详情接口取固定记录，再在本地按树编号读。
- **"审过"**：技能只能由本人直接写或批准差异进入当前提交，所以当前提交里的技能就是审过的。
- **绝不执行**：Raindown 的任何代码路径都不执行、不加载、不 `import` 技能文件夹里的文件，也不改已有文件的权限位；新写入的技能文件一律 `0644`。附件名不能以点开头（D1），所以不会带进属性或配置文件。提交走现有的 `core/src/git.ts`（使用者自己的 git 钩子照常生效，那是使用者的设置，本变更不另做禁用）。守卫以**行为测试**为主：演示与端到端里放一个带 `#!/bin/sh` 和可执行位、执行时写标记文件的脚本，先由测试自己执行一次证明它会写标记（正向对照），再走完全部知识路径后标记文件不存在，已有夹具的可执行位读取后不变。静态检查只做一件事：`core/src/kb/`、`core/src/search/`、`core/src/write/`、`hub/src/kb/` 不得直接或经通用进程封装（`execCommand`、`git()`、`Bun.spawn`、`node:child_process` 及其转导出）启动进程，只允许调用 `core/src/kb/git-read.ts` 里的几个窄函数（读提交号、按提交读文件（含日报按对象号分批读取）、列树、读树编号）与现有统一写入口。
- **不同步到各工具目录**（第一版）。

### D10 任务说明里的三节与篇幅

`taskBriefSchema` 加三个可选字段：

- `norms: { items: [{ id, version, effective_on, text, check: '需要人核对' | '由程序检查：…' }], omitted }`（不带提交号）。
- `skills: { hint, items: [{ id, version, description }], omitted }`。
- `experience: { items: [{ task, decided_at, goal?, result? }], omitted }`（D11，`decided_at` 是结果单的签收时间）。

**打包顺序**（沿用"先放骨架、每放一段按最终编码量一次"）：骨架（含四条置顶的位置）→ **规范（整节）** → **技能** → 目标（至少留 1000 编码字节）→ **经验** → 观察（按剩余空间放，最多 10 条，放不下的计入省略并写明"用 section=history 读全部观察"）→ 上下文 → 约定 → 数据原文 → 历史。

**实测的上限**（在 `core/src/principals/brief.ts` 现有常量上构造下述测试包络样本，按整份响应的增量计）：观察留在骨架里时，扣掉技能 512 与目标 1000 只剩约 800 字节给规范；把观察移到目标之后、四条置顶必要时从 600 收到 400 字节后，裸壳约 3432 字节（mine 为 true，未计观察、经验及新增提示），规范整节可以到 **3072** 字节；按下述夹具补齐后整份约 8164 字节，余 28 字节。所以：

- 单条规范正文 ≤ 1500 字节；规范整节 ≤ 3072 字节（事件里的副本同一上限）。
- 技能整节 ≤ 512 字节：名字与版本必送，描述按余量截短（完整描述由 `kb_get` 给）。
- 四条置顶的位置不变；只有必需空间不够时每条从 600 收到 400 字节并标 `truncated`，历史仍能还原原文。
- 目标至少留 1000 编码字节（这是编码空间，不保证任意超长的单个字形放得下）。
- 人工核对的约定说明与字段帮助不算必留骨架，照现有规则先完整、再简写、再省略。
- 一个**壳的上界断言**守住：取项目标识、时间、任务号、角色、领取号、来源、计数的测试包络构造的最长骨架加规范 3072、技能 512、目标 1000 不超过 8192。历史上超长的项目标识、时间照旧明确报错，不为它们另加处理。上界夹具按项目标识含前缀 253 字节、UTC 时间 24 字节、任务号 128、角色 24、领取号 18、来源 32、计数最大安全整数，mine 取 false；项目和时间是测试包络，不是现有模式上限。先留经验空节与省略数、观察空节与观察条数 omitted、samples_omitted、data 空节，以及最长 more 中的观察读法（将“全部记录用”改成“全部记录和观察用”，不另加提示字段）。超出夹具包络照样按实测装包，必需项仍放不下才明确报错。

### D11 角色经验

- **是什么**：领到交付任务时，中枢从投影现算：本人签收的结果单（`task_submissions.state = accepted`，`submitted_by = role:<标识>`）、任务状态 `done`、同一个项目、不是试单、不是自动结束的审查任务、任务对这个角色**此刻**可见；按结果单的 `decided_seq` 倒序取 5 张。每条：任务编号、签收时间（`decided_at`）、目标（≤120 字节）、结论（`summary`，≤200 字节）。整节按编码不超过 1024 字节，放不下的计入 `omitted`。不用模型，不另存。
- **不进经验的**：试单、自动结束的审查任务、退回的、还没签收的、被取消或失败的、本人交的、此刻对角色不可见的。
- **属于角色**：按角色标识算，不看凭据和工具；同名重建视为同一身份。**换项目不带**。
- **来源标记**：来自带外部内容任务的条目（按任务与结果单最终的来源标记判断），目标与结论只放进 `data` 并包住，可信字段只留任务编号与签收时间。外部经验的可信项省略 goal、result，按任务号关联 data 片。1024 字节按最终编码计算，含新增的 data 片与包裹开销；可信项和对应数据一起试放，放不下整条计入经验 omitted，不把它的原文排到一般数据后再丢弃。
- **在哪看**：任务说明；角色页"经验"一栏（本人看，与任务说明用同一个函数）。

### D12 巡检

纯函数 `patrolBrain(snapshot, registry)`（`core/src/kb/patrol.ts`）。输入：一份文件快照（路径、头部、正文、可执行位；工作区快照与提交快照分开构造）、`raw/` 里存在的路径集合、登记表（交付约定名、检查器、策略动作、当前日期、过期天数缺省 90）。输出按 `(kind, id, target)` **稳定排序**的问题列表 `{kind, id, target?, key}`，`key` = sha256(kind、标识、目标) 前 12 位。每个条目只报**最优先**的一类：`invalid` > `legacy` > `norm_too_long` > `broken_link` > `no_source` > `stale` > `orphan` > `research_expired`。先按路径识别旧格式，旧文件不解析。非笔记缺 sources 或为空报 invalid；结构正确、仅违反至少一项非外部出处这条规则时，正常写入仍拒绝，巡检按专门的 no_source 分类，不再报 invalid。巡检不按外部出处的存在性报断链。笔记不要求出处。组合超限按排序后首个放不下的规范标识归因，每个超限组合报一次，target 是该组合；同一条目的同类问题按 target 去重。外部调研只输入标识与到期日，不把标题、正文等解析错误加入可信问题列表。

| 类 | 该报的样例 | 合法的不误报 | 提醒 |
|---|---|---|---|
| `invalid` 格式错误 | 缺 `summary`；规范带未知键；决策写了 `measure` | 一条字段齐全的规范 | 新出现时 |
| `legacy` 旧格式文件 | `brain/resources/x.md` | `journal/`、`briefs/` 下的文件 | **不提醒**；`doctor` 警告，日报列出 |
| `norm_too_long` 规范超长 | 某个"项目 × 约定"组合合计超过 3072 字节（手改绕过了写入检查） | 组合合计 3071 字节 | 新出现时 |
| `broken_link` 断链 | `[[internal/nope]]`；`enforced_by: {checker: nope}`；`deliverables: [nope]` | 代码块里的 `[[x]]`；指向存在的 `raw/` 文件 | 新出现时 |
| `no_source` 没出处 | 手改出来的 `resource`，出处只有外部调研 | `sources: ["用户确认（2026-12-01）"]` | 新出现时 |
| `stale` 过期（只看项目说明、计划、资源） | `verified_on` 为空或早于过期天数的 `resource` | 30 天前核实的；决策与笔记 | 新出现时 |
| `orphan` 孤页 | 一条没有任何可信条目链接它的 `plan` | `type: project`（入口）；规范、技能；被一条笔记链接的资源 | **不提醒** |
| `research_expired` | 过了 `expires_on` 的外部调研 | 没过期的 | **不提醒** |

（缺 `sources` 键或空数组是格式错误；格式上合法但全部出处都是外部调研时，第 1B 节起写入就会拒绝，只有手改才会出现，巡检报 `no_source`。）

- **在哪看**：知识页"需要整理"（按类分组，每条链到条目页，外部调研只写标识）；`raindown kb validate`（对工作区运行，另报"有未提交的改动"；有 `invalid` 时退出码 1，其余只列出）。巡检不读外部调研的正文，只读头部的 `expires_on`。
- **进日报**（第 4 步日报之后）：对当前提交跑一遍，`report.daily` 加可选 `knowledge: { counts, keys, truncated, new }`：`keys` 是需提醒类的全部 key（最多 500，按上面的稳定顺序），`truncated` 表示没列全，`new` 是这次 `keys` 里有、此前最近一份含 `knowledge` 的日报里没有的（最多 50）。生成和写入校验共用这一查询。**两份里任何一份没列全时，不判断新增、不提醒**。只在本份没列全时写"知识库问题超过 500 条，没列全，请到知识页看"。从未有过这一段才全部算已知。读不到或巡检失败时省略本段，日报照常生成。只固定 `brain` 提交，`raw/` 路径、项目与登记表取巡检当时状态。过期只计在 `knowledge.counts.stale`，原摘要不重复统计。`new` 非空时日报多一条要看一眼的理由"知识库有新问题"。`key` 只是摘要，具体条目由当时的知识页给，不宣称能从日报还原历史问题。
- **全部正常的一天**：没有新出现的问题 → 知识部分不让日报进收件箱。

### D13 整理知识：一份角色与规则样例

整理知识是普通自动化角色加规则的配置，不写专门代码。`docs/knowledge.md` 与演示环境给一份样例：角色 `librarian`（`kind: automated`，`workspaces: [ws/demo, ws/global]`，`can: [kb_propose]`），一条每周的定时规则开一张 `ws/demo` 的只读任务，目标是"用 kb_search、kb_get 看 ws/demo 的知识，结合你能看到的最近通过验收的任务，发现断链、缺出处、过期或互相矛盾的条目时，用 kb_propose 提差异并附出处"。整理员拿不到本人的巡检页，它从可见的任务与检索取材；它的产出只能是待人批的差异。规则的键名按第 4 步第 4 节合并后的实际模式写，第 9 节在演示里真的跑到"成功提出一份差异"。

### D14 旧主管、托管任务的知识入口

| 入口 | 本变更后 | 节 |
|---|---|---|
| `ws_brief`（主管与本人都用） | 项目卡片 → `internal` 里 `type: project`；资源 → `type: resource`；决策 → `type: decision`；"可能过时" → 巡检的 `stale`；不读外部调研 | 1B |
| `brief_update`（`brain/briefs/`） | 不变（保留目录，不是条目） | — |
| 主管提案接受时写决策（`hub/src/supervisor-tools/task-proposals.ts`，提议时就算好 `decision_path` 存进 `task_proposal.created`；`ledger/events.ts` 的 `decisionPath` 只收 `decisions/`） | 新提议存 `internal/decisions/<日期>-<提案标识>.md`（不带标题 slug，保证不超过 64 字符），写新格式（`type: decision`、`status: approved`、`expected_outcome`、`decided_on`、`workspace`、`sources: [task:<编号>]`、`verified_on` 空；旧的指标与回看日期写进正文）。`ledger/events.ts` 写入收口只接受新路径，重放两种都接受。**升级前已提出、存的是旧路径的提案**：接受时在建任务**之前**就拒绝（`invalid_arguments`，"这份提案是旧格式，请驳回后重提"），不会建了任务再失败 | 1B（改 `write/decision.ts`、`ledger/events.ts`、`task-proposals.ts`） |
| `decision.review_due` 扫描、`decision_review` | 新格式没有回看日期，扫描永远扫不到，自然停用；旧事件照常重放 | 1B 起；第 6 步重做 |
| 主管巡检写日志 | 不变 | — |
| 本机会话的 `kb_propose`（旧提案） | 第 1B 节删除；第 6 节起 `kb_propose` 只是角色能力，主管与本机会话不列出 | 1B、6 |
| `node/src/claude-sdk.ts` 托管会话免审批名单里的 `kb_propose` | 删除 | 1B |
| 主管提示词里"看 `last_verified`"（`core/src/role-templates.ts`） | 字段名过时；不改，主管删除时一起去掉 | 第 9 节文档的已知问题 |
| 派工令牌读知识 | 按新格式读；外部调研对它不存在；读日志的行为不变 | 1B、2 |
| 托管执行器 `resolveContext` | 可信条目解析器（D7） | 1B 接线，2 复验 |
| 本机未绑定会话的知识读写 | 不变；读取上下文按 `local`，外部调研不存在 | 2 |

### D15 接口、操作、事件、错误码、守卫表

**接口**：以第 4 步全部合并后的接口清单为基数（按第 4 步规划是 78 项、按范围放行 16 项、9 列 702 格），加 1 项：

| 名字 | 方法与路径 | 角色 | 本人 | 降级 | 绑定 | 节点 | 唤醒 | 派工 | 角色凭据 | 接入密钥 | 无令牌 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `kb-research-write` | POST /v1/kb/research | scoped | 200 | forbidden | forbidden | scope_denied | forbidden | forbidden | 范围（`kb_research` 能力、P10、项目在范围内） | forbidden | 401 |

按此是 79 项、按范围放行 17 项、711 格；**以第 7 节合并时守卫测试的实测为准**，文档里的这几个数由守卫生成。`kb-search`、`kb-get`、`suggestions-*` 只改模式，格子不变。这一项不进预期表，由第 7 节在挂载的同一个合并请求里登记。

**操作**（`core/src/ops/`）：第 1B 节删 `kb_propose`（旧）、`kb_proposals_list|diff|accept|reject`；第 6 节加角色操作 `kb_propose`、本人操作 `kb_write`、`kb_remove`；第 7 节加角色操作 `kb_research`、本人操作 `kb_research_add`、`kb_research_remove`。角色操作不生成命令行（`ops/operation.ts` 加"只给角色"的标明，`cli/src/commands/index.ts` 跳过它），本人操作进 `cli/test/user-only-guard.test.ts`；`core/src/ops/binding.ts` 的角色工具表、工具映射与说明表同步加。`kb_search` 加 `research`、`tier`（`type` 改为只筛内部知识），`kb_get` 加 `task`。

**能力**（只加成员）：`kb_propose` → 建议类，工具说明"提交一份知识修改，等使用者批准"；`kb_research` → 记录类，工具说明"写一条外部调研（未核实，默认查不到）"。

**事件**：**不加新事件类型**。

- `task.created` 加可选 `knowledge`：`{ state: 'ok' | 'unavailable', commit: <40 位> | null, norms: [{ id, version, effective_on, digest, text, check: {kind:'human'} | {kind:'checker', id, label} | {kind:'policy', action, label} }], norms_omitted, skills: [{ id, tree, version, description }] }`。只有中枢计算，任何请求模式都不接受它。写入收口：非试单的交付任务新写入时必须带它，规范整节按最终编码 ≤ 3072 字节、`skills` ≤ 3；重放只验结构。投影 `tasks` 不另存一份（第 5 节实测）：任务页与读任务说明本来就读这张任务的全部事件，`section=contract` 按（任务、类型）索引只取建单那一条；1500 张带 7 条规范的任务时，本人任务页平均约 0.2 毫秒、角色读说明约 0.8 毫秒、读合同约 0.5 毫秒、领取（含经验查询）约 1.5 毫秒（本机临时中枢）。
- 建议四种事件加 `kind: kb_diff` 分支；写入收口核对 `effect.path` 等于内容的 `path`、`after_digest` 一致；重放不读 git。
- `report.daily` 加可选 `knowledge` 段（D12）。
- `task_proposal.created.decision_path` 写入收口只收 `internal/decisions/`，重放两种都收（D14）。
- 来源标记的 `via` 加 `kb:` 一种。

**错误码**（新增 3 个）：`kb_base_changed`（409，第 6 节）、`research_full`（409，第 7 节）、`norm_budget_exceeded`（409，第 5 节导出、第 6 节在写入上触发）。沿用：`invalid_path`、`validation_failed`、`secret_detected`、`ai_forbidden_file`、`not_found`、`suggestion_changed`、`suggestion_closed`、`too_many_suggestions`、`invalid_role`、`role_unavailable`、`unknown_workspace`。

**策略**：`raindown kb write|remove|research add|research remove` → `kb.write`（不可自动放行）；`raindown suggestion approve|reject`（含知识差异）沿用 `suggestion.decide`；第 1B 节删 `proposal.decide`。

**出口登记**：第 2 节在第 4 步的出口守卫清单（`hub/test/external-exit-guard.test.ts`）里把 `kb-search` 的 `research` 字段、`kb-get` 的外部调研分支登记为"走出口"；第 6 节登记建议详情的 `kb_diff` 分支。

### D16 网页与命令行

**顶层导航**（已定）：项目、看板、角色、知识。"需要我的"不再是顶层入口：看板"等你"一组的页头加一个"全部提醒（n）"链接到原页面，`/ui/inbox` 地址与浏览器标题里的计数不变，看板没有待办时这个链接也在。

**知识页**（`/ui/knowledge`，只给本人）：

| 东西 | 位置 | 内容 |
|---|---|---|
| 首页 | `/ui/knowledge` | 四级各一张卡片（条数）；"待审的知识修改 n 条"；"需要整理 n 条"；有未提交改动时一句提示 |
| 某一级 | `/ui/knowledge/<norms\|internal\|skills\|research>` | 列表，可按项目筛选；规范显示版本、生效日期、"由程序检查/需要人核对"；外部调研每条标"外部 · 未核实"，过了保质期的另列 |
| 条目页 | `/ui/knowledge/entry/<标识>` | 正文（外部调研原文转义、清理控制符、外框标"外部内容"）、头部字段；外部调研页有"整理成内部知识"（D6） |
| 新建、编辑 | `/ui/knowledge/new?tier=…`、`/ui/knowledge/entry/<标识>/edit` | 表单按级给字段，规范预填"当前版本 + 1"和今天；保存走本人写入；三处不一致时提示先提交或还原 |
| 差异 | 第 4 步的建议页加 `kb_diff` 的显示 | 目标级与路径、完整差异、理由、来源提示；只有批准、驳回（不能改正文）；`kb_base_changed` 时换成说明；有待补记的批准时显示"补记批准" |
| 需要整理 | `/ui/knowledge/patrol` | D12 各类，按类分组，中文说明每一类该怎么改 |

任务页加"规范与技能"一节（D8）；角色页加"经验"一栏、能力里可选 `kb_propose`、`kb_research`；新建任务页可选技能；看板"等你"的建议卡片对知识差异写"知识修改：<路径>"；日报页加"知识"一行。所有文字经出口函数与可见文字守卫；写表单沿用 `sameOrigin` 与会话 Cookie。

**命令行**：`raindown kb write <标识> --file <文件>`、`kb remove <标识>`、`kb research add --workspace … --title … --summary … --file … --source …`、`kb research remove <标识>`、`kb search … --research`（人读输出单独列出"外部调研（未核实）"）、`kb get <标识> [--task <编号>]`、`kb validate`、`task new … --skill <名>`；知识差异用 `raindown suggestion list|show|approve|reject`。

### D17 演示环境

- `bun run demo init` 多写（只在演示目录里）：全局规范 `norms/report-how-verified`（v1，需要人核对）；`internal/demo-project`；技能 `skills/hello`（`SKILL.md` 加 `scripts/hello.sh`，带可执行位，执行时写 `$RAINDOWN_DEMO_HOME/state/skill-ran`）；角色 `researcher`（能读外部内容，`kb_research`，`ws/demo`）、`librarian`（D13）、`aa` 加 `kb_propose` 与 `ws/global`（提全局规范要能进 `ws/global`）；凭据路径写进 `state/demo-roles.env`（`CRED_RESEARCHER`、`CRED_LIBRARIAN`）。
- `scripts/demo-bot.ts` 加三个开关：`--propose-norm`（按当前版本加 1 提一份规范差异）、`--research`（写一条写死文字的外部调研并打印标识）、`--get <标识>`（以所扮演的角色 `kb_get` 并原样打印）。 这三种模式可单独运行，已有 --once 逐张处理并打印领取响应里的经验段。
- 手工验收步骤见 tasks.md 最后一节。

### D18 轻量预算对账与"不加会坏什么"

PRD §3 逐行：**装起来**——不加进程、端口、定时器、数据库文件；`state/index.db` 多两张可丢弃的表。**接一个新工具**——不变。**agent 要学的**——普通角色仍是六个工具；另开的能力从第 4 步的四个加到六个（PRD §6.1 在本变更里同步改）；任务说明仍 ≤ 8 KB。**平时的打扰**——知识部分只在新问题出现那天让日报提醒一次；正常的一天零提醒。**对模型的依赖**——零。

| 新增 | 不加会坏什么 |
|---|---|
| 四级目录与各级格式、只认规范形式 | 可信与不可信混在一起；大小写与链接能绕开级 |
| 级由目录决定 | 改一个头部字段就能把外部调研"升级" |
| 本人直接写入口 | 本人改自己的规范还得先让 agent 提差异 |
| 知识差异、`kb_base_changed`、只读审阅 | 人批的和写进去的可能不是一份；条目被改过后旧差异会覆盖新内容 |
| 批准标记行与三处一致检查 | 停在"提交了、没记账"之间时建议永远待批，或盖掉本人没提交的改动 |
| `kb_research` 能力、P10、P11 | 外部调研没有写入路径，或谁都能写、谁都能读 |
| 外部调研专用的两张索引表、默认枚举跳过 | 默认检索的过滤条件写错一次就漏出外部内容 |
| 显式读取上下文、公开视图 | 本地调用默认拿到本人权限；出处数组的形状泄露隐藏来源 |
| 非笔记至少一条非外部出处 | 去掉外部调研后出处为空，形状泄露 |
| 保质期、500 条上限 | 一个反复写的 agent 塞满检索 |
| `task.created.knowledge` | 旧任务查不到当时那一版；新规范是否送到无从核对 |
| 规范 1500 / 3072 字节、`norm_budget_exceeded` | 规范把 8 KB 任务说明挤爆，或者悄悄被截掉 |
| 技能字段、树编号、`kb_get … task` | 任务指定不了方法，或者读到后来改过的版本 |
| 角色经验（现算） | 换工具后角色不知道自己做过什么 |
| 巡检与日报"知识"一节 | 断链、过期没人发现；或每天都被同一个问题提醒 |
| 知识页、导航项 | 不懂技术的人看不了也批不了 |

**删掉或推迟的**：条目页"最近 10 次改动"、规范页"最近 10 张带着它的任务"（版本查证在任务页与 git 里仍可做）；临时能力拒绝表（没注册的能力由现有白名单拒绝）；写入意图文件（批准标记行加三处一致检查已覆盖中断点）；投影里的规范第二份副本（第 5 节实测后再定）。

### D19 合并顺序与对第 4 步的依赖

**现在开**：1A（`core/src/kb/` 新目录里的纯函数与窄 git 读取）、3（巡检纯函数）、4（任务说明打包的纯函数，不改 `brief.ts`）。这三节只建新文件，不碰第 4 步分支改动的任何文件，也不接进 `schema/index.ts`（第 4 步第 4、6 节在改）。

**1B 等本变更 1A、3 与第 4 步第 4、6、7 节合并**（`kb validate` 在 1B 换成 3 的巡检）：1B 要改的 `ops/index.ts`、`ops/binding.ts`、`inbox/schema.ts`、`policy/actions.ts`、`supervisor-tools/task-proposals.ts`、`node/src/claude-sdk.ts`（第 6 节在改）、`core/src/doctor.ts`、`schema/index.ts`（第 4 节在改）、`delivery/service.ts`、`inbox/reactor.ts`（第 7 节在改）。旧提案在 1B 与格式切换**同批删除**，不留中间双轨；从 1B 到第 6 节之间没有提案流程（没人在用），本人直接改文件并提交。

**之后**：2 在 1B 之后（外部调研存储、隔离接线，并在同一节改出口守卫）；5 在 2、4 与第 4 步第 8 节之后；6 在 5 之后（批准要用规范预算）；7 在 6 之后；8A 在 3、1B 与第 4 步第 8 节之后（标难：改账本事件与日报生成）；8B 在 5、6、7、8A 与第 4 步 9A、9B 之后（全部页面，含日报页的知识一行）；9 在 8B 与第 4 步第 10 节之后。

**中间版本的约束**（每节合并时有断言证明，放在 `hub/test/kb-not-enabled.test.ts`）：1B 到第 6 节之前没有知识提案流程，角色文件写 `kb_propose`、`kb_research` 由现有能力白名单拒绝（正向对照用已开放的能力）；1B 起默认读取完全跳过 `research/`、可信条目对非本人去掉外部调研出处；2 之后外部调研只能由写入函数产生，读出口已登记；5 之前 `task.created` 不带 `knowledge`；6 合并时 `kb_propose` 开放；7 合并时 `kb_research` 开放。

## Risks / Trade-offs

- [规范只在建任务时固定] → 已经开着的任务仍按旧版；任务页标"已有新版"。
- [规范不按角色过滤] → 只给某类角色的规范用交付约定区分。
- [预算把全部规范当作同时生效] → 一条明天才生效的规范今天就占预算；换来一条规则、不做日期推演。
- [观察移到目标之后] → 分诊任务的说明里观察可能放不全，写明用 `section=history` 读全部。
- [外部编辑器不遵守写锁] → 发现三处不一致就停，保留双方内容，由本人处理。
- [外部调研不自动删除] → 过期的只是查不到，磁盘上还在，要本人删。
- [持续存在的知识问题只提醒一次；超过 500 条不判新增] → 只在日报和知识页里列着。
- [本机程序直接改 `brain/` 文件] → 不在保护范围内（PRD §11.2）；规范只认已提交的版本。
- [旧库不读] → 旧文件里的内容对 agent 突然不可见；`doctor` 警告、日报列出。
- [1B 到 6 之间没有提案流程] → agent 这段时间不能提知识修改；使用者不在用旧库。

## Migration Plan

旧账本照常重放：`task.created.knowledge`、`report.daily.knowledge` 都是可选的；建议的新 `kind` 旧账本里没有；收件箱来源 `proposal` 保留在枚举里只为重放；`task_proposal.created.decision_path` 重放两种路径都收。`state/index.db` 的索引版本号在 1B 加 1（换结构、默认跳过外部调研），2 再加 1（外部调研表），打开时整体重建。`brain/` 的旧文件按 D4 处理，不改不删。`state/proposals/` 不再读写，`doctor` 提示可以删。

**归档顺序**：本变更的 `suggestions`、`daily-report`、`automation-rules` 增量与 `role-identity`"能力分类"、`task-board-web`"顶层导航"、`role-session`"角色会话的工具""领到的任务说明不超过 8 KB"的修改都以第 4 步的规格为底，所以第 4 步必须先归档；`openspec validate` 对此给出的"归档会拒绝"提示在那之前是预期的。

## 已定事项

原列为"请使用者拍板"的三件事已定：旧知识库照常启动、不读、不迁移（D4）；外部调研的写入用独立能力 `kb_research`，PRD §6.1"按权限另开"从五项改为六项，在本变更第 9 节改 PRD（D15）；"需要我的"收进看板"等你"，原地址保留（D16）。实现时实测定下的：`SKILL.md` 通行格式允许的键（第 1A 节）；壳的上界与规范 3072、技能 512 是否放得下（第 4 节，量出来超了就降低常量并同步本设计与规格，不截短规范）；投影是否存规范副本（第 5 节：不存，从建单事件读回，见 D15）。
