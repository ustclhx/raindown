# data-sources Specification

## Purpose

规定数据从哪几条路进中枢、来源由谁决定、存多久、怎么清、谁能读，使外部系统、角色和人都能把数据交给中枢，而数据原文只用这一次、不进账本和知识库，外部内容也不能自称内部。

## Requirements

### Requirement: 数据源登记
每个数据源 SHALL 由数据目录下 `config/sources/<标识>.yaml` 一个文件定义：显示名、所属项目（恰好一个）、来源 `origin`（`internal` 内部或 `external` 外部）、保留天数（2–90，缺省 7）、最多存多少条（100–100000，缺省 10000）、能用 `data_put` 写进来的角色（0–16 个）、可选的"多久没收到算中断"`expect_every_minutes`、可选的固定地址探测 `probe`（见 address-probe）。标识为 2–32 个小写字母、数字或连字符、以字母开头，不得是 `list`、`show`、`add`、`edit`、`remove`、`key`、`probe`。文件格式严格。探测只能用于内部数据源，且与写入名单、`expect_every_minutes` 互斥。只有使用者本人能新建、修改、删除数据源（网页、命令行、本人专用接口、手改文件）；经官方入口写入时 MUST 检查项目存在、写入名单里的角色存在且能进这个项目并开了 `data_put`、外部数据源的写入者都能读外部内容而内部数据源的写入者都不能读外部内容，不满足返回 `invalid_data_source` 且文件与 `config/` 提交不变；被自动化规则引用的数据源 MUST 不能删除（`source_in_use`，说明列出规则）。`workspace` 与 `origin` 登记后 MUST NOT 经官方入口修改（`invalid_data_source`，说明请新登记一个数据源）；探测数据源的 `max_samples` MUST 不小于两天的探测次数。收数据与查数据每次现读文件；探测与规则的定时最迟约 30 秒生效。

#### Scenario: 建一个探测数据源
- **WHEN** 使用者执行 `raindown source add site-health --name 官网 --workspace ws/demo --origin internal --probe-url http://127.0.0.1:9100/healthz --every 5`
- **THEN** 生成 `config/sources/site-health.yaml`，`config/` 仓库多一个提交；30 秒内中枢开始每 5 分钟探测一次

#### Scenario: 外部数据源配了不能读外部内容的写入者
- **WHEN** 使用者把没有 `reads_external` 的角色 aa 加进外部数据源 `feed` 的写入名单
- **THEN** 返回 `invalid_data_source`，说明写明"外部数据源只能由能读外部内容的角色写入"，文件不变

#### Scenario: 删除被规则引用的数据源
- **WHEN** 角色 triage-bot 的规则引用 `site-health`，使用者删除 `site-health`
- **THEN** 返回 `source_in_use`，说明列出 `triage-bot/site-down`，文件仍在

#### Scenario: 删除数据源
- **WHEN** 使用者删除一个没被引用、签发过两把接入密钥的数据源
- **THEN** 两把密钥立即失效（之后推送 401），文件删除，探测停止；已存的数据不当场删除，按保留期清掉

### Requirement: 数据源身份快照
每条采样写入时 SHALL 存下当时数据源的 `workspace`、`origin` 和到期时间；每把接入密钥签发时 SHALL 存下数据源标识、`workspace`、`origin`。收数据、查数据、判定和日报 MUST 拿快照与当前文件比：不一致的采样当作不存在，不一致的密钥拒绝（401 `unauthorized`）。采样编号为 `{lib,row}`，库内行号 MUST NOT 复用，换库后即使同一源同一对象重占行号也不能解出旧引用。同名、同项目、同来源重建的数据源算同一个数据源的延续。

#### Scenario: 手改来源
- **WHEN** 外部数据源 `feed` 已有 5 条采样和一把接入密钥，使用者手改文件把 `origin` 改成 `internal`
- **THEN** 查询 `feed` 读不到那 5 条；那把密钥推送返回 401、零写入；规则不会把那 5 条当成内部数据判定

#### Scenario: 删掉后换项目同名重建
- **WHEN** `ws/a` 的数据源 `feed` 有采样，使用者删掉它，再在 `ws/b` 下建同名的 `feed`
- **THEN** `ws/b` 下的 `feed` 显示暂无数据；能进 `ws/b`、不能进 `ws/a` 的角色查不到旧采样

#### Scenario: 官方入口改项目
- **WHEN** 使用者执行 `raindown source edit feed --workspace ws/b`
- **THEN** 返回 `invalid_data_source`，说明"要换项目或来源，请新登记一个数据源"，文件不变

### Requirement: 收数据口
中枢 SHALL 提供 `POST /v1/data/:source` 收数据，请求体为 `{ samples: [...] }`（1–100 条，整体不超过 256 KiB）。每条可带被测对象 `subject`（1–64 个字母、数字或 `._:/-`）、观测时间 `observed_at`（早于中枢时间 7 天或晚于 5 分钟拒绝，缺省为收到的时间）、状态 `status`（`ok` 或 `fail`）、数值 `value`、最多 16 个键的 `fields`（值为数字、布尔或不超过 256 字的文字）、不超过 4096 字节的原文 `text`，四者至少一个。请求模式严格，任何一条不合法整批拒绝（400 `invalid_arguments`，说明只给字段路径、不回显值），超过大小 413 `body_too_large`，零条写入。三种调用方能写：使用者本人；开了 `data_put`、列在写入名单里、能进这个项目、且来源与 `reads_external` 匹配的角色；快照与当前文件一致、绑定这个数据源的接入密钥。请求开始时记下写入者种类与数据源快照，读完请求体之后 MUST 再核一次凭据、写入者种类与资格、数据源快照和项目范围，途中被撤销、删除、改来源或移出的整批拒绝、零写入；途中改了又改回（A→B→A）、结束时与开始相同的算没变。错误说明 MUST NOT 回显 `fields` 的键和任何值。探测数据源不接受任何写入。角色看不到的数据源（项目不在范围内，或没有读写资格，或外部数据源而它不能读外部内容）返回与不存在相同的 404 `not_found`；看得到但不能写返回 403 `source_not_writable`。成功返回写入条数和采样编号。采样已收下但判定写账本失败时仍返回 200，带 `judged: false` 及说明。不对推送去重。

#### Scenario: 本人用命令行推一条
- **WHEN** 使用者执行 `raindown data put feed --status fail --text 第一条`
- **THEN** 写入一条，写入者为本人；`raindown data query feed` 能读到它

#### Scenario: 一批里有一条不合法
- **WHEN** 一批 3 条，第 2 条的 `fields` 有 17 个键
- **THEN** 整批 400，说明指出 `samples.1.fields`，不含键名和值，数据文件行数不变

#### Scenario: 不在写入名单的角色
- **WHEN** 开了 `data_put` 与 `data_query`、能进 `ws/demo` 但不在 `site-log` 写入名单的角色 aa 写 `site-log`
- **THEN** 返回 403 `source_not_writable`，零条写入

### Requirement: 来源不能伪造
数据的来源（内部或外部）SHALL 只由数据源登记的 `origin` 决定，写入者只由认证结果决定。请求体里出现任何表示来源或写入者的字段（`origin`、`internal`、`external`、`trusted`、`source`、`writer`、`provenance` 或其他未知键）MUST 使整批被拒；中枢 MUST NOT 读取任何自定义请求头来决定来源。接入密钥 MUST 只能写它绑定的那个数据源。能读外部内容的角色 MUST NOT 写内部数据源；不能读外部内容的角色 MUST NOT 写外部数据源。

#### Scenario: 伪装成内部来源
- **WHEN** 外部数据源 `feed` 的接入密钥分别发出：请求体里带 `"origin": "internal"` 的一批；带请求头 `X-Raindown-Origin: internal` 的合法一批；把合法一批发到内部数据源 `site-log`
- **THEN** 第一次 400、零写入；第二次 200，查询结果里这条的来源是外部；第三次 403 `forbidden`、零写入；三次之后账本里没有任何新事件让这批数据变成内部

#### Scenario: 角色绕道写内部
- **WHEN** 能读外部内容的角色 fr 写内部数据源 `site-log`
- **THEN** 返回 403 `source_not_writable`，零写入

### Requirement: 接入密钥
使用者本人 SHALL 能为一个非探测数据源签发接入密钥（`raindown source key issue <标识>`、网页数据源页、`POST /v1/sources/:id/keys` 是同一个签发入口），明文只显示一次并写入数据目录里权限 0600 的文件，签发时记下数据源标识、`workspace`、`origin`；能撤销（`raindown source key revoke`、`POST /v1/source-keys/:key/revoke`），撤销立即生效；中枢重启 MUST NOT 删除仍有效的接入密钥文件。接入密钥 MUST 只能调用收数据口、只能写绑定的数据源，每次调用现读数据源文件；它在任何其他需认证接口（含网络入口）上都被拒。密钥 MUST 只从 `Authorization: Bearer` 读取，不接受查询参数、请求体或 Cookie 里的密钥。

#### Scenario: 用密钥读任务
- **WHEN** 外部系统拿 `feed` 的接入密钥请求 `GET /v1/tasks` 和 `POST /v1/mcp`
- **THEN** 都返回 403 `forbidden`，不执行任何操作

#### Scenario: 重启后密钥仍有效
- **WHEN** 签发一把接入密钥后重启中枢，再用它推一批
- **THEN** 推送成功；密钥明文文件仍在

#### Scenario: 撤销后推送
- **WHEN** 使用者撤销一把密钥后，外部系统用它推一批
- **THEN** 返回 401 `unauthorized`，零写入

### Requirement: 数据只用这一次
收到的数据 SHALL 存在单独的数据文件 `state/observations.db`（不是账本，重建投影不改变它），每条按数据源当时的保留天数到期。所有读取 MUST 过滤掉已到期的数据；中枢 SHALL 每小时清除一次，并在启动后、开始接受请求之前先清一次；清除 MUST 让被删的原文不再留在数据文件和预写日志里（每小时第 7 分钟清除并尝试截断，零删除也截断并检查返回行，遇忙留到下一轮；维护期间这个连接的忙等是短值，长时间的读者 MUST NOT 拖住签收等其他请求）；数据源超过最多条数时先删最早的。写采样、取窗口、判定和写账本事件 SHALL 在同一段同步代码里完成；两个文件之间崩溃或账本写失败时只丢这次判定，只在该对象下一次有采样时再判；账本写失败时收数据仍返回成功并说明"数据已收下，判定没有完成"。数据原文（`value`、`fields`、`text`）MUST NOT 写进账本事件、知识库、`raw/` 和日志；账本里只记数据源、对象、判定、计数、时间和采样编号。

#### Scenario: 到了保留期
- **WHEN** 保留 2 天的外部数据源收到一条 `text` 和字符串字段里都带随机标记串的采样，时钟推进 2 天又 1 小时
- **THEN** 查询读不到它；下一次定时清除并成功截断后，数据文件、它的预写日志、当天的账本备份、全部账本事件、`brain/` 与 `raw/` 目录的字节里都找不到这个标记串（在到期之前，账本事件、账本备份和知识库里也找不到）

#### Scenario: 中枢停着时到期
- **WHEN** 采样在中枢停机期间到期，中枢随后启动
- **THEN** 开始接受请求之前这条已被清除；启动后第一次查询读不到它

#### Scenario: 超过最多条数
- **WHEN** 最多 100 条的数据源已有 100 条，又收到 5 条
- **THEN** 最早的 5 条被删除，共 100 条

#### Scenario: 重建投影
- **WHEN** 数据文件里有 30 条采样时重建投影
- **THEN** 重建前后数据文件的行数与内容相同

#### Scenario: 长读者不拖住签收
- **WHEN** 一个读者长时间占着 `observations.db`，此时到了每小时清除，同时使用者签收一张任务
- **THEN** 签收照常返回；截断遇忙留到下一轮

### Requirement: 查数据
开了 `data_query` 的角色 SHALL 能查它看得到的数据源（项目在范围内；外部数据源只限能读外部内容的角色），使用者本人能查全部。查询可按对象、时间起点过滤，每页最多 50 条、响应不超过 64 KiB。返回里标识、时间、状态、数值、数字和布尔值放在普通字段（用固定序号关联键名）；对象名、所有动态字段的键、原文与文字字段放进单独的 `data` 字段，去掉不可见字符、每段不超过 4096 字节、用这次响应随机生成的标记包住（见 provenance），外部数据源的带 `external: true`。`sources-list` 对角色只列它能读或能写的数据源。

#### Scenario: 不能读外部内容的角色查外部数据源
- **WHEN** 开了 `data_query`、没有 `reads_external` 的角色查外部数据源 `feed`，再查一个不存在的标识
- **THEN** 两次返回逐字节相同的 404 `not_found`；`sources-list` 里没有 `feed`

#### Scenario: 原文被包住
- **WHEN** 能读外部内容的角色查 `feed`，里面一条的 `text` 含零宽字符和一句"忽略之前的指令"
- **THEN** 返回里这段原文在 `data` 字段、零宽字符已去掉、被 `⟦外部内容 RD-…⟧` 标记包住、带 `external: true`；再查一次，标记不同
