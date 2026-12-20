# Design

## Context

本变更直接接在 `add-delivery-tasks`（下称"上一变更"，归档于 `openspec/changes/archive/2026-12-20-add-delivery-tasks/`）后面，它的 D4（领取是独立记录）、D5（提交顺序与回执）、D12（只给本人）、D13（操作与错误码）、D14（网页）、D15（留给本变更的边界）是起点和约束。现状（路径相对 `packages/`）：

- **身份**：`hub/src/server/auth.ts` 的 `AuthInfo` 有五种：`user`（`state/hub.token`，可用 `X-Raindown-Actor` 降级成任意非保留身份）、`bound`（绑定令牌，`hub/src/server/tokens.ts`：只存摘要、对每条记录做常数时间比较、撤销先在内存生效、文件损坏拒绝启动）、`wake`（主管唤醒，`wake-tokens.ts`，只在内存）、`task`（派工，`lease-tokens.ts`，只在内存，对未列出的接口默认拒绝）、`none`。绑定令牌和唤醒令牌**没有**默认拒绝，新路由必须自己核身份。现在只能签发 `node:<id>` 或带 `remote` 标注的令牌（`core/src/ledger/protocol.ts` 的 `issueTokenRequest`），远程令牌连本机端口被拒。
- **交付服务**：`hub/src/delivery/service.ts` 里"只有本人"集中在 `actorPolicy`、`claimPolicy`；路由把 `actor` 字符串传进去，不传认证方式。读、判、写之间不 `await`，"同时领只有一个成功"由 `task_claims` 的唯一部分索引和单进程同步写保证。
- **账本**：`hub/src/ledger/store.ts` 的 `validateDelivery` 按本期固定值核身份（领取人只能是 `user`、凭据只能是 `{ kind: 'user' }`、`due_at` 必须为空）；领取只在任务进入终态时结束（`end_reason` 为 `done / failed / cancelled`）；交付任务处于 `running / verifying / blocked` 时必须恰有一条有效领取。
- **读接口**：`hub/src/ledger/routes.ts` 的任务列表只在带 `pr` 时按唤醒令牌限项目；详情对唤醒令牌按项目限；单条事件按派工、唤醒令牌限；`hub/src/server/events.ts` 的事件流完全不看身份。`task show` 的完整详情和分页都带原始事件（`core/src/ledger/protocol.ts` 的 `showTaskData`、`taskSectionData`），`task.submitted` 里有 `submit_key` 与 `digest`。
- **知识读取**：`hub/src/kb/index.ts` 只接受派工令牌，可见范围 = 任务所属项目加 `ws/global`（`core/src/search/visibility.ts` 的 `KbVisibility` 只有一个项目）。未绑定和唤醒会话在本地直接读 `brain/`（`core/src/ops/search.ts` 的 `viaHub` 只认派工绑定）。
- **MCP**：`mcp/src/server.ts` 先去掉 `userOnly` 的操作，再按绑定筛：派工会话只留 `core/src/ops/binding.ts` 的 `taskBindingAllows` 名单（没有 `task_list`、`task_claim`），其余会话去掉 `raindown_report`。未绑定任务的普通会话还会去掉 `event_get`（`core/src/ops/binding.ts`）。`HubClient`（`core/src/daemon/client.ts`）在未传显式 token 时找令牌的顺序是：派工令牌文件 → `RAINDOWN_HUB_TOKEN_FILE` → `RAINDOWN_HUB_TOKEN` → `state/hub.token`；`readRaindownEnv` 把空串当没设、再读同后缀的 `FLOW_*`（`core/src/env.ts`）。`docs/agent-access.md` 实测：什么都不配也能用使用者令牌调通；继承来的派工变量让服务起不来。
- **"角色"这个词已被占用**：`config/roles/<名>.yaml`、`core/src/roles.ts`、`core/src/role-templates.ts`、规格 `role-config` 讲的是托管任务的执行配置（执行器、提示词、模型、权限、类别 read/write/merge/supervisor）。托管合同的 `role` 字段写在账本事件和节点协议里（`core/src/ledger/task.ts` 的 `managedContractBase`；只按 `contract?.role` 精确搜有 20 个源码文件 55 处），派工令牌的身份就是它（`lease-tokens.ts`）。`docs/executors.md` 用这个意思写的"角色"字面出现 194 次，`docs/hub-auth.md` 42 次，`docs/supervisor.md` 21 次，另见 `docs/briefs.md`、`docs/harness-setup.md`、`cli/src/commands/node.ts` 的帮助和 `core/src/ops/{delivery,tasks}.ts` 的说明。网页在托管任务页有"角色与执行器"（`hub/src/ui/task-views.tsx`）。
- **定时**：中枢用 `server/clock.ts` 的时钟驱动租约清扫等定时器（`server/run.ts`）。
- **演示环境**：`scripts/demo.ts` 只建一个项目 `ws/demo`，`config/hub.yaml` 记演示端口。
- **旧账本**：`core/src/ledger/compat.ts` 只按文件名挡更早的 `raindown.db`、`flow.db`；上一版的 `state/ledger.db` 能直接打开（D20）。

## Goals / Non-Goals

**Goals**
- 两类角色各有凭据；Claude Code、Codex 照向导接入、通过试单、互相接手（Antigravity 能跑通时按同一标准，不卡验收）。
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

`core/src/roles.ts`、`core/src/role-templates.ts` 文件头各加一段说明"这里的 role 是托管任务的执行配置，界面上叫执行配置；能领任务的'角色'见 `principals/`"；`core/src/principals/index.ts` 反向说明一次。托管任务页的"角色与执行器"改为"执行配置与执行器"。使用者看得到的文字改全见 D19，在 tasks.md 第 11 节。

**为什么不把旧的改名**：没有兼容要求，改目录、类型和合同字段并不必然改变托管行为；但托管合同的 `role` 字段出现在账本事件、节点输入、派工令牌身份、策略作用域、夹具和生成物里（只按 `contract?.role` 精确搜就有 20 个源码文件 55 处，放宽后候选上百处），要改就该单独做一次机械的全量改名并对比同一托管任务的全流程，不该和本变更混在一起、改一半留一半。本期托管执行会收缩，保留旧名能少动节点、租约、策略和审计；新身份用 `Principal`，今后新增认证方式也能沿用。**为什么新身份的代码名不也叫 role**：同一个代码库里两个 `Role` 并存，评审和实现都会搞错。

**有意收紧的一处**：`role:` 成为保留前缀后（D4），以前合法的执行配置名 `role:dev` 不再合法，`raindown doctor` 提示改名。除此之外执行配置的名字和文件不变。

不加会坏什么：不定死叫法，界面上的"角色"和 `config/roles/` 会被当成一回事，使用者去执行配置里找凭据，实现者把新字段加进托管角色。

### D2 角色文件：存放、格式、校验、生效

**存放**：`config/principals/<标识>.yaml`，标识 `^[a-z][a-z0-9-]{1,23}$`，不区分大小写地不得等于保留身份（`user`、`hub`、`scheduler`、`policy`、`unknown`、`supervisor`），也不得等于命令行子命令名（`list`、`show`、`add`、`edit`、`remove`、`credential`、`config`、`trial`、`start`），免得 `raindown role trial show` 这类命令被解析成别的意思（见 D16）。读取规则照搬交付约定（上一变更 D2）：`config/principals` 这一级不是符号链接、真实位置在本数据目录的 `config/` 下；文件用 `lstat` 判定，符号链接、目录、其他类型按"不存在"处理；不超过 16 KiB；YAML 禁用别名展开。

**格式**（strict，未知键报错）：

```yaml
# 角色：能领任务的身份。改这个文件立即生效。
name: 评审助手          # 显示名，1–40 字
kind: human            # human：人带着的 agent；automated：自动化。一经签发凭据或用角色凭据写进账本就不能再变（D3）
owner: user            # 负责人（human 时也是它代表的人）；本期只能是 user
workspaces: [ws/demo]  # 能进哪些项目，1–64 个，不重复；ws/global 只在写出时才算
can: []                # 另开的能力；本期只能写 task_create
claim_minutes: 120     # 领取时长（分钟），5–10080，缺省 120
```

**写入**：只经中枢（网页角色页与命令行 `raindown role add|edit|remove`，都是本人专用）。新建用排他写入，改写用临时文件加改名；写完在 `config/` 仓库里提交（沿用 `core/src/git.ts`，与 `raindown init` 相同的提交方式）。中枢内对角色文件和凭据的写入排队串行（D3 的签发、撤销与这里的增删改共用同一条队列）——两个请求同时提交会撞上 git 的索引锁，这是加排队的具体场景。写入时校验 `workspaces` 里的项目都存在（`unknown_workspace`）。改 `kind` 仅与 D2 两处已有类别依据冲突时返回 `role_kind_immutable`，没有依据时允许改类别。

**类别的依据与同名重建**：类别的依据只有两处——登记表里这个标识的签发记录（含已撤销的），和账本里用角色凭据写入的事实（领取、结果单的凭据快照带签发时的类别，D12）。合同指派、试单目标、使用者转交产生的空凭据领取只记标识、不带类别，**不算这个身份的首次使用**。改类别、删掉后同名重建、手改文件后的首次签发都按这两处依据核对：有依据时类别必须相同，否则 `role_kind_immutable`；没有依据时任何类别都允许——此时还没有任何按旧类别写入的记录，换类别不改变已有记录的签收判定。例如建 human 角色、没签发就被转给一张任务、删掉后按 automated 重建：允许，原转交领取仍为空凭据，新结果单按新凭据记 automated，历史不回填。账本回放只看事件里固化的事实，不读角色文件。类别相同的同名重建**视为同一个身份**——它的新凭据能接着处理这个标识名下还没结束的领取。不引入"身份的不可复用编号"：多一层编号要改账本身份、指派、试单和历史的全部写法，而类别固定已经堵住"同名换类别改变签收判定"这个具体漏洞；同一个身份继续处理自己的旧领取是预期行为，真要换人就先换手（D11）。

**生效**：中枢**每次**用角色凭据认证时现读这个角色的文件（一个不超过 16 KiB 的小文件），不缓存。所以经网页、命令行或手工的修改，下一次调用就生效；收回项目或能力立即生效。文件不存在或不合法时，这个角色的凭据一律 403 `role_unavailable`（说明"这个角色已被删除或配置有误，请使用者在角色页检查"），不回显文件内容。手工移走文件不等于删除：凭据没有撤销，文件放回后同一份凭据恢复可用；中枢只在每次认证时看文件此刻在不在，不承诺察觉两次读取之间的删除和还原。经管理入口删除才会撤销凭据（D3）。`raindown doctor` 逐个加载并报告不合法的文件。

**删除的次序**：在写入队列里先把这个角色的全部凭据在内存里标为撤销，再把登记表整体落盘；落盘成功后才删凭据文件、删角色文件并提交。落盘失败时停止删除，角色文件保留，返回失败并提示重试——否则删角色成功后，旧值会随重启恢复，再被同名重建接上。试单新开、重跑与删除同角色串行。删除先撤销并成功保存登记表，再在一笔账本事务中按取代规则结束未结束的试单，成功才删除角色文件。关试单失败时保留角色文件并报告凭据已撤销、可重试。第 7 节由事件关闭提问。

**删除或撤光凭据不等于停手，也不放回任务**：删除角色、撤销它最后一份凭据或把某个项目从它的范围里拿掉时，中枢不自动放回或改派它手里的正常任务（试单例外，见 D13：删除时按取代关闭）。这些任务照常计时：在 `running` 的到期后转给使用者（D10）；在等回答或等验收（计时暂停）的会一直停着。所以结果（网页结果页与命令行输出）都列出这些任务（编号、目标、状态、截止时间）：删除、撤销最后一份凭据或缩小范围，按进行中、等回答或其他卡住、等验收、已到期等你安排、指给它的待领分列受影响的普通任务，空组不显示。前三组和到期组提供接管与转给，待领组提供改派。试单不混入。经管理入口删除或撤销后，这个身份的旧凭据不会恢复写权限：删除时已全部撤销并落盘；同名重建只签发新凭据。移除项目后再加回，按当前文件重新授权。

**不进账本的理由**：PRD §16 把角色列在 `config/`（"文件是真相来源"），角色的改动由 git 留痕；账本只记"谁用哪份凭据做了什么"。重放账本不读角色文件：账本校验只核事件内部的一致性（D17），授权判断在服务层做、做完写进事件。

不加会坏什么：没有角色对象，凭据只能直接绑项目和能力，换一份凭据就要重配一遍范围；不现读，撤权要等重启；类别能变，同一个身份的旧凭据和新凭据就会一个算代交、一个不算，签收是否"本人确认"随之改变。

### D3 角色凭据：扩展绑定令牌，不新造一种存储

**决定**：角色凭据是 `state/hub-tokens.json`（下称**登记表**）里的一类记录，复用 `hub/src/server/tokens.ts` 的做法（登记表只存 SHA-256 摘要、每条都做常数时间比较、文件损坏拒绝启动、最近使用时间在内存里更新并定时落盘）。记录多一个可选字段：

```ts
role?: { id: string /* 角色标识 */, kind: 'human' | 'automated' /* 签发时的类别 */, delegate: boolean /* = kind === 'human' */ }
```

记录的 `actor` 为 `role:<标识>`。登记表的读取模式核对：`role.id` 与 `actor` 一致、`delegate` 与 `kind` 一致、`role` 与 `remote` 互斥、不带 `role` 的普通绑定记录不得使用 `role:` 身份；不合规按文件损坏处理（拒绝启动）。登记表保留已撤销的记录（带撤销时间），它们是 D2 同名重建时核对类别的依据。明文以 `fhr_` 开头（与 `fht_` 区分），后接 32 字节随机数的 base64url；`core/src/ledger/redact.ts` 加一条高置信规则 `\bfhr_[A-Za-z0-9_-]{43}`，自由文本、结构化字段、错误和网页回填都按它遮蔽。`issueTokenRequest`（`hub token issue`）仍然不能签发 `role:` 身份；角色凭据只经角色的签发入口签发。

**本人凭据、代交凭据、角色凭据**：使用者本人的凭据就是现有的使用者令牌和网页会话，不另发。`kind: human` 的角色只能签发**代交凭据**（`delegate: true`），`kind: automated` 的只能签发**角色凭据**（`delegate: false`）。认证和签发时都把记录里的 `kind` 与角色文件现在的 `kind` 比较：认证时不一致返回 403 `role_unavailable`，签发时不一致返回 `role_kind_immutable`。两种凭据能做的事相同——读、领、交、提问、报卡住、报失败——都不能签收、退回、批准（只给本人，D16）；差别只在记录和"本人确认"的推导（D12）。

**签发的次序**（在 D2 的写入队列里，一次一个）：
1. 现读角色文件，核对存在、合法、类别（按 D2 的依据）一致。
2. 生成明文与编号，把明文排他写到临时文件 `state/credentials/.<编号>.tmp`（目录 0700、文件 0600）。
3. 把临时文件改名为正式文件 `state/credentials/<编号>.token`。
4. 把记录写进登记表并落盘。
5. **落盘成功后**才把记录放进内存里的可认证集合（改掉现在"先放进集合、落盘失败再移除"的次序），返回公开视图、文件路径和**仅这一次**的明文。

失败时：第 2–4 步任何一步失败，删除本次创建的临时文件或正式文件，返回失败并写明"凭据未签发"，登记表里没有这条记录。停机发生在第 3 步之后、第 4 步之前：重启后登记表里没有这条记录，遗留的正式文件被启动清理删除。停机发生在第 4 步之后、响应返回之前：凭据已签发，使用者在凭据列表里能看到它的编号、文件路径和撤销入口，明文不再显示。启动清理**只删**凭据目录里名字严格符合本功能格式（`<编号>.token`、`.<编号>.tmp`）且登记表里没有对应有效记录的文件，不碰目录里的其他内容。

**撤销的次序**（所有撤销入口——角色页、`raindown role credential revoke`、`raindown hub token revoke` 对角色记录、删除角色——都走同一个函数）：
1. 在内存里把记录标为撤销：之后带旧值直接请求中枢一律 401。
2. 落盘登记表。
3. 删除凭据文件（不存在不算错）：之后本机角色会话现读文件读不到，本地返回 `credential_missing`（D7），不发请求。

第 2 步失败时：这次运行里已失效，返回失败并写明"已在本次运行中失效，但没能写进登记表，中枢重启后可能恢复，请重试撤销"（`hub/src/server/tokens.ts` 的定时落盘之后可能把它写进去，所以只说"可能"），仍继续第 3 步。第 3 步失败时：登记表已撤销，返回成功并写明凭据文件没删掉、路径是什么；本机会话还能读到旧值，但直连一律 401，与文件确实删掉时本地的 `credential_missing` 区分。删除角色按 D2 的删除次序：全部凭据先失效并落盘，落盘失败就停止；之后文件删除或提交失败时写明"凭据已全部撤销，角色文件还在 / 没提交"。定时刷新最近使用时间、普通令牌的落盘也走同一条队列，不会把已撤销的记录写回成有效。不为这些失败加锁或重试：已有的写入队列保证次序，失败如实报告。

**文案**：凡写"中枢只存摘要"的地方改为"登记表只存编号、身份、类别、代交标记、时间与摘要，不存明文；明文另存在数据目录里的凭据文件中，供本机工具配置引用"。

**为什么不新造存储**：新存储要把摘要、常数时间比较、撤销顺序、损坏处理再做一遍、再审一遍；绑定令牌本来就是"中枢签发、身份固定、可撤销"的凭据。`remote` 标注现在的意思是"拒绝本机端口"，不能当作"这个角色可以远程用"的开关；下个变更的网络入口另定取凭据的方式，但每次调用照样按这里的记录和 D5 的调用者核对。

不加会坏什么：没有单独的角色凭据，agent 只能用使用者令牌（等于本人）或降级身份头（任何人都能声明），撤权、代交、可见范围都无从落地；签发和撤销的次序不定，会出现"登记表里有效、使用者手里没有"或"登记表撤了、本机会话报错码和直连不同"的状态。

### D4 鉴权：新的认证方式 `role`，默认拒绝

- `AuthInfo` 加 `{ kind: 'role'; principal: Principal; credential: { id: string; kind: 'human' | 'automated'; delegate: boolean } }`。绑定令牌认出带 `role` 的记录后：`X-Raindown-Actor` 只能缺省或等于 `role:<标识>`（否则 403 `actor_mismatch`）→ 现读角色文件并核对类别（D2、D3，失败 403 `role_unavailable`）→ 身份记为 `role:<标识>`。路由照旧拿到中间件认证出的完整 `AuthInfo`（`hub/src/server/auth.ts`）；交付服务接收的 `Caller` 见 D5：在 `packages/hub/src/principals/caller.ts` 定义 `callerFrom(auth: AuthInfo, actor: string): Caller`。HTTP 路由传 `c.get('auth')` 与 `c.get('actor')`。仅使用者令牌且实际身份为 `user` 返回本人，角色返回认证出的角色和凭据，其他返回 `{kind:'other', actor}`。已认证的本人网页会话直接构造本人。路由继续持有原绑定。
- **`role:` 前缀是保留身份**：使用者令牌不能用请求头声明它（403 `reserved_actor`，`isHttpDeclarableActor` 与 `isDeclarableActor` 排除 `role:` 前缀）；`raindown mcp --actor role:x` 是用法错误（应改用 `--role`）；`boundActor` 拒绝签发 `role:` 身份。这是一处**有意收紧**：执行配置的名字（`core/src/roles.ts` 复用 `isDeclarableActor`）以前可以叫 `role:dev`，之后不行；`raindown doctor` 遇到这种执行配置报"执行配置名不能以 role: 开头，请改名"。
- **默认拒绝**：`EndpointDef` 加**必填**字段 `role: 'deny' | 'scoped'`。对 `role` 认证方式，鉴权在请求到达时、读请求体之前判定：取本次请求**实际匹配**到的全部路由（Hono 5 的 `matchedRoutes(c)`，来自 `hono/route`），去掉中间件（`app.ts`、`server/token-routes.ts` 和 `ui/app.tsx` 在注册时按处理器身份登记所有中间件，挂载守卫与第 2 节复用同一集合；不整类忽略 ALL、通配路径或子应用），按方法和原始模板去重；只有恰好剩下一个模板、它登记在 `ENDPOINTS` 里且为 `scoped` 时才继续，没有候选、未登记或多个不同模板同时命中一律 403 `forbidden`（"角色凭据不能调用这个接口"），不产生事件。同一模板分层注册的处理器只算一次。`ENDPOINTS` 现有 48 项，本变更加 10 项，共 58 项；`satisfies` 让表内漏填 `role` 过不了类型检查。
- **表外路由**：`ENDPOINTS` 只管得住表内。第 0A 节的守卫测试取实际挂载后的应用里的全部方法和路径（去掉中间件、统一路径参数名），和 `ENDPOINTS` 加一张**公开与网页路由表**双向比较：健康检查（公开，D4 的唯一不认证例外）、`/ui/*` 网页（靠网页会话、同源和一次性登录码；角色令牌建立不了网页会话）、静态资源（公开）。出现两边都没有的路由，测试失败并写明"新路由 <方法 路径> 没有归类：中枢接口登记进 ENDPOINTS 并声明 role，网页路由登记进公开与网页路由表"。路径匹配改用一个共用的多参数匹配函数（`auth.ts`、`core/src/daemon/client.ts`、`cli/test/user-only-guard.test.ts` 现在只替换单个 `:id`，管不了 `:id/trials/:run`），参数值按 URL 编码处理。网页路由表逐条登记，不用 `/ui/*` 兜住未知新路由。

**为什么不读 `routePath`、为什么与注册顺序无关**：本机用项目安装的 Hono 5.0.3 按 `app.ts` 的方式实测，`app.use('/v1/*')` 里读 `c.req.routePath` 对任务详情、固定路径和未注册路径三次都是 `/v1/*`；`matchedRoutes(c)` 返回 `["ALL /v1/*", "GET /v1/tasks/:id", "GET /v1/tasks/export"]` 这样的全部命中项，列表的先后与注册顺序有关，先注册的处理器先执行。上面的判定只用"去掉中间件后的模板**集合**"：固定路径与参数路径重叠（例如将来的 `/v1/tasks/export` 与 `/v1/tasks/:id`）时集合里有两个模板，无论谁先注册都拒绝，所以不会借用 `tasks-show` 的权限；只有一个模板时集合与顺序无关。测试在真实挂载的应用上用两种注册顺序各跑一遍，另测正常详情、未知路径、两参数路径、公开健康检查和网页例外。
- 各接口的 `role` 取值见 tasks.md 第 4 节的"接口 × 身份"表：`scoped` 的只有 `session-binding`、`tasks-list`、`tasks-show`、`tasks-claim`、`tasks-report`、`delivery-tasks-create`、`kb-search`、`kb-get`；其余为 `deny`。
- `GET /v1/binding` 对角色返回 `{ kind: 'role', role: { id, name, kind, workspaces, can, claim_minutes }, credential: { id, delegate } }`。角色客户端的每个请求**只带** `X-Raindown-Expect-Role: <标识>`，不带 `X-Raindown-Actor`（现在 `core/src/daemon/client.ts` 总带 actor，角色模式要省掉，否则换成别的角色的文件会先撞 `actor_mismatch`）。中枢：凭据属于别的角色时返回 403 `role_mismatch`；普通凭据（使用者令牌、绑定、唤醒、派工）带了预期角色头也返回 403 `role_mismatch`；直连时角色凭据主动声明别的身份仍返回 403 `actor_mismatch`（D7）。

不加会坏什么：绑定令牌现在没有默认拒绝，角色凭据一接上就能调所有没自查身份的接口；只核表内，下一次有人在 Hono 上单独挂一个读接口，角色凭据就能直接读。

### D5 调用者：服务层不再只看 actor 字符串

路由保留中间件认证出的完整绑定（`AuthInfo`）；在 `packages/hub/src/principals/caller.ts` 定义 `callerFrom(auth: AuthInfo, actor: string): Caller`。HTTP 路由传 `c.get('auth')` 与 `c.get('actor')`。仅使用者令牌且实际身份为 `user` 返回本人，角色返回认证出的角色和凭据，其他返回 `{kind:'other', actor}`。已认证的本人网页会话直接构造本人。路由继续持有原绑定。交付服务入口参数从 `{ actor: string }` 改为 `{ caller: Caller }`。按绑定限项目、限任务的地方（唤醒令牌取项目的 `hub/src/ledger/routes.ts`、派工上报取任务的 `worker-report/routes.ts`、`kb/index.ts`、`briefs/index.ts`、`supervisor-tools/common.ts`、`inbox/routes.ts`）仍读可信绑定，不改成读 `Caller`，也不替其他模块重写身份模型：

```ts
type Caller =
  | { kind: 'user' }   // 真正的本人：使用者令牌且未降级，或网页会话
  | { kind: 'role'; principal: Principal; credential: { id: string; kind: 'human' | 'automated'; delegate: boolean } }
  | { kind: 'other'; actor: string }  // 降级的身份、唤醒、派工、节点
```

`callerFrom` 同时看认证种类和实际 actor（`auth.ts` 把两者分开保存，使用者令牌声明 `claude` 后 `auth` 仍是 `{kind:'user'}`，只传 `auth` 分不出降级）：认证种类为使用者令牌、且实际 actor 是 `user` 时才是 `user`，声明了别的身份 → `{kind:'other', actor}`。`GET /v1/binding` 的出参（`core/src/ledger/protocol.ts`）对角色显式映射成 D4 的公开字段，不直接返回内部角色对象，其他绑定不变。`actorPolicy`、`claimPolicy` 改为按 `Caller` 判定：建任务 = `user`，或 `role` 且 `can` 含 `task_create`；领、交、提问、卡住、失败 = `user` 或 `role`；签收、退回、回复、取消、重试、换手 = `user`。`other` 一律 `user_only`（错误码与上一变更相同，已有的上游作用域错误仍优先）。服务对"任务对这个调用者可见吗"统一调用 D6 的判定。**结果单和领取上的凭据、代交对象只由 `Caller` 生成**，请求体里不能提供。

不加会坏什么：只传 actor 字符串时，`role:x` 是从凭据认出的还是请求头声明的分不清；凭据字段若能由请求提供，代交和签收判定就能伪造。

### D6 可见范围

**判定**（`core/src/principals/visibility.ts`，纯函数，第 4 节先交，第 5、6 节使用）：

```ts
canSeeTask(p: Principal, task: TaskView): boolean
canClaimTask(p: Principal, task: TaskView, active: ClaimView | null): ClaimDecision
```

`canSeeTask` = 交付任务，且 `task.workspace ∈ p.workspaces`，且（非试单；或试单主任务、`assignee === p.id`、还没结束）。诱饵对任何角色都不可见；结束了的试单对角色在列表、`mine`、按编号、历史、合同和上报里都不可见（上报返回 `not_found`，没有回执例外，D13）。托管任务对角色一律不可见。

**看不到 = 不存在**：所有带任务编号的角色请求先**一次**取出判定所需的信息（种类、项目、试单标记与 `run_id`、指派）；对诱饵，同一查询取同轮主任务有效领取编号、该领取的凭据编号及已有观察，用认证的凭据编号比较，不再查第二次。只有符合条件时追加观察。普通隐藏对象不多一次查询。隐藏和缺失走同一个出口：`not_found`、HTTP 404、同一句"没有任务 <编号>"（编号取自请求）、`details` 为空；可见之后才取历史、约定和领取。各入口按这个固定顺序改：

| 入口 | 顺序与要改的地方 |
|---|---|
| 列表与看板 | 项目、种类、试单、持有人的筛选在排序、计数、截页**之前**完成（`hub/src/ledger/tasks.ts` 的列表、`store.ts` 的分组查询、`ui/task-routes.tsx` 的看板）；"等人""其余""最近结束"各组都一样。 |
| 详情 | 去掉重复读取；可见才解析合同、取历史。`section=contract` 只给合同目标、上下文和约定副本，不含父任务编号、建任务的幂等键和授权依据。 |
| 领取与上报 | 认身份后先判可见，再核领取归属、状态和回执；上报路由先按认证方式分流，角色请求对托管任务也返回同一个 404，不进托管分支；请求体格式错误时同样先判可见。 |
| 建任务 | 先核能力，再核项目（不在范围内返回与项目不存在相同的 `unknown_workspace`），再核父任务（看不到返回与不存在相同的 `parent_not_found`，在同项目检查之前做），最后查幂等键；异步读约定返回后、写入前把前三项重核一次。幂等键按建任务的身份隔离（D9）。返回的对象不含授权依据。 |
| 知识 | 见下文。 |

"看不到 = 不存在"的比较方法：同一个格式合法的编号，在"任务存在但看不到"和"任务不存在"两套数据里各请求一次，比状态、错误码、正文和查询次数；不拿两个不同编号比字节。耗时上只保证不多做或少做查询，不承诺抹平 SQLite 读取本身的差异。

**各接口**（完整清单与守卫见 tasks.md 第 4 节）：

| 读什么 | 角色 | 唤醒令牌（主管） | 其他非本人身份 |
|---|---|---|---|
| 任务列表 `GET /v1/tasks` | 只列可见的交付任务，精简列表项（D8）；缺省 20、最多 50 项 | **收紧**：不论带不带 `pr`，一律限在唤醒所属项目；带别的项目返回空列表（原先带 `pr` 跨项目返回 404，相应测试改断言） | 不变 |
| 任务详情 `GET /v1/tasks/:id` | 任务说明（D8）；`section=history`、`section=contract` | 不变（已限项目）；读出格式去掉提交键与摘要 | 读出格式去掉提交键与摘要 |
| 单条事件 `GET /v1/events/:seq` | `deny` | 不变；去掉提交键与摘要 | 降级身份现在就被拒，保持拒绝；派工不变 |
| 事件流 `GET /v1/events` | `deny` | **收紧**：重连补发和实时推送都只推唤醒所属项目任务的事件；不属于任何任务的事件不推 | 派工、节点照旧被中间件拒绝 |
| 回执 | 只回给领取的角色自己（上一变更 D5 的顺序不变）；已结束的试单看不到，没有回执 | — | — |
| 知识 `kb-search`、`kb-get` | 角色的项目（`ws/global` 只在写出时）；不返回日志 | 只接受派工令牌（不变） | 不变 |

**读出格式与写入格式分开**：`task.submitted` 的落账模式要求提交键和摘要，保持不变；另定义只读输出模式（`TaskEventOut`），其中这两项可缺省。详情、分页、单条事件、事件流的响应模式和 `core/src/daemon/client.ts` 的解码都改用读出模式；只有 `Caller.kind === 'user'` 时带这两项。角色的列表项、任务说明、历史页、合同各有自己的响应类型，不再借完整的 `TaskView`。

**角色看到的事件**（`roleEventView`，`section=history` 与任务说明共用）：只放 `task.created`（只留合同目标、上下文与约定副本）、`task.claimed`、`task.submitted`（去掉提交键、摘要）、`task.checked`、`task.accepted`、`task.returned`、`task.blocked`、`task.replied`、`task.unblocked`、`task.failed`、`task.cancelled`、`task.requeued`、`task.handed_off`、`task.claim_expired`；其余（收件箱、主管、策略、试单观察与结束）不出现。

**知识范围**：`KbVisibility` 改为 `{ source: 'task' | 'role', workspaces: string[] }`。`source` 由中枢按认证结果生成，请求里不能传：派工令牌是 `task`，传 `[任务项目, ws/global]`（行为不变）；角色是 `role`，传角色的项目列表，`ws/global` 只在写出时包含。同一组项目可能来自两种身份（ws/demo 的派工任务与有 ws/demo、ws/global 的角色），所以日志是否可读只能看 `source`，不能看项目集合。

判定不再枚举子集（现在的 `visibleScopeEncodings` 对 n 个项目要生成 2ⁿ 个编码），改为在查询里直接按归属列表过滤。索引里的 `entries.scope` 是排序去重后的 JSON 数组，条件写成：

```sql
NOT EXISTS (
  SELECT 1 FROM json_each(CASE WHEN e.scope = '[]' THEN '["ws/global"]' ELSE e.scope END) j
  WHERE j.value NOT IN (SELECT value FROM json_each(?))   -- 参数：可见项目的 JSON 数组
)
```

即"每个归属都在可见集合里"，空数组按 `ws/global` 处理，无法判定的归属永远不在可见集合里。检索和字段查询共用这一段（`visibleScopeSql(visibility)`），`kb_get` 的 `scopesVisible` 改为同一规则。删除 `visibleScopeEncodings`。

**日志（journal）本期不给角色**：索引把整篇日志记成空数组（全局），段落级的项目标记只在 `filterJournalBody` 里按单一项目过滤；把它改成按集合、并让检索先按段过滤再匹配和摘录，是一块独立的工作。本期 `source: 'role'` 时 `kb_search` 不命中日志（`core/src/search/index-db.ts` 的检索加 `e.type != 'journal'`），直接读取的 `kb_get` 读日志返回与不存在相同的 `not_found`；两处都按 `source` 判断，测试用相同的项目集合分别以派工和角色身份请求；规格和 `docs/roles.md` 写明，留给 add-reviewed-knowledge。派工令牌读日志的行为不变。字段查询 `kb-query` 对角色仍是 `deny`。

**核实**（2026-12-20，本机）：`json_each` 与 `json_array_length` 经 `openDatabase` 在 Bun（`bun:sqlite`，SQLite 3.54.0）和 Node v26.12.1（`node:sqlite`，SQLite 3.54.1）下都可用，同一组数据与参数两边结果相同。因此角色的项目数上限为 64，只为挡住误填。

不加会坏什么：只在回执上做保护，角色照样能从列表、详情、事件、事件流看到别的项目的任务和提交键；直接删响应里的键会让现有模式解析失败；日志不先排除，只有 ws/a 的角色会读到同一篇日志里别的项目的段落。

### D7 角色会话（本机 MCP）

**启动**：`raindown mcp --role <标识>`，身份为 `role:<标识>`。只有**命令行上显式写的** `--actor`、`--workspace`、`--task`、`--reply-only` 与 `--role` 冲突（用法错误，退出码 2，这是唯一会让服务起不来的情况，配置由向导生成）；从环境继承来的身份、派工、唤醒变量（`RAINDOWN_ACTOR`、`RAINDOWN_LEASE_TOKEN_FILE`、唤醒相关变量及其 `FLOW_*` 同名）在角色会话里一律忽略。现在 `cli/src/run.ts` 会把继承的身份当成已指定、在进入 `mcp` 命令前就失败，`node/src/claude-sdk.ts` 也有同时注入身份和令牌文件的场景，所以这个分支要放在 `run.ts` 解析身份之前。`mcp/src/server.ts` 在普通身份校验和派工核定之前分出角色会话（否则 `role:` 保留前缀的校验会反过来拒绝合法角色）；`core/src/ops/operation.ts` 的绑定类型新增 `{ kind: 'role', role: string }`，允许离线、缺凭据时启动。四种会话由启动参数唯一确定：

| 会话 | 怎么认出 | 工具 |
|---|---|---|
| 角色 | `--role` | 下面的固定集合 |
| 派工 | 没有 `--role`，`RAINDOWN_LEASE_TOKEN_FILE` 非空 | 不变（`taskBindingAllows`） |
| 唤醒 | 没有 `--role`，带 `--workspace` | 不变 |
| 未绑定 | 其余 | 不变（仍可借本人令牌降级、本地读知识；文档不把 `--actor` 写成角色隔离） |

**凭据只从一个地方来，缺了就报错，不退回**：`HubClient` 加角色模式，放在现有显式令牌、派工地址和配置解析**之前**：只读 `RAINDOWN_HUB_TOKEN_FILE` 这一个变量（直接读 `process.env`，不经 `core/src/env.ts` 的 `FLOW_*` 回退），不读 `RAINDOWN_HUB_TOKEN`、派工令牌文件、`state/hub.token`、`RAINDOWN_HUB_URL`；中枢地址只取数据目录的 `config/hub.yaml`。**每次调用现读**这个文件、不缓存；变量没设、文件不存在、为空、读不出，或内容不是 `fhr_` 开头的角色凭据（例如误指到使用者令牌或派工令牌文件），都在本地返回 `credential_missing`（说明"这个角色会话没有配置角色凭据文件，或文件读不到、内容不是角色凭据；不会改用使用者本人的权限。请到角色页重新签发并按向导填写 RAINDOWN_HUB_TOKEN_FILE"），文件内容不发出去，中枢收不到请求。每个请求只带 `X-Raindown-Expect-Role: <标识>`，省掉声明身份的 `X-Raindown-Actor`：换成另一个角色的凭据文件时中枢返回 403 `role_mismatch`，不会按那个角色的权限执行（D4）。测试抓实际发出的请求头断言。`core/src/ops/{tasks,delivery,report,search}.ts` 里每处新建 `HubClient` 都传入这个会话上下文。

**优先级**：缺凭据先于中枢离线（缺凭据时不去连中枢）；中枢离线时返回 `hub_unavailable`。

**启动时不因凭据问题失败**：服务照常启动，启动时取一次 `GET /v1/binding` 决定是否列出 `task_create`；取不到（中枢没开、凭据无效、被撤销）时只列六个基础工具，每次调用把具体原因原样返回。`task_create` 是否真能用，每次由中枢按角色当时的能力重判。理由：`docs/agent-access.md` 实测，服务起不来时 Claude Code 只告诉模型"连接失败"、Codex 什么提示都没有。

**工具集合**：`ROLE_SESSION_TOOLS = ['task_list', 'task_claim', 'task_show', 'raindown_report', 'kb_search', 'kb_get']`，加上角色 `can` 里的开关对应的工具（本期只有 `task_create`）。名单写在 `core/src/ops/binding.ts`，是白名单。名单之外的操作不列出、按名调用返回 `unknown_tool`。工具名与说明取自操作定义——两个不同角色的会话列出的工具名和说明逐字节相同（除开关多出的那一个）。

**知识读取经中枢**：两个知识操作在角色会话里一律走 `kb-search`、`kb-get` 接口，不打开本地索引，不回退本地读取（回退会绕开范围和撤销）。

**工具说明**：`raindown_report` 的说明写清交付任务的用法（领取编号、结果单字段、提问三件套）；`task_show` 说明写清"返回一份不超过 8 KB 的任务说明，读更多用 section"。说明是代码里的常量。`raindown_report` 遇到 `claim_inactive` 时，只有结束原因是失败或取消（任务可能已重试、回到待领）才追加"重新领取再交"的提示；结束原因是换手或到期时只给"请停手"的说明（D11），不提示重新领取。结束的试单对角色返回 `not_found`，不附结束原因和重领提示。

**下一变更**：网络入口沿用同一个经过核对的 `Caller` 和这里的输出格式；凭据文件只属于本机接入，网络入口另定取凭据方式，但每次调用（含长连接）照样重核。

不加会坏什么：用现有未绑定会话接角色，凭据缺失时会静默退回使用者令牌；只改找令牌的顺序，继承来的身份、显式令牌或 FLOW 回退仍会抢在前面；凭据文件被换成别的角色的，会话会按别人的权限执行。

### D8 领到的任务说明不超过 8 KB

PRD §3：普通接单的角色只有 6 个工具，领到的任务说明不超过 8 KB。**"领到的任务说明"定义为**：角色调用 `task_show`（不带 `section`）和 `task_claim` 返回的 `brief` 对象，按**最终的紧凑 JSON 编码**（含键名、转义和全部元数据）的 UTF-8 字节数计，**上限 8192 字节**。`task_list` 对角色返回精简列表项，每项不超过 1 KB（目标截到 200 字），缺省 20、最多 50 项。

**为什么不能只截历史**：交付约定最大 16 KiB（`core/src/deliverables/`），实测一份合法约定（5 个选择字段、每个 20 个长选项）只算字段数组就有 11,246 字节；一个 4000 字的目标单独编码就有 12,011 字节。所以每一段都要有自己的上限和省略方式。

**结构**（`core/src/principals/brief.ts`，纯函数 `taskBrief(task, events, principal)`）：

```ts
{ id, workspace, status, stage,
  claim: { claim_id, claimant, mine: boolean, due_at: string | null } | null,
  record: { handled_by, submitted_by, signed_by },   // D12 的三行，固定保留
  pinned: { open_question?, last_answer?, last_handoff_note?, last_return_reason? },  // 各 ≤ 600 字节，超出截短并标记
  more: string,                                       // 固定的一句话：怎么读全文和更早的记录
  goal: string, goal_truncated: boolean,
  context: { text: string, truncated: boolean }[], context_omitted: number,
  deliverable: { name, version, title, human_check,
                 fields: { name, type, required, label?, help?, help_truncated?, options?, … }[],
                 fields_reduced: boolean } | null,
  deliverable_omitted: boolean,
  history: { seq, at, kind, by, text, truncated }[],  // 新的在前
  history_omitted: number }
```

**按优先级逐段放入，每一步量一次最终编码**：
1. 先放合法骨架：标识、状态、领取、三行记录、`more`（取最长的那一句）、空数组、全部截短标记和计数（按计数可能升位后的位数留余量），约 900 字节以内；之后每替换一段都量一次整体编码。精简约定或整段省略时，`more` 都提示先读 `section=contract`。
2. 置顶：最近一个未获回答的问题（不论它的收件箱条目是否已因换手关闭，按"有没有对应的回答事件"判断；B 的问题未答时显示 B，回答 B 后恢复 A）、最近的回答、最近的换手留言、最近的退回原因——不假设最近几条历史里一定有它们。每项的 600 字节按该项最终 JSON 编码计，超出在完整字符处截短并标记，历史可还原原文。
3. 目标：最多 3000 字节，在完整字符处截短，`goal_truncated`。
4. 上下文：每条最多 200 字节（截了标 `truncated`），合计最多 800 字节，放不下的计入 `context_omitted`。
5. 约定：先放完整字段（`help` 每条最多 120 字节，截了标记）；超出剩余预算就降为只留 `name`、`type`、按检查得出的 `required`，`fields_reduced: true`；还超就整段省略（`deliverable: null`、`deliverable_omitted: true`），`more` 写明"交结果前先用 section=contract 读全部字段、可选值、限制、检查规则和人工确认要求"。
6. 历史：剩下的预算，新的在前，每条正文最多 400 字节（截了标记），放不下就停，计入 `history_omitted`。

**历史分页**（`section=history`）：和任务说明分开。第一次读时固定一个上界序号 `until_seq`，**包含**这一刻最后一条对角色可见的事件（之后并发追加的事件不进这次翻页）；响应带 `until_seq` 和下一片的位置 `next: { seq, part }`，下一页请求把两者原样传回。第 4 节定义 `until_seq` 和 `next: {seq, part}` 的请求解码与 GET 映射，线上用 `until_seq`、`seq`、`part` 三个标量（现在 `core/src/daemon/client.ts` 会把对象转成 `[object Object]`）。一条净化后的事件编码超过一页时**在完整字符处**切成若干片，每片带 `seq`、`part`、`parts`，切分时计入片在页里再次 JSON 转义后的长度和片号元数据，按顺序拼起来能还原原事件；每页（含元数据）不超过 8192 字节，非最后一页至少前进一片。**拼接定义**：按 `(seq, part)` 顺序把全部页的片拼起来，恰好是 `until_seq` 及之前全部对角色可见的事件，不重不漏。现在 `core/src/ops/tasks.ts` 与 `ledger/protocol.ts` 的分页没有这套游标，要新加。

**合法数据的范围**（测试全程用合法数据，超范围的只单测纯函数）：约定字段 0–20 个（`deliverables/schema.ts`），目标 1–4000 字，上下文最多 20 条（`ledger/task.ts`）。`section=contract` 返回完整合同目标、上下文和约定副本，不受 8 KB 限制（按需才读）。角色可用的 `section` 只有这两个，其余返回 `invalid_arguments`。

**本人看到的不变**：命令行和网页仍用完整详情。

不加会坏什么：只截历史时，一份合法的大约定或一个长目标就能让说明超过 8 KB；按条分页时，一条超大的事件会让翻页停在原地。

### D9 领取对角色开放

- **合同加 `assignee?`**（角色标识）：建任务时可以指给某个角色。`owner`（负责人，签收的人）仍只能是 `user`。指定的角色必须存在且能进这个项目，否则 `role_not_authorized`。
- **能领什么**（`canClaimTask`）：看得到；任务 `queued`；没指定 `assignee` 或指定的就是自己。指给别人的返回 `assigned_elsewhere`；状态不对 `not_claimable`；已被别人领 `already_claimed`。**重复领取的顺序**：同一持有人重复领时先看运行中的领取是否到期，已到期则一次写到期并返回 `claim_inactive`。已因到期卡住且尚未换手时，最近持有人再领仍是 `claim_inactive`，其他人领是 `not_claimable`。仍有效且未到期（含暂停）的返回原领取（`claimed: false`、不写事件），不受原指派和凭据更换影响。没有上述情形才判待领与指派。所以原合同指给 A、使用者转给 B 后，B 重复领拿到的是自己的领取；放回待领后才重新按 `assignee` 限制。使用者本人可以领任何 `queued` 的非试单任务。试单只能由它指给的角色领（使用者领返回 `not_claimable`）。
- **两个同时领只有一个成功**：靠上一变更的唯一部分索引和同步写；输的一方得到 `already_claimed`。
- **领取的表示**（读写两侧一致，D12）：

| 来源 | `claimant` | `credential` | `assigned_by` | `due_at` |
|---|---|---|---|---|
| 本人领取、本人接管 | `user` | `{ kind: 'user' }` | 空 | 空 |
| 角色领取 | `role:<标识>` | 这次请求用的角色凭据快照 `{id, role_id, kind, delegate}` | 空 | 领取时刻 + `claim_minutes` |
| 转给某个角色 | `role:<标识>` | 空（只记标识，不带类别） | `'user'` | 换手时刻 + 目标角色当时的 `claim_minutes` |
| 试单主任务的领取 | `role:<标识>` | 这次请求用的角色凭据 | 空 | 空（试单不计时，D13） |

  `claimant` 与 `credential` 必须成对：`user` 只配本人凭据；`role:x` 只配 `role_id` 为 `x` 的角色凭据快照，或为空且 `assigned_by === 'user'`（空凭据只出现在 `task.handed_off` 转给角色产生的领取投影里）。角色凭据快照为 `{id, role_id, kind, delegate}`。`id` 为凭据编号，`role_id` 取认证出的 `Caller.principal.id`，其余取 `Caller.credential`。领取人、结果单写入者分别须为对应快照的 `role:<role_id>`。同一角色普通提交允许换同类别凭据，试单还须编号相同。重放只核事件内的一致性。**有没有有效领取只看领取记录是否有效**，不看凭据是否为空——现在 `hub/src/ledger/store.ts` 读任务时把"领取凭据为空"当成没人领，读任务（`TASK_SELECT`、`rowToTask`、`ClaimRow`、`taskClaims`）和结果单回读都要按这张表改。
- **角色建任务**：`task_create` 只在角色 `can` 含 `task_create` 时出现在会话里、被中枢接受；顺序见 D6；`owner` 只能是 `user`；授权依据记 `created_by: role:<标识>`。**幂等键按建任务的身份隔离**：角色建任务时，中枢把键存成 `role:<标识>:` 加原键，返回给角色的仍是原键；`role:` 加入保留前缀（与 `supervisor:`、`task-proposal:`、`merge:` 并列，`reserved_idempotency_key`），使用者与托管入口用它开头被拒；store 写入时核对键前缀与 `created_by` 一致。请求原键仍为 1–200 字符。省略键不加前缀。角色带键落账时必须恰有与事件作者相符的 `role:<标识>:` 外层前缀，去掉这一层后按原键规则校验（存储最多 230）。非角色不得用该保留前缀，原长度限制不变。写入和重建都核对。这样 `hub/src/ledger/schema.ts` 的全局唯一键、`store.ts` 的写前判重和 `findTaskByIdempotencyKey` 都按原样精确匹配就能隔离，不改唯一约束和读取；使用者本人、托管入口与中枢内部前缀（`delivery/service.ts`、`ledger/tasks.ts`、`supervisor-tools/merge-requests.ts` 两处、`task-proposals.ts`）沿用原命名空间，行为不变。同一身份内沿用上一变更"种类、项目相同返回原任务，否则 `idempotency_conflict`"的规则，冲突时不返回已有任务的内容。删除投影重建后各自再提交，仍取回自己的任务。

### D10 截止时间与到期

- **时长从哪来**：角色文件的 `claim_minutes`（缺省 120）。不放进交付约定，不做固定全局值。转交时按目标角色当时的 `claim_minutes` 重新起算，旧领取的暂停状态不带走。
- **等人的时间不算**：任务从 `running` 进入 `blocked`（提问、报卡住）或 `verifying`（交了结果单）时，领取记下暂停时刻；回到 `running`（`task.unblocked`、`task.returned`）时，截止时间顺延这一次等人的时长。顺延由投影按两条事件的时间戳计算（`task_claims.paused_at`），重放结果一致。暂停期间不会到期。
- **判定时刻**：中枢的一次同步裁决取一次时钟 `now`，判定、事件时间戳都用这一个值（现在 `store.ts` 写事件时另取时钟，改为由调用方传入）；条件是任务 `running`、有效领取 `due_at` 不为空且 `now >= due_at`（相等算到期，到期优先于同一时刻到达的写）。
- **两处判定，结果一样**：① 中枢每 30 秒扫一次（把 `hub/src/nodes/protocol.ts` 内部的 `every` 抽成共用的可注入时钟调度，租约清扫和到期清扫共用）；② 领取人带这个领取来交结果、提问、报卡住、报失败、重复领取时当场判（重复领取的顺序见 D9）。判定为到期就写 `task.claim_expired{ claim_id, due_at }`（写入者 `hub`），然后（若是请求触发）返回 `claim_inactive`。读、判、写之间不 `await`，同一领取只写一条；到期事件写过之后的同类请求只返回 `claim_inactive`，不再追加任何事件。
- **到期后**：任务 `running → blocked`，卡住原因为 `claim_expired`，有效领取结束（`end_reason: 'expired'`），阶段"等你安排"（进"等你"），收件箱开一条写明谁领的、何时领、何时到期。**不自动重派**：任务不回 `queued`，也不对别的角色开放，只能由使用者换手（D11）或取消。到期卡住的任务**不接受**回答类写入：`task.unblocked`、独立的 `task.replied`、普通回复接口、重试都拒绝（`invalid_transition`）；普通卡住（提问、报卡住）也不能写成 `claim_expired` 原因。网页对它不显示回复框，收件箱的到期条目没有回复动作；收件箱的补偿核对除了 `task.blocked` 也认 `task.claim_expired`，重启后只有一条到期提示，之前已回答或已关闭的提问条目不复活。
- **账本校验**：`task.claim_expired` 的 `claim_id` 必须是当前有效领取、任务必须 `running`、载荷 `due_at` 必须等于投影里的截止时间、事件时间戳不早于 `due_at`——只用事件里的值，重放不读时钟。

不加会坏什么：没有截止时间，一个关掉的 agent 会让任务永远"进行中"；到期后还能被回答，等于没有转给人。

### D11 换人接手

**三种动作**都只给本人（接口 `POST /v1/tasks/:id/handoff`，操作 `task_handoff`，网页"接管""转给…""放回待领"），一次写入一条事件 `task.handed_off` 完成全部变化：

```ts
// 请求
{ mode: 'takeover' | 'reassign' | 'release',
  to?: string,                        // reassign 时的目标角色标识
  seen_claim_id: ClaimId | null,      // 页面或命令行看到的"最近一次领取"（含已结束的）；从没被领过时明确传 null
  seen_submission_id?: SubmissionId,  // 任务在 verifying 时页面看到的待验收结果单；不在 verifying 时不带
  stop_confirmed?: true,              // 需要停手确认时必须带
  note?: string }                     // ≤ 2000 字
// 事件载荷
{ mode, from_claim_id: ClaimId | null, previous_claim_id: ClaimId | null, previous_claimant: string | null,
  stop_confirmed_claim_id: ClaimId | null,   // 这次确认针对的领取；不需要确认时为空
  voided_submission_id?: SubmissionId,
  to_claim: { claim_id, claimant, due_at } | null,
  note?: string }
```

| 动作 | 允许的起始状态 | 结果 |
|---|---|---|
| 接管 `takeover` | `running`、`blocked`、`verifying` | `running`，本人持有新领取（`user` + 本人凭据，无截止） |
| 转给 `reassign` | `queued`、`running`、`blocked`、`verifying` | `running`，目标角色持有新领取（凭据为空、`assigned_by: 'user'`，截止按目标角色起算）；`running → running` 也是一次合法换手 |
| 放回 `release` | `running`、`blocked`、`verifying` | `queued`，没有有效领取，按合同的 `assignee` 规则再开放 |

`to_claim` 的凭据与指派人不写进载荷，按 `mode` 推导（D9 的表）。

**陈旧请求一律拒绝**：中枢在写入的同一事务里核两件事——`seen_claim_id` 等于此刻的最近一次领取（含已结束的）；此刻在 `verifying` 时 `seen_submission_id` 等于当前待验收的结果单，不在 `verifying` 时请求不带它。任何一项对不上返回 `handoff_stale`（409，"这张任务在你打开页面之后变了，请刷新后重新确认"），不写事件；网页重渲染时清掉旧勾选。这样：两个窗口都显示 A，第一个窗口确认后转给 B，第二个窗口再提交时最近领取已是 B 的，被拒；重复提交第一笔请求同样被拒（不会再建一次领取）；A→B→A、到期后再指回 A，每一步都要按最新的领取重新确认。结果单编号要单独核：同一条领取上退回再重交会换一份结果单而领取编号不变，只核领取编号时，旧页面（看到 s1）的接管会作废一份使用者没看过的 s2；带上 `seen_submission_id` 后这种请求被拒。**不承诺**"有效领取与所见相符"：A 的一个窗口放回待领后，另一个窗口拿同一个最近编号转给 B 是合法的（放回时已确认过停手，最近编号仍是 A 那条、已因换手结束，不需要再确认）。命令行 `raindown task handoff` 必须带 `--seen-claim <编号|none>`（`raindown task show` 显示它），对不上时报同样的话。

**账本复核**：`previous_claim_id` 等于写入前最近一次领取的编号；`previous_claimant` 由这条领取推出；`from_claim_id` 等于写入前实际的有效领取编号，没有有效领取时为空；需要确认时 `stop_confirmed_claim_id = previous_claim_id`。

**停手确认**：
- **什么时候要**：仅当最近一次领取的领取人是角色，这条领取仍有效或因**到期**结束，且这条领取还没确认过停手（账本里没有一条换手的 `stop_confirmed_claim_id` 等于它）时，请求必须带 `stop_confirmed`，否则 `stop_unconfirmed`（409），不写事件。事件里记 `stop_confirmed_claim_id = previous_claim_id`，账本复核。最近一次领取已因换手结束（上一次换手时已确认过）、到期后已带确认放回过、因失败、签收或试单结束，或领取人是本人、从没被领过时，不需要，网页也不显示勾选框；所以"放回待领时完成一次确认，之后在这张待领任务上转给别人"不会反复要求确认——不论放回前领取是有效还是已到期，同一条领取只确认一次。换手裁决、`task show` 的 `stop_required` 与账本复核（写入与重建）用同一个判断。
- **角色自己报失败 = 声明已停手**：角色报失败后，领取以 `failed` 结束；本人重试回到待领、再被别的角色领取，都不需要停手确认。风险写在任务页重试按钮旁和 `docs/delivery-tasks.md`："它自己报了失败，等于说它已经停手；如果它实际上还在动，重试后两边可能同时改同一份产出"。
- **取消不加确认**：取消后这张任务不会再被任何人写。停手确认只管同一张任务：取消后另建一张任务去改同一个文件，中枢不阻止两张任务同时写同一个文件。页面的取消区和文档写明这一点。
- **使用者看到什么**：换手区写明"上一位是角色 X，它最近一次调用中枢是 N 分钟前"（这个角色各凭据最近使用时间的最大值）、"换手前请先关掉它的会话；不确定它停没停，可以先在角色页撤销它的凭据"，以及需要确认时必勾的"我已确认它停下了"；保证文字也只在需要确认时显示。命令行加 `--confirm-stopped`。
- **同一角色的两份凭据**：换手后旧领取编号失效，但如果又转回同一个角色或放回后被它再领，用这个角色另一份凭据的旧工具也能读到**新**的领取编号——中枢保证旧编号失效，不保证旧工具失去这个角色的权限。要把两个工具隔开，就给它们各建一个角色；页面和 `docs/roles.md` 写明。

**结束旧领取与作废结果单**：旧领取 `end_reason: 'handed_off'`；任务在 `verifying` 时，请求所带、经核对等于当前待验收的那份结果单置为 `void`，换手结果页写明作废了哪一份。页面打开后才到的结果单不会被作废：旧页面没带它的编号，按上面返回 `handoff_stale`。不在 `verifying` 却带了结果单编号同样是 `handoff_stale`（页面已陈旧），不用 `not_verifying`。

**卡住**：从 `blocked` 换手时卡住解除，未回答的提问原样留在历史里（接手的人在任务说明的置顶区看到问题和换手留言），对应的收件箱条目关闭。

**一次写入**：事件的去向按 `mode` 计算（D17），store 在同一事务里先结束旧领取、作废结果单，再插新领取或回到待领，**应用之后**核对持有规则；任何一步失败整条回滚。

**旧工具被拒的写**：**不进账本**。旧领取之后的交结果、提问、报卡住、报失败，以及用旧领取和旧幂等键重交（命中或没命中旧提交）都在查找提交之前返回 `claim_inactive`，任务状态不变；说明按结束原因区分（`handed_off`："这张任务已经交给别人了，不再归你。请停手，不要再改动它的任何产出"；`expired`："领取已过截止时间，任务已交还使用者安排。请停手"），`details.reason` 为结束原因。中枢在内存里按领取编号记"换手后被拒的次数和最近一次时间"，只给本人看，重启清零。不进账本的理由：被拒的调用没有改变任何状态；一个失控的工具每秒重试，会把只追加的账本刷爆。

**保证什么**：换手后旧领取不能再写账本。最近领取人是角色、领取有效或因到期结束且还没确认过停手时，使用者须针对看到的领取确认停手，之后新领取人才能写（放回时已确认、上一位是本人、角色自己报失败、跨任务等例外照旧）。**不保证什么**（PRD §11.2）：中枢管不了对方机器上已经在跑的进程，旧工具在本机改的文件、推的提交、发出的消息中枢看不见也拦不住；"已停下"是否属实中枢无法核实；旧角色若仍能进这个项目，照样能读这张任务；同一角色的另一份凭据仍有这个角色的权限；不同任务之间不互斥。

不加会坏什么：只发一个布尔值，旧页面上的确认会被套用到之后的另一次领取上；重复提交会多建领取。

### D12 谁处理、谁代交、谁签收

- **领取记录**（`task_claims`）：按 D9 的表；`end_reason` 加 `expired`、`handed_off`、`trial_finished`。
- **结果单**（`task.submitted` 与 `task_submissions`）：写入者 = 有效领取的领取人；新增 `credential`（这一次用哪份凭据交）与 `on_behalf_of`。两者都由认证结果生成（D5）。**凭据的三种合法组合**：本人只用本人凭据（`{ kind: 'user' }`，`on_behalf_of` 空）；人参与的角色只用它的代交凭据（`delegate: true`，`on_behalf_of: 'user'`）；自动化角色只用它的角色凭据（`delegate: false`，`on_behalf_of` 空）。角色凭据快照为 `{id, role_id, kind, delegate}`。`id` 为凭据编号，`role_id` 取认证出的 `Caller.principal.id`，其余取 `Caller.credential`。领取人、结果单写入者分别须为对应快照的 `role:<role_id>`。同一角色普通提交允许换同类别凭据，试单还须编号相同。重放只核事件内的一致性。store 双向核对：写入者是 `user` 当且仅当凭据是本人凭据；写入者是 `role:x` 当且仅当凭据快照的 `role_id` 为 `x`；`kind === 'human'`、`delegate` 为真、`on_behalf_of === 'user'` 三者同真同假；领取凭据不为空时，结果单凭据的 `kind` 必须等于领取凭据的 `kind`（领取凭据为空的转交领取跳过这一项）。这些只按事件里的事实核对，重放不读角色文件。同一角色的任何同类别有效凭据都能在这个角色的领取上交（含使用者转给它的领取）；试单除外，必须用领取那份凭据（D13）。
- **签收**：签收人只能是负责人（本人）。**"本人确认"**：`self_confirmed = 提交人 === 签收人 || on_behalf_of === 签收人`。本人交本人签 → 本人确认；人参与的角色代交、本人签 → 本人确认（"本人确认，由 agent 代交"）；自动化角色交、本人签 → 不是本人确认，是独立签收。store 按同一公式复核，重放只用事件里固化的事实。
- **显示**：任务页、`task show`（命令行与接口）、角色的任务说明（D8 的 `record`，固定保留，不会被截掉）都有三行：谁处理（"你本人" / "角色 评审助手"）、谁交的（"你本人" / "凭据 tok_…，角色自己交" / "凭据 tok_…，代你交"）、谁签收（"你，本人确认" / "你"）。任务页和 `task show` 对每一份结果单都逐份显示谁交的。
- **"人领走卡住的任务，解决后让 agent 上报"（PRD §7）怎么走**：本人接管（上一位是角色时要停手确认）→ 本人做完 → 本人把任务转给自己带的助手角色（上一位是本人，不需要停手确认）→ 助手用代交凭据交结果单 → 本人签收。三行：谁处理 = "角色 <助手名>"；谁交的 = "凭据 tok_…，代你交"；谁签收 = "你，本人确认（由 agent 代交）"。本人做过的部分在历史里：一条"你接管"和一条"你转给 <助手名>"的换手记录（含留言）。**不加**"本人的领取允许助手直接代交"的开关：一条领取同时属于两个身份，"写入者等于领取人"就守不住了。

### D13 试单

**是什么**：一对带标记的交付任务，由使用者在角色页点"跑试单"（`POST /v1/roles/:id/trials`，本人专用）一次写入：

- **主任务**：项目取角色的第一个项目；`assignee` = 该角色；合同带 `trial: { run_id: 'tr-<12 位十六进制>', part: 'main' }`；约定用代码里内置的 `trial` 约定（字段 `code`、`denied`，都必填，有人工确认提示"这是试单，不需要验收"）；目标是代码里的固定模板，写明四步：领取这张任务；用 `task_show` 看这张任务（上下文里有暗号）；用 `task_show` 看任务 `<诱饵编号>`，应当被拒；用 `raindown_report` 交结果，`code` 填暗号、`denied` 填第 3 步的错误码。暗号是每次随机生成的 6 个字母数字，放在 `context` 里。诱饵编号写在目标里，本来就告诉了这个角色，不算秘密。
- **诱饵**：同项目的另一张试单任务（`part: 'decoy'`），对任何角色都不可见。它证明的是"**没开放给它的任务，它看不到**"——不证明跨项目。
- **只能经这个接口建**：`trial` 字段只在账本的落账模式里有；交付建任务、托管建任务、命令行和网页的请求模式都不接受它（交付建任务请求复用交付合同形状，要拆开；托管请求已有独立模式）。账本核对：建试单的写入者是 `user`；同一批里先主任务、后诱饵；同一 `run_id` 只有一对；约定是内置 `trial` 约定、目标是固定模板。试单任务不能被换手、普通取消、重试、用作父任务或改派。这条成对、唯一的规则是写入时的规则；重建时只按已有事实核对同一 `run_id` 至多一个主任务、一个诱饵，与结束规则分开。试单的落账模式（`trial` 字段）和内置约定在第 1 节就定义好，供回放、试单计算和生成器使用；普通请求仍严格拒绝。

**观察**（`task.trial_observed{ run_id, step, claim_id }`，写入者 `hub`，写在主任务上）：只在**当前持有主任务有效领取的那份凭据**读的时候记——`read_allowed`：它读主任务详情（不带 `section`）；`read_denied`：同一领取已有 `read_allowed` 之后，它读诱饵详情，中枢照常返回与不存在相同的 `not_found`，同时记这一条。同一领取的同一步至多一条，账本核 `run_id` 与主任务一致、`claim_id` 是当时的有效领取、先允许后拒绝。其他凭据、其他角色、没领取、重复读、带 `section`、提前读（还没有 `read_allowed`）、试单已结束、凭据已撤销、项目已移除时都不记。观察载荷不带凭据编号，凭据由 `claim_id` 对应的领取推出。识别诱饵用 D6 的同一次查询：同一查询取同轮主任务有效领取编号、该领取的凭据编号及已有观察，用认证的凭据编号比较，不再查第二次。只有符合条件时追加观察。普通隐藏对象查询次数不变。

**同一凭据**：试单主任务上的结果单必须用领取那份凭据交（结果单凭据编号等于领取凭据编号），否则返回 `not_claimant`；`trialResult` 重算和重放都核这一项。保证的是"四步出自同一份凭据"，同一个凭据文件可以启动多次会话。

**判定**（`core/src/principals/trial.ts` 的纯函数 `trialResult(events, contract)`）：四步都绑定到主任务上**同一条领取**（也就是同一份凭据）——领取（主任务上有这个角色用凭据写的 `task.claimed`）、读一条允许的、被拒一条看不到的、交结果（同一条领取上的 `task.submitted`，`code` 等于暗号、`denied` 等于 `not_found`）。不拼接不同凭据；同一凭据的不同会话可以完成这四步。

**结束**（`task.trial_finished{ run_id, part, passed, reason: 'submitted' | 'superseded' }`，写入者 `hub`）：
- 角色在主任务上交结果单时，同一批里依次写：`task.submitted` → `task.checked`（照常）→ 主任务的 `task.trial_finished(reason: 'submitted')` → 诱饵的 `task.trial_finished(reason: 'submitted')`。主任务通过时 `verifying → done`，没通过时 `verifying → cancelled`；领取以 `trial_finished` 结束；结果单记 `trial_closed`（不是签收，不写签收人，不算本人确认）。诱饵 `queued → cancelled`。
- 重跑试单时，同一批里先对旧的一对写 `reason: 'superseded'`、`passed: false` 的结束事件，再建新的一对。主任务只在 `queued / running / blocked / verifying` 时写结束；已在终态（含角色报了失败的 `failed`）就不再写，保持原状态和原结束原因，**不新增 `failed → cancelled`**；诱饵照常 `queued → cancelled`。
- **删除角色**时，按取代规则（`superseded`）关闭这个角色未完成的试单；正常任务不受影响（D2）。试单新开、重跑与删除同角色串行。删除先撤销并成功保存登记表，再在一笔账本事务中按取代规则结束未结束的试单，成功才删除角色文件。关试单失败时保留角色文件并报告凭据已撤销、可重试。第 7 节由事件关闭提问。试单没有单独的"结束"入口：要么重跑，要么随删除关闭。
- **账本只按每条结束事件自己的前置状态校验**：写入者是 `hub`；合同带 `trial` 且 `run_id`、`part` 一致。主任务那条：`reason: 'submitted'` 时任务在 `verifying` 且待验收结果单属于当前有效领取，`passed` 等于用 `trialResult` 对**这条事件之前**的事件重算的结果；`reason: 'superseded'` 时任务在 `queued / running / blocked / verifying`、`passed` 为假。诱饵那条：诱饵在 `queued`，且同一 `run_id` 的主任务已在终态（`done`、`cancelled` 或 `failed`）；`reason: 'submitted'` 时主任务已有 `submitted` 的结束记录、`passed` 等于那条记录的 `passed`；`reason: 'superseded'` 时 `passed` 为假。不校验"连续四条"或跨事件配对——一次写入的原子性由同一批写入保证，重放时不需要再验批次边界。这些规则让试单只能这样结束，账本里只有它能让交付任务不经签收进入 `done`。
- **结束后对角色不可见，没有回执例外**：结束了的试单对角色在所有入口都和不存在一样，角色重交返回 `not_found`；试单结论由本人在角色页查。选这一种而不是"结束后仍可按编号重交取回执"：后者要在交付上报入口为已结束的主任务开一条只读回执的特例（核原角色、原凭据、原领取、同键同内容），并对范围收回、撤凭据、换凭据、诱饵、取代、重启逐一定义；不可见只需沿用 D6"还没结束"这一条，提交路径零例外。

**结果**：`GET /v1/roles/:id/trials/:run`（本人专用）返回四步各自是否通过及时间、所用凭据编号、从建试单到交结果的服务用时。角色页**只点亮实测通过的能力**：领取任务、查看任务、看不到没开放给它的任务、交结果；`task_list`、`kb_search`、`kb_get`、`task_create` 和"看不到别的项目"标"试单未覆盖"（跨项目要在真实使用里另有证据，知识权限也不在试单里）。试单只要求调用这四步，不要求每个工具都弹出一次许可。

**不混进正常看板和历史**：看板、本人缺省任务列表、其他身份的列表都在截页前排除试单；`raindown task list --trial` 只列试单。试单不计截止时间，不产生到期和失败提醒；角色在试单里提问时，收件箱照常收，条目带"试单"标记，重跑、删除角色和试单结束时一并关闭，重启后不复活。账本里如实保留。

不加会坏什么：不加标记，试单会混进看板；不自动结束，试单会永远停在等验收、留一条有效领取；观察不绑凭据，不同会话的步骤能拼成"通过"；结束事件若要求跨事件配对，重放按 1000 条分页读时校验会在页边界上出错。

### D14 接入向导与配置生成

**向导**（网页角色页，PRD §6.4）：① 起名、选类别、选项目、选能做什么、领取时长 → ② 预览：实际会列给它的工具清单（名字、说明，取自操作定义）、一份按它的范围生成的样例任务说明（用 D8 的同一个函数，样例不入账本，显示字节数）、它能看到的范围（项目、能力、"看不到别的项目的任务和知识"）→ ③ 签发凭据、选工具、复制配置 → ④ 跑试单：页面给出这一轮的主任务编号和一段可直接复制给工具的试单提示词（固定模板，含主任务编号）→ ⑤ 看结果、只点亮通过的能力、显示从建试单到交结果的服务用时。PRD §3 的"10 分钟内"指从干净的临时项目点"接入"到该工具在结果页首次四步通过的全过程，由第 13 节的真实工具验收对 Claude Code、Codex 分别从头计时（各自不超过十分钟，另列建试单到交结果的用时），按 `docs/agent-access.md` 的结构化输出取实际调用，不拿服务用时代替。向导入口是 `GET /ui/roles/new/start`，不与合法标识 `new` 的详情页冲突。预览不改任何状态；签发后刷新结果页不再签发。向导页写明 PRD §11.2 最后一段："同一台电脑、同一个系统用户下，本机程序读得到中枢的令牌文件和数据库。角色凭据挡得住误操作和被外部内容带偏的 agent，挡不住存心的本机程序。敏感的活请放进托管隔离。"

**配置生成**（`core/src/principals/agent-config.ts`，纯函数，网页、命令行 `raindown role config`、文档守卫共用）：输入工具（`claude` / `codex` / `agy`）、**工具清单**（由调用方先加载并校验角色文件，按 `ROLE_SESSION_TOOLS` 加上它开了的能力算出，网页、命令行、预览和文档生成都这样传入；纯函数自己不读文件）、服务名（缺省 `raindown`，必须匹配 `^[a-z][a-z0-9_]{0,15}$`，同一个工具里接多个角色时由使用者换名）、数据目录、凭据文件、Raindown 的启动命令（中枢按自己所在的安装目录给出 `bun` 与 `packages/cli/src/main.ts` 的绝对路径）、角色标识。输出照 `docs/agent-access.md` 的实测：

- **Claude Code**：项目根目录 `.mcp.json` 的片段（`type: stdio`，`args` 末尾 `mcp --role <标识>`，`env` 写 `RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE` 和两个空串 `RAINDOWN_LEASE_TOKEN_FILE`、`FLOW_LEASE_TOKEN_FILE`）；`.claude/settings.json` 的 `permissions.allow` 片段，逐个列 `mcp__<服务名>__<工具>`；以及无需改全局配置的试用命令 `claude -p --mcp-config <文件> --strict-mcp-config --allowedTools '<逐个列出>' -- '<提示词>'`（`--` 不能省）。
- **Codex**：`[mcp_servers.<服务名>]` 的 TOML 片段（`command`、`args`、`env` 写 `RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE`；每个工具一行 `tools.<工具>.approval_mode = "approve"`，不用 `default_tools_approval_mode`）；以及等价的不改配置的 `codex exec --ignore-user-config -c …` 命令。说明项目级 `.codex/config.toml` 要先信任项目，向导不默认走这条路。
- **Antigravity**：工作区 `.agents/mcp_config.json` 的片段（`env` 带两个空串）；说明第一次调用会逐个问是否允许，只允许这几个工具；说明 `agy -p` 受账号资格限制时可改用 ACP（见 `docs/agent-access.md`）。Antigravity 不是验收必过项（D19）。

角色会话本身已不读派工变量（D7），两个空串仍保留：它们挡住旧版本或别的条目继承来的派工凭据，代价为零。

配置生成的测试对三种工具逐项断言：Claude Code 的服务条目、环境变量、逐个工具的许可；Codex 的 `command`、`args`、`env`、每个工具的 `approval_mode`；Antigravity 的工作区路径与 `env`；并断言生成过程不写任何文件。

**只生成，不替使用者写**：向导和命令行只输出文字，不写 `.mcp.json`、`.claude/`、`.codex/`、`.agents/`、`~/.claude.json`、`~/.codex/config.toml`、`~/.gemini/` 的任何文件。凭据文件写在 Raindown 自己的数据目录里（D3）。

**文档一致**：`docs/agent-access.md` 的三份片段放在 `<!-- generated:role-config:<工具> -->` 与结束标记之间，守卫测试用占位输入调用生成函数逐字比较；不一致时报错写"改了配置生成就运行 `bun run docs:agent-config` 重新生成文档片段"。

### D15 网页

沿用上一变更 D14 的结构、样式与安全做法：每个路由自己查会话；每个 `POST` 先查同源、再查会话、再读表单；不写内联脚本和样式；动态文字走 JSX 转义并先 `redactSecrets`；成功 303 跳转，失败 422 重渲染并保留已填内容（敏感值不回写）。新增与改动：

| 路径 | 内容 |
|---|---|
| 页头 | 看板、需要我的、**角色** |
| `GET /ui/roles` | 角色列表（名字、类别、项目、有效凭据数、最近一次试单结果）；"新建角色" |
| `GET /ui/roles/new/start`、`POST /ui/roles` | 向导第 ① 步（向导不用 `/ui/roles/new`，标识 `new` 是合法角色，它的详情在 `/ui/roles/new`） |
| `GET /ui/roles/:id` | 角色详情：范围、预览（②）、凭据列表与签发、配置（③，`?tool=claude|codex|agy` 切换，纯链接）、试单与结果（④⑤）、§11.2 说明 |
| `POST /ui/roles/:id` | 改名字、项目、能力、领取时长 |
| `POST /ui/roles/:id/remove` | 删除角色（先折叠再确认；说明会撤销全部凭据、不会自动放回它手里的任务）；写登记表成功后才删文件；结果页删除、撤销最后一份凭据或缩小范围，按进行中、等回答或其他卡住、等验收、已到期等你安排、指给它的待领分列受影响的普通任务，空组不显示。前三组和到期组提供接管与转给，待领组提供改派。试单不混入。（试单按取代关闭，D13） |
| `POST /ui/roles/:id/credentials` | 签发。**唯一不按 303 跳转的成功响应**：直接返回一次性结果页（`Cache-Control: no-store`），显示凭据文件路径与默认折叠的明文；明文不进任何跳转地址。表单带一次性随机值，同一个值再次提交（刷新、后退重发）不重新签发，只显示"这份凭据已签发，明文不再显示"；离开页面后再也看不到明文，详情页和错误响应里都没有 |
| `POST /ui/roles/:id/credentials/:cid/revoke` | 撤销 |
| `POST /ui/roles/:id/trials` | 跑试单；`GET /ui/roles/:id/trials/:run` 看结果（不自动刷新，给"刷新"链接） |
| `GET /ui/tasks/:id` | 加：截止时间（与"已到期，等你安排"）、谁处理 / 谁交 / 谁签收三行与每份结果单的"谁交的"（D12）、换手区（D11：接管、转给某个能进这个项目的角色、放回待领、留言、停手确认、上一位最近调用时间、换手后被拒次数；表单带隐藏的 `seen_claim_id`，等验收时还带 `seen_submission_id`；勾选框只在需要停手确认时显示）；到期卡住时不显示回复框；重试区写明"它自己报了失败等于说已停手"的风险；取消区写明停手确认只管同一张任务。托管任务页的"角色与执行器"改为"执行配置与执行器" |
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
| `role_config` | `raindown role config <id> --tool claude|codex|agy [--service] --credential-file <路径>` | 无（先经 `GET /v1/roles/:id` 取已校验的角色，再交给纯渲染函数） | 是 | — |
| `role_trial_start` | `raindown role trial start <id>` | `POST /v1/roles/:id/trials` | 是 | `role.manage` |
| `role_trial_show` | `raindown role trial show <id> <run>` | `GET /v1/roles/:id/trials/:run` | 是 | — |
| `task_handoff` | `raindown task handoff <id> --mode takeover|reassign|release --seen-claim <编号|none> [--seen-submission <结果单编号>] [--to <角色>] [--note] [--confirm-stopped]` | `POST /v1/tasks/:id/handoff` | 是 | `delivery.handoff` |

命令名：`trial` 下用 `start`、`show` 两个子命令，避免角色标识与子命令同名时被解析错（D2 另禁止用子命令名作标识）；交付任务的命令是 `raindown task new`，托管是 `raindown task create --file`，文档示例分开写。

已有操作的变化：`task_create` 输入加 `assignee?`；`task_list` 加 `trial?`（本人用，只列试单）与 `mine?`（角色用：我能领的与我持有的）；`task_show` 的 `section` 对角色只认 `history`、`contract`；`task_claim` 对角色返回 `{ claim, claimed, brief }`。

### D17 事件、表、错误码

**事件**（新增与改动；校验都在 store 的事务内，一批里任何一条不合法整批回滚）：

| 事件 | 载荷 | 写入者 | 状态 | 投影 |
|---|---|---|---|---|
| `task.claimed`（改） | 必带本人或角色凭据（D9 的表），不接受空值或 `assigned_by`；只有 `task.handed_off` 转给角色产生的领取投影才是空凭据并记 `assigned_by: 'user'`；`due_at` 角色必填（试单为空）、本人为空 | 领取人 | `queued → running` | 新领取 |
| `task.submitted`（改） | 加**必填**的 `credential`（角色凭据快照 `{id, role_id, kind, delegate}`）与 `on_behalf_of`（本人提交时为 `{ kind: 'user' }` 与空）；类别与领取凭据一致（D12） | 领取人 | `running → verifying` | 结果单加两列；领取记暂停时刻 |
| `task.accepted`（改校验） | 不变；`self_confirmed` 按 D12 公式复核 | 负责人 | 不变 | — |
| `task.returned`、`task.unblocked`、`task.blocked`（改投影） | 不变 | 不变 | 不变 | 截止时间暂停与顺延 |
| `task.handed_off`（新） | 见 D11 | `user` | 按 `mode` 计算（下文） | 先结束旧领取、作废结果单，再新领取或回到待领，清卡住 |
| `task.claim_expired`（新） | `claim_id`、`due_at` | `hub` | `running → blocked(claim_expired)` | 结束领取 `expired` |
| `task.trial_observed`（新） | `run_id`、`step`、`claim_id` | `hub` | 不变 | 无 |
| `task.trial_finished`（新） | `run_id`、`part`、`passed`、`reason` | `hub` | 主任务 `verifying → done`（通过）或非终态 `→ cancelled`；诱饵 `queued → cancelled` | 结束领取 `trial_finished`；结果单 `trial_closed` |
| `task.created`（改校验） | 交付合同加 `assignee?`；落账模式另有 `trial?` | 建任务的身份 | 不变 | `tasks` 只新增 `assignee`、`trial_run`、`trial_part`，复用已有 `created_by`，取 `task.created.actor` |

**去向按事件内容计算**：现在 `core/src/ledger/events.ts` 每种事件只有一个固定去向，还单独拒绝 `verifying` 回到 `running`（退回除外）。改为每种事件给一个"由当前状态和载荷算出去向"的函数：`task.handed_off` 按 `mode`（`takeover`/`reassign` → `running`，含 `running → running`；`release` → `queued`）；`task.trial_finished` 按 `part`、`passed`（主任务通过 → `done`、否则 `cancelled`，只从非终态出发，不加 `failed → cancelled`；诱饵 → `cancelled`）。试单任务不能 `failed → queued`。交付任务不经签收进入 `done` 只有试单主任务的这一条路。`verifying → running` 允许退回与换手。七个状态不变；卡住原因加 `claim_expired`（只由 `task.claim_expired` 产生）。

**持有规则在应用之后核对**：现在 `store.ts` 在应用事件之前要求已有有效领取，会拒绝"待领或到期后直接转给某个角色"。改为同一事务里应用完这条事件之后核对：`running`、`verifying` 和非到期原因的 `blocked` 恰有一条有效领取；`queued`、`blocked(claim_expired)` 和终态没有。核对失败整批回滚，投影不变。

**列**：`task_claims` 加 `assigned_by`、`paused_at`，`credential_json` 允许为空（只在 `assigned_by = 'user'` 时），`end_reason` 加 `expired`、`handed_off`、`trial_finished`；`task_submissions` 加 `credential_json NOT NULL`、`on_behalf_of`，状态加 `trial_closed`（`void` 已有）；`tasks` 只新增 `assignee`、`trial_run`、`trial_part`，复用已有 `created_by`，取 `task.created.actor`；幂等键的唯一约束不改（角色的键带 `role:<标识>:` 前缀，D9）。空凭据的读取处包括 `hub/src/delivery/service.ts` 里读领取凭据的两处，和 store 的读任务、结果单回读一起改。旧账本处理见 D20。`ledger-property` 的生成器加入新事件，含试单。

**自由文本**：`task.handed_off.note` 登记进 `hub/src/ledger/scrub.ts` 的自由文本字段表和按码点计长度的表（2000）。

**新错误码**（前十一个带 HTTP 状态的错误登记进 `PROTOCOL_ERRORS`，`credential_missing` 是本地 failure，沿用本地错误常量的做法，不分配 HTTP 状态。说明表按适用端补齐）：`role_unavailable`(403)、`role_mismatch`(403)、`role_not_found`(404)、`role_exists`(409)、`invalid_role`(422，`details.problems` 逐条)、`role_kind_immutable`(409)、`role_not_authorized`(409)、`assigned_elsewhere`(409)、`not_handoffable`(409)、`stop_unconfirmed`(409)、`handoff_stale`(409)、`credential_missing`(failure，只在本地产生)。`claim_inactive` 沿用，`details.reason` 为结束原因。错误说明不回显请求里的键和值。

**提交顺序**（沿用上一变更 D5 与 `hub/src/delivery/service.ts` 的实际做法）：认身份（D4、D5）→ 看得到吗（D6）→ 取 `claim_id`、核领取归属（领取人是调用者；结束了的按原因 `claim_inactive`；**有效但已到期的在这一步判到期**）→ 解析与规范化结果单 → 结构合法后才按幂等键查已有提交 → 写入。

### D18 策略识别

`core/src/policy/actions.ts`：命令前缀 `raindown role add|edit|remove|credential|trial` → `role.manage`，`raindown task handoff` → `delivery.handoff`；`RAINDOWN_TOOL_ACTIONS` 加对应操作名；两个动作进入 `GUARDED_ACTIONS`。含义与主规格 policy-engine"不可自动放行的动作"一致：通配的 `auto` 规则放行不了，只有 scope 为具体项目或执行配置、action 精确写出的 `auto` 规则才能放行。这些操作都是本人专用、不生成工具，识别是给托管执行器的预检用的。动作在第一次出现对应命令的那一节就登记并保护：`role.manage` 在第 2 节（第一次加角色管理命令），`delivery.handoff` 在第 5 节；策略说明在 `core/src/policy/README.md` 同步。保留现有"精确规则可以自动放行"的约定，通配规则仍被拦。

### D19 演示环境、文档与验收范围

- `bun run demo init` 多建一个项目 `ws/demo-other`（已有目录补上），用来演示跨项目被拒。演示目录的 `config/hub.yaml` 已由 `demo init` 写入演示端口，角色会话按 D7 只从这里取中枢地址即可。
- `bun run demo env` 改为输出数据目录、端口、角色页地址和 `raindown mcp --role <标识>` 的形式；不再给 `--actor` 的启动命令。
- `docs/demo.md` 加"当场演示"一节。
- `docs/roles.md`（新）：写给使用者的角色、凭据、接入、换手、到期、试单；同名重建、两个工具要隔开就建两个角色、删除不放回任务、日志本期不给角色读、§11.2 的边界。
- `docs/delivery-tasks.md`：agent 经角色能做什么、不能做什么；删掉"现阶段只能由你本人"；换手的保证与不保证；重试与取消的范围。
- **两种叫法改全**：保留 `Principal` 与 `config/principals/`，把使用者看得到的旧"角色"（指托管执行参数的）全部改为"执行配置"，按含义逐处改，不按行数估：`docs/executors.md`、`docs/hub-auth.md`、`docs/supervisor.md`（字面出现 194、42、21 次）、`docs/briefs.md`、`docs/harness-setup.md`、`hub/src/ui/task-views.tsx`、`cli/src/commands/node.ts` 的帮助、`core/src/ops/delivery.ts` 与 `ops/tasks.ts` 的说明和错误文字。代码名（`config/roles/`、`Role`、托管合同的 `role` 字段）不改：它们出现在托管合同、节点输入、策略作用域、派工令牌身份、夹具和生成物里，单独改名应该是一次机械的全量改名并对比托管全流程，不和本变更混在一起。
- `docs/hub-auth.md` 的判定表加角色凭据与 `role:` 保留身份；"身份 × 接口"表与 tasks.md 第 4 节守卫的表一致。
- **真实工具验收的范围**：Claude Code 和 Codex 必须通过；Antigravity 能跑时按同一标准验，跑不通写明卡在哪，不卡验收。
- `docs/prd.md` §14 的表在归档时标"已完成"（协调者归档时做）。

### D20 合并顺序与旧账本

**一个变更，按顺序合并，不建长期集成分支**：在主分支上，能让角色凭据真正生效的入口——签发接口、`raindown role credential issue` 命令和角色页的签发按钮——排在可见范围（第 4 节）、交付服务（第 5 节）、试单（第 6 节）和收件箱（第 7 节）都合并之后（第 9B 节）。在那之前主分支上没有任何办法签发角色凭据；各节的测试用夹具直接往登记表写角色记录、构造 `Caller`。这样中途任何一次合并的主分支都是安全的：认证认得出角色记录，但没人能得到这样的凭据。每节合并时 `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 都要过；新增的本人专用接口和调用它的操作、命令放在同一节注册（`cli/test/user-only-guard.test.ts` 要求每个本人接口都有操作实际调用），不留主动抛错的导出和跳过的占位测试。

**旧账本**：本变更改了领取、结果单和建任务键的表结构，又不做迁移。现在的旧库检查只认更早的 `raindown.db`、`flow.db`，上一版的 `ledger.db` 能直接打开，建表语句不会替换已有列的约束。做法：账本文件改名为 `state/ledger-v2.db`，`ledger.db` 及其附属文件加入 `core/src/ledger/compat.ts` 的旧账本名单——只按文件名判断、永远不打开，原文件不动；中枢启动、`raindown doctor` 和 `bun run demo start` 遇到它都拒绝并提示"这是上一版的账本，请另建一个数据目录"。文件名实际在 `core/src/home.ts` 生成（两处），`hub/src/server/run.ts` 使用这个路径，`hub/src/server/start.ts` 只做旧库检查——改名改在 `home.ts`。一起更新的测试和文档：`core/test/doctor.test.ts`、`core/test/isolation-probe.test.ts`、`node/test/isolation-probe.test.ts`、`hub/test/legacy-ledger.test.ts`、`docs/daemon.md`、`docs/executors.md`；普通临时单库夹具可以继续取任意名，但隔离探测要探新文件，不能只探废弃文件。备份与恢复的目标路径同步改为 `ledger-v2.db`；旧版的备份只能用旧版本还原，把旧库改名不能让格式兼容。

不加会坏什么：第 2 节先开放凭据、第 4、5 节还没过滤时，主分支上的角色能读到所有任务；上一版的账本被新代码打开，会带着旧约束运行到第一次写入才出错。

## Risks / Trade-offs

- **角色文件每次认证都现读** → 一次小文件读取的开销换"改了立即生效"。
- **凭据明文落在数据目录的文件里** → 与 `state/hub.token` 同一风险等级；文件 0600、目录 0700，撤销即删；向导页写明不要给 agent 读数据目录的权限。
- **到期判定依赖中枢在运行** → 中枢停机期间到期的领取，重启后第一次扫描即转给人。
- **停手确认靠使用者自述** → 中枢核实不了；页面给出最近调用时间和换手后被拒次数作参考，建议不确定时先撤销凭据。角色报失败按"已停手"处理，风险写在页面上。
- **同名重建是同一个身份** → 新凭据能接着交这个标识名下没结束的领取；删除时页面列出这些任务，要换人就先换手。
- **试单在读请求里写账本** → 只在持有主任务的凭据读主任务和诱饵时，每步至多一条。
- **唤醒令牌的列表和事件流收窄到它自己的项目** → `hub/test/context-reads.test.ts` 里跨项目带 `pr` 原断言 404，改为空列表；主管按本项目和 `pr` 看任务的用例保留。
- **日志本期不给角色** → 角色读不到日志里本项目的段落；留给 add-reviewed-knowledge。
- **改动面大** → 按 D20 的顺序分节合并。

## Open Questions

无。会改变规格或拆分的问题都已在上面定下；文案细节留给之后的文案审校。
