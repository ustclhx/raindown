# Design

## Context

本变更接在 `add-bot-access`（归档于 `openspec/changes/archive/2026-12-22-add-bot-access/`，下称"上一步"）和 `add-role-claims`（下称"前一步"）后面。前两步的这些决定是起点和约束，不重做：角色文件现读（前一步 D2）、角色凭据只有一个签发入口与每次调用按登记表重核（D3、D4）、`Caller` 的三类判定（D5）、看不到与不存在相同（D6）、8 KB 任务说明（D8）、工具名和说明写死在代码里（D7）、网络入口每次调用经 `/v1` 重走（上一步 D2）、守卫表是共享数据（上一步 1A 交接）、"先读文件再写"的写事务入口 `withTaskSnapshot`（上一步 1C、3B 交接）、只有使用者本人的动作才叫醒 bot（上一步 D8，本变更为自动化任务放宽一处）、中枢替人发请求的约束（上一步 D10）。

现状（路径相对 `packages/`；"旧方向"指 v0.7 主管与托管那一套）：

| 现有的东西 | 现在做什么 | 本变更怎么处理 |
|---|---|---|
| `hub/src/scheduler/index.ts`（croner + `HubClock`） | ① 读 `config/schedules.yaml` 到点写 `schedule.fired`（只有主管巡检消费）；② 内部规则 `setInternalRules('<命名空间>:')`，现有 `inbox:`、`questions:`、`decisions:` | 在 ② 上加 `probe:`、`auto:`、`report:`、`data:`（D1）；① 不动 |
| `hub/src/delivery/expiry.ts` 的 30 秒清扫（经 `scheduling/every.ts`） | 领取到期、没人来领 | 同一个清扫里加一步同步的"配置核对"（D8），明确改这个文件 |
| `hub/src/server/maintenance.ts` | 每天 `VACUUM INTO` 备份账本库；外部心跳 | 不改：采样在另一个文件里（D5），天然不进备份 |
| `core/src/search/index-db.ts` | 搜索索引，单独的 `state/index.db`，可丢弃重建 | 采样照这个先例放单独的 `state/observations.db`（D5） |
| `core/src/proposals/`、`kb_propose` | 知识条目修改提案（`state/proposals/*.json`） | 不动；下一个变更迁到本变更的建议结构上 |
| `core/src/ops/supervisor.ts` 的 `task_propose` | 主管专用提案，接受后建托管任务 | 只改工具名为 `supervisor_task_propose`（D1） |
| `hub/src/inbox/pusher.ts` 的 `buildDigest` | 每天在摘要时间生成 `dig.<日期>`，即使全是 0 | 换成日报（D16） |
| 知识库条目类型 `data-source` | 一段资源说明，不收不探 | 不用不改；下一个变更随知识库重排处理 |
| 交付约定检查器 `deliverables/checkers.ts` | 必填字段、人工确认，同步出结果 | 加"中枢取证"（D22），结果异步、单独记事件 |
| 试单自动结束 `task.trial_finished` | 唯一不经签收结束的交付任务 | 不动；审查任务照它的记法自动结束（D15） |
| 角色 `kind` | 建角色时定死，签发凭据时记下，不一致 `role_unavailable`（`hub/src/principals/service.ts`） | `reads_external` 照同样做法（D11） |

## Goals / Non-Goals

**Goals**
- 数据能从三条路进来（外部系统、角色、人），中枢能按登记地址探测；来源由登记决定，伪造不了；数据到期就没了，账本和知识库里没有原文。
- 写死的判定加参数、三句话加限额的自动化；正常的一天零任务、零提醒；一个故障一张任务，跨重启也是。
- "能读外部内容的身份只能读、记录、建议"落成首次签发凭据起固定的属性和每次动作的裁决；外部来的自由文字对不合格的调用方一律换成固定提示。
- 角色只能提建议，人批的是当时看到的那件事；中枢自己取证，交付方说的不算数。
- 下一个变更能直接用建议、来源标记、权限三处，只在联合类型里加成员。

**Non-Goals**
- 挡住拿到了接入密钥或角色凭据的存心攻击者（凭据就是那份权限）。
- 保证 agent 在自己机器上真的只读（PRD §11.2）：只读是"谁能领、领了能做什么"的裁决。
- 判断"对方挂了"还是"路上断了"，也不推算"中枢停过"（D7、D16 只陈述有没有数据）。

## Decisions

### D1 现有定时、提案、巡检代码怎么处理

**一套定时**：使用者能配置的定时（数据源探测间隔、角色文件里的定时规则）和本变更的内部定时全部注册成现有调度器的内部规则：

| 命名空间 | 规则 | 停机错过 |
|---|---|---|
| `probe:<数据源>` | 按 `every_minutes` | 不补（下一次照常） |
| `auto:<角色>:<规则>` | 每条定时规则一条 | 不补（D9） |
| `report:daily` | 在 `config/inbox.yaml` 的 `digest_time`（缺省 08:30），**取代** `inbox:digest` | 补最近一次；日报日期按**计划时刻**的前一天算（D16） |
| `data:purge` | 每小时第 7 分钟，零删除也截断 | 不补；启动时另清一次（D5） |

不另写定时器。现有 `inbox:`、`questions:`、`decisions:` 照旧（测试只断言本变更的四个命名空间各自登记和真实触发，不断言全局清单）。`config/schedules.yaml` 与 `schedule.fired` 不动、不扩展；它的载荷是开放的，删除主管时要先确认没有别的使用者，本变更不做。

**主管旧提案工具**：只把工具名改成 `supervisor_task_propose`。历史事件里的动作值（`supervisor.observed_action.action` 的 `task_propose` 枚举）、统计键、事件 `task_proposal.*`、收件箱来源 `task_proposal` 都不动，旧账本照常重放。MCP 会话按**会话种类**过滤工具（`mcp/src/server.ts`）：主管会话有 `supervisor_task_propose`、没有新的 `task_propose`；角色会话只按能力列出新的 `task_propose`；`core/src/ops/binding.ts` 的能力与操作在同一节（第 6 节）启用，之前不开放这项能力。`hub/src/ledger/tasks.ts` 里提示主管用 `task_propose` 的文字一并改。

**巡检**：主管巡检不动。**每日摘要**：替换为日报（D16），原摘要各段内容并入日报"其他"一节。

**向外的请求**：中枢现有两类向外请求是地址叫醒和外部心跳；本变更加固定目标探测，与地址叫醒共用传输函数（D6），心跳不碰。

### D2 数据源：`config/sources/<标识>.yaml`

```yaml
name: 官网健康检查          # 1–40 字
workspace: ws/demo          # 归哪个项目；登记后官方入口不能改
origin: internal            # internal | external；登记后官方入口不能改
retention_days: 7           # 2–90，缺省 7
max_samples: 10000          # 100–100000，缺省 10000；探测类不能小于两天的探测次数
# 推送类：writers（0–16 个能 data_put 的角色）、expect_every_minutes（1–1440，可选）
probe:                      # 可选，只能用于 internal；与 writers、expect_every_minutes 互斥
  url: https://example.com/healthz
  every_minutes: 5          # 1,2,3,4,5,6,10,12,15,20,30,60,120,180,240,360,720,1440
  authorization: secret://ops/health   # 可选，规则同叫醒
  expect_status: [200]      # 可选，缺省 200–299
  expect_text: ok           # 可选，1–200 字，只在响应前 64 KiB 里找
```

- 标识 2–32 个小写字母、数字、连字符，字母开头，不能是命令行子命令名。文件严格、按渲染后完整字节数核对 16 KiB。只有使用者本人能改（网页、`raindown source add|edit|remove`、本人专用接口、手改文件），写法照 `principals/write.ts`（`core/src/sources/write.ts`）。
- **身份快照，不加编号**：`workspace`、`origin` 登记后官方入口拒绝修改（`invalid_data_source`，说明"要换项目或来源，请新登记一个数据源"）。每条采样写入时存下 `workspace`、`origin`、`expires_at`；接入密钥签发时存下数据源标识、`workspace`、`origin`。之后收数据、查数据、判定、日报都拿快照和当前文件比：**不一致的采样当作不存在，不一致的密钥拒绝**。所以手改来源或项目、删掉后改项目同名重建，旧数据和旧密钥自动作废；同名、同项目、同来源重建算同一个数据源的延续，这是有意的（信任边界没变）。在途请求的比较只看出发与返回两个时刻：A→B→A 最终相同按没变处理，不承诺检出中途的手改。快照比较函数 `sameSourceIdentity` 在 1A。
- **跨文件检查**（官方写入时）：项目存在；写入者存在、能进项目、开了 `data_put`；外部数据源的写入者都能读外部内容、内部的都不能（P6、P7）；被规则引用时不能删（`source_in_use`）；探测类 `max_samples ≥ 2 × 1440 / every_minutes`。手改的文件在使用时现查，不满足就当这个数据源配置不当（不收、不探、规则记 `misconfigured`）。
- **删除**：先撤销全部接入密钥，再删文件；已存采样按保留期自然清掉（页面写明"已经存下的数据不会马上删除，每条在收到满 N 天后自动清掉"）。
- **为什么不用知识库 `data-source` 条目**：数据源决定权限，必须是本人才能改、每次现读；知识库条目能被 agent 提议修改且下一步要重排。网页和文档里"数据源"只指 `config/sources/`。

不加会坏什么：没有登记，"来源只由登记决定""只读登记过的地址""谁能写"无从判断；没有快照，改来源或同名重建会让旧外部数据变成内部的。

### D3 收数据口：`POST /v1/data/:source`

| 调用方 | 条件 | 写入者 |
|---|---|---|
| 使用者本人（未降级令牌、网页上传） | 数据源存在、不是探测类 | `user` |
| 角色凭据 | 开了 `data_put`、在 `writers` 里、能进项目、P6/P7 | `role:<标识>` |
| 接入密钥 | 密钥快照与路径和当前文件一致、不是探测类 | `key:<编号>` |
| 降级、绑定、节点、唤醒、派工 | — | 403（D17） |

先判可见：角色看不到的数据源（项目不在范围、既无查询权又不在写入名单、或外部而角色不能读外部内容）返回与不存在相同的 404；看得到但不能写 403 `source_not_writable`。请求开始时记下写入者与数据源快照，**读完请求体之后再核一次**：凭据仍有效、写入者种类与资格不变、数据源快照与开始时相同、角色仍在项目里（慢请求途中撤销、删源、改来源、移出项目都拒绝），照 `hub/src/delivery/routes.ts` 的做法；被拒时采样和账本都不变。

**请求体**（JSON，≤256 KiB，超限 413 `body_too_large`）：`{ samples: Sample[] }`，1–100 条，严格；`Sample = { subject?(1–64 个 [A-Za-z0-9._:/-]), observed_at?(ISO，早于 7 天或晚于 5 分钟拒绝，缺省收到时间), status?('ok'|'fail'), value?(有限数), fields?(≤16 键，键 [a-z0-9_]{1,32}，值数/布尔/≤256 字), text?(≤4096 字节) }`，后四项至少一个。错误说明只给固定字段名和位置，动态的 `fields` 键和任何值都不回显。

**来源不能伪造**：① 模式里没有表示来源的字段，夹带 `origin` 等未知键整批 400、零写入；② 不读任何自定义请求头；③ 来源只由写入时的数据源文件决定并存进快照；④ 密钥只能写它快照里的那一个数据源。整批原子；不去重（重发就是两次观测）。

**写入后**：在同一段同步代码里判定（D10）；角色写入的采样不触发任何规则（一跳）。采样已入库而账本写失败时，返回 200 和 `judged: false`，说明"数据已收下，判定没有完成"，中枢日志记一条；不报整批没收下（否则重发会重复计次）。

**命令行与网页**：`raindown data put <源> --file <JSON Lines>` 或 `--status fail --text …`；网页数据源页"上传"；角色用 `data_put`。外部机器按 `docs/private-network.md` 只转发 `/v1/data/<标识>`；不写任何平台的格式转换。

### D4 接入密钥

**为什么不用角色凭据**：外部系统保管的密钥更容易泄露；角色凭据泄露是整个项目的任务，接入密钥泄露最多往一个数据源推数据。

- **登记表记录三种互斥**：普通令牌、角色凭据（`role`）、接入密钥（`source{ id, workspace, origin }`）；身份前缀与种类双向一致（`key:<编号>` 只能是接入密钥，接入密钥只能是 `key:` 身份），普通令牌不许用 `key:` 身份或 `fhk_` 明文前缀；已有普通身份与新前缀冲突的记录在启动校验里报出（`core/src/ledger/protocol.ts` 的身份模式一并改）。`hub/src/server/tokens.ts` 里专认角色凭据的四处——记录校验、启动清理孤立明文文件、撤销时删文件、认证返回——都改成按种类处理，否则重启会删掉仍有效的接入密钥文件。撤销、删源、列出、写盘失败共用现有那条写入队列。明文前缀 `fhk_` 加进高置信遮蔽规则；明文另存 `state/credentials/<编号>.token`（0600）。
- **签发入口只有一个**：`POST /v1/sources/:id/keys`（本人专用；命令行和网页都调它）；撤销 `POST /v1/source-keys/:key/revoke`。
- **认证**：`hub/src/server/auth.ts` 认出 `key` 身份后保留现有身份头、预期角色头与"唯一路由模板"判定，只放行 `data-put`，路径标识必须等于快照里的数据源；其他需认证接口 403 `forbidden`，公开健康检查照常 200。只从 `Authorization: Bearer` 读取。

### D5 数据区：单独的 `state/observations.db`

**放哪里**：和搜索索引 `state/index.db` 一样，单独一个可以随时丢弃的 SQLite 文件，经 `openDatabase` 打开。PRD §3 的"一个 SQLite 文件"准确说是：**账本一个数据库文件；搜索索引和临时数据各一个可以随时丢弃的文件**（本变更改 `docs/prd.md` 这一句）。

**库标识**：每次新建这个文件时生成一个随机库标识存在 `meta` 表里。账本里的采样引用、查询游标、翻转边界一律写（库标识，行号）；库标识与当前不同时，引用显示"原始数据不可用"，游标返回 400 `invalid_arguments` 要求从头查。**只有**文件不存在，或 SQLite 报 `SQLITE_CORRUPT`/`SQLITE_NOTADB` 时才新建：损坏的旧文件连同 `-wal`、`-shm` 直接删掉（临时数据，不保留），日志写一条"采样文件损坏，已换成空库"；忙、无权限、磁盘满照常报错，不重建。新建后各数据源显示"暂无数据"，账本不受影响。

```sql
meta(library_id TEXT, created_at INTEGER)                              -- 建库时生成一次
samples(id INTEGER PRIMARY KEY AUTOINCREMENT,      -- 本库内编号不复用
        source TEXT, workspace TEXT, origin TEXT,  -- 写入时的身份快照
        subject TEXT, subject_key TEXT,            -- 原文与摘要（D12）
        received_at INTEGER, observed_at INTEGER, expires_at INTEGER,
        status TEXT, value REAL, fields TEXT, text TEXT,
        writer TEXT, probe TEXT /* 结果码、状态码、用时、是否命中、读了多少字节、计划/手动、间隔 */)
INDEX (source, subject_key, id); INDEX (source, id); INDEX (expires_at)
```

**怎么清**：
1. **读时过滤**：所有读取带 `expires_at > now` 和身份快照一致的条件，过期未清的行读不到。
2. **定时清**：`data:purge` 每小时第 7 分钟删 `expires_at <= now` 的行并按当前配置清理超量行；写入时在采样事务内按同一源、项目、来源删超出 `max_samples` 的最早行；**启动时在开始监听之前**清一次。
3. **清干净**：这个连接一直开着 `PRAGMA secure_delete=ON`；每次清除（零删除也一样）执行 `wal_checkpoint(TRUNCATE)` 并**检查返回行**，返回忙就等下一小时，不另做重试。维护期间这个连接的忙等设为短值（100 毫秒），长读者占着时不拖住签收等其他请求。"读不到"是立即的，"磁盘上没了"在下一次截断成功时。
4. **备份**：备份代码不动；采样不在账本文件里，备份天然没有；恢复到空目录时数据区为空。

**判定与写账本在一段同步代码里**：收到一批 → 写采样（数据区一个事务）→ 逐对象判定（D10）→ 写账本事件（账本一个事务），中间没有 `await`，中枢是单线程，所以两批不会交错。**丢一次判定可以接受**：两个文件之间崩溃、账本写失败、或当天停止写入后，只在该对象下一次有采样时再判，不扫其他对象、不加补偿。

**不进账本和知识库**：账本里只有数据源、对象摘要、判定、计数、时间和采样编号，不含 `subject` 原文、`value`、`fields`、`text`；采样不写 `brain/`、`raw/`、日志。

不加会坏什么：放进账本就删不掉；放进账本同一个文件，清除和覆写要占账本的写入，备份还要另做剔除。

### D6 固定地址读取器

实现放 `hub/src/probe/`，与地址叫醒共用传输函数（直连 `node:http`/`node:https` 加新建 `Agent`、URL 只解析一次、鉴权取值）。调用者三个：计划探测、本人"再探一次"、交付取证（D22），做法相同。**出发时固定**数据源快照与判据摘要（地址、期望状态与文字），返回时与当前文件再比：普通探测不一致就丢弃结果（不写采样），取证记 unknown `source_changed`。

| 约束 | 读取器 | 为什么 |
|---|---|---|
| 地址 | 只读数据源文件 `probe.url`；没有任何接口、工具、约定、采样能指定地址 | PRD §11.1 |
| 本机与内网 | 允许 | 本人登记；自家服务常在本机 |
| 代理 | 忽略代理环境变量 | 同叫醒 |
| 鉴权 | 可选 `secret://`，只有 https 或数字回环能带；取不到记 `unknown/secret_missing` | 本机原因不算对方出错 |
| 请求 | `GET`，无请求体；只带 `User-Agent`、`Accept`、`Accept-Encoding: identity`、可选 `Authorization` | 只读 |
| 跳转 | 不跟随；3xx 不在期望里就是 `http_<码>`（如 `http_302`） | 跟随会读到没登记的地址 |
| 响应体 | 只在登记了 `expect_text` 时读，最多 64 KiB，边读边计数、到上限停读断开；不解压（对方压缩记 `encoding_unsupported`）；只做"是否包含"；内容不存、不记日志 | 有界、防压缩炸弹 |
| 超时 | 10 秒总计 | 读体也有界 |
| 重试 | 不重试 | 下一次计划探测就是重试 |
| 停机 | 取消在途请求，不写结果 | 半截结果会被当成失败 |

**结果分类**：`ok`；fail 类（`http_<码>`、`text_missing`、`encoding_unsupported`、`timeout`、`refused`、`dns_not_found`、`tls_error`、`reset`、`unreachable`）；unknown 类（`secret_missing`、`local_network`）。`local_network` 对应的系统错误码在**隔离环境**里采集（容器或虚拟机断网，不断开开发机），再注入同样的错误验证分类。

**再探一次**：`POST /v1/sources/:id/probe`（本人专用；网页按钮、`raindown source probe`），立即探一次、写一条标"手动"的采样、照常判定，返回结果码与用时；命令行为它单独设 15 秒客户端超时（默认 5 秒不够）。没有探测设置 409 `probe_not_configured`。

### D7 监测状态

`sourceStatus(采样, 数据源, 现在)`，网页、命令行共用：

| 状态 | 条件 |
|---|---|
| 暂无数据 | 有效期内没有一致快照的采样 |
| 监测中断 | 探测类：最近一条早于 `2.5 × every_minutes`，或最近一条是 unknown；推送类登记了 `expect_every_minutes`：最近一条早于它的 2.5 倍 |
| 失败中 | 某个对象最近一条是 fail |
| 正常 | 其他 |

显示"监测中断"时只写事实："自 <时间> 起没收到新数据"；只有最近一条采样自己带了本机原因（`secret_missing`、`local_network`）才写原因。不推算"中枢停过"。中断不算对方出错：判定只看 ok/fail，unknown 和时间缺口让连续计数从头数；中断不写越线、不开任务。

### D8 配置核对

中枢在启动时、官方入口写数据源或角色之后、以及 `delivery/expiry.ts` 现有 30 秒清扫里，**同步**读全部数据源文件与角色文件、算出 `probe:` 与 `auto:` 两组规则，和上次不同才 `setInternalRules`。读取是同步的，不会有"慢的旧读覆盖新的"问题。不用目录修改时间做缓存（原地改写看不出来），不加文件监听；文档写"手改最迟约半分钟生效"。

### D9 自动化规则：写在角色文件里的三句话

```yaml
automation:                      # 只有 kind: automated 能写；最多 8 条
  - id: site-down
    when: { on: data, source: site-health }
    if: { check: consecutive_failures, n: 3 }
    then: { open: triage, goal: "官网健康检查连续失败。请读最近的采样，判断原因并提出修法。" }
    per_day: 3                   # 1–20，缺省 3
```

| `when` | `if` | `then.open` | 项目 | 上下文与占位 |
|---|---|---|---|---|
| `{ on: data, source }` | `consecutive_failures{ n: 1–100, subject? }` 或 `threshold{ field: value\|fields.<键>, op: gt\|gte\|lt\|lte, value: 有限数, n: 1–100, subject? }` | `triage` | 数据源的项目 | `source:<标识>`；占位 `{source}` |
| `{ on: delivered }` | `deliverable_is{ names: 1–8 }` | `review` | 原任务的项目 | `task:<编号>`；占位 `{task}` |
| `{ on: schedule, workspace, every_minutes ∈ {60,120,180,240,360,720,1440} \| daily_at \| weekly }` | `always` | `task` | **必须写** `workspace`，主人能进 | 空；无占位 |

- **目标** `goal` 1–1000 字节，只认上表的占位，**不认 `{subject}`**（对象名只出现在任务说明的数据部分，D12）。规则自己的上限：按占位最长展开（标识 ≤32、任务编号定长）后不超过 4000 字节，保存时检查；建单时合同照现有字符串长度规则再验。可选 `deliverable`，缺省分诊 `triage`、审查 `review`、定时 `general`；缺失的约定在写规则时统一报 `invalid_role`，指出 `deliverable` 字段并写"用 `raindown init` 补齐或自己写一份"。
- **判定是登记表**（`core/src/automation/checks.ts`）：纯函数返回三态 `crossed | recovered | hold`。输入窗口：同一数据源、快照一致、同一对象（写了 `subject` 的只看它）、能触发规则的写入者（读取器、接入密钥、本人；不含角色）、在上一次翻转边界之后（比较（收到时间，库标识，行号），同毫秒按行号；库标识不同的边界视为没有）、且 `observed_at` 不早于上一次翻转的观测时间。顺序固定：**先在 unknown 和时间缺口处截断，再去掉缺所需字段的**（`consecutive_failures` 缺 status、`threshold` 取不到有限数值），**最后取最近 n 条**。最近 n 条全部越线 → crossed（当前正常时）；全部不越线 → recovered（当前越线时）；其余（含不足 n 条）hold。
- **不可能凑齐的条件**：探测类在保存规则时拒绝 `n × every_minutes > retention_days × 1440` 或 `n > max_samples`；推送类写进文档。
- **限额**：`per_day` 按中枢本地日期、按规则标识计当天自动开的任务；同类同时只开一张（分组键，D10）；只触发一跳（自动化开的任务的事件、角色写的采样都不触发）；不响应自己的产物（主人自己交的结果单、自己建的任务）。
- **谁能配**：只有本人。写入时拒绝：非 automated、写了规则却有动手类能力、引用的数据源不存在或不在主人的项目、外部数据源而主人不能读外部内容、条件不可能凑齐、审查用的约定带中枢取证、渲染后超过 16 KiB（说明写实际字节数和怎么缩短）。手改的文件在触发时现查，不满足就不开任务，记 `misconfigured`（D10）。
- **命令行与网页**：`raindown role edit <标识> --automation-file <yaml>`（整组替换）、`--automation-clear`；角色页一条规则一张卡片。

### D10 越线、恢复与故障去重

**状态键**：（主人，规则标识，条件摘要，对象摘要）。**条件摘要** = sha256(`when`、`if`、数据源标识与它的 `workspace`、`origin`) 的前 16 位：规则改了条件、数据源或项目，**状态按新条件重新开始，窗口仍可用没过期的采样**（下一批到达时按新条件看窗口，不加窗口下界字段）。改回旧条件时沿用旧条件最后的状态——接受的后果。对象摘要见 D12。状态只由账本事件决定，投影 `monitor_states`（键、状态、最后翻转的 seq、边界（收到时间，库标识，行号）、观测时间）。

**分组键**：分诊 `triage:<角色>:<规则>:<条件摘要>`，定时 `task:<角色>:<规则>:<项目>`，审查 `review:<角色>:<规则>:<原任务>:<提交编号>`。每日上限仍按规则标识算。

**一批里逐对象判定**：按对象在本批首次出现的顺序逐个判定，每判一个就更新本批内存里的分组占用、当日开单数、当日翻转余额，再判下一个；全部判完一次写入。已有未结束分组先于开单额度（附加观察不占开单额度，但占一次翻转余额）。翻转边界及观测时间取本次实际参与判定的最后一条采样，库变更只使接收位置失效，状态及上次观测时间仍按账本。

**写什么**（一个账本事务）：

| 情况 | 事件 |
|---|---|
| crossed，分组里没有没结束的任务，当天没到上限 | `task.created`（只读、`automation`、`wake_plan`、来源标记）→ `observation.crossed{ outcome: opened, task }` |
| crossed，分组里已有没结束的任务 | `observation.crossed{ outcome: attached, task }` → `task.observed{ kind: crossed }` |
| crossed，但到了上限或配置不当 | **不写越线，状态仍是正常**；这条规则当天每种原因第一次时写 `automation.fired{ trigger: data, outcome: limit_reached \| misconfigured }` |
| recovered | `observation.recovered{ crossed_seq }`；分组里有没结束的任务时加 `task.observed{ kind: recovered }` |

没开成不算越线，之后该对象下一批采样照常判定。**受阻的收件箱条目每规则每天一个**：编号 `auto.<角色>.<规则>.<日期>`，第一次用 `inbox.item_created`，同一天出现另一种原因（上限、配置不当、翻转太多）只在条目仍开放时用 `inbox.item_updated` 合并标题与正文，已关闭只记原因事件，不更新、不新建，所以不会因重号回滚判定。

**"同一个故障"**：越线到恢复之间的失败只是采样，不写账本——100 次失败 1 张任务、1 条越线事件（另有建单等事件）。恢复**不关任务**，只加一条"已恢复"观察。复发时那张任务没结束就加观察，结束了就开新的。

**失败任务的重试**：`failed` 是终态，复发会开新任务；重试一张自动化任务时，在写事务里查同一分组有没有没结束的任务，有就 409 `group_busy`，说明"这个故障已经有一张进行中的任务 <编号>"。

**抖动的上限**：恢复和越线用同一个 n；每条规则每天最多写 50 次翻转（所有对象合计），第 51 次起当天**只停止写入**，写一条 `automation.fired{ trigger: data, outcome: observation_limit }`。状态不另行冻结——账本里仍是最后写下的样子；次日起各对象在自己下一次有采样时照常判定。接受的后果：仍处于越线、窗口也仍越线的，算同一次故障，不重开。数据触发的事件每条规则每天最多 50 次翻转（每次另有至多 1 条附加观察）+ 3 条 `automation.fired` + 开任务的几条；正常的一天 0 条。

**一批里先坏后好**：只按整批写完后的窗口判一次，按收到的先后排序。

**事件里存什么**：见 D17 载荷表；`n` ≤ 100。

### D11 权限：能力分类、能读外部内容的身份、只读任务（★ 与下一个变更共用）

**能力分类**（`core/src/principals/types.ts`，写死）：`task_create` 动手；`task_propose` 建议；`data_put` 记录；`data_query` 读；下一个变更加 `kb_propose`（建议）。普通角色仍只有六个工具，另开的按能力列出。

**能读外部内容从第一次签发凭据起固定**：和 `kind` 用同一套机制、同一个判断入口（`hub/src/principals/service.ts` 的证据函数）：证据 = 登记表里这个角色的签发记录（含已撤销）?? 账本里领取与结果单的凭据快照；缺字段按 `false`。新增角色、修改角色、签发凭据、认证、`doctor`、自动化执行都走它：文件值与证据不一致时，官方入口 `invalid_role`，凭据调用 `role_unavailable`，自动化记 `misconfigured`。首次签发前手改角色文件不算违规（那时还没有任何身份接触过数据）。所以手改后重签、删后同名重建（撤销记录和账本证据还在）、旧领取续交都过不去；旧库升级后缺字段一律按 `false`。登记表的角色记录与领取、结果单的凭据快照加可选 `reads_external`（1B）。要换就新建一个不同标识的角色。

| 编号 | 规则 | 在哪裁决 | 被拒时 |
|---|---|---|---|
| P1 | `reads_external` 的角色不能有动手类能力；`reads_external` 与证据一致 | 角色文件模式与证据函数 | `invalid_role`；手改后 `role_unavailable` |
| P2 | 只读任务只能由本人或没有动手类能力的角色领 | 领取及之后每次动作 | 403 `readonly_task` |
| P3 | 能读外部内容的角色只能领只读任务；试单主任务和诱饵除外 | 同上 | 403 `external_reader_limit` |
| P4 | 带来源标记的任务只能由本人或能读外部内容的角色领 | 同上 | 403 `external_task` |
| P5 | 外部数据源只有能读外部内容的角色能查、能看到 | `data_query`、列数据源 | 404 `not_found` |
| P6 | 外部数据源的写入者必须能读外部内容 | 数据源写入、收数据 | `invalid_data_source`；收数据时不可见 404 |
| P7 | 能读外部内容的角色不能写内部数据源 | 同上 | `invalid_data_source`；可见不能写 403 `source_not_writable` |
| P8 | 写了规则的角色不能有动手类能力；规则会开带外部内容的任务时，主人必须能读外部内容 | 角色文件模式；触发时现查 | `invalid_role`；`misconfigured` |
| P9 | 审查任务不能由被审结果单的交单人持有 | 领取及之后每次动作 | 403 `review_conflict` |

**一个判定函数，每次都核**：`permits(角色文件, 任务)` 在首次领取、重复领取、代交、提问、报卡住、报失败、交结果、`data_put` 时都调用（能力 `can` 仍可改，所以领了之后再加动手能力也会被挡）。先判任务可见，再按 P4 → P3 → P2 → P9 取第一个错误码（P2 与 P3 不会同时失败）。不合格时动作不写账本；本人可以接管或改派，任务页对本人显示"当前角色已不能继续处理这张任务，请在下方接管或转给别的角色。"。

**指派时就检查**：建任务的"指给谁"、重试（原指派）、批准建议的执行人、换手转给，用同一个 `checkAssignee`，不等到领取才失败。放回待领不改指派、不检查，任务页给本人显示"原指派的角色现在领不了"和改派入口。

**本人能手建只读任务**：建任务可选 `readonly`（只有本人）。角色会话的 `task_create` 工具输入模式由操作模式**去掉本人专用字段**生成（工具里没有 `readonly`）；直接调接口带它 403 `user_only`。

**密钥**：Raindown 不给角色任何密钥。叫醒用的 `authorization` 由中枢拿去调用对方地址，不交给角色，所以能读外部内容的角色可以登记它；测试证明会话、任务说明、任何接口返回里都找不到密钥值和引用名。以后任何把密钥交给角色的能力都归动手类。

**生效顺序**：`reads_external: true` 的文件模式接受放在第 5 节，与 P2–P4、P9 和出口（D12）同节（1A 只定义类型）；第 2 节的 `data_put`、`data_query` 那时只有内部数据源可读写。

### D12 来源标记与外部内容的出口（★ 与下一个变更共用）

**结构**（`core/src/provenance/`）：`provenance?: { external: true, via: [source|task|role|suggestion|more]（≤8）}`，下一个变更加 `kb`。只由中枢在写事件时计算，所有外部请求都不接受。

**谁带标记**（`deriveProvenance`）：外部数据源引出的分诊任务；原任务或被审结果单带标记的审查任务；**任何带自由文字的上报**——结果单及其证据、提问、报卡住、报失败——写入者是能读外部内容的角色，或任务已带标记时，这条上报带标记，并**累计到任务**（投影 `tasks.external`：任一事件带标记即为真）；提议者能读外部内容或出自带标记任务的建议。使用者批准建议建的任务不带（人审过显示的文字），`suggestion.approved` 记 `provenance_cleared`。换手、放回不洗掉。

**出口函数**（`core/src/provenance/exit.ts`，规则只有一句）：**调用方不是使用者本人、也不是有资格的角色（能读外部内容、且对这个对象有读权）时，带外部标记的自由文字换成固定提示"这部分来自外部，只有能读外部内容的角色能看"和对象编号。** 这些出口都走它：任务详情与任务说明、历史（`section=history`）、事件流（实时、补发、单条）、收件箱条目的标题、正文、选项及推送、派生的 `inbox.item_created`（条目记下来源标记，事件流据此处理）、错误详情、网络入口外壳、重复提交的回执、建议的全部自由文字（目标、理由、影响、对象）、日报。降级身份、普通绑定、主管、角色都按这一句处理。守卫测试 `hub/test/external-exit-guard.test.ts` **对每个能返回原文的真实出口逐个注入标记串**，以不合格身份读取，断言只见固定提示；去掉任何一处出口调用都会失败；新增返回自由文字的接口要在清单里登记，否则失败。

**给有资格者的格式**：可信内容（合同目标、约定、标识、计数、时间、数值）留在原字段；数据原文（采样 `text`、字符串字段值及所有 `fields` 的键、对象名、带标记上报的文字）放进 `data`。先把每段原文**清洗并切成稳定的片**（去掉 Unicode `Cf`/`Co`/`Cc` 但保留换行与制表、NFC、按完整字符切，任务说明里每片 ≤1024 字节，数据查询 ≤4096），再在**每次响应**里用新的随机标记 `RD-<16 位十六进制>` 包住（`⟦外部内容 RD-…⟧…⟦/外部内容 RD-…⟧`，撞上就换）。分页预算含包裹；剩余空间放不下一个完整包裹就换下一页，保证游标前进。拼回的是净化后的全文，不是带标记的文字。列表只给现有的精简元数据，不放原文。合同 `context` 里的系统引用只给可见的标识，不沿用被引用对象的读权，解引用另验。**观察里的样本**（原文与数值）按读者当时能不能查那个数据源决定：没有查询权（含只能写的角色、没开 `data_query` 的外读者）只见编号与状态。通用清洗与切片函数在 1A 实现（不留空签名）。

**对象名**（`subject`）与 `fields` 的键：账本、投影、事件、收件箱、日报只存**对象摘要** `subject_key`（sha256 前 12 位）；原文只在仍有效的采样里显示。日报和条目标题写"某个对象（<摘要前 6 位>）"。对内部和外部数据源一样处理（一条规则）。

不加会坏什么：没有出口函数，外部文字经历史、事件流、收件箱或别的身份重新变成"可信"文字；没有累计到任务，外读者可以只提问不交结果把外文带出去。

### D13 建议（★ 与下一个变更共用）

```ts
SuggestionId = 'sg-' + 12 位十六进制
suggestion.created = { id, workspace, by, kind: 'task', task: { goal(1–4000), deliverable?, assignee? },
                       why(1–2000), touches(1–5), target?(≤200), from_task?, replaces?, provenance?, digest }
suggestion.approved  = { id, fingerprint, effect: { kind: 'task', task: TaskId, readonly }, provenance_cleared? }
suggestion.rejected  = { id, reason? }
suggestion.superseded = { id, by }
```

- **提**：`task_propose`（能力）、`POST /v1/suggestions`。检查：项目在范围；执行人存在且能进；约定存在；`from_task` 与 `replaces` **同项目、不是试单、当下可见**（否则与不存在相同）；`replaces` 是自己的、待批的。内容先脱敏，`digest` 按入账的最终内容算。每角色每项目最多 20 条待批（循环提建议的 agent 会塞满"需要我的"），同项目替换按净增量算。
- **列、看、批前再核**：列出和查看时按当前范围过滤（撤权与不存在等价）；角色只看自己提的、仍在范围里的。提议者后来被移出项目：建议仍可由本人批准（批准的是本人），详情写明"提议的角色已不在这个项目"；执行人和项目照常再核，外部标记不变。指纹只给本人。
- **指纹**：sha256(规范 JSON{ 编号、digest、最终要建的任务的全部内容：目标、约定名与版本、执行人（明确写 `none` 表示不指派）与它此刻的 kind/workspaces/can/reads_external、只读 })。`GET /v1/suggestions/:id` 接受候选的 `assignee`、`deliverable`、`readonly` 查询参数，返回**这一组合**的展示内容和指纹；网页改选后重新取。批准时按同一份快照重算，不同 409 `suggestion_changed`。展示与入账用同一份净化后的字符串。
- **批**：只有本人；降级 `user_only`，角色（含代交）`forbidden`。执行人过 `checkAssignee`。一个写事务里写 `suggestion.approved` 与普通交付任务（写入者 user；上下文含建议编号与 `from_task`；按本人规则叫醒）。批准只摘这一页审过的目标，不连带相信 `from_task` 之后的结果。批准与取代在同一个写队列里，只有一个成功（另一个 409 `suggestion_closed`）。
- **批准的效果按 `kind` 分开**：`effect` 是以 `kind` 区分的联合；任务编号只在 `kind: task` 里，不是外层必填。下一个变更加 `kind: kb_diff` 的内容、效果和指纹分支。
- **收件箱**：来源 `suggestion`，Decide 级，`sug.<编号>`，标题经出口函数；批准、驳回、取代时关闭。看板"等你"同样有建议卡片（D18）。

| | 本变更（`kind: task`） | 下一个变更（`kind: kb_diff`） |
|---|---|---|
| 共用 | 编号、`by`、`workspace`、`why`、`provenance`、`digest`、`replaces`；四种事件外层；投影；收件箱；只有本人能批；指纹与 `suggestion_changed`；上限；详情页外框 | 同左 |
| 不共用 | 内容、`effect.task`、指纹里的约定版本与执行人 | 内容、`effect` 写进 `brain/`、指纹里的基线摘要 |

### D14 自动化任务的合同形状

`task.created` 多几项字段：`readonly?: true`（写入者 hub，或本人手建）；`automation?: { role, rule, open, group, cond }`（分诊的 cond 按 D10 算，定时与审查用同样的摘要算法，只取 when 和 if）、`review_of?: { task, submission_id }`、`provenance?`（只有 hub）；`suggestion?: { id, fingerprint }`（只有 user，同批有 `suggestion.approved`）；约定含 `hub_probe` 当且仅当建单事件带中枢计算的 `probe_snapshot: {id, workspace, origin:"internal", criteria}`（criteria 为 D6 判据摘要，适用所有建单人，禁止请求提供）。合同：目标 = 规则 `goal` 填好占位；`owner: user`；`assignee` = 规则主人；项目与上下文按 D9 表。

- **叫醒**：写入者 `hub` 且带 `automation` 的入队事件也记 `wake_plan`（主人登记了 `wake` 时）；每日上限限制自动新建任务引起的叫醒。
- **任务说明**（8 KB 内）多"观察"一节：最近 10 条观察（时间、对象摘要、种类）与仍有效的相关采样（数值与原文进 `data`，经 D12）；采样已清的写"原始数据已按保留期清除"；写死一句"这张任务只读：请诊断并交结果单；要改代码、配置、规范或技能，请用 task_propose 提建议（如果你有这个能力）"。
- **约定**：`raindown init` 多写 `triage.yaml`（发生了什么、影响、可能的原因、建议的修法；人工确认）与 `review.yaml`（结论"没发现问题/有问题"、意见；人工确认，提示写"供原任务的负责人参考"）。已有数据目录用 `init` 补缺，不覆盖。
- 分诊、定时任务的结果单照常等你签收；审查任务见 D15。

### D15 交付后自动审查

- **触发**：订阅 `task.submitted`（提交之后、延后执行）。逐条 `when: delivered` 规则：原任务是交付任务、不是试单、不是自动化开的、不是规则主人建的；项目在主人范围；固定约定名在 `names` 里；交单的不是主人、也不是本人。同一份结果单对每条匹配的规则各开一张（分组键含规则）。每次判定都写 `automation.fired{ trigger: delivered, target: {task, submission_id}, outcome: opened | skipped_limit | misconfigured }`，不补扫：中枢在结果单入账后、订阅执行前停机，这份结果单就不审了（审查是参考意见，丢一次的代价小于补扫要处理的去重、限额和新规则追审历史）。
- **建单时核**：`review_of` 指向原任务的这份结果单、同项目、只读、分组匹配、非试单、约定不含中枢取证；带外部内容时审查任务也带标记，主人必须能读外部内容（否则 `misconfigured`）。
- **旧审查失效与新审查触发分开**：新结果单在原任务入账的**同一个事务**里，把原任务所有没结束的旧审查结束为"被取代"（`task.auto_closed{ reason: superseded }` → `cancelled`），连同领取、提醒、待叫醒——与有没有匹配规则、谁交的单、规则是否还在都无关。新审查由提交后的订阅触发，建单前再核这份结果单仍是最新；停机漏掉的不补；到了当天上限不开，原任务页写明。已经失败的旧审查在新结果单出现后不能重试（`invalid_transition`）。旧持有人再交，返回现有的 `claim_inactive`（`details.reason: superseded`）。审查交单与新结果单同时到达按事务先后：先交的保留旧版意见；先取代的，旧交单拿 `claim_inactive`。原任务页按这份结果单显示：没开、已开待交、受限没开、被取代、失败、已完成；没有记录写"这份结果单没有审查记录"，不猜原因。
- **独立性**：P9——审查任务的实际持有人不能是被审结果单的交单人（换手、放回后也一样）。
- **交了就结束**：只对带 `automation.open = review` 且 `review_of` 的任务；名叫 review 的普通任务不算。结果单通过必填字段检查后，同一写批次写 `task.submitted` → `task.checked` → `task.auto_closed{ reason: review_submitted }`：任务 `done`，领取结束原因 `auto_closed`，结果单状态 `auto_closed`，没有签收人、不标本人确认；同一份结果单重交返回原回执；关闭这张任务的提醒。`hub/src/ledger/schema.ts` 中领取结束原因增加 auto_closed 和 superseded，结果单状态只增加 auto_closed，两处 `CHECK` 同步更新，`hub/src/ledger/apply.ts` 与 `core/src/ledger/delivery.ts` 分开处理试单结束与审查结束——约束变化的两张投影表按迁移计划重建。
- **其他结局照现有规则**：提问、报卡住 → 等你回答；报失败 → `failed`（终态，原结果单仍是最新时可重试）；领取到期 → 等你安排；有叫醒计划且没人来领 → 到时转给你（自己来的角色没有叫醒计划，不会超时转人）。
- **审查意见不是验收**：审查任务的任何结局都不改变原任务的状态、领取、结果单、签收；中枢没有"读审查结论再做动作"的代码路径。原任务页按结果单版本显示审查意见（"审查意见：由 <角色> 给出，不是签收"；"审查还没交，你可以现在签收"；"审查已完成"）。

### D16 日报

- **什么时候算哪天**：`report:daily` 在 `digest_time` 触发，日报日期 = **计划触发时刻**的本地日期前一天（停机后补触发也用计划时刻，不用实际运行日）。同一日期只记一次。
- **怎么算**（纯函数 `buildDailyReport`，不用模型）：
  - 每个数据源：计划与手动分列的实有正常、失败次数，没测成单列；统计到当天结束为止（今天截止到现在）（补上末端空档，跨日空档按当天裁剪）。空档：相邻采样（含前一天最后一条）间隔超过 2.5 倍预期间隔，并且这段里计划触发不少于 3 次（夏令时结束那晚定时库不在重复的一小时里触发，那 65 分钟不算空档），写"几点到几点没有数据"（最多 5 段），不说原因；只有 unknown 采样自带的本机原因写出来。**连续没测到**（空档，或连续没测成）超过 2.5 倍间隔才算提醒理由，零星一次只计数。应有次数只在能证明的范围内写（那天所有计划采样记录的间隔相同、且有前一天最后一条），否则不写。
  - **资料不足**：没有样本、当前库建于统计日开始之后（比较 `meta.created_at` 与统计日当地零点，重建当天即使又有采样也算资料不足）、晚补超过保留期——写"资料不足"，不写"一切正常"。
  - **设置有问题的数据源**：`config/sources/` 里读不出来的文件（写坏、校验不过）单列标识，写"设置有问题，读不出来，没法知道这一天监测得怎样"，不写文件内容；修好后下一份日报不再出现。
  - 自动化：开了哪些任务、加了多少观察、`limit_reached`/`misconfigured`/`observation_limit`；任务：昨天新建、完成、失败；在等你的：等验收、等回答、待批建议、没人来领；原摘要的其他各段。
- **存哪**：`report.daily{ date, planned_at, sources[], automation, tasks, waiting, other, attention, insufficient }`（只有计数、编号、时间段、固定分类和对象摘要），写入者 hub；投影 `daily_reports`。
- **进不进收件箱**：`attention` = 有连续没测到、有 `limit_reached`/`misconfigured`/`observation_limit`、昨天有失败的任务、有设置有问题的数据源、资料不足（账本里还没有任何日报时，单凭资料不足不算；已经有过日报之后又资料不足仍算），或有开着的 Digest 级条目（日报与旧摘要自身不算）。为真时在**同一个写批次**里写 `report.daily`、生成 `rpt.<日报日期>` 条目（新前缀，不与旧 `dig.<生成日>` 重号），并照旧只关闭原摘要会关闭的那几类条目（策略记录、巡检、重试），不关仍卡住的任务。
- **全部正常的文案**另判：没有失败、没有没测成、没有空档、不是资料不足、没开任务、没有在等你的事，才写"<日期> 这一天一切正常：监测了 N 个数据源共 M 次，都正常；自动化没有开任务；没有在等你的事。"
- **看哪里**：`/ui/reports/<日期>`（项目列表顶部"日报"、项目页）；`raindown report show [--date|--today]`，`--today` 现算不存。

### D17 接口、操作、事件、投影、错误码、守卫表

**接口**：`ENDPOINTS` 61 → 78（新增 17）；按范围放行 10 → 16（新增 6：`data-put`、`data-query`、`sources-list`、`suggestions-create`、`suggestions-list`、`suggestions-show`）；守卫表 9 列，共 78 × 9 = 702 格。只用 `GET`/`POST`，动作沿用现有写法（`/<资源>/:id/remove`、`/<资源>/:id/revoke`）。列顺序：本人、降级、绑定、节点、唤醒、派工、角色、接入密钥、无令牌。

| 名字 | 方法与路径 | 角色 | 本人 | 降级 | 绑定 | 节点 | 唤醒 | 派工 | 角色凭据 | 接入密钥 | 无令牌 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `data-put` | POST /v1/data/:source | scoped | 200 | forbidden | forbidden | scope_denied | forbidden | forbidden | 范围 | 200（快照一致）/ 401（同路径快照失配）/ forbidden（其他路径） | 401 |
| `data-query` | GET /v1/data/:source | scoped | 200 | forbidden | forbidden | scope_denied | forbidden | forbidden | 范围（P5） | forbidden | 401 |
| `sources-list` | GET /v1/sources | scoped | 200 | forbidden | forbidden | scope_denied | forbidden | forbidden | 范围 | forbidden | 401 |
| `sources-show` | GET /v1/sources/:id | deny | 200 | user_only | user_only | scope_denied | user_only | forbidden | forbidden | forbidden | 401 |
| `sources-add` | POST /v1/sources | deny | 同上 | | | | | | | | |
| `sources-edit` | POST /v1/sources/:id | deny | 同上 | | | | | | | | |
| `sources-remove` | POST /v1/sources/:id/remove | deny | 同上 | | | | | | | | |
| `source-keys-issue` | POST /v1/sources/:id/keys | deny | 同上 | | | | | | | | |
| `source-keys-revoke` | POST /v1/source-keys/:key/revoke | deny | 同上 | | | | | | | | |
| `sources-probe` | POST /v1/sources/:id/probe | deny | 同上 | | | | | | | | |
| `suggestions-create` | POST /v1/suggestions | scoped | forbidden | forbidden | forbidden | scope_denied | forbidden | forbidden | 范围 | forbidden | 401 |
| `suggestions-list` | GET /v1/suggestions | scoped | 200 | forbidden | forbidden | scope_denied | forbidden | forbidden | 范围（自己的） | forbidden | 401 |
| `suggestions-show` | GET /v1/suggestions/:id | scoped | 200（含指纹） | forbidden | forbidden | scope_denied | forbidden | forbidden | 范围（不含指纹） | forbidden | 401 |
| `suggestions-approve` | POST /v1/suggestions/:id/approve | deny | 200 | user_only | user_only | scope_denied | user_only | forbidden | forbidden | forbidden | 401 |
| `suggestions-reject` | POST /v1/suggestions/:id/reject | deny | 同上 | | | | | | | | |
| `reports-daily` | GET /v1/reports/daily | deny | 同上 | | | | | | | | |
| `task-evidence-recheck` | POST /v1/tasks/:id/evidence | deny | 同上 | | | | | | | | |

"同上"逐格以现有同类接口（`role-wake-test`）的实际结果为准；不同时改表不改规则。原有 61 行各加接入密钥一格：公开健康检查 200，其余 60 行 403 `forbidden`。未挂载的新接口先放独立的预期表，随挂载同步进 `ENDPOINTS` 与文档，保留双向守卫，不允许"待做"标记通过。

**操作**（`core/src/ops/`）：`data_put`、`data_query`、新 `task_propose`（角色工具，按能力）；`source_list|show|add|edit|remove|key_issue|key_revoke|probe`、`suggestion_list|show|approve|reject`、`report_show`、`task_evidence_recheck`（本人专用的加 `userOnly`，进 `cli/test/user-only-guard.test.ts`）；`task_create` 的本人输入加 `readonly`，角色工具输入剔除它；`task_accept` 加 `evidence_ack{ attempt, outcome }`（命令行 `--accept-unverified --evidence-attempt <n> --evidence-outcome <状态>`，两项都由使用者照 `task show` 所见填写，命令行不替人读状态）；`role_add` 加 `reads_external`，`role_add/edit` 加能力与 `automation`；主管旧工具改名。

**事件**（11 种）。载荷严格、按类型分支；下表用变量表示已有的编号、时间和摘要，完整的合法值示例随 1A 类型夹具交付。记号：`key` = 状态键 `{role, rule, cond, subject_key}`；`sref` = `{lib, row}`（库标识与行号）；`bound` = `{received_at, lib, row}`；`day` = 参与当日计数的本地日期（写入时定下，重放不重算）。作用域按事件类型固定：三个新增 `task.*` 用 task，日报全局，其余用 workspace。载荷的顶层 task、workspace 与存在的同名信封标识一致；目标引用不改变作用域。

| 事件 | 载荷示例 | 写入收口（同批） | 重放只验此前事实 |
|---|---|---|---|
| `observation.crossed` | `{key, source:"site", workspace:"ws/demo", outcome:"opened", task:"t-…", n:3, samples:{lib, rows:[41,42,43], total:3}, bound, observed_at, day}` | `opened`：同批先 `task.created`（带同 `group`、`cond` 的 `automation`）；`attached`：同批后跟 `task.observed{ref_seq}` 指它 | 同一 `key` 当前正常；`attached` 的任务带 `automation`、分组匹配、未结束 |
| `observation.recovered` | `{key, crossed_seq:120, samples:{lib, rows:[44,45,46], total:3}, bound, observed_at, day, task?}` | 有 `task` 时同批后跟 `task.observed` | 同一 `key` 当前越线，`crossed_seq` 是那次 |
| `task.observed` | `{task, kind:"crossed"\|"recovered", ref_seq:121}` | `ref_seq` 是同批的观察事件、分组与任务一致 | 任务带 `automation` 且未结束 |
| `automation.fired` | `{role, rule, trigger:"data"\|"delivered"\|"schedule", outcome:"opened"\|"limit_reached"\|"misconfigured"\|"observation_limit"\|"skipped_limit", day, planned_at?, target:{source}\|{task, submission_id}\|{workspace}, task?, detail_code?}` | `opened` 同批有对应 `task.created`；`delivered`、`schedule` 的自动建单同批必须有它 | 字段按 `trigger` 限定；`trigger: data` 每规则每 `day` 每 `outcome` 一条 |
| `suggestion.created` | `{id:"sg-0123456789ab",workspace:"ws/demo",by:"triage-bot",kind:"task",task:{goal:"复核状态"},why:"连续失败",touches:["config"],digest}`（可选项见 D13） | `replaces` 时同批写 `superseded` | `by` 等于写入者；`replaces` 同项目、同提议人、待批 |
| `suggestion.approved` | `{id:"sg-0123456789ab",fingerprint,effect:{kind:"task",task:"t-2",readonly:false}}`（D13） | 同批先 `task.created`（带 `suggestion`）再它 | 建议待批；`effect` 与任务对齐 |
| `suggestion.rejected` | `{id:"sg-0123456789ab", reason:"已处理"}`（reason 可省） | — | 建议待批 |
| `suggestion.superseded` | `{id:"sg-0123456789ab", by:"sg-0123456789ac"}` | 同批先有新的 `suggestion.created` 且 `replaces` 指它 | 待批、同项目、同提议人 |
| `report.daily` | `{date:"2026-12-21", planned_at, sources:[{id:"site",workspace:"ws/demo",planned:{ok:288,fail:0,unknown:0},manual:{ok:0,fail:0,unknown:0},gaps:[],insufficient:false}], automation, tasks, waiting, other, attention:false, insufficient:false}` | 有 `attention` 时同批 `inbox.item_created{rpt.<date>}` | 同一日期没有过 |
| `task.auto_closed` | `{task, reason:"review_submitted", submission_id}` 或 `{task, reason:"superseded", by_task, by_submission}` | `review_submitted`：同批先该任务的 `task.submitted` 再 `task.checked`；`superseded`：同批先 `by_task` 的 `task.submitted` | 任务带 `automation.open = review` 与 `review_of`；`review_submitted` 只从 `verifying`、提交是最新的；`superseded` 从任何非终态、`review_of.task = by_task` |
| `task.evidence_checked` | 开始 `{task, submission_id, attempt:2, phase:"started", trigger:"manual", source:{id, workspace, origin, criteria}}`；完成 `{task, submission_id, attempt:2, phase:"finished", outcome:"pass"\|"fail"\|"unknown", code, http_status?, duration_ms?}` | 第 1 次的开始由同批 `task.checked` 里 `hub_probe` 的 `pending` 代表 | 结果单属于本任务、约定副本有中枢取证；开始的编号递增、同一结果单前一次已完成或已作废；每次只完成一次 |

**载荷分支和配对**：由 1A 给上表的变量填入合法值，D13 的 by 在创建时是角色标识（对应 actor 的 role: 后缀），取代时是新建议编号。日报按来源分列计划、手动或推送，计数按 ok/fail/unknown 分列，另有可选应有次数、没测成原因及无数据区间。1A 按 D16 给各段定义严格子模式与完整非空样例。越线与恢复的 rows 取参与判定的最近至多 10 个行号，total 为实际参与总数。自动开单数按 opened 的越线与 fired 事件的 day 计，每张只计一次。翻转按越线与恢复的 day 计，均按角色和规则分开。

- `automation.fired` 共用 role、rule、day、trigger、outcome、target。data 只带 `target:{source}`，结果限 limit_reached、misconfigured、observation_limit。delivered 只带 `target:{task,submission_id}`，结果限 opened、skipped_limit、misconfigured。schedule 带 `target:{workspace}` 并必带 planned_at，结果限 opened、limit_reached、misconfigured。仅 opened 必带顶层 task，其余禁止；仅 misconfigured 可带固定 detail_code。例 `{role:"reviewer",rule:"audit",day:"2026-12-21",trigger:"delivered",target:{task:"t-1",submission_id:"s-0123456789abcdef"},outcome:"opened",task:"t-2"}`。skipped_limit 同样计入额度提醒。已占用的定时分组不写事件。
- `task.checked` 里仅 hub_probe 可以且必须 pending，代表自动第 1 次，来源取建单快照。手动开始只允许当前待验收提交，source 必须等于该快照，编号严格加一。完成只匹配同任务、提交和编号的未作废在途尝试。即使 S2 已提交也能核 S1 的开始与完成（可按任务历史回查），不得只查 tasks.evidence。`evidence_ack.outcome` 只接受 pending、fail、unknown。无检查或已通过时不带确认即正常签收。
- `inbox.item_created` 加可选 provenance，条目投影保留标记，后续更新与关闭按原条目保护。1B 同时接入新来源与关闭原因，superseded 已有，复用。被取代时只把仍有效的领取结束为 superseded，过去因过期或换手结束的领取保留原原因。重放按原提交、更新提交与审查对象的关联验证，禁止 by_submission 等于被审提交。新提交同批必须结束全部非终态旧审查，不能漏掉任一张；取代引用的 by_submission 必须是同批原任务的新提交。

**双向拒绝伪造的配对**（1B）：孤立的自动建单（带 `automation` 的 `task.created` 同批没有 `opened` 的 `observation.crossed` 或 `automation.fired`）、`attached` 没有观察、观察指向不同分组、与 `by_task` 不对应的 `superseded`、普通任务冒用 `review_of`——都整批回滚。

同批关系只在写入收口（`appendInTransaction`，照 `trialBatch` 的做法）检查；重放逐条只验此前的固定事实，不读文件、不看权限、不重发网络。`task.submitted`、`task.blocked`、`task.failed` 加可选 `provenance`，投影累计到 `tasks.external`（1A、1B）。`task.accepted` 多可选 `evidence_ack{ attempt, outcome }`（见 D22）。`task.created` 新字段的写入者约束见 D14。角色历史白名单加 `task.observed`（只留种类与时间），`task.created` 角色视图加 `readonly`。采样原字段（`subject`、`value`、`fields`、`text`）禁止入账；来源标记与上报文字照现有事件入账。

**事务入口**：判定与日报用现有的 `appendMany(events, { check })`（同步、事务内先跑 `check`）；不新增入口。`task.observed` 紧随对应翻转，同步写入时按该批刚插入的事件实际序号填 ref_seq，若调用处已给值则必须相符；重放只验已存序号，不改写。数据区由 1B 提供同步读写函数；`withTaskSnapshot` 仍只用于"先读文件再写某张任务"。

**投影**：`monitor_states`、`suggestions`、`daily_reports`；`tasks` 补 `readonly`、`automation_group`、`external`、`evidence`（按任务与最新结果单记取证状态）。领取与结果单两处 `CHECK` 改了约束，按迁移计划重建这两张表。

**错误码**（新增 13 个）：`source_not_writable`(403)、`readonly_task`(403)、`external_reader_limit`(403)、`external_task`(403)、`review_conflict`(403)、`invalid_data_source`(422)、`source_in_use`(409)、`probe_not_configured`(409)、`suggestion_changed`(409)、`suggestion_closed`(409)、`too_many_suggestions`(409)、`group_busy`(409)、`evidence_not_passed`(409)。

**收件箱**：来源加 `suggestion`、`automation`；关闭原因加 `approved`、`rejected`、`day_over`（另复用已有 `superseded`）。收件箱相关文件按 5（出口）→ 4 → 6 → 7 → 8 的顺序改。

**策略**：`raindown source *`（除 `list`、`show`）与 `raindown task evidence` → `source.manage`；`raindown suggestion approve|reject` → `suggestion.decide`；`raindown data put` → `data.put`；都只能由显式规则放行。

### D18 网页与命令行

顶层导航四项：**项目、看板、需要我的、角色**。"新建任务"移到看板页头与项目页的按钮（项目页预选项目），地址不变。与 PRD §12 的四项（项目、看板、角色、知识）差"知识"（下一个变更加）；"需要我的"那时再定去留。旧导航断言在 `hub/test/ui-board.test.ts`，9A 改写。

| 东西 | 位置 | 内容 |
|---|---|---|
| 项目列表 | `/ui/projects` | 每个项目：数据源数、监测中断或失败中的个数、待批建议数；顶部"日报" |
| 项目页 | `/ui/projects/<id>` | 数据源列表、新建数据源、新建任务、待批建议、最近 7 天日报 |
| 数据源页 | `/ui/sources/<id>` | 设置（项目与来源只读显示）、状态、状态（含再探一次）、上传、最近 50 条数据（原文折叠，外部的标"外部内容"）、接入密钥、用到它的规则、删除 |
| 日报页 | `/ui/reports/<日期>` | D16，按项目分节 |
| 建议页 | `/ui/suggestions/<编号>` | 内容、理由、来源提示；批准（可改执行人、约定、只读，改了重新取指纹）、驳回 |
| 角色页 | 现有 | 四项能力；"能读外部内容"在建角色表单里选，之后只读显示；自动化区三句话卡片、限额说明、今天开了几张、配置问题 |
| 任务页 | 现有 | 中枢取证（四态、再查一次、签收确认带所见尝试）；只读；自动开出；观察；含外部内容折叠；审查一节；持有人已不合格时的接管/改派提示 |
| 看板 | 现有 | 只读、含外部内容、自动检查没通过三个小标；"等你"含待批建议卡片（三种排列都有、项目筛选生效） |
| 新建任务页 | 现有 | "只读"勾选；指给能读外部内容的角色而没勾时提交被拒并说明 |

所有标题与正文先标来源、转义、清理控制符，外部文字经出口函数。现有页面的最小部分随能力同节上线：签收确认表单在第 3 节，外部内容保护与持有人不合格的提示在第 5 节，建议的保护在第 6 节；9A、9B 只做排版与新页面。界面不出现内部英文词（可见文字守卫 `hub/test/web-wording.ts`）；写表单沿用 `sameOrigin` 与会话 Cookie。

命令行：`raindown task new --readonly`、`task accept --accept-unverified --evidence-attempt --evidence-outcome`、`task evidence`、`source list|show|add|edit|remove|probe`、`source key issue|revoke`、`data put|query`、`suggestion list|show|approve|reject`、`report show`、`role add --reads-external`、`role edit --automation-file|--automation-clear`。

### D19 演示环境

- `bun run demo init` 多建：内部探测源 `demo-site`（每 1 分钟探本机靶子）、外部推送源 `demo-feed`（写入者 `feed-reader`）；角色 `triage-bot`（`data_query`、`task_propose`，规则"连续失败 3 次 → 分诊"）、`reviewer`（"`general` → 审查"）、`feed-reader`（能读外部内容，`data_put`、`data_query`）、`aa`（普通执行者）；各角色的凭据和 `demo-feed` 的一把接入密钥，路径（不含明文）写进 `state/demo-roles.env`（`CRED_AA=…`、`CRED_TRIAGE_BOT=…`、`CRED_REVIEWER=…`、`CRED_FEED_READER=…`、`FEED_KEY_FILE=…`），手工验收照抄即可；约定 `triage.yaml`、`review.yaml`、`demo-fix.yaml`（必填字段加中枢取证 `demo-site`）。
- `scripts/demo-target.ts`：`bun run demo target [ok|fail]`，在演示端口加一提供 `/healthz`，状态存在演示目录；拒绝默认数据目录。
- `scripts/demo-bot.ts` 能按编号领一张指定任务（`--task <编号>`）处理只读任务和 `general`、`demo-fix` 约定，交固定演示文字；扮演 `triage-bot` 时提一条建议。
- `bun run demo env` 输出靶子地址和推送命令示例，密钥只给文件位置。
- 只能靠端到端测试的：跑满一天 288 次、数据到期清除。

### D20 轻量预算对账与"不加会坏什么"

PRD §3 逐行：**装起来**——不加进程、端口、队列、外部服务；数据库文件：账本一个，搜索索引和临时数据（`observations.db`）各一个可随时丢弃的文件。**接一个新工具**——不变。**agent 要学的**——仍是六个工具，另开的四个按能力列出；任务说明仍 ≤8 KB。**平时的打扰**——纯探测的正常一天：0 新任务、0 次模型调用、0 条提醒、采样引起的账本事件 0；同一故障 100 次 1 张任务；审查不要你多签一次。**对模型的依赖**——零。

| 新增 | 不加会坏什么 |
|---|---|
| 数据源对象与身份快照 | 来源、写入者、保留期、地址无处登记；改来源或同名重建让旧数据变可信 |
| 收数据口 | 外部系统、角色、人没处交数据 |
| 接入密钥 | 外部系统只能拿角色凭据，泄露面是整个项目 |
| 查数据、列数据源 | 分诊读不到数据 |
| `observations.db` 与清除 | 数据只能进账本，删不掉 |
| 读取器与再探一次 | 中枢无法自己取证 |
| 监测状态 | 停机、断网、配错被当成对方挂了 |
| 配置核对 | 手改后探测与定时不变 |
| 规则与判定登记表、限额、分组 | 自动化无事可做，或一个抖动源一天开几百张 |
| `monitor_states`、越线恢复事件、`task.observed` | 每次失败都开任务、重启后重开 |
| `automation.fired` | 上限、配置问题、跳过的审查无从追溯 |
| 能力分类、首次签发凭据起固定的 `reads_external`、P1–P9 | "能读外部内容只能读、记录、建议"无法裁决 |
| 来源标记、出口函数 | 外部文字经历史、事件流、收件箱变成可信文字 |
| 建议 | 动手的事无处请示，人批的和执行的可能不是一件事 |
| 审查规则、`task.auto_closed` | 没有第二双眼睛；每次交付多一次签收 |
| 日报 | 每天一条提醒；监测情况要逐个翻 |
| 中枢取证 | 交付方说"已恢复"只能照信 |
| 本人手建只读、指派时检查 | 外读角色接不到手建的活；指错到领取才发现 |
| 四个页面、演示靶子 | 无处可看；演示不了故障 |

### D21 合并顺序

**1A → 1B → 2 → 3 → 5 → 4 → 6 → 7 → 8 → 9A → 9B → 10 → 11 → 12**。1B 之后只有 2、3、5 并行开发；4、6 依赖 5；9A、9B 可并行。中间版本的约束：

- 1A：类型、全部事件载荷、纯函数（含清洗与切片、判定、指纹、条件摘要、快照比较）、预期接口表；文件模式不接受新字段。
- 1B：事件校验与配对、投影与迁移、数据区存储（库标识）、接入密钥记录、角色记录与凭据快照的 `reads_external`、守卫第九列；只有测试夹具能写。
- 2、3：数据能进来、能探、取证与签收门槛同节落地（约定在第 3 节才接受中枢取证）；**规则求值没有接线**（`hub/test/automation-not-enabled.test.ts` 断言）。
- 2：角色文件接受 `data_put`、`data_query`（只能碰内部数据源）；查数据用 1A 已实现的清洗与包裹函数。
- 5：角色文件开始接受 `reads_external`，与 P2–P4、P9、出口函数同节合并。
- 4 只接受已经上线的规则组合（数据、定时）；审查规则的正式写入入口在第 7 节打开，之前只用测试夹具。4、7 分别反转"还没打开"的数据段和审查段。
- 8 之前每日摘要还是旧行为。

### D22 中枢取证检查器

PRD §2 原则 5、§9。只做最小的一种。

- **怎么配**：约定检查里加 `{ checker: hub_probe, params: { source } }`（每份约定最多一项，不能写地址）。约定在第 3 节才接受这个检查器，与签收门槛同节。建任务时检查数据源存在、**与任务同一项目**、内部、带探测，否则 `invalid_deliverable`；同时把数据源标识、`workspace`、`origin` 和探测判据（地址、期望状态与文字）的摘要固定进任务。
- **两步记录**：`task.evidence_checked` 有开始、完成两种载荷（D17）。第 1 次的开始由结果单入账同批的 `task.checked`（这一项记 `pending`，只有这个检查器用）代表；延后订阅只执行第 1 次，而且只在它没完成、没作废、也没有更高编号时执行（已经手动查过就不再发起）。本人"再查一次"只允许当前 `verifying` 的最新结果单（否则 409 `not_verifying`），先写入递增的开始、再发请求；同一份结果单串行，从 pending 入账即算在途（含延后订阅尚未发请求），此时再点返回当前这次；每次尝试只完成一次。出发与返回按 D6 核快照，不一致记 unknown `source_changed`。网络请求不在写事务里。没有次数上限。
- **停机**：开始了却没完成的尝试，在下一次 `hub.started` 时按 unknown（`interrupted`）作废，编号保留，不补查；这是投影规则，重放得出同一结果，之后不接受它的完成事件。
- **状态**：按（任务，最新结果单）取编号最大的尝试：在途为"正在查"，否则为它的结果（通过 / 没通过 / 没测成）。旧结果单的尝试只记自己；退回、取消、换手后不再影响签收。
- **签收门槛**：状态不是"通过"时，签收必须带 `evidence_ack{ attempt, outcome }` 且**编号和状态都等于当前**（网页带页面所见的；命令行由使用者填 `--evidence-attempt` 与 `--evidence-outcome`），否则 409 `evidence_not_passed`（变了就说"请刷新后再确认"）。通过或没有这个检查器时带它返回 400。签收汇合点（`hub/src/delivery/service.ts`）与账本校验用同一个判断函数。已签收的确认是快照，晚到的完成不改它。退回不需要确认。
- **必须有的反例**：靶子 503 而结果单写"已恢复"→ 没通过；不带确认签收 409 且账本不变；首查前停机；重查中停机；第 1 次通过后第 2 次在途时按"正在查/2"确认签收，重放仍接受；签收后才回来的完成不改签收记录；旧客户端不带确认被拒。

不加会坏什么：交付方说"已恢复"只能照信。

## Risks / Trade-offs

- [审查任务自动结束] → 审查交得再草率也只核必填字段；意见只是参考，你在原任务上判断。
- [停机时漏审一次、取证在途被作废] → 不补扫：审查丢一次是参考意见少一份；取证按没测成作废、显示"中枢在查的时候停了"，签收需要确认，点"再查一次"即可。
- [自动检查没通过也能签收] → 你勾选确认后照样能签收；签收记录留着当时所见的尝试和状态。
- [抖动上限只停写不冻结] → 次日仍越线的算同一次故障，不重开。
- [两个数据库文件之间崩溃] → 丢一批的判定，下一批重算。
- [清除的物理落盘到下次成功截断] → 读不到是立即的；有长读者时截断推迟。
- [角色写的数据不触发规则] → "取数角色写入、再触发分诊"的两跳做不了。
- [没收到推送一律算中断] → 没有"心跳没了就告警"。
- [同名、同项目、同来源重建算延续] → 旧采样在保留期内仍可见，这是同一信任边界内的数据。

## Migration Plan

旧账本照常重放（新字段可选、缺 `reads_external` 按 false、新事件旧账本里没有）。领取与结果单两张投影表的 `CHECK` 变了，而现有重建只清行、不改表定义：升级时**在一个事务里**删掉这两张表、按新定义重建表和索引、从账本重放，失败整体回滚、中枢不启动。新增投影列走补列清单。`state/observations.db` 首次启动时建空库。没有 `config/sources/` 等于没有数据源；缺 `triage.yaml`、`review.yaml` 时 `raindown init` 补缺。主管旧工具名随代码一起改，主管不跨版本保存会话。

## Open Questions

（都不需要使用者回答，由实现时实测定下。）

- 本机断网时的系统错误码（D6）：第 3 节在隔离环境采集，只影响一张分类表。
- 每批读全部角色文件的开销：第 4 节实测（每秒 10 批、20 个角色文件），超过 50 毫秒再考虑按文件内容摘要缓存。
