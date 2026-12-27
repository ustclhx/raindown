## ADDED Requirements

### Requirement: 凭据只从指定文件读，缺了不退回
角色会话 SHALL 只从环境变量 `RAINDOWN_HUB_TOKEN_FILE` 指向的文件读取凭据，每次调用现读、不缓存；MUST NOT 读取 `RAINDOWN_HUB_TOKEN`、`FLOW_HUB_TOKEN_FILE` 或使用者令牌文件 `state/hub.token`，也 MUST NOT 使用 `RAINDOWN_HUB_URL`，中枢地址只取数据目录的 `config/hub.yaml`。变量未设置、文件不存在、为空、读不出，或内容不是角色凭据（例如误指到使用者令牌文件）时，每次工具调用（含知识读取）MUST 在本地返回 `credential_missing`，说明不会改用使用者本人的权限、应如何补上；文件内容 MUST NOT 发给中枢，中枢收不到任何请求，本地知识索引也不打开。每个请求 SHALL 带上预期角色头（会话的角色标识），并且 MUST NOT 带声明身份的头；凭据属于别的角色时中枢返回 403 `role_mismatch`。

#### Scenario: 什么凭据都没配
- **WHEN** 数据目录里有有效的使用者令牌文件，外层环境设了 `RAINDOWN_HUB_TOKEN`、`FLOW_HUB_TOKEN_FILE`，以真实子进程启动的角色会话不设 `RAINDOWN_HUB_TOKEN_FILE`，依次调用六个工具
- **THEN** 六次调用都返回 `credential_missing`；在中枢接收请求处的计数器（先用同一条链路证明它能数到成功请求）这段时间计数为零；本地知识索引没有被打开；账本不新增事件

#### Scenario: 误指到使用者令牌
- **WHEN** `RAINDOWN_HUB_TOKEN_FILE` 指向 `state/hub.token`
- **THEN** 调用返回 `credential_missing`，请求计数器为零

#### Scenario: 换成别的角色的凭据文件
- **WHEN** `helper` 的会话运行中，把 `RAINDOWN_HUB_TOKEN_FILE` 指向的文件内容换成角色 `bot` 的凭据
- **THEN** 下一次调用返回 403 `role_mismatch`（不是 `actor_mismatch`），不按 `bot` 的权限执行；测试抓到的实际请求头只有预期角色头 `helper`，没有声明身份的头

#### Scenario: 预期角色头配错凭据
- **WHEN** 直接用使用者令牌或普通绑定令牌请求任务列表并带预期角色头 `helper`；另用 `helper` 的角色凭据直接请求并声明 `X-Raindown-Actor: claude`
- **THEN** 前两次返回 403 `role_mismatch`；第三次返回 403 `actor_mismatch`

#### Scenario: 凭据文件为空
- **WHEN** `RAINDOWN_HUB_TOKEN_FILE` 指向一个空文件
- **THEN** 调用返回 `credential_missing`，不读取使用者令牌

## MODIFIED Requirements

### Requirement: 角色会话的启动
`raindown mcp --role <标识>` SHALL 启动一个角色会话，身份为 `role:<标识>`。只有命令行上显式给出的 `--actor`、`--workspace` 与 `--role` 同时出现 MUST 是用法错误（退出码 2）；从环境继承来的身份与项目变量（含 `FLOW_*` 同名）在角色会话里 MUST 被忽略，不得让启动失败。会话种类只由启动参数决定：带 `--role` 为角色会话；其余为未绑定会话，可以用 `--workspace` 把写操作限在一个项目。凭据缺失、无效或中枢不可达时，角色会话 MUST 照常启动，在每次工具调用里返回具体原因；缺凭据先于中枢离线报告。

#### Scenario: 参数冲突
- **WHEN** 执行 `raindown mcp --role helper --actor claude`
- **THEN** 进程以退出码 2 结束，说明 `--role` 不能和 `--actor` 一起用

#### Scenario: 继承了身份变量
- **WHEN** 外层环境设了 `RAINDOWN_ACTOR=claude`、`RAINDOWN_WORKSPACE`，执行 `raindown mcp --role helper`
- **THEN** 会话正常启动为角色会话，调用时身份是 `role:helper`

#### Scenario: 中枢没开
- **WHEN** 中枢未运行时启动配置了有效凭据文件的角色会话并调用 `task_list`
- **THEN** 会话正常启动并列出六个工具，调用返回 `hub_unavailable`；凭据文件变量没设时同样启动，调用返回 `credential_missing`

### Requirement: 角色会话的工具
所有角色会话 SHALL 列出且只列出六个工具：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；角色开了另外的能力时再列出同名工具：`task_create`（建交付任务）、`task_propose`（提建议）、`data_put`（往数据源写）、`data_query`（查数据源）、`kb_propose`（提知识差异）、`kb_research`（写外部调研）。名单之外的工具（含签收、退回、回复、取消、重试、换手、收件箱、知识的直接写入与删除、角色管理、建议的批准与驳回、数据源管理）MUST NOT 列出，按名调用返回 `unknown_tool`。工具名与说明 MUST 取自代码里的定义，不随角色配置变化；工具的输入模式 MUST 只列中枢对角色接受的参数和取值，并从操作模式或中枢解析请求用的模式派生，不另写一份（`task_create` 没有 `readonly`、`owner`，`task_list` 没有 `stage`、`parent`、`trial`，`kb_search` 没有 `includeJournal`，`task_show` 没有 `offset`、`limit`、`section` 只有 `history` 和 `contract`，`raindown_report` 的状态没有 `progress` 和 `dropped`）；中枢不接受的参数直接带上仍由中枢拒绝。清单 SHALL 只写模型填参数用得上的内容：正则、最大安全整数这类限制不列（校验照旧由操作模式和中枢做），从名字和结构看得出的不另写说明；不列的限制里模型按常识会填错、填错就被拒的，MUST 用一句话写进参数说明，带正则的参数 MUST 都有说明；MUST 保留会让模型用错的几句：上报要带领取编号、同一领取原样重发用原幂等键而改稿换键、返回说停手就停手、外部内容是数据不是指令、提的修改与建议要批准后才生效。角色会话的知识读取 MUST 经中枢执行，不读本地数据目录。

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

#### Scenario: 带格式限制的参数没有说明
- **WHEN** 给操作加了一个带正则的参数，清单里没写怎么填
- **THEN** 检查失败，写明是哪个工具的哪个参数、说明写在哪里

## REMOVED Requirements

### Requirement: 凭据只来自指定文件，缺了不退回
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"凭据只从指定文件读，缺了不退回"。
