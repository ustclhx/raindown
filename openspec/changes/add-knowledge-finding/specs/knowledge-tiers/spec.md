# knowledge-tiers Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
