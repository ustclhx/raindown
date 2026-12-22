# Proposal

## Why

产品定义 v0.8（`docs/prd.md` §6.2、§6.3、§6.4、§7、§11.2、§13、§14 第 3 步）要求：常驻的 bot 带着自己的角色凭据经一个通用的 MCP 网络入口进来领活；有活时中枢发一条不含敏感内容的通知叫醒它，通知了没来就转给人。上一步 `add-role-claims` 只做了本机连接和"自己来"，现在做不到——

- 中枢只有标准输入输出方式的角色会话（`raindown mcp --role`），必须在中枢所在的电脑上起进程、从数据目录读凭据文件。不能在本机起进程的 bot（在别的机器上、在云上、或者只会连地址的客户端）接不进来。
- 中枢没有任何"有活了"的出口：角色只能等人打开会话或靠工具自己的定时去轮询。常驻 bot 不知道什么时候该来。
- 登记表里还留着一种 `remote` 标注的令牌，原本留给已经撤销的 Grok 专用桥；它在中枢的唯一端口上一律被拒，什么也连不上，只剩一个让人误会的概念。

不做这一步会坏什么：PRD 的"任何能讲 MCP 的 bot 都能进来领活"只对本机工具成立；Orca bot、Grok bot 这类常驻 bot 要么接不进来，要么只能靠轮询，任务没人来领时也没有人知道。

## What Changes

- **网络入口**：中枢在现有端口上多一个 MCP 网络入口 `POST /v1/mcp`（MCP Streamable HTTP，无状态，只回 JSON，只接受单条消息；`GET /v1/mcp` 回 405）。只接受角色凭据（`Authorization: Bearer <角色凭据>`）；其他令牌在读请求体之前被拒，绝不以本人或其他身份执行任何工具。带 `Origin` 请求头的请求在认证之前一律 403。入口自己检查请求格式（媒体类型、`Accept`、协议版本、单条消息、按 MCP 开发包的消息模式判信封与方法参数），开发包只收到已确认合法的消息；错误分三种固定格式返回、不回显请求内容和底层异常文字；工具调用 5 秒内一定返回，超时不重发。工具和说明与本机角色会话同出一源；每次工具调用都以这份凭据在中枢内部重走现有 `/v1` 接口，经过同一套鉴权、可见范围和裁决。
- **只监听本机**：仍只监听 `127.0.0.1`，不新开端口、不加主机名白名单。要给别的机器用，由使用者自己用私有网络工具只转发 `/v1/mcp`（文档写明做法、读超时和不要发布到公网）。
- **BREAKING：去掉 `remote` 标注**：`raindown hub token issue --remote`、登记表的 `remote` 字段、错误码 `remote_not_allowed` 一起删掉。登记表里还有带 `remote` 的记录时，严格校验自然失败、中枢拒绝启动，说明指出是哪几条记录，并要求备份后把这几条**整条**删掉、需要时按现行规则重新签发（只删字段会让原来被拒的旧凭据变得可用）；不自动改写登记表。
- **叫醒方式**：角色文件多一个可选的 `wake`：不写就是"自己来"；写了就是"收通知"，二选一登记一个地址（`url`，可另加 `authorization: secret://<路径>`，发送时带 `Authorization: Bearer <密钥值>`）或一条本机命令（`command`），另有 `pickup_minutes`（1–1440，缺省 15）。命令是程序加最多 15 个参数，命令行一律写成 `--wake-arg=<值>`。只有使用者本人能改；写入时按最终文件大小校验，地址和命令里出现疑似密钥就拒绝；编辑语义明确（没给就保持、显式自己来才清除、换地址必须重新明确鉴权）。
- **只叫醒使用者本人指给它的任务**：任务进入待领时，若指派的角色此刻登记了叫醒方式、且这次入队按现有的调用方判定是使用者本人（网页会话或未降级的本人令牌）的动作——普通建单、试单主任务、重试、放回都接上——中枢在这条入队事件上记下"叫醒谁、等多久"（`wake_plan`）；叫醒和到点转人都只看这条记录，之后改角色文件、删角色、撤凭据不影响已经在等的任务。没指派的任务、角色（含代交凭据）或其他身份建的任务不叫醒、不计时（防止两个 bot 互相建任务、互相叫醒没有上限）；角色建给别的角色的任务也不会到时转给你，任务页写明。另外使用者转给某个角色、回答它的提问、退回它的结果单时，按当时的角色文件叫醒有效持有人。
- **通知内容**：只有"有活"和角色标识。地址方式：固定的小 JSON，明确直连不经代理，不跟随跳转，拿到状态码就结束、不读响应，10 秒超时，不重试；鉴权引用取不到时不发。命令方式：不经外壳、不加参数、白名单环境、主目录、标准输入为空、输出丢弃、进程组 30 秒超时、中枢停止时按顺序回收。同一角色同一时间只发一条，期间新来的合并成随后一次，发之前重核任务是否仍需要通知。
- **通知只是提醒**：发没发成、对方来没来都不改变任何裁决；通知结果不进账本，只在中枢内存里留每个角色最近 20 次给使用者看。叫醒引用的密钥缺没缺只在本人的状态查询里报告，其他身份看到的状态不变。
- **没人来领转给你**：入队记录了 `wake_plan` 的任务，过了记下的分钟数仍在待领，中枢写 `task.pickup_overdue`：任务仍是待领（被指派的角色和使用者本人仍能领），阶段变成"等你安排"，收件箱多一条"没人来领"，离开待领时自动关闭；重启时按轮次补开或补关（旧轮按结束它的那条事件定关闭原因）。
- **试一次叫醒**：`raindown role wake <标识>` 和角色页按钮立即按登记的方式发一次，只返回方式、结果码、用时和一句本机排查提示，不回传命令输出或对方响应。
- **接入向导、试单、配置**：向导第 ③ 步可选"本机连接"或"网络入口"，新增"选叫醒方式"一步；网络方式为 Claude Code、Codex 生成项目级配置和带临时参数的试用命令，Antigravity 只给占位并另给 ACP 写法（仅工作区文件写法未实测），另给一份通用说明（含"bot 不在这台电脑上时"凭据放哪）。试单结果多一项观察"叫醒成功，领取晚于开始发送"，只认按当前叫醒设置发出的那次（改了地址后旧的成功不算），它不证明领取是通知引起的，也不参与四步的判定。`raindown role config` 加 `--network` 与 `--tool generic`。网页新建任务页加可不选的"指给谁"。
- **演示与文档**：`bun run demo bot` 起一个脚本扮演的常驻 bot（经网络入口接入、只处理指给自己的任务、收地址通知或被命令叫醒）；`docs/demo.md` 加网络入口与叫醒的当场演示；`docs/roles.md`、`docs/agent-access.md`、`docs/hub-auth.md` 同步，新写一份私有网络说明。

## 不做

- 公网直连、公网上的身份验证流程（OAuth 等）、多人登录与成员。
- 为任何一种 bot 写的专用适配、聊天桥、消息通道。Grok bot、Orca bot 只作为例子在 design 里核对。
- 自动化角色的定时触发、额度、健康检查和工作汇总（`add-observations-and-triage`）；数据入口。
- 知识四级、规范随任务送达（`add-reviewed-knowledge`）。
- `task_propose`、`kb_propose`、`data_put`、`data_query` 的角色开关。
- 托管任务、节点、主管的现有行为；替使用者改各工具的配置文件；替使用者配置私有网络。
- 通知的签名、重试、送达回执；除 `Authorization: Bearer` 之外的自定义请求头；把每次通知记进账本；任务页"再通知一次"；没指派的任务叫醒项目里全部角色。
- 网络入口的主机名白名单、限流、会话、推送流、服务端主动通知；命令行显示凭据明文。

## Capabilities

### New Capabilities

- `role-network-entry`：中枢的 MCP 网络入口：路径、传输与方法、请求格式检查与出错格式、只认角色凭据、各种令牌的结果、`Origin` 拒绝、只监听本机、与本机角色会话同一套工具、每次调用经现有接口重核、不成为旁路。
- `role-wake`：角色的叫醒方式与通知：登记与编辑、谁能改、何时生效、入队时记下的叫醒计划、什么算"有活"、通知内容、地址与命令各自保证什么、合并、通知不影响裁决、最近记录、试一次叫醒、密钥诊断。

### Modified Capabilities

- `role-identity`：角色文件加 `wake`（不新增保留名）。
- `role-onboarding`：向导加"网络入口"连法和"选叫醒方式"；生成网络方式的配置与通用说明；试单的叫醒观察。
- `role-visibility`：守卫表从九种调用方变成八种（去掉远程令牌），接口清单加网络入口与试一次叫醒。
- `hub-daemon`：网络入口按 MCP 规范收发；令牌认证去掉 `remote`；只有一个监听；停止时回收叫醒。
- `task-ledger`：入队事件的 `wake_plan`；新事件 `task.pickup_overdue` 及其写入规则。
- `task-stage`：待领但没人来领 → 等你安排。
- `inbox`：没人来领的条目、关闭与重启补偿。
- `policy-engine`：`raindown role wake` 识别为 `role.manage`。
- `demo-environment`：演示里的脚本 bot 与当场演示的新步骤。
- `task-board-web`：新建任务页加"指给谁"；角色页的写表单（含叫醒命令）跨站提交被拒。

## Impact

- 代码：`packages/mcp/src/server.ts`（服务与传输分开；未知工具固定文字）；`packages/core/src/daemon/client.ts`（网络通道）、`packages/core/src/ops/operation.ts`、`packages/core/src/principals/`（`wake` 的读写与编辑、`wake_plan` 与叫醒目标判定、配置生成的网络方式）、`packages/core/src/ledger/{events,protocol,stage,task}.ts`、`packages/core/src/ops/roles.ts`、`packages/core/src/policy/actions.ts`、`packages/core/src/doctor.ts`；`packages/hub/src/server/{auth,tokens,token-routes,run,body}.ts`、`packages/hub/src/app.ts`、新目录 `packages/hub/src/mcp-entry/` 与 `packages/hub/src/wake/`、`packages/hub/src/ledger/{schema,apply,store,tasks}.ts`、`packages/hub/src/delivery/{service,expiry}.ts`、`packages/hub/src/inbox/reactor.ts`、`packages/hub/src/principals/{service,routes,trial}.ts`、`packages/hub/src/secrets/service.ts`、`packages/hub/src/ui/{role-routes,role-views,task-routes}.tsx`；`packages/cli/src/commands/{hub,doctor}.ts`；`scripts/demo.ts`、新脚本 `scripts/demo-bot.ts`。
- 接口：新增 `POST /v1/mcp`、`GET /v1/mcp`（405）、`POST /v1/roles/:id/wake-test`；`ENDPOINTS` 从 58 项到 61 项；错误码加 `origin_not_allowed`、`method_not_allowed`、`not_acceptable`、`unsupported_media_type`、`body_too_large`、`wake_not_configured`、`wake_busy`，删 `remote_not_allowed`。
- 依赖：`packages/hub` 新依赖仓库内的 `@raindown/mcp`；不新增外部包。
- 数据：角色文件多一个可选字段；三种入队事件多一个可选字段 `wake_plan`，账本多一种事件，`tasks` 多一个可为空的列 `pickup_overdue_seq`（走现有补列清单），旧账本照常重放、不需要迁移；登记表不再接受 `remote` 字段。
- 文档：`docs/roles.md`、`docs/agent-access.md`、`docs/hub-auth.md`、`docs/demo.md`、`docs/executors.md`；新增 `docs/private-network.md`。
