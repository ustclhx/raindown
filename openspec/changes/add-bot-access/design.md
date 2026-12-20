# Design

## Context

本变更直接接在 `add-role-claims`（下称"上一步"，归档于 `openspec/changes/archive/2026-12-21-add-role-claims/`）后面。上一步的 D2（角色文件现读）、D3（角色凭据：登记表、签发与撤销次序；末尾写明"下个变更的网络入口另定取凭据的方式，但每次调用照样按这里的记录和 D5 的调用者核对"）、D4（`role` 认证方式与按实际命中路由的默认拒绝）、D5（`Caller`）、D6（看不到 = 不存在）、D7（角色会话；末尾写明"网络入口沿用同一个经过核对的 `Caller` 和这里的输出格式……每次调用（含长连接）照样重核"）、D8（8 KB 任务说明）、D9（领取对角色开放）、D13（试单）是起点和约束。现状（路径相对 `packages/`）：

- **监听**：中枢只有一个 HTTP 端口，地址写死为 `127.0.0.1`（`core/src/ledger/protocol.ts` 的 `HUB_HOSTNAME`，`hub/src/serve.ts` 在 Bun 和 Node 下都按它监听），端口来自 `config/hub.yaml`。没有第二个监听。
- **鉴权**：`hub/src/server/auth.ts` 的 `hubAuth` 挂在 `/v1/*` 上，在读请求体之前认身份；角色凭据只放行 `ENDPOINTS` 里声明为 `scoped` 且本次请求恰好命中一个模板的接口（`roleRouteDecision`），每次请求现读角色文件、查登记表（`roleRecheck`）。`ENDPOINTS` 现有 58 项，`scoped` 的 8 项。守卫测试两份：`hub/test/route-registry.test.ts`（挂载的路由与 `ENDPOINTS`、网页路由表双向比较）、`hub/test/role-visibility-guard.test.ts`（九种调用方 × 58 个接口逐格断言，`docs/hub-auth.md` 的表由 `scripts/docs-hub-auth.test.ts` 逐格对它）。
- **`remote` 标注**：登记表记录可带 `remote: true`（`hub/src/server/tokens.ts`），`raindown hub token issue --remote` 可签发；这种令牌在 `/v1` 上一律 403 `remote_not_allowed`。它是为已撤销的 Grok 专用桥（另开端口）预留的；现在没有任何地方接受它。角色凭据与 `remote` 互斥。
- **角色会话**：`mcp/src/server.ts` 的 `createRoleMcpServer` 用 `roleSessionToolDescriptions(ops, can)`（`core/src/ops/binding.ts`，白名单 `ROLE_SESSION_TOOLS` 加能力开关、说明取 `ROLE_SESSION_SUMMARIES`）列工具，调用走 `invokeOperation(op, args, { home, actor: role:<标识>, via: 'mcp', binding: { kind: 'role', role } })`。操作里一律 `new HubClient(ctx)`；角色绑定时 `HubClient.sendAsRole` 只读 `RAINDOWN_HUB_TOKEN_FILE`、只从 `config/hub.yaml` 取地址、只带 `X-Raindown-Expect-Role`（`core/src/daemon/client.ts`）。`HubClient` 已有 `fetch` 注入点。传输只有标准输入输出。
- **MCP 开发包**：`@modelcontextprotocol/sdk` 1.32.2（`packages/mcp` 的依赖），已带 `WebStandardStreamableHTTPServerTransport`（`server/webStandardStreamableHttp.js`），支持无状态（`sessionIdGenerator: undefined`）、只回 JSON（`enableJsonResponse`）、请求体上限（`maxRequestBodySize`）和预先解析好的请求体（`handleRequest(req, { parsedBody })`），可直接接 Hono 的 `Request`。支持的协议版本到 2025-11-25。
- **向外发请求的现有做法**：只有 Telegram 通道（`hub/src/channels/telegram/`），给使用者本人推收件箱条目、收按钮回调；`hub/src/serve.ts` 的 `proxiedFetch` 在 Node 下按配置打开**进程级**代理。通知 bot 与它不是一回事：收件人是角色、内容为空、没有回传动作，所以不复用渠道插件（`openspec/specs/notify-channel/`）。
- **定时**：`hub/src/delivery/expiry.ts` 每 30 秒扫一次领取到期（`createEvery` 与租约清扫共用）；收件箱由 `hub/src/inbox/reactor.ts` 订阅账本（`ledger.subscribe`，事务提交之后同步回调，订阅者抛错不影响写入方）。
- **账本补列**：`hub/src/ledger/schema.ts` 有一张"补列"清单，对已有账本执行 `ALTER TABLE … ADD COLUMN`（可为空的列）。

## Goals / Non-Goals

**Goals**
- 一个通用的 MCP 网络入口：任何支持 Streamable HTTP 和固定请求头的 MCP 客户端，带角色凭据连上就得到与本机角色会话逐字相同的工具和返回；它不是一条新的读写路径，只是把每次调用原样送进现有 `/v1` 接口。
- 一种通用的叫醒：登记一个地址或一条本机命令；通知里没有任何业务内容；通知不影响任何裁决；通知了没来，转给人。
- Claude Code、Codex 经网络入口通过试单；一条命令方式、一个地址方式的叫醒各实测一次。

**Non-Goals**
- 公网、OAuth、多人（proposal"不做"）。
- 让网络入口挡住拿到了角色凭据的存心攻击者：凭据就是这个角色的全部权限；入口保证的是"凭据之外的东西拿不到更多"。
- 保证通知送达或保证 bot 会来（PRD §6.3：通知是提醒，没来由超时转人兜底）。

## Decisions

### D1 网络入口：现有端口上的 `/v1/mcp`，Streamable HTTP，无状态，只回 JSON

**决定**：
- 路径 `POST /v1/mcp`，挂在中枢现有的端口上，落在 `/v1/*` 之下，因此天然先经过 `hubAuth`（在读请求体之前认身份、现读角色文件、按实际命中路由默认拒绝）。`GET /v1/mcp` 登记为单独的接口，认证之后对角色凭据回 405 `method_not_allowed`（带 `Allow: POST`）；不挂 `DELETE`（无状态，客户端没有会话编号可删，落到未登记路由由现有规则处理：角色 403、其他 404）。
- 传输：MCP Streamable HTTP（规范 2025-11-25，"Transports"一节），每个 JSON-RPC 消息一个 POST；**无状态**——不发 `MCP-Session-Id`，每个请求新建一份服务和传输对象、用完即弃；**只回 JSON**——对请求回 `Content-Type: application/json`，对通知和响应回 202，不开 SSE 流。协议版本头由开发包按规范处理。
- 请求体上限 2 MiB（交付上报接口自己的上限是 1 MiB，JSON-RPC 外层与转义留足余量；超限 413，不读完）。

**为什么挂在现有端口而不另开端口**：另开端口要再起一个监听、再写一份认证与守卫、再让 `config/hub.yaml` 多一个配置项、再让策略识别多一个中枢端口；而挂在 `/v1/*` 下，现有的认证、默认拒绝、挂载守卫和"身份 × 接口"守卫表直接覆盖它，新增的只是两行接口登记。被撤销的 Grok 专用桥选另开端口，理由是"路径级代理配错会把 `/v1` 也暴露出去"；本变更里 `/v1` 的每个接口本来就要凭据、角色凭据在 `/v1` 上本来就按范围放行，转发整个端口与只转发 `/v1/mcp` 给角色的权限相同（D5），这个理由不再成立。

**为什么无状态**：规范的安全实践写明"服务端 MUST 校验每个入站请求，MUST NOT 用会话做认证"（Security Best Practices，"Session Hijacking"）；无状态时每个 POST 都独立经过 `hubAuth`，"撤销后下一次调用被拒"不需要任何会话表和失效逻辑。有会话只能多出一张内存表、一套过期和重启后的 404 处理，换来的服务端推送本变更用不到（工具清单变化不推送，见 D6）。

**为什么不开 SSE 流**：规范允许服务端对 GET 回 405、对请求只回 JSON；不开流就没有"长连接"：HTTP 层的长连接（keep-alive）上每个请求仍是独立的 POST、独立认证。所以"长连接里的每一次调用照样按登记表重核"在本设计里是自动成立的，测试在同一条 keep-alive 连接上撤销前后各调一次来证明。

不加会坏什么：没有网络入口，不能在本机起进程的 bot 接不进来（proposal）；挂在别处而不在 `/v1/*` 下，就要另写一套认证，出现"新入口没经过默认拒绝"的旁路。

### D2 怎么执行：同一份操作、同一个服务构造函数，每次调用在中枢内部重走 `/v1`

**决定**：
- `packages/mcp` 把角色会话拆成"建服务"和"接传输"两半：`createRoleMcpServer({ role, can, home, channel? })` 不变地生成工具清单与调用处理；标准输入输出入口照旧 `connectStdio`；新增 `handleRoleMcpHttp(request, { role, can, home, channel, parsedBody })`，内部新建 `WebStandardStreamableHTTPServerTransport`（无状态、只回 JSON、不做开发包自带的主机名和来源校验，那两项由 D4 在认证之前做）并调用 `handleRequest`。`packages/hub` 新依赖仓库内的 `@raindown/mcp`。
- `RoleBinding`（`core/src/ops/operation.ts`）加可选的 `channel`：

  ```ts
  interface RoleBinding {
    kind: 'role'
    role: string
    /** 只由网络入口设置：凭据与请求出口由中枢给出；本机会话不设，照旧读凭据文件。 */
    channel?: { kind: 'network'; bearer: string; fetch: (request: Request) => Promise<Response> }
  }
  ```

  `HubClient.sendAsRole` 遇到 `channel` 时：凭据就是 `channel.bearer`（不读 `RAINDOWN_HUB_TOKEN_FILE`、不读任何环境变量和文件）、请求经 `channel.fetch` 发出（不读 `config/hub.yaml`，基地址用固定的 `http://127.0.0.1`，中枢路由不看主机名）、仍只带 `X-Raindown-Expect-Role: <标识>`。`channel.fetch` 是中枢应用自己的 `app.fetch`：请求不出进程、不经网络，但完整经过 `hubAuth`、`roleRouteDecision`、路由、可见范围和交付服务。
- 网络入口的路由（`hub/src/mcp-entry/route.ts`）在 `hubAuth` 之后只做四件事：① `auth.kind !== 'role'` 时 403 `forbidden`（"网络入口只接受角色凭据"），不读请求体；② 用 `readLimitedJson` 读请求体（2 MiB），读不出或不是 JSON 时回固定的 400，不回显内容；③ 取本次认证出的角色 `can` 与请求头里的原始凭据；④ 调 `handleRoleMcpHttp`，`channel.bearer` 就是这次请求的凭据、`channel.fetch` 是 `app.fetch`。
- **结构守卫**（能机械判断的写成检查）：`hub/test/mcp-entry-imports.test.ts` 解析 `hub/src/mcp-entry/` 下所有文件的导入，只允许 `@raindown/core`、`@raindown/mcp`、`hono` 与本目录、`../server/auth.ts`、`../server/body.ts`、`../app.ts`；出现账本、交付服务、知识、角色服务等模块就失败，报错写"网络入口不能直接读写数据：工具调用一律经 HubClient 的网络通道重走 /v1 接口"。反向用例：临时加一行 `import '../ledger/store.ts'` 的夹具文件，检查函数报出它。

**为什么不直接调服务层**：直接调交付服务、知识检索要在入口里重新拼 `Caller`、重做可见范围、重做试单观察（上一步 D13 的观察挂在任务详情路由上）和"出错不回显"，等于第二套实现；只要有一处漏了，入口就成了绕过可见范围的旁路。重走 `/v1` 让"同一套工具、同一套可见范围、同一套裁决"成为构造上的事实，代价是每次工具调用在进程内多一次 HTTP 层处理（不出网络、无序列化到套接字，实测量级在毫秒内，第 2 节测一次写进回执）。

**为什么不经回环地址真的发一次 HTTP**：那要读 `config/hub.yaml` 拿端口、依赖中枢在本端口上可达，测试里还要真实监听；进程内 `app.fetch` 走的是同一个应用对象，中间件和路由一个不少。

不加会坏什么：不拆"建服务"和"接传输"，两条入口各写一份工具清单与调用处理，说明和返回迟早不一样；不加结构守卫，下一位实现者为了"快一点"在入口里直接查账本，旁路就出现了。

### D3 凭据怎么带、各种令牌的结果、缺凭据时保证什么

**怎么带**：只认 `Authorization: Bearer <角色凭据>`，与 `/v1` 其他接口同一个请求头、同一个认证函数。不接受查询参数、Cookie 或请求体里的凭据。凭据就是上一步签发的同一份（`fhr_` 前缀，登记表里一条记录），不另发"网络凭据"：同一份凭据可以既配给本机会话又配给网络客户端；要隔开就各签一份或各建一个角色（上一步 D11 的说法照旧）。

**各种调用方连 `POST /v1/mcp` 的结果**（第 2 节写进守卫表，与 `GET /v1/mcp` 两行）：

| 调用方 | `POST /v1/mcp` | `GET /v1/mcp` |
|---|---|---|
| 带 `Origin` 请求头（不论凭据） | 403 `origin_not_allowed`（认证之前） | 同左 |
| 不带令牌、令牌不认识或已撤销 | 401 `unauthorized` | 401 `unauthorized` |
| 使用者令牌（不声明身份） | 403 `forbidden` | 403 `forbidden` |
| 使用者令牌降级成 AI 身份 | 403 `forbidden` | 403 `forbidden` |
| 普通绑定令牌（历史记录夹具） | 403 `forbidden` | 403 `forbidden` |
| 节点令牌 | 403 `scope_denied`（`hubAuth` 的节点范围检查在前） | 403 `scope_denied` |
| 唤醒令牌 | 403 `forbidden` | 403 `forbidden` |
| 派工令牌 | 403 `forbidden`（`hubAuth` 对派工默认拒绝） | 403 `forbidden` |
| 角色凭据 | 200（JSON-RPC 结果）；角色文件不在或类别不符 403 `role_unavailable`；带了别的角色的预期角色头 403 `role_mismatch`；声明别的身份 403 `actor_mismatch` | 405 `method_not_allowed` |

**本机"缺凭据时本地拒绝、零请求"在网络入口上对应什么**：本机会话的客户端是 Raindown 自己的进程，所以能做到"不发请求"；网络入口的客户端是别人的程序，Raindown 管不了它发不发。对应的保证改为在中枢这一侧：**不带或带错凭据的请求在读请求体之前被拒（401 或 403），不执行任何工具、不打开任何数据、不写账本；绝不以使用者本人或任何非角色身份执行**。"零请求"这一条只属于本机会话，文档里分开写（D18）。

**同一份凭据每次调用认证两次**：外层 `POST /v1/mcp` 一次，内部重走 `/v1` 每个请求各一次。登记表里与使用有关的只有 `last_used_at`（每次认证成功写当前时间、去抖落盘），多写几次结果仍是"最近一次使用的时间"，不会不准；没有任何按次计数（不限流、不计调用次数）。试单观察挂在任务详情路由上，网络入口的一次 `task_show` 只命中它一次，与本机会话相同。以后若加按次计数，要只数外层请求，写进第 2 节的结构守卫说明。

**撤销**：撤销在内存里先生效（上一步 D3），网络入口的下一个 POST 认证时就是 401；因为每次工具调用内部还会再经 `/v1` 认证一次（D2），撤销恰好发生在一次调用进行中时，这次调用里撤销之后才发出的内部请求同样 401，工具返回 `unauthorized`。撤销不删网络客户端那边保存的东西（它的配置、它启动时读进环境变量的值），但那些值之后到中枢一律 401。

**不加什么**：不在入口上做 IP、主机名白名单（D4、D5）；不为网络入口单独限流（没有具体出错场景；不带凭据的请求在读请求体前就被拒）。

### D4 只有网络入口才有的风险

| 风险 | 怎么挡 | 依据 | 怎么测 |
|---|---|---|---|
| DNS 重绑定、浏览器跨站请求：恶意网页让使用者的浏览器向 `127.0.0.1:<端口>/v1/mcp` 发请求 | 入口上任何带 `Origin` 请求头的请求，在认证之前一律 403 `origin_not_allowed`（JSON-RPC 风格、无 `id` 的错误体）。入口不服务浏览器，不存在"合法来源"。浏览器的 `fetch` 和表单对 POST 一律带 `Origin`；GET 只回 405 且也要凭据 | MCP 规范 2025-11-25 "Transports → Security Warning"：服务端 MUST 校验 `Origin`，存在且不合法时 MUST 回 403；本地运行时 SHOULD 只绑定 localhost；SHOULD 对所有连接做认证 | 带合法角色凭据、分别带 `Origin: http://evil.example`、`Origin: null`、`Origin: http://127.0.0.1:<端口>` 请求，都是 403 且账本序号不变、凭据的最近使用时间不变（守卫在认证之前） |
| 浏览器带着凭据过来 | 浏览器拿不到角色凭据（它只在凭据文件和 bot 的配置里）；`hubAuth` 只认请求头里的 Bearer，不认 Cookie，网页会话 Cookie 在 `/v1` 上没有任何作用 | 现状 | 带有效网页会话 Cookie、不带 Bearer 请求，401 |
| 主机名伪造（`Host` 头） | **不检查**。`Host` 在经使用者的私有网络转发时会变成转发方的名字（被撤销的桥实测过 `tailscale serve` 保留 `<机器名>.<网络>.ts.net`），做白名单就要多一个配置项；DNS 重绑定已由 `Origin` 拒绝挡住，非浏览器的请求本来就能写任意 `Host`，白名单挡不住它们 | 同上 | 不同 `Host` 值请求结果相同 |
| 出错时把请求内容回显给客户端（再被转进模型或日志） | JSON 解析和外层 JSON-RPC 校验由入口先做，失败回固定文字（"请求体不是合法的 MCP 消息"），不带解析器的原始错误；工具参数错误由 `invokeOperation` 产生，与本机会话逐字相同（交付相关操作已按 `opaqueInput` 不回显键和值） | 上一步"出错说明不回显请求里的键和值" | 请求体里放一个随机标记串（格式错误的 JSON、非法 JSON-RPC、未知方法、工具参数错误四种），响应里都找不到这个标记 |
| 凭据进日志或错误 | 入口不记录请求头；`channel.bearer` 只在这次请求的内存里；`fhr_` 已有高置信遮蔽规则（上一步 D3） | 现状 | 让工具调用失败、让内部请求失败、让开发包抛错，扫响应、中枢日志、账本，找不到凭据明文和它的摘要 |
| 超大请求体占内存 | 2 MiB 上限，先看 `Content-Length` 再边读边数（`readLimitedJson`） | 现状做法 | 3 MiB 请求 413，未读完即断 |
| 协议版本 | 交给开发包：不支持的 `MCP-Protocol-Version` 回 400 | 规范"Protocol Version Header" | 一个合法、一个不支持的版本各测一次 |

**不加**：`Tailscale-Funnel-Request` 这类厂商标记头的拒绝（公网直连不在本变更内，文档写明不要用公网转发；为一家工具写判断不符合"通用"）；CORS 响应头（入口不服务浏览器，不回任何 `Access-Control-*`）。

### D5 只监听本机；私有网络由使用者自己转发；去掉 `remote`

**决定**：中枢仍只监听 `127.0.0.1`（`HUB_HOSTNAME` 不变，不加"监听地址"配置项）。要让别的机器上的 bot 用，使用者自己用私有网络工具把本机的 `/v1/mcp` 转发出去；Raindown 不提供任何东西，只在 `docs/private-network.md` 写：两种常见做法（私有网络工具的"只在网内发布"功能，只转发 `/v1/mcp` 这一个路径；SSH 本地转发）、地址怎么改进配置、**不要用把服务发布到公网的功能**（公网直连以后再做）、转发整个端口与只转发 `/v1/mcp` 对角色凭据的权限相同但会把网页登录页也暴露在网内，所以推荐只转发路径。

**为什么不加监听地址配置**：一旦能写 `0.0.0.0`，"默认只监听本机"就只剩默认；而私有网络工具本来就能把本机端口转发进网内，Raindown 多一个配置项只多一种配错的方式。

**去掉 `remote` 标注（BREAKING）**：它的唯一用途是"给另开的远程端口用"，本变更决定不开第二个端口，bot 一律用角色凭据；留着它，就有一种在任何地方都连不上的令牌，文档还要解释它。删除：`issueTokenRequest` 的 `remote` 字段与命令行 `--remote`、登记表记录的 `remote` 字段、`AuthInfo` 里 `bound.remote`、`hubAuth` 的 `remote_not_allowed` 分支与错误码、守卫表的"远程"一列、`docs/hub-auth.md` 里所有远程令牌的说明。登记表里有带 `remote` 的记录时按文件损坏处理、拒绝启动（`invalid_hub_tokens`），说明写"登记表里有已不再支持的远程令牌 <编号>…，请从 state/hub-tokens.json 删掉这几条记录再启动"（使用者已确认不需要兼容旧数据）。`creatable_by` 里 `remote:*` 这类模式是执行配置的身份模式，与令牌无关，不动。

不加会坏什么：没有私有网络说明，使用者会去找"开公网"的办法；留着 `remote`，审阅者和使用者都会以为远程 bot 该用它。

### D6 工具集合与说明同出一源；清单按当前能力

- 网络入口的 `tools/list` 由 `roleSessionToolDescriptions(ops, can)` 生成，与本机角色会话是同一个函数、同一份操作列表（去掉 `userOnly` 之后的 `operations`）、同一份说明常量；`tools/call` 走同一个 `buildServer` 的处理（名单外 `unknown_tool`）。
- **差别只有一处，写进文档**：本机会话的清单在启动时定一次（上一步 D7）；网络入口无状态，每次 `tools/list` 按这次认证时角色文件里的 `can` 生成，所以开了或收回"建任务"能力后，客户端下次拉清单就变（有的客户端只在连接时拉一次，以客户端为准）。中枢不推送清单变化。
- **逐字相同的检查**：第 2 节的测试对同一个角色、同一份 `can`，比较本机会话（真实子进程）与网络入口的 `tools/list` 结果里 `tools` 数组的 JSON 序列化逐字节相同；对同一份数据各调一遍六个工具（含一次 `not_found`、一次参数错误、一次 `claim_inactive`），比较 `content[0].text` 与 `isError` 逐字节相同。
- 8 KB 任务说明、历史分页游标、`section` 只认两个，全部照旧（都在 `/v1` 和操作里，入口不碰）。

### D7 叫醒方式：写在角色文件里

**格式**（`config/principals/<标识>.yaml`，strict，未知键报错）：

```yaml
wake:                      # 不写：自己来。写了：收通知
  url: http://127.0.0.1:8787/raindown   # 二选一：调用这个地址
  # authorization: secret://bots/grok-routine   # 可选，只能和 url 一起写：发送时带 Authorization: Bearer <密钥值>
  # command: [/Users/me/bin/poke-bot, --quiet]   # 二选一：执行这条本机命令（绝对路径加固定参数）
  pickup_minutes: 15       # 通知后多久没来领就转给你，1–1440，缺省 15
```

- `url`：`http:` 或 `https:`，不超过 2048 字符，不能带用户名密码（`user:pass@`），不能带 `#` 片段；主机不做限制（本机、私有网络地址都是正常用法，见 D10）。
- `authorization`：可选，只能和 `url` 一起写，值必须恰好是 `secret://<路径>`（路径规则同 `secretPathSchema`）；写明文按不合法处理。写了它时 `url` 必须是 `https:`，主机是回环地址（`127.0.0.1`、`::1`、`localhost`）的除外——免得密钥明文走网络。
- `command`：1–16 项，每项 1–1024 字符、不含 NUL 和换行；第一项必须是绝对路径。不做任何占位符替换。
- `url` 与 `command` 恰好一个；写了 `wake` 却两个都没有、或两个都有，文件不合法（`invalid_role`，`details.problems` 逐条）。
- 托管不是这里的选项（PRD §6.3 的"托管"是执行配置那条路，本变更不动）。

**写入时查密钥**：角色文件会进 `config/` 的提交历史。写入（网页、命令行、接口）时对 `wake.url` 和 `wake.command` 的每一项跑 `findHighConfidenceSecrets`（`core/src/ledger/redact.ts`，建任务拒绝疑似密钥用的同一套高置信规则），命中就 `invalid_role` 拒绝，说明写"地址或命令里像是有密钥（<规则名>），请改用 `authorization: secret://…` 引用，或把密钥放进你自己的脚本"，不回显命中的值。这套规则只认带厂商前缀、格式明确的凭证（误报几乎为零，所以能用来拒绝），适合这里；它抓不到没有前缀的随机串（例如查询参数里的自定义密钥），这部分靠向导文字提醒，不另加低置信规则——低置信规则会把普通的长路径、哈希误判成密钥。手改文件绕过写入入口，`raindown doctor` 用同一套规则报告。

**谁能改**：只有使用者本人——网页角色页、`raindown role add|edit`（`--wake-url <地址>` [`--wake-auth secret://<路径>`] | `--wake-command <路径> [--wake-arg <参数>]…` | `--wake-self`，`--pickup-minutes`）、手改文件。角色凭据对角色管理接口一律 `forbidden`（上一步 D4），所以角色自己改不了。网页这条写入口能写叫醒命令，等于能让中枢以使用者身份运行任意命令，它靠三项现有保护：① 只认网页登录会话（Cookie `httpOnly`、`SameSite=Strict`、路径 `/ui`，跨站发起的请求浏览器不带它）；② 每个写表单都过 `sameOrigin`（`hub/src/ui/app.tsx`：`Origin` 必须存在且等于中枢自己的本机地址，`Sec-Fetch-Site` 存在时必须是 `same-origin`，否则 403 `origin_denied`）；③ 角色页的全部写操作经 `role-routes.tsx` 的同一个 `write` 包装，先过 ②。不加新保护，第 6 节用测试钉住（跨站提交带 `wake` 命令的编辑表单被拒、文件不变，同源提交确实写入）。同一系统用户下的本机程序能改文件，这在 PRD §11.2 的"挡不住存心的本机程序"之内，网页和文档写明"能改这个文件的程序，就能让中枢替你运行任意命令；不要给 agent 写数据目录的权限"。写入沿用上一步 D2 的写入队列与 `config/` 提交。

**何时生效**：每次决定叫醒（D8）和每次超时检查（D13）都现读角色文件，改了下一次生效；已经在执行的那一次不受影响。`raindown doctor` 报告 `wake` 的问题。

**`wake` 成为保留的子命令名**：`raindown role wake <标识>`（D12）要求 `wake` 不能是角色标识，加进 `PRINCIPAL_RESERVED_IDS`；已有叫 `wake` 的角色文件按不合法处理，`raindown doctor` 提示改名（与上一步加子命令名时同样处理）。

**为什么放在角色文件而不另起配置**：叫醒方式属于"这个身份怎么被找到"，和项目范围、领取时长一样每次现读、改了立即生效、由 `config/` 的 git 留痕（PRD §2"文件是真相来源"）；另起一个文件就要再做一遍读取规则、校验和写入队列。

**为什么加 `authorization`、只加这一项**：托管 bot 的触发地址大多要 `Authorization: Bearer <key>`（Grok Bot 的 routine 触发文档明确要求，D17）；地址方式不能带，使用者点名的 bot 反而得另写脚本。只支持这一个请求头、只接受 `secret://` 引用：角色文件和 git 历史里没有密钥；解析走中枢已有的 `secret://` 运行时解析（`hub/src/secrets/service.ts`，Telegram 通道取 bot token 的同一条路，底层是 `core/src/secrets.ts` 的 `loadSecrets`），值只在内存、已在脱敏名单里。不支持任意自定义请求头、不做签名；别的鉴权形式用命令方式。

**新写进密钥库的值何时可用**：中枢的密钥服务在启动时、以及 `config/` 下任一 YAML（含 `secrets.sops.yaml`）变化时重新解密（去抖 300 毫秒，解密失败保留上一次成功的结果）；叫醒在每次发送时从内存取值，所以 `raindown secrets set` 之后几百毫秒内的下一次叫醒就用新值，不用重启。现有的"缺失引用"扫描只看 `config/*.yaml` 顶层，第 1 节把它扩到 `config/principals/*.yaml`，让 `raindown hub status`、`raindown doctor` 和角色页能指出叫醒引用的密钥不存在。

不加会坏什么：没有登记，中枢不知道找谁；放在别处，改了不立即生效、角色删了留下孤儿配置。

### D8 什么算"有活"：只叫醒任务指向的那个角色

**决定**：纯函数 `wakeTargets(event, task, principals)`（`core/src/principals/wake.ts`）返回要叫醒的角色标识集合。只考虑交付任务、只考虑 `wake` 已登记的角色、只考虑此刻按 `canSeeTask` 看得见这张任务的角色；**写这条事件的角色自己不被叫醒**（PRD §7"不响应自己的产物"）：

| 事件 | 叫醒谁 |
|---|---|
| `task.created`（进入待领；含试单主任务，不含诱饵） | `assignee` 是收通知的角色时叫醒它；**没指定 `assignee` 不叫醒任何人**（`queuedWakeRoles`） |
| `task.requeued`（重试回到待领）、`task.handed_off` 的 `release`（放回待领） | 同上 |
| `task.handed_off` 的 `reassign`（转给某个角色） | 目标角色 |
| `task.unblocked`（它的提问被回答、任务回到进行中） | 有效领取的持有角色 |
| `task.returned`（它的结果单被退回） | 有效领取的持有角色 |
| 其他（签收、取消、到期、试单结束、提问本身…） | 无 |

不叫醒的理由：签收、取消、到期之后它无事可做；它自己提问、交结果是它刚做的事。

**为什么没指定的任务不叫醒**：使用者常用的几个 bot 很可能在同一个项目里，没指定的任务会同时叫醒几个、谁快谁领，其余白跑一次（托管 bot 每次运行都计额度，D17）；人打算自己开会话做的任务也会被 bot 抢走。指给谁就叫谁，结果可预期。没指定的任务仍在待领，自己来的角色和使用者照常能领；它也不计"没人来领"（D13）。要让 bot 做，就在建任务时指给它（命令行、接口已有 `assignee`，网页新建任务页由第 6 节加"指给谁"）。

**这条规则可能改回"叫醒项目里全部收通知的角色"**（等使用者拍板）。为了改回时只动一处：判定集中在 `wakeTargets` 与 `queuedWakeRoles` 两个纯函数里，叫醒发送（D12）和超时检查（D13）都只调它们；`task.pickup_overdue` 的载荷保留能写多个角色的 `roles` 数组（账本事件是永久格式），本变更里实际只会有一个。

### D9 通知内容：只有"有活"和角色标识

**地址方式**：`POST <url>`，请求头只有 `Content-Type: application/json`、`User-Agent: raindown/<版本>`、登记了 `authorization` 时的 `Authorization: Bearer <密钥值>`（以及运行时自动加的 `Host`、`Content-Length`），请求体恰好是：

```json
{"type":"raindown.wake","version":1,"role":"<角色标识>"}
```

**命令方式**：执行登记的 `command`，不追加任何参数、不经标准输入传任何东西、不设任何 Raindown 变量（D11）。命令里本来就写死了它要叫醒谁。

**不给任务编号的理由**：① 一次通知可能对应好几件事（D12 合并），编号给不全；② bot 来了以后本来就要 `task_list mine=true` 看自己能领什么、持有什么——指派可能在通知和到达之间变了，只有中枢的当前答案可信；③ 通知会经过使用者不受 Raindown 控制的地方（bot 平台的触发记录、转发进聊天的消息），编号也是"这里有一张任务"的信息。给角色标识的理由：一个地址可能服务同一个 bot 的几个角色；它是使用者自己起的名字，不是业务数据。

**绝不能有**（测试逐项断言）：任务编号、目标、上下文、项目名、交付约定、知识、任何 Raindown 凭据或令牌、中枢地址、使用者信息、事件类型。唯一允许出现的密钥是使用者为这个地址登记的 `authorization` 引用解析出的值，且只在 `Authorization` 头里。地址方式断言整个请求（地址、全部请求头、请求体字节）只等于上面这些；命令方式断言实际收到的参数、环境变量名单、标准输入（为空）与登记的完全一致；测试数据里让任务目标、项目名、知识正文和凭据都带随机标记串，断言它们不出现在任何一处。

### D10 地址方式：中枢替人发请求

**保证**：
- 只发给角色文件里登记的那个地址（只有使用者本人能改，D7）；
- 请求方法、请求头、请求体固定（D9），不带任何 Raindown 凭据、Cookie、代理认证；登记了 `authorization` 时只多 `Authorization: Bearer <密钥值>` 这一个头；
- `authorization` 的引用解析不出来（密钥库里没有这一项、密钥库没初始化或解密失败且没有上一次的值）时**不发请求**，结果记为 `secret_missing`；角色页、`raindown hub status`、`raindown doctor` 指出缺哪个路径；
- 密钥值不出现在最近记录、试一次叫醒的返回、日志和任何错误说明里（值在中枢的脱敏名单里，记录只存结果码）；只发给 `https:` 或回环地址（D7）；
- **不跟随跳转**（`redirect: 'manual'`，3xx 记为 `redirect_refused`）——跳转会把请求带到登记之外的地方；
- **不读响应内容**：只看状态码；响应体最多读 64 KiB 后丢弃，不解析、不记录、不进任何返回或页面——对方的回复不会被当成输入；
- 总超时 10 秒（含读响应头），超时记为 `timeout`；2xx 记为成功，其余记为 `http_<状态码>`；连接失败记为 `unreachable`；
- **不重试**：没有具体场景需要它——没送到的结果由 D13 的超时转人兜底；被撤销的 Grok 桥核实过它的触发地址对非 200"表示没有开始运行"、超限"不自动重试"，盲目重试反而会撞限额。

**不保证**：对方收到了、对方会来、对方确实是你想的那个服务。**对方怎么确认这条通知真是这套中枢发的**：不需要确认。通知不带任何指令和数据，bot 收到后唯一该做的是带自己的凭据来问中枢"我有什么活"；伪造的通知最多让它白问一次。文档要求 bot 把通知只当"去看看"，不要按通知里的任何内容行事。需要防止别人随便触发它的 bot（例如触发一次要花钱），由它自己的接收端用密钥把关：Bearer 形式用 `authorization`，别的形式用命令方式（D7）。不做签名。

**请求打到本机或内网别的服务**：地址只能由使用者本人登记，使用者本来就能自己向这些地址发请求；Raindown 不阻止私有地址（本机 bot、私有网络里的 bot 是主要用法），也就不做地址解析检查。真正要挡的是"别人改了这个地址"和"请求被带去登记之外的地方"：前者由"只有本人能改"挡住，后者由不跟随跳转挡住——这也保证 `authorization` 的值不会被跳转带到登记之外的主机；发出的内容本身是空的，即便打到了内网服务也带不出任何业务数据。

**代理**：用不经代理的 `fetch`。已知例外写进文档：在 Node 下如果 Telegram 通道配置了代理，`proxiedFetch` 会打开进程级代理，叫醒请求也会经它（回环地址除外）。

不加会坏什么：跟随跳转会让请求去往登记之外的地方；读响应体会让外部内容进中枢；无超时会让一个不响应的地址卡住这个角色的后续叫醒。

### D11 命令方式：中枢替使用者起进程

**保证**：
- 只执行角色文件里登记的那条命令（只有使用者本人能改，D7），**不经外壳**（`spawn(argv[0], argv.slice(1), { shell: false })`），不追加参数，不做任何替换——来自数据的文字（任务目标、角色名、项目名）一个字也进不了参数；
- 环境变量只给白名单：`PATH`、`HOME`、`USER`、`LOGNAME`、`LANG`、`LC_ALL`、`TMPDIR`（中枢自己的环境里有就照抄，没有就不设）；中枢进程里的 `RAINDOWN_*`、`FLOW_*`、代理、各类令牌变量一律不传；
- 工作目录是使用者主目录（`os.homedir()`），不是数据目录——免得命令里的相对路径写进数据目录；
- 标准输入为空（`/dev/null`）；标准输出、标准错误读出后丢弃（只有"试一次叫醒"保留标准错误前 2 KB，过 `redactSecrets` 后只返回给本人，D12）；
- 子进程放进自己的进程组；30 秒没结束先对整组发 SIGTERM，2 秒后 SIGKILL，记为 `timeout`；退出码 0 记为成功，其余记为 `exit_<码>`，被信号结束记为 `signal_<名>`，起不来（文件不存在、不可执行）记为 `spawn_failed`；
- 中枢停止时，对还在运行的叫醒命令整组发 SIGTERM。

**不保证**：命令做了什么。它以使用者的系统用户身份运行，能做使用者能做的一切——所以"谁能登记"（只有本人）是唯一的闸门。命令如果自己脱离进程组（例如再起一个后台进程），之后的事中枢管不了；要起一个长时间运行的 agent，请让命令自己在后台启动它并立即返回（文档给例子）。

**会不会被角色自己改成任意命令**：不会经中枢——角色凭据调不到任何角色管理接口（上一步 D4，守卫表有断言）。能写 `config/principals/` 的本机程序能改，这在 PRD §11.2 之内，向导页写明。

不加会坏什么：经外壳执行会让一个角色名里的特殊字符变成命令；继承中枢的环境会把中枢进程里的变量交给第三方程序；没有超时，一个卡住的命令会让这个角色以后再也收不到通知。

### D12 合并、最近记录、试一次叫醒

- **发送时机**：`hub/src/wake/` 订阅账本（与收件箱同样用 `ledger.subscribe`，提交之后回调）。回调里只算 `wakeTargets`、把角色放进待发队列，**不等待发送**；发送在之后的异步任务里进行，异常只记日志。
- **同一角色同一时间只发一条**：某个角色有一次叫醒在进行时，新的触发只把这个角色标成"还要再发一次"，当前这次结束后再发一条；无论期间来了多少次，都只补一条。具体场景：使用者用脚本一次建十张指给同一个 bot 的任务，没有合并就会同时起十个进程、或对同一个触发地址连发十次（托管 bot 的触发有每小时次数上限）。
- **最近记录**：每个角色在内存里留最近 20 次叫醒：开始时间、用时、方式、结果（D10、D11 的结果码）、触发它的事件类型与任务编号（最多 10 个）。只给本人看：角色页、`raindown role show`、试单结果。**不进账本、重启清空**：它不是任务的事实，账本只记改变状态的事（D14）；进账本会让每一次事件都多一条通知事件、让重放和通知结果纠缠在一起。不留它的代价是使用者看不到"为什么 bot 没来"，所以留在内存。
- **试一次叫醒**：`raindown role wake <标识>`、角色页"试一次叫醒"、接口 `POST /v1/roles/:id/wake-test`（本人专用，`role.manage`）。立即按当前文件发一次，等它结束再返回：方式、结果码、用时；命令方式另带标准错误前 2 KB（遮蔽后）；地址方式不返回响应内容，也不返回请求头。这个角色正有叫醒在进行时返回 409 `wake_busy`（不排队，免得请求等到超时）；没有登记 `wake` 返回 409 `wake_not_configured`。命令行请求这一个接口时超时放宽到 45 秒。也记进最近记录（触发写"试一次"）。

### D13 没人来领，转给你

**决定**：一张**待领**的普通交付任务（不是试单），此刻有在等的收通知角色（`queuedWakeRoles` 非空；按 D8 就是 `assignee` 且它收通知），从它最近一次进入待领算起，超过这个角色的 `pickup_minutes` 还没被领走，中枢写一条 `task.pickup_overdue`。`queuedWakeRoles` 将来若改回返回多个角色，取其中最短的 `pickup_minutes`，事件格式不变。

- **只看账本和当时的角色文件，不看通知**：判定不读最近记录，通知发没发成、发了几次都不影响；中枢在通知之前崩溃、通知被合并、地址一直失败，结果都一样。这就是"通知不能改变裁决"在超时上的落法。
- **检查**：并进现有的 30 秒到期清扫（`hub/src/delivery/expiry.ts`），启动时先扫一次。每轮现读一次全部角色文件。
- **事件**：`task.pickup_overdue{ queued_seq, roles, pickup_minutes }`，写入者 `hub`。`queued_seq` 是让任务最近一次进入待领的那条事件（`task.created`、`task.requeued`、`task.handed_off` 的 `release`）的序号；`roles` 是当时在等的收通知角色（排序去重，1–64 个；本变更里只会有一个）；`pickup_minutes` 是取到的时长（多个时取最短）。账本校验只用事件里的值：任务是交付任务、不是试单、在 `queued`；`queued_seq` 等于最近一次进入待领的事件；这次待领期间还没有过这种事件；事件时间不早于 `queued_seq` 那条事件的时间加 `pickup_minutes` 分钟。
- **结果**：任务**仍是待领、谁来都照常能领**（迟到的 bot 来了照样接走，不制造冲突：待领的任务没人在做）；投影 `tasks.pickup_overdue_at` 记下时间，阶段变成"等你安排"（进"等你"一列）；收件箱开一条"没人来领"（D16）。任务离开待领（领走、换手、取消）时清空 `pickup_overdue_at`、关闭这条收件箱条目；之后再回到待领，重新计时。
- **与"领取到期"的关系**：不是同一个机制。领取到期管的是"领走了没交"（任务 `running → blocked`，不再接受原领取的写，上一步 D10）；这里管的是"通知了没人领"（任务状态不变）。转给某个角色（`reassign`）之后它没来，任务已经是那个角色持有的 `running`，沿用领取到期，不另算。
- **自己来的角色、没指定的任务不计时**：只对指给收通知角色的任务计时；指给自己来的角色、或没指定的任务，不产生这条事件（PRD 只要求收通知的超时转人；没指定的任务谁都没被通知）。

不加会坏什么：没有这条事件，"通知了没人来"只能靠使用者自己发现；把它挂在通知结果上，中枢崩溃或合并就会让该转人的任务漏掉。

### D14 通知不影响裁决、不进账本

- 叫醒在账本事务**提交之后**才开始（D12），发送失败、超时、对方来不来，都不改变任何任务状态、领取、结果单和签收。
- 账本里没有任何通知记录；`task.pickup_overdue` 的写入不读通知结果（D13）。重放账本不需要、也拿不到任何通知信息。
- 收件箱"没人来领"条目的正文只写账本里的事实（谁在等、从何时起），不写"通知发送失败"之类——条目附上角色页链接，最近记录在那里看。

### D15 接入向导、配置生成、试单

**向导**（上一步 D14 的五步变成六步）：① 起名、类别、项目、能力、领取时长 → ② 预览 → ③ 签发凭据，**选连法（本机连接 / 网络入口）**，选工具、复制配置 → ④ **选叫醒方式**（自己来 / 收通知：地址 / 收通知：本机命令；填等多久转人；"试一次叫醒"）→ ⑤ 跑试单 → ⑥ 看结果。选"网络入口"时页面多写一段（与本机不同的那部分 §11.2 说明）："凭据会放在 bot 所在的机器上，那台机器上的程序都能读到它；撤销立即生效，但已经在那台机器上开始的运行中枢停不下来"；地址给的是 `http://127.0.0.1:<端口>/v1/mcp`，并链接 `docs/private-network.md`。

**配置生成**（`core/src/principals/agent-config.ts`，纯函数）：输入加 `connect: 'local' | 'network'` 与 `url`；工具加 `generic`（只在网络方式下可选）。网络方式的输出：

- **Claude Code**：`.mcp.json` 的 `{"type":"http","url":"<地址>","headers":{"Authorization":"Bearer ${RAINDOWN_ROLE_TOKEN}"}}`；`.claude/settings.json` 的逐个放行（与本机相同）；试用命令 `RAINDOWN_ROLE_TOKEN="$(cat '<凭据文件>')" claude -p --mcp-config .mcp.json --strict-mcp-config --allowedTools '<逐个列出>' -- '<提示词>'`。依据：官方文档写明 `.mcp.json` 的 `headers` 支持 `${VAR}` 展开（名字不在它"读作空"的凭据变量名单里即可）；`headersHelper` 在项目范围要先信任文件夹（等于改全局配置），不用它。
- **Codex**：试用命令 `RAINDOWN_ROLE_TOKEN="$(cat '<凭据文件>')" codex exec --ephemeral --ignore-user-config -c 'mcp_servers.raindown.url="<地址>"' -c 'mcp_servers.raindown.bearer_token_env_var="RAINDOWN_ROLE_TOKEN"' -c '…tools.<工具>.approval_mode="approve"'… -- '<提示词>'`；项目 `.codex/config.toml` 片段同样写 `url` 与 `bearer_token_env_var`。依据：官方文档 Streamable HTTP 一节的 `url`、`bearer_token_env_var`。
- **Antigravity**：工作区 `.agents/mcp_config.json` 的 `{"serverUrl":"<地址>","headers":{"Authorization":"Bearer <把凭据文件的内容填在这里>"}}`，注明"官方文档只给了字面请求头的写法，这样会把凭据写进这个文件；更稳妥的是用 ACP 在 `session/new` 里传入同一段配置"（ACP 的 `initialize` 返回里声明过 `mcpCapabilities.http: true`，上一轮实测看到）。Antigravity 不是验收必过项。
- **通用说明**（`generic`）：地址；方法只用 POST；MCP Streamable HTTP、无会话、只回 JSON、GET 回 405；请求头 `Authorization: Bearer <凭据>`、`Accept: application/json, text/event-stream`；不要带 `Origin`；凭据每次启动从凭据文件读，不要写进配置；工具名单；一段不把凭据放进命令行参数的自检示例（`printf 'Authorization: Bearer %s\n' "$(cat '<凭据文件>')" | curl -sS -H @- -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' --data '<initialize 请求>' '<地址>'`）；再加一段"bot 不在这台电脑上时"：凭据文件的内容由使用者自己放进 bot 平台保存密钥的位置（连接器的请求头设置、平台的密钥变量），不要写进提示词、聊天或任务内容；撤销后重新签发要再放一次。本机的写法（启动时从凭据文件读）不变。

`RAINDOWN_ROLE_TOKEN` 只是写给客户端工具的变量名，Raindown 自己从不读它（第 2 节加断言：`HubClient` 在任何模式下都不读这个变量）。`raindown role config <标识> --tool claude|codex|agy|generic [--network] --credential-file <路径>`；`generic` 不带 `--network` 是用法错误。网络方式的地址由中枢给出（网页）或从 `config/hub.yaml` 算出（命令行）。文档 `docs/agent-access.md` 加四段生成区（`<!-- generated:role-config-network:<工具> -->`），由现有守卫逐字比较。

**试单**：收通知的角色跑试单时，建试单的那条 `task.created`（主任务指给它）按 D8 叫醒它，bot 自己来做四步。试单结果（`GET /v1/roles/:id/trials/:run`）多一个只读字段 `wake`：最近记录里触发任务是这一轮主任务的那次叫醒（时间、结果码），以及之后第一条领取的时间；能力多一项"收到通知后来领"，**只有**叫醒结果为成功、且这一轮主任务的领取时间晚于这次叫醒开始时间时点亮，否则写"这次试单没测到"（自己来的角色写"不适用"）。最近记录在内存里，中枢重启后这一项写"中枢重启过，看不到这次的叫醒记录，请重跑试单"。试单四步的判定（`trialResult`）不变，不看通知。试单不计"没人来领"（D13）。

### D16 接口、操作、事件、表、错误码

**接口**（`ENDPOINTS` 从 58 到 61 项；`scoped` 从 8 到 10 项）：

| 接口 | 方法与路径 | 本人专用 | `role` |
|---|---|---|---|
| `mcp` | `POST /v1/mcp` | 否 | `scoped` |
| `mcp-stream` | `GET /v1/mcp` | 否 | `scoped` |
| `role-wake-test` | `POST /v1/roles/:id/wake-test` | 是 | `deny` |

`EndpointDef` 加可选的 `envelope: 'mcp'`：这两个接口的请求和响应是 JSON-RPC，不是 `{ ok, data }` 信封；`HubClient` 的 `JsonEndpoint` 类型排除它们（与事件流 `events` 同样处理），`schemas:check` 为它们导出一条说明"见 MCP 规范 2025-11-25"的占位模式。`hub-daemon` 的"请求与响应体都由 JSON Schema 描述"相应写明这一例外。

**操作**：`role_wake_test`（`raindown role wake <标识>`，`userOnly`，策略动作 `role.manage`）；`role_add`、`role_edit` 输入加 `wake_url?`、`wake_authorization?`（`secret://` 引用）、`wake_command?`（数组）、`wake_self?`（布尔，`edit` 时清掉 `wake`）、`pickup_minutes?`；`role_show` 输出加 `wake` 与 `recent_wakes`；`role_config` 输入加 `network?` 与工具 `generic`。

**事件与表**：

| 事件 | 载荷 | 写入者 | 状态 | 投影 |
|---|---|---|---|---|
| `task.pickup_overdue`（新） | `queued_seq`、`roles`、`pickup_minutes` | `hub` | 不变（`queued`） | `tasks.pickup_overdue_at` 置为事件时间 |
| 进入非 `queued` 的任何事件（改投影） | 不变 | 不变 | 不变 | `pickup_overdue_at` 清空 |

`tasks.pickup_overdue_at`（可为空）走补列清单；`ledger-property` 生成器加入新事件。

**错误码**：新增 `origin_not_allowed`(403)、`method_not_allowed`(405)、`wake_not_configured`(409)、`wake_busy`(409)；删除 `remote_not_allowed`。叫醒结果码另加 `secret_missing`（不是接口错误码，只出现在最近记录与试一次叫醒的结果里）。说明不回显请求里的键和值。

**阶段**：`交付任务的阶段` 的顺序变成：① 等你安排（领取到期）② 等人回答 ③ **等你安排（待领且没人来领）** ④ 待领 ⑤ 等人审阅 ⑥ 工作中。

**收件箱**：`task.pickup_overdue` 开一条 `pick.<seq>`，标题"没人来领：<目标前 60 字>"，正文写哪些角色在等、从什么时候起、等了多久，附任务页和角色页链接；没有回复动作（换手、自己领、取消都在任务页做）。任务离开待领时关闭（原因"已有人领取"、"已换手"、"已取消"）。重启补偿：任务仍待领且 `pickup_overdue_at` 不为空、没有打开的条目时补开一条，已关闭的不复活。试单不开。

**策略**：`raindown role wake` → `role.manage`；`role_wake_test` 进 `RAINDOWN_TOOL_ACTIONS`。

**网页新建任务页**：`/ui/tasks/new` 加一个可不选的"指给谁"（表单字段 `assignee`，加进 `CREATE_FORM_FIELDS`），选项是能进所选项目的角色（与建任务服务对 `assignee` 的校验同一个来源），收通知的角色旁标"会收到通知"；提交走现有的建任务服务，不另写校验（指给看不到这个项目的角色由服务拒绝，页面按现有方式显示原因并保留已填内容）。命令行 `--assignee` 与接口已有，不动。

### D17 Grok bot、Orca bot 的真实形态

使用者点名的两种 bot 只是例子，本变更不为它们写任何代码；下面核对它们能不能按通用方式接。来源：Grok Bot 官方文档，现在在 docs.grok.com/grok-bot（docs.x.ai/grok-bot 会跳转过去），2026-12-21 核对 mcp、routine-triggers、security/network-and-connectivity 三页；Orca bot 是本机 `orca` 命令行 1.4.315 的帮助文字（`orca bot --help`、`orca bot tools add --help`、`orca automations create|run --help`）。被撤销的 Grok 专用桥（专用端口、专用 webhook 主机白名单、专用派工信封）不恢复。

**Grok Bot**（以下为官方文档陈述）：
- **远程连接器**：Streamable HTTP，由 xAI 的服务端发起，"not through the computer's network"；支持固定 Bearer 和自定义请求头（mcp 页）。所以它连不到只监听本机、只在私有网络里的网络入口，要等公网入口（不在本变更内）。
- **标准输入输出方式的 MCP 服务**：跑在 bot 的云电脑上（mcp 页）。在云电脑上跑一个通用的"标准输入输出转 HTTP"小程序连网络入口，前提是云电脑能进使用者的私有网络——这只有 **Enterprise 方案**可以（接入公司的 tailnet 或自带联网程序，文档里测过的做法是 Tailscale）；**Teams 方案改不了这些网络设置**（security/network-and-connectivity 页）。这个小程序是第三方的，不属于 Raindown。
- **凭据**：远程连接器的请求头填 `Authorization: Bearer <角色凭据>`；云电脑那条路由小程序从云电脑上保存的密钥读（D15 的通用说明"bot 不在这台电脑上时"）。
- **叫醒**：routine 的 webhook 触发要求 `POST` 带 `Authorization: Bearer <触发密钥>`；200 表示请求被接受，routine 没有收窄 webhook 触发条件时即开始运行；每小时 300 次（全部 routine 合计）与 200 次（单个 routine）是对所有触发方式合计的运行次数上限，超限的那次失败且不重试（routine-triggers 页）。按 D7，直接用**地址方式加 `authorization: secret://…`** 即可，不用另写脚本；D12 的合并让一次批量建任务只触发两次运行，D10 的不重试与它"超限不重试"一致。被叫醒的 routine 仍要能连上 MCP 才能来领，受上面两条的限制。
- **结论**：本变更做完，Grok Bot 能被叫醒；能来领需要 Enterprise 方案的云电脑进私有网络（加第三方转接小程序），否则等公网入口。

**Orca bot**（帮助文字，未实测）：
- **怎么接**：`orca bot tools add <url|command>`，按地址或按启动命令给 bot 一个 MCP 服务；bot 跑在 Orca 所在的电脑（或配对的 Orca 服务器）上。与中枢同一台电脑时，用命令方式接上一步已有的本机角色会话；按地址接网络入口也可以。
- **未核实**：① 命令方式能否带上 `RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE` 两个环境变量（帮助里没有 `-e` 一类的选项；写成 `env 变量=… <raindown 路径> mcp --role <标识>` 是否被接受要实测）；② 按地址接时能否带固定的 `Authorization` 请求头（帮助里只提到"在浏览器里登录"的服务要 `tools connect`）。这两项保留为未核实，演示阶段由使用者和协调者一起确认；本变更的验收不动使用者的 Orca 配置。
- **叫醒**：命令方式登记 `orca` 可执行文件的绝对路径加 `automations run <自动化编号>`（帮助文字：立即运行一个自动化）；需要 Orca 正在运行，实际效果未实测。Orca 自动化的定时触发属于"自己来"。

### D18 上一步写着"本机""凭据文件"的地方，逐处对照

| 位置 | 原话的意思 | 对网络入口 | 本变更怎么改 |
|---|---|---|---|
| `role-session` 全部 | 本机起进程的角色会话 | 不适用（网络入口另有 `role-network-entry`） | 不改；`role-network-entry` 写明"与本机角色会话同一套工具"，两边互相指向 |
| `role-session`"凭据只来自指定文件，缺了不退回" | 本机会话只读 `RAINDOWN_HUB_TOKEN_FILE`，缺了本地 `credential_missing`、零请求 | 分开说：网络入口只认请求头里的 Bearer；缺了 401、零执行（D3）；"零请求"不适用 | 不改该要求；新能力里另写 |
| `role-identity`"角色凭据"：明文写进数据目录的凭据文件、0600 | 同样成立 | 同样成立：网络方式的配置也从这个文件读（D15） | 不改 |
| `role-identity`"角色凭据"的撤销场景："连着的本机会话下一次调用返回 `credential_missing`" | 本机会话 | 分开说：网络入口下一次调用 401 | 在 `hub-daemon`"Token 认证"的 MODIFIED 里补网络入口一句；`role-network-entry` 加撤销场景 |
| `hub-daemon`"Token 认证"最后一条 | 撤销后本机会话 `credential_missing` | 分开说 | MODIFIED |
| `hub-daemon`"本机 HTTP API"：只监听本机、请求响应由 JSON Schema 描述 | 只监听本机：同样成立；JSON Schema：网络入口例外 | MODIFIED 写明例外 |
| `role-onboarding`"接入向导"的 §11.2 说明（同一台电脑、同一个系统用户） | 本机 | 网络方式另加一段（D15） | MODIFIED |
| `role-onboarding`"生成三种本机工具的配置" | 本机 | 不适用 | 不改；另加"生成网络方式的配置" |
| `docs/roles.md`"凭据"：一个角色可以有多份，"本期角色会话从本机数据目录取中枢地址和凭据" | 本机 | 分开说 | 改写，加网络方式一段 |
| `docs/roles.md`"凭据"：撤销后"已经打开的工具会话下一次调用会收到'没有配置角色凭据'" | 本机 | 分开说：网络客户端下次调用被拒（多数客户端显示连接失败） | 改写 |
| `docs/roles.md`"能挡住什么"：同一台电脑同一个系统用户 | 本机 | 网络方式另加：凭据在 bot 的机器上；远处已开始的运行停不下来（PRD §11.2） | 加一段 |
| `docs/roles.md`"出了问题"表 | 本机会话的几种报错 | 网络入口另有 401、403 `forbidden`（拿错了令牌）、403 `origin_not_allowed`、405 | 加几行 |
| `docs/hub-auth.md`"令牌和角色凭据"：明文"供本机工具配置引用" | 本机 | 改为"供工具配置引用（本机会话读文件路径；网络客户端在启动时读进请求头）" | 改写 |
| `docs/hub-auth.md`"角色会话"一节 | 本机会话 | 不适用 | 后面加"网络入口"一节 |
| `docs/hub-auth.md`"能签发什么"、判定表、身份×接口表、附加条件表、信任边界里的远程令牌 | `remote` | 删除 | 改写（D5） |
| `docs/agent-access.md`"网络方式（Streamable HTTP）：文档所述，未实测" | 未实测 | 第 10 节实测后改为实测记录 | 改写 |
| `docs/demo.md`"当场演示"的缺凭据、撤销两步 | 本机会话 | 网络入口另演示 | 加步骤 |
| `docs/delivery-tasks.md` 第 200 行"中枢管不了对方机器上已经在跑的进程" | 同样成立 | 同样成立 | 不改 |
| `core/src/ledger/protocol.ts` 的 `CREDENTIAL_MISSING_MESSAGE` | 本机会话 | 不适用（网络入口不会产生它） | 不改；测试断言网络入口永远不返回它 |

### D19 演示环境、文档与验收范围

- `bun run demo bot <角色标识> --credential-file <路径> [--listen <端口>] [--ignore]`：起一个**脚本扮演的常驻 bot**（`scripts/demo-bot.ts`，用 MCP 开发包的 Streamable HTTP 客户端连 `http://127.0.0.1:<演示端口>/v1/mcp`）。`--listen` 时在本机端口收地址通知，每收到一次就做一遍"`task_list mine=true` → 对能领的逐张 `task_claim` → `task_show` → 按约定填结果单 `raindown_report`"；试单主任务按固定模板做四步。`--ignore` 时收到通知什么也不做（演示超时转人）。另有 `bun run demo bot … --once`：做一遍就退出，用来登记成命令方式。它只是演示脚本，不进产品代码，不读演示目录之外的任何东西；凭据只经文件读入内存、不出现在命令行参数。
- `bun run demo env` 多输出网络入口地址。
- `docs/demo.md` 加"网络入口与叫醒"一节：脚本 bot 经网络入口接入并通过试单；派一张任务 → 它收到通知 → 来领、交结果；`--ignore` 时等 `pickup_minutes`（演示里设 1 分钟）后任务"等你安排"、收件箱一条；撤销凭据后它下一次调用 401；它拿别的项目的任务编号来读，与不存在一样。命令块不带 `#` 说明（上一步的守卫）。
- 新增 `docs/private-network.md`（D5）；`docs/roles.md`、`docs/hub-auth.md`、`docs/agent-access.md` 按 D18 改。
- **真实工具验收**：Claude Code、Codex 必过（网络方式配置连入口、通过试单）；Antigravity 可选（ACP 传入配置）；一条命令方式（命令在后台启动一个真实工具会话后立即返回）和一个地址方式（演示脚本 bot）的叫醒各实测一次。只用项目级配置、命令行临时参数、临时数据目录。

### D20 轻量预算对账与"不加会坏什么"汇总

PRD §3 对账：**装起来**——不加进程、不加端口、不加数据库、不加队列，叫醒命令是使用者自己的程序、30 秒内结束；仍不需要公网端口。**接一个新工具**——网络方式同样只是"签发、复制配置、跑试单"，Raindown 代码零改动；第 10 节对 Claude Code、Codex 计时。**agent 要学的**——仍是六个工具、8 KB。**平时的打扰**——通知是发给 bot 的，不是给人的；只有通知了没人来才有一条收件箱条目。**对模型的依赖**——零。

| 新增 | 不加会坏什么 |
|---|---|
| 接口 `POST /v1/mcp` | 不能在本机起进程的 bot 接不进来 |
| 接口 `GET /v1/mcp`（405） | 客户端按规范先试 GET 拉流，拿到 404 会误以为会话失效；不登记就被角色默认拒绝成 403 |
| `Origin` 拒绝 | 恶意网页可经使用者的浏览器探测本机入口（规范 MUST） |
| `RoleBinding.channel` 与 `HubClient` 的网络通道 | 入口只能直接调服务层，成为旁路（D2） |
| 结构守卫测试 | 下一次改动在入口里直接读数据 |
| 角色文件 `wake`（含 `pickup_minutes`） | 中枢不知道找谁、等多久；只用一个固定时长，秒级来的本机 bot 和分钟级排队的云端 bot 必有一个不合适 |
| `wake.authorization`（只接受 `secret://`）与结果码 `secret_missing` | 托管 bot 的触发地址要 Bearer（Grok Bot 文档），地址方式就用不上，使用者点名的 bot 得另写脚本；不用引用就会把密钥写进 `config/` 的提交历史 |
| 写入角色文件时的高置信密钥检查 | 使用者把带密钥的地址或命令参数写进角色文件，密钥进 `config/` 的提交历史 |
| 新建任务页"指给谁" | 只叫醒 `assignee` 之后，网页建的任务永远叫不醒任何 bot |
| 叫醒发送器（地址、命令）与合并 | 没有"有活"的出口；没有合并时一次批量建任务起十个进程 |
| 内存里的最近记录 | 使用者看不到 bot 为什么没来 |
| 接口与命令"试一次叫醒" | 只能等真有任务才知道配错了 |
| 事件 `task.pickup_overdue`、列 `pickup_overdue_at` | 通知了没人来只能靠人自己发现；阶段和收件箱需要账本里的事实才能重建 |
| 收件箱"没人来领"条目、阶段规则 | 同上 |
| 错误码四个 | 拒绝原因分不清，向导无法给出正确指引 |
| 配置生成的网络方式与通用说明 | 使用者要自己拼请求头，容易把凭据写进配置文件 |
| `docs/private-network.md` | 使用者去找开公网的办法 |
| 删 `remote` | 留着一个哪儿都连不上的令牌种类 |

### D21 合并顺序

一个变更，按 tasks.md 的节合并，不建长期集成分支。第 1 节（定死数据结构和接口、删 `remote`）先合；第 2（网络入口）、3（叫醒发送）、4（没人来领）、5（配置生成）四节之后可并行，各自开合并请求、各自带测试；第 6 节（网页）在 2–5 之后；第 7 节（演示与文档）在 2、3、5、6 之后；第 8 节（不开模型的端到端）在全部之后；第 9 节（真实工具验收）最后。中途任何一次合并的主分支都是安全的：网络入口一合并就只接受已有的角色凭据、经过已有的全部守卫；叫醒发送一合并就只执行使用者本人登记的东西；第 3 节合并前角色文件虽然已经能写 `wake`（第 1 节），但没人发送。每节合并时 `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 都要过。

## Risks / Trade-offs

- **每次工具调用在进程内多一次 HTTP 层处理** → 不出网络；第 2 节量一次写进回执。换来的是没有第二套实现。
- **无状态 + 每次拉清单** → 开关能力后不同客户端看到新清单的时机不同；文档写"以客户端为准，必要时重连"。
- **不检查 `Host`** → 非浏览器的客户端可以写任意 `Host`，但它们本来就要凭据；DNS 重绑定由 `Origin` 拒绝挡住。若某个客户端带 `Origin`，它会被拒——真实工具验收逐个确认三家不带。
- **叫醒命令以使用者身份运行** → 只有本人能登记；能写数据目录的本机程序能改，属于 PRD §11.2 的已知边界，向导页写明。
- **通知不签名** → 伪造的通知最多让 bot 白问一次；需要防滥用的接收端自己用密钥把关（`authorization` 或命令方式）。
- **只叫醒 `assignee`** → 没指定的任务不会叫醒 bot，也不计没人来领；网页新建任务页加"指给谁"。这一条可能由使用者改回"叫醒项目里全部收通知的角色"，改动只在两个纯函数里。
- **最近记录只在内存** → 重启后看不到之前的叫醒；超时转人不依赖它。
- **待领超时按"最近一次进入待领"起算** → 角色从自己来改成收通知时，已经待领很久的任务下一轮检查就会转人；这是期望的（改了就生效）。
- **Node 下 Telegram 代理是进程级的** → 叫醒请求也可能经代理；文档写明，Bun 下不受影响。
- **去掉 `remote` 是不兼容改动** → 使用者已确认不需要兼容旧数据；启动时写明删哪几条。

## Open Questions

- D8"没指定的任务不叫醒"由使用者最后拍板；改回时只动 `wakeTargets`、`queuedWakeRoles` 及其用例和对应场景，事件格式不变。
- D17 里 Orca bot 的两项未核实（命令方式能否带环境变量、按地址接时能否带固定请求头）只影响使用者能否把它配出来，不改变本变更的接口，演示阶段由使用者和协调者一起确认。
- 其余没有会改变规格或任务拆分的问题。
