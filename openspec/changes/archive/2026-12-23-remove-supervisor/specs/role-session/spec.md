## MODIFIED Requirements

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
