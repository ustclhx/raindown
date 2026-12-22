## ADDED Requirements

### Requirement: 级由所在目录决定
知识库 SHALL 分为四级加一层原件：规范 `brain/norms/<名>.md`、内部知识 `brain/internal/<名>.md` 或 `brain/internal/<子目录>/<名>.md`、技能 `brain/skills/<名>/SKILL.md`（及同一文件夹里的其他文件）、外部调研 `brain/research/<项目>/r-<12 位十六进制>.md`；原件层 `raw/` 规则不变。一个文件属于哪一级 MUST 只由它在 `brain/` 下的第一层目录决定，头部字段 MUST NOT 有表示级的键；改级就是换目录（删除旧文件、新增新文件）。`<名>`、技能文件夹名、`internal/` 下的子目录名 MUST 只含小写字母、数字、连字符，以字母或数字开头，1–64 字符。条目标识是相对 `brain/` 的路径去掉 `.md`；技能的标识是 `skills/<名>`，技能里其他文件的标识是它的相对路径。

#### Scenario: 四级各一个文件
- **WHEN** `brain/` 下有 `norms/commit-checks.md`、`internal/demo-plan.md`、`skills/deploy/SKILL.md`、`research/demo/r-0123456789ab.md`，格式都合法
- **THEN** 它们分别以 `norms/commit-checks`、`internal/demo-plan`、`skills/deploy`、`research/demo/r-0123456789ab` 为标识，分属规范、内部知识、技能、外部调研

#### Scenario: 头部字段写了级
- **WHEN** 一份 `research/demo/r-0123456789ab.md` 的头部加了 `tier: internal`
- **THEN** 校验报格式错误（未知键）；它仍是外部调研，任何检索与读取都按外部调研处理

#### Scenario: 名字不合规
- **WHEN** 存在 `norms/Commit_Checks.md` 和 `internal/a/b/c.md`
- **THEN** 两者都算旧格式文件，不进检索与索引，巡检报 `legacy`

### Requirement: 旧格式文件不读
`brain/` 下保留名（`AGENTS.md`、`index.md`、`log.md`、`journal/`、`briefs/`）与四个级目录以外的 `.md`，以及四个级目录里路径不合规的文件，SHALL 都算旧格式文件：不进检索、索引、`index.md`、项目简报、受管区块，`kb_get` 返回与不存在相同的 `not_found`。系统 MUST NOT 自动改动、移动或删除任何已有的文件（含 `state/proposals/` 下的旧提案）。`raindown doctor` SHALL 在有旧格式文件或旧提案时报一条警告，写明个数和"新格式见 `brain/AGENTS.md`，旧文件可按新目录手动挪，或删掉"，中枢和命令行照常启动。

#### Scenario: 已有旧库照常启动
- **WHEN** 临时数据目录的 `brain/` 里有 `resources/domains/example.com.md`（旧格式，含 `type: domain`），`state/proposals/` 里有一份旧提案；启动中枢、运行 `raindown kb search example`、`raindown doctor`
- **THEN** 中枢正常启动；检索结果里没有它；`doctor` 有一条警告写明"1 个旧格式文件、1 份旧提案"；两个文件的内容与修改时间都没变

### Requirement: 四级的文件格式
各级头部字段 SHALL 是严格的键集合，写死在 `core/src/kb/schema.ts` 并导出 JSON Schema；标题 1–200 字，摘要 1–500 字。
- 规范：必填 `title`、`summary`、`version`（≥1 的整数）、`effective_on`（日期）、`owner: user`；可选 `workspace`（不写 = 所有项目）、`deliverables`（1–20 个交付约定名，不写 = 所有约定）、`enforced_by`（`{checker: <检查器标识>}` 或 `{policy: <策略动作>}`）。正文去掉首尾空白后 MUST NOT 超过 800 字节。
- 内部知识：必填 `type`（`project`、`plan`、`resource`、`decision`、`note`）、`title`、`summary`；`note` 以外必填 `workspace`（`note` 不写按全局）、`sources`（至少 1 项）、`verified_on`（日期或空，空表示从未核实）；`resource` 必填 `resource_kind`（`domain`、`service`、`repo`、`account`、`other`），其余键随意；`decision` 见"决策给度量留位置"。正文不超过 64 KiB。
- 技能：`SKILL.md` 必填 `name`（等于文件夹名）、`description`（1–1024 字）；可选 `license`、`compatibility`、`allowed-tools`、`metadata`（字符串到字符串，Raindown 读 `metadata.version`，正整数字符串，缺省"1"；`metadata.workspace`）。`SKILL.md` 与文件夹里的其他文件每个 MUST NOT 超过 64 KiB，且必须是 UTF-8 文本。
- 外部调研：必填 `title`、`summary`、`workspace`（与路径一致）、`sources`（1–20 项）、`written_by`、`written_at`、`expires_on`；全文 MUST NOT 超过 32 KiB。
`brain/AGENTS.md` 的字段说明 SHALL 由同一处模式生成，写全四级规则、链接写法和篇幅上限，使 `brain/` 单独拿给别的工具也能读懂。

#### Scenario: 规范正文超长
- **WHEN** 本人写一条正文 801 字节的规范
- **THEN** 返回 `validation_failed`，说明"规范正文不超过 800 字节，现在 801"；`brain/` 没有提交

#### Scenario: 资源没有出处
- **WHEN** 本人写一条 `type: resource` 的内部知识，`sources: []`
- **THEN** 返回 `validation_failed`，说明 `sources` 至少一项

#### Scenario: 技能里有二进制文件
- **WHEN** 本人往 `skills/hello/` 写一个含 NUL 字节的文件
- **THEN** 返回 `validation_failed`，说明技能文件必须是文本

#### Scenario: 字段说明与模式一致
- **WHEN** 跑模式导出检查
- **THEN** `schemas/kb/` 下的 JSON Schema 与 `brain/AGENTS.md` 模板里的字段说明都由同一份模式生成，手改其中之一检查失败

### Requirement: 决策给度量留位置
`type: decision` 的内部知识 SHALL 必填 `status`（`proposed`、`approved`、`rejected`、`superseded`）、`expected_outcome`（1–2000 字），`proposed` 以外必填 `decided_on`。键 `measure`、`judge_on`、`verdict` 在本变更 MUST 被拒绝，错误说明"这一项由决策度量那一步启用"。

#### Scenario: 提前写判定
- **WHEN** 一条决策写了 `verdict: met`
- **THEN** 返回 `validation_failed`，说明这一项由决策度量那一步启用

### Requirement: 知识内部的链接
正文里的 `[[<条目标识>]]` 与指向 `.md` 的相对 Markdown 链接、头部 `sources` 里形如条目标识或 `raw/` 路径的项 SHALL 算知识内部的链接；代码块里的不算。规范、内部知识、技能的正文 MUST NOT 链接到外部调研（`validation_failed`）；`sources` 可以列外部调研的标识，作为出处。

#### Scenario: 可信条目正文链接外部调研
- **WHEN** 本人写的内部知识正文含 `[[research/demo/r-0123456789ab]]`
- **THEN** 返回 `validation_failed`，说明可信条目的正文不能链接外部调研，出处请写进 `sources`

#### Scenario: 代码块里的写法
- **WHEN** 正文的代码块里写了 `[[research/demo/r-0123456789ab]]`
- **THEN** 校验通过

### Requirement: 谁能写哪一级
统一写入路径 SHALL 在最前面按目标的级裁决：规范、内部知识、技能只有本人能写（命令行 `raindown kb write|remove`、网页知识页的新建与编辑、批准一份知识差异），其他身份写入返回 `ai_forbidden_file`；任何身份经普通写入口写 `research/` 返回 `invalid_path`，外部调研只能经外部调研写入函数（`kb_research`、`raindown kb research add`）写到中枢生成的路径；删除外部调研只有本人能做。改一条已有规范时 `version` MUST 比当前提交里的大，否则 `validation_failed`（"规范改了正文要把 version 加 1"）；技能的 `metadata.version` 同理。本人写入的命令行操作受策略动作 `kb.write` 约束，只由显式规则放行。新增写入口而没有登记进写入矩阵时，守卫测试 MUST 失败。

#### Scenario: 角色直接写规范
- **WHEN** 有 `kb_propose` 能力的角色绕过提差异，直接请求写 `norms/commit-checks`
- **THEN** 返回 `ai_forbidden_file`，`brain/` 没有提交

#### Scenario: 普通写入口写外部调研
- **WHEN** 本人运行 `raindown kb write research/demo/r-0123456789ab --file x.md`
- **THEN** 返回 `invalid_path`，提示用 `raindown kb research add`

#### Scenario: 改规范没加版本
- **WHEN** 当前提交里 `norms/commit-checks` 是 `version: 2`，本人改了正文仍写 `version: 2`
- **THEN** 返回 `validation_failed`，说明要把 version 加 1

#### Scenario: 写入矩阵
- **WHEN** 跑写入矩阵测试
- **THEN** 每个写入口 × 每一级 × 本人与角色的每一格结果都与登记表一致；在 `core/src/write/` 新导出一个写函数而不登记时测试失败并写明该怎么补
