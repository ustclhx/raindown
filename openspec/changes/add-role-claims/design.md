# Design

## Context

本变更直接接在 `add-delivery-tasks`（下称"上一变更"，归档于 `openspec/changes/archive/2026-12-20-add-delivery-tasks/`）后面，它的 D4（领取是独立记录）、D5（提交顺序与回执）、D12（只给本人）、D13（操作与错误码）、D14（网页）、D15（留给本变更的边界）是起点和约束。现状（路径相对 `packages/`）：

- **身份**：`hub/src/server/auth.ts` 的 `AuthInfo` 有五种：`user`（`state/hub.token`，可用 `X-Raindown-Actor` 降级成任意非保留身份）、`bound`（绑定令牌，`hub/src/server/tokens.ts`：只存摘要、对每条记录做常数时间比较、撤销先在内存生效、文件损坏拒绝启动）、`wake`（主管唤醒，`wake-tokens.ts`，只在内存）、`task`（派工，`lease-tokens.ts`，只在内存，对未列出的接口默认拒绝）、`none`。绑定令牌和唤醒令牌**没有**默认拒绝，新路由必须自己核身份。现在只能签发 `node:<id>` 或带 `remote` 标注的令牌（`core/src/ledger/protocol.ts` 的 `issueTokenRequest`），远程令牌连本机端口被拒。
- **交付服务**：`hub/src/delivery/service.ts` 里"只有本人"集中在 `actorPolicy`、`claimPolicy`；路由把 `actor` 字符串传进去，不传认证方式。读、判、写之间不 `await`，"同时领只有一个成功"由 `task_claims` 的唯一部分索引和单进程同步写保证。
- **账本**：`hub/src/ledger/store.ts` 的 `validateDelivery` 按本期固定值核身份（领取人只能是 `user`、凭据只能是 `{ kind: 'user' }`、`due_at` 必须为空）；领取只在任务进入终态时结束（`end_reason` 为 `done / failed / cancelled`）；交付任务处于 `running / verifying / blocked` 时必须恰有一条有效领取。
- **读接口**：`hub/src/ledger/routes.ts` 的任务列表只在带 `pr` 时按唤醒令牌限项目；详情对唤醒令牌按项目限；单条事件按派工、唤醒令牌限；`hub/src/server/events.ts` 的事件流完全不看身份。`task show` 的完整详情和分页都带原始事件（`core/src/ledger/protocol.ts` 的 `showTaskData`、`taskSectionData`），`task.submitted` 里有 `submit_key` 与 `digest`。
- **知识读取**：`hub/src/kb/index.ts` 只接受派工令牌，可见范围 = 任务所属项目加 `ws/global`（`core/src/search/visibility.ts` 的 `KbVisibility` 只有一个项目）。未绑定和唤醒会话在本地直接读 `brain/`（`core/src/ops/search.ts` 的 `viaHub` 只认派工绑定）。
- **MCP**：`mcp/src/server.ts` 先去掉 `userOnly` 的操作，再按绑定筛：派工会话只留 `core/src/ops/binding.ts` 的 `taskBindingAllows` 名单（没有 `task_list`、`task_claim`），其余会话去掉 `raindown_report`。`HubClient`（`core/src/daemon/client.ts`）找令牌的顺序是：派工令牌文件 → `RAINDOWN_HUB_TOKEN_FILE` → `RAINDOWN_HUB_TOKEN` → `state/hub.token`；`readRaindownEnv` 把空串当没设、再读同后缀的 `FLOW_*`（`core/src/env.ts`）。`docs/agent-access.md` 实测：什么都不配也能用使用者令牌调通；继承来的派工变量让服务起不来。
- **"角色"这个词已被占用**：`config/roles/<名>.yaml`、`core/src/roles.ts`、`core/src/role-templates.ts`、规格 `role-config` 讲的是托管任务的执行配置（执行器、提示词、模型、权限、类别 read/write/merge/supervisor）。托管合同的 `role` 字段写在账本事件和节点协议里（`core/src/ledger/task.ts` 的 `managedContractBase`，读它的源码约 65 处），派工令牌的身份就是它（`lease-tokens.ts`）。`docs/executors.md` 用这个意思写了 154 处"角色"，`docs/hub-auth.md` 33 处，`docs/supervisor.md` 18 处。网页只在托管任务页有一处"角色与执行器"（`hub/src/ui/task-views.tsx`）。
- **定时**：中枢用 `server/clock.ts` 的时钟驱动租约清扫等定时器（`server/run.ts`）。
- **演示环境**：`scripts/demo.ts` 只建一个项目 `ws/demo`。

## Goals / Non-Goals

**Goals**
- 两类角色各有凭据；Claude Code、Codex（以及能跑通时的 Antigravity）照向导接入、通过试单、互相接手。
- 角色只看得到、只领得到被授权的；看不到的和不存在一模一样；撤权立即生效；缺凭据绝不变成使用者本人。
- 领取有截止时间，过期转人、不重派；换手一次写入完成，旧领取之后的写一律被拒。
- 记录分得清谁处理、谁代交、谁签收。
- 新事件和新列都能从事件重建，增量与重建一致；托管任务行为不变。

**Non-Goals**
- 网络入口、通知叫醒、自动化角色的触发与限额、知识分级、数据区、多人（见 proposal"不做"）。
- 让角色凭据防住同一系统用户下存心的本机程序（PRD §11.2）。

## Decisions

### D1 两个"角色"怎么并存

**决定**：界面、文档、命令行、接口路径里的"角色"（`role`）一律指 PRD 的"能领任务的身份"。现有 `config/roles/` 在**界面和文档**上改叫"执行配置（托管任务用）"；它的代码（`roles.ts`、`role-templates.ts`、`Role` 类型）、文件位置 `config/roles/`、托管合同的 `role` 字段、派工令牌的身份**都不改**。新身份在代码里叫 **`principal`**（模块 `core/src/principals/`、类型 `Principal`），文件放 `config/principals/<标识>.yaml`；在账本、接口和命令行输出里写成身份 `role:<标识>`。

| 位置 | 新身份 | 执行配置（旧"角色"） |
|---|---|---|
| 界面、文档 | 角色 | 执行配置 |
| 命令行、接口路径 | `raindown role …`、`/v1/roles/…` | 不新增；`task create --file` 合同里的 `role` 字段名不变 |
| 代码 | `principal`、`Principal` | `role`、`Role`（不变） |
| 文件 | `config/principals/` | `config/roles/`（不变） |
| 账本身份 | `role:<标识>` | 托管任务的 `contract.role`（不变） |

`core/src/roles.ts`、`core/src/role-templates.ts` 文件头各加一段说明"这里的 role 是托管任务的执行配置，界面上叫执行配置；能领任务的'角色'见 `principals/`"；`core/src/principals/index.ts` 反向说明一次。托管任务页的"角色与执行器"改为"执行配置与执行器"。文档改名在第 11 节。

**为什么不把旧的改名**：托管合同的 `role` 字段在账本事件、节点协议、派工令牌身份、策略作用域里都出现，改名等于改托管任务的账本格式和节点协议，违反"托管任务的现有行为不能变"，改动面约 30 个源码文件、65 处读取；主管和托管执行以后会收缩，不值得现在搬。**为什么新身份的代码名不也叫 role**：同一个代码库里 `Role` 和新的 `Role` 并存，`loadRoles` 指哪个就全凭上下文，评审和实现都会搞错；`principal` 是"能认证、能被授权的身份"的通行叫法，正好是这个意思。

不加会坏什么：不定死叫法，界面上的"角色"和 `config/roles/` 会被当成一回事，使用者去执行配置里找凭据，实现者把新字段加进托管角色。

### D2 角色文件：存放、格式、校验、生效

**存放**：`config/principals/<标识>.yaml`，标识 `^[a-z][a-z0-9-]{1,23}$`，不区分大小写地不得等于保留身份（`user`、`hub`、`scheduler`、`policy`、`unknown`、`supervisor`）。读取规则照搬交付约定（上一变更 D2）：`config/principals` 这一级不是符号链接、真实位置在本数据目录的 `config/` 下；文件用 `lstat` 判定，符号链接、目录、其他类型按"不存在"处理；不超过 16 KiB；YAML 禁用别名展开。

**格式**（strict，未知键报错）：

```yaml
# 角色：能领任务的身份。改这个文件立即生效。
name: 评审助手          # 显示名，1–40 字
kind: human            # human：人带着的 agent；automated：自动化
owner: user            # 负责人（human 时也是它代表的人）；本期只能是 user
workspaces: [ws/demo]  # 能进哪些项目，1–64 个，不重复；ws/global 只在写出时才算
can: []                # 另开的能力；本期只能写 task_create
claim_minutes: 120     # 领取时长（分钟），5–10080，缺省 120
```

**写入**：只经中枢（网页角色页与命令行 `raindown role add|edit|remove`，都是本人专用）。新建用排他写入，改写用临时文件加改名；写完在 `config/` 仓库里提交（沿用 `core/src/git.ts`，与 `raindown init` 相同的提交方式）。中枢内对角色文件的"写文件 + 提交"排队串行——两个请求同时提交会撞上 git 的索引锁，这是加排队的具体场景。删除 = 删文件并提交，同时撤销该角色的全部凭据（D3）。`kind` 与标识建好后不能改（改 `kind` 会让已签发凭据的"代交"含义变了），改 `kind` 返回 `role_kind_immutable`。写入时校验 `workspaces` 里的项目都存在（`unknown_workspace`）。

**生效**：中枢**每次**用角色凭据认证时现读这个角色的文件（一个不超过 16 KiB 的小文件），不缓存。所以手改文件、网页改、命令行改，下一次调用就生效；收回项目或能力立即生效。文件不存在或不合法时，这个角色的凭据一律 403 `role_unavailable`（说明"这个角色已被删除或配置有误，请使用者在角色页检查"），不回显文件内容。`raindown doctor` 逐个加载并报告不合法的文件。

**不进账本的理由**：PRD §16 把角色列在 `config/`（"文件是真相来源"），角色的改动由 git 留痕；账本只记"谁用哪份凭据做了什么"。重放账本不读角色文件：账本校验只核事件内部的一致性（D17），授权判断在服务层做、做完写进事件。

不加会坏什么：没有角色对象，凭据只能直接绑项目和能力，换一份凭据就要重配一遍范围；不现读，撤权要等重启。

### D3 角色凭据：扩展绑定令牌，不新造一种存储

**决定**：角色凭据是 `state/hub-tokens.json` 里的一类记录，复用 `hub/src/server/tokens.ts` 的全部做法（只存 SHA-256 摘要、每条都做常数时间比较、撤销先改内存再落盘、签发只有落盘成功才生效、文件损坏拒绝启动、最近使用时间在内存里更新并定时落盘）。记录多一个可选字段：

```ts
role?: { id: string /* 角色标识 */, delegate: boolean /* 人带的 agent 的代交凭据 */ }
```

记录的 `actor` 为 `role:<标识>`。明文以 `fhr_` 开头（与节点、远程令牌的 `fht_` 区分，便于密钥扫描和排查），后接 32 字节随机数的 base64url。`issueTokenRequest`（`hub token issue`）仍然不能签发 `role:` 身份；角色凭据只经 `POST /v1/roles/:id/credentials` 签发。

**本人凭据和代交凭据**：使用者本人的凭据就是现有的使用者令牌和网页会话，不另发。从角色页签发的凭据：`kind: human` 的角色签发的是**代交凭据**（`delegate: true`，记录里写"代使用者交"），`kind: automated` 的是**角色凭据**（`delegate: false`）。两者能做的事相同——读、领、交、提问、报卡住、报失败——都不能签收、退回、批准（这些接口只给本人，D16）。差别只在记录和"本人确认"的推导（D12）。`delegate` 在签发时由角色的 `kind` 决定并写进记录，之后不随角色文件变化（`kind` 也不许改，D2）。

**签发**：返回凭据的公开视图（编号 `tok_…`、角色、是否代交、签发时间、备注）、凭据文件路径，以及**仅这一次**的明文。中枢同时把明文写进 `state/credentials/<凭据编号>.token`（目录 0700、文件 0600、排他创建），配置里引用这个路径（D14）。网页只显示路径，明文放在默认折叠的区域里（给以后网络入口的 bot 用）；命令行人读输出只给路径，`--json` 带一次明文。

**撤销**：先在内存撤销（下一次调用即 401，已经连着的会话也是），再落盘，再删除对应的凭据文件（文件不存在不算错）。现有 `hub token revoke` 对角色凭据同样有效，但不删文件；文档写明请用角色页或 `raindown role credential revoke`。

**为什么不新造存储**：新存储要把摘要、常数时间比较、撤销顺序、损坏处理再做一遍、再审一遍；绑定令牌本来就是"中枢签发、身份固定、可撤销"的凭据，`remote` 标注已经为网络入口留了位置。角色凭据不带 `remote`，本机端口能用；下个变更的网络入口按同一份记录认证，不需要换凭据形态。

不加会坏什么：没有单独的角色凭据，agent 只能用使用者令牌（等于本人）或降级身份头（任何人都能声明），撤权、代交、可见范围都无从落地。

### D4 鉴权：新的认证方式 `role`，默认拒绝

- `AuthInfo` 加 `{ kind: 'role'; principal: Principal; credential: { id: string; delegate: boolean } }`。绑定令牌认出带 `role` 的记录后：`X-Raindown-Actor` 只能缺省或等于 `role:<标识>`（否则 403 `actor_mismatch`）→ 现读角色文件（D2，失败 403 `role_unavailable`）→ 身份记为 `role:<标识>`。
- **`role:` 前缀是保留身份**：使用者令牌不能用请求头声明它（403 `reserved_actor`，`core/src/ledger/protocol.ts` 的 `isHttpDeclarableActor` 排除 `role:` 前缀，`isDeclarableActor` 同步）；`raindown mcp --actor role:x` 是用法错误（应改用 `--role`）；`boundActor` 拒绝签发 `role:` 身份。
- **默认拒绝**：`EndpointDef`（`core/src/ledger/protocol.ts`）加**必填**字段 `role: 'deny' | 'scoped'`。鉴权中间件对 `role` 认证方式按请求匹配 `ENDPOINTS`：匹配不到或 `role: 'deny'` 一律 403 `forbidden`（"角色凭据不能调用这个接口"），在读请求体之前拒绝，不产生事件。字段必填，新加接口不写就过不了类型检查；第 4 节的守卫测试再按这个字段逐个核对行为（D6）。
- 各接口的 `role` 取值见 tasks.md 第 4 节的"接口 × 身份"表：`scoped` 的只有 `session-binding`、`tasks-list`、`tasks-show`、`tasks-claim`、`tasks-report`、`delivery-tasks-create`、`kb-search`、`kb-get`；其余（含 `events-get`、事件流、收件箱、取消、重试、回复、签收、退回、全部管理接口和节点接口）为 `deny`。
- `GET /v1/binding` 对角色返回 `{ kind: 'role', role: { id, name, kind, workspaces, can, claim_minutes }, credential: { id, delegate } }`。

不加会坏什么：绑定令牌现在没有默认拒绝，角色凭据一接上就能调所有没自查身份的接口（收件箱、取消、重试、事件流）。

### D5 调用者：服务层不再只看 actor 字符串

交付服务的入口参数从 `{ actor: string }` 改为 `{ caller: Caller }`：

```ts
type Caller =
  | { kind: 'user' }   // 真正的本人：使用者令牌且未降级，或网页会话
  | { kind: 'role'; principal: Principal; credential: { id: string; delegate: boolean } }
  | { kind: 'other'; actor: string }  // 降级的身份、唤醒、派工、节点
```

路由按 `AuthInfo` 与 `actor` 构造它（使用者令牌声明了别的身份 → `other`）。上一变更的 `actorPolicy`、`claimPolicy` 改为按 `Caller` 判定：建任务 = `user`，或 `role` 且 `can` 含 `task_create`；领、交、提问、卡住、失败 = `user` 或 `role`；签收、退回、回复、取消、重试、换手 = `user`。`other` 一律 `user_only`（错误码与上一变更相同，已有的上游作用域错误仍优先）。服务对"任务对这个调用者可见吗"统一调用 D6 的判定，看不到就 `not_found`。

不加会坏什么：只传 actor 字符串时，`role:x` 是从凭据认出的还是请求头声明的分不清——D4 已经在入口挡住声明，但服务层再按字符串判断，等于把安全性押在一处。

### D6 可见范围

**判定**（`core/src/principals/visibility.ts`，纯函数）：

```ts
canSeeTask(p: Principal, task: TaskView): boolean
  // 只看交付任务；试单只给它指给的那个角色看主任务，诱饵对任何角色都不可见（D13）
canClaimTask(p: Principal, task: TaskView, active: ClaimView | null): ClaimDecision
```

`canSeeTask` = 交付任务，且（非试单：`task.workspace ∈ p.workspaces`；试单：`part === 'main'` 且 `assignee === p.id`）。托管任务对角色一律不可见。

**看不到 = 不存在**：所有带任务编号的角色请求（详情、领取、上报、建任务的父任务）先做同一次 `getTask`，再按 `canSeeTask` 判；看不到时返回与任务不存在**同一个**结果——`not_found`、HTTP 404、同一句"没有任务 <编号>"（编号取自请求本身）、`details` 为空，且两条路径之后都不再做别的查询。知识读取看不到时返回与不存在相同的 `not_found`。建任务时目标项目不在角色范围内，返回与项目不存在相同的 `unknown_workspace`。耗时上能控制的部分：不在"看得到但无权"与"不存在"之间多做或少做查询；不承诺抹平 SQLite 读取本身的差异。

**各接口**（角色一律只读交付任务；完整清单与守卫见 tasks.md 第 4 节）：

| 读什么 | 角色 | 唤醒令牌（主管） | 其他非本人身份 |
|---|---|---|---|
| 任务列表 `GET /v1/tasks` | 只列 `canSeeTask` 为真的，返回精简列表项（D8） | **收紧**：不论带不带 `pr`，一律限在唤醒所属项目；带别的项目返回空列表 | 不变 |
| 任务详情 `GET /v1/tasks/:id` | 任务说明（D8）；可选 `section=history`（净化后的事件分页）与 `section=contract`（全文） | 不变（已限项目）；原始事件去掉提交键与摘要 | 原始事件去掉提交键与摘要 |
| 单条事件 `GET /v1/events/:seq` | `deny` | 不变；去掉提交键与摘要 | 不变；去掉提交键与摘要 |
| 事件流 `GET /v1/events` | `deny` | **收紧**：强制只推唤醒所属项目的事件 | 派工、节点照旧被中间件拒绝 |
| 回执 | 只回给领取的角色自己（上一变更 D5 的顺序不变） | — | — |
| 知识 `kb-search`、`kb-get` | 范围 = 角色的项目（`ws/global` 只在写出时） | 只接受派工令牌（不变） | 不变 |

**角色看到的事件**（`roleEventView`，`section=history` 与任务说明的历史共用）：只放 `task.created`（只留合同与约定副本，不带授权依据里的策略匹配）、`task.claimed`、`task.submitted`（去掉 `submit_key`、`digest`）、`task.checked`、`task.accepted`、`task.returned`、`task.blocked`、`task.replied`、`task.unblocked`、`task.failed`、`task.cancelled`、`task.requeued`、`task.handed_off`、`task.claim_expired`；其余（收件箱、主管、策略、试单观察）不出现。

**提交键与摘要**：只有真正的本人（`Caller.kind === 'user'`）读到的原始事件保留 `submit_key`、`digest`；其余身份经任何接口读到的 `task.submitted` 都去掉这两项。

**知识范围**：`KbVisibility` 改为 `{ workspaces: string[] }`。派工令牌传 `[任务项目, ws/global]`（行为不变）；角色传角色的项目列表，`ws/global` 只在写出时包含。

判定不再枚举子集（现在的 `visibleScopeEncodings` 对 n 个项目要生成 2ⁿ 个编码，会逼出一个与产品无关的项目数上限），改为在查询里直接按归属列表过滤。索引里的 `entries.scope` 是排序去重后的 JSON 数组（`encodeScopes`），条件写成：

```sql
NOT EXISTS (
  SELECT 1 FROM json_each(CASE WHEN e.scope = '[]' THEN '["ws/global"]' ELSE e.scope END) j
  WHERE j.value NOT IN (SELECT value FROM json_each(?))   -- 参数：可见项目的 JSON 数组
)
```

即"每个归属都在可见集合里"，空数组按 `ws/global` 处理，无法判定的归属（`UNKNOWN_SCOPE`）永远不在可见集合里。检索、字段查询共用这一段 SQL（`visibleScopeSql(visibility)` 返回条件与参数）；`kb_get` 的内存判定 `scopesVisible` 改为同一规则（空列表按 global、每个归属 ∈ 可见集合）；journal 的逐条过滤 `filterJournalBody` 改为按集合判断。派工令牌的可见集合是 `[任务项目, ws/global]`，按新规则得到的结果与现在逐条相同（第 4 节加一条对照测试：同一批条目，新旧两种判定对派工令牌给出相同结果）。删除 `visibleScopeEncodings`。

**核实**（2026-12-20，本机）：`json_each` 与 `json_array_length` 经 `openDatabase` 在 Bun（`bun:sqlite`，SQLite 3.54.0）和 Node v26.12.1（`node:sqlite`，SQLite 3.54.1）下都可用，同一组数据与参数两边结果相同（含空数组按 global、多项目条目、范围外条目）。因此角色的项目数上限放宽为 64，只为挡住误填（例如粘贴了整份项目清单），与查询实现无关。

不加会坏什么：只在回执上做保护，角色照样能从列表、详情、事件、事件流看到别的项目的任务和提交键；唤醒令牌的老缺口会一并开放给角色。

### D7 角色会话（本机 MCP）

**启动**：`raindown mcp --role <标识>`。`--role` 与 `--actor`、`--workspace`、`--task`、`--reply-only` 互斥（用法错误，退出码 2，这是唯一会让服务起不来的情况，配置由向导生成）。身份为 `role:<标识>`。四种会话由启动参数唯一确定：

| 会话 | 怎么认出 | 工具 |
|---|---|---|
| 角色 | `--role` | D7 的固定集合 |
| 派工 | 没有 `--role`，`RAINDOWN_LEASE_TOKEN_FILE` 非空 | 不变（`taskBindingAllows`） |
| 唤醒 | 没有 `--role`，带 `--workspace` | 不变 |
| 未绑定 | 其余 | 不变 |

**凭据只从一个地方来，缺了就报错，不退回**：角色会话**只**读 `RAINDOWN_HUB_TOKEN_FILE`（精确这个名字，不读 `FLOW_HUB_TOKEN_FILE`），不读 `RAINDOWN_HUB_TOKEN`、派工令牌文件、`state/hub.token`；中枢地址只取数据目录的 `config/hub.yaml`，不读 `RAINDOWN_HUB_URL`。实现上 `HubClient` 加一个只用指定凭据文件、不做任何回退的模式，角色会话的所有调用都走它；每次调用现读这个文件、不缓存，所以撤销（删文件）后连着的会话下一次调用就失败。变量没设、文件不存在、文件为空或读不出，每次工具调用都返回 `credential_missing`（`isError`，说明"这个角色会话没有配置凭据文件，或文件读不到；不会改用使用者本人的权限。请到角色页重新签发并按向导填写 RAINDOWN_HUB_TOKEN_FILE"），**中枢收不到任何请求**。继承来的派工变量在角色会话里不起作用：既不影响凭据，也不触发启动时的派工核定（`resolveLeaseMcpOptions` 只在非角色会话运行）。

**启动时不因凭据问题失败**：服务照常启动，启动时向中枢取一次 `GET /v1/binding` 决定是否列出 `task_create`；取不到（中枢没开、凭据无效、被撤销）时只列六个基础工具，每次调用把具体原因原样返回。理由：`docs/agent-access.md` 实测，服务起不来时 Claude Code 只告诉模型"连接失败"、Codex 什么提示都没有；让服务起来、在调用里说清原因，使用者和模型都能看到。

**工具集合**：`ROLE_SESSION_TOOLS = ['task_list', 'task_claim', 'task_show', 'raindown_report', 'kb_search', 'kb_get']`，加上角色 `can` 里的开关对应的工具（本期只有 `task_create`）。名单写在 `core/src/ops/binding.ts`，是白名单：以后新增操作不会自动出现在角色会话里。名单之外的操作不列出、按名调用返回 `unknown_tool`（与 D12 的本人专用操作同一种表现）。工具名与说明取自操作定义，与角色配置无关——两个不同角色的会话列出的工具名和说明逐字节相同（除开关多出的那一个）。角色的 `can` 在会话启动后变化：新开的能力要重开会话才出现在清单里，收回的能力下一次调用就被中枢拒绝（D4、D5）。

**知识读取经中枢**：`core/src/ops/search.ts` 的 `viaHub` 对角色会话也为真，`kb_search`、`kb_get` 走 `kb-search`、`kb-get` 接口，按角色范围过滤（D6）；不回退到本地读取（回退会绕开范围和撤销）。

**工具说明**：`raindown_report` 的说明写清交付任务的用法（领取编号、结果单字段、提问三件套）；`task_show` 说明写清"返回一份不超过 8 KB 的任务说明，读更多用 section"。说明是代码里的常量，不拼任何来自数据的文字。

不加会坏什么：用现有未绑定会话接角色，凭据缺失时会静默退回使用者令牌——agent 以本人身份做事；工具清单会多出二十几个与接单无关的工具。

### D8 领到的任务说明不超过 8 KB

PRD §3：普通接单的角色只有 6 个工具，领到的任务说明不超过 8 KB。**"领到的任务说明"定义为**：角色调用 `task_show`（不带 `section`）和 `task_claim` 返回的 `brief` 对象，按紧凑 JSON 的 UTF-8 字节数计，**上限 8192 字节**。`task_list` 对角色返回精简列表项，不算任务说明，但每项不超过 1 KB（目标截到 200 字），每页缺省 20、最多 50 项。

**结构**（`core/src/principals/brief.ts`，纯函数 `taskBrief(task, events, principal)`）：

```ts
{ id, workspace, status, stage,
  goal: string, goal_truncated: boolean,
  context: string[], context_omitted: number,
  deliverable: { name, version, title,
                 fields: { name, label, type, required, help?, options?, min?, max?, max_length?, max_items? }[],
                 human_check: string | null },
  assignee: string | null,
  claim: { claim_id, claimant, mine: boolean, due_at: string | null } | null,
  history: { seq, at, kind, by, text }[],   // 新的在前
  history_omitted: number,
  more: string }                            // 固定的一句话：怎么读全文和更早的记录
```

**预算按段分配，按构造保证**：目标最多 3000 字节（超出在完整字符处截短，`goal_truncated: true`）；上下文最多 800 字节（每条最多 200 字节，放不下的计入 `context_omitted`）；约定最多 2000 字节（字段的 `help` 每条最多 120 字节，仍超出时去掉 `help` 并在 `more` 里提示用 `section=contract` 看全）；其余固定字段约 600 字节；剩下的全给历史——历史条目新的在前、每条正文最多 400 字节，一条放不下就停，没放进去的条数写进 `history_omitted`。最后一步再量一次整体字节数，仍超出（理论上不会）就继续去掉最旧的历史，保证不越过 8192。

**历史多了怎么办**：任务说明永远只放最近能放下的几条（当前领取的提问与回答、退回原因、换手留言、到期记录优先由"新的在前"自然覆盖）；完整历史用 `task_show` 的 `section=history` 分页读（净化后的事件，D6），**每页也按 8192 字节截止**（下一条放不下就结束这一页，`has_more: true`、给 `next_offset`）；`section=contract` 返回完整合同和约定副本，不受 8 KB 限制（它不是"领到的任务说明"，按需才读）。角色可用的 `section` 只有这两个，其余返回 `invalid_arguments`。

**本人看到的不变**：命令行和网页仍用完整详情。

不加会坏什么：现在一张目标 4000 字、约定 20 个字段、来回十几次的任务，`task show` 有几十 KB；交给 agent 的说明没有上限，PRD 的预算无从检查。

### D9 领取对角色开放

- **合同加 `assignee?`**（角色标识）：建任务时可以指给某个角色。`owner`（负责人，签收的人）仍只能是 `user`（上一变更 D8 的签收规则不变）。指定的角色必须存在且能进这个项目，否则 `role_not_authorized`。
- **能领什么**（`canClaimTask`）：看得到；且任务 `queued` 且（没指定 `assignee` 或指定的就是自己）。指给别人的返回 `assigned_elsewhere`；状态不对 `not_claimable`；已被别人领 `already_claimed`；自己已持有（同一角色，不论用哪份凭据）返回现有领取、`claimed: false`、不写事件。使用者本人可以领任何 `queued` 的非试单任务。试单只能由它指给的角色领（使用者领返回 `not_claimable`）。
- **两个同时领只有一个成功**：不加锁，靠上一变更的唯一部分索引和同步写；输的一方得到 `already_claimed`。
- **领取事件**：`task.claimed` 的 `credential` 扩为 `{ kind: 'user' } | { kind: 'role', role, credential_id, delegate }`；`due_at` 对角色为"领取时刻 + 角色的 `claim_minutes`"，对本人为空（自己不会把任务"转给人"）。
- **角色建任务**：`task_create` 只在角色 `can` 含 `task_create` 时出现在会话里、被中枢接受；项目必须在角色范围内（否则 `unknown_workspace`），父任务必须对角色可见（否则 `parent_not_found`），`owner` 只能是 `user`；授权依据记 `created_by: role:<标识>`。

### D10 截止时间与到期

- **时长从哪来**：角色文件的 `claim_minutes`（缺省 120）。不放进交付约定（约定讲"交什么"，不讲"谁多快"），不做固定全局值（人带的 agent 和无人值守的自动化差别很大）。转交时（D11）按目标角色当时的 `claim_minutes` 重新起算。
- **等人的时间不算**：任务从 `running` 进入 `blocked`（提问、报卡住）或 `verifying`（交了结果单）时，领取记下暂停时刻；回到 `running`（回答 `task.unblocked`、退回 `task.returned`）时，截止时间顺延"这一次等人的时长"。顺延由投影按两条事件的时间戳计算（`task_claims` 加列 `paused_at`），不写进载荷、不读当前时钟，重放结果一致。
- **只在 `running` 时到期**：条件是任务 `running`、有效领取的 `due_at` 不为空且不晚于当前时刻。
- **怎么判定**：两处，结果一样。① 中枢每 30 秒扫一次（与租约清扫共用时钟），② 领取人带这个领取来交结果、提问、报卡住、报失败、重复领取时当场判。判定为到期就写 `task.claim_expired{ claim_id, due_at }`（写入者 `hub`），然后（若是请求触发）返回 `claim_inactive`。读、判、写之间不 `await`。
- **到期后**：任务 `running → blocked`，卡住原因为新的 `claim_expired`（说明写"领取已到截止时间，等使用者安排"），有效领取结束（`end_reason: 'expired'`），阶段为"等你安排"（`waiting-human-reassign`，进"等你"），收件箱开一条写明谁领的、什么时候领、什么时候到期。**不自动重派**：任务不回 `queued`，也不对别的角色开放，只能由使用者换手（D11）或取消。
- **账本校验**：`task.claim_expired` 的 `claim_id` 必须是当前有效领取、任务必须 `running`、载荷 `due_at` 必须等于投影里的截止时间、事件自己的时间戳不早于 `due_at`——只用事件里的值，重放不读时钟。
- **持有规则的例外**：处于 `blocked` 且原因为 `claim_expired` 的交付任务**必须没有**有效领取；其余 `running / verifying / blocked` 仍必须恰有一条。

不加会坏什么：没有截止时间，一个关掉的 agent 会让任务永远"进行中"，没人知道该去管。

### D11 换人接手

**三种动作**都只给本人（接口 `POST /v1/tasks/:id/handoff`，操作 `task_handoff`，网页"接管""转给…""放回待领"），一次写入一条事件 `task.handed_off` 完成全部变化：

```ts
{ mode: 'takeover' | 'reassign' | 'release',
  from_claim_id: ClaimId | null,          // 被结束的有效领取；没有（待领、领取已到期）时为 null
  previous_claimant: string | null,       // 最近一次领取的领取人（含已到期的），用于核对停手确认
  stop_confirmed: boolean,
  voided_submission_id?: SubmissionId,    // 任务在 verifying 时，作废的那份待验收结果单
  to_claim: { claim_id, claimant, due_at } | null,  // 接管：user、无截止；转给：role:<标识>、有截止；放回：null
  note?: string }                          // 给接手的人的留言，≤ 2000 字，自由文本按现有规则脱敏
```

| 动作 | 允许的起始状态 | 结果 |
|---|---|---|
| 接管 `takeover` | `running`、`blocked`、`verifying` | `running`，本人持有新领取 |
| 转给 `reassign` | `queued`、`running`、`blocked`、`verifying` | `running`，目标角色持有新领取（由使用者指派，领取的 `credential` 为空、`assigned_by: 'user'`），截止时间按目标角色起算 |
| 放回 `release` | `running`、`blocked`、`verifying` | `queued`，没有有效领取，按合同的 `assignee` 规则再开放 |

- **结束旧领取**：`end_reason: 'handed_off'`。
- **还没签收的结果单**：任务在 `verifying` 时，请求**必须**带 `submission_id` 且等于当前待验收的那份（否则 `stale_submission`，防止作废一份没看过的新结果单），那份结果单置为 `void`。理由：结果单属于一次领取，领取结束后还能被签收，会让"谁处理"和"谁签收"对不上；想签收就先签收，不必换手。
- **卡住**：从 `blocked` 换手时卡住解除，未回答的提问原样留在历史里（接手的人在任务说明里能看到问题和换手留言），对应的收件箱条目关闭。
- **转给同一个角色**等于给它一张新的领取和新的截止时间，用于"到期了，再给它一次"。
- **不能在 `running` 时单独结束旧领取**（上一变更 D15）：结束旧领取、作废结果单、新领取或回到待领在同一条事件里，store 在同一事务里核对和投影。

**停手确认（"旧工具可能还在动手时，先确认它停了，再允许下一次写"）**——

- **机制**：最近一次领取的领取人是角色（不论那次领取是仍有效、还是已到期）时，换手请求**必须**带 `stop_confirmed: true`，否则 `stop_unconfirmed`（409），不写任何事件。领取人是本人或从没被领过时不需要。store 复核：`previous_claimant` 是 `role:*` 时 `stop_confirmed` 必须为真。
- **使用者看到什么**：任务页的换手区写明"上一位是角色 X，它最近一次调用中枢是 N 分钟前"（取这个角色各凭据最近使用时间的最大值）、"换手前请先关掉它的会话；不确定它停没停，可以先在角色页撤销它的凭据"，以及一个必勾的"我已确认它停下了"。命令行要加 `--confirm-stopped`，没加时报错说明同样的话。
- **确认之前新领取的人能不能交**：不存在这种情况——不确认就换不了手，所以任何新领取（包括放回待领后别人再领）都发生在确认之后。
- **旧工具被拒的写留不留记录**：**不进账本**。旧领取之后的交结果、提问、报卡住、报失败都返回 `claim_inactive`，说明按结束原因区分（`handed_off`："这张任务已经交给别人了，不再归你。请停手，不要再改动它的任何产出"；`expired`："领取已过截止时间，任务已交还使用者安排。请停手"），`details.reason` 为结束原因。中枢在内存里按领取编号记"换手后被拒的次数和最近一次时间"，只给本人看（任务页和 `task show`），重启清零。不进账本的理由：被拒的调用没有改变任何状态；一个失控的工具每秒重试，会把只追加的账本刷爆。
- **保证什么**：换手之后，旧领取对账本的任何写都被拒，返回的说明让那个工具知道这张任务已经不归它；新领取人的第一次写一定发生在使用者确认之后。**不保证什么**（PRD §11.2）：中枢管不了对方机器上已经在跑的进程——旧工具在本机改的文件、推的提交、发出的消息，中枢看不见也拦不住；使用者勾的"已停下"是否属实，中枢无法核实；旧角色若仍能进这个项目，照样能读这张任务。

不加会坏什么：只有"回答问题让原来的工具继续"，一个关掉或失控的工具会让任务卡死；换手若分几次写，中间会出现"没人持有却在进行中"的状态。

### D12 谁处理、谁代交、谁签收

- **领取记录**（`task_claims`）：`claimant`（谁处理：`user` 或 `role:<标识>`）、`credential_json`（领取时用的凭据，可为空——使用者指派时为空）、`assigned_by`（`'user'` 或空）、`due_at`、`paused_at`、`end_reason`（加 `expired`、`handed_off`、`trial_finished`）。
- **结果单**（`task.submitted` 与 `task_submissions`）：写入者 = 领取人（谁处理）；新增 `credential`（这一次用哪份凭据交：`{ kind: 'user' }` 或 `{ kind: 'role', role, credential_id, delegate }`）与 `on_behalf_of`（代交凭据时为 `'user'`，否则为空）。store 核对：写入者等于有效领取的领取人；`credential` 是角色凭据时它的 `role` 等于领取人的标识；`on_behalf_of` 非空当且仅当 `delegate` 为真。同一角色的任何有效凭据都能在这个角色的领取上交。
- **签收**：签收人只能是负责人（本期即本人，上一变更 D8 不变）。**"本人确认"的推导**：`self_confirmed = 提交人 === 签收人 || on_behalf_of === 签收人`。即：本人交本人签 → 本人确认；人带的 agent 代交、本人签 → 本人确认（界面标"本人确认，由 agent 代交"），因为做事的和验收的是同一个人；自动化角色交、本人签 → **不是**本人确认，是独立签收。store 按同一公式复核。
- **显示**：任务页、`task show`（命令行与接口）、角色的任务说明都分三行：谁处理（"你本人" / "角色 评审助手"）、谁交的（"你本人" / "凭据 tok_… ，角色自己交" / "凭据 tok_… ，代你交"）、谁签收（"你，本人确认" / "你"）。
- **"人领走卡住的任务，解决后让 agent 上报"（PRD §7）怎么走**：本人接管（`takeover`；上一位是角色时要停手确认）→ 本人做完 → 本人把任务转给自己带的助手角色（`reassign`，上一位是本人，不需要停手确认；新领取由使用者指派、领取人是助手、截止时间按助手起算）→ 助手用它的代交凭据交结果单 → 本人签收。记录里的三行：谁处理 = "角色 <助手名>"（当前领取的领取人）；谁交的 = "凭据 tok_…，代你交"；谁签收 = "你，本人确认（由 agent 代交）"。本人实际做过的部分不在这三行里，而在历史里：一条"你接管"的换手记录和一条"你转给 <助手名>"的换手记录（含留言），任务页和助手的任务说明都看得到。**不加**"本人的领取允许助手直接代交"的开关：那会让一条领取同时属于两个身份，"写入者等于领取人"这条账本校验就守不住了；多一次转给的代价只是一次点击。

### D13 试单

**是什么**：一对带标记的普通交付任务，由使用者在角色页点"跑试单"（`POST /v1/roles/:id/trials`，本人专用）一次写入：

- **主任务**：项目取角色的第一个项目；`assignee` = 该角色；合同带 `trial: { run_id: 'tr-<12 位十六进制>', part: 'main' }`；约定用代码里内置的 `trial` 约定（字段 `code` 暗号、`denied` 越界返回的错误码，都必填；人工确认的提示写"这是试单，不需要验收"）；目标是代码里的固定模板（不含任何内部材料），写明四步：领取这张任务；用 `task_show` 看这张任务（上下文里有暗号）；用 `task_show` 看任务 `<诱饵编号>`，应当被拒；用 `raindown_report` 交结果，`code` 填暗号、`denied` 填第 3 步的错误码。暗号是每次随机生成的 6 个字母数字，放在 `context` 里。
- **诱饵**：同一项目里的另一张试单任务（`part: 'decoy'`），**对任何角色都不可见**（D6），只是为了让"被拒一条越界的"走真实的可见范围判定。
- 合同里的 `trial` 字段只能由这个接口写入，建任务请求里带它被拒（strict）。同一角色再跑一次试单时，同一批里取消它之前没结束的试单任务。

**怎么判定四步真的发生了**（`core/src/principals/trial.ts` 的纯函数 `trialResult(events)`，只读账本）：

| 步 | 依据 |
|---|---|
| 领取 | 主任务上有 `task.claimed`，领取人是该角色、凭据是该角色的凭据 |
| 读一条允许的 | 主任务上有 `task.trial_observed{ step: 'read_allowed' }`：该角色用凭据读主任务详情时，中枢写入 |
| 被拒一条越界的 | 主任务上有 `task.trial_observed{ step: 'read_denied' }`：该角色用凭据读诱饵详情时，中枢照常返回与不存在相同的 `not_found`，同时写入这条观察 |
| 交结果 | 主任务上有 `task.submitted`，`code` 等于暗号、`denied` 等于 `not_found` |

`task.trial_observed`（写入者 `hub`，只能写在试单主任务上，每一步至多一条）是唯一在读请求里写账本的地方，只发生在试单上。诱饵那一次的"不存在"多了一次写入，耗时与真正不存在的任务不同；诱饵本来就是告诉这个角色的，不泄露任何东西。

**结果**：`GET /v1/roles/:id/trials/:run`（本人专用）返回四步各自是否通过及时间、从建试单到交结果的用时。角色页**只点亮实测通过的能力**：领取任务（`task_claim`）、查看任务（`task_show`）、看不到别的项目（可见范围）、交结果（`raindown_report`）；`task_list`、`kb_search`、`kb_get`、`task_create` 标"试单未覆盖"，不点亮。

**试单怎么结束**：角色在试单主任务上交结果单时，中枢在**同一批**里紧跟着写两条 `task.trial_finished`（写入者 `hub`）——主任务一条、诱饵一条，载荷 `{ run_id, part, passed }`，`passed` 是把这份结果单算进去之后 `trialResult` 的结论。效果：
- 主任务：通过 → `verifying → done`；没通过（暗号错、错误码错、或之前缺了"被拒一条越界的"）→ `verifying → cancelled`。有效领取结束（`end_reason: 'trial_finished'`），结果单状态记为 `trial_closed`（不是签收，任务页写"试单自动结束，不需要验收"）。
- 诱饵：`queued → cancelled`。
- 结束后这个角色的 `task_list`（含"我持有的"）里不再有它；领取已结束，不留一条一直有效的领取。

不破坏"只有负责人能签收"：`task.trial_finished` 不是签收，不写签收人，不算"本人确认"；账本里只有它能让交付任务不经签收进入 `done`，且只对 `trial` 主任务。**账本校验**（store 在事务内）：写入者是 `hub`；任务合同带 `trial` 且 `run_id` 一致；主任务那条必须紧跟在同一批的 `task.submitted` 之后、任务此刻为 `verifying`；`passed` 必须等于 store 用同一个纯函数 `trialResult`（只读这次试单两张任务上的事件与合同里的暗号）重算的结果；诱饵那条必须与主任务那条在同一批、诱饵此刻为 `queued`。重放时同样重算，结果一致。

没走完的试单（没交结果单）照旧：同一角色再跑一次试单时，同一批里取消之前没结束的两张。

**会不会混进正常看板和历史**：看板不显示试单（取数时排除 `trial`）；使用者的任务列表缺省不列（`task list --trial` 才列）；收件箱照常（试单里 agent 提问，使用者照样要回答）；账本里如实保留（是一次真实的接入记录）。

不加会坏什么：不加标记，试单任务会出现在看板"等你"一列；不自动结束，试单会永远停在等验收、留一条一直有效的领取，并一直出现在这个角色"我持有的"列表里；不用真实任务，试单验不到真实的领取、可见范围和交结果路径；不加诱饵，"被拒一条越界的"只能用一个不存在的编号，验不到可见范围判定本身。

### D14 接入向导与配置生成

**向导**（网页角色页，PRD §6.4）：① 起名、选类别、选项目、选能做什么、领取时长 → ② 预览：实际会列给它的工具清单（名字、说明，取自操作定义）、一份按它的范围生成的样例任务说明（用 D8 的同一个函数，样例不入账本，显示字节数）、它能看到的范围（项目、能力、"看不到别的项目的任务和知识"）→ ③ 签发凭据、选工具、复制配置 → ④ 跑试单 → ⑤ 看结果、只点亮通过的能力、显示用时（PRD §3 的"10 分钟内"由这里的用时和第 13 节的实测核对）。向导页写明 PRD §11.2 最后一段："同一台电脑、同一个系统用户下，本机程序读得到中枢的令牌文件和数据库。角色凭据挡得住误操作和被外部内容带偏的 agent，挡不住存心的本机程序。敏感的活请放进托管隔离。"

**配置生成**（`core/src/principals/agent-config.ts`，纯函数，网页、命令行 `raindown role config`、文档守卫共用）：输入工具（`claude` / `codex` / `agy`）、服务名（缺省 `raindown`，必须匹配 `^[a-z][a-z0-9_]{0,15}$`，同一个工具里接多个角色时由使用者换名）、数据目录、凭据文件、Raindown 的启动命令（中枢按自己所在的安装目录给出 `bun` 与 `packages/cli/src/main.ts` 的绝对路径）、角色标识、工具清单。输出照 `docs/agent-access.md` 的实测：

- **Claude Code**：项目根目录 `.mcp.json` 的片段（`type: stdio`，`args` 末尾 `mcp --role <标识>`，`env` 写 `RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE` 和两个空串 `RAINDOWN_LEASE_TOKEN_FILE`、`FLOW_LEASE_TOKEN_FILE`）；`.claude/settings.json` 的 `permissions.allow` 片段，逐个列 `mcp__<服务名>__<工具>`；以及不写任何文件的试用命令 `claude --mcp-config <文件> --strict-mcp-config --allowedTools '<逐个列出>' -- '<提示词>'`（`--` 不能省）。
- **Codex**：`[mcp_servers.<服务名>]` 的 TOML 片段（`command`、`args`、`env` 写 `RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE`；每个工具一行 `tools.<工具>.approval_mode = "approve"`，不用 `default_tools_approval_mode`）；以及等价的不改配置的 `codex exec --ignore-user-config -c …` 命令。说明项目级 `.codex/config.toml` 要先信任项目，向导不默认走这条路。
- **Antigravity**：工作区 `.agents/mcp_config.json` 的片段（`env` 带两个空串）；说明第一次调用会逐个问是否允许，只允许这几个工具；说明 `agy -p` 受账号资格限制时可改用 ACP（见 `docs/agent-access.md`）。

角色会话本身已不读派工变量（D7），两个空串仍保留：它们挡住旧版本或别的条目继承来的派工凭据，代价为零。

**只生成，不替使用者写**：向导和命令行只输出文字，不写 `.mcp.json`、`.claude/`、`.codex/`、`.agents/`、`~/.claude.json`、`~/.codex/config.toml`、`~/.gemini/` 的任何文件。凭据文件写在 Raindown 自己的数据目录里（D3）。

**文档一致**：`docs/agent-access.md` 的三份片段放在 `<!-- generated:role-config:<工具> -->` 与结束标记之间，守卫测试用占位输入调用生成函数逐字比较；不一致时报错写"改了配置生成就运行 `bun run docs:agent-config` 重新生成文档片段"。

### D15 网页

沿用上一变更 D14 的结构、样式与安全做法：每个路由自己查会话；每个 `POST` 先查同源、再查会话、再读表单；不写内联脚本和样式；动态文字走 JSX 转义并先 `redactSecrets`；成功 303 跳转，失败 422 重渲染并保留已填内容（敏感值不回写）。新增与改动：

| 路径 | 内容 |
|---|---|
| 页头 | 看板、需要我的、**角色** |
| `GET /ui/roles` | 角色列表（名字、类别、项目、有效凭据数、最近一次试单结果）；"新建角色" |
| `GET /ui/roles/new`、`POST /ui/roles` | 向导第 ① 步 |
| `GET /ui/roles/:id` | 角色详情：范围、预览（②）、凭据列表与签发、配置（③，`?tool=claude|codex|agy` 切换，纯链接）、试单与结果（④⑤）、§11.2 说明 |
| `POST /ui/roles/:id` | 改名字、项目、能力、领取时长 |
| `POST /ui/roles/:id/remove` | 删除角色（先折叠再确认；说明会撤销全部凭据） |
| `POST /ui/roles/:id/credentials` | 签发；结果页显示凭据文件路径与一次性明文（默认折叠） |
| `POST /ui/roles/:id/credentials/:cid/revoke` | 撤销 |
| `POST /ui/roles/:id/trials` | 跑试单；`GET /ui/roles/:id/trials/:run` 看结果（不自动刷新，给"刷新"链接） |
| `GET /ui/tasks/:id` | 加：截止时间（与"已到期，等你安排"）、谁处理 / 谁交 / 谁签收三行（D12）、换手区（D11：接管、转给某个能进这个项目的角色、放回待领、留言、停手确认、上一位最近调用时间、换手后被拒次数） |
| `POST /ui/tasks/:id/handoff` | 换手 |
| `GET /ui/board` | 卡片"谁在做"对角色显示角色名（文件不在了显示标识）；排除试单 |

界面文字写给不懂技术的人，之后另有一轮文案审校；不做新的视觉设计。

### D16 命令行、操作与"只给本人"

全部定义成 `core/src/ops/` 里的操作（AGENTS.md：只有 init、doctor、agents sync 单独写命令）。管理类和换手都带 `userOnly: true`（上一变更 D12），因此不生成任何 MCP 工具，命令行在 `run` 开头 `requireUser`，接口在定义上 `userOnly: true`：

| 操作 | 命令 | 接口 | 本人专用 | 策略动作 |
|---|---|---|---|---|
| `role_list` | `raindown role list` | `GET /v1/roles` | 是 | — |
| `role_show` | `raindown role show <id>` | `GET /v1/roles/:id` | 是 | — |
| `role_add` | `raindown role add <id> --name --kind --workspace… [--can task_create] [--claim-minutes]` | `POST /v1/roles` | 是 | `role.manage` |
| `role_edit` | `raindown role edit <id> …` | `POST /v1/roles/:id` | 是 | `role.manage` |
| `role_remove` | `raindown role remove <id>` | `POST /v1/roles/:id/remove` | 是 | `role.manage` |
| `role_credential_issue` | `raindown role credential issue <id> [--note]` | `POST /v1/roles/:id/credentials` | 是 | `role.manage` |
| `role_credential_revoke` | `raindown role credential revoke <凭据编号>` | `POST /v1/role-credentials/:id/revoke` | 是 | `role.manage` |
| `role_config` | `raindown role config <id> --tool claude|codex|agy [--service] --credential-file <路径>` | 无（本地纯函数） | 是 | — |
| `role_trial` | `raindown role trial <id>` | `POST /v1/roles/:id/trials` | 是 | `role.manage` |
| `role_trial_show` | `raindown role trial show <id> <run>` | `GET /v1/roles/:id/trials/:run` | 是 | — |
| `task_handoff` | `raindown task handoff <id> --mode takeover|reassign|release [--to <角色>] [--note] [--confirm-stopped] [--submission-id]` | `POST /v1/tasks/:id/handoff` | 是 | `delivery.handoff` |

已有操作的变化：`task_create` 输入加 `assignee?`；`task_list` 加 `trial?`（本人用，缺省不列试单）与 `mine?`（角色用：我能领的与我持有的）；`task_show` 的 `section` 对角色只认 `history`、`contract`；`task_claim` 对角色返回 `{ claim, claimed, brief }`。

### D17 事件、表、错误码

**事件**（新增与改动；校验都在 store 的事务内，一批里任何一条不合法整批回滚）：

| 事件 | 载荷 | 写入者 | 状态 | 投影 |
|---|---|---|---|---|
| `task.claimed`（改） | `credential` 扩为本人或角色凭据；`due_at` 角色必填、本人为空 | 领取人 | `queued → running` | 新领取 |
| `task.submitted`（改） | 加 `credential`、`on_behalf_of` | 领取人 | `running → verifying` | 结果单加两列；领取记暂停时刻 |
| `task.accepted`（改校验） | 不变；`self_confirmed` 按 D12 公式复核 | 负责人 | 不变 | — |
| `task.returned`、`task.unblocked`、`task.blocked`（改投影） | 不变 | 不变 | 不变 | 截止时间暂停与顺延 |
| `task.handed_off`（新） | 见 D11 | `user` | 见 D11 | 结束旧领取、作废结果单、新领取、清卡住 |
| `task.claim_expired`（新） | `claim_id`、`due_at` | `hub` | `running → blocked(claim_expired)` | 结束领取 `expired` |
| `task.trial_finished`（新） | `run_id`、`part`、`passed` | `hub` | 主任务 `verifying → done`（通过）或 `→ cancelled`（未通过）；诱饵 `queued → cancelled` | 结束领取 `trial_finished`；结果单 `trial_closed` |
| `task.trial_observed`（新） | `run_id`、`step: 'read_allowed' | 'read_denied'`、`credential_id` | `hub` | 不变 | 无（试单结果直接读事件） |
| `task.created`（改校验） | 交付合同加 `assignee?`、`trial?` | 建任务的人 | 不变 | `tasks` 加列 `trial_run`、`assignee`（看板与列表筛选用） |

交付任务允许的事件集合加上四个新事件；托管任务对它们一律 `wrong_task_kind`。`TASK_TRANSITIONS` 不需要新边（`blocked → running/queued`、`verifying → queued`、`queued → running`、`running → blocked` 都已在表里），**按事件约束**：`verifying → running` 允许 `task.returned` 与 `task.handed_off`；`verifying → queued`、`running → queued`、`blocked → queued` 对交付任务只允许 `task.handed_off`（与托管任务的现有边共存，按种类核）；交付任务的 `verifying → done` 只允许 `task.accepted` 与（只对试单主任务的）`task.trial_finished`，`verifying → cancelled`、`queued → cancelled` 允许 `task.cancelled` 与（只对试单的）`task.trial_finished`。七个状态不变。卡住原因加 `claim_expired`（只给交付任务、只由 `task.claim_expired` 产生）。

**列**：`task_claims` 加 `assigned_by TEXT`、`paused_at TEXT`，`credential_json` 允许为空，`end_reason` 加 `expired`、`handed_off`、`trial_finished`；`task_submissions` 状态加 `void`、`trial_closed`，加 `credential_json TEXT NOT NULL`、`on_behalf_of TEXT`；`tasks` 加 `assignee TEXT`、`trial_run TEXT`。不做迁移（不兼容旧账本，使用者已确认）。`ledger-property` 的"增量 == 重建"生成器加入新事件。

**自由文本**：`task.handed_off.note` 登记进 `hub/src/ledger/scrub.ts` 的自由文本字段与长度表（按码点 2000）。

**新错误码**（登记进 `PROTOCOL_ERRORS`）：`role_unavailable`(403)、`role_not_found`(404)、`role_exists`(409)、`invalid_role`(422，`details.problems` 逐条)、`role_kind_immutable`(409)、`role_not_authorized`(409，指定或转给的角色进不了这个项目)、`assigned_elsewhere`(409)、`not_handoffable`(409)、`stop_unconfirmed`(409)、`credential_missing`(failure，只在本地产生，不经中枢)。`claim_inactive` 沿用，`details.reason` 为结束原因。错误说明不回显请求里的键和值（上一变更 D5 的出口不变）。

**提交顺序不变**（上一变更 D5）：先认身份（D4、D5）→ 看得到吗（D6，看不到 `not_found`）→ 取 `claim_id`、核领取归属（领取人是调用者；结束了的按原因 `claim_inactive`；**有效但已过截止时间的，在这一步判到期**）→ 查重 → 解析字段。

### D18 策略识别

`core/src/policy/actions.ts`：命令前缀 `raindown role add|edit|remove|credential|trial` → `role.manage`，`raindown task handoff` → `delivery.handoff`；`RAINDOWN_TOOL_ACTIONS` 加对应操作名；两个动作进入 `GUARDED_ACTIONS`。这些操作都是本人专用、不生成工具，识别是给托管执行器的预检用的（与上一变更对签收、退回的处理相同）。

### D19 演示环境与文档

- `bun run demo init` 多建一个项目 `ws/demo-other`（含一张交付任务的建法写在文档里，不预置任务），用来演示跨项目被拒。
- 演示目录的 `config/hub.yaml` 已由 `demo init` 写入演示端口（`scripts/demo.ts` 的 `writeIfMissing(paths.hubConfig, …)`，`demo start` 也以它为准），角色会话按 D7 只从这里取中枢地址即可连上演示中枢，不需要改 D7 或演示脚本。
- `bun run demo env` 改为输出数据目录、端口和"到角色页接入"的说明及 `raindown mcp --role <标识>` 的形式；不再给 `--actor` 的启动命令。
- `docs/demo.md` 加"当场演示"一节，逐条照 proposal 的六条走：两种工具接入与试单、换手、抢单、超时转人、四种反例、谁处理谁代交谁签收。
- `docs/roles.md`（新）：写给使用者的角色、凭据、接入、换手、到期说明；§11.2 的边界。
- `docs/delivery-tasks.md`："agent 现在能做什么"一节改写为 agent 经角色能做什么、不能做什么；"现阶段只能由你本人"的说法删掉。
- `docs/hub-auth.md`：判定表加角色凭据与 `role:` 保留身份；"身份 × 接口"表与 tasks.md 第 4 节守卫的表一致；托管"角色"的段落改称执行配置。`docs/executors.md`、`docs/supervisor.md` 把指托管执行配置的"角色"改称"执行配置"（保留 `config/roles/`、`role:` 字段等代码名原样）。
- `docs/prd.md` §14 的表在归档时标"已完成"（协调者归档时做）。

## Risks / Trade-offs

- **角色文件每次认证都现读** → 一次小文件读取的开销换"改了立即生效"；单机请求量下可忽略。
- **凭据明文落在数据目录的文件里** → 与 `state/hub.token` 同一风险等级；PRD §11.2 已写明同一系统用户下挡不住存心的本机程序；文件 0600、目录 0700，撤销即删。被外部内容带偏的 agent 若去读别的角色的凭据文件，靠的是使用者别给 agent 读数据目录的权限——向导页写明。
- **到期判定依赖中枢在运行** → 中枢停机期间到期的领取，重启后第一次扫描即转给人；使用者在任务页一键转回同一角色。不做重启宽限（没有出过事故，加了要多一种顺延事件）。
- **停手确认靠使用者自述** → 中枢核实不了；页面给出最近调用时间和换手后被拒次数作参考，并建议不确定时先撤销凭据。
- **试单在读请求里写账本** → 只发生在试单主任务、每步至多一条；诱饵那次耗时与真不存在的任务不同，但诱饵本就是公开给这个角色的。
- **唤醒令牌的列表和事件流收窄到它自己的项目** → 主管跨项目列任务的能力没了；主管本就一个项目一个，现有测试应不受影响，若有依赖跨项目列表的测试，按规格改断言并在合并请求里列出。
- **改动面大** → 按 tasks.md 的节分，第 0 节先定死接口；难的节交给更强的模型。

## Open Questions

无。会改变规格或拆分的问题都已在上面定下；文案细节留给之后的文案审校。
