## ADDED Requirements

### Requirement: 资料库页
内部知识 SHALL 能写资料库页：`type: resource`、`resource_kind: dataset`，说明一个数据库、表格或接口怎么用。除资源原有的必填项外，头部 MUST 有 `updates`（多久更新一次，1–200 字）和 `read_with`（用什么工具或入口去读，1–500 字）；正文 MUST 有五个二级标题：里面有什么、字段、口径、谁能写、常用查询，每节不能空，网页注释不算内容。缺哪几样 MUST 一次列全；样例在"常用查询"里提醒写一条能检验口径的查询。常用查询只是给人和 bot 看的文字，Raindown MUST NOT 执行、连接或校验它，页面写明"查询由你自己的工具执行，Raindown 没有验证过"。写入时照其他知识一样查密钥；连接串里的密码由写入口另外核，MUST 被拒绝，回答里不带原文。它沿用资源的核实日期、过期提醒、出处、检索和权限；其他种类的资源不受影响。

#### Scenario: 写一页资料库
- **WHEN** 本人写 `internal/orders-db`，五节和两个字段都齐，出处是"用户确认（2026-12-29）"
- **THEN** 写入成功；`kb_search` 搜"退款口径"能找到它；能进这个项目的 bot 用 `kb_get` 读到全文

#### Scenario: 缺两样
- **WHEN** 本人写的资料库页没有 `updates`，正文没有"谁能写"一节
- **THEN** 返回 `validation_failed`，两样一次列全

#### Scenario: 查询不会被执行
- **WHEN** 资料库页的常用查询里写了一条会写数据的语句，然后走保存、检索、读取、巡检、开单
- **THEN** 没有任何一处连接或执行它

#### Scenario: 连接串带密码
- **WHEN** `read_with` 里写了带密码的连接串
- **THEN** 写入被拒绝，返回里没有这个密码

#### Scenario: 哪些写法算密码
- **WHEN** 头部或正文里有 `://用户:密码@`、等号后有值的 `password` 或 `passwd`（带不带引号、等号两边有没有空白都一样），或同一行还有主机、用户等连接串成分的 `pwd`
- **THEN** 写入被拒绝；值是空的，或以 `$`、`<`、`{`、`*`、`?`、`:` 开头的占位，以及 `pwd=/tmp`、`where password = ?` 照常保存

## MODIFIED Requirements

### Requirement: 四级的文件格式
各级头部字段 SHALL 是严格的键集合，写死在一处模式里并导出 JSON Schema；标题 1–200 字，摘要 1–500 字；篇幅按整个文件的 UTF-8 字节计。
- 规范：必填 `title`、`summary`、`version`（≥1 的安全整数）、`effective_on`、`owner: user`；可选 `workspace`、`aliases`、`deliverables`（1–20 个）、`check`（怎么核，见 `norm-delivery`；新写入必填）、`enforced_by`（旧文件才有，无作用）。正文去掉首尾空白后 MUST NOT 超过 1500 字节，整个文件不超过 4 KiB。
- 内部知识：必填 `type`（`project`、`plan`、`resource`、`decision`、`note`）、`title`、`summary`；`note` 以外必填 `workspace`、`sources`、`verified_on`（日期或空）；`resource` 必填 `resource_kind`（`dataset` 见「资料库页」）；可选 `aliases`、`superseded_by`；整个文件不超过 64 KiB。
- 技能：`SKILL.md` 必填 `name`（等于文件夹名）、`description`（1–1024 字）；可选 `license`、`compatibility`（1–500 字）、`allowed-tools`（空格分隔的字符串）、`metadata`（字符串映射，每个值不超过 200 字；`metadata.version` 可以有，Raindown 不读不显示）。每个文件不超过 64 KiB、必须是 UTF-8 文本，整个文件夹不超过 50 个文件。正文里的"怎么跑"见 `playbook-pages`。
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
- **WHEN** 本人写一条 `check: {policy: git.push}` 的规范
- **THEN** 返回 `validation_failed`，说明 `check` 只有三种写法；`brain/` 没有提交

#### Scenario: 规范没写怎么核
- **WHEN** 本人写一条没有 `check` 的规范，再写一条带 `enforced_by: {checker: required_fields}` 的
- **THEN** 都返回 `validation_failed`，列出 `check` 的三种写法；`brain/` 没有提交

### Requirement: 技能的版本是文件夹的内容
技能的内容版本 SHALL 是 git 里这个技能文件夹的树编号；附件改动而 `SKILL.md` 未改时版本也变。给人看的"第几版"由中枢按提交次数算（见 `playbook-pages`），改技能时 MUST NOT 要求手写版本。 从历史树读取时也须核对实际字节能无损解为 UTF-8。

#### Scenario: 只改附件
- **WHEN** 本人只改了 `skills/hello/scripts/hello.sh` 并提交
- **THEN** `skills/hello` 的版本（树编号）变了；固定了旧版本的任务页标"已有新版，这张任务仍按建任务时的版本"
