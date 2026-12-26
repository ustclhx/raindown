# knowledge-access Delta

## MODIFIED Requirements

### Requirement: 检索
系统 SHALL 提供对规范、内部知识、技能的全文检索：把查询切成词（拉丁字母与数字的连续段，汉字相邻两字一组）分别匹配，命中任一个词就算候选，按相关度排序；汉字另按单个字匹配，分量减半，只给已经命中的条目加分，MUST NOT 单独算命中；查询里逐个列明的虚词（"怎么""没有"）不计分，MUST NOT 因为两个字各自像虚字就丢掉一个词；标题与常见问法的分量大于摘要，摘要大于正文。候选、相关度、要不要退回子串匹配 MUST 只由这位读者看得到、且符合级与种类过滤的现行内容决定。按词一条都没有时退回整串子串匹配；检索 MUST 能正确匹配中文子串。可按级（`tier`）和内部知识的 `type` 过滤，默认最多返回 5 条。每条结果 SHALL 有标识、级、标题、摘要、匹配片段、核实日期与是否过期（有核实日期的种类），决策另有状态。被取代的条目 MUST NOT 出现在结果里。默认检索 MUST NOT 含外部调研；带 `research: true` 时外部调研只出现在单独的 `research` 字段里（见 `research-isolation`），切词与排序用同一套规则。

#### Scenario: 中文检索
- **WHEN** 检索"干支日"
- **THEN** 返回头部或正文中包含"干支日"的规范、内部知识或技能

#### Scenario: 按级过滤
- **WHEN** 检索"提交"并带 `tier: norm`
- **THEN** 只返回规范

#### Scenario: 多个词和整句
- **WHEN** 一条内部知识的标题是"域名续费流程"，正文写着"到期前 30 天在 registrar 后台续费"；分别检索"续费 registrar"和"域名快到期了要怎么续费"
- **THEN** 两次都返回这一条，且排在只碰巧含"域名"两个字的条目前面

#### Scenario: 换个说法
- **WHEN** 一条决策的 `aliases` 写了"退款多久到账"，标题、摘要和正文都没有这几个字，检索"退款多久到账"
- **THEN** 返回这条决策

#### Scenario: 只共用一个字
- **WHEN** 两条笔记都含"订单"，其中一条另写着"退款"，第三条只含"退货"；检索"订单退钱"
- **THEN** 写着"退款"的那条排在另一条含"订单"的前面，第三条不返回；没有任何条目含"退钱"这个词时，只检索"退钱"算没有找到，返回目录

#### Scenario: 虚词不算命中
- **WHEN** 一条笔记只写着"怎么还没有"，另一条的标题是"域名续费"，检索"域名怎么续费"
- **THEN** 只返回后一条

#### Scenario: 由虚字组成的实词
- **WHEN** 库里有标题是"被叫""可可""规则"的三条，分别检索"被叫 是谁"和"可可 规则"
- **THEN** 第一次返回"被叫"，第二次同时返回"可可"和"规则"

#### Scenario: 半个英文单词
- **WHEN** 正文里有 `kumichecker`，检索"kumi"，没有任何条目含独立的词 kumi
- **THEN** 返回这一条

#### Scenario: 看不到的内容不影响顺序
- **WHEN** 只能进 `ws/demo` 的角色检索同一个词两次，中间 `ws/other` 新增了 50 条含这个词的条目
- **THEN** 两次返回的条目、顺序、分数、提示和目录逐字节相同；`ws/other` 新增一条含独立的词 kumi 的条目后，角色检索"kumi"仍返回 `ws/demo` 里含 `kumichecker` 的那条

#### Scenario: 过期的标出来
- **WHEN** 检索命中一条 `verified_on` 早于 90 天的资源
- **THEN** 结果里有它的核实日期，`stale` 为 true；`kb_get` 读它也带 `stale: true`

### Requirement: 读取与结构化查询
系统 SHALL 支持按标识读取完整条目（`kb_get`，可带 `task` 读这张任务固定的技能版本），以及按头部字段过滤规范、内部知识和技能，例如 `type=resource workspace=ws/demo`。字段查询 MUST NOT 返回外部调研；被取代的条目照样返回并标 `superseded: true`，不能按 `superseded_by` 查询。

#### Scenario: 按字段查询
- **WHEN** 查询 `type=resource resource_kind=domain workspace=ws/demo`
- **THEN** 返回 `ws/demo` 的全部域名资源

### Requirement: Workspace 简报
系统 SHALL 为指定的 workspace 输出一份简报，内容包括：workspace 描述、内部知识里 `type: project` 的项目说明摘要、该项目的资源（`type: resource`）列表、最近 N 条相关 journal、巡检报为 `stale` 的条目，本 workspace 的近期决策（`type: decision`），以及该项目其余现行知识（计划、笔记、技能）的目录。被取代的条目 MUST NOT 出现在简报里。简报 MUST NOT 读外部调研，MUST NOT 请求中枢。输出长度 MUST 受一个可配置的字符预算限制：各节分享预算，放不下的节在行边界截断并标注；额度不足以保留一节的标题与少量内容时，从最低优先级的节开始整节省略，并在末尾注明省略了什么。

#### Scenario: 预算截断
- **WHEN** 以较小的预算请求 `ws/demo` 的简报
- **THEN** 输出不超过该预算，被截断的节带截断标注，整节省略的部分在末尾注明

#### Scenario: 长 journal 不挤掉其他节
- **WHEN** 最近 journal 远超预算，同时有近期决策
- **THEN** 两节都保留标题，各自截断

#### Scenario: 不含外部调研
- **WHEN** `ws/demo` 有一条外部调研，本人请求 `ws/demo` 的简报
- **THEN** 简报里没有它的标识、标题或正文

#### Scenario: 简报里有笔记和计划
- **WHEN** `ws/demo` 有一条笔记、一条计划和一条已被取代的笔记，请求 `ws/demo` 的简报
- **THEN** 目录一节列出前两条的标识和标题，没有被取代的那条

## ADDED Requirements

### Requirement: 知识目录
系统 SHALL 能给出知识目录：读者看得到的现行规范、内部知识和技能，一行一条，写标识和标题（技能写标识和描述），按项目分组。`kb_search` 不带 `query` 时返回目录；检索没有命中时，返回里 SHALL 明说没有找到、附上目录（沿用这次的级与种类过滤），说明只针对可信知识，请读的人在目录里也找不到时如实说没有找到。目录不超过 8 KiB，标题或描述里的换行换成空格、超过 60 字截短，放不下时截到整行并写明还有几条。目录 MUST NOT 含外部调研、日志、被取代的条目和驳回的决策，MUST NOT 露出读者看不到的条目或它们的条数。不为目录新增工具。

#### Scenario: 搜空
- **WHEN** 角色检索一个库里没有的词
- **THEN** `results` 是空的，返回里写明没有找到，并有它看得到的条目目录

#### Scenario: 不带词
- **WHEN** 本人运行 `raindown kb search`，角色调用不带 `query` 的 `kb_search`
- **THEN** 都返回各自看得到的目录；角色那份没有它进不了的项目，也不提还有别的项目

#### Scenario: 目录太长
- **WHEN** 读者看得到 500 条，目录超过 8 KiB
- **THEN** 返回的目录不超过 8 KiB、没有半行，写明还有几条，可以换个词或缩小范围

#### Scenario: 只有外部调研对得上
- **WHEN** 有资格的角色带 `research: true` 检索，只有一条外部调研命中；另一次不带 `query` 只带 `research: true`
- **THEN** 第一次可信部分写没有找到并附目录，外部调研在单独一节；第二次返回目录和固定的空的外部调研一节
