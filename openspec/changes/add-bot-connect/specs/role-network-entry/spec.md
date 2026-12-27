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
网络入口 SHALL 只认 `Authorization: Bearer <凭据>`：`/v1/mcp` 收手动签发的角色凭据，专用地址只收在这个地址上登录得到的访问令牌，不接受查询参数、Cookie 或请求体里的凭据。其他调用方 MUST 在读请求体之前被拒（GET 与 POST 都按认证出的身份种类判断）：不带令牌、令牌不认识或已撤销 401 `unauthorized`；使用者令牌（含降级成 AI 身份）、普通绑定令牌 403 `forbidden`。角色文件不在或类别不符 403 `role_unavailable`；带了别的角色的预期角色头 403 `role_mismatch`；声明别的身份 403 `actor_mismatch`。被拒的请求 MUST 不读请求体、不执行任何工具，绝不以使用者本人或任何非角色身份执行；网络入口 MUST 永远不返回本机会话的 `credential_missing`。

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
请求正文的 `_meta` 写明版本 `2026-07-28` 时，网络入口 SHALL 按该版处理：接受 `server/discover`、`tools/list`、`tools/call`，返回带 `resultType: "complete"` 和服务名称版本；`server/discover` 给出支持的版本、能力和服务说明；前两个带 `ttlMs: 0`、`cacheScope: "private"`。请求头的版本、`Mcp-Method`、`Mcp-Name` 与正文不一致 MUST 返回 400、-32020；其他方法 MUST 返回 404、-32601。工具清单与工具结果 MUST 与旧版逐字节相同。没有这个标记的请求按旧版处理。说明都是固定文字，不带回请求内容。

#### Scenario: 两版同一套工具
- **WHEN** 同一个角色分别用新旧两版拉清单、领一张任务、发一次参数错误的上报
- **THEN** 清单里的工具、工具结果的正文与是否出错逐字节相同

#### Scenario: 头和正文对不上
- **WHEN** 新版请求的 `Mcp-Name` 写 `task_list`、正文调 `task_claim`；另发一个 `ping`
- **THEN** 第一次 400、-32020，没有执行任何工具；第二次 404、-32601

#### Scenario: 真实客户端
- **WHEN** Claude Code 用专用地址登录后连上
- **THEN** 它先发 `server/discover` 得到新版结果，之后一直用新版，能列出工具
