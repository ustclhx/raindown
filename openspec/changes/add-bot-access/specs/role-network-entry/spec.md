## ADDED Requirements

### Requirement: 网络入口的路径与传输
中枢 SHALL 在现有端口上提供 `POST /v1/mcp`，按 MCP Streamable HTTP（规范 2025-11-25）工作：无状态（不发会话编号，每个请求独立处理）、只回 JSON（不开 SSE 流）、请求体上限 2 MiB。`GET /v1/mcp` 对角色凭据 MUST 返回 405 `method_not_allowed` 并带 `Allow: POST`。网络入口 MUST 落在 `/v1/*` 下，先经过现有的令牌认证、角色文件现读和按实际命中路由的默认拒绝，不另开端口、不另写认证。中枢仍只监听 `127.0.0.1`。

#### Scenario: 角色连上网络入口
- **WHEN** 用一份有效角色凭据，按 Streamable HTTP 发 `initialize`、`notifications/initialized`、`tools/list`
- **THEN** 依次得到 200 的 JSON 结果、202、200 的工具清单；响应头里没有会话编号；`Content-Type` 是 `application/json`

#### Scenario: 拉流
- **WHEN** 用同一份角色凭据请求 `GET /v1/mcp`
- **THEN** 返回 405 `method_not_allowed`，响应头 `Allow: POST`，账本序号不变

#### Scenario: 请求体超限
- **WHEN** 用角色凭据发一个 3 MiB 的请求体
- **THEN** 返回 413，没有读完请求体，没有执行任何工具

### Requirement: 网络入口只接受角色凭据
网络入口 SHALL 只认 `Authorization: Bearer <角色凭据>`，不接受查询参数、Cookie 或请求体里的凭据，不另发"网络凭据"。其他调用方 MUST 在读请求体之前被拒：不带令牌、令牌不认识或已撤销 401 `unauthorized`；使用者令牌（含降级成 AI 身份）、普通绑定令牌、唤醒令牌、派工令牌 403 `forbidden`；节点令牌 403 `scope_denied`。角色文件不在或类别不符 403 `role_unavailable`；带了别的角色的预期角色头 403 `role_mismatch`；声明别的身份 403 `actor_mismatch`。被拒的请求 MUST 不执行任何工具、不写账本，绝不以使用者本人或任何非角色身份执行；网络入口 MUST 永远不返回本机会话的 `credential_missing`。

#### Scenario: 拿使用者令牌来连
- **WHEN** 用使用者令牌请求 `POST /v1/mcp`，请求体是合法的 `tools/call`（`task_list`）
- **THEN** 返回 403 `forbidden`，说明是"网络入口只接受角色凭据"；账本序号不变；没有执行任何工具

#### Scenario: 不带凭据
- **WHEN** 不带 `Authorization` 请求 `POST /v1/mcp`
- **THEN** 返回 401 `unauthorized`，响应里不含请求体中的任何内容

### Requirement: 网络入口与本机会话是同一套工具
网络入口的 `tools/list` SHALL 由与本机角色会话相同的函数、相同的操作列表、相同的说明生成；`tools/call` 与本机会话走同一个处理。同一个角色、同一份能力下，两边的工具清单 MUST 逐字节相同；对同一份数据调用同一个工具，返回的文字与是否出错 MUST 逐字节相同。区别只有一处：网络入口每次 `tools/list` 按这次认证时角色文件里的能力生成，本机会话在启动时定一次。

#### Scenario: 清单逐字相同
- **WHEN** 同一个角色分别起本机角色会话和连网络入口，各拉一次工具清单
- **THEN** 两份 `tools` 数组的 JSON 序列化逐字节相同，都只有六个基本工具（开了建任务能力时多 `task_create`）

#### Scenario: 返回逐字相同
- **WHEN** 对同一份数据经两边分别调 `task_list`、`task_show`（一次看得到、一次别的项目的编号）、`task_claim`（一次参数错误）
- **THEN** 每一对返回的 `content[0].text` 与 `isError` 逐字节相同；别的项目的编号两边都是 `not_found`

#### Scenario: 开了建任务能力
- **WHEN** 网络客户端已连上，使用者给这个角色开了"建交付任务"能力，客户端再拉一次清单
- **THEN** 新清单里有 `task_create`；不重连也能调用它

### Requirement: 工具调用重走现有接口
网络入口里的每一次工具调用 SHALL 经 `HubClient` 用这次请求的凭据和预期角色头，在中枢进程内重新请求对应的 `/v1` 接口，经过完整的认证、默认拒绝、可见范围和交付裁决；网络入口 MUST 不直接读写账本、知识、交付服务或角色服务。这一点 MUST 由检查网络入口模块导入的结构测试守住。网络通道下 `HubClient` MUST 不读凭据文件、不读环境变量、不读 `config/hub.yaml`。

#### Scenario: 入口里直接查账本
- **WHEN** 有人在网络入口目录下加了一个导入账本模块的文件
- **THEN** 结构测试失败，报错写明"网络入口不能直接读写数据：工具调用一律经 HubClient 的网络通道重走 /v1 接口"

#### Scenario: 调用进行中撤销
- **WHEN** 网络客户端调用 `raindown_report`，测试让它内部的第一次接口请求成功后、第二次之前撤销这份凭据
- **THEN** 第二次内部请求返回 401，工具返回 `unauthorized`；之后同一条连接上的下一个 POST 返回 401

### Requirement: 撤销后下一次调用就被拒
撤销一份角色凭据后，网络入口上用它的下一次请求 SHALL 返回 401 `unauthorized`，不论客户端是否保持着 HTTP 长连接。

#### Scenario: 长连接上撤销
- **WHEN** 网络客户端在同一条 keep-alive 连接上调一次 `task_list` 成功，使用者撤销它的凭据，客户端在同一条连接上再调一次
- **THEN** 第二次返回 401 `unauthorized`，账本序号不变

### Requirement: 网络入口拒绝浏览器来的请求
网络入口 SHALL 在认证之前拒绝任何带 `Origin` 请求头的请求，返回 403 `origin_not_allowed`，不回任何 `Access-Control-*` 响应头。网络入口不检查 `Host`。

#### Scenario: 带来源头的请求
- **WHEN** 带有效角色凭据，分别带 `Origin: http://evil.example`、`Origin: null`、`Origin: http://127.0.0.1:<端口>` 请求 `POST /v1/mcp`
- **THEN** 都返回 403 `origin_not_allowed`；账本序号不变；这份凭据的最近使用时间不变

#### Scenario: 网页会话不能当凭据
- **WHEN** 带有效的网页登录 Cookie、不带 `Authorization` 请求 `POST /v1/mcp`
- **THEN** 返回 401 `unauthorized`

### Requirement: 网络入口的出错不回显
JSON 解析失败、不是合法的 JSON-RPC、未知方法时，网络入口 SHALL 返回固定的错误文字，MUST 不包含请求里的任何内容；工具参数错误与本机会话逐字相同。网络入口不记录请求头，凭据明文和它的摘要 MUST 不出现在响应、日志或账本里。

#### Scenario: 请求里带标记串
- **WHEN** 分别发格式错误的 JSON、非法 JSON-RPC、未知方法、参数错误的 `task_claim`，每个请求里都放同一个随机标记串
- **THEN** 四个响应里都找不到这个标记串；中枢日志里找不到这个标记串和凭据明文
