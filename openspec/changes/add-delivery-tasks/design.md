# Design

## Context

现状（路径相对仓库根；`core`、`hub`、`cli`、`mcp`、`node` 指 `packages/<包>/src/`）：

- **合同**：`core/ledger/task.ts` 的 `taskContract` 只有一种，`role`、`executor` 必填，带跨字段校验（`inputs.fake` 只给 `executor: fake`）。建任务的请求 `createTaskRequest`（`core/ledger/protocol.ts` 约 498 行）在它之上另加限制：允许 `instruction_seq`，禁 `origin_instruction`，`cwd` 可省略，否则是绝对路径或 `~/` 开头。提案的 HTTP 外层仍用这个受限请求（`protocol.ts` 约 499–511、1230 行），由 `hub/supervisor-tools/task-proposals.ts` 约 189–200 行转换，外部不能伪造来源。任务提案入账时 `task_proposal.created.draft` 直接引用 `taskContract`（`core/ledger/events.ts` 约 672 行），接受时由 `hub/supervisor-tools/task-proposals.ts` 再送进建任务入口。节点领取的是 `leaseGrant.contract`（`protocol.ts` 约 859 行）。
- **状态机**：`core/ledger/task.ts` 的 `TASK_TRANSITIONS` 中 `verifying` 没有回到 `running` 的边；另有现行规格没写全的边：`blocked → done`（已有 PR 判定完成）、`done | failed → queued`（手动重试与名单内 PR 评论恢复）。`taskResult` 要求执行器和节点，`task.done` 的载荷就是它。
- **策略旧名**：`core/policy/config.ts` 约 102–115 行只把 `tool:mcp__flow__` 前缀归一为 `tool:mcp__raindown__`，并给规则打 `legacy_tool_action`；`core/policy/decide.ts` 约 187–218 行在有具体动作时，只保留"带 legacy_tool_action 的非自动规则"对工具名的限制并保守合并。前提是旧规则匹配到工具名：单纯把托管工具改名，旧的 `tool:mcp__flow__task_create` 限制就匹配不到 `task_create_managed`，同角色的显式 `task.create` auto 会从 notify 变成 auto。
- **账本打开**：`core/sqlite.ts` 约 30–39、56–58 行默认建库并切到 WAL；`hub/ledger/store.ts` 约 337–345 行在事务前就调用它；`hub/server/start.ts` 约 101–118、148–150 行先准备令牌再打开账本，普通异常会变成 `hub_start_failed`。只要用默认方式打开一次旧库，文件字节就会变。
- **账本校验**：`hub/ledger/store.ts` 的 `validateAt` 先判状态、再做个别事件的核对；`task.unblocked` 要求有活动租约（约 1176 行）。托管任务的租约在无头执行器卡住、崩溃、掉线时都会释放，`queued → blocked`（隔离不可用）也不带租约，所以"卡住必有租约"并不成立，只有"解除卡住回到运行必有租约"成立。节点领取时同一批先写 `task.started` 再写 `lease.granted`（`hub/nodes/service.ts` 约 700 行）。store 支持一批事件逐条身份、整体回滚（约 1707 行）；写入前先脱敏再解析（约 1660 行）。
- **节点领任务**：`hub/nodes/service.ts` 的 `tryGrant`、`refreshRoles` 两处遍历 `ledger.queuedTasks()`。
- **上报**：`core/ledger/worker-report.ts` 的请求、操作输入、节点待消费报告共用一组字段；`task.reported` 事件由请求 schema 扩展而来（`events.ts` 约 261 行）。接口表里的 `tasks-report`（`protocol.ts` 约 1392–1398 行）指定 `workerReportRequest` / `workerReportData`，后者要求正整数 `seq` 与 `attempt`；`hub/ledger/routes.ts` 约 62–63 行与 `core/daemon/client.ts` 约 181–184 行按它校验响应。`task.blocked` 的解析器会补出 `lease_held: false`（`events.ts` 约 276–300 行），`no_delegate` 已在 `task.ts` 约 621–630 行。`hub/worker-report/routes.ts` 只认派工令牌，`ready` 时逐个核对 `deliverables` 是否为本任务分支开出的 GitHub PR，请求体上限 32 KiB，只写事实，状态由节点推进。
- **建任务防重**：`tasks.idempotency_key` 整表唯一（`hub/ledger/schema.ts`），`hub/ledger/tasks.ts` 按键命中就直接返回已有任务，不看种类和项目。store 已有 `idempotency_conflict`，但协议错误表没有登记，路由会回退成 500。
- **阶段**：`core/ledger/stage.ts` 终态为 `null`；未结束时先判卡住、委托、审阅，再按派工判排队、空闲、工作中。
- **回复**：`hub/ledger/tasks.ts` 的 `replyTask` 在没有活动租约时写 `task.requeued_with_reply`，任务回到排队。
- **收件箱**：`hub/inbox/reactor.ts` 对 `task.blocked` 开条目，对 `task.unblocked`、重排、三种终态关闭；手动重试另开"第 N 次派工"提醒，即时关闭和重启补偿两处都只认 `task.done / failed / cancelled`。卡住正文由 `hub/inbox/blocked.ts` 生成，来源写"worker 上报"，普通卡住不显示缺什么、试过什么。
- **主管**：`hub/supervisor/delegation.ts` 把 `basis: reported` 的提问列为代答候选并暂缓推送；`hub/supervisor/report.ts` 按执行器分类；`hub/policy/service.ts` 在策略变化时遍历全部运行中、卡住的任务写 `task.policy_changed`。
- **事件作用域**：带 `task_id` 的事件不全作用于任务：`inbox.item_created / closed` 也带任务编号，作用域是 `none`（`events.ts` 约 864–868、887–888 行）。
- **身份**：`hub/server/auth.ts` 的判定表：user token 不声明身份或声明 `user` 时为 `user`，声明其他合法身份即降级为该身份；绑定 token、唤醒 token 各有身份；派工令牌对未列出的接口默认拒绝，**绑定 token 与唤醒 token 没有这种默认拒绝**，新路由必须自己核身份。`userOnly()` 中间件按身份拒绝。
- **本人专用的现状**：`task_reply`、`task_unsubscribe` 在操作和中枢路由两处拒绝非本人；`kb_proposals_accept/reject`、`resource_transfer` 是本地操作，只在操作里拒绝 AI，没有中枢路由；`inbox_act` 按动作授权：非本人可以忽略自己发起的条目，普通主管唤醒还能撤回本项目的提问（`hub/inbox/actions.ts`）。MCP 服务会把这些都列成工具。
- **策略识别**：`core/policy/actions.ts` 把 `raindown task create` 等命令和 `task_create` 等工具识别为受保护动作；没登记的命令只识别成 `tool:Bash`。
- **命令行**：`cli/from-operation.ts` 的 `--file` 是完整输入，不能和位置参数混用；失败时操作的 `human` 不运行，只输出错误信息。
- **网页**：`hub/ui/` 服务端渲染；全局中间件只做 Host 白名单和安全头，会话和 Origin 由各路由自己检查。
- **数据目录**：新目录只隐含 `ws/global`（`core/workspaces.ts`）。`raindown init` 在 `config/` 下用排他写入默认文件并提交。

## Goals / Non-Goals

**Goals**
- 不开节点、不开模型：使用者在命令行和网页上完成 建 → 领 → 交（缺项被拒、补齐）→ 退回 → 补交 → 签收；提问和卡住得到回答后继续。
- 交付任务和托管任务同账本、同看板；托管任务的现有行为不变（工具改名除外，见 D0）。
- 新事件和新表由事件重建，增量与重建结果一致。
- 为 `add-role-claims` 留好位置（D15），但本期不做角色功能。

**Non-Goals**
- 角色凭据、抢单、超时转人、换手；"必填项""人工确认"以外的检查器与中枢自动决定；观察期判定；网页编辑约定；删除主管。

## Decisions

### D0 工具改名：`task_create` 给交付任务

产品定义把 `task_create` 列给有创建权限的接单角色（`docs/prd.md` §6.1），它将来建的是交付任务。现在就改名，避免新接入者依赖长名、或把托管创建能力误开给普通角色。

| | 交付任务 | 托管任务 |
|---|---|---|
| MCP 工具 / 操作名 | `task_create` | `task_create_managed`（原 `task_create`，不留别名） |
| 命令行 | `raindown task new <goal> --workspace <ws>` | `raindown task create --file contract.json`（不变） |
| 接口 | `POST /v1/delivery-tasks` | `POST /v1/tasks`（不变） |
| 受保护动作 | `delivery.create` | `task.create`（不变） |

改名单独作为最前置的第 0 节：原 `task_create` 的定义、绑定检查（同项目、自动补父任务）、角色检查全部跟着 `task_create_managed` 走；角色模板与执行器的工具许可名单（`core/role-templates.ts`、`node/claude-sdk.ts`）、策略映射（`core/policy/actions.ts`）、MCP 与命令行测试、文档与规格同步改。**不改**主管"只看不做"与报告里的内部统计值（`hub/supervisor/observe.ts`、`hub/supervisor/report.ts` 里作为统计键的 `task_create` 字符串），那是历史口径，不是工具名。第 0 节结束时不存在名为 `task_create` 的工具，交付任务的 `task_create` 在 5B 加回。

**旧名限制不能因改名失效**：第 0 节保留已有旧名限制测试的配置原文。仅在策略匹配中，带 legacy_tool_action 的非自动规则匹配托管新工具时，亦按改名前的工具名检查限制，按现有规则保守合并。不得由此授予自动权限、注册工具别名或改写用户配置。5A 补交付工具的同类策略断言。实现放在 `core/policy/decide.ts`（归第 0 节），测三种配置：旧名限制加同角色精确 auto、只有精确 auto、旧通配限制；保留原规则索引与迁移警告。

### D1 合同拆成两种，按 `kind` 区分

**托管合同从同一个不带 `kind` 的基础对象派生**（不能对带校验的 schema 做 `.omit()`，zod 会报错）：

- `managedContractBase`：现有合同的全部字段，不带 `kind`、不带跨字段校验。
- `managedContract` = `managedContractBase` + `kind: 'managed'` + fake 校验 —— 存储与视图用。
- `createTaskRequest` = `managedContractBase` + 现有三条请求限制（允许 `instruction_seq`，禁 `origin_instruction`，`cwd` 可省略，否则是绝对路径或 `~/` 开头）+ fake 校验 —— 托管建任务请求，形态与现在相同；中枢写入时补 `kind: 'managed'`。
- `taskProposalDraft` = `managedContractBase` + fake 校验 —— `task_proposal.created.draft` 入账用（不带 `kind`）；提交、接受、重建、再次接受都用它，接受时照旧经托管建任务入口；提案的 HTTP 外层仍用受限的 `createTaskRequest`，保留 `task-proposals.ts` 的来源转换。

**交付合同**（strict）：`kind: 'delivery'`、`goal`（trim 后 1–4000 字）、`workspace`、`owner`（负责人；本期只能是 `user`，否则 `owner_not_allowed`）、`deliverable`（约定名）、`context?`（≤20 条，每条 1–512 字）、`parent?`、`idempotency_key?`。请求 `createDeliveryTaskRequest` = 交付合同去掉 `kind`（交付合同没有跨字段校验，可以直接派生），`owner` 缺省 `user`、`deliverable` 缺省 `general`。

`taskContract = z.discriminatedUnion('kind', [managedContract, deliveryContract])`。

**视图与读取**：`TaskView.contract` 为联合类型；`TaskView` 加 `deliverable`（固定副本或 `null`）与 `claim`（有效领取的摘要或 `null`），两者都由 store 的 `rowToTask` 直接返回（1B 先对托管任务返回 `null`）。导出 `ManagedTaskView`、`isManagedTask`；store 加 `getManagedTask(id)`、`queuedManagedTasks()`。`leaseGrant.contract` 收窄为 `managedContract`，令牌、租约、恢复信息不变；`node/executor.ts` 等以合同为参数的函数同步收窄。

**机械收窄**：读托管专有字段的代码（`rg "contract\??\.(executor|role|requires|verify|inputs|cwd|timeout_s|retry|no_progress_minutes|origin_instruction)"` 命中 31 个源码文件、18 个测试文件；18 只是读取专有字段的测试文件数，构造合同的夹具另按 `task.created` 字面量与公共工厂查全）改用上面的读取或守卫。主管直接命中的只有 `hub/supervisor/scheduler.ts`、`delegation.ts`、`report.ts`、`hub/supervisor-tools/merge-requests.ts` 与外围的 `hub/ledger/supervisor-checks.ts`。提案、代答、统计这几条路径不止是收窄，由 D1（提案草稿）与 D7（主管只看托管任务）单独规定。

不加会坏什么：没有第二种合同，就只能给"人来做"的任务填假角色和执行器，节点会把它领走。联合类型让编译器拦住把交付任务传进节点路径的写法。

### D2 交付约定：文件、校验、版本、固定

**位置**：`config/deliverables/<名字>.yaml`，名字 `^[a-z][a-z0-9-]{0,47}$`。只读该目录下直接存在的普通文件：先确认 `config/deliverables` 这一级目录本身不是符号链接、解析后的真实位置仍在本数据目录的 `config/` 下，再用 `lstat` 判定文件，符号链接（指向文件或目录）、目录、其他类型一律按"不存在"处理，不读取链接目标；文件不超过 16 KiB；YAML 解析禁用别名展开。中枢每次**新建**交付任务时现读文件，不缓存。读取不信任文件报告的大小，最多读 16 KiB 加 1 字节，多出即按超限拒绝。**不防检查与读取之间的替换**：检查之后有进程把目录换成链接，不在保护范围内——能在使用者数据目录里换目录的进程本来就能直接改任何约定文件。这条目录边界同样适用于初始化补写默认约定：`config/deliverables` 是符号链接或真实位置越出本数据目录的 `config/` 时，`raindown init` 拒绝补写并说明路径，保留链接，不在链接目标中创建或改动任何文件。`config` 本身是符号链接（指向外部目录、悬空、自环都算）时，初始化在创建任何目录、初始化任何仓库之前整体拒绝，返回 `config_is_symlink`，链接与目标都不改动；只检查 `config` 这一级。

**格式**（strict，未知键报错）——这就是 `raindown init` 写入的默认文件，可以直接加载：

```yaml
# 通用交付约定：交结果时要填什么、谁来验收。
# 改这个文件只影响之后新建的任务，已经建好的任务用建任务时固定的那一份。
title: 通用交付
description: 适合大多数一次性的工作，交的时候说清产出在哪，验收的人看一眼。
fields:
  - name: output
    label: 产出在哪
    help: 例如文件位置、页面地址或提交编号，写一句话说清楚
    type: text
    max_length: 2000
  - name: evidence
    label: 证据线索
    help: 能帮验收的人核对的线索，一行一条：网址、commit:<提交编号> 或 path:<相对路径>
    type: evidence
    max_items: 5
checks:
  - checker: required_fields
    params:
      fields: [output]
  - checker: human_confirm
    params:
      prompt: 对照任务目标，看一眼产出是否符合
observation: null
```

字段类型：`text`（`max_length` 1–4000，缺省 2000）、`choice`（`options` 2–20 个、不重复、每个 1–100 字）、`number`（`min?`、`max?`、`integer` 缺省 false）、`evidence`（`max_items` 1–10，缺省 5）。字段 0–20 个，`name` 为 `^[a-z][a-z0-9_]{0,39}$` 且不重复（可以叫 `summary`、`idempotency_key`，与请求的控制字段互不冲突，见 D5、D14），`label` 1–60 字，`help` ≤200 字；`title` 1–60 字、`description` ≤500 字（缺省空）、`human_confirm` 的 `prompt` ≤200 字（缺省"对照任务目标，看一眼产出是否符合"）——这些约束与缺省值由 1A 的 schema 统一给出，3A 与网页复用，写入时不再截断固定副本。检查 1–10 条。所有 `text` 字段的 `max_length` 之和不超过 20000。这只是单项约束：结果单整体按 D5 的规范 JSON 字节数另判 128 KiB 总限，字段各自合法时整体仍可能超限。`observation`：`null` 或 `{ days: 1–90 }`，本期只保存、显示，不生效。

**加载校验**（`core/deliverables/`）：schema → 检查器名按自有键在登记表里查（`Object.hasOwn`，`constructor` 之类原型属性不算登记）→ 参数按该检查器的 schema 校验 → 检查器的交叉校验（`required_fields` 列的字段必须存在）→ 至少一条 `review` 阶段的检查（否则没人验收）→ 全部字符串里不能有已登记密钥值或高置信疑似密钥（不回显）。已登记值的名单由调用方传入，与账本写入时 `hub/ledger/scrub.ts` 约 187–189 行用的登记名单相同（中枢注入），不能只靠 `core/ledger/redact.ts` 的高置信规则。任一失败，建任务返回 `invalid_deliverable`，`details.problems` 逐条给出路径与说明；文件不存在返回 `unknown_deliverable`。

**版本**：对补齐缺省值后的内容做键排序的规范 JSON，取 SHA-256 前 16 位十六进制。不用手写版本号——忘了改号会让两份不同内容挂同一个版本。

**固定**：中枢把 `{ name, version, spec }` 写进 `task.created` 载荷的 `deliverable`，调用方不能提供；投影存入 `tasks.deliverable_json`。之后校验、表单、检查只用这份副本。因为加载时已拒绝含密钥值的约定，写入前的名单替换不会改动副本，版本与内容始终对得上；store 仍校验"交付任务的 `task.created` 必须带副本，且副本按同一算法算出的版本等于记录的版本"。

**体检**：`raindown doctor` 逐个加载约定，报告不合法的文件名与原因，合法的照常列出。

不加会坏什么：没有约定文件，"交什么才算数"只能写在目标里，缺项无从机器判断；不固定副本，改约定会让已经在做的任务突然多出必填项。

### D3 检查器登记表

`core/deliverables/checkers.ts`：

```ts
interface CheckerDef<P> {
  id: string                    // 约定文件里引用的登记名
  label: string                 // 页面上显示的名字
  phase: 'intake' | 'review'    // intake：交结果当场跑，不过就拒收；review：入账后跑
  params: z.ZodType<P>          // strict，只能是数据
  crossCheck?(params: P, spec: DeliverableSpec): SpecProblem[]
  run(sheet: NormalizedSheet, params: P, spec: DeliverableSpec): CheckOutcome
}
type CheckOutcome =
  | { outcome: 'pass' }
  | { outcome: 'fail'; problems: SheetProblem[] }   // 只有 intake 检查器会给
  | { outcome: 'needs_human'; prompt: string }       // 只有 review 检查器会给
export const CHECKERS = { required_fields, human_confirm }
```

- `required_fields`（intake）：`params.fields` 1–20 个字段名；字段缺失、文本 trim 后为空、证据列表为空都算缺；数值 `0` 是有效值。
- `human_confirm`（review）：`params.prompt?` ≤200 字；总是 `needs_human`。

本期只登记这两个。review 结果只有"需要人看"，因此结果单入账后一律停在 `verifying` 等使用者签收或退回；**中枢自动签收、自动退回不在本期**，随第一个真实的自动检查器（例如合并请求状态）一起设计，届时再定中枢决定的授权与事件校验。

不加会坏什么：检查写成任意命令或地址，约定文件就成了执行入口；不做登记表，后续每加一种检查都要改约定格式。

### D4 领取是独立的记录

事件 `task.claimed`（只对交付任务；`queued → running`；写 `started_at`，不增加 `attempt`）：

```ts
{ claim_id: string,             // 'c-' + 16 位十六进制，中枢生成
  claimant: string,             // 领取人身份；事件的 actor 必须与之相同
  credential: { kind: 'user' }, // 用哪份凭据；add-role-claims 加 { kind: 'role', role, credential_id }
  due_at: string | null }       // 截止时间；本期恒为 null
```

投影表：

```sql
CREATE TABLE IF NOT EXISTS task_claims (
  claim_id        TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  claimant        TEXT NOT NULL,
  credential_json TEXT NOT NULL,
  due_at          TEXT,
  claimed_at      TEXT NOT NULL,
  claimed_seq     INTEGER NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('active', 'ended')),
  ended_at        TEXT,
  ended_seq       INTEGER,
  end_reason      TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS task_claims_active ON task_claims (task_id) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS task_claims_task ON task_claims (task_id, claimed_seq);
```

- **结束**：本期只在任务进入终态时结束——`apply` 在 `task.accepted`、`task.failed`、`task.cancelled` 时把该任务的有效领取置为 `ended`，`end_reason` 取 `done / failed / cancelled`。`end_reason` 为 `failed`、`cancelled` 的领取（以及下个变更的接管、撤销）在交结果查键之前就返回 `claim_inactive`；只有仍 `active` 与正常结束（`done`）的领取可以取回旧回执。
- **持有者不变式**（只对交付任务）：处于 `running / verifying / blocked` 时恰有一条有效领取。托管任务保持现有规则（只有"解除卡住回到运行"要求活动租约）。
- **本期身份固定为本人**：交付任务的 `owner`、领取人 `claimant` 与凭据本期只能是 `user` 与 `{ kind: 'user' }`；交结果、提问、报卡住、报失败必须来自当前有效领取的领取人；回复、取消与手动重试只能由本人作出。store 按这些固定值核对，不只比对事件 actor 与事件里自报的 `claimant`（两个伪造值相等也不能通过）；重放沿用同样校验。
- **本期领取规则**（交付服务的 `claimPolicy`）：只有身份 `user` 能领；任务须为 `queued`；同一人对自己仍持有的任务重复领取，返回现有领取（`claimed: false`），不写事件；别人持有返回 `already_claimed`；其他状态返回 `not_claimable`。

不加会坏什么：做成任务上的一个字段，就记不下"谁领过、哪次失效了"，下个变更的换手、超时只能覆盖历史；唯一部分索引让"同时领只有一个成功"由数据库保证。

### D5 结果单、提交顺序与回执

**请求**（`raindown_report`，交付任务；任何状态都必须带 `claim_id`）：

```ts
{ id, claim_id,
  status: 'ready',
  summary: string,                                    // 结论，1–2000 字
  fields: Record<string, string | number | string[]>, // 文本/选项为字符串，数值为数字，证据为字符串数组
  idempotency_key?: string }                          // 1–200
```

证据引用写法（中枢不去取）：`http(s)://…`（≤2048）、`commit:<7–64 位十六进制>`、`path:<相对路径>`（不以 `/` 开头、不含 `..`，≤512）。

**规范化**：按固定副本的字段顺序转成数组 `NormalizedField[]`：`{ name, type: 'text', text }`、`{ name, type: 'choice', choice }`、`{ name, type: 'number', number }`、`{ name, type: 'evidence', refs: { kind: 'url' | 'commit' | 'path', ref }[] }`；没填的字段不出现。用数组是为了脱敏路径能用现有的 `*` 通配。

**处理顺序**（交付服务；读、判、写之间不 `await`）：

1. **认证与授权**：路由已拒绝派工令牌（`forbidden`）；本期只有身份 `user` 可以继续，其他一律 `user_only`（集中在 `actorPolicy`）。任务不存在或不可见一律返回现有的 `not_found`（404）。优先核实令牌身份、任务种类和领取归属，再做会泄露约定的校验：授权通过之前不返回任何字段问题、版本、键是否存在等信息，同一个无权身份对"键命中""键未命中""字段有误"三种请求得到相同的回复。
2. **确定领取**：这一步只先取出并校验 `claim_id`（缺失或格式不对仍是 400），整份上报的解析放在领取核对之后，所以别人的、别的任务的或已失效的领取对字段有误和格式正确的请求得到同一个回复。`claim_id` 必须是本任务的一条领取（否则 `claim_not_found`），其领取人和凭据必须与调用者一致（否则 `not_claimant`）。领取 `end_reason` 为 `failed`、`cancelled`（以及将来的接管、撤销）时，在查键前返回 `claim_inactive`；只有 `active` 与正常 `done` 的领取继续下一步。所以同一人失败后重领，上一轮迟到的请求（不论带旧键、同内容还是不同内容）都探知不到旧提交，也结束不了新一轮；新领取复用同一个键可以成功。
3. **规范化与查重**：按固定副本规范化。**记录**结构问题（未知字段、类型不对、超长、选项不在列表、证据写法不合法、结构化值含密钥），有结构问题时**禁止查键**（无效字段不能被规范化丢掉后误命中旧单），直接进入第 4 步收集其余问题。结构合法时算 `digest = sha256(规范 JSON {summary, fields})`，提交键 = 带键时 `'k:' + sha256(idempotency_key)`、不带键时 `'d:' + digest`（两类分开编码，存的都是摘要，不存原始键），按 `(task_id, claim_id, submit_key)` 查：命中且 `digest` 相同 → 返回那份提交的回执（`duplicate: true`、当前决定），不写事件，不管任务现在是 `verifying`、`running`（已退回）还是 `done`；命中但 `digest` 不同 → `submission_conflict`。只有结构合法的请求才可能取回旧回执。
4. **新提交**：要求这次领取仍有效（否则 `claim_inactive`）、任务 `running`（否则 `not_running`）；跑 intake 检查器，把第 3 步记录的结构问题与必填问题**按字段去重后一次返回**：任何一条存在 → `submission_rejected`（422，退出码 1；`details.problems` 逐条 `{ field, label, code: 'missing' | 'invalid' | 'unknown_field' | 'secret_suspected', message }`，含密钥的值不回显），**不写事件**。结构化值含密钥也走这个外层错误码，`secret_suspected` 只作为问题里的 `code`（现有同名顶层错误码是 400 用法错误，不用于交结果）。否则跑 review 检查器，一次 `appendMany` 写 `task.submitted`（`running → verifying`）与 `task.checked`（全部检查的结果，必须与固定副本的检查一一对应），返回回执。

**"同内容同回执"按提交键区分**：不带键时内容相同即同键；带键时按键。所以：两次都不带键、内容相同 → 同一份回执（包括已被退回的那份，回执里有退回原因）；换一个新键原样再送 → 算新提交，可以原样再送审。网页每次渲染表单生成一个新的隐藏键：双击只入账一次，退回后打开的新表单算新提交。不另做"跨键再按内容查一遍"。

**事件**：

| 事件 | 载荷 | 写入者 | 状态 |
|---|---|---|---|
| `task.submitted` | `submission_id`（`s-` + 16 位十六进制）、`claim_id`、`submit_key`、`digest`、`summary`、`fields`、`deliverable_version` | 领取人 | `running → verifying` |
| `task.checked` | `submission_id`、`results: { index, checker, phase, outcome, problems?, prompt? }[]` | `hub` | 不变 |
| `task.accepted` | `submission_id`、`self_confirmed`、`note?`（≤2000） | 负责人 | `verifying → done`，写 `finished_at` |
| `task.returned` | `submission_id`、`reason`（1–2000） | 负责人 | `verifying → running` |

**投影表**：

```sql
CREATE TABLE IF NOT EXISTS task_submissions (
  submission_id       TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL,
  claim_id            TEXT NOT NULL,
  submitted_by        TEXT NOT NULL,
  submit_key          TEXT NOT NULL,
  digest              TEXT NOT NULL,
  summary             TEXT NOT NULL,
  fields_json         TEXT NOT NULL,
  deliverable_version TEXT NOT NULL,
  submitted_at        TEXT NOT NULL,
  submitted_seq       INTEGER NOT NULL,
  checks_json         TEXT,
  state               TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'returned', 'void')),
  decided_by          TEXT,
  decided_at          TEXT,
  decided_seq         INTEGER,
  self_confirmed      INTEGER,
  decision_text       TEXT,
  UNIQUE (task_id, claim_id, submit_key)
);
CREATE INDEX IF NOT EXISTS task_submissions_task ON task_submissions (task_id, submitted_seq);
```

任务在 `verifying` 时被取消，待定提交置为 `void`。

**回执**（`submissionReceipt`）：`{ task_id, claim_id, submission_id, state, duplicate, status /* 任务当前状态 */, checks, decision?: { by, at, self_confirmed?, text? } }`。永不写出原始密钥或明文提交键。回执和 delivery 视图不带 submit_key/digest，原始事件仍含两种摘要。开放多角色读取前必须对详情、事件查询和流逐一授权、过滤（完整详情与分页带账本事件，见 `core/ledger/protocol.ts` 约 587–599、620–642 行，`core/ops/tasks.ts` 约 120 行直接输出事件，`hub/ledger/routes.ts` 约 117–188 行与 `hub/server/events.ts` 约 17–31、73–79 行可读历史与事件流）。

**大小**：结果大小以规范 JSON 的 UTF-8 字节数统一判定，明确 128 KiB 为整体限额，字段分别合法仍可能超总限。网页用 multipart/form-data，另限传输开销，解析前有硬上限。不得宣称所有组合都能放下。超限返回 `submission_rejected`（问题指向整单），不写事件。接口请求体与网页表单都先过各自的硬上限再解析。托管上报的 32 KiB 不变。

不加会坏什么：没有 `task_submissions`，"同一个键、不同内容报冲突"只能每次扫事件；不能用 `tasks.idempotency_key`，它整表唯一且只表示建任务，一张任务会有多次提交。

### D6 同一个上报入口，两套解析器

- **托管解析器保持严格不变**：现有 `workerReportRequest`（`ready` 必须有 1–5 个网址、不认识 `claim_id` / `fields` / `idempotency_key`）继续用于托管路由、`task.reported` 事件和节点待消费报告。托管上报带 `fields`、只带 `fields`、两者都带、两者都没带，都在核对分支和 PR 之前 `invalid_arguments`，不写事件、不查 GitHub。有效的托管 `ready` 仍做分支核对与写入前的并发复查。
- **交付解析器** `deliveryReportRequest`：所有状态必须带 `claim_id`；所有状态禁止 `handback` 与 `deliverables`（提示改用结果单字段）；`fields`、`idempotency_key` 只给 `ready`；`question` 必填 `question`、`options` 与 `recommended`：`options` 为 2–8 个标签互异且各有说明的选项，`recommended` 必须是其中一个标签；中枢把 `question` 映射为 `text`，原样保留选项和推荐项，写入 `task.blocked.question`（即现有 `task.ts` 约 611–629 行的完整 `reportQuestion`）；缺推荐项或标签不匹配时返回 `invalid_arguments`，不写事件；其他状态不要求推荐项；`blocked` 要 `missing`、`tried`；`failed` 要 `reason`；`progress`、`dropped` 解析通过但服务返回 `report_status_unsupported`（不要求中途报进度；"无需处理"等于没交付也算完成，违背"做事的不验收"，应改报失败或请使用者取消）。
- **接口协议**（写进 1C.3）：tasks-report 的公开请求与成功响应各为托管、交付严格格式的联合，路由按可信任务种类选对应分支，托管事件和节点只用原格式。交付请求体不含 id，由操作从文件取 id 放路径。交付新提交返回正整数 seq 与回执，重复返回 null 与回执。经真实 HubClient 核对两种响应，生成请求和响应 schema。
- **操作输入**：`raindown_report` 的操作顶层仍是对象，取两种格式字段的合并输入（1C 定义，5B 接到操作上）；现有 `workerReportInput` 保留严格托管语义，或把 `packages/hub/test/worker-report.test.ts` 约 128–147 行的原断言等强迁到严格解析器上。中枢在认证后读出任务种类，再选对应解析器。
- **路由**：先认证；派工令牌只能访问自己的托管任务（现有规则），对交付任务 `forbidden`；然后按种类分流。交付分支先过解析前的硬上限，再按 D5 的规范 JSON 字节数判 128 KiB 整体限额；本期不做按领取的限额（只有本人能交）。
- **其他状态的写入**（都要求本次领取有效、任务 `running`，`claim_id` 是已结束的领取一律 `claim_inactive`）：
  - `question` → `task.blocked{ reason: 'question', message: summary, question, basis: 'reported', no_delegate: true }`
  - `blocked` → `task.blocked{ reason: 'other', message: summary, missing, tried, basis: 'reported', no_delegate: true }`
  - `failed` → `task.failed{ message: reason }`（只能从 `running`，所以不会留下待验收的结果单；领取随之结束）
- **返回**：托管照旧 `{ seq, attempt }`（正整数）；交付新提交返回 `{ seq: 正整数, submission }`，重复提交返回 `{ seq: null, submission }`；提问、卡住、失败返回 `{ seq: 正整数 }`。

### D7 回复、取消、重试、收件箱、主管与策略

- **回复**（`replyTask`，含收件箱"回复"与网页）：交付任务在同一批里写 `task.replied` 与 `task.unblocked{ reply_id }`（`blocked → running`），不重新排队；回复随即标为已送达（`hub/ledger/apply.ts` 约 181–189 行同批已置 delivered），领取人在 `task_show` 看到问题与回答。只有使用者能回复，规则不变。`core/ops/tasks.ts` 约 252–255 行的回复输出按种类分支：交付任务输出"回复已送达，任务继续进行"；托管保留"已带着回复重新排队""将在节点下一次续约时送达"两种（5B 改）。
- **取消、重试的身份**：`task_cancel`、`task_retry` 仍是公开的工具。对交付任务，服务层统一要求真实的 `user`；已有的上游错误（唤醒绑定的项目不符、派工令牌作用域、节点作用域等）照旧优先返回，交付分支的本人检查在它们之后，返回 `user_only`。托管任务的权限照旧。
- **取消**：交付任务在任何非终态直接写 `task.cancelled`（不带 `result`、`node_id`），不走 `task.cancel_requested`；待验收的结果单作废，卡住条目关闭。
- **重试**：先保留作用域校验，再分种类；`hub/ledger/tasks.ts` 约 1136–1165、1185–1199 行的托管角色与主管原因限制留在托管分支。只允许 `failed` 的交付任务手动重试，写 `task.requeued{ reason: 'manual' }` 回 `queued`；跳过托管任务的角色与策略读取；需要重新领取（新领取编号不同，旧编号的请求一律 `claim_inactive`）。
- **收件箱**：交付任务的手动重试**不产生**"第 N 次派工"提醒（`onRetry` 跳过交付任务）；关闭表加 `task.accepted → task_done`，重试提醒与卡住条目的两处补偿核对（即时与重启后）都把 `task.accepted` 认作终态。交付任务卡住条目的来源写"领取人上报"，`other` 时正文依次写来源、缺什么、试过什么、概述：缺什么、试过什么各有上限（按 UTF-16 长度计，与渠道截断同一种计量；超出时在完整字符处截短并标明已省略，完整内容在任务详情），来源与两项的最坏总长不超过收件箱条目、手机单条，以及默认提前发送条数（5 条）的合并推送里每条分到的长度，概述排最后，被截也不影响前三项。所以收件箱条目、单条推送和不超过 5 条的合并推送里三项都完整可见；超过 5 条的合并推送每条只显示开头并以省略号结尾，完整内容看收件箱条目或任务详情；标题与正文不引用角色、执行器、节点。
- **主管只看托管任务**：限于代答候选、唤醒输入、投影统计与报告分类——这几处只处理托管任务；本期没有实现角色读隔离，主管仍能经详情和列表读到交付任务。交付任务的卡住事件带 `no_delegate: true`，代答候选判定也显式排除交付任务（两道），`hub/supervisor/report.ts` 不把交付任务归为"未知执行器"。启用代答的项目里，交付任务的提问直达使用者，不触发主管唤醒、不代答；托管任务照旧可代答。主管本身的清理（唤醒、代答、合并代办等）等替代能力落地后另起变更，按能力拆，不按目录整删。
- **策略变化**：`hub/policy/service.ts` 的扫描只看托管任务，`task.policy_changed` 只写给托管任务（规格同步限定）。交付任务的 `task.created` 仍固化授权依据（创建者、来源、策略版本），满足"授权依据"要求。

### D8 签收与退回

- `POST /v1/tasks/:id/accept`、`POST /v1/tasks/:id/return`，路由挂 `userOnly()`。命令行、网页、接口**都必须带 `submission_id`**（从 `task show` 或页面取得）：不是当前待验收的那份 → `stale_submission`；任务不在 `verifying` → `not_verifying`。这样对第一份的签收重试不会签掉没看过的第二份。
- 签收人必须是合同的负责人（本期即 `user`）。被签收的提交必须已有 `task.checked` 记录。
- 签收写 `task.accepted{ submission_id, self_confirmed, note? }`，`self_confirmed` 由中枢按"提交人 === 签收人"算出，store 复核；退回写 `task.returned{ submission_id, reason }`，`reason` trim 后必填。退回后任务回 `running`，领取不变，等一份新的结果单。
- 本期交和签都是使用者本人，所以总是"本人确认"——如实记录，不冒充独立验证。

### D9 状态机与账本校验

- **转换表**：`TASK_TRANSITIONS.verifying` 加 `running`；其他现有边（含 `blocked → done`、`done | failed → queued`）不变。七个状态不变。
- **事件规则**：`task.claimed {queued → running}`、`task.submitted {running → verifying}`、`task.checked {verifying, 不变}`、`task.accepted {verifying → done}`、`task.returned {verifying → running}`。`verifying → running` 只能由 `task.returned` 触发。
- **先核种类、再判状态**（store 的 `validateAt`，对已存在的任务）：交付任务**只接受**下列事件，其余一律 `wrong_task_kind`。名单只用于作用域为 task 的事件：按事件作用域为 task 的集合核种类，`inbox.item_created / closed` 等作用域为 `none` 的事件即使带任务编号也不受此限（否则条目开不出、关不上，重建也会失败）；PR 订阅等托管事件照旧按种类检查。允许的事件：`task.claimed`、`task.submitted`、`task.checked`、`task.accepted`、`task.returned`、`task.blocked`（只从 `running`；`reason` 为 `question` 或 `other`；必须 `basis: reported`、`no_delegate: true`；允许解析器补出的 `lease_held: false`，拒绝 `lease_held: true`、`prior_reason` 及其余节点字段（`node_id`、`session`、`tail`、`request_id`、`approval_fingerprint`、`decision_id`、`request`、`diff_stat`）；复用已有 `no_delegate` 并强制 `true`）、`task.replied`（`kind: text`）、`task.unblocked`（必须带 `reply_id`）、`task.failed`（只从 `running`；只带 `message`）、`task.cancelled`（不带 `result`、`node_id`）、`task.requeued`（`manual`，只从 `failed`）。托管任务对五个交付专用事件一律 `wrong_task_kind`。
- **身份与关联**（按 D4 的本期固定值核对，不只比对自报字段）：交付任务 `task.created` 的 `owner` 为 `user`；`task.claimed` 的 actor 与 `claimant` 都是 `user`、凭据为 `{ kind: 'user' }`，且该任务没有有效领取；`task.submitted` 的 actor 等于该领取的领取人、`claim_id` 是本任务的有效领取、`deliverable_version` 等于固定副本的版本、`(claim_id, submit_key)` 未用过；`task.checked` 只能由 `hub` 写，`submission_id` 是本任务待定提交，结果必须与固定副本的检查逐条对应（序号、检查器、阶段齐全），不能仅凭结果非空；`task.blocked`、`task.failed` 的 actor 是当前领取人；`task.replied`、`task.cancelled`、`task.requeued` 的 actor 是 `user`；`task.accepted / returned` 的 actor 等于负责人、`submission_id` 是本任务待定提交且已有检查记录，`self_confirmed` 与身份推导一致。
- **持有者**：交付任务 `running / verifying / blocked` 必须有有效领取（`task.unblocked` 按种类核验：托管看租约，交付看领取）。
- **并发与回滚**：中枢写入是单进程同步事务，服务层读、判、写之间不 `await`；上面的校验在事务内逐条执行，一批中任何一条不合法，整批回滚。

### D10 投影、重建、脱敏与旧账本

- `PROJECTION_TABLES` 加 `task_claims`、`task_submissions`；`PROJECTION_KEYS` 为 `claim_id`、`submission_id`；没有软状态列，但 `hub/ledger/schema.ts` 约 24–39 行的 `SOFT_COLUMNS` 是完整的 Record，两张新表各填空数组。`tasks` 加列 `kind TEXT NOT NULL`、`deliverable_json TEXT`。
- **旧账本**（随 1B 生效，因为 1B 就写入不兼容的结构）：不做迁移。本版本的账本改名为 `state/ledger.db`（`core/src/home.ts` 的 `ledgerDb`）。旧版本用过的 `raindown.db`、`flow.db` 及其附属文件（名字以 `raindown.db-`、`flow.db-` 开头，如 `-wal`、`-shm`、`-journal`）**只按文件名判断，永远不打开、不读取内容**：core 导出纯文件名检查（`findLegacyLedgerFiles` / `checkNoLegacyLedger`），读 `state/` 的目录项、不跟随链接，悬空链接、零字节文件、只剩日志没有主文件都算"有旧文件"。中枢在取得单实例锁后、初始化令牌和打开账本前调用它；有旧文件就释放锁、返回 `ledger_incompatible`，即使 `ledger.db` 已存在也拒绝。提示写给不懂技术的使用者：这个数据目录是旧版本建的，新版不能接着用；请换一个新的数据目录（说明怎么设 `RAINDOWN_HOME`）；旧文件原样保留，没有被改动；并列出发现的旧文件名。原来"只有 `flow.db` 时提示改名成 `raindown.db`"的分支并入这条拒绝，不再给迁移命令。新账本按原方式正常打开，损坏、日志恢复交给 SQLite 自己处理，不预先判断。`raindown doctor` 复用同一文件名检查（由 CLI 注入，core 不反向依赖 hub），不打开数据库。
  - **为什么换文件名而不探测内容**：曾用只读连接探测旧库的表结构，但"看"旧库与"开"旧库用的是两套办法，符号链接、`..` 路径、日志先于主文件、临时目录故障等情形都能让两者落到不同的文件或得出不同结论，旧库被改写或新库被误拒。换文件名后，旧文件不经任何 SQLite 连接，从结构上排除这类不一致。
  - **不防故意为之**：有人手工把旧库改名成 `ledger.db`，或做一个指向旧库的 `ledger.db` 链接，不在保护范围内。
- **重建一致**：现有 `packages/hub/test/ledger-property.test.ts` 的"增量 == 重建"比较覆盖新表；生成器加入交付事件。
- **密钥**：
  - 结构化值——约定副本、`context`、`parent`、证据引用、选项值、`idempotency_key`——里出现已登记密钥值或高置信疑似密钥时拒绝（建任务 `invalid_deliverable` 或请求错误；交结果外层 `submission_rejected`、问题 `code: 'secret_suspected'`），不回显该值。已登记值的名单与账本写入用的相同，由中枢注入。这样写入前的名单替换永远不会改动这些值，版本和提交键都不受影响。
  - 自由文本——`task.submitted` 的 `summary` 与 `fields.*.text`、`task.returned.reason`、`task.accepted.note`——按现有做法脱敏（`hub/ledger/scrub.ts` 的 `FREE_TEXT_FIELDS`），并在同文件的长度表里登记上限；`digest` 在脱敏前计算，所以原文重交仍能命中。交付合同的 `goal` 走现有 `checkContractSecrets`。
  - 测试核对原始事件、投影、失败回显与重试四处；用不匹配任何正则的已登记测试值验证，不能只测常见密钥样式。

### D11 阶段与看板分列

- `taskStageSchema` 加 `unclaimed`（"待领"）。
- 交付任务的阶段**在托管的派工折叠之前**判断（未结束时取第一条满足的）：`blocked` → `waiting-human-answer`（提问与其他卡住都由使用者解开）；`queued` → `unclaimed`；`verifying` 且最新提交待定、有 `needs_human` 检查 → `waiting-human-review`；其他 → `working`。只看最新一份提交，旧的已退回提交不影响。
- 纯函数 `boardColumn(task, stage)`：`waiting_you`（等人授权 / 回答 / 审阅）、`todo`（待领、排队）、`doing`（其他未结束）、`done`（`done / failed / cancelled`）。列名：等你、待领、进行中、完成。
- **看板取数**：未结束任务全部显示；完成列取最近 50 张，按 `finished_at` 倒序，项目筛选在截断之前做（store 加对应查询，不能用列表第一页凑）。卡片"谁在做"：交付取有效领取的领取人，托管取当前派工的节点与执行器。

### D12 "只给使用者本人"的操作

- `Operation` 加 `userOnly?: true`。带标记的七个操作：`task_accept`、`task_return`、`task_reply`、`task_unsubscribe`、`kb_proposals_accept`、`kb_proposals_reject`、`resource_transfer`。`inbox_act` **不标**：它按动作授权（非本人可以忽略自己发起的条目，主管可以撤回本项目的提问），整项隐藏会改变主管行为。
- **效果**：
  1. MCP 服务在任何会话都先过滤掉带标记的操作，再建立按名查找表：三类会话都不列出且不能按名调用本人专用操作。未绑定和普通唤醒仍列出 inbox_act，派工绑定仍不列出，直接调用返回 unknown_tool。reply 唤醒仍受写操作限制。派工绑定的六个工具名单（`core/ops/binding.ts` 约 47–71 行）不变，不为本节测试给派工令牌开放收件箱。
  2. 命令行运行时 `run` 开头调用 `requireUser(ctx)`（`via === 'cli'` 且 `actor === 'user'`，否则 `user_only`），替换各自手写的判断。
  3. 有中枢路由的（签收、退回、回复、取消订阅）由 `ENDPOINTS` 定义上的 `userOnly: true` 统一挂 `userOnly()`（1C 在 `core/ledger/protocol.ts` 约 1346–1355、1668 行的 `EndpointDef` 上加 `userOnly?` 字段，避免额外属性类型错误）；本地操作（提案接受与拒绝、资源转移）不为此新造路由。
- **守卫测试**（不靠两张人工名单互相核对）：
  - 先用合法本人 CLI 输入和记录请求的临时中枢验证四个接口的实际命中及标记，必须断言四个都被命中。另从 RAINDOWN_TOOL_ACTIONS 独立检查决定类映射，5A 只核已注册操作，5B 再核新增两项。用非本人及三类会话验证拒绝和无写入。删除任一标记时守卫必须失败。（决定类映射指映射到 `task.reply`、`proposal.decide`、`resource.transfer`、`delivery.decide` 的工具；`task_unsubscribe` 没有策略动作，本期不新增，由接口命中核对守住。）
  - 三类会话的列表与按名调用见上面第 1 条；
  - 中枢：user token 声明 `X-Raindown-Actor: claude` 调用签收、退回、回复，均 403 `user_only` 且不写事件；
  - 保留现有"直接调用被拒、拒绝后无副作用"的断言（`packages/mcp/test/server.test.ts`、`packages/cli/test/mcp-parity.test.ts`、`task-reply.test.ts` 相应调整）。
- 报错写明怎么改："新增只给本人的操作，在定义里加 `userOnly: true`"。

### D13 操作、命令、接口、策略动作与错误码

| 操作 | 命令 | 输入 | 输出 | 接口 | 本人专用 | 策略动作 |
|---|---|---|---|---|---|---|
| `task_create` | `raindown task new <goal>` | `workspace`、`goal`、`deliverable?`、`owner?`、`context?`、`parent?`、`idempotency_key?` | `{ task, created }` | `POST /v1/delivery-tasks` | 否 | `delivery.create` |
| `task_create_managed` | `raindown task create --file` | 现有托管合同 | 现有 | `POST /v1/tasks` | 否 | `task.create` |
| `task_claim` | `raindown task claim <id>` | `id` | `{ task, claim, claimed }` | `POST /v1/tasks/:id/claim` | 否 | `delivery.claim` |
| `raindown_report` | `raindown report --file result.json`（文件含 `id`、`claim_id`、`status`、`summary`、`fields` 等全部输入） | 两种格式的合并输入（交付请求体不含 `id`，由操作从文件取 `id` 放进路径） | 托管 `{ seq, attempt }`；交付新提交 `{ seq, submission }`、重复 `{ seq: null, submission }`、其他状态 `{ seq }` | `POST /v1/tasks/:id/report` | 否 | — |
| `task_accept` | `raindown task accept <id> --submission-id <sid>` | `id`、`submission_id`、`note?` | `{ task, submission }` | `POST /v1/tasks/:id/accept` | 是 | `delivery.decide` |
| `task_return` | `raindown task return <id> <reason> --submission-id <sid>` | `id`、`reason`、`submission_id` | `{ task, submission }` | `POST /v1/tasks/:id/return` | 是 | `delivery.decide` |
| `task_show` | 已有 | 已有 | 加 `delivery: { deliverable, claims[], submissions[] } \| null` | 已有 | 否 | — |
| `task_list` | 已有 | 加 `kind?` | 列表项已有 `stage` | 已有 | 否 | — |

- `task_create`（交付）、`task_claim` 是给 agent 的能力，生成 MCP 工具；本期中枢只接受 `user`（集中在交付服务的 `actorPolicy`）。它们没有本地绑定改写（绑定会话照旧由中枢裁决）。
- **策略识别**（`core/policy/actions.ts`）：命令前缀 `raindown task new` → `delivery.create`、`raindown task claim` → `delivery.claim`、`raindown task accept` / `return` → `delivery.decide`；`raindown task create` 仍为 `task.create`。工具映射（`RAINDOWN_TOOL_ACTIONS`）：`task_create` → `delivery.create`、`task_create_managed` → `task.create`、`task_claim` → `delivery.claim`、`task_accept` / `task_return` → `delivery.decide`；三个新动作随之进入 `GUARDED_ACTIONS`。旧名规则 `tool:mcp__flow__task_create` 按现有归一规则指向新的 `task_create`（交付）；它对托管新工具 `task_create_managed` 的限制由 D0 的旧名匹配保住，不能指望归一规则。人工验收仍由本人身份硬性限制，策略识别和隐藏工具都不能替代它。
- **创建防重**（两个入口相同）：先核权限（交付入口先走与托管入口相同的上游检查——reply 唤醒返回 `reply_only_wake`、唤醒绑定的项目不符返回 `workspace_mismatch`——再由 `actorPolicy` 返回 `user_only`）；查到同一幂等键的已有任务时，核可见范围、项目与种类——同种、同项目 → 返回原任务（不重读约定文件，所以约定被删后重试仍成功）；跨种类或跨项目 → `idempotency_conflict`（409），不返回原任务。保留前缀（`supervisor:`、`task-proposal:`、`merge:`）不能用于交付任务。新建时核实项目存在（`unknown_workspace`）、父任务存在且同项目（`parent_not_found`、`workspace_mismatch`）、固化授权依据；异步读完约定后同步复查键和父任务再写。
- **命令行错误输出**：失败时 `human` 不运行，所以 `submission_rejected` 的错误 `message` 本身逐行列出"字段名：问题"；`--json` 保留结构化的 `details.problems`。`report` 的说明文字改为"向中枢上报托管任务的进展，或交付任务的结果单、提问、卡住与失败"。
- **新错误码**（登记进 `core/ledger/protocol.ts` 的错误表，均为 `failure`，退出码 1）：`unknown_deliverable`(404)、`invalid_deliverable`(422)、`owner_not_allowed`(403)、`wrong_task_kind`(409)、`not_claimable`(409)、`already_claimed`(409)、`claim_not_found`(404)、`not_claimant`(403)、`claim_inactive`(409)、`submission_rejected`(422)、`submission_conflict`(409)、`report_status_unsupported`(422)、`not_verifying`(409)、`stale_submission`(409)、`idempotency_conflict`(409)、`ledger_incompatible`(500)。缺少必填参数（如退回原因、提交编号）是用法错误，退出码 2。任务不存在或不可见一律用现有的 `not_found`（404），不新造错误码；`secret_suspected` 不作为交结果的顶层错误码（见 D5）。
- **使用说明**：新增 `docs/delivery-tasks.md`，写给不懂技术的人：怎么建、领、交、签，默认约定在哪、怎么改、改了影响哪些任务，哪些操作 agent 现在做不了，观察期本版本不生效。

### D14 网页

都在 `/ui` 之下。**每个路由自己**检查会话；每个 `POST` 先检查同源 Origin 与会话，通过后才读表单。身份固定为 `user`、渠道 `web`。用普通 HTML 表单（不需要脚本），交结果的表单用 `multipart/form-data`；成功 303 跳回任务页；失败 422 重渲染同一页，保留已填内容，问题标在对应字段旁。失败表单不得把敏感原值写回 HTML、隐藏字段或错误详情：被判为疑似密钥的字段清空并标出问题。表单里结果单字段一律用 `field.<name>` 命名，控制字段用 `_summary`、`_key`、`_claim`、`_submission`、`_reason`，两者不会冲突。结果单大小按 D5 的规范 JSON 字节数判 128 KiB 整体限额；表单另限传输开销，解析前有硬上限。

| 路径 | 内容 |
|---|---|
| `GET /ui/board?workspace=` | 四列：等你、待领、进行中、完成（D11 的取数规则）；卡片：目标、项目、种类、阶段、谁在做、更新时间 |
| `GET /ui/tasks/new` | 项目（下拉）、目标、交付约定（只列合法的，显示标题与版本）、上下文引用（一行一条）、父任务 |
| `POST /ui/tasks` | 建交付任务 |
| `GET /ui/tasks/:id` | 合同、约定副本（观察期旁注明"本版本不生效"）、领取记录、结果单与检查结果、谁领谁交谁签（"本人确认"）、当前可用的动作；托管任务只读显示合同、状态、派工 |
| `POST /ui/tasks/:id/claim` | 领取 |
| `POST /ui/tasks/:id/submit` | 交结果；按副本生成：短文本→文本框（带长度上限），选项→单选，数值→数字框，证据→多行文本框（一行一条）；隐藏 `_claim` 与每次渲染新生成的 `_key` |
| `POST /ui/tasks/:id/reply` | 回答提问或卡住 |
| `POST /ui/tasks/:id/accept`、`/return` | 签收、退回（原因必填）；隐藏 `_submission` |
| `POST /ui/tasks/:id/cancel` | 取消 |

页头加"看板""需要我的"（现有 `/ui`）。不写内联脚本和样式；动态文字走 JSX 转义并先 `redactSecrets`。

**看板的三种排列**（使用者定：三种都做，按喜好切换）。分组始终是 D11 的四组（等你、待领、进行中、完成），取数相同，只是摆法不同：

- `list`（缺省）：要使用者处理的置顶，每张卡片带直达任务页对应动作的入口；其余按 进行中、待领、完成 排成一行一条的清单。手机上原样可用。
- `columns`：四组并排成四列；窄屏时横向滚动。
- `projects`：一个项目一行，行内四组并排；没有任务的项目不出现。

切换与记忆：看板页头有三个切换链接，指向 `/ui/board?layout=<值>`（保留当前的项目筛选）。带合法 `layout` 的请求按它渲染，并写一个只记排列的 cookie（`rd_board_layout`，`Path=/ui`、`SameSite=Lax`、`HttpOnly`、一年）；不带参数时读 cookie；都没有或值不合法时用 `list`，不合法的值不写 cookie、不报错。排列只是显示偏好，不进账本、不进配置文件。三种排列都由服务端渲染，只用 `app.css` 里的类，不引入脚本。

### D15 留给下个变更（`add-role-claims`）的边界

- D4 的独立历史、唯一有效领取、编号、凭据、截止时间够用。换手要在同一事务内结束旧领取、决定旧待验收单的去向、重排或建新领取，不能在 `running` 时单独结束旧领取。超时按请求时刻判定，重放只用事件里记下的决定，不读当前时钟。代交时分别记录"谁处理"与"用了谁的凭据"，不把共同负责人当成同一提交人。
- "只给 user"集中在 `actorPolicy`、`claimPolicy` 两处，但下个变更**不只是替换这两处**：MCP 对非派工会话隐藏 `raindown_report`、派工会话的名单没有 `task_list`、`task_claim`，角色会话要有自己的工具集合；列表、详情、历史事件与事件流都要按角色过滤，否则能绕开回执保护看到提交键和决定。本期回执和 delivery 视图不带提交键与摘要，原始事件仍含两种摘要；开放多角色读取前必须对详情、事件查询和流逐一授权、过滤。

## Risks / Trade-offs

- **改名与合同拆分的改动面大**（31 个源码文件、18 个测试文件命中合同字段，15 个源码文件、15 个测试文件命中 `task_create`）→ 拆成第 0 节与 1A → 1B → 1C 顺序合并，每步四项检查全过、现有测试不删。
- **本人交、本人签总是"本人确认"** → 如实显示；独立验收等下个变更有了角色。
- **证据引用不去核实** → 本期只记线索；取证属于后面的检查器。
- **旧账本打不开** → 使用者已确认不需要兼容；明确报错、不动数据。
- **观察期字段存在但不生效** → 页面、命令行、使用说明都写明。
