# role-session Specification

## Purpose

规定本机 agent 工具以某个角色接入时的 MCP 会话：凭据从哪来、缺了怎么办、给哪些工具、领到的任务说明有多大，使接单的 agent 只学六个工具、拿到的说明不超过 8 KB，且缺凭据时绝不变成使用者本人。

## Requirements

### Requirement: 角色会话的启动
`raindown mcp --role <标识>` SHALL 启动一个角色会话，身份为 `role:<标识>`。只有命令行上显式给出的 `--actor`、`--workspace`、`--task` 与 `--role` 同时出现 MUST 是用法错误（退出码 2）；从环境继承来的身份、派工变量（含 `FLOW_*` 同名）在角色会话里 MUST 被忽略，不得让启动失败。会话种类只由启动参数决定：带 `--role` 为角色会话；否则设置了派工令牌文件为派工会话；其余为未绑定会话，可以用 `--workspace` 把写操作限在一个项目。凭据缺失、无效或中枢不可达时，角色会话 MUST 照常启动，在每次工具调用里返回具体原因；缺凭据先于中枢离线报告。

#### Scenario: 参数冲突
- **WHEN** 执行 `raindown mcp --role helper --actor claude`
- **THEN** 进程以退出码 2 结束，说明 `--role` 不能和 `--actor` 一起用

#### Scenario: 继承了身份变量
- **WHEN** 外层环境设了 `RAINDOWN_ACTOR=claude`、`RAINDOWN_WORKSPACE` 和派工令牌文件变量，执行 `raindown mcp --role helper`
- **THEN** 会话正常启动为角色会话，调用时身份是 `role:helper`，没有派工核定的请求

#### Scenario: 中枢没开
- **WHEN** 中枢未运行时启动配置了有效凭据文件的角色会话并调用 `task_list`
- **THEN** 会话正常启动并列出六个工具，调用返回 `hub_unavailable`；凭据文件变量没设时同样启动，调用返回 `credential_missing`

### Requirement: 凭据只来自指定文件，缺了不退回
角色会话 SHALL 只从环境变量 `RAINDOWN_HUB_TOKEN_FILE` 指向的文件读取凭据，每次调用现读、不缓存；MUST NOT 读取 `RAINDOWN_HUB_TOKEN`、`FLOW_HUB_TOKEN_FILE`、派工令牌文件或使用者令牌文件 `state/hub.token`，也 MUST NOT 使用 `RAINDOWN_HUB_URL`，中枢地址只取数据目录的 `config/hub.yaml`。变量未设置、文件不存在、为空、读不出，或内容不是角色凭据（例如误指到使用者令牌或派工令牌文件）时，每次工具调用（含知识读取）MUST 在本地返回 `credential_missing`，说明不会改用使用者本人的权限、应如何补上；文件内容 MUST NOT 发给中枢，中枢收不到任何请求，本地知识索引也不打开。每个请求 SHALL 带上预期角色头（会话的角色标识），并且 MUST NOT 带声明身份的头；凭据属于别的角色时中枢返回 403 `role_mismatch`。

#### Scenario: 什么凭据都没配
- **WHEN** 数据目录里有有效的使用者令牌文件，外层环境设了 `RAINDOWN_HUB_TOKEN`、`FLOW_HUB_TOKEN_FILE` 和派工令牌文件变量，以真实子进程启动的角色会话不设 `RAINDOWN_HUB_TOKEN_FILE`，依次调用六个工具
- **THEN** 六次调用都返回 `credential_missing`；在中枢接收请求处的计数器（先用同一条链路证明它能数到成功请求）这段时间计数为零；本地知识索引没有被打开；账本不新增事件

#### Scenario: 误指到使用者令牌
- **WHEN** `RAINDOWN_HUB_TOKEN_FILE` 分别指向 `state/hub.token` 和一份派工令牌文件
- **THEN** 两种情况下调用都返回 `credential_missing`，请求计数器为零

#### Scenario: 换成别的角色的凭据文件
- **WHEN** `helper` 的会话运行中，把 `RAINDOWN_HUB_TOKEN_FILE` 指向的文件内容换成角色 `bot` 的凭据
- **THEN** 下一次调用返回 403 `role_mismatch`（不是 `actor_mismatch`），不按 `bot` 的权限执行；测试抓到的实际请求头只有预期角色头 `helper`，没有声明身份的头

#### Scenario: 预期角色头配错凭据
- **WHEN** 直接用使用者令牌或普通绑定令牌请求任务列表并带预期角色头 `helper`；另用 `helper` 的角色凭据直接请求并声明 `X-Raindown-Actor: claude`
- **THEN** 前两次返回 403 `role_mismatch`；第三次返回 403 `actor_mismatch`

#### Scenario: 继承了失效的派工凭据
- **WHEN** 外层环境设置了指向不存在文件的 `RAINDOWN_LEASE_TOKEN_FILE` 与 `FLOW_LEASE_TOKEN_FILE`，角色会话配置了有效的凭据文件
- **THEN** 会话正常启动，`task_list` 用角色凭据成功返回，没有触发派工绑定核对

#### Scenario: 凭据文件为空
- **WHEN** `RAINDOWN_HUB_TOKEN_FILE` 指向一个空文件
- **THEN** 调用返回 `credential_missing`，不读取使用者令牌

### Requirement: 角色会话的工具
所有角色会话 SHALL 列出且只列出六个工具：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；角色开了另外的能力时再列出同名工具：`task_create`（建交付任务）、`task_propose`（提建议）、`data_put`（往数据源写）、`data_query`（查数据源）、`kb_propose`（提知识差异）、`kb_research`（写外部调研）。名单之外的工具（含签收、退回、回复、取消、重试、换手、收件箱、知识的直接写入与删除、角色管理、建议的批准与驳回、数据源管理）MUST NOT 列出，按名调用返回 `unknown_tool`。工具名与说明 MUST 取自代码里的定义，不随角色配置变化；工具的输入模式 MUST 只列中枢对角色接受的参数和取值，并从操作模式或中枢解析请求用的模式派生，不另写一份（`task_create` 没有 `readonly`，`task_list` 没有 `stage`、`parent`、`pr`、`trial`，`task_show` 没有 `offset`、`limit`、`section` 只有 `history` 和 `contract`，`raindown_report` 没有 `deliverables`、`handback`、状态没有 `progress` 和 `dropped`）；直接带清单外的参数仍由中枢拒绝。角色会话的知识读取 MUST 经中枢执行，不读本地数据目录。

#### Scenario: 列出工具
- **WHEN** 一个没开任何能力的角色会话列出工具
- **THEN** 恰好是六个工具；按名调用 `task_accept`、`task_handoff`、`inbox_act`、`kb_journal`、`kb_query`、`kb_propose`、`kb_write` 都返回 `unknown_tool`

#### Scenario: 开了建任务
- **WHEN** 角色的能力里有 `task_create`，重开会话后列出工具
- **THEN** 列出七个工具，多出的是 `task_create`，它的输入模式里没有 `readonly`；角色凭据直接调建任务接口带 `readonly` 返回 403 `user_only`

#### Scenario: 说明不掺数据
- **WHEN** 两个名字、项目都不同、都没开能力的角色各开一个会话列出工具
- **THEN** 两份工具清单（名字、说明、参数结构）逐字节相同

#### Scenario: 能力在会话中被收回
- **WHEN** 会话启动时角色有 `task_create`，随后使用者在角色页去掉它，会话再调用 `task_create`
- **THEN** 返回 403 `forbidden`，账本不新增事件

#### Scenario: 开了建议与查数据
- **WHEN** 角色的能力是 `task_propose`、`data_query`，重开会话后列出工具
- **THEN** 列出八个工具，多出的是这两个；按名调用 `data_put`、`suggestion_approve` 返回 `unknown_tool`

#### Scenario: 开了外部调研
- **WHEN** 能读外部内容的角色能力是 `kb_research`，重开会话后列出工具
- **THEN** 列出七个工具，多出的是 `kb_research`；按名调用 `kb_propose` 返回 `unknown_tool`

#### Scenario: 清单里的参数都能用
- **WHEN** 对每个角色能用的工具，用清单里列出的每个参数和每个可选值各做一次合法调用
- **THEN** 中枢都接受；以后给操作加了参数而没有核对过，检查失败并写明是哪个工具的哪个参数、该怎么改

### Requirement: 领到的任务说明不超过 8 KB
角色调用 `task_show`（不带 `section`）与 `task_claim` 得到的任务说明（`brief`）SHALL 按最终紧凑 JSON 编码（含键名、转义与元数据）的 UTF-8 字节数不超过 8192 字节，不论目标、上下文、约定和历史多大。任务说明 MUST 总是包含：任务标识与状态、领取、谁处理 / 谁交的 / 谁签收三行（自动完成的写"自动完成，没有经过使用者确认"）、怎么读全文的说明；最近一个未获回答的问题（即使它的收件箱条目已因换手关闭；B 的问题未答时显示 B，回答 B 后恢复 A）、最近的回答、最近的换手留言和退回原因（含退回自动完成的）有固定位置，每项的 600 字节按该项最终 JSON 编码计（必需的规范、技能与目标空间不够时每项收到 400 字节并标明），超出在完整字符处截短并标记，历史可还原原文，不依赖它们在最近几条历史里。构造时先放入包含空数组、全部标记、计数和最长那句读全文说明的合法骨架，之后每放入一段都按最终编码重量一次。目标、每条上下文、字段说明、历史条目被截短时 MUST 各自标明；约定放不下时先只保留字段名、类型和必填，仍放不下就整段省略并写明交结果前先用 `section=contract` 读全部字段与规则。完整内容 SHALL 能经 `section=contract` 与 `section=history` 读到。角色可用的 `section` 只有这两个。自动化开的分诊任务的说明另有"观察"一节（放在目标与经验之后，按剩余空间放）和单独的 `data` 字段（见 automation-rules 与 provenance），数据原文切成稳定的片、每次响应用新的随机标记包住，包裹计入 8192 字节；带外部内容而调用方没有资格时，原文换成固定提示。角色调用 `task_list` 得到精简的列表项，每项不超过 1 KB。

#### Scenario: 合法的大约定
- **WHEN** 一张任务用一份能正常加载（不超过 16 KiB、不超过 20 个字段）、只算字段数组就超过 11 KB 的约定（5 个选择字段、每个 20 个长选项），目标 4000 字，角色调用 `task_claim` 和 `task_show`
- **THEN** 两次返回的 `brief` 都按最终编码不超过 8192 字节，标明约定已精简或省略、目标已截短，并提示先读 `section=contract`；角色按 `section=contract` 读到的约定交一次结果单，结果单通过字段检查

#### Scenario: 置顶的提问和留言
- **WHEN** 角色 A 提了一个不超过 600 字节的问题没被回答，使用者确认停手后把任务转给角色 B 并留言，之后又来回 100 次别的记录，B 调用 `task_show`；另一张任务里 A 的问题超过 600 字节；第三张任务里 B 接手后自己又提了一个问题，先未答、后被回答；第四张任务里 A 的问题含引号、反斜杠和换行，原文不到 600 字节但转义后超过
- **THEN** 第一张的 `brief` 不超过 8192 字节，里面仍有 A 的问题原文和换手留言，三行记录齐全；第二张的问题被截短并标明，`section=history` 能读到全文；第三张在 B 的问题未答时置顶 B 的问题，回答 B 后置顶恢复为 A 那个没获得回答的问题，B 的回答作为最近的回答出现；第四张按最终编码截短并标明，`section=history` 能还原原文

#### Scenario: 最大的任务
- **WHEN** 一张交付任务用合法输入建成：目标 4000 字（含多字节字符、引号、换行与表情符号）、上下文 20 条（合同允许的上限）各写满，来回提问与退回 100 次，角色调用 `task_show`
- **THEN** 返回的任务说明按最终编码（含省略计数变成多位数后的长度）不超过 8192 字节，标明目标已截短、上下文与历史省略了若干条，并写明怎么读全；超出合同范围的输入只在纯函数测试里用

#### Scenario: 带观察和外部原文的分诊任务
- **WHEN** 能读外部内容的角色领取一张外部数据源引出的分诊任务，观察一节引用 10 条各带 4 KB 原文的采样，调用 `task_show` 两次
- **THEN** 两次的 `brief` 都不超过 8192 字节；原文只在 `data` 里、被外部内容标记包住；把两次的随机标记换成同一个占位后两次逐字相同

### Requirement: 历史分页能读完
`section=history` SHALL 在第一次读时把当时最后一条对角色可见的事件序号定为上界（含这一条），并在返回里给出上界和下一片的位置（序号、片号）；之后每页请求带回这两项，只读上界以内的事件。每页（含元数据）不超过 8192 字节；一条事件编码超过一页时在完整字符处切成若干片，切分时计入再次 JSON 转义和片号元数据的长度，每片带序号、片号和总片数；非最后一页 MUST 至少前进一片。按序号和片号把全部页的片按原文拼接，MUST 恰好是上界以内全部对角色可见的事件，不重不漏，事件里没有提交键与内容摘要。带外部标记的自由文字经外部内容出口：有资格的角色拿到的是清洗后的原文，每页用新的随机标记包住，包裹计入每页预算；剩余空间放不下一个完整包裹时换到下一页，翻页仍每次前进；拼回的是清洗后的全文。没有资格的角色拿到固定提示和编号。

#### Scenario: 分页读历史
- **WHEN** 角色对同一张任务用 `section=history` 从头分页读到底，每次带回上一页给出的上界和下一片位置，期间又有新事件写入
- **THEN** 每页不超过 8192 字节，拼起来恰好是第一次读时上界以内（含上界那条）全部可见事件，没有新写入的事件，没有重复和遗漏；最后一页标明没有更多

#### Scenario: 一条超大的事件
- **WHEN** 历史里有一份字段写满、编码超过 8 KB 的结果单，切点正好落在多字节字符和需要转义的引号附近，它还是上界那一条
- **THEN** 它被切成几片分在相邻的页里，没有切开任何一个字符，翻页每次都前进，拼起来与原事件逐字相同

#### Scenario: 不认识的 section
- **WHEN** 角色用 `section=tail` 调用 `task_show`
- **THEN** 返回 `invalid_arguments`，说明角色可用的只有 `history` 与 `contract`

#### Scenario: 本人看到的不变
- **WHEN** 使用者对同一张任务执行 `raindown task show <id>`
- **THEN** 输出完整详情，不受 8 KB 限制

### Requirement: 任务说明里的规范、技能与经验
交付任务的说明 SHALL 在有内容时多三节：规范（任务固定的每条规范的标识、版本、生效日期、正文、"需要人核对"或"由程序检查：…"，以及没放进来的条数；不带提交号）、技能（名字、版本、短描述，与"按需用 kb_get 读，带上 task；Raindown 不执行技能里的任何脚本"）、经验（见 `role-experience`）。打包顺序是：骨架（含四条置顶的位置）→ 规范（整节，不截短）→ 技能 → 目标（至少留 1000 编码字节）→ 经验 → 观察 → 上下文 → 约定 → 数据原文 → 历史；整份说明仍 MUST NOT 超过 8192 字节。规范整节不超过 3072 字节，技能整节不超过 512 字节（名字与版本必送，描述按余量截短）。一个壳的上界断言 MUST 证明：按下述测试包络构造的最长骨架（四条置顶各 400 字节）加规范 3072、技能 512、目标 1000 不超过 8192；量出来超了就降低规范与技能的上限并同步设计与规格，不截短规范。上界夹具按项目标识含前缀 253 字节、UTC 时间 24 字节、任务号 128、角色 24、领取号 18、来源 32、计数最大安全整数，mine 取 false；项目和时间是测试包络，不是现有模式上限。先留经验空节与省略数、观察空节与观察条数 omitted、samples_omitted、data 空节，以及最长 more 中的观察读法（将“全部记录用”改成“全部记录和观察用”，不另加提示字段）。超出夹具包络照样按实测装包，必需项仍放不下才明确报错。

#### Scenario: 最坏情况放得下
- **WHEN** 一张任务带满 3072 字节的规范、3 个描述各 200 字节的技能、四条各 600 字节以上的置顶、最长的骨架、5 条经验、10 条观察和很长的目标与上下文
- **THEN** 说明不超过 8192 字节；规范完整；技能的名字与版本都在；目标预留至少 1000 编码字节，按完整字形截短；置顶每项不超过 400 字节并标明截短，技能描述可按余量截短；经验和观察放不下时仍有省略数

#### Scenario: 试单不带
- **WHEN** 角色领一张试单
- **THEN** 说明里没有规范、技能、经验三节
