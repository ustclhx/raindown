# role-network-entry Specification

## Purpose

规定中枢给不在本机起进程的 agent 和 bot 用的角色入口：在现有端口上用 MCP 的网络传输提供与本机会话相同的一套工具，每次请求带角色凭据、照同一套规则裁决，只监听本机，出错不回显凭据和内部信息。

## Requirements

### Requirement: 网络入口的路径与传输
中枢 SHALL 在现有端口上提供 `POST /v1/mcp`，按 MCP Streamable HTTP（规范 2025-11-25）工作：无状态（不发会话编号，每个请求新建服务与传输）、只回 JSON（不开 SSE 流）、只接受单条消息、请求体上限 2 MiB。`GET /v1/mcp` 对角色凭据 MUST 返回 405 `method_not_allowed` 并带 `Allow: POST`。网络入口 MUST 落在 `/v1/*` 下，先经过现有的令牌认证、角色文件现读和按实际命中路由的默认拒绝。中枢仍只有一个监听，地址 `127.0.0.1`。

#### Scenario: 角色连上网络入口
- **WHEN** 在真实挂载、真实监听的中枢上，用一份有效角色凭据依次发 `initialize`、`notifications/initialized`、`tools/list`（带 `Accept: application/json, text/event-stream`）
- **THEN** 依次得到 200 的 JSON 结果（`Content-Type: application/json`）、202 空体（无 `Content-Type`）、200 的非空工具清单；响应头里没有会话编号

#### Scenario: 拉流
- **WHEN** 用同一份角色凭据请求 `GET /v1/mcp`
- **THEN** 返回 405 `method_not_allowed`，响应头 `Allow: POST`

#### Scenario: 只有一个监听
- **WHEN** 启动中枢后列出它的监听
- **THEN** 只有 `127.0.0.1:<配置端口>` 一个；网络入口在这个端口上可用

### Requirement: 网络入口自己检查请求格式
网络入口 SHALL 在交给 MCP 开发包之前按顺序检查：`Content-Type` 为 `application/json`（否则 415 `unsupported_media_type`）；`Content-Encoding` 省略、留空或只写 `identity`（不区分大小写），其他编码或编码列表为 415，不解压、不读请求体；`Accept` 同时含 `application/json` 与 `text/event-stream`（否则 406 `not_acceptable`）；`MCP-Protocol-Version` 头存在时在开发包支持的版本里（否则 400）；请求体不超过 2 MiB（否则 413 `body_too_large`，已知长度超限不读请求体，分块超限读到上限即停）；是合法 JSON 且是单个对象（坏 JSON、批量数组为 400 `invalid_arguments`）；按开发包的 JSON-RPC 请求或通知模式是一条合法消息（`params` 不是对象、`id` 不是字符串或整数、缺 `jsonrpc` 等为 400 `invalid_arguments`）。以上错误返回与其他 `/v1` 接口相同的 `{ ok: false, error: { code, message } }`，说明是固定文字。信封合法之后：请求的方法不在 `initialize`、`ping`、`tools/list`、`tools/call` 之内 MUST 回 HTTP 200 的 JSON-RPC -32601；这四个方法的参数不符合开发包按方法的模式 MUST 回 HTTP 200 的 JSON-RPC -32602；两者都是固定文字并带回 `id`，不交给开发包。只有操作自己的参数错误走工具结果。

#### Scenario: 各种格式错误
- **WHEN** 用角色凭据分别发：`text/plain` 的请求体、只接受 JSON 的 `Accept`、声明长度 3 MiB、无声明长度分块 3 MiB、坏 JSON、批量数组、缺 `jsonrpc`、`tools/list` 的 `params` 为数组、`params` 为 `null`、不支持的协议版本头（头值里带随机标记串）
- **THEN** 依次是 415、406、413、413、400、400、400、400、400、400，都是 `/v1` 信封、机器码在 `error.code`；操作调用次数都是 0；已知长度超限时读取的请求体字节数为 0，分块超限时不超过上限加一个分块；响应里没有标记串

#### Scenario: 方法和方法参数不对
- **WHEN** 用角色凭据分别发 `id` 为 `"req-1"` 的：未知方法（方法名里带标记串）、`tools/list` 的 `cursor` 为数字、`tools/call` 的 `name` 为数字
- **THEN** 都是 HTTP 200 的 JSON-RPC 错误，带回 `id: "req-1"`；未知方法为 -32601，后两个为 -32602；说明是固定文字，没有开发包的校验详情，也没有标记串；操作调用次数为 0

#### Scenario: 通知
- **WHEN** 用角色凭据发没有 `id` 的 `notifications/initialized`
- **THEN** 202，空体，没有 `Content-Type`

#### Scenario: 合法边界
- **WHEN** 发一个用 JSON 允许的空白补到恰好 2 MiB 的合法 `tools/call`（`task_list`）
- **THEN** `task_list` 操作恰好执行一次，返回预期的任务清单；没有 413

### Requirement: 出错格式与不回显
出错分三种信封：入口与认证的 HTTP 错误用 `/v1` 的信封，机器码在 `error.code`；方法与方法参数错误是 HTTP 200 的 JSON-RPC `error` 对象，数字码、固定文字、带回 `id`；操作参数错误、未知工具、正常的业务拒绝是 `isError: true` 的工具结果，机器码在结果文档的 `error.code`。内部请求抛错或超过 5 秒 SHALL 变成工具结果 `hub_unavailable`，内部请求回 500 SHALL 变成工具结果 `internal_error`，二者都用固定文字、不转交内部说明；开发包或入口自己抛错 SHALL 返回 HTTP 500 `internal_error` 的 `/v1` 信封；开发包接住处理器内部的异常后会回一个正常的 200 JSON-RPC 错误并带回原始文字，入口 MUST 在传输返回后把不是自己生成的顶层 JSON-RPC 错误统一换成 HTTP 500 `internal_error` 固定文字，不透传 `message` 和 `data`（202 空体和工具结果照常放行）。错误说明和日志 MUST 不含凭据、自由输入的请求内容、未知工具名和底层异常文字；原有业务错误说明里已经校验过格式的关联编号（任务编号、父任务编号、领取编号）照旧保留，与本机会话逐字相同；未知工具的错误文字是固定的"没有这个工具"（本机会话同样）。超时之后内部处理稍后完成，MUST 不产生第二个响应、不重发内部请求。

#### Scenario: 请求里带标记串
- **WHEN** 分别发未知工具名、参数错误的 `task_claim`，工具名和参数里都放同一个随机标记串，`id` 为 `"req-1"`
- **THEN** 两个都是 `isError: true` 的工具结果，带回 `id: "req-1"`，机器码分别为 `unknown_tool` 与参数错误码，说明里没有标记串；捕获的中枢日志里"含标记串"为假

#### Scenario: 内部出错
- **WHEN** 测试分三次让异常带上标记串和凭据：中枢内部处理抛出（内部请求回 500）；角色服务里 `tools/list` 的处理器抛出（开发包会接住它）；传输的 `handleRequest` 本身抛出
- **THEN** 第一次是工具结果 `internal_error`；后两次都是 HTTP 500 `internal_error` 的 `/v1` 信封，第二次不是 200；说明都是固定文字，没有 `data`；响应和捕获的日志里"含标记串""含凭据明文""含凭据摘要"都为假

#### Scenario: 业务说明里的编号
- **WHEN** 角色经网络入口和本机会话分别读一个合法但不存在的任务编号
- **THEN** 两边都是 `not_found`，正文逐字相同；说明里可以有这个已校验的任务编号，没有其他请求内容

#### Scenario: 内部处理挂住
- **WHEN** 测试让一次 `task_list` 的内部处理挂住，10 秒后再放行
- **THEN** 外层在 5 秒左右收到一次工具结果 `hub_unavailable`；内部请求只发过一次；放行之后外层没有收到第二个响应

### Requirement: 网络入口只接受角色凭据
网络入口 SHALL 只认 `Authorization: Bearer <角色凭据>`，不接受查询参数、Cookie 或请求体里的凭据。其他调用方 MUST 在读请求体之前被拒（GET 与 POST 都按认证出的身份种类判断）：不带令牌、令牌不认识或已撤销 401 `unauthorized`；使用者令牌（含降级成 AI 身份）、普通绑定令牌、唤醒令牌、派工令牌 403 `forbidden`；节点令牌 403 `scope_denied`。角色文件不在或类别不符 403 `role_unavailable`；带了别的角色的预期角色头 403 `role_mismatch`；声明别的身份 403 `actor_mismatch`。被拒的请求 MUST 不读请求体、不执行任何工具，绝不以使用者本人或任何非角色身份执行；网络入口 MUST 永远不返回本机会话的 `credential_missing`。

#### Scenario: 拿使用者令牌来连
- **WHEN** 用使用者令牌请求 `POST /v1/mcp`，请求体是合法的 `tools/call`（`task_list`）
- **THEN** 返回 403 `forbidden`，说明是"网络入口只接受角色凭据"；读取的请求体字节数为 0；操作调用次数为 0

#### Scenario: 不带凭据
- **WHEN** 不带 `Authorization` 请求 `POST /v1/mcp`
- **THEN** 返回 401 `unauthorized`；读取的请求体字节数为 0

### Requirement: 网络入口与本机会话是同一套工具
网络入口的 `tools/list` SHALL 由与本机角色会话相同的函数、相同的操作列表、相同的说明生成，每次按读完请求后重新核对得到的最新能力；`tools/call` 与本机会话走同一个处理。同一个角色、同一份能力下，两边的工具清单 MUST 逐字节相同（含按能力多出的 `task_propose`、`data_put`、`data_query`）；稳定的读取和固定的错误 MUST 逐字节相同——含外部内容包裹的返回，先把成对且合法的随机标记换成同一个占位再比较，另验每次的标记都是新的、原文不越出 `data` 字段；成功的写在两份相同的数据上各做一次，MUST 得到同一裁决和同一事件类型序列。每一项另有期望值断言，不只比较两边相同。

#### Scenario: 清单逐字相同
- **WHEN** 同一个角色分别起本机角色会话和连网络入口，各拉一次工具清单
- **THEN** 两份都非空、都只有六个基本工具（开了哪项能力就多哪个同名工具），JSON 序列化逐字节相同

#### Scenario: 读取与错误逐字相同
- **WHEN** 对同一份数据经两边分别调 `task_list`、`task_show`（一张看得到的、一张别的项目的、一个不存在的编号）、`kb_search`、`kb_get`、参数错误的 `task_claim`、对已失效领取的 `raindown_report`
- **THEN** 含外部包裹的正文先按上述要求仅规范化成对随机标记，再检查每一对返回的 `content[0].text` 与 `isError` 逐字节相同；别的项目的任务与不存在的编号都是 `not_found`

#### Scenario: 看不见与不存在分不出来
- **WHEN** 准备两份数据，用**同一个**任务编号：一份里它是别的项目的真实任务，另一份里它不存在；角色经网络入口各读一次；另有一张看得见的任务作正例
- **THEN** 两次的完整工具正文逐字相同、都是 `not_found`；正例能读到

#### Scenario: 开了建任务能力
- **WHEN** 网络客户端已连上，使用者给这个角色开了"建任务"能力，客户端再拉一次清单
- **THEN** 新清单里有 `task_create`；不重连也能调用它

#### Scenario: 两个角色同时连
- **WHEN** 角色 aa、bb 同时经网络入口调用，期间收回 aa 的建任务能力、撤销 bb 的凭据
- **THEN** aa 下一次拉清单没有 `task_create`，bb 下一次请求 401；两者的结果互不影响

### Requirement: 工具调用重走现有接口
网络入口里的每一次工具调用 SHALL 经 `HubClient` 用这次请求的凭据和预期角色头，在中枢进程内重新请求对应的 `/v1` 接口；网络通道下 `HubClient` MUST 在任何读取之前使用通道，不读凭据文件、环境变量、`config/hub.yaml`。网络入口模块 MUST 不直接导入账本、知识、交付或角色服务模块。每个角色工具 SHALL 在一张期望表里登记它会请求的内部接口；运行测试逐个工具核对内部请求的接口、次数、凭据与预期角色是否一致，新增的角色工具没有登记时测试失败。

#### Scenario: 按工具核对内部请求
- **WHEN** 经网络入口逐个调用六个工具和开启能力后的 `task_create`、`task_propose`、`data_put`、`data_query`，记录中枢收到的内部请求
- **THEN** 每个工具的内部接口和次数与期望表一致；每个内部请求的凭据等于外层凭据、预期角色等于该角色

#### Scenario: 内部请求被拒时不改走本地
- **WHEN** 测试让 `task_list` 的内部请求返回 403，数据目录里没有凭据文件
- **THEN** 工具返回 `forbidden`；没有读取任何本地凭据文件或账本文件

#### Scenario: 知识越界
- **WHEN** 允许的项目和不可见的项目各有一条带不同标记的知识，经网络入口检索两个标记，再用**同一个**条目编号在两份数据里读取：一份里它在不可见项目，一份里它不存在
- **THEN** 检索结果里没有不可见项目的标记；两次读取的完整返回逐字相同

#### Scenario: 入口里直接查账本
- **WHEN** 有人在网络入口目录下加了一个导入账本模块的文件
- **THEN** 导入守卫失败，报错写明"网络入口不能直接读写数据：工具调用一律经 HubClient 的网络通道重走 /v1 接口"

#### Scenario: 新角色工具没登记
- **WHEN** 测试夹具给角色会话加一个新工具，没有在期望表里登记
- **THEN** 运行测试失败，写明"新角色工具 <名字> 要在网络入口路由表里登记它会请求哪些接口"

### Requirement: 撤销后下一次调用就被拒
撤销一份角色凭据后，网络入口上用它的下一次请求 SHALL 返回 401 `unauthorized`，不论客户端是否复用同一个连接；在外层认证之后、内部请求之前撤销时，这次工具调用 MUST 返回 `unauthorized` 且不产生写入。已经成功的写入不因之后的撤销失效。

#### Scenario: 同一连接上撤销
- **WHEN** 网络客户端在同一个套接字上（以服务端看到的连接标识证明复用）调一次 `task_list` 成功，使用者撤销它的凭据，再在同一个套接字上调一次
- **THEN** 第二次返回 401 `unauthorized`

#### Scenario: 调用进行中撤销
- **WHEN** 网络客户端调用 `raindown_report`，测试在外层认证通过、内部 `tasks-report` 请求发出之前撤销这份凭据
- **THEN** 内部请求返回 401，工具返回 `unauthorized`，没有新结果单；另一组在内部请求读完请求体之后撤销，上报接口的复核同样拒绝

### Requirement: 网络入口拒绝浏览器来的请求
网络入口 SHALL 在认证之前拒绝任何带 `Origin` 请求头（含空值）的请求，返回 403 `origin_not_allowed`，不回任何 `Access-Control-*` 响应头。这条检查只作用于 `/v1/mcp`。网络入口不检查 `Host`。

#### Scenario: 带来源头的请求
- **WHEN** 带有效角色凭据，分别带 `Origin: http://evil.example`、`Origin: null`、空的 `Origin`、`Origin: http://127.0.0.1:<端口>` 请求 `POST /v1/mcp`；测试推进时钟后再看凭据的最近使用时间
- **THEN** 都返回 403 `origin_not_allowed`，没有 `Access-Control-*` 头；凭据的最近使用时间不变；同样的请求发到 `/v1/tasks` 行为与改动前相同

#### Scenario: 网页会话不能当凭据
- **WHEN** 带有效的网页登录 Cookie、不带 `Authorization` 请求 `POST /v1/mcp`；再带同样的 Cookie 加有效角色凭据、不带 `Origin` 请求
- **THEN** 第一次 401 `unauthorized`；第二次 200（正向对照）
