## MODIFIED Requirements

### Requirement: 四级的文件格式
各级头部字段 SHALL 是严格的键集合，写死在一处模式里并导出 JSON Schema；标题 1–200 字，摘要 1–500 字；篇幅按整个文件的 UTF-8 字节计。
- 规范：必填 `title`、`summary`、`version`（≥1 的安全整数）、`effective_on`、`owner: user`；可选 `workspace`、`aliases`、`deliverables`（1–20 个）、`enforced_by`（`{checker}`，已登记的检查器）。正文去掉首尾空白后 MUST NOT 超过 1500 字节，整个文件不超过 4 KiB。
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

#### Scenario: 规范写由策略检查
- **WHEN** 本人写一条 `enforced_by: {policy: git.push}` 的规范
- **THEN** 返回 `validation_failed`，说明 `enforced_by` 只能写检查器；`brain/` 没有提交

### Requirement: 谁能写哪一级
统一写入路径 SHALL 在最前面按目标的级裁决：规范、内部知识、技能只有本人能写（命令行 `raindown kb write|remove`、网页知识页的新建与编辑、批准一份知识差异；另有本人开启后中枢在写死的范围内让差异生效，见 `knowledge-evolution`），其他身份返回 `ai_forbidden_file`；任何身份经普通写入口写 `research/` 返回 `invalid_path`，外部调研只能经外部调研写入函数写到中枢生成的路径；删除外部调研只有本人能做。改一条已有规范时 `version` MUST 比当前提交里的大，否则 `validation_failed`。改一个已有条目时 `workspace` MUST 与当前提交里的相同（换项目只走 `resource_transfer`，且只对资源开放），否则 `validation_failed`。新增写入口而没有登记进写入矩阵时，守卫测试 MUST 失败。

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
