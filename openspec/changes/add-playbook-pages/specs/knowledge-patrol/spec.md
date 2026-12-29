## ADDED Requirements

### Requirement: 巡检做法和规范的核法
巡检 SHALL 另报两类：`playbook_broken` 报"怎么跑"写法不对、必读页不存在或已被取代、由程序核的规范要的字段没列为必填，target 写是哪一处；`norm_unmarked` 报没有 `check` 的规范。两类都 MUST 写明怎么改。

#### Scenario: 做法的必读页被取代
- **WHEN** 做法 `skills/weekly-report` 的必读页 `internal/report-terms` 写了 `superseded_by: internal/report-terms-2`
- **THEN** 巡检对 `skills/weekly-report` 报 `playbook_broken`，写明把必读页换成新的那一页；`internal/report-terms` 自己没有问题

#### Scenario: 规范没写怎么核
- **WHEN** 快照里有一条升级前写的规范和一条写了 `check: remind` 的
- **THEN** 只有前者报 `norm_unmarked`

## MODIFIED Requirements

### Requirement: 程序巡检知识库
系统 SHALL 有一个纯函数巡检：输入一份 `brain` 文件快照（工作区或某个提交，分开构造）、`raw/` 里存在的路径集合、交付约定名、检查器、当前日期与过期天数（缺省 90），输出按类、标识、目标稳定排序的问题列表 `{kind, id, target?, key}`。每个条目只报最优先的一类：格式错误 `invalid` > 旧格式文件 `legacy` > 规范超长 `norm_too_long` > 做法不能用 `playbook_broken` > 断链 `broken_link` > 没出处 `no_source` > 过期 `stale` > 规范没写怎么核 `norm_unmarked` > 孤页 `orphan` > 外部调研过保质期 `research_expired`。不用模型。每一类 MUST 有一份"该报"样例和一份"合法不误报"样例的测试。先按路径识别旧格式，旧文件不解析。非笔记缺 sources 或为空报 invalid；只缺非外部出处时报 no_source，不报 invalid。巡检不按外部出处的存在性报断链。做法的必读页不算孤页。笔记不要求出处。过期只看项目说明、计划和资源：核实日期为空或早于过期天数就报；决策是当时的记录，不谈过期。被取代的条目不报 `stale` 与 `orphan`；`superseded_by` 指向不存在或另一个项目的条目、或绕成一圈时报 `broken_link`。组合超限按排序后首个放不下的规范标识归因，每个超限组合报一次，target 是该组合；同一条目的同类问题按 target 去重。外部调研只输入标识与到期日。

#### Scenario: 五类问题都能发现
- **WHEN** 快照里分别只有：一个指向 `internal/nope` 的链接、一条没被任何条目链接的 `plan`（有入口链接的项目说明照常存在）、一条出处只有外部调研的 `resource`（手改）、一条 `verified_on` 为空的 `resource`、一组合计超过 3072 字节的全局规范（手改）；每个样本除这一处外都合法
- **THEN** 巡检分别报 `broken_link`、`orphan`、`no_source`、`stale`、`norm_too_long` 各一条，没有别的问题

#### Scenario: 合法的不误报
- **WHEN** 快照里只有：一条链接到全部其他条目的项目说明、代码块里的 `[[x]]`、`sources: ["用户确认（2026-12-01）"]` 的资源、30 天前核实的资源、合计 3071 字节的规范、没有 `sources` 的 `note`
- **THEN** 巡检输出为空

#### Scenario: 格式错误单独报
- **WHEN** 一条资源缺 `summary` 且 `verified_on` 为空
- **THEN** 只报 `invalid` 一条

#### Scenario: 被取代的条目
- **WHEN** 快照里有一条核实日期为空、没人链接、写了合法 `superseded_by` 的计划，另一条手改成指向不存在条目的笔记
- **THEN** 前者没有问题，后者报 `broken_link`
