# knowledge-patrol Specification

## Purpose

不用模型、由程序检查知识库里要整理的地方（格式、篇幅、链接、出处、核实日期、无人链接、过期调研），给出怎么改；新出现的问题只提醒一次，平静的日子不打扰。

## Requirements

### Requirement: 程序巡检知识库
系统 SHALL 有一个纯函数巡检：输入一份 `brain` 文件快照（工作区或某个提交，分开构造）、`raw/` 里存在的路径集合、交付约定名、检查器、策略动作、当前日期与过期天数（缺省 90），输出按类、标识、目标稳定排序的问题列表 `{kind, id, target?, key}`。每个条目只报最优先的一类：格式错误 `invalid` > 旧格式文件 `legacy` > 规范超长 `norm_too_long` > 断链 `broken_link` > 没出处 `no_source` > 过期 `stale` > 孤页 `orphan` > 外部调研过保质期 `research_expired`。巡检不读外部调研的正文。不用模型。每一类 MUST 有一份"该报"样例和一份"合法不误报"样例的测试。先按路径识别旧格式，旧文件不解析。非笔记缺 sources 或为空报 invalid；结构正确、仅违反至少一项非外部出处这条规则时，正常写入仍拒绝，巡检按专门的 no_source 分类，不再报 invalid。巡检不按外部出处的存在性报断链。笔记不要求出处。过期只看项目说明、计划和资源：核实日期为空或早于过期天数就报；决策是当时的记录，不谈过期。组合超限按排序后首个放不下的规范标识归因，每个超限组合报一次，target 是该组合；同一条目的同类问题按 target 去重。外部调研只输入标识与到期日，不把标题、正文等解析错误加入可信问题列表。

#### Scenario: 五类问题都能发现
- **WHEN** 快照里分别只有：一个指向 `internal/nope` 的链接、一条没被任何条目链接的 `plan`（有入口链接的项目说明照常存在）、一条出处只有外部调研的 `resource`（手改）、一条 `verified_on` 为空的 `resource`、一组合计超过 3072 字节的全局规范（手改）；每个样本除这一处外都合法
- **THEN** 巡检分别报 `broken_link`、`orphan`、`no_source`、`stale`、`norm_too_long` 各一条，没有别的问题

#### Scenario: 合法的不误报
- **WHEN** 快照里只有：一条链接到全部其他条目的项目说明、代码块里的 `[[x]]`、`sources: ["用户确认（2026-12-01）"]` 的资源、30 天前核实的资源、合计 3071 字节的规范、没有 `sources` 的 `note`
- **THEN** 巡检输出为空

#### Scenario: 格式错误单独报
- **WHEN** 一条资源缺 `summary` 且 `verified_on` 为空
- **THEN** 只报 `invalid` 一条

### Requirement: 在哪看巡检结果
巡检结果 SHALL 在网页知识页"需要整理"（`/ui/knowledge/patrol`，按类分组，每条链到条目页，外部调研只写标识）与 `raindown kb validate` 看到。`kb validate` 对工作区运行，另报"有未提交的改动"；有 `invalid` 时退出码 1，其余只列出、退出码 0。旧格式文件另由 `raindown doctor` 警告。

#### Scenario: 命令行巡检
- **WHEN** 工作区里有一条断链和一条格式错误
- **THEN** `raindown kb validate --json` 两条都列出，退出码 1；修好格式错误后退出码 0，断链仍列出

### Requirement: 日报的知识一节
日报生成时 SHALL 对 `brain` 当前提交跑一遍巡检，`report.daily` 加可选段 `knowledge: {counts, keys, truncated, new}`：`counts` 是每类的条数；`keys` 是需要提醒的类（`invalid`、`norm_too_long`、`broken_link`、`no_source`、`stale`）按稳定顺序的 key，最多 500 个，`truncated` 表示没列全；`new` 是这次有、此前最近一份含知识一节的日报没有的（最多 50 条）。任一份没列全时 MUST NOT 判断新增或因此提醒。只有本份没列全时写"知识库问题超过 500 条，没列全，请到知识页看"。从未有过知识一节时全部算已知。提交仅指 `brain`，原件路径、项目与登记表按巡检当时状态核对。`legacy`、`orphan`、`research_expired` 只计数、不提醒。知识一节 MUST NOT 含外部调研的标题、摘要或正文。不新增定时器、收件箱条目种类或另一份报告。

#### Scenario: 真正无问题的一天
- **WHEN** 昨天数据源都正常、没有任务、知识库没有任何问题
- **THEN** 有一份日报，知识一节计数全为 0，收件箱没有新条目

#### Scenario: 只有旧问题的一天
- **WHEN** 知识库有一条在前一天日报里出现过的断链，没有别的变化
- **THEN** 日报的知识一节列出这条断链的计数，收件箱没有新条目

#### Scenario: 新出现的问题提醒一次
- **WHEN** 今天的日报比此前最近一份含知识一节的日报多一条 `no_source`
- **THEN** 日报进收件箱，要看一眼的理由里有"知识库有新问题"；第二天它仍存在但没有别的新问题时，日报不进收件箱

#### Scenario: 升级当天不提醒
- **WHEN** 此前从未有过 `knowledge` 段，今天的巡检有 30 条问题，其中有旧格式文件
- **THEN** `new` 为空，知识部分不让日报进收件箱；`doctor` 有旧格式文件的警告

#### Scenario: 问题太多
- **WHEN** 今天需提醒的问题有 600 条
- **THEN** `truncated` 为真，日报写"没列全"，不判断新增，知识部分不让日报进收件箱

### Requirement: 整理知识是配置不是代码
整理知识 SHALL 由一个普通自动化角色加一条定时规则完成：角色只有 `kb_propose` 能力，规则每周开一张只读任务，任务目标写明用 `kb_search`、`kb_get` 看知识并结合可见的已签收任务取材；产出只能是待本人批准的知识差异。系统 MUST NOT 为它写专门代码。文档与演示环境 SHALL 带一份能跑通的样例。

#### Scenario: 样例跑通
- **WHEN** 在演示环境里触发整理员的规则一次，再以整理员的凭据提一份差异
- **THEN** 开出一张只读的 `ws/demo` 任务；整理员会话的工具是六个加 `kb_propose`；差异在建议页待批，`brain` 没有变化

#### Scenario: 中间缺少知识统计
- **WHEN** 第一份没有断链，第二份读不到知识库，第三份有一条断链
- **THEN** 第二份照常生成但省略知识一节，第三份与第一份比较并提醒一次

#### Scenario: 只有上次没列全
- **WHEN** 上次统计没列全，这次只剩三条
- **THEN** 只显示这次的计数，不写没列全，不判新增，不因此提醒
