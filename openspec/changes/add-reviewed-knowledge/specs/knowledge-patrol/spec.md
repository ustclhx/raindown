## ADDED Requirements

### Requirement: 程序巡检知识库
系统 SHALL 有一个纯函数巡检：输入一份 `brain` 文件快照（路径、头部、正文、可执行位）与登记表（交付约定名、检查器、策略动作、当前日期、过期天数缺省 90），输出问题列表 `{kind, id, target?, key}`，`key` 是 sha256(类、标识、目标) 的前 12 位十六进制。不用模型。问题分类与判定：
- `broken_link`：正文链接、`sources` 里的条目标识或 `raw/` 路径、`enforced_by`、`deliverables` 指向不存在的东西（代码块里的不算；网址和"用户确认（日期）"不算）；
- `orphan`：内部知识里没有任何可信条目链接它的条目（`type: project`、规范、技能不算）；
- `no_source`：要求出处的内部知识 `sources` 为空；
- `stale`：要求核实的内部知识 `verified_on` 为空或早于过期天数；
- `norm_too_long`：规范正文超过 800 字节，或某个"项目 × 交付约定"组合合计超过 2048 字节；
- `invalid`：格式错误；
- `legacy`：旧格式文件；
- `research_expired`：过了保质期的外部调研。
每一类 MUST 有一份"该报"样例和一份"合法不误报"样例的测试。

#### Scenario: 五类问题都能发现
- **WHEN** 快照里分别有一个 `[[internal/nope]]` 链接、一条没被任何条目链接的 `plan`、一条 `sources: []` 的 `resource`、一条 `verified_on` 是 120 天前的 `resource`、一条正文 900 字节的规范
- **THEN** 巡检分别报 `broken_link`、`orphan`、`no_source`、`stale`、`norm_too_long` 各一条

#### Scenario: 合法的不误报
- **WHEN** 快照里只有：代码块里的 `[[x]]`、`type: project` 的项目说明、`sources: ["用户确认（2026-12-01）"]` 的资源、30 天前核实的资源、正文 799 字节且组合合计 2047 字节的规范、没有 `sources` 的 `note`
- **THEN** 巡检输出为空

### Requirement: 在哪看巡检结果
巡检结果 SHALL 在网页知识页"需要整理"（`/ui/knowledge/patrol`，按类分组，每条链到条目页，外部调研只写标识）与 `raindown kb validate` 看到。`kb validate` 对工作区运行，另报"有未提交的改动"；有 `invalid` 时退出码 1，其余只列出、退出码 0。

#### Scenario: 命令行巡检
- **WHEN** 工作区里有一条断链和一条格式错误
- **THEN** `raindown kb validate --json` 两条都列出，退出码 1；修好格式错误后退出码 0，断链仍列出

### Requirement: 日报的知识一节
日报生成时 SHALL 对 `brain` 当前提交跑一遍巡检，`report.daily` 加可选段 `knowledge: {counts, keys, keys_truncated, new, new_total}`：`counts` 是每类的条数；`keys` 是需要提醒的类（`broken_link`、`no_source`、`stale`、`norm_too_long`、`invalid`、`legacy`）的全部 key，最多 500 个；`new` 是这次 `keys` 里有、上一份日报 `keys` 里没有的（最多 50 条，`new_total` 是总数）。上一份日报没有 `knowledge` 段时全部算已知。`orphan` 与 `research_expired` 只计数、不提醒。知识一节 MUST NOT 含外部调研的标题、摘要或正文。不新增定时器、收件箱条目种类或另一份报告。

#### Scenario: 全部正常的一天零提醒
- **WHEN** 昨天数据源都正常、没有任务、知识库没有新问题（有一条已在前一天日报里出现过的断链）
- **THEN** 有一份日报，知识一节列出这条断链，收件箱没有新条目

#### Scenario: 新出现的问题提醒一次
- **WHEN** 今天的日报比上一份多一条 `no_source`
- **THEN** 日报进收件箱，要看一眼的理由里有"知识库有新问题"；第二天它仍存在但没有别的新问题时，日报不进收件箱

#### Scenario: 升级当天不轰炸
- **WHEN** 上一份日报没有 `knowledge` 段，今天的巡检有 30 条问题
- **THEN** `new_total` 为 0，知识部分不让日报进收件箱

### Requirement: 整理知识是配置不是代码
整理知识（收录、找矛盾、提炼）SHALL 由一个普通自动化角色加一条定时规则完成：角色只有 `kb_propose` 能力，规则每周开一张只读任务，任务目标写明看"需要整理"与最近通过验收的任务；产出只能是待本人批准的知识差异。系统 MUST NOT 为它写专门代码。文档与演示环境 SHALL 带一份能跑通的样例。

#### Scenario: 样例跑通
- **WHEN** 在演示环境里触发整理员的规则一次
- **THEN** 开出一张只读的 `ws/demo` 任务；整理员会话的工具是六个加 `kb_propose`；它提的差异在建议页待批，`brain` 没有变化
