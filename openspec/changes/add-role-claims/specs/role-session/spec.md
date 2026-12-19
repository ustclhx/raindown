# Spec Delta

## Purpose

规定本机 agent 工具以某个角色接入时的 MCP 会话：凭据从哪来、缺了怎么办、给哪些工具、领到的任务说明有多大，使接单的 agent 只学六个工具、拿到的说明不超过 8 KB，且缺凭据时绝不变成使用者本人。

## ADDED Requirements

### Requirement: 角色会话的启动
`raindown mcp --role <标识>` SHALL 启动一个角色会话，身份为 `role:<标识>`。`--role` 与 `--actor`、`--workspace`、`--task`、`--reply-only` 同时给出 MUST 是用法错误（退出码 2）。会话种类只由启动参数决定：带 `--role` 为角色会话；否则设置了派工令牌文件为派工会话；否则带 `--workspace` 为唤醒会话；其余为未绑定会话。凭据缺失、无效或中枢不可达时，角色会话 MUST 照常启动，在每次工具调用里返回具体原因。

#### Scenario: 参数冲突
- **WHEN** 执行 `raindown mcp --role helper --actor claude`
- **THEN** 进程以退出码 2 结束，说明 `--role` 不能和 `--actor` 一起用

#### Scenario: 中枢没开
- **WHEN** 中枢未运行时启动角色会话并调用 `task_list`
- **THEN** 会话正常启动并列出六个工具，调用返回 `hub_unavailable`

### Requirement: 凭据只来自指定文件，缺了不退回
角色会话 SHALL 只从环境变量 `RAINDOWN_HUB_TOKEN_FILE` 指向的文件读取凭据；MUST NOT 读取 `RAINDOWN_HUB_TOKEN`、`FLOW_HUB_TOKEN_FILE`、派工令牌文件或使用者令牌文件 `state/hub.token`，也 MUST NOT 使用 `RAINDOWN_HUB_URL`。变量未设置、文件不存在、文件为空或读不出时，每次工具调用（含知识读取）MUST 返回 `credential_missing`，说明不会改用使用者本人的权限、应如何补上，且中枢收不到任何请求。继承来的派工令牌变量 MUST NOT 影响角色会话。

#### Scenario: 什么凭据都没配
- **WHEN** 数据目录里有有效的使用者令牌文件，角色会话不设 `RAINDOWN_HUB_TOKEN_FILE`，依次调用六个工具
- **THEN** 六次调用都返回 `credential_missing`，中枢的请求日志里没有这个会话的任何请求，账本不新增事件

#### Scenario: 继承了失效的派工凭据
- **WHEN** 外层环境设置了指向不存在文件的 `RAINDOWN_LEASE_TOKEN_FILE` 与 `FLOW_LEASE_TOKEN_FILE`，角色会话配置了有效的凭据文件
- **THEN** 会话正常启动，`task_list` 用角色凭据成功返回，没有触发派工绑定核对

#### Scenario: 凭据文件为空
- **WHEN** `RAINDOWN_HUB_TOKEN_FILE` 指向一个空文件
- **THEN** 调用返回 `credential_missing`，不读取使用者令牌

### Requirement: 角色会话的工具
所有角色会话 SHALL 列出且只列出六个工具：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；角色开了"建交付任务"时再列出 `task_create`。名单之外的工具（含签收、退回、回复、取消、重试、换手、收件箱、知识写入与提案、角色管理）MUST NOT 列出，按名调用返回 `unknown_tool`。工具名与说明 MUST 取自代码里的定义，不随角色配置变化。角色会话的知识读取 MUST 经中枢执行，不读本地数据目录。

#### Scenario: 列出工具
- **WHEN** 一个没开任何能力的角色会话列出工具
- **THEN** 恰好是六个工具；按名调用 `task_accept`、`task_handoff`、`inbox_act`、`kb_journal` 都返回 `unknown_tool`

#### Scenario: 开了建任务
- **WHEN** 角色的能力里有 `task_create`，重开会话后列出工具
- **THEN** 列出七个工具，多出的是 `task_create`

#### Scenario: 说明不掺数据
- **WHEN** 两个名字、项目都不同、都没开能力的角色各开一个会话列出工具
- **THEN** 两份工具清单（名字、说明、参数结构）逐字节相同

#### Scenario: 能力在会话中被收回
- **WHEN** 会话启动时角色有 `task_create`，随后使用者在角色页去掉它，会话再调用 `task_create`
- **THEN** 返回 403，账本不新增事件

### Requirement: 领到的任务说明不超过 8 KB
角色调用 `task_show`（不带 `section`）与 `task_claim` 得到的任务说明 SHALL 按紧凑 JSON 的 UTF-8 字节数不超过 8192 字节。目标过长时截短并标明已截短；上下文、字段说明放不下时标明省略；历史只放最近能放下的条目（新的在前）并写明省略了几条。完整内容 SHALL 能经 `task_show` 的 `section=contract`（合同与约定全文）与 `section=history`（历史分页，每页同样不超过 8192 字节）读到。角色可用的 `section` 只有这两个。角色调用 `task_list` 得到精简的列表项，每项不超过 1 KB。

#### Scenario: 最大的任务
- **WHEN** 一张交付任务的目标 4000 字（含多字节字符与表情符号）、上下文 20 条各 512 字、约定 20 个字段的说明都写满，来回提问与退回 100 次，角色调用 `task_show`
- **THEN** 返回的任务说明不超过 8192 字节，标明目标已截短、历史省略了若干条，并写明怎么读全

#### Scenario: 分页读历史
- **WHEN** 角色对同一张任务用 `section=history` 从头分页读到底
- **THEN** 每页不超过 8192 字节，合起来恰好是全部对角色可见的事件，没有重复和遗漏，事件里没有提交键与内容摘要

#### Scenario: 不认识的 section
- **WHEN** 角色用 `section=tail` 调用 `task_show`
- **THEN** 返回 `invalid_arguments`，说明角色可用的只有 `history` 与 `contract`

#### Scenario: 本人看到的不变
- **WHEN** 使用者对同一张任务执行 `raindown task show <id>`
- **THEN** 输出完整详情，不受 8 KB 限制
