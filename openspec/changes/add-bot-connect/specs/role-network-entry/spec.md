# role-network-entry 增量

## MODIFIED Requirements

### Requirement: 网络入口的路径与传输
中枢 SHALL 在现有端口上提供 `POST /v1/mcp` 和每次接入专用的 `POST /v1/mcp/<码>`，同时按 MCP Streamable HTTP 的 2025-11-25 及更早版本与 2026-07-28 版工作（见"新版协议"）：无状态（不发会话编号，每个请求新建服务与传输）、只回 JSON（不开 SSE 流）、只接受单条消息、请求体上限 2 MiB。`GET` 对角色凭据 MUST 返回 405 `method_not_allowed` 并带 `Allow: POST`。网络入口 MUST 落在 `/v1/*` 下，先经过现有的令牌认证、角色文件现读和按实际命中路由的默认拒绝。中枢仍只有一个监听，地址 `127.0.0.1`。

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
网络入口 SHALL 在交给 MCP 开发包之前按顺序检查：`Content-Type` 为 `application/json`（否则 415 `unsupported_media_type`）；`Content-Encoding` 省略、留空或只写 `identity`（不区分大小写），其他编码或编码列表为 415，不解压、不读请求体；`Accept` 同时含 `application/json` 与 `text/event-stream`（否则 406 `not_acceptable`）；`MCP-Protocol-Version` 头存在时是支持的版本（否则 400，正文是 JSON-RPC 错误 -32022，附支持的版本，不带回头里的值）。以上错误返回与其他 `/v1` 接口相同的 `{ ok: false, error: { code, message } }`，说明是固定文字。

#### Scenario: 各种格式错误
- **WHEN** 用角色凭据分别发：`text/plain` 的请求体、只接受 JSON 的 `Accept`、声明长度 3 MiB、无声明长度分块 3 MiB、坏 JSON、批量数组、缺 `jsonrpc`、`tools/list` 的 `params` 为数组、`params` 为 `null`、不支持的协议版本头（头值里带随机标记串）
- **THEN** 依次是 415、406、413、413、400、400、400、400、400、400，除最后一个外都是 `/v1` 信封、机器码在 `error.code`，最后一个是 -32022；操作调用次数都是 0；已知长度超限时读取的请求体字节数为 0，分块超限时不超过上限加一个分块；响应里没有标记串

#### Scenario: 方法和方法参数不对
- **WHEN** 用角色凭据分别发 `id` 为 `"req-1"` 的：未知方法（方法名里带标记串）、`tools/list` 的 `cursor` 为数字、`tools/call` 的 `name` 为数字
- **THEN** 都是 HTTP 200 的 JSON-RPC 错误，带回 `id: "req-1"`；未知方法为 -32601，后两个为 -32602；说明是固定文字，没有开发包的校验详情，也没有标记串；操作调用次数为 0

#### Scenario: 通知
- **WHEN** 用角色凭据发没有 `id` 的 `notifications/initialized`
- **THEN** 202，空体，没有 `Content-Type`

#### Scenario: 合法边界
- **WHEN** 发一个用 JSON 允许的空白补到恰好 2 MiB 的合法 `tools/call`（`task_list`）
- **THEN** `task_list` 操作恰好执行一次，返回预期的任务清单；没有 413

### Requirement: 网络入口只接受角色凭据
网络入口 SHALL 只认 `Authorization: Bearer <凭据>`：`/v1/mcp` 收手动签发的角色凭据，专用地址只收在这个地址上登录得到的访问令牌，不接受查询参数、Cookie 或请求体里的凭据。其他调用方 MUST 在读请求体之前被拒（GET 与 POST 都按认证出的身份种类判断）：不带令牌、令牌不认识或已撤销 401 `unauthorized`；使用者令牌（含降级成 AI 身份）、普通绑定令牌 403 `forbidden`；以前签给节点的令牌 403 `scope_denied`。角色文件不在或类别不符 403 `role_unavailable`；带了别的角色的预期角色头 403 `role_mismatch`；声明别的身份 403 `actor_mismatch`。被拒的请求 MUST 不读请求体、不执行任何工具，绝不以使用者本人或任何非角色身份执行；网络入口 MUST 永远不返回本机会话的 `credential_missing`。

#### Scenario: 拿使用者令牌来连
- **WHEN** 用使用者令牌请求 `POST /v1/mcp`，请求体是合法的 `tools/call`（`task_list`）
- **THEN** 返回 403 `forbidden`，说明是"网络入口只接受角色凭据"；读取的请求体字节数为 0；操作调用次数为 0

#### Scenario: 不带凭据
- **WHEN** 不带 `Authorization` 请求 `POST /v1/mcp`
- **THEN** 返回 401 `unauthorized`；读取的请求体字节数为 0

#### Scenario: 专用地址提示去登录
- **WHEN** 不带凭据分别 `GET`、`POST` 一个有效的专用地址；再带一个过期的访问令牌请求；再不带凭据请求 `/v1/mcp`
- **THEN** 前三次都是 401 并带 `WWW-Authenticate: Bearer resource_metadata="…"`，过期那次另有 `error="invalid_token"`；最后一次 401 没有这个头

#### Scenario: 令牌只在自己的地址上有效
- **WHEN** 拿专用地址甲的访问令牌请求专用地址乙、`/v1/mcp` 和 `/v1/tasks`；拿手动签发的凭据请求甲
- **THEN** 都是 401，没有执行任何工具；正向对照：拿它请求甲成功

#### Scenario: 地址不能用了
- **WHEN** 请求一个不存在的、过期的或重新生成后作废的专用地址
- **THEN** 都返回相同的 404 `connect_address_invalid`，说明写"这个接入地址不能用了，请让使用者重新生成"

### Requirement: 出错格式与不回显
出错分三种信封：入口与认证的 HTTP 错误用 `/v1` 的信封，机器码在 `error.code`，只有协议版本和新版请求头的错误例外，正文是 JSON-RPC 的 `error` 对象（见"网络入口自己检查请求格式""新版协议"）；旧版协议的方法与方法参数错误是 HTTP 200 的 JSON-RPC `error` 对象，数字码、固定文字、带回 `id`；操作参数错误、未知工具、正常的业务拒绝是 `isError: true` 的工具结果，机器码在结果文档的 `error.code`。内部请求抛错或超过 5 秒 SHALL 变成工具结果 `hub_unavailable`，内部请求回 500 SHALL 变成工具结果 `internal_error`，二者都用固定文字、不转交内部说明；开发包或入口自己抛错 SHALL 返回 HTTP 500 `internal_error` 的 `/v1` 信封；开发包接住处理器内部的异常后会回一个正常的 200 JSON-RPC 错误并带回原始文字，入口 MUST 在传输返回后把不是自己生成的顶层 JSON-RPC 错误统一换成 HTTP 500 `internal_error` 固定文字，不透传 `message` 和 `data`（202 空体和工具结果照常放行）。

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

### Requirement: 网络入口拒绝浏览器来的请求
网络入口 SHALL 在认证之前拒绝任何带 `Origin` 请求头（含空值）的请求，返回 403 `origin_not_allowed`，不回任何 `Access-Control-*` 响应头。这条检查只作用于 `/v1/mcp` 和专用地址。网络入口不检查 `Host`。

#### Scenario: 带来源头的请求
- **WHEN** 带有效角色凭据，分别带 `Origin: http://evil.example`、`Origin: null`、空的 `Origin`、`Origin: http://127.0.0.1:<端口>` 请求 `POST /v1/mcp`；测试推进时钟后再看凭据的最近使用时间
- **THEN** 都返回 403 `origin_not_allowed`，没有 `Access-Control-*` 头；凭据的最近使用时间不变；同样的请求发到 `/v1/tasks` 行为与改动前相同

#### Scenario: 网页会话不能当凭据
- **WHEN** 带有效的网页登录 Cookie、不带 `Authorization` 请求 `POST /v1/mcp`；再带同样的 Cookie 加有效角色凭据、不带 `Origin` 请求
- **THEN** 第一次 401 `unauthorized`；第二次 200（正向对照）

## ADDED Requirements

### Requirement: 旧版协议的方法与参数
信封合法之后，旧版协议的请求：请求的方法不在 `initialize`、`ping`、`tools/list`、`tools/call` 之内 MUST 回 HTTP 200 的 JSON-RPC -32601；这四个方法的参数不符合开发包按方法的模式 MUST 回 HTTP 200 的 JSON-RPC -32602；两者都是固定文字并带回 `id`，不交给开发包。只有操作自己的参数错误走工具结果。

#### Scenario: 操作的参数错误
- **WHEN** 旧版请求调用 `task_show`，`arguments` 里的任务编号是数字；另发一个 `resources/list`
- **THEN** 第一次是工具结果，`isError` 为真，正文说明哪个字段不对；第二次是 HTTP 200 的 -32601

### Requirement: 请求体的大小与格式
请求体 MUST 不超过 2 MiB（否则 413 `body_too_large`，已知长度超限不读请求体，分块超限读到上限即停）；是合法 JSON 且是单个对象（坏 JSON、批量数组为 400 `invalid_arguments`）；按开发包的 JSON-RPC 请求或通知模式是一条合法消息（`params` 不是对象、`id` 不是字符串或整数、缺 `jsonrpc` 等为 400 `invalid_arguments`）。

#### Scenario: 超限与坏正文
- **WHEN** 向 `/v1/mcp` 和一个专用地址各发：声明长度 3 MiB 的正文、坏 JSON、批量数组
- **THEN** 两个地址的结果相同：413、400、400，没有执行任何工具

### Requirement: 新版协议
请求正文的 `_meta` 写明版本 `2026-07-28` 时，网络入口 SHALL 按该版处理：接受 `server/discover`、`tools/list`、`tools/call`，返回带 `resultType: "complete"` 和服务名称版本；`server/discover` 给出支持的版本、能力和服务说明；前两个带 `ttlMs: 0`、`cacheScope: "private"`。请求头的版本、`Mcp-Method`、`Mcp-Name` 与正文不一致 MUST 返回 400、-32020；其他方法 MUST 返回 404、-32601。工具清单、读取的结果和固定的错误 MUST 与旧版逐字节相同；写入在相同的初始数据上各做一次，MUST 得到同样的裁决和字段，领取编号等随机值另外核对。没有这个标记的请求按旧版处理。说明都是固定文字，不带回请求内容。

#### Scenario: 两版同一套工具
- **WHEN** 同一个角色分别用新旧两版拉清单、读一张任务、发一次参数错误的上报；再在两份相同的数据上各领一张任务、各交一次结果
- **THEN** 清单、读取和错误的正文与是否出错逐字节相同；领取和交结果换掉编号与时间后相同，两边的编号都是新的、格式合法

#### Scenario: 头和正文对不上
- **WHEN** 新版请求的 `Mcp-Name` 写 `task_list`、正文调 `task_claim`；另发一个 `ping`
- **THEN** 第一次 400、-32020，没有执行任何工具；第二次 404、-32601

#### Scenario: 真实客户端
- **WHEN** Claude Code 用专用地址登录后连上
- **THEN** 它先发 `server/discover` 得到新版结果，之后一直用新版，能列出工具

### Requirement: 出错说明不带请求内容
错误说明和日志 MUST 不含凭据、自由输入的请求内容、未知工具名和底层异常文字；原有业务错误说明里已经校验过格式的关联编号（任务编号、父任务编号、领取编号）照旧保留，与本机会话逐字相同；未知工具的错误文字是固定的"没有这个工具"（本机会话同样）。超时之后内部处理稍后完成，MUST 不产生第二个响应、不重发内部请求。

#### Scenario: 新版请求里带标记串
- **WHEN** 新版请求分别用不支持的版本、对不上的 `Mcp-Name`、不存在的方法名，各带一个随机标记串
- **THEN** 三次的返回和中枢日志里都没有标记串
