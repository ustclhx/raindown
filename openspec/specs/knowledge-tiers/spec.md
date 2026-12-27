# knowledge-tiers Specification

## Purpose

知识库分四级：规范、内部知识、技能、外部调研。级由所在目录决定，每级有固定的文件格式与上限；写不进不合格式的内容，旧格式文件不读取也不改动。

## Requirements

### Requirement: 级由所在目录决定
知识库 SHALL 分为四级加一层原件：规范 `brain/norms/<名>.md`、内部知识 `brain/internal/<名>.md` 或 `brain/internal/<子目录>/<名>.md`、技能 `brain/skills/<名>/SKILL.md`（及同一文件夹里的其他文件）、外部调研 `brain/research/<项目>/r-<12 位十六进制>.md`；原件层 `raw/` 规则不变。一个文件属于哪一级 MUST 只由它在 `brain/` 下的第一层目录决定，头部字段 MUST NOT 有表示级的键。`<名>`、技能文件夹名、`internal/` 下的子目录名 MUST 只含小写字母、数字、连字符，以字母或数字开头，1–64 字符，技能文件夹名另 MUST NOT 以连字符结尾或含连续连字符；技能文件夹里其他文件的每段路径只含小写字母、数字、点、连字符、下划线，MUST NOT 以点开头或结尾，整条标识不超过 200 字符。条目标识是相对 `brain/` 的路径去掉 `.md`；技能的标识是 `skills/<名>`，附件保留扩展名（含 `.md`），`SKILL.md` 只通过技能根标识寻址。

#### Scenario: 四级各一个文件
- **WHEN** `brain/` 下有 `norms/commit-checks.md`、`internal/demo-plan.md`、`skills/deploy/SKILL.md`、`research/demo/r-0123456789ab.md`，格式都合法
- **THEN** 它们分别以 `norms/commit-checks`、`internal/demo-plan`、`skills/deploy`、`research/demo/r-0123456789ab` 为标识，分属规范、内部知识、技能、外部调研

#### Scenario: 头部字段写了级
- **WHEN** 一份 `research/demo/r-0123456789ab.md` 的头部加了 `tier: internal`
- **THEN** 校验报格式错误（未知键）；它仍是外部调研，任何检索与读取都按外部调研处理

#### Scenario: 名字不合规
- **WHEN** 存在 `norms/Commit_Checks.md`、`internal/a/b/c.md` 和 `skills/hello/.gitattributes`
- **THEN** 三者都不是条目，不进检索与索引，巡检报 `legacy`

### Requirement: 只认规范形式，不跟随链接
从工作区和从 git 树读取知识时 SHALL 逐段核对名字是规范形式、真实类型是普通文件或目录；大小写变体、Unicode 兼容字符变体、符号链接、嵌套仓库与其他对象一律不读也不写，保留名（`AGENTS.md`、`index.md`、`log.md`、`journal`）的大小写变体不是条目。技能文件夹里的 `SKILL.md` 是唯一允许大写的文件名。技能里的其他文件只有在同一文件夹有合法 `SKILL.md` 时才可读。

#### Scenario: 符号链接
- **WHEN** `brain/internal/link.md` 是指向 `brain/` 之外一个文件的符号链接，`brain/skills/x/ref.md` 是指向 `raw/` 的符号链接
- **THEN** 两者都不进检索、`kb_get` 返回 `not_found`；本人往这两个路径写入被拒绝

#### Scenario: 大小写变体
- **WHEN** 在大小写不敏感的文件系统上存在 `brain/Norms/x.md`
- **THEN** 它不被当作 `norms/x` 读取

#### Scenario: 没有技能根的附件
- **WHEN** `skills/orphan/notes.md` 存在而 `skills/orphan/SKILL.md` 不存在
- **THEN** `kb_get skills/orphan/notes.md` 返回 `not_found`

### Requirement: 旧格式文件不读
`brain/` 下保留名、`bots/` 与四个级目录以外的 `.md`，以及四个级目录里路径不合规的文件，SHALL 都算旧格式文件：不进检索、索引、`index.md`、项目简报、受管区块，`kb_get` 返回与不存在相同的 `not_found`。`brain/bots/` 是 bot 的存档（见 bot-archive），不是知识，也不算旧格式文件：读知识的每一处 SHALL 同样读不到它，巡检、`doctor` 与知识页 MUST NOT 把它计入任何一类问题，写知识的入口 MUST 拒绝写入它。系统 MUST NOT 自动改动、移动或删除任何已有的旧格式文件与 `state/proposals/` 下的旧提案。`raindown doctor` SHALL 在有旧格式文件或旧提案时报一条警告，写明个数和"新格式见 `brain/AGENTS.md`，旧文件可按新目录手动挪，或删掉"，中枢和命令行照常启动。

#### Scenario: 已有旧库照常启动
- **WHEN** 临时数据目录的 `brain/` 里有 `resources/domains/example.com.md`（旧格式，含 `type: domain`），`state/proposals/` 里有一份旧提案；启动中枢、运行 `raindown kb search example`、`raindown doctor`
- **THEN** 中枢正常启动；检索结果里没有它；`doctor` 有一条警告写明"1 个旧格式文件、1 份旧提案"；两个文件的内容与修改时间都没变

#### Scenario: 存档不是知识
- **WHEN** `brain/bots/demo/MEMORY.md` 存在，正文含一个独特的词；本人检索这个词、读取 `bots/demo/MEMORY`、运行巡检与 `doctor`，再试着用知识写入改它
- **THEN** 检索没有结果，读取返回 `not_found`，巡检与 `doctor` 没有因它报问题，写入被拒绝

### Requirement: 四级的文件格式
各级头部字段 SHALL 是严格的键集合，写死在一处模式里并导出 JSON Schema；标题 1–200 字，摘要 1–500 字；篇幅按整个文件的 UTF-8 字节计。
- 规范：必填 `title`、`summary`、`version`（≥1 的安全整数）、`effective_on`、`owner: user`；可选 `workspace`、`aliases`、`deliverables`（1–20 个）、`enforced_by`（`{checker}` 或 `{policy}`）。正文去掉首尾空白后 MUST NOT 超过 1500 字节，整个文件不超过 4 KiB。
- 内部知识：必填 `type`（`project`、`plan`、`resource`、`decision`、`note`）、`title`、`summary`；`note` 以外必填 `workspace`、`sources`、`verified_on`（日期或空）；`resource` 必填 `resource_kind`；可选 `aliases`、`superseded_by`；整个文件不超过 64 KiB。
- 技能：`SKILL.md` 必填 `name`（等于文件夹名）、`description`（1–1024 字）；可选 `license`、`compatibility`（1–500 字）、`allowed-tools`（空格分隔的字符串）、`metadata`（字符串映射，每个值不超过 200 字；`metadata.version` 只用于显示，若提供，必须是无前导零的十进制正安全整数字符串（最多 16 位且不大于 9007199254740991），未提供时固定记录与说明里的 `version` 为 `null`）。每个文件不超过 64 KiB、必须是 UTF-8 文本，整个文件夹不超过 50 个文件。
- 外部调研：必填 `title`、`summary`、`workspace`（与路径一致）、`sources`（1–20 项）、`written_by`、`written_at`、`expires_on`；整个文件不超过 32 KiB。
`aliases`（常见问法与别名）SHALL 是 1–12 项、每项 1–60 字、不重复的列表；技能写在 `metadata.aliases`，是一段文字。
`brain/AGENTS.md` 的字段说明 SHALL 由同一处模式生成。

#### Scenario: 规范正文超长
- **WHEN** 本人写一条正文 1501 字节的规范
- **THEN** 返回 `validation_failed`，说明"规范正文太长：最多 1500 字节（大约 500 个汉字），现在 1501 字节"；`brain/` 没有提交；正文 1500 字节的同一条写入成功（正向对照）

#### Scenario: 技能里有二进制文件
- **WHEN** 本人往 `skills/hello/` 写一个含 NUL 字节的文件
- **THEN** 返回 `validation_failed`，说明技能文件必须是文本

#### Scenario: 字段说明与模式一致
- **WHEN** 跑模式导出检查
- **THEN** `schemas/kb/` 下的 JSON Schema 与 `brain/AGENTS.md` 模板里的字段说明都由同一份模式生成，手改其中之一检查失败

#### Scenario: 常见问法
- **WHEN** 本人写一条带 13 个 `aliases` 的笔记；再写一条带 3 个的
- **THEN** 前者返回 `validation_failed` 并说明最多 12 项；后者写入成功

### Requirement: 内部知识的出处
`note` 以外的内部知识 SHALL 在 `sources` 里至少有一项，而且至少一项不是外部调研（URL、`raw/` 路径、项目仓库内路径、另一条可信条目的标识、`task:<编号>` 或"用户确认（YYYY-MM-DD）"）。外部调研的标识可以作为额外的出处列在 `sources` 里。

#### Scenario: 只有外部调研作出处
- **WHEN** 本人写一条 `type: resource` 的内部知识，`sources` 只有 `research/demo/r-0123456789ab`
- **THEN** 返回 `validation_failed`，说明至少要有一条不是外部调研的出处；再加一项"用户确认（2026-12-01）"后写入成功

#### Scenario: 没有出处
- **WHEN** 本人写一条 `type: resource` 的内部知识，`sources: []`
- **THEN** 返回 `validation_failed`，说明 `sources` 至少一项

### Requirement: 技能的版本是文件夹的内容
技能的内容版本 SHALL 是 git 里这个技能文件夹的树编号；附件改动而 `SKILL.md` 未改时版本也变。`metadata.version` 只用于显示，改技能时 MUST NOT 要求它递增。 从历史树读取时也须核对实际字节能无损解为 UTF-8。

#### Scenario: 只改附件
- **WHEN** 本人只改了 `skills/hello/scripts/hello.sh` 并提交
- **THEN** `skills/hello` 的版本（树编号）变了；固定了旧版本的任务页标"已有新版，这张任务仍按建立时的版本"

### Requirement: 决策给度量留位置
`type: decision` 的内部知识 SHALL 必填 `status`（`proposed`、`approved`、`rejected`、`superseded`）、`expected_outcome`（1–2000 字），`proposed` 以外必填 `decided_on`。键 `measure` 与 `judge_on` SHALL 按 decision-outcomes"决策里的度量"校验后接受；键 `verdict` MUST 被拒绝，错误说明"成效结论由 Raindown 到期算出、记在账本里，不能写在文件里"。字段说明与导出的模式 SHALL 随之更新。

#### Scenario: 提前写判定
- **WHEN** 一条决策写了 `verdict: met`
- **THEN** 返回 `validation_failed`，说明成效结论由 Raindown 到期算出、不能写在文件里

#### Scenario: 写度量
- **WHEN** 一条已批准的决策写了合法的 `measure` 与 `judge_on`
- **THEN** 校验通过

#### Scenario: 度量写成一句话
- **WHEN** 一条决策写了 `measure: x`
- **THEN** 返回 `validation_failed`；手改进仓库的同样写法由巡检报为无效

### Requirement: 知识内部的链接
正文里的 `[[<条目标识>]]` 与指向 `.md` 的相对 Markdown 链接、头部 `sources` 里形如条目标识或 `raw/` 路径的项 SHALL 算知识内部的链接；围栏代码块、缩进代码块和行内代码里的不算。规范、内部知识、技能的正文 MUST NOT 链接到外部调研（`validation_failed`）。

#### Scenario: 可信条目正文链接外部调研
- **WHEN** 本人写的内部知识正文含 `[[research/demo/r-0123456789ab]]`
- **THEN** 返回 `validation_failed`，说明可信条目的正文不能链接外部调研，出处请写进 `sources`

#### Scenario: 代码块里的写法
- **WHEN** 正文的代码块里写了 `[[research/demo/r-0123456789ab]]`
- **THEN** 校验通过

### Requirement: 谁能写哪一级
统一写入路径 SHALL 在最前面按目标的级裁决：规范、内部知识、技能只有本人能写（命令行 `raindown kb write|remove`、网页知识页的新建与编辑、批准一份知识差异；另有本人开启后中枢在写死的范围内让差异生效，见 `knowledge-evolution`），其他身份返回 `ai_forbidden_file`；任何身份经普通写入口写 `research/` 返回 `invalid_path`，外部调研只能经外部调研写入函数写到中枢生成的路径；删除外部调研只有本人能做。改一条已有规范时 `version` MUST 比当前提交里的大，否则 `validation_failed`。改一个已有条目时 `workspace` MUST 与当前提交里的相同（换项目只走 `resource_transfer`，且只对资源开放），否则 `validation_failed`。本人写入的命令行操作受策略动作 `kb.write` 约束。新增写入口而没有登记进写入矩阵时，守卫测试 MUST 失败。

#### Scenario: 角色直接写规范
- **WHEN** 一个角色绕过提差异，直接请求写 `norms/commit-checks`
- **THEN** 返回 `ai_forbidden_file`，`brain/` 没有提交

#### Scenario: 普通写入口写外部调研
- **WHEN** 本人运行 `raindown kb write research/demo/r-0123456789ab --file x.md`
- **THEN** 返回 `invalid_path`，提示用 `raindown kb research add`

#### Scenario: 改规范没加版本
- **WHEN** 当前提交里 `norms/commit-checks` 是 `version: 2`，本人改了正文仍写 `version: 2`
- **THEN** 返回 `validation_failed`，说明要把 version 加 1

#### Scenario: 直接写改了项目
- **WHEN** 当前提交里 `internal/domains/example-com` 属于 `ws/demo`，本人用 `raindown kb write` 写入 `workspace: ws/other` 的新内容
- **THEN** 返回 `validation_failed`，提示用 `raindown resource transfer`；`brain/` 没有提交

#### Scenario: 写入矩阵
- **WHEN** 跑写入矩阵测试
- **THEN** 每个写入口 × 每一级 × 本人与角色的每一格结果都与登记表一致；在 `core/src/write/` 新导出一个写函数而不登记时测试失败并写明该怎么补

### Requirement: 被取代的内容
内部知识 SHALL 能用 `superseded_by` 写明被哪一条取代。写入时 MUST 核对：目标是存在的内部知识、规范或技能，不是自己，和本条属于同一个项目（或都是全局），顺着取代关系走不会绕回自己；角色提差异时，目标不存在与它看不到 MUST 是同一句。批准一份差异时 SHALL 按当时的提交再核对一次，已提交、待补记的批准不重核。决策写了 `superseded_by` 时 `status` MUST 是 `superseded`。写了 `superseded_by` 的条目和 `status: superseded` 的决策算不现行：检索、目录、项目简报、项目资源列表、受管区块、任务说明里都没有它们；按标识 `kb_get` 仍能读到，标 `superseded: true`，并写被谁取代；不是本人的读者看不到那一条时 MUST NOT 给出它的标识，也不说明是不存在还是看不到；网页知识页仍列出并标"已被取代"。

#### Scenario: 旧规矩被新规矩取代
- **WHEN** 笔记 A 写了 `superseded_by: internal/b`，两条都含"浏览器任务派给谁"，角色检索这句话
- **THEN** 只返回 B；`kb_get` 读 A 能读到全文和 `superseded_by`

#### Scenario: 指向不合适的条目
- **WHEN** 本人分别把 `superseded_by` 写成不存在的标识、自己、另一个项目的条目、一条最终被本条取代的条目
- **THEN** 都返回 `validation_failed` 并写明是哪一种，`brain/` 没有提交；角色提同样的前三种，"不存在"和"另一个项目"的返回逐字节相同

#### Scenario: 取代它的条目后来换了项目
- **WHEN** 资源 A 写着被 B 取代，之后本人把 B 转到 `ws/other`，只能进 `ws/demo` 的角色读 A、按 `superseded_by` 字段查询
- **THEN** 读到 A 带 `superseded: true`、没有 B 的标识；字段查询返回 `invalid_filter`；巡检对本人报断链

#### Scenario: 等批期间取代它的条目没了
- **WHEN** 一份写了 `superseded_by: internal/b` 的差异待批，本人删掉 `internal/b` 后点批准
- **THEN** 返回 `validation_failed` 并说明原因，`brain/` 没有新提交，建议仍待批
