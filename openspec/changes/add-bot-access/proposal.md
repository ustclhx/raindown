# Proposal

## Why

产品定义 v0.8（`docs/prd.md` §6.2、§6.3、§6.4、§7、§11.2、§13、§14 第 3 步）要求：常驻的 bot 带着自己的角色凭据经一个通用的 MCP 网络入口进来领活；有活时中枢发一条不含敏感内容的通知叫醒它，通知了没来就转给人。上一步 `add-role-claims` 只做了本机连接和"自己来"，现在做不到——

- 中枢只有标准输入输出方式的角色会话（`raindown mcp --role`），必须在中枢所在的电脑上起进程、从数据目录读凭据文件。不能在本机起进程的 bot（在别的机器上、在云上、或者只会连地址的客户端）接不进来。
- 中枢没有任何"有活了"的出口：角色只能等人打开会话或靠工具自己的定时去轮询。常驻 bot 不知道什么时候该来。
- 登记表里还留着一种 `remote` 标注的令牌，原本留给已经撤销的 Grok 专用桥；它在中枢的唯一端口上一律被拒，什么也连不上，只剩一个让人误会的概念。

不做这一步会坏什么：PRD 的"任何能讲 MCP 的 bot 都能进来领活"只对本机工具成立；Orca bot、Grok bot 这类常驻 bot 要么接不进来，要么只能靠轮询，任务没人来领时也没有人知道。

## What Changes

- **网络入口**：中枢在现有端口上多一个 MCP 网络入口 `POST /v1/mcp`（MCP Streamable HTTP，无状态，只回 JSON，不开推送流；`GET /v1/mcp` 回 405）。只接受角色凭据（`Authorization: Bearer <角色凭据>`）；使用者令牌、普通绑定令牌、节点令牌、唤醒令牌、派工令牌一律被拒，绝不以本人或其他身份执行任何工具。带 `Origin` 请求头的请求在认证之前一律 403（MCP 规范要求防 DNS 重绑定，入口不服务浏览器）。入口列出的工具和说明与本机角色会话逐字相同，由同一份操作定义、同一个工具清单函数生成；每一次工具调用都以这份凭据在中枢内部重新走一遍现有的 `/v1` 接口，经过同一套鉴权、接口登记、可见范围和裁决，不另开读写路径。
- **只监听本机**：中枢仍只监听 `127.0.0.1`，不新开端口、不加主机名白名单。要给别的机器用，由使用者用自己的私有网络工具把 `/v1/mcp` 转发出去（文档给出做法和不要做的事）；公网直连不做。
- **BREAKING：去掉 `remote` 标注**：`raindown hub token issue --remote`、登记表的 `remote` 字段、错误码 `remote_not_allowed` 一起删掉；bot 一律用角色凭据。登记表里还有 `remote` 记录时中枢拒绝启动并写明删哪几条。
- **叫醒方式**：角色文件多一个可选的 `wake`：不写就是"自己来"；写了就是"收通知"，二选一登记一个地址（`url`，可选再加一个 `authorization: secret://<路径>`，发送时带 `Authorization: Bearer <密钥值>`，托管 bot 的触发地址大多要它）或一条本机命令（`command`，绝对路径加固定参数），另有 `pickup_minutes`（通知后多久没来领就转给你，1–1440，缺省 15）。只有使用者本人能改（角色页、`raindown role add|edit`、手改文件），每次叫醒时现读，改了下一次生效。写入时地址和命令里出现疑似密钥（建任务拒绝用的同一套高置信规则）就拒绝，提示改用 `authorization` 引用或放进自己的脚本。
- **通知叫醒**：有活时（指给它的任务进入待领、转给它、它的提问被回答、它的结果单被退回；**没指定 `assignee` 的任务不叫醒任何人**，免得同一项目里几个 bot 同时被叫醒、谁快谁领）中枢在写完账本之后另行发一条通知。通知只有"有活"和角色标识，不含任务编号、目标、项目、知识和任何 Raindown 凭据；调地址时只 POST 一个固定格式的小 JSON（登记了 `authorization` 时多一个请求头，引用解析不出来就不发），不跟随跳转，不读响应内容，10 秒超时，不重试；执行命令时不经外壳、不加任何参数、只给白名单环境变量、工作目录是使用者主目录、标准输入为空、30 秒超时、输出丢弃。同一角色同一时间只发一条，期间新来的合并成一条随后再发。
- **通知只是提醒**：发没发成、对方来没来都不改变任何裁决；通知的结果不进账本，只在中枢内存里留每个角色最近 20 次的记录给使用者看。
- **没人来领转给你**：一张指给收通知角色的待领交付任务，待领超过这个角色的 `pickup_minutes` 还没人领，中枢写一条 `task.pickup_overdue`：任务仍是待领、谁来都能领，但阶段变成"等你安排"、收件箱多一条"没人来领"，领走、换手或取消时这条自动关闭。判定只看账本和当时的角色文件，不看通知发没发成。已经领走的任务"转给它之后没来"沿用上一步的领取到期。
- **试一次叫醒**：`raindown role wake <标识>` 和角色页的"试一次叫醒"立即按登记的方式发一次，返回结果（地址方式给状态码，命令方式给退出码和去掉密钥的前 2 KB 错误输出），只给本人。
- **接入向导、试单、配置**：向导第 ③ 步可选"本机连接"或"网络入口"；网络方式为 Claude Code、Codex、Antigravity 各生成配置，另给一份任意 MCP 客户端的通用说明。Claude Code、Codex 和通用说明里凭据在启动时从凭据文件读进环境变量或请求头，不写进配置文件；Antigravity 官方文档只给了字面请求头的写法，生成的片段留占位并写明"这样会把凭据写进工作区文件"，推荐改用 ACP 在会话里传入。新增一步"选叫醒方式"。收通知的角色跑试单时，建试单会叫醒它；试单结果多一行"收到通知后来领"，只有叫醒成功且之后领取了才点亮。`raindown role config` 加 `--network` 与 `--tool generic`；通用说明另写"bot 不在这台电脑上时"凭据由使用者放进 bot 平台保存密钥的位置。网页新建任务页加可不选的"指给谁"，标出哪些角色会收到通知。
- **演示与文档**：`bun run demo bot` 起一个脚本扮演的常驻 bot（经网络入口接入、收地址通知或被命令叫醒）；`docs/demo.md` 加网络入口与叫醒的当场演示；`docs/roles.md`、`docs/agent-access.md`、`docs/hub-auth.md` 同步，并写一份把入口放进私有网络的说明。

## 不做

- 公网直连、公网上的身份验证流程（OAuth 等）、多人登录与成员。网络入口不实现 MCP 授权规范里的 OAuth，只认中枢签发的角色凭据。
- 为任何一种 bot 写的专用适配、聊天桥、消息通道（Telegram 通道是已有的另一件事，不动，也不用来叫醒 bot）。Grok bot、Orca bot 只作为例子在 design 里核对它们能不能按通用方式接。
- 自动化角色的定时触发、限额、健康检查和工作汇总（`add-observations-and-triage`）；数据入口。
- 知识四级、规范随任务送达（`add-reviewed-knowledge`）。
- `task_propose`、`kb_propose`、`data_put`、`data_query` 的角色开关。
- 托管任务、节点、主管的现有行为；替使用者改各工具的配置文件；替使用者配置私有网络。
- 通知的签名、重试、送达回执；除 `Authorization: Bearer` 之外的任意自定义请求头（别的鉴权形式用命令方式）；通知内容的个性化（按事件写不同的话）；把每次通知记进账本；任务页"再通知一次"。
- 网络入口的主机名白名单、限流；命令行显示凭据明文。
- 网络入口的推送流、会话、断线续传、服务端主动通知（工具清单变化也不推送）。

## Capabilities

### New Capabilities

- `role-network-entry`：中枢的 MCP 网络入口：路径、传输与方法、只认角色凭据、各种令牌的结果、`Origin` 拒绝、只监听本机、与本机角色会话同一套工具与返回、每次调用经现有接口重核、不成为旁路、出错不回显请求内容。
- `role-wake`：角色的叫醒方式与通知：登记（地址或本机命令）、谁能改、何时生效、什么算"有活"、通知内容只能有什么、地址与命令各自保证什么不保证什么、同一角色合并、通知不影响裁决、最近记录、试一次叫醒、待领超时转给人。

### Modified Capabilities

- `role-identity`：角色文件加 `wake`；`wake` 成为保留的子命令名，不能当角色标识。
- `role-onboarding`：向导加"网络入口"连法和"选叫醒方式"一步；生成网络方式的配置与通用说明；试单验证"收到通知后来领"。
- `role-visibility`：守卫表的调用方从九种变成八种（去掉远程令牌），接口清单加网络入口与试一次叫醒。
- `hub-daemon`：中枢 HTTP API 里网络入口按 MCP 规范收发；令牌认证去掉 `remote`；撤销对网络入口同样立即生效。
- `task-ledger`：新事件 `task.pickup_overdue` 及其写入规则。
- `task-stage`：交付任务的阶段多一条"待领但没人来领"→ 等你安排。
- `inbox`：没人来领的条目及其自动关闭。
- `policy-engine`：`raindown role wake` 识别为 `role.manage`。
- `demo-environment`：演示里的脚本 bot 与当场演示的新步骤。
- `task-board-web`：新建任务页加"指给谁"；角色页的写表单（含叫醒命令）跨站提交被拒。

## Impact

- 代码：`packages/mcp/src/server.ts`（角色会话服务与传输分开，供网络入口复用）；`packages/core/src/daemon/client.ts`（角色客户端的"网络通道"：凭据和请求出口由调用方给出，不读文件和配置）、`packages/core/src/ops/operation.ts`（角色绑定带通道）、`packages/core/src/principals/`（角色文件 `wake`、叫醒目标判定、配置生成的网络方式）、`packages/core/src/ledger/{events,protocol,stage,task}.ts`、`packages/core/src/ops/roles.ts`、`packages/core/src/policy/actions.ts`；`packages/hub/src/server/{auth,tokens,token-routes,run}.ts`、`packages/hub/src/app.ts`、新目录 `packages/hub/src/mcp-entry/` 与 `packages/hub/src/wake/`、`packages/hub/src/ledger/{schema,apply,store,tasks}.ts`、`packages/hub/src/delivery/expiry.ts`、`packages/hub/src/inbox/reactor.ts`、`packages/hub/src/principals/{service,routes,trial}.ts`、`packages/hub/src/ui/role-*.tsx`、`packages/hub/src/ui/task-routes.tsx`（新建任务页"指给谁"）、`packages/hub/src/secrets/service.ts`（缺失引用扫描扩到 `config/principals/`）；`packages/cli/src/commands/hub.ts`（去掉 `--remote`）；`scripts/demo.ts`、新脚本 `scripts/demo-bot.ts`。
- 接口：新增 `POST /v1/mcp`、`GET /v1/mcp`（405）、`POST /v1/roles/:id/wake-test`；`ENDPOINTS` 从 58 项到 61 项；错误码加 `origin_not_allowed`、`method_not_allowed`、`wake_not_configured`、`wake_busy`，删 `remote_not_allowed`。
- 依赖：`packages/hub` 新依赖仓库内的 `@raindown/mcp`（MCP 开发包已在仓库里，版本不变）；不新增外部包。
- 数据：角色文件多一个可选字段；账本多一种事件，`tasks` 多一个可为空的列 `pickup_overdue_at`，走现有的"补列"清单（`hub/src/ledger/schema.ts`），账本文件名不变，已有数据不需要迁移；登记表不再接受 `remote` 字段（有这种记录就拒绝启动，使用者已确认不需要兼容旧数据）。
- 文档：`docs/roles.md`、`docs/agent-access.md`、`docs/hub-auth.md`、`docs/demo.md`；新增 `docs/private-network.md`（把网络入口放进私有网络）。
