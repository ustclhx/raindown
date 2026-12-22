# Design

## Context

本变更直接接在 `add-role-claims`（下称"上一步"，归档于 `openspec/changes/archive/2026-12-21-add-role-claims/`）后面。上一步的 D2（角色文件现读）、D3（角色凭据：登记表、签发与撤销次序；末尾写明"下个变更的网络入口另定取凭据的方式，但每次调用照样按这里的记录和 D5 的调用者核对"）、D4（`role` 认证方式与按实际命中路由的默认拒绝）、D5（`Caller`）、D6（看不到 = 不存在）、D7（角色会话；末尾写明"网络入口沿用同一个经过核对的 `Caller` 和这里的输出格式……每次调用（含长连接）照样重核"）、D8（8 KB 任务说明）、D9（领取对角色开放）、D13（试单）是起点和约束。现状（路径相对 `packages/`）：

- **监听**：中枢只有一个 HTTP 端口，地址写死为 `127.0.0.1`（`core/src/ledger/protocol.ts` 的 `HUB_HOSTNAME`，`hub/src/serve.ts` 在 Bun 和 Node 下都按它监听；Bun 下 `idleTimeout: 0`），端口来自 `config/hub.yaml`（默认 7477）。
- **鉴权**：`hub/src/server/auth.ts` 的 `hubAuth` 挂在 `/v1/*` 上，在读请求体之前依次核凭据、声明身份、角色身份与在册、预期角色头、命中路由；角色凭据只放行 `ENDPOINTS` 里声明为 `scoped` 且本次请求恰好命中一个模板的接口（`roleRouteDecision`），每次请求现读角色文件、查登记表（`roleRecheck`）。`ENDPOINTS` 现有 58 项，`scoped` 8 项。守卫测试：`hub/test/route-registry.test.ts`（挂载路由与 `ENDPOINTS`、网页路由表双向比较）、`hub/test/role-visibility-guard.test.ts`（`hub/test/guard-harness.ts` 的九种调用方 × 58 个接口；`docs/hub-auth.md` 的表由 `scripts/docs-hub-auth.test.ts` 按行文本逐格对它）。
- **`remote` 标注**：登记表记录可带 `remote: true`（`hub/src/server/tokens.ts`，严格模式），`raindown hub token issue --remote` 可签发；这种令牌在 `/v1` 上一律 403 `remote_not_allowed`。它是为已撤销的 Grok 专用桥预留的，现在没有任何地方接受它。
- **角色会话**：`mcp/src/server.ts` 的 `createRoleMcpServer` 与普通会话共用 `buildServer`；工具清单来自 `roleSessionToolDescriptions(ops, can)`（`core/src/ops/binding.ts`），调用走 `invokeOperation(…, { binding: { kind: 'role', role } })`。操作里一律 `new HubClient(ctx)`；角色绑定时 `HubClient.sendAsRole` 只读 `RAINDOWN_HUB_TOKEN_FILE`、只从 `config/hub.yaml` 取地址、只带 `X-Raindown-Expect-Role`。角色绑定下知识检索与读取也走 `kb-search`、`kb-get`（`core/src/ops/search.ts`），不在本地查。传输只有标准输入输出。未知工具的错误文字现在拼进了工具名（`mcp/src/server.ts` 约 208 行）。
- **MCP 开发包**：`@modelcontextprotocol/sdk` 1.32.2 的 `WebStandardStreamableHTTPServerTransport` 支持无状态、只回 JSON 和预解析的请求体（`handleRequest(req, { parsedBody })`）。已知行为（验收方实测）：提供 `parsedBody` 时跳过它自己的大小检查；接受 JSON-RPC 批量数组；`initialize` 协商版本，后续请求才检查版本头，非法版本的错误文字回显头值；通知返回 202、空体、无 `Content-Type`。
- **有界读取**：`hub/src/server/body.ts` 的 `readLimitedJson` 把声明长度超限、流式超限、坏 JSON 都折成 `invalid_arguments`，调用方分不出 413。
- **角色文件**：读取上限 16 KiB（`core/src/principals/load.ts`）；类型、读取、写入三处都逐字段构造或合并（`types.ts`、`load.ts`、`write.ts` 的 `render` 与 `prepare`），光加模式字段会被写入丢掉。网页角色表单的部件上限是项目上限加 5（`hub/src/ui/role-routes.tsx` 的 `ROLE_FORM_PARTS_MAX`），字节上限 96 KiB（`SMALL_FORM_MAX_BYTES`）。
- **密钥**：中枢的 `secret://` 运行时解析（`hub/src/secrets/service.ts`）在启动时和 `config/` 顶层 YAML 变化时（不递归，去抖后排队解密）重新加载，只扫描 `config/*.yaml` 顶层的引用；脱敏名单不收短于 8 字符的值（`hub/src/secrets/redactor.ts`）。Telegram 通道在创建时解析，刷新时重试，不是每次发送解密。`raindown doctor` 只查文件，没有接中枢的缺失清单。
- **向外发请求**：只有 Telegram 通道；`hub/src/serve.ts` 在 Node 下可按配置打开进程级代理，普通 `fetch` 不保证直连。
- **定时与订阅**：`hub/src/delivery/expiry.ts` 启动立即扫、之后每 30 秒扫一次领取到期；账本事务提交后同步通知订阅者（`hub/src/ledger/store.ts`），重建投影时只通知 `hub.rebuilt`。收件箱 `hub/src/inbox/reactor.ts` 的重启补偿会关掉不处于 `blocked` 的 `task` 来源条目，没有"已领取"关闭分支。
- **指派与领取**：指派了 `assignee` 的待领任务只有该角色和使用者本人能领（其他角色 `assigned_elsewhere`，`core/src/principals/visibility.ts`）；待领任务换手只能 `reassign`（立即产生 `running` 领取），不能原地改指派；`release` 回到原合同指派（`hub/src/ledger/apply.ts`）。`task_list mine=true` 包含项目内未指派的待领任务（`hub/src/ledger/store.ts`）。
- **能建任务的角色**：开了 `task_create` 的角色可以建任务并指给项目里的别的角色（`hub/src/delivery/service.ts` 的 `targetRole`）。

## Goals / Non-Goals

**Goals**
- 一个通用的 MCP 网络入口：任何支持 Streamable HTTP 和固定请求头的 MCP 客户端，带角色凭据连上就得到与本机角色会话相同的工具和返回；它不是新的读写路径，只是把每次调用原样送进现有 `/v1` 接口。
- 一种通用的叫醒：登记一个地址或一条本机命令；只叫醒使用者本人指给它的任务；通知里没有业务内容；通知不影响任何裁决；通知了没来，转给人。
- Claude Code、Codex 经网络入口通过试单；一条命令方式、一个地址方式的叫醒各实测一次。

**Non-Goals**
- 公网、OAuth、多人（proposal"不做"）。
- 让网络入口挡住拿到了角色凭据的存心攻击者：凭据就是这个角色的全部权限。
- 保证通知送达或保证 bot 会来（PRD §6.3）。
- 自动化角色的额度、健康检查（下一个变更）。

## Decisions

### D1 网络入口：现有端口上的 `/v1/mcp`，Streamable HTTP，无状态，只回 JSON

- 路径 `POST /v1/mcp`，挂在中枢现有端口、`/v1/*` 之下，先经过 `hubAuth`。`GET /v1/mcp` 登记为单独的接口，认证之后对角色凭据回 405 `method_not_allowed`（带 `Allow: POST`）。不挂 `DELETE`：未登记的方法照现有规则处理（凭据、身份、角色的前置检查仍先做，角色命中不到模板时 403 `forbidden`，使用者 404）。
- 传输：MCP Streamable HTTP（规范 2025-11-25），每个 JSON-RPC 消息一个 POST；**无状态**——不发 `MCP-Session-Id`，每个请求新建一份服务和传输对象、用完即弃；**只回 JSON**——请求回 `Content-Type: application/json`，通知回 202 空体。只接受单条消息，不接受批量数组。
- 中枢仍只有一个监听：`127.0.0.1:<配置端口>`。

**为什么挂在现有端口**：现有认证、默认拒绝、挂载守卫和"身份 × 接口"守卫表直接覆盖它，新增的只是接口登记。被撤销的 Grok 专用桥选另开端口，理由是"路径级代理配错会把 `/v1` 也暴露出去"；本变更里 `/v1` 的每个接口都要凭据，角色凭据在 `/v1` 上本来就按范围放行，转发整个端口与只转发 `/v1/mcp` 对**角色凭据**能做的事相同——但对网内其他人暴露的东西不同（D5）。

**为什么无状态**：规范安全实践要求"服务端 MUST 校验每个入站请求，MUST NOT 用会话做认证"；无状态时每个 POST 独立经过 `hubAuth`，撤销后下一次调用就被拒，不需要会话表。

**为什么不开 SSE 流**：规范允许 GET 回 405、请求只回 JSON。HTTP keep-alive 上每个请求仍是独立的 POST、独立认证；测试用同一个套接字（以服务端看到的连接标识证明复用）在撤销前后各调一次。

不加会坏什么：没有网络入口，不能在本机起进程的 bot 接不进来；挂在 `/v1/*` 之外就要另写一套认证，出现绕过默认拒绝的旁路。

### D2 怎么执行：同一份操作、同一个服务构造函数，每次调用在中枢内部重走 `/v1`

- `packages/mcp` 把角色会话拆成"建服务"和"接传输"两半：`createRoleMcpServer({ role, can, home, channel? })` 生成工具清单与调用处理；`connectStdio` 照旧；新增 `handleRoleMcpHttp(request, { role, can, home, channel, parsedBody })`，内部新建无状态、只回 JSON 的传输并调用 `handleRequest`；入口在调用前已做完 D4 的全部消息检查，开发包自己的大小、主机名、来源检查不依赖。`packages/hub` 新依赖仓库内的 `@raindown/mcp`。
- `RoleBinding`（`core/src/ops/operation.ts`）加可选 `channel: { kind: 'network'; bearer: string; fetch: (request: Request) => Promise<Response> }`。`HubClient` 在**任何读取之前**先看 `channel`：有就用 `channel.bearer` 作凭据、经 `channel.fetch` 发出，基地址固定 `http://127.0.0.1`，只带 `X-Raindown-Expect-Role`，`home` 显式传入；不读 `RAINDOWN_HUB_TOKEN_FILE`、环境变量和 `config/hub.yaml`。`channel` 的类型与这段行为在同一次合并里加入（第 2 节），中间版本不会出现"接受 channel 却退回读本地凭据"。
- `channel.fetch` 是包了一层的 `app.fetch`：请求不出进程，但完整经过 `hubAuth`、`roleRouteDecision`、路由、可见范围、交付服务和试单观察；每个外层请求建自己的闭包，不共享可变身份。
- **5 秒内一定返回**：`HubClient` 现在把超时信号放进 `Request`（`core/src/daemon/client.ts` 第 263 行起），真实网络下由 `fetch` 响应它，但进程内的 `app.fetch` 不看这个信号，挂住的处理会让工具一直不返回。所以网络通道里，`channel.fetch` 与"读响应体"两步都和同一个超时信号**竞速**：信号先到就立即按"中枢没有及时处理"返回（D4 的映射 ①），不等 Hono 那边结束；那边稍后完成的结果被丢弃，**不二次回复、不自动重发**；不承诺中枢侧写入已回滚（工具说明写"请先查任务状态再决定是否重做"）。测试用受控挂起的内部处理验证：外层只收到一次返回、内部请求只发一次、挂起结束后外层没有第二个响应。
- 入口路由（`hub/src/mcp-entry/route.ts`）在 `hubAuth` 之后：① `auth.kind !== 'role'` 时 403 `forbidden`（GET 与 POST 都按 `auth.kind` 判，不看 `actor`），不读请求体；② 按 D4 读请求体并检查消息；③ 读完后再用 `roleRecheck` 取最新的角色文件与 `can`（`tools/list` 不经内部请求，所以必须在这里取最新）；④ 调 `handleRoleMcpHttp`。异常和内部错误按 D4 的"出错映射"处理，任何一类都不把底层文字带给客户端。
- **两层检查**：
  - 小范围导入守卫（`hub/test/mcp-entry-imports.test.ts`）：`hub/src/mcp-entry/` 只许导入 `@raindown/mcp`、`hono`、本目录、`../server/auth.ts`、`../server/body.ts`；不许账本、交付、知识、角色服务模块。带违规夹具。
  - **按工具的运行测试**（主要证据）：给 `channel.fetch` 包一层记录器，逐个调用六个工具和开启能力后的 `task_create`，断言每个工具产生的内部请求的接口名、次数、`Authorization` 是否等于外层凭据（布尔）、预期角色头是否等于角色（布尔）都符合一张期望表；对内部请求注入 403，断言工具返回该错误、没有改走本地（本地凭据文件不存在、本地账本文件未被打开）。知识：在允许项目和不可见项目各放一条带标记的知识，断言检索结果里没有不可见项目的标记、用同一个条目编号在两份数据里读取（一份不可见、一份不存在），完整返回逐字相同。另测任务说明 8192 字节上限和历史分页游标经网络入口同样生效。以后新增的角色工具没有期望行，这个测试失败并写明"新角色工具 <名字> 要在网络入口路由表里登记它会请求哪些接口"。

**为什么不直接调服务层**：那要在入口里重拼 `Caller`、重做可见范围、试单观察和出错规则，等于第二套实现。重走 `/v1` 让同一套裁决成为构造上的事实；进程内多一次 HTTP 层处理的耗时**待测**（第 2 节量一次写进合并请求）。

不加会坏什么：不拆"建服务"和"接传输"，两条入口的工具清单和返回迟早不一样；只有导入检查时，操作函数在检查目录之外改成本地读也照样通过。

### D3 凭据怎么带、各种令牌的结果、缺凭据时保证什么

**怎么带**：只认 `Authorization: Bearer <角色凭据>`，与 `/v1` 其他接口同一个认证函数。不接受查询参数、Cookie 或请求体里的凭据，不另发"网络凭据"。

**各种调用方的结果**（守卫表里三行；与默认请求头、合法 `tools/list` 请求体和 `Accept: application/json, text/event-stream` 一起发）：

| 调用方 | `POST /v1/mcp` | `GET /v1/mcp` | `POST /v1/roles/:id/wake-test` |
|---|---|---|---|
| 带 `Origin` 请求头（含空值，不论凭据） | 403 `origin_not_allowed`（认证之前） | 同左 | 不适用（不经网络入口的来源检查，按下面各行） |
| 不带令牌、令牌不认识或已撤销 | 401 `unauthorized` | 401 | 401 |
| 使用者令牌（不声明身份） | 403 `forbidden` | 403 `forbidden` | 200（试发结果） |
| 使用者令牌降级成 AI 身份 | 403 `forbidden` | 403 `forbidden` | 403 `user_only` |
| 普通绑定令牌（历史记录夹具） | 403 `forbidden` | 403 `forbidden` | 403 `user_only` |
| 节点令牌 | 403 `scope_denied` | 403 `scope_denied` | 403 `scope_denied` |
| 唤醒令牌 | 403 `forbidden` | 403 `forbidden` | 403 `user_only` |
| 派工令牌 | 403 `forbidden` | 403 `forbidden` | 403 `forbidden` |
| 角色凭据 | 200（JSON-RPC 结果，非空且正确）；角色文件不在或类别不符 403 `role_unavailable`；别的角色的预期角色头 403 `role_mismatch`；声明别的身份 403 `actor_mismatch` | 405 `method_not_allowed` | 403 `forbidden` |

`wake-test` 一行的具体码在第 3 节实现前按现有 `user_only` 与默认拒绝规则逐格核对；与上表不同时以现有规则为准并改表，不为它改规则。

**缺凭据**：本机会话能做到"不发请求"；网络入口的客户端不是 Raindown 的程序，对应的保证在中枢一侧：**不带或带错凭据的请求在读请求体之前被拒，不执行任何工具、不打开任何数据、不写账本；绝不以使用者本人或任何非角色身份执行**。测试用读取计数和操作调用计数证明（不以"账本没动"代替）。

**同一份凭据每次调用认证多次**：外层一次，内部每个请求一次。登记表里只有 `last_used_at`（每次成功认证写当前时间、去抖落盘），多写结果仍是"最近一次使用的时间"；没有按次计数或扣费。以后若加按次计数，只数外层请求。注意 `last_used_at` 不是"每次读写都有记录"：成功的读不进账本，这与本机会话相同，不在本变更扩大。

**撤销**：在内存里先生效，下一个外层 POST 就是 401。调用进行中的撤销按真实调用链测：`raindown_report` 只发一次 `tasks-report`，测试在外层认证通过、内部请求发出前撤销，断言内部 401、工具返回 `unauthorized`、没有新结果单；另测上报接口读完内部请求体之后的复核（`hub/src/worker-report/routes.ts`）。已经成功提交的结果单不因之后的撤销失效。

### D4 只有网络入口才有的风险与出错格式

| 风险 | 怎么挡 | 依据 | 怎么测 |
|---|---|---|---|
| DNS 重绑定、浏览器跨站请求 | `Origin` 检查以精确路径的中间件注册在 `/v1/*` 认证之前，只作用于 `/v1/mcp`；请求头**存在**（含空值）就 403 `origin_not_allowed`；不回任何 `Access-Control-*` | MCP 规范 2025-11-25 Transports 的 Security Warning（MUST 校验 `Origin`） | `http://evil.example`、`null`、空值、`http://127.0.0.1:<端口>` 四种都 403；推进时钟后凭据的最近使用时间不变；其他路径带 `Origin` 的行为不变 |
| 浏览器带着凭据过来 | `hubAuth` 只认 Bearer，网页会话 Cookie 在 `/v1` 上无效 | 现状 | 带有效网页 Cookie、不带 Bearer：401；带 Cookie 且带有效 Bearer、不带 `Origin`：200（正向对照） |
| 主机名伪造 | 不检查 `Host`：经私有网络转发时会变成转发方的名字；重绑定已由 `Origin` 拒绝挡住 | 同上 | 不同 `Host` 结果相同 |
| 超大请求体 | 2 MiB 上限；`readLimitedJson` 改为保留失败原因（`too_large` / `invalid_json`），旧调用方仍按原规则映射成 `invalid_arguments`，网络入口把 `too_large` 映射成 413 `body_too_large` | 现状做法 | 已知长度超限、无长度分块超限、坏 JSON、恰好 2 MiB 的合法边界各一例；断言读取字节数和操作调用次数 |
| 把"有效 JSON"当成有效协议 | 入口在交给开发包前按下面"消息检查"的顺序自己判，开发包只收到已确认合法的单条消息 | 规范 Transports 与 Protocol Version Header；开发包实测（下文） | 下文每一类各一例 |
| 出错时回显请求内容 | 见下面的出错映射；未知工具的错误文字改成固定的"没有这个工具"（本机会话一起改） | 上一步"出错说明不回显请求里的键和值" | 三种信封各有一例带随机标记串（见下文），响应的错误说明里没有它；捕获的中枢日志只比较"是否含标记"的布尔值；合法的 `id` 原样带回 |
| 凭据进日志或错误 | 入口不记录请求头和请求体；`channel.bearer` 只在这次请求的内存里；`fhr_` 已有高置信遮蔽规则 | 现状 | 让工具失败、内部请求失败、开发包抛错，在子进程里捕获全部输出（含异常栈），找不到凭据明文和它的摘要 |

**开发包实测**（仓库里的 `@modelcontextprotocol/sdk` 1.32.2，`WebStandardStreamableHTTPServerTransport`、无会话、只回 JSON、每次新建角色服务、读完请求体后传 `parsedBody`；规划时在临时目录里跑过）：

| 消息 | 开发包自己回的 |
|---|---|
| `initialize` | 200 JSON |
| `notifications/initialized`（无 `id`） | 202，空体，没有 `Content-Type` |
| 未知方法，带 `id` | 200，JSON-RPC -32601 `Method not found`，带回 `id` |
| `tools/list` 的 `params` 是数组或 `null` | **400**，JSON-RPC -32700，`id` 为 `null` |
| `tools/list` 的 `cursor` 是数字、`tools/call` 的 `name` 是数字 | 200，JSON-RPC -32603，文字是开发包的校验详情 |
| `task_claim` 缺 `id` 参数 | 200，工具结果 `invalid_arguments` |
| 未知工具 | 200，工具结果，文字回显了工具名 |
| 批量数组 | 接受并逐条处理 |
| `MCP-Protocol-Version` 头不支持 | 400，JSON-RPC -32000，文字回显了头值 |

这些都在开发包内部处理，入口外层的 `catch` 收不到，所以不能靠"开发包出错再改写"。开发包导出的 `JSONRPCRequestSchema` 对 `params` 为数组或 `null`、小数 `id` 判否，对 `cursor` 是数字判是（参数类型只有 `ListToolsRequestSchema`、`CallToolRequestSchema` 这类按方法的模式才判否）。

**消息检查**（按顺序，前一步不过就不做后一步）：
1. `Content-Type` 是 `application/json`，否则 415 `unsupported_media_type`；`Content-Encoding` 省略、留空或只写 `identity`（不区分大小写）时照常，其他编码或编码列表同样 415，不解压、不读请求体（RFC 9110）；`Accept` 同时含 `application/json` 和 `text/event-stream`，否则 406 `not_acceptable`；`MCP-Protocol-Version` 头存在时必须在开发包的 `SUPPORTED_PROTOCOL_VERSIONS` 里，否则 400 `invalid_arguments`（入口自己判，开发包回显头值的路径走不到）。
2. 读请求体（D4 上表的 2 MiB）；坏 JSON、不是单个对象（含批量数组）都是 400 `invalid_arguments`。
3. **信封**：用开发包的 `JSONRPCRequestSchema` 或 `JSONRPCNotificationSchema` 判，二者都不符（缺 `jsonrpc`、`params` 不是对象、`id` 不是字符串或整数、是响应消息等）→ 400 `invalid_arguments`，固定文字"不是合法的 MCP 请求"。
4. **方法**：请求的 `method` 只认 `initialize`、`ping`、`tools/list`、`tools/call`；别的方法由入口回 200 JSON-RPC -32601、固定文字"没有这个方法"、带回 `id`。通知只认 `notifications/initialized` 与 `notifications/cancelled`，其他通知照规范回 202 空体、不处理。
5. **方法参数**：用开发包按方法的模式（`InitializeRequestSchema`、`PingRequestSchema`、`ListToolsRequestSchema`、`CallToolRequestSchema`）判，不符 → 200 JSON-RPC -32602、固定文字"参数格式不对"、带回 `id`；不交给开发包。
6. 交给 `handleRoleMcpHttp`。只有**操作自己的参数**（`tools/call` 的 `arguments` 按操作的 zod 模式不符）走工具结果的 `invalid_arguments`，与本机会话一样；未知工具名是工具结果、固定文字"没有这个工具"。

**出错映射**（实现与测试都按这张表；任何一类都不把底层异常文字、凭据、自由输入的请求内容和未知工具名带给客户端）：

| 来源 | 客户端看到的 |
|---|---|
| 入口与认证（上面第 1–3 步、401、403、405） | HTTP 错误码，`/v1` 信封 `{ ok: false, error: { code, message } }`，固定文字。认证只有一套裁决，有些说明按身份拼出来；从入口出去时按错误码换成固定说明（`hub/src/mcp-entry/text.ts`，认证层每个码都要有一句，`test/mcp-entry-auth-text.test.ts` 守着），码与状态不变、去掉 `details`，别的接口不变。这一层没有可信的 `id`，不造 JSON-RPC 错误 |
| 消息合法但方法或方法参数不对（第 4、5 步） | HTTP 200，JSON-RPC `error`：数字码（-32601 / -32602）、固定文字、带回 `id` |
| 操作参数错误、未知工具、正常的业务拒绝（内部请求回 4xx，如 `not_found`、`claim_stale`、`forbidden`） | HTTP 200，工具结果 `isError: true`，正文是与本机会话相同的 JSON 文档，机器码在 `error.code`，说明是服务原有的说明。原有说明会带上已经校验过格式的关联编号（例如"任务 <编号> 不存在"、父任务编号、领取编号，`delivery/service.ts` 第 539–543、895 行），这是允许的，与本机会话逐字相同；本变更不改本机会话现有的输出 |
| ① 内部请求抛错或超时（`HubClient` 吞掉抛错返回 `hub_unavailable`） | 工具结果 `isError: true`，`error.code` 为 `hub_unavailable`，固定文字"中枢这次没有及时处理，请先查任务状态再决定是否重做"（网络通道换掉本机那句"请运行 raindown daemon status"） |
| ② 内部请求回 500（`hub/src/app.ts` 的 `onError` 把 `err.message` 遮蔽后放进说明） | 工具结果 `isError: true`，`error.code` 为 `internal_error`，固定文字"中枢内部出错"；网络通道不转交内部说明 |
| ③ 开发包或入口自己抛错 | HTTP 500，`/v1` 信封 `internal_error`，固定文字 |
| ④ 处理器内部抛错被开发包接住 | 开发包把异常的 `message` 和 `data` 放进一个**正常的** HTTP 200 JSON-RPC 错误（`shared/protocol.js` 第 417–430 行，码多为 -32603），外层 `catch` 收不到。所以入口在传输返回之后检查响应：凡是顶层 JSON-RPC `error` **不是入口第 4、5 步自己生成的**，一律换成 HTTP 500 `/v1` 信封 `internal_error` 固定文字，不透传 `message` 和 `data`；202 空体和工具结果（`isError: true`）原样放行 |

守卫测试按这三种信封各自取码。"不回显"只约束错误说明和日志，不禁止带回协议的关联 `id` 和上面允许的已校验关联编号。两种抛错各做一个带标记的反例：让 `tools/list` 的处理器内部抛出含标记的异常（④，验证不是 200、没有标记）；让传输的 `handleRequest` 本身抛出（③）；不能只替换最外层函数。

**标记串测试**：三种信封各至少一例：信封层（坏 JSON、`params` 为数组、不支持的版本头）、JSON-RPC 层（未知方法、`cursor` 为数字）、工具层（未知工具名、操作参数错误、让内部处理抛出含标记的异常 ②、受控挂起 ①、让传输本身抛出含标记的异常 ③、让处理器内部抛出含标记的异常 ④），方法名、参数、头值、异常消息里放同一个随机标记串；断言响应里没有它，捕获的日志里"含标记"为假。另有成功对照：无 `id` 的 `notifications/initialized` 回 202 空体；恰好 2 MiB 的合法 `tools/call`（调 `task_list`，用 JSON 允许的空白把请求体补到恰好 2 MiB）**断言这个操作确实执行了一次、返回预期结果**，不只看"没有 413"。

**不加**：主机名白名单、限流、会话、推送流、厂商标记头判断、CORS 响应头。

### D5 只监听本机；私有网络由使用者自己转发；去掉 `remote`

**监听**：仍只监听 `127.0.0.1`，不加监听地址配置。`docs/private-network.md` 写：
- 推荐用私有网络工具的"只在网内发布"功能**只转发 `/v1/mcp` 这一个路径，且保留原路径**；SSH 本地转发会转发整个端口，网内能连到这个端口的人还能看到健康检查、网页登录页和其他接口（仍要凭据），暴露面比只转发路径大；
- 转发层要设读超时（中枢在 Bun 下关闭了空闲超时，半途停发的连接会一直占着）；
- **不要用把服务发布到公网的功能**；
- 地址怎么改进配置、怎么确认能通。

**去掉 `remote` 标注（BREAKING）**：登记表的读取模式本来就是严格的（`tokens.ts`），删掉 `remote` 字段后带它的记录（`true`、`false`、已撤销的都算）自然校验失败、中枢拒绝启动。失败说明只在诊断时按问题路径取出已校验的记录编号，写"登记表里有已不再支持的远程令牌记录：<编号>…。请先备份登记表，再把这几条记录**整条**删掉后启动；确实还需要的，按现在的规则重新签发"；**不另写兼容解析，不自动改写登记表**，也不建议移走整个登记表。

**为什么必须删整条、不能只删字段**：`tokens.ts` 第 413–432 行按摘要和撤销状态找记录，原来 `auth.ts` 第 388–396 行对 `remote: true` 的记录在本机端口一律回 `remote_not_allowed`。只删掉 `remote` 字段，这条没撤销的旧凭据就变成普通的本机绑定，原来在本机端口被拒的值从此能用。删整条记录则这个值彻底失效。

测试（第 1A 节）：登记表里放一条原先因 `remote: true` 被拒的有效记录和一条无关的节点令牌记录，启动失败、文件逐字节不变；照说明备份并删掉那整条后启动成功，**原先被拒的值仍是 401**，节点令牌照常能用。`remote: false` 的记录、已撤销且带 `remote` 的记录也各验一次拒绝启动和文件不变。

删除清单：
- 代码：`core/src/ledger/protocol.ts` 的公开令牌视图与签发条件、`issueTokenRequest.remote`、错误码 `remote_not_allowed`、`AuthInfo.bound.remote`；`hub/src/server/tokens.ts` 的字段、公开视图、签发与列表；`hub/src/server/auth.ts` 的分支；`cli/src/commands/hub.ts` 的 `--remote` 与列表列；
- 文档：`docs/hub-auth.md` 各处、`docs/executors.md` 的远程令牌说明、`docs/agent-access.md` 的历史实测记录（改为说明已移除）；`scripts/docs-hub-auth.test.ts` 的调用方列；
- 测试：`cli/test/{hub-tokens,mcp-role,roles-cli}.test.ts`、`hub/test/{guard-harness.ts,actor-tokens,role-visibility-guard,role-visibility-reads,kb-routes,role-trial,roles-manage,supervisor-task-create}.test.ts` 逐处处理；过去靠 `remote` 造普通绑定的夹具改成直接写历史记录；保留"带 remote 的记录拒绝启动"的测试。
- "代码和文档里零匹配"只针对令牌语义：`git push --remote` 一类的 git 参数（`core/test/policy.test.ts`）、远端节点、执行配置的身份模式 `remote:*`、反例测试和历史记录不算。

### D6 工具集合与说明同出一源；清单按当前能力

- `tools/list` 由 `roleSessionToolDescriptions(ops, can)` 生成，`tools/call` 走同一个 `buildServer` 处理。网络入口每次 `tools/list` 按这次请求读完后 `roleRecheck` 得到的最新 `can`；本机会话启动时定一次。中枢不推送清单变化。
- **相同的检查**：工具清单逐字节相同（先断言两边非空、名单符合期望）；**稳定读取和固定错误**逐字节相同（`task_list`、`task_show` 可见与不存在、`kb_search`、`kb_get`、参数错误、对失效领取的 `raindown_report`）；**成功的写**不比两次返回（重复领取的领取编号、重复交单的序号本来就不同），改为分别在两份相同的数据上各做一次，断言同一裁决、同一事件类型序列。"相同"不足以证明正确，所以每项另有期望值断言。
- 同时两个角色各连一次、调用期间改能力、调用期间撤销，结果互不影响。

### D7 叫醒方式：写在角色文件里

**格式**（`config/principals/<标识>.yaml`，strict）：

```yaml
wake:                      # 不写：自己来。写了：收通知
  url: http://127.0.0.1:8787/raindown   # 二选一：调用这个地址
  # authorization: secret://bots/routine   # 可选，只能和 url 一起写
  # command: [/Users/me/bin/poke-bot, --quiet]   # 二选一：执行这条本机命令
  pickup_minutes: 15       # 通知后多久没来领就转给你，1–1440 的整数，缺省 15
```

- `url`：`http:` 或 `https:`，不超过 2048 字符，不带用户名密码、不带片段。
- `authorization`：只能和 `url` 一起写，值必须恰好是 `secret://<路径>`；写了它时 `url` 必须是 `https:`，或主机是**数字回环地址**（`127.0.0.0/8` 的点分十进制、`[::1]`）。`localhost` 和其他主机名都不算回环。判断和发送用同一个解析后的 URL 对象（D10）。
- `command`：程序加**最多 15 个参数**（共 1–16 项），每项 1–512 字节（UTF-8）、不含 NUL 和换行，全部项合计不超过 4096 字节；第一项是绝对路径。不做任何占位符替换。**4096 字节只是输入上限，不推出文件大小**：规划时用仓库的 `yaml.stringify` 实测，程序 1 字节加 8 个各 500 字节的 U+0001 参数（输入 4001 字节，满足上面的字符和字节条件）序列化后 17319 字节，单这一个数组就超过 16 KiB；15 个由 `"\` 重复 130 次组成的参数（输入 3902 字节）序列化后 4021 字节。所以最终以下面的完整序列化检查为准。
- `url` 与 `command` 恰好一个。
- **写前按最终序列化的字节数校验**：`write.ts` 渲染出完整文件后，超过 16 KiB 就拒绝（`invalid_role`，说明"叫醒命令转义后太长"或哪一项太长），文件和 `config/` 提交都不变。测试各一次：普通上限（15 个参数、合计 4096 字节的可打印文字）写入后能读回且原样交给进程；上面那组控制字符参数输入合法但转义后超限，被拒、原文件和提交都不变。

**读写约定**：`principalFile`、`load.ts` 的构造、`write.ts` 的 `render` 与 `prepare` 都加 `wake`，改其他字段时 `wake` 原样保留（测试：改名字、项目、能力、领取时长后 `wake` 仍在；上限样例写入后能读回；超限时文件与提交不变）。

**编辑语义**（一个 core 函数 `applyWakeEdit(旧值, 输入)`，命令行、接口、网页都调它）：
- 没提供任何叫醒项：保持原值。
- 显式选"自己来"（`--wake-self` / 网页选"自己来"）：清除 `wake`。
- 只给 `pickup_minutes`：保留原目标，只改时长；原来是自己来则 `wake_not_configured`。
- 给了地址或命令：**整体替换**目标；没给时长时沿用原时长（原来没有则 15）。
- 给地址时必须同时明确鉴权：`--wake-auth=secret://<路径>` 或 `--wake-no-auth`，二者恰好一个；地址变了**绝不**沿用旧的 `authorization`。
- 孤立或混用的参数（`--wake-arg` 没有 `--wake-command`、`--wake-auth` 没有 `--wake-url`、地址与命令同给、与 `--wake-self` 同给）一律用法错误。
- 网页表单：显示当前设置（只读文字），输入框一律留空；选项是"保持不变 / 自己来 / 地址 / 命令 / 只改时长"，提交只带所选方式的字段，**不用隐藏字段带回旧地址或旧命令**；旧页面在别处改过之后再提交，也只会写入这次表单里明确填写的内容。表单部件上限加 21（方式、地址、鉴权、无鉴权、命令、时长 6 个固定部件，加 15 个参数）；第 16 个参数明确拒绝（`invalid_role`，说明"命令最多 15 个参数"），不静默截断。

**写入时查密钥**：对 `wake.url` 与 `wake.command` 每一项跑 `findHighConfidenceSecrets`（建任务拒绝疑似密钥的同一套高置信规则），命中 `invalid_role`，说明写"地址或命令里像是有密钥（<规则名>）。请改用 authorization 引用，或让你信任的脚本从安全的位置读取密钥"，不回显命中的值。这套规则只认带厂商前缀、格式明确的凭证，适合用来拒绝；**它不能保证发现**查询串或参数里没有前缀的自定义密钥，这部分靠向导提醒。`raindown doctor` 用同一套规则查手改的文件。

**谁能改**：只有使用者本人——网页角色页、`raindown role add|edit`、接口（本人专用）、手改文件。角色凭据调角色管理接口一律 `forbidden`。网页能写叫醒命令，等于能让中枢以使用者身份运行任意命令，它靠三项现有保护：① 网页会话 Cookie `httpOnly`、`SameSite=Strict`、路径 `/ui`；② 每个写表单先过 `sameOrigin`（`Origin` 必须存在且等于中枢自己的本机地址，`Sec-Fetch-Site` 存在时必须是 `same-origin`，否则 403 `origin_denied`）；③ 角色页全部写操作（含"试一次叫醒"）经 `role-routes.tsx` 的同一个 `write` 包装。第 6 节用测试钉住。同一系统用户下的本机程序能直接改文件，在 PRD §11.2 之内，网页和文档写明"能改角色文件的程序，也能让 Raindown 替你运行任意命令；只登记你信任的程序"。

**谁看得到**：叫醒设置和最近记录只出现在本人专用的响应里。角色的会话绑定视图（`hub/src/app.ts` 显式选字段）、任务历史、工具输出里都没有命令、地址、引用和最近记录——测试逐项断言。

**何时生效**：
- 对**之后进入待领**的任务生效：是否叫醒、到点要不要转人，按任务进入待领那一刻记下的事实（D8、D13）；之后改叫醒方式、删角色、撤凭据，不改变已经在等的任务的计时。从自己来改成收通知，之前已经在等的任务不叫醒、不计时。
- 地址和命令本身（"怎么叫"）在每次发送时现读：改了地址，下一次发送就用新地址。
- 提问被回答、结果单被退回的叫醒没有入队记录，按当时的角色文件决定发不发；没来由领取到期兜底。

**为什么加 `authorization`、只加这一项**：托管 bot 的触发地址大多要 `Authorization: Bearer <key>`（Grok Bot 的 routine 触发文档明确要求，D17）。只支持这一个头、只接受 `secret://` 引用：角色文件和 git 历史里没有密钥。不支持任意自定义请求头、不做签名；别的鉴权形式用命令方式。

**`wake` 不是保留名**：核对过命令和网页路径——命令行的角色标识总在固定子命令之后（`raindown role wake <标识>`、`raindown role show <标识>`），网页与接口是 `/roles/:id/wake-test`，叫 `wake` 的角色不会和它们冲突。所以不新增保留名，已有的角色、登记表记录和账本合同不受影响。

### D8 什么算"有活"：只叫醒使用者本人指给它的任务

**入队时记下"叫醒谁、等多久"**：任务进入待领的三种事件——`task.created`（交付任务，含试单主任务）、`task.requeued`（使用者重试）、`task.handed_off` 的 `release`——由中枢在写入时按当时的角色文件计算，可选地带一个字段：

```ts
wake_plan?: { role: PrincipalId; pickup_minutes: number }   // 中枢计算，调用方不能提供
```

只有同时满足时才写：① 任务有 `assignee`（`release` 时是回到的原合同指派）；② 该角色此刻文件合法且登记了 `wake`；③ **这次写入的调用方经现有判定是使用者本人**；④ 不是试单的对照任务。`pickup_minutes` 取当时文件里的值。没写的任务（没指派、指派给自己来的角色、角色或其他身份写的入队事件）不叫醒、不计时。

**"是不是本人"用现有的调用方判定，不猜**：`hub/src/principals/caller.ts` 第 13–27、52–75 行的 `callerFrom` 与 `delivery/service.ts` 第 191–210 行已经把调用方分成三类，直接用它的结果：
- **本人**：网页会话（`USER_CALLER`）、没有降级的本人令牌（命令行与本机接口）；
- **其他**：降级成 AI 身份的本人令牌、普通绑定、主管（派工令牌），一律不写计划；
- **角色**：角色凭据，含"代你交"的代交凭据——仍是角色，不写计划。
不看任务上的 `owner`、`requested_by`、提交渠道或凭据类别来推断。用本人令牌运行的程序仍被当作本人：这个条件只截断"角色建给角色"的链路，不证明有人亲自在操作，文档照实写。

**写入点**（全部接上，各节文件清单按这张表）：

| 写入点 | 位置 | 怎么接 |
|---|---|---|
| 普通建任务 | `hub/src/delivery/service.ts` 第 708–753 行 | 调用方由已有的 `Caller` 传入；草稿上带计划 |
| 本人重试 | `hub/src/ledger/tasks.ts`（`retryDelivery`） | 见下面"先读后写" |
| 换手与放回（`release`） | `hub/src/delivery/service.ts`（`handoff`） | 见下面"先读后写"；`reassign`、`takeover` 不写计划 |
| **试单** | `hub/src/principals/trial.ts` 第 282–333 行**自己调 `appendMany`**，两条都由 `user` 写，主任务有指派（`core/src/principals/trial.ts` 第 53–67 行） | 用试单开始时已加载的角色文件，**只给主任务**写计划；对照任务不写；试单主任务不计没人来领（D13）；上一轮试单的结束事件不触发叫醒 |
| 提问被回答、结果单被退回 | `hub/src/ledger/tasks.ts` 第 1628–1684 行（同批 `replied`/`unblocked`）与退回处理 | 不是入队，不写计划；是否叫醒见下表，按同一判定只在本人操作时叫醒 |

`EventInput` 草稿本身没有 `actor`（`ledger/store.ts` 第 2802–2857 行从批选项逐条赋值），所以算计划的函数**显式接收**已经确定的调用方或本条的 `actor`，不从草稿推断。

三个外部请求模式（`core/src/ledger/protocol.ts` 第 644–654、740–775、1188–1191 行）都是 strict，保持不变，**不把 `wake_plan` 加进请求**；夹带它的建任务、重试、换手请求被拒、账本序号不变。试单接口（`principals/routes.ts` 第 95–96 行）不读请求体，外部传的值不起作用。

**先读后写**（重试与放回）：`retryDelivery` 现在是同步事务，换手只为 `reassign` 异步加载目标角色。改成：读文件前先记下这张任务相关事件的序号（重试记最近一次 `task.failed`，放回记最近一次领取、换手、提问、回答、交单、退回、领取到期中的最后一条），再在事务外按**原合同指派**异步读角色文件（只读这一个角色），读完后在同一个写事务（`withTaskSnapshot`）里**重新取**任务、状态、所见领取与结果单，并比较这个序号，条件都成立才用事务里的写入器一次写入；事务里不 `await`。不用时间戳（同一毫秒分不开）也不用全局序号（无关任务也会变）。读文件期间状态变了（别人先领了、先取消了、被另一次重试放回后又领走并再次失败、持有人用同一领取提问）就按现有规则拒绝，不写半截。测试：原指派 `aa` → 本人转给 `bb` → 本人 `release` 回到 `aa`，计划用此刻 `aa` 文件里的时长；原来没有指派的任务放回后没有计划；读文件失败后再试一次成功（放回、重试各一例）；读文件期间任务被领走、被另一次重试后领走并再次失败、持有人用同一领取提问；没有并发变化时进行中、等回答、等验收三种状态都能放回。

**夹带与校验**（账本一侧，第 1C 节）：校验器只核对**可重放的历史事实**：`wake_plan` 只能在交付任务上、`role` 等于合同指派（`release` 时等于原合同指派）、写入者 `actor` 是 `user`、分钟是 1–1440 的整数、不是对照任务。分别验没有指派、`takeover`/`reassign` 带计划、托管任务、非本人写入、对照任务、分钟越界、角色不符都被拒。校验器不要求旧事件补这个字段，也不能凭历史证明当年文件里写的是什么——"该写却没写"由各写入点的场景测试抓。

**叫醒谁**（纯函数 `wakeTargets(event, task, principals)`，`core/src/principals/wake.ts`）：

| 事件 | 叫醒谁 |
|---|---|
| 带 `wake_plan` 的入队事件 | `wake_plan.role`（发送时现读它的地址或命令） |
| `task.handed_off` 的 `reassign`（使用者转给某个角色，立即产生 `running` 领取） | 新领取的角色，若它此刻登记了 `wake` |
| `task.unblocked`，且回答来自使用者本人 | 有效领取的持有角色，若它此刻登记了 `wake` 且看得见任务 |
| `task.returned`（使用者退回） | 有效领取的持有角色，同上 |
| 其他 | 无 |

持有角色按**有效领取人**算，不按原合同指派（两者可能不同：转过手的任务）。

**为什么只叫醒指派、只认使用者的动作**：
- 没指派的任务会同时叫醒项目里所有 bot、谁快谁领，其余白跑一次（托管 bot 每次运行都计额度）；人打算自己做的任务也会被抢走。
- **循环**：开了建任务能力的角色可以建任务指给别的角色。设想两个托管 bot aa、bb 都开了建任务能力，aa 的说明里写"做完给 bb 开一张复核任务"，bb 的写"发现问题给 aa 开一张修复任务"——若角色建的任务也叫醒对方，两者会互相触发、没有上限（Grok routine 每小时最多 300 次，每次计费）。合并（D12）只限制同一时刻并发，不限制总数；建任务能力默认关闭、只有使用者能开，挡不住使用者开了之后的循环。最小的做法就是上面的条件 ③：**只有使用者本人的动作才叫醒 bot**（PRD §7 的"一跳"）。角色建给别人的任务照常待领、对方自己来时能看到并领取，只是不叫醒、不计时；使用者想让它被叫醒，可以在任务页换手转给它。按次额度留给下一个变更。

所以**角色建给别的角色的任务既不叫醒、也不会在没人来领时转给你**：任务页的提示按**最近一次入队**判断：只在本轮由角色建单、且仍在首轮待领（之后还没有过重试或放回）时写"这张任务是<角色>建的，不是你本人建的：Raindown 不会通知指给的角色，到时间没人领也不会转给你。"；本人放回或重试之后这一轮由本人写入，照常记计划、通知和到时转人，提示消失。`docs/roles.md` 同样写明。现有角色没有换手权，按上面的入口正常操作，找不到能让两个角色互相叫醒的链路。测试：本人建单正例；降级身份和主管建单不写计划；代交凭据的角色获准建单但没有计划；`aa`、`bb` 轮流互建若干张，接收端零通知、没有一张计时；随后本人把其中一张转给 `bb`，`bb` 恰好被叫醒一次。

判定集中在 `wakeTargets` 和写 `wake_plan` 的一个函数里，叫醒发送（D12）、超时检查（D13）都只读它们的结果。

### D9 通知内容：只有"有活"和角色标识

**地址方式**：`POST <url>`，应用设置的请求头只有 `Content-Type: application/json`、`User-Agent: raindown/<版本>`、登记了 `authorization` 时的 `Authorization: Bearer <密钥值>`；请求体恰好是 `{"type":"raindown.wake","version":1,"role":"<角色标识>"}`。运行时自动加的传输头（`Host`、`Content-Length`、`Connection`、`Accept`、`Accept-Encoding` 等）单列一张允许名单，测试只要求"其余请求头都在允许名单内"。

**命令方式**：执行登记的 `command`，不追加参数、标准输入为空、不设任何 Raindown 变量。

**绝不能有**：任务编号、目标、上下文、项目名、交付约定、知识、Raindown 凭据或令牌、中枢地址、使用者信息、事件类型。唯一允许的密钥是使用者为这个地址登记的 `authorization` 解析出的值，且只在 `Authorization` 头里。测试断言应用设置的头及其值、完整请求体、实际目的地址；任务目标、项目名、知识正文、凭据里放随机标记串，断言都不出现。

不给任务编号：一次通知可能对应几件事（D12 合并）；bot 来了本来就要问中枢；通知会经过 Raindown 管不到的地方。

### D10 地址方式：中枢替人发请求

- **只解析一次**：用 WHATWG `URL` 解析登记的地址，按 `protocol` 和规范化后的 `hostname`（小写、去尾点，IPv6 带方括号）判断是否数字回环，端口单独看；同一个对象用于发送。主机名不再解析一次来判断回环。
- **明确直连**：在 Bun 和 Node 下都用不经代理的发送方式（`node:http`/`node:https` 的 `request`，显式传入新建的 `Agent`；实现若选别的方式，必须通过同一组测试）。测试在设了 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 环境变量和进程级代理时，请求仍直达接收端、代理收不到任何连接，特别覆盖带鉴权的回环请求。
- **鉴权**：每次发送前从中枢的密钥服务内存里取 `authorization` 的值；取不到、为空或含不合法的请求头字符时**不发**，结果记为 `secret_missing`（不合法也记这个，说明不同）。
- **不跟随跳转**：3xx 记为 `redirect_refused`，因此 `authorization` 不会被带到登记之外的主机。
- **拿到状态码即结束**：收到响应头就取消响应体，不读内容、不记录响应头；2xx 记为成功，其余记为 `http_<码>`。总超时 10 秒（连接加等响应头），超时记 `timeout`；连接失败记 `unreachable`。
- **不重试**：没送到由 D13 兜底；托管 bot 超限时本身就"失败且不重试"。
- **记录里只有结果码**：最近记录、日志只写结果码、用时和触发；不记录异常对象、请求对象、响应头和内容。测试覆盖：失败、超时、响应带标记串、响应超大、回了头不结束、跳转、无连接、无效密钥值，之后下一次发送仍正常；在最近记录、网页、命令行、日志里都找不到密钥值和响应标记（脱敏名单不收短于 8 字符的值，所以这里靠"根本不写进去"，不靠遮蔽）。

**不保证**：对方收到、对方会来、对方是你想的那个服务。通知不带指令和数据，bot 收到后唯一该做的是带自己的凭据来问中枢；伪造的通知最多让它白问一次。不做签名。

**打到本机或内网别的服务**：地址只能由使用者本人登记，本人本来就能向这些地址发请求；Raindown 不阻止私有地址（本机 bot、私有网络里的 bot 是主要用法）。发出的内容是空的，带不出业务数据。

### D11 命令方式：中枢替使用者起进程

- 只执行登记的命令，**不经外壳**，不追加参数；环境变量只给 `PATH`、`HOME`、`USER`、`LOGNAME`、`LANG`、`LC_ALL`、`TMPDIR`（中枢环境里有就照抄）；工作目录是使用者主目录；标准输入为空；标准输出、标准错误读出后丢弃（不保留任何片段）。
- 子进程放进自己的进程组。30 秒没结束：对整组 SIGTERM，2 秒后 SIGKILL，记 `timeout`。结束后（含组长已退出）核实组内没有剩余进程，有就整组 SIGKILL。退出码 0 成功，其余 `exit_<码>`，信号结束 `signal_<名>`，起不来 `spawn_failed`。
- **中枢停止的顺序**：① 停止账本订阅、不再取新的待发；② 丢弃所有待发；③ 取消在途的地址请求；④ 对在途的命令整组 SIGTERM，限时 2 秒回收，超时整组 SIGKILL 并核实；⑤ 然后才关账本。停止后不再补发任何东西。
- **后台启动的工具**：要起长时间运行的 agent，命令必须自己让它脱离（新会话、关闭继承的标准输出和标准错误）后立即返回；否则子进程握着管道，中枢会等到 30 秒超时。文档给出写法。
- 白名单只管显式传的环境；命令仍以使用者身份运行，有使用者的全部文件权限。所以"谁能登记"（只有本人）是唯一的闸门，文档和网页提醒"只登记你信任的程序"。

测试覆盖：忽略 SIGTERM 的子进程、启动失败、正常非零退出、信号退出、大量输出、停止后不再补发；**区分"组长退出"和"输出管道关闭"两个时刻**：组长已退出、但它起的子进程还握着标准输出，中枢仍要按时（30 秒内）结束整组并回收，不能因为管道没关一直等。

### D12 合并、最近记录、试一次叫醒

**发送时机**：`hub/src/wake/` 订阅账本提交（与收件箱同样），回调里只算 `wakeTargets`、把触发（事件序号、任务编号）放进这个角色的待发集合，不等待发送。重建投影不触发任何叫醒（重建只通知 `hub.rebuilt`）。

**同一角色同一时间只有一次在发**（具体场景：使用者一次建十张指给同一个 bot 的任务，没有合并就会同时起十个进程、或对同一个托管触发地址连发十次）：
- 每个角色一个同步占位：没有在途时同步占位、取走**当时**的整个待发集合，然后异步读角色文件并发送；
- 发送结束（成功、失败或异常）时，同步地检查待发集合：非空就立即取走、开始下一轮；空就释放占位。不会在 `await` 之后清掉新来的触发；
- 每一轮先现读角色文件（这一轮唯一的等待），再对取走的整批触发**同步**重读任务一次：入队触发按**它的入队事件序号**核对——任务仍待领且最近一次入队仍是这个序号；持有触发按**它的领取编号**核对——这个领取仍有效、持有人仍是该角色；两种都要这份刚读的角色文件**看得见任务**。核完立即同步发出，**核对之后到发出之前不再等待任何东西**（读文件、读设置都在核对之前），所以核对时有效的触发就是发出时有效的。同一角色放回后再领，新领取编号不同，旧轮次的触发因此失效、不会补发。全部失效就跳过这一轮（记"已无需通知"不发）；此刻角色文件已没有 `wake`、角色已删除也跳过发送——**已经记下的计时照旧**（D13 只看账本）；
- 不同角色互不等待。只承诺"同一在途窗口里来的触发合并成随后一次"，不承诺任意批量恰好两次。
- 测试用受控的完成信号，并且能分辨"没合并"：第一轮在途时放入**至少两张**有效任务，释放后断言**只补一轮**、这一轮的触发里两张都在；补发在途时再来一组、恰在结束边界再来一张；核对实际启动次数、最后一轮的触发集合和同一角色的最大并发（恒为 1）。逐张串行发也能通过的写法（每个窗口只来一张）不算。不同角色并发。

**最近记录**：每角色内存里留最近 20 次：开始时间、用时、方式、结果码、触发的事件类型与任务编号（最多 10 个，超出记数量）。只给本人看（角色页、`raindown role show`）。不进账本、重启清空。

**设置指纹**：每次发送开始时，对这次实际使用的叫醒设置（方式、地址或命令各项、鉴权引用）算一个指纹，只放在内存里的这条记录上，**不在任何响应里返回、不落盘**。它只用来回答"这条记录是不是按现在的设置发的"：文件手改、网页或命令行改、发送进行中被改，都会让之后读到的当前指纹不同。试单观察（D16）只认指纹与当前设置相同的记录，所以地址从 A 换成 B 之后，A 时代的成功不会给 B 点亮。

**试一次叫醒**：`raindown role wake <标识>`、角色页按钮、接口 `POST /v1/roles/:id/wake-test`（本人专用，`role.manage`）。与自动发送**共用同一个占位**：有在途时返回 409 `wake_busy`；试发进行中来了真任务，记入待发、试发结束后补发。按当前文件发一次，等结束后返回**方式、结果码、用时和一句本机排查提示**（例如"命令以退出码 3 结束：请在本机终端直接运行这条命令查看输出"），**不返回命令的任何输出、不返回地址的响应**。没有登记 `wake` 返回 409 `wake_not_configured`。命令行请求这个接口时超时放宽到 45 秒。也记进最近记录。

### D13 没人来领，转给你

**判定只看账本**：一张待领任务，最近一次入队事件带 `wake_plan`，从那条事件的时间起过了 `wake_plan.pickup_minutes` 分钟仍未离开待领，中枢写 `task.pickup_overdue`。之后改角色文件、删角色、撤凭据、移出项目，都不影响这次计时；通知发没发成、发了几次也不影响。

**事件**：`task.pickup_overdue{ queued_seq, role }`，写入者只能是 `hub`。账本校验只用账本里的值：
- 任务是交付任务、不是试单（试单主任务的 `wake_plan` 只用于叫醒），当前 `queued`；
- `queued_seq` 是**当前这条事件之前**最近一次入队事件的序号（按序号向前找，重放时不看之后的事件）；那条事件带 `wake_plan`，且 `role` 等于 `wake_plan.role`；
- 这次入队之后还没有过 `task.pickup_overdue`；
- 事件时间不早于入队事件时间加 `wake_plan.pickup_minutes` 分钟（期限取入队事件上记的值）。
- 重放不读角色文件。
- **重放的上界要显式传**：`ledger/store.ts` 写入时（第 2763 行）和重建时（第 2925 行）都只给校验函数草稿和时间；重建时整张事件表已经在库里，按"任务的最近事件"去查会看到之后的事件。所以校验函数**多收一个序号上界**（写入时是即将分配的序号，重放时是这条事件自己的序号），"最近一次入队"和"这次入队之后有没有 `task.pickup_overdue`"**都只看上界之前**的事件；或者查重直接用已经重放到这一条为止的投影 `pickup_overdue_seq`。两种做法任选，测试相同。

**检查**：并进现有的领取到期清扫（启动立即扫、之后每 30 秒）。每张候选任务：读投影找候选 → 在写入事务里按序号重取任务状态和最近入队事件、用事务内的当前时间判期限 → 写入。截止时刻到达即算到期；时钟回拨不提前写、不撤销已写的事件。演示里 1 分钟期限实际要等到期后的下一次扫描（最长再 30 秒）。

**结果**：任务**仍是待领**；指派了的任务仍只有被指派的角色和使用者本人能领（迟到的 bot 来了照样能领）。投影 `tasks.pickup_overdue_seq` 记下这条事件的序号（可为空，经补列清单加到已有账本），任务离开待领或再次入队时清空。阶段变成"等你安排"，复用 `waiting-human-reassign` 的分组与文字，但网页、命令行的说明写"通知后没人来领"，不写"领取已到截止时间"。

**与领取到期的关系**：领取到期管"领走了没交"（任务变 `blocked`）；这里管"通知了没人领"（状态不变）。`reassign` 之后任务已是 `running`，沿用领取到期。

**测试**：领取先提交与超时先提交两种次序、重复扫描、两次入队（第二次重新计时、第一次的不再写）、停机跨越期限后启动、待领期间改角色文件或删角色仍按时写、错角色、错写入者、托管任务、试单对照任务、没有 `wake_plan` 的任务都被拒。属性测试的生成器能产生非空的这种事件样本，并做两轮重放比较。**重放上界专测**：同一任务两轮超时（入队 → 超时 → 领取 → 放回 → 再超时 → 再领取），删掉角色文件后重建两次，逐条比对中间事件的校验结果和最终投影，断言重建期间角色文件读取次数与叫醒发送次数都是 0。角色看到的历史白名单（`core/src/principals/role-events.ts`）不展示这种事件，两个入口一致。

### D14 通知不影响裁决、不进账本

- 叫醒在提交之后开始；发送的任何结果都不改变任务状态、领取、结果单和签收。
- 账本里没有通知记录；`wake_plan` 是入队时的事实，不是通知结果；`task.pickup_overdue` 不读通知结果。重放账本不发送任何叫醒（测试：重建前后发送计数不变）。

### D15 收件箱"没人来领"

- 来源 `pick`，条目编号 `pick.<task.pickup_overdue 的序号>`，关联任务；没有回复动作（换手、自己领、取消都在任务页做）；标题"没人来领：<目标前 60 字>"，正文写哪个角色、从什么时候起、等了多久，附任务页和角色页链接；正文只写账本事实。
- 关闭原因复用现有枚举：被领走或被转手（任务变 `running`）→ `task_running`；取消 → `task_cancelled`；放回待领开始新一轮 → `superseded`。
- 按序号精确识别，不影响同一任务的其他条目（提问、验收等）。
- **重启补偿**（按轮次判，不只看最新状态——只看最新状态分不清"先领后完成"和"先领后放回"）：对每条 `task.pickup_overdue`（序号 N，任务 T）算出 `pick.N` 应有的样子：
  - **当前轮**：N 等于 T 的 `pickup_overdue_seq` 且 T 仍待领 → 应开着。缺失就补开；**已经关闭的不复活**（即使任务还在待领）。
  - **旧轮**：其余情况 → 应关闭，原因取 **N 之后这张任务上第一条结束这一轮的事件**：变成 `running`（领取、转手）→ `task_running`；取消 → `task_cancelled`；再次入队（重试、放回）→ `superseded`。仍开着就按这个原因补关；缺失就不补建（旧轮不需要再出现）。
  - 现有"关掉非 `blocked` 的 `task` 来源条目"的补偿不碰 `pick` 来源；其他来源的条目不受影响。
- 场景：开了以后重启仍开着；离开待领后还没关就停机，启动后补关；下一轮重新开新条目；取消、换手、放回待领各一例；**直接转手后漏关**；**取消后漏关**；**旧轮条目漏关、任务已进入新一轮**（旧的按结束它的那次领取补关为 `task_running`、新的补开）；**新旧两轮的条目同时缺失、同时残留**；**当前轮条目已关闭**后重启不复活（不能用"已离开待领"的情形代替）；**领取后完成**与**领取后放回再超时**两种历史里，旧轮都按结束它的领取补关为 `task_running`，后者另有新一轮开着（只看最新状态的写法会把后者的旧轮误判）。每例断言 `pick.<序号>` 的编号、关闭原因和条目数量；补偿连跑两次结果相同；其他来源的条目不变。
- 试单不生成。

### D16 接入向导、配置生成、试单

**向导**（六步）：① 起名、类别、项目、能力、领取时长 → ② 预览 → ③ 签发凭据，选连法（本机连接 / 网络入口），选工具、复制配置 → ④ 选叫醒方式（自己来 / 地址 / 本机命令；等多久转人；试一次叫醒）→ ⑤ 跑试单 → ⑥ 看结果。网络入口一段写明（§11.2）：凭据会放在 bot 所在的机器上，那台机器上的程序都能读到；撤销立即生效，但已经开始的远处运行中枢停不下来；入口只监听本机，别的机器要用请按私有网络说明转发，不要发布到公网。PRD §3 的十分钟预算从新建角色开始、到试单结果出来为止计时。

**配置生成**（`core/src/principals/agent-config.ts`，纯函数）：输入加 `connect: 'local' | 'network'`、`url`；`generic` 只出现在网络方式的工具枚举里，本机方式的三项（及 `scripts/docs-agent-config.test.ts` 的本机三项）不变。所有命令里的路径用已有的 `shellQuote`。
- **读凭据的固定写法**（Claude Code、Codex 的试用命令都以它开头，整段包在一个子 shell 里，失败只退出子 shell、不关掉使用者的终端）：
  ```sh
  (
    set +x
    set -eu
    CRED=<凭据文件>
    test -r "$CRED" && test -s "$CRED" || { echo '凭据文件不可读或为空' >&2; exit 1; }
    RAINDOWN_ROLE_TOKEN="$(cat "$CRED")"
    test -n "$RAINDOWN_ROLE_TOKEN" || exit 1
    export RAINDOWN_ROLE_TOKEN
    <客户端命令>
  )
  ```
  规划时在 `zsh -f` 和 `bash` 里各跑过：文件正常时子进程读得到变量；文件为空或不存在时打印说明、退出码 1、不运行客户端命令。**关闭追踪必须是子 shell 的第一条**：把 `set +x` 放在读文件之后时，在开着追踪（`set -x`）的 bash 和 zsh 里，读进来的值会出现在标准错误里（实测）；放到第一条后两者都不再出现。配置生成的测试要在开着追踪时跑一次，捕获标准输出和标准错误，只断言"是否含凭据标记"为假。**两种看着像但不对的写法**：`RAINDOWN_ROLE_TOKEN="$(cat …)" || exit 1` 之后另起一行运行客户端——变量没有 `export`，干净的 zsh 里子进程 `printenv` 看不到它；`export RAINDOWN_ROLE_TOKEN="$(cat 不存在的文件)"`——`export` 自己返回 0，掩盖了读取失败。
- **Claude Code**：项目 `.mcp.json` 的 `{"type":"http","url":"<地址>","headers":{"Authorization":"Bearer ${RAINDOWN_ROLE_TOKEN}"}}`，`.claude/settings.json` 逐个放行；客户端命令 `claude -p --mcp-config .mcp.json --strict-mcp-config --allowedTools … -- <提示词>`（官方文档：`.mcp.json` 的 `headers` 支持 `${VAR}` 展开）。不用 `headersHelper`（项目范围要先信任文件夹）。
- **Codex**：客户端命令 `codex exec --ephemeral --ignore-user-config -c 'mcp_servers.raindown.url="<地址>"' -c 'mcp_servers.raindown.bearer_token_env_var="RAINDOWN_ROLE_TOKEN"' -c …approval_mode… -- <提示词>`；项目 `.codex/config.toml` 片段写 `url` 与 `bearer_token_env_var`（官方文档）。
- **变量的风险写明**：变量不进配置和普通参数，但同用户的工具、子进程和诊断输出能读到环境变量；不要开调试追踪（写法第一条的 `set +x` 会关掉继承来的追踪）。
- **Antigravity**：工作区 `.agents/mcp_config.json` 只给 `{"serverUrl":"<地址>","headers":{"Authorization":"Bearer <在这里填凭据>"}}` 的占位，写明"官方只给了字面请求头的写法，填了真值这个文件就含凭据，不要提交"，不推荐填真值。另给 ACP `session/new` 的 HTTP 服务对象写法（`type: "http"`、`name`、`url`、`headers` 为名值对数组）。第 9 节已通过 ACP 跑通网络试单，只有工作区文件的写法标"网络方式未实测"。
- **通用说明**（`generic`）：地址；只用 POST；Streamable HTTP、无会话、只回 JSON、GET 回 405；请求头 `Authorization`、`Accept: application/json, text/event-stream`、`Content-Type: application/json`；不要带 `Origin`；凭据每次启动从凭据文件读；自检示例先确认文件可读且非空，再直接从文件构造请求头输入（不依赖 `printf` 是内建命令，凭据不出现在参数里）：`test -r <凭据文件> && test -s <凭据文件> && sed 's/^/Authorization: Bearer /' <凭据文件> | curl -sS -H @- -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' --data <initialize 请求> <地址>`（规划时对现有 `/v1/tasks` 跑过同样的取头写法：带头 200、不带 401）。**"bot 不在这台电脑上时"**一段分步写：把地址换成私有网络地址；确认网络能通；把凭据文件内容保存在 bot 平台的密钥栏（连接器请求头设置、平台密钥变量）；请求头引用那个变量；拉一次工具清单验证；撤销后要换新值。没有保密存储的客户端不要粘贴凭据；不要写进提示词、聊天或任务内容。
- `RAINDOWN_ROLE_TOKEN` 只属于客户端工具，Raindown 任何模式下都不读它。

**命令行**：公开选项按显式定义，不靠字段名自动生成：`raindown role config <标识> --tool claude|codex|agy|generic [--network] --credential-file <路径>`；`raindown role add|edit <标识> [--wake-url=<地址> (--wake-auth=<secret://…> | --wake-no-auth)] [--wake-command=<路径> [--wake-arg=<参数>]…] [--wake-self] [--pickup-minutes <分钟>]`。操作输入是 `wake_url`、`wake_auth`、`wake_no_auth`、`wake_command`（字符串）、`wake_arg`（数组）、`wake_self`、`pickup_minutes`，由 `applyWakeEdit` 组装成唯一的文件格式。**示例和文档一律写成 `--wake-arg=<值>`**：命令行用 `cli/src/run.ts` 第 37–45 行的 `parseArgs`（strict），规划时用同样的设置实测：分开写的 `--wake-arg --mode=a` 和 `--wake-arg -v` 都报"Option '--wake-arg' argument is ambiguous"；`--wake-arg=--mode=a --wake-arg='two words' --wake-arg="it's"` 原样读到 `["--mode=a","two words","it's"]`。测试用真实命令行：以连字符开头、带空格、带单引号的参数原样写进文件并原样交给进程；分开写的形式报用法错误；地址切换时不写 `--wake-auth=…` 或 `--wake-no-auth` 报用法错误（反例），写了能保存（正例）。

**试单**：收通知的角色跑试单时，试单主任务的 `task.created` 带 `wake_plan`，按 D8 叫醒它，bot 自己来做四步。试单结果多一个只读字段 `wake` 和一项观察"**叫醒成功，领取晚于开始发送**"：
按下面的顺序判，前一步成立就停：
1. 自己来的角色：写"不适用"。
2. 本轮主任务的 `task.created` **没有** `wake_plan`（例如试单开始时角色还是自己来）：写"这次试单没有叫醒"。
3. 在该角色的最近记录里找触发含本轮主任务、且**设置指纹等于当前设置**的那次叫醒；找不到（超过 20 次被淘汰、触发编号被截断、中枢重启过、设置在那之后改过）：写"没有这次的叫醒记录"。
4. 那次还在进行：写"叫醒还在进行"；失败：写结果码。
5. 成功：比较这次叫醒的**开始时间**与本轮主任务的有效领取时间，领取**严格晚于**开始才点亮；领取早于响应返回也算（bot 收到请求就来了，触发方的响应还没结束）；同一毫秒不算"晚于"，不点亮。界面在这一项旁写"不说明对方已经读到通知，也不证明领取是通知引起的"。

- 它只是一项观察（成功之后恰好手动领也会点亮）。试单四步的判定（`trialResult`）不看通知，也不向账本写发送结果；试单不计没人来领。
- **四步判定放宽两处**（上一步 D13 的观察规则）：持有领取的那份凭据成功读主任务就记"读一条允许的"，读任务说明、带 `section` 读合同或历史都算；它读对照任务被拒就记"被拒一条看不到的"，带不带 `section` 都算，也不要求先读过主任务。依据是第 9 节的真实工具验收：工具说明本身就建议交结果前读 `section=contract`，Claude Code 领取后只读了合同、并把读对照任务同时发出，四步其实都做了，旧规则却判两步没过。仍然不变的：只认持有领取的那份凭据、同一步只记一次、两条观察都要早于结果单、对照任务的响应与查询次数和普通不可见任务相同。账本不再要求 `read_denied` 之前先有 `read_allowed`。
- 测试：上面五个分支各一例；地址从 A 换成 B 后 A 的成功记录不再点亮；发送进行中改设置；合并截断；同一毫秒；领取早于响应返回；重启后四步结论不变。

### D17 接口、操作、事件、表、错误码

**接口**（`ENDPOINTS` 58 → 61；`scoped` 8 → 10）：`mcp`（`POST /v1/mcp`，`scoped`，第 2 节加）、`mcp-stream`（`GET /v1/mcp`，`scoped`，第 2 节加）、`role-wake-test`（`POST /v1/roles/:id/wake-test`，本人专用，`deny`，第 3B-1 节加）。`EndpointDef` 加可选 `envelope: 'mcp'`，`JsonEndpoint` 排除它，`schemas:check` 只导出指向 MCP 规范的说明。守卫表的期望结果写成**可解析的数据表**（保持 `scripts/docs-hub-auth.test.ts` 能逐行识别的格式），随接口一起加，后合的一节在新主分支上重生成文档表。

**操作**：`role_wake_test`（`userOnly`，`role.manage`；`cli/test/user-only-guard.test.ts` 加有效样例，与接口在同一节注册）；`role_add`、`role_edit` 的叫醒字段（D16）；`role_show` 输出加 `wake` 与 `recent_wakes`；`role_config` 加 `network` 与 `generic`。

**事件与表**：

| 事件 | 变化 | 写入者 |
|---|---|---|
| `task.created`、`task.requeued`、`task.handed_off`(`release`) | 可选 `wake_plan{ role, pickup_minutes }`，中枢计算 | 原写入者（只有 `user` 写的才可能带） |
| `task.pickup_overdue`（新） | `queued_seq`、`role` | `hub` |

`wake_plan` 的校验：只能出现在交付任务上；`role` 等于合同指派（`release` 时等于原合同指派）；事件写入者是 `user`；`pickup_minutes` 为 1–1440 的整数；对照任务不能带。投影列 `tasks.pickup_overdue_seq`（可为空）。

**错误码**：新增 `origin_not_allowed`(403)、`method_not_allowed`(405)、`not_acceptable`(406)、`unsupported_media_type`(415)、`body_too_large`(413)（`internal_error`(500) 已有）、`wake_not_configured`(409)、`wake_busy`(409)；删除 `remote_not_allowed`。叫醒结果码（不是接口错误码）：`ok`、`http_<码>`、`redirect_refused`、`timeout`、`unreachable`、`secret_missing`、`exit_<码>`、`signal_<名>`、`spawn_failed`、`skipped`（已无需通知）。

**阶段**：交付任务阶段顺序：① 等你安排（领取到期）② 等人回答 ③ 等你安排（待领且没人来领）④ 待领 ⑤ 等人审阅 ⑥ 工作中。

**策略**：`raindown role wake` → `role.manage`；`role_wake_test` 进工具名映射。按"不可自动放行的动作"处理：通配规则不能自动放行，只有显式规则可以。

**密钥诊断**（叫醒引用的密钥缺没缺）：
- **共享状态不变**：`GET /v1/hub/status` 现在对降级身份和部分绑定身份也回 200（`docs/hub-auth.md` 第 133 行），`hub/src/server/run.ts` 第 316–333 行直接输出 `secrets.status()`。所以角色引用的缺失路径**不并进**共享的 `missing`，`secrets` 字段对所有调用方保持今天的样子；某个路径原来就因为别的配置引用而出现在共享 `missing` 里的，照旧出现，不因角色也引用它而删掉。
- **本人视图**：只有经 `callerFrom` 确认是本人的查询（网页会话、未降级的本人令牌）才在状态的**顶层**多一个可选字段 `wake_secrets`（加在 `hubStatusData` 上，与 `secrets` 并列；**不放进** `secretsStatus`——它是 `hubStatusData.secrets` 的子模式，放进去就成了 `secrets.wake_secrets`，共享部分不再相同）：`{ library: 'initialized' | 'not_initialized', last_load: 'ok' | 'failed' | 'never', missing: [{ role, path }] }`。角色页、`raindown hub status`（本人）、`raindown doctor` 读它。这个字段只在本人分支里组装：网页走已认证的会话，接口按 `callerFrom` 同时看认证种类和实际身份。其他调用方的响应逐项断言没有这个字段；负例用**只被角色引用的独立路径**，断言非本人的整个响应与登记这个引用之前相同；本人作正向对照。`hubStatusData`（`core/src/ledger/protocol.ts` 第 383–393 行）与生成的 `schemas/` 由第 1B 节改，`secretsStatus` 不动。
- **查询时计算**：用查询那一刻合法角色文件里的 `wake.authorization` 引用（只看这个字段，不把命令参数里像引用的文字当引用）对照密钥服务内存里的路径名单，不依赖文件监听（监听只看 `config/` 顶层，角色文件在子目录）。密钥服务现在只在"原扫描里有引用"时才把没有密钥库记为未初始化（`hub/src/secrets/service.ts` 第 140–151 行），`status` 是缓存快照（第 175–186 行），所以 `library` 要单独看密钥库文件在不在，`last_load` 取上次加载的结果；**首次加载就失败时没有旧值**，引用的路径全算缺失。
- `raindown doctor` 另接中枢状态，区分"中枢没运行（未知）""密钥库未初始化""缺少路径""解密失败（沿用上次成功的值）"。文案写"成功重新加载之后"生效，不写具体毫秒数。
- **测试要证明真的换了值**（只看状态证明不了：换值前后 `library`、`last_load`、`missing` 完全一样，`hub/src/secrets/service.ts` 第 175–186 行的重载还有延迟）：保留引用，用临时接收端记录收到的 `Authorization` 与期望值**是否相等**（只断言布尔值）：初值 → 新值 → 写一个解密不了的库，仍是最后一次成功的值。自动测试等密钥服务现有的 `onChange` 回调确认这次加载完成再派单；手动验收不用状态判断，用"试一次叫醒"反复试发，等接收端实际按新值接受或拒绝之后才继续（不为此加新接口）。
- **"删掉引用"分清三种情况**，不混用：
  - 保留地址、改成明确不带鉴权（`--wake-no-auth`）：照常发一次，请求里没有 `Authorization`；
  - 切回自己来（`--wake-self`）：零请求；
  - 保留引用、但密钥库里没有这个值：不发，结果 `secret_missing`。
- 另验只有角色引用、没有密钥库时报"未初始化"；首次加载失败时报缺失；引用变化与中枢没运行。

### D18 Grok bot、Orca bot 的真实形态

本变更不为它们写代码。来源：Grok Bot 官方文档（docs.grok.com/grok-bot 的 mcp、routine-triggers、security/network-and-connectivity 三页，2026-12-21 核对）；Orca 1.4.315 的命令行帮助。被撤销的 Grok 专用桥不恢复。

**Grok Bot**（官方文档陈述）：
- **远程连接器**由平台服务器发起（网络页称来源为 SpaceXSI 的服务器），不经云电脑的网络；支持固定 Bearer 和自定义请求头。所以连不到只在本机和私有网络里的入口。连接器可能对账号下全部 bot 可用，配置前确认共享范围。
- **标准输入输出方式**的 MCP 服务跑在 bot 的云电脑上。云电脑进使用者的私有网络只有 Enterprise 方案可以（接入公司 tailnet 或自带联网程序，文档里测过 Tailscale）；Teams 方案改不了这些设置。在云电脑上跑第三方的"标准输入输出转 HTTP"小程序连网络入口，是 Enterprise 下的**条件方案**，未实测。
- **叫醒**：routine 的 webhook 触发要 `POST` 带 `Authorization: Bearer <触发密钥>`；200 表示请求被接受，routine 没有收窄 webhook 条件时即开始运行；每小时 300 次（全部 routine）与 200 次（单个）是所有触发方式合计的运行上限，超限的那次失败且不重试。地址方式加 `authorization` 的**请求格式与它相符，尚未实测**。
- 结论：叫醒的请求格式已具备；能来领取，取决于 Enterprise 私网条件方案，或以后的公网入口。

**Orca bot**（帮助文字）：`orca bot tools add` 接受地址或命令；`orca automations run` 需要完整的自动化编号，手动运行跳过预检，排队不代表 bot 已开始工作。以下都**未证实**，只是**候选**做法：按命令接本机角色会话时能否带 `RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE`；按地址接网络入口时能否带固定请求头；用 `orca automations run <编号>` 作叫醒命令的实际效果和执行位置。演示阶段由使用者和协调者一起确认；本变更的验收不动使用者的 Orca 配置。

### D19 上一步写着"本机""凭据文件"的地方，逐处对照

| 位置 | 对网络入口 | 本变更怎么改 |
|---|---|---|
| `role-session` 全部 | 不适用 | 不改；`role-network-entry` 写明同一套工具 |
| `role-session`"凭据只来自指定文件，缺了不退回" | 分开说：网络入口只认 Bearer，缺了 401、零执行；"零请求"不适用 | 新能力里另写 |
| `role-identity`"角色凭据"：凭据文件、0600 | 同样成立：网络方式也从这个文件读 | 不改 |
| `role-identity` 撤销场景（本机会话 `credential_missing`） | 网络入口下一次 401 | `hub-daemon`"Token 认证"补一句；新能力加场景 |
| `hub-daemon`"本机 HTTP API" | 只监听本机成立；JSON Schema 例外 | MODIFIED |
| `role-onboarding`"接入向导"的 §11.2 说明 | 网络方式另加一段 | MODIFIED |
| `role-onboarding`"生成三种本机工具的配置" | 不适用 | 不改；另加网络方式 |
| `docs/roles.md` 凭据一节（本机数据目录取地址和凭据；撤销后本机会话报缺凭据） | 分开说 | 改写 |
| `docs/roles.md` 第 78 行附近（删除、撤销、缩小范围不放回任务） | 同样成立；另补"已经在等通知的任务照样按时转给你" | 加一句 |
| `docs/roles.md` 第 96 行附近（试单结果说明） | 加"叫醒成功，领取晚于开始发送"的观察说明 | 加一段 |
| `docs/roles.md`"能挡住什么""出了问题" | 网络方式另加一段；加 401、403、405、406、413、415 几行 | 加 |
| `docs/hub-auth.md`"令牌和角色凭据"、"角色会话"、远程令牌各处 | 改写；加"网络入口"一节；删远程令牌 | 改 |
| `docs/agent-access.md` 第 8 行、"网络方式（Streamable HTTP）"一节、"网络方式可粘贴的配置"开头一段和"凭据"一节（网络方式原先标"文档所述，未实测"） | 第 9 节实测后改为实测记录；只对实测的工具下结论 | 改 |
| `docs/agent-access.md` 远程令牌的历史实测 | 改为说明已移除 | 改 |
| `docs/demo.md` 缺凭据、撤销两步 | 网络入口另演示 | 加 |
| `docs/delivery-tasks.md`"中枢管不了对方机器上已经在跑的进程" | 同样成立 | 不改 |
| `CREDENTIAL_MISSING_MESSAGE` | 网络入口不会产生它 | 不改；测试断言 |

### D20 演示环境、文档与验收范围

- `bun run demo bot <角色标识> --credential-file <路径> (--listen <端口> [--expect-auth-file <路径>] [--ignore] | --once) [--demo-home <路径>]`（`scripts/demo-bot.ts`，MCP 开发包的 Streamable HTTP 客户端连 `http://127.0.0.1:<演示端口>/v1/mcp`）：
  - 每次被叫醒做一遍：分页取全 `task_list mine=true`，**只处理 `assignee` 是自己或自己是有效持有人的任务**（`mine=true` 也包含项目内未指派的任务，脚本不碰它们，免得领走人的任务），逐张领取、读、按约定交结果单；试单主任务按固定模板做四步。角色工具仍可手动领未指派任务，这只是脚本的选择。
  - `--listen <端口>` 在本机端口收地址通知，端口开始监听后才打印一行固定的就绪文字（验收先等这一行再派单）；给了 `--expect-auth-file` 时只接受 `Authorization` 等于 `Bearer ` 加该文件内容的请求，其余回 401（错值对照）。
  - `--once` 做一遍就退出（登记成命令方式时用）；命令方式只有白名单环境和主目录，所以登记的命令必须写全：脚本绝对路径、演示目录、凭据文件绝对路径。
  - `--ignore` 收到通知什么也不做。
  - 演示目录优先用非空的 `--demo-home`，否则取 `RAINDOWN_DEMO_HOME`；两者都没有就拒绝，两种写法都拒绝默认数据目录。
  - 凭据只从文件读进内存，不出现在参数里；凭据文件和鉴权文件也不能在默认数据目录里，路径按段比较，无法确认时不读。它不是产品代码，但它的监听和凭据保管交给安全复核（第 7 节标难）。
- `bun run demo env` 多输出网络入口地址。
- `docs/demo.md` 加"网络入口与叫醒"一节，准备方式与 tasks.md 9.1 相同（临时 `RAINDOWN_DEMO_HOME`、`RAINDOWN_DEMO_PORT`、`bun run demo init/start`，用到密钥库时 `HOME` 指向临时目录）：顺序为接入与试单 → 派一张指给它的任务、它收到通知来领 → 另派一张没指派的（不叫醒）→ 跨项目读 → `--ignore` 时到期后的下一次扫描里任务"等你安排"、收件箱一条 → **最后**撤销，它的下一次调用 401。
- 新增 `docs/private-network.md`（D5）；其余按 D19。
- **真实工具验收**：Claude Code、Codex 必过；Antigravity 可选，只对实测的下结论。截图和证据留在本机，凭据结果页不上传。

### D21 轻量预算对账与"不加会坏什么"

PRD §3：**装起来**——不加进程、端口、数据库、队列。**接一个新工具**——仍是"签发、复制配置、跑试单"，从新建角色到试单结果计时，第 9 节记录。**agent 要学的**——仍是六个工具、8 KB。**平时的打扰**——通知是给 bot 的；只有通知了没人来才有一条收件箱条目。**对模型的依赖**——零。

| 新增 | 不加会坏什么 |
|---|---|
| 接口 `POST /v1/mcp` | 不能在本机起进程的 bot 接不进来 |
| 接口 `GET /v1/mcp`（405） | 客户端先试 GET 拉流，不登记就被角色默认拒绝成 403，看起来像凭据错 |
| `Origin` 拒绝 | 恶意网页可经浏览器探测本机入口（规范 MUST） |
| 入口自己的消息检查、出错映射与四个新 HTTP 错误码 | 开发包会接受批量、把参数形状错误回成 400、把校验详情和工具名当说明、回显版本头；内部异常文字会带给客户端；进程内挂住时工具不返回 |
| `RoleBinding.channel` 与 `HubClient` 网络通道 | 入口只能直接调服务层，成为旁路 |
| 按工具的内部路由测试 | 操作函数改成本地读也不会被发现 |
| 角色文件 `wake`（含 `pickup_minutes`、`authorization`） | 中枢不知道找谁、等多久；托管 bot 的触发要 Bearer |
| 写入时的密钥检查、序列化字节检查 | 密钥进 `config/` 历史；写完的文件读不回来、角色失效 |
| 入队事件上的 `wake_plan` | 计时依赖现读文件，删角色、撤叫醒后已通知的任务漏转人 |
| 只认使用者动作的叫醒 | 两个能建任务的 bot 互相叫醒，没有上限 |
| 叫醒发送器、合并、最近记录、试一次 | 没有"有活"的出口；批量建任务起十个进程；看不到 bot 为什么没来；只能等真任务才知道配错 |
| `task.pickup_overdue`、`pickup_overdue_seq`、收件箱条目、阶段规则 | 通知了没人来只能靠人自己发现；重启后关错提醒 |
| 配置生成的网络方式与通用说明 | 使用者自己拼请求头，容易把凭据写进配置 |
| 新建任务页"指给谁" | 只叫醒指派之后，网页建的任务永远叫不醒 bot |
| `docs/private-network.md` | 使用者去找开公网的办法 |
| 删 `remote` | 留着一个哪儿都连不上的令牌种类 |

### D22 合并顺序与文件归属

一个变更，按 tasks.md 的节合并，不建长期集成分支。顺序：**1A → 1B → 1C → 2 → 3A → 4 → 5 → 3B → 6 → 7 → 8 → 9**；2、3A、4、5 可并行开发，按这个次序合并。3B 由两个人分做（3B-1：试一次叫醒接口、角色编辑与展示、策略与守卫；3B-2：全部入队写入点、试单、订阅、定时检查与停止），两人的分支按依赖先后集成、**在同一次合并里一起启用**。

**中间版本**（每一节合并时都有断言证明）：
- 1B 之后：角色文件模式认识 `wake`，手改的文件可以含它并能被读取、诊断；命令行没有叫醒选项（在 3B-1 开放），网页的叫醒表单在第 6 节才开放。
- 1C、4 之后：账本认识 `wake_plan` 与 `task.pickup_overdue`，只能由测试夹具写入；生产代码不写计划。
- 2、3A、5 之后：网络入口只接受已有的角色凭据；发送器没接线；配置生成能输出网络方式（2 已合并，所以生成的配置可用）。
- 1B 到 5 的每一节都带同一组断言：**用生产路径建一张指给已登记 `wake` 的角色的任务，账本里没有 `wake_plan`、接收端零请求**。生产路径没有计划，光推进时钟验不出定时扫描是否已接上，所以从第 4 节起另加"不扫"的断言：真实启动与周期清扫对检查函数的调用计数为 0，或用带计划、已到期的夹具账本跑真实启动和一个周期后没有超时事件（直接调用检查函数作正向对照）。
- 3B 合并时三件事（写计划、订阅发送、定时检查）一起打开，断言按路径分开反转：普通创建、失败后重试、放回各有本轮计划、一次通知、到期一条；试单主任务有计划、一次通知、零超时，对照任务全零；角色建单始终全零。不会出现"会通知但没人兜底"或"没人发却开始计时"。
- 6 再给网页加写入口。

共改文件、每个文件由哪一节收口、接缝怎么交接，在 tasks.md 的表里写明，各节不自行判断。

## Risks / Trade-offs

- **每次工具调用在进程内多一次 HTTP 层处理** → 耗时待测，第 2 节量一次。
- **无状态 + 每次拉清单** → 开关能力后不同客户端看到新清单的时机不同；文档写"以客户端为准，必要时重连"。
- **不检查 `Host`** → 非浏览器的客户端本来就要凭据；DNS 重绑定由 `Origin` 拒绝挡住。若某个客户端带 `Origin` 会被拒，第 2 节预探和第 9 节逐个确认。
- **叫醒命令以使用者身份运行** → 只有本人能登记；能写数据目录的本机程序能改，属于 PRD §11.2 的已知边界。
- **通知不签名** → 伪造的通知最多让 bot 白问一次。
- **角色建的任务不叫醒** → 角色之间的委派要等对方自己来或使用者转手；这是防循环的代价，额度和一跳规则在下一个变更细化。
- **最近记录只在内存** → 重启后看不到之前的叫醒；超时转人不依赖它。
- **去掉 `remote` 是不兼容改动** → 带它的登记表拒绝启动，说明列出编号；使用者已确认不需要兼容旧数据。

## Open Questions

- D18 里 Orca bot 的几项候选做法未证实，只影响使用者能否把它配出来，演示阶段确认。
- 其余没有会改变规格或任务拆分的问题。
