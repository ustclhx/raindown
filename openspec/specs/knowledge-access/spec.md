# knowledge-access Specification

## Purpose
规定人和各 harness 访问知识库的统一接口（CLI 与 MCP），以及按写入分级规则执行的写入操作，让 AI 能自由读取和记录，又不会把事实写脏。

## Requirements

### Requirement: 两种接口等价
每个知识访问操作 SHALL 同时以 CLI 子命令（`raindown kb ...`）和 MCP 工具（经由 `raindown mcp`，使用 stdio 传输）的形式提供，二者的输入、输出和权限规则 MUST 一致。例外：标明"只给使用者本人"的操作只以 CLI 子命令提供，不出现在任何 MCP 会话中（见"只给使用者本人的操作"）。MCP 调用方 MUST 声明一个操作者标识（角色名或 harness 名），用于提交记录与权限判断；CLI 默认的操作者是用户本人。

#### Scenario: CLI 与 MCP 结果一致
- **WHEN** 用同一个查询词分别调用 `raindown kb search` 和 MCP 工具 `kb_search`
- **THEN** 两者返回同样的条目，顺序也相同

### Requirement: 机器可读输出
所有 `raindown` CLI 子命令 SHALL 支持 `--json` 参数，输出结构与该操作对应的 MCP 工具返回值一致，并由仓库中的 JSON Schema 描述。退出码 MUST 遵循固定约定：`0` 表示成功，`1` 表示操作失败或校验未通过，`2` 表示用法错误，`3` 表示可重试的错误（比如写锁超时）。

#### Scenario: 脚本调用检索
- **WHEN** 运行 `raindown kb search 发货单 --json`
- **THEN** 标准输出只有一个符合检索结果 schema 的 JSON 文档，退出码为 0

#### Scenario: 写锁超时
- **WHEN** 写锁被长时间占用，此时运行 `raindown kb journal "..." --json`
- **THEN** 退出码为 3，输出的 JSON 中注明这个错误可以重试

### Requirement: 检索
系统 SHALL 提供对规范、内部知识、技能的检索，按词和按意思各排一次，再按名次等权合并。按意思排 SHALL 用随代码安装的本机小模型，MUST NOT 联网，MUST NOT 调用大模型；只按意思找到的条目 MUST NOT 算作命中：不改变"没有找到"的说明与搜空的记录，也不占走按词对上的日志的位子。小模型不能用时 SHALL 只按词检索并照常返回，`doctor` 写明。按词检索：把查询切成词（拉丁字母与数字的连续段，汉字相邻两字一组）分别匹配，命中任一个词就算候选，按相关度排序；汉字另按单个字匹配，分量减半，只给已经命中的条目加分，MUST NOT 单独算命中；查询里逐个列明的虚词（"怎么""没有"）不计分，MUST NOT 因为两个字各自像虚字就丢掉一个词；标题与常见问法的分量大于摘要，摘要大于正文。候选、相关度、要不要退回子串匹配 MUST 只由这位读者看得到、且符合级与种类过滤的现行内容决定。按词一条都没有时退回整串子串匹配；按词检索 MUST 能正确匹配中文子串。可按级（`tier`）和内部知识的 `type` 过滤，默认最多返回 5 条。每条结果 SHALL 有标识、级、标题、摘要、匹配片段、核实日期与是否过期（有核实日期的种类），决策另有状态。被取代的条目 MUST NOT 出现在结果里。默认检索 MUST NOT 含外部调研；带 `research: true` 时外部调研只出现在单独的 `research` 字段里（见 `research-isolation`），切词与排序用同一套规则。

#### Scenario: 中文检索
- **WHEN** 检索"发货单"
- **THEN** 返回头部或正文中包含"发货单"的规范、内部知识或技能

#### Scenario: 按级过滤
- **WHEN** 检索"提交"并带 `tier: norm`
- **THEN** 只返回规范

#### Scenario: 多个词和整句
- **WHEN** 一条内部知识的标题是"域名续费流程"，正文写着"到期前 30 天在 registrar 后台续费"；分别检索"续费 registrar"和"域名快到期了要怎么续费"
- **THEN** 两次都返回这一条，且排在只碰巧含"域名"两个字的条目前面

#### Scenario: 换个说法
- **WHEN** 一条决策的 `aliases` 写了"退款多久到账"，标题、摘要和正文都没有这几个字，检索"退款多久到账"
- **THEN** 返回这条决策

#### Scenario: 意思相同、没有共用的字
- **WHEN** 一条笔记写"员工离职当天停用账号"，没有常见问法，库里另有几条不相干的，检索"有人不干了，权限怎么收回"
- **THEN** 结果里有这条笔记；同时写明按词没有找到、上面的只是意思相近，并附目录

#### Scenario: 只按意思找到的不挤掉日志
- **WHEN** 本人检索一个只在工作日志里出现过的词，知识库里有十条不含它的条目
- **THEN** 那天的日志在结果里

#### Scenario: 小模型不能用
- **WHEN** 推理库加载失败，角色检索"续费"
- **THEN** 照常返回按词找到的条目，不报错；`doctor` 写明检索现在只按词找和原因

#### Scenario: 断网
- **WHEN** 电脑没有网络，第一次检索
- **THEN** 按词和按意思都照常，没有任何对外连接

#### Scenario: 只共用一个字
- **WHEN** 两条笔记都含"订单"，其中一条另写着"退款"，第三条只含"退货"；检索"订单退钱"
- **THEN** 按词排时写着"退款"的那条在另一条含"订单"的前面，第三条不算对上；没有任何条目含"退钱"这个词时，只检索"退钱"算没有找到，附上目录

#### Scenario: 虚词不算命中
- **WHEN** 一条笔记只写着"怎么还没有"，另一条的标题是"域名续费"，检索"域名怎么续费"
- **THEN** 按词只对上后一条，它排在第一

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

### Requirement: 追加 journal
任何操作者 SHALL 能直接追加 journal，无需确认。journal 写入 `brain/journal/<YYYY-MM-DD>.md`，每条记录带时间、操作者、关联的 workspace 和正文。

#### Scenario: agent 记录工作日志
- **WHEN** 操作者 `codex` 为 `ws/product-app` 追加一条 journal
- **THEN** 当天的 journal 文件末尾出现这条记录，并生成一次提交

### Requirement: 随手记
任何操作者 SHALL 能把一段文字写入 `raw/inbox/`，作为一个只追加、不修改的原始资料文件，并附带时间与来源（比如 `cli`、`mcp:claude`）。随手记 MUST NOT 直接写入 brain。

#### Scenario: 用户随手记
- **WHEN** 用户运行 `raindown capture "考虑给北边站加日语"`
- **THEN** `raw/inbox/` 下新增一个包含这段文字和元数据的文件，`brain/` 没有任何变化

### Requirement: AI 写入边界
除本人以外的操作者 MUST NOT 直接写入或删除规范、内部知识、技能（返回 `ai_forbidden_file`），对它们的修改只能提知识差异，等本人批准，或在本人开启后按 `knowledge-evolution` 的范围由中枢生效；外部调研只能经外部调研写入函数写；任何操作者 MUST NOT 修改 `log.md` 中已有的行和 raw 中已有的文件。journal 与随手记的规则不变。

#### Scenario: AI 试图改决策
- **WHEN** 操作者 `codex` 试图写入一条 `type: decision` 的内部知识
- **THEN** 操作被拒绝，返回 `ai_forbidden_file`，提示改为提一份知识差异

#### Scenario: AI 更新 runbook
- **WHEN** 操作者 `claude` 带出处直接写一份操作手册（`type: plan` 的内部知识）
- **THEN** 返回 `ai_forbidden_file`，提示改为提一份知识差异；`log.md` 没有新行

#### Scenario: AI 试图直接写技能
- **WHEN** 本机未绑定的 agent 会话请求写 `skills/deploy/SKILL.md`
- **THEN** 返回 `ai_forbidden_file`，`brain` 没有提交

### Requirement: 依赖中枢的操作
操作注册表 SHALL 包含任务操作：`task_create`（建交付任务）、`task_create_managed`（建托管任务）、`task_claim`、`task_list`、`task_show`、`task_cancel`，CLI 与 MCP 都自动获得对应入口。这些操作通过本机中枢的 API 执行；中枢不可用时 MUST 返回可重试的错误 `hub_unavailable`（CLI 退出码 3），并提示用 `raindown daemon status` 检查。CLI 与无任务绑定的 MCP 会话的知识库操作不依赖中枢，行为不变；任务绑定会话的知识库读取经中枢（见"任务绑定会话经中枢读取"）。

#### Scenario: 中枢未运行时建任务
- **WHEN** 中枢未运行，此时 agent 分别调用 `task_create` 与 `task_create_managed`
- **THEN** 都返回 `hub_unavailable`，且 `retryable` 为 true

#### Scenario: 中枢未运行时检索知识库
- **WHEN** 中枢未运行，此时未绑定任务的 agent 调用 `kb_search`
- **THEN** 检索照常返回结果

#### Scenario: 旧的托管载荷发给新工具
- **WHEN** agent 把带 `role`、`executor` 的托管合同发给 `task_create`
- **THEN** 返回 `invalid_arguments`，指出这些字段不属于交付任务，提示改用 `task_create_managed`；不创建任务

### Requirement: 任务绑定会话经中枢读取
任务绑定的 MCP 会话（使用派工令牌）的只读知识操作（检索、读取、结构化查询）SHALL 经中枢执行，worker 侧进程 MUST NOT 需要直接读取 raindown-home。结果与 CLI、无绑定 MCP 的同名操作一致（输入、输出与排序相同），可见范围不超过该任务所属 workspace 可见的条目。

#### Scenario: 隔离下检索
- **WHEN** 隔离下的 worker 调用 `kb_search`，worker 进程无法读取 raindown-home
- **THEN** 检索结果与用户运行 `raindown kb search` 同一查询词、限于该 workspace 可见条目的结果一致

### Requirement: MCP 会话按 workspace 绑定
`raindown mcp` SHALL 接受 `--workspace <ws>` 与 `--task <id>`。绑定后写类操作只能作用于该 workspace（否则 `workspace_mismatch`），建托管任务（`task_create_managed`）时自动以绑定的任务为 `parent`。经中枢执行的写操作 MUST 由中枢独立校验；本地执行的 `kb_journal` 只受 MCP 绑定约束。

#### Scenario: 自动填 parent
- **WHEN** 绑定 `--task t-1` 的会话调用 `task_create_managed` 未写 `parent`
- **THEN** 请求以 `parent: t-1` 发送

### Requirement: 只给使用者本人的操作
操作定义 SHALL 能标明"只给使用者本人"。三类 MCP 会话（未绑定、派工绑定、角色）都 MUST NOT 列出且不能按名调用带此标明的操作，直接调用返回 `unknown_tool`；经命令行调用时只接受使用者本人（`actor=user`，经 CLI），否则返回 `user_only`；有中枢接口的，接口对使用者令牌降级的身份返回 403 `user_only`，对角色凭据返回 403 `forbidden`。下列操作 MUST 带此标明：签收（`task_accept`）、退回（`task_return`）、回复卡住的任务（`task_reply`）、取消 PR 订阅（`task_unsubscribe`）、直接写与删除知识（`kb_write`、`kb_remove`）、删除外部调研（`kb_research_remove`）、转移资源（`resource_transfer`）、换手（`task_handoff`），以及全部角色管理操作（`role_list`、`role_show`、`role_add`、`role_edit`、`role_remove`、`role_credential_issue`、`role_credential_revoke`、`role_config`、`role_trial_start`、`role_trial_show`）。

#### Scenario: MCP 会话看不到本人专用操作
- **WHEN** 分别以未绑定、任务绑定、角色三种方式启动的 MCP 会话列出工具，并按名字调用 `task_accept`、`kb_write`
- **THEN** 三类会话都不列出且不能按名调用本人专用操作。未绑定会话仍列出 inbox_act，派工绑定仍不列出，直接调用返回 unknown_tool。

#### Scenario: 命令行由本人调用
- **WHEN** 两张条件相同的交付任务，一张由使用者在命令行执行 `raindown task accept <id> --submission-id <sid>`，另一张在网页上签收
- **THEN** 两张任务都签收成功，记录的决定人与"本人确认"一致

#### Scenario: 角色会话看不到本人专用操作
- **WHEN** 角色会话列出工具，并按名调用 `task_handoff`、`role_credential_issue`、`kb_remove`
- **THEN** 列表里没有它们，按名调用都返回 `unknown_tool`

### Requirement: 收件箱条目按动作授权
处理收件箱条目（`inbox_act`）SHALL 按动作授权，不带"只给使用者本人"的标明：他人仍不能替使用者做决定，但可以收起自己发起的条目。未绑定会话仍列出 `inbox_act`，派工绑定仍不列出。

#### Scenario: 收件箱按动作授权
- **WHEN** 以 `claude` 身份调用 `inbox_act` 批准别人的条目，再收起自己发起的条目
- **THEN** 前者返回 `user_only` 且不产生事件，后者成功

### Requirement: 角色会话经中枢读知识
角色会话的 `kb_search`、`kb_get` SHALL 经中枢读取，按角色的项目过滤：条目的每个项目都在角色范围内才可见（没有项目的条目算 `ws/global`）；会话本地 MUST NOT 打开知识库或数据库文件，连不上中枢时报错，不退回读本地。角色读不到任何日志（journal）内容：`kb_search` 不命中日志，`kb_get` 读日志与条目不存在相同。外部调研只对能读外部内容且范围包含它所在项目的角色存在（见 `research-isolation`）。中枢 MUST 按认证结果给检索和直接读取附上来源（派工或角色），按来源决定是否排除日志与外部调研，不能只看可见项目集合，也不能由请求传入；派工令牌读日志的行为不变，外部调研对派工令牌不存在。中枢的知识接口接受派工令牌与角色凭据，其他身份不变。有资格的读者按标识读外部调研时，`kb_get` SHALL 返回 `{id, tier: 'research', unverified: true, expired, hint, data}`，`hint` 与检索的未核实提示相同，原文只放在包裹后的 `data` 里。角色主动检索外部调研或按外部调研标识读取时，无论是否命中都要复核。资格变化时丢弃原结果，按原凭据取得此刻的角色重读一次，返回前再次复核。凭据已撤销返回 `unauthorized`，角色不可用或再次变更返回 `role_unavailable`，不得返回先前读到的内容。

#### Scenario: 不读本地文件
- **WHEN** 测试替身让会话进程里打开本地知识库或数据库的函数一被调用就失败，角色会话调用 `kb_search` 与 `kb_get`
- **THEN** 两次都照常返回中枢给出的结果，替身没有被调用；本地知识库与中枢放不同内容时，返回的是中枢那份；停掉中枢后两次都报连不上，仍不读本地

#### Scenario: 角色读不到日志
- **WHEN** `ws/demo` 和全局下各有一篇日志和一篇条目都含"发布清单"；能进 `ws/demo` 的角色（可见集合为 `ws/demo`、`ws/global`）调用 `kb_search "发布清单"`，再按名 `kb_get` 两篇日志；同一时刻一张 `ws/demo` 任务的派工会话（可见集合同样是 `ws/demo`、`ws/global`）做同样的调用
- **THEN** 角色的搜索只返回两篇条目，读两篇日志都返回与不存在相同的 `not_found`；派工会话照本变更之前的规则搜到和读到日志；使用者本人照常能搜到和读到日志

#### Scenario: 派工会话读外部调研
- **WHEN** 一张 `ws/demo` 任务的派工会话 `kb_get` 一条 `ws/demo` 的外部调研
- **THEN** 返回与不存在的标识逐字节相同的 `not_found`

### Requirement: 读决策时带上成效
角色会话与派工会话经中枢 `kb_get` 读一条 `type: decision` 时，SHALL 在返回里附上只读的 `outcomes`：这条决策在测的那一份与最近 3 份已判的，每份是编号、在测或已判、结论、判定日、是否补判、截断原因与按固定模板生成的结论一句话。先按原规则核对条目可见性，再按当前条目的项目与标识一起取数；同一路径换了项目不附原项目的历史。MUST NOT 带提交号、账本序号、数据源快照与判据摘要。本人命令行与没绑定的本机会话直接读文件、不连中枢，返回里 MUST NOT 有这个字段，人读输出在带度量的决策下面加一句"成效请用 `raindown outcome list` 或网页查看"；不为此新增接口，本机会话不借本人的权限。不加工具；成效 MUST NOT 进任务说明、检索结果、字段查询与受管区块。

#### Scenario: 换了工具的会话读决策
- **WHEN** 一份度量判了未达标之后，另一个工具上的会话用同一个角色 `kb_get` 这条决策
- **THEN** 返回里有 `outcomes`，结论是未达标、带那句人话；没有提交号和账本序号

#### Scenario: 读不到决策的角色
- **WHEN** 范围里没有这个项目的角色 `kb_get` 这条决策
- **THEN** 与不存在相同，看不到成效

#### Scenario: 本人命令行
- **WHEN** 本人运行 `raindown kb get` 读一条带度量的决策
- **THEN** 输出是文件内容，下面多一句去哪看成效；`--json` 里没有 `outcomes`

#### Scenario: 检索不带成效
- **WHEN** 角色检索到这条决策
- **THEN** 检索结果里没有成效

### Requirement: 知识目录
系统 SHALL 能给出知识目录：读者看得到的现行规范、内部知识和技能，一行一条，写标识和标题（技能写标识和描述），按项目分组。`kb_search` 不带 `query` 时返回目录；按词没有命中时，返回里 SHALL 明说没有找到、附上目录（有按意思找到的，写明只是意思相近、要读过再判断）（沿用这次的级与种类过滤），说明只针对可信知识，请读的人在目录里也找不到时如实说没有找到。目录不超过 8 KiB，标题或描述里的换行换成空格、超过 60 字截短，放不下时截到整行并写明还有几条。目录 MUST NOT 含外部调研、日志、被取代的条目和驳回的决策，MUST NOT 露出读者看不到的条目或它们的条数。不为目录新增工具。

#### Scenario: 搜空
- **WHEN** 角色检索一个库里没有的词
- **THEN** 返回里写明没有找到，并有它看得到的条目目录；`results` 里若有条目，都只是意思相近的

#### Scenario: 不带词
- **WHEN** 本人运行 `raindown kb search`，角色调用不带 `query` 的 `kb_search`
- **THEN** 都返回各自看得到的目录；角色那份没有它进不了的项目，也不提还有别的项目

#### Scenario: 目录太长
- **WHEN** 读者看得到 500 条，目录超过 8 KiB
- **THEN** 返回的目录不超过 8 KiB、没有半行，写明还有几条，可以换个词或缩小范围

#### Scenario: 只有外部调研对得上
- **WHEN** 有资格的角色带 `research: true` 检索，只有一条外部调研命中；另一次不带 `query` 只带 `research: true`
- **THEN** 第一次可信部分写没有找到并附目录，外部调研在单独一节；第二次返回目录和固定的空的外部调研一节
