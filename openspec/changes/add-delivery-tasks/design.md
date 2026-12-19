# Design

## Context

现状（路径相对仓库根）：

- **合同与状态机**：`packages/core/src/ledger/task.ts` 的 `taskContract` 只有一种形态，`role`、`executor` 必填；`TASK_TRANSITIONS` 中 `verifying` 只能去 `done / failed / blocked / cancelled / queued`。`taskResult` 要求 `executor`、`node_id`，`task.done` 的载荷就是它（`packages/core/src/ledger/events.ts`）。
- **"进行中必须有人持有"**：`packages/hub/src/ledger/store.ts` 的 `validateAt` 对 `task.unblocked` 要求有活动租约（约 1176 行），否则"running 但无人持有"。这条不变式目前只认租约。
- **节点领任务**：`packages/hub/src/nodes/service.ts` 的 `tryGrant` 遍历 `ledger.queuedTasks()`（约 803 行），按能力和隔离要求挑第一张；`refreshRoles` 也遍历它。
- **上报**：`packages/core/src/ledger/worker-report.ts` 六种状态；`ready` 必须带 1–5 个网址。`packages/hub/src/worker-report/routes.ts` 只认派工令牌（`auth.kind === 'task'`），核对 GitHub PR 与任务分支，只写 `task.reported` 事实，状态由节点在续约时推进。
- **幂等**：`tasks.idempotency_key` 是整张表唯一（`packages/hub/src/ledger/schema.ts`），只用于建任务。
- **阶段**：`packages/core/src/ledger/stage.ts` 由派工（`foldTaskAttempts`）、卡住、上报派生；没有派工的未结束任务只会落到 `queued`，终态为 `null`。
- **回复**：`packages/hub/src/ledger/tasks.ts` 的 `replyTask` 在没有活动租约时写 `task.requeued_with_reply` 把任务送回排队；收件箱反应器（`packages/hub/src/inbox/reactor.ts`）对 `task.blocked` 开条目，对 `task.unblocked`、终态等关闭条目。
- **"只给本人"**：现在靠两处——操作的 `run` 里判断 `ctx.via === 'cli' && ctx.actor === 'user'`（如 `packages/core/src/ops/tasks.ts` 的 `task_reply`），以及中枢路由的 `userOnly()` 中间件（`packages/hub/src/server/auth.ts`）。MCP 服务（`packages/mcp/src/server.ts`）仍会把这些操作列成工具，调用时才返回 `user_only`。
- **身份**：user token 可以用 `X-Raindown-Actor` 声明别的身份（MCP 会话就是 user token 加 `--actor claude` 之类）；只有不声明时身份才是 `user`。
- **网页**：`packages/hub/src/ui/` 服务端渲染（Hono JSX），`/ui` 只有收件箱一页；会话 cookie、Host 白名单、写操作要求同源 Origin，CSP 不允许内联脚本。
- **配置目录**：`raindown init`（`packages/core/src/init.ts`）在 `config/` 下用 `wx` 写入默认文件（策略、巡检、角色模板）并提交到 `config/` 的 git 仓库。

## Goals / Non-Goals

**Goals**
- 不开节点、不开模型：使用者在命令行和网页上完成 建 → 领 → 交（缺项被拒、补齐）→ 退回 → 补交 → 签收；提问和卡住能得到回答后继续。
- 交付任务和托管任务同账本、同看板；托管任务的行为一字不变。
- 新事件和新表可由事件重建，增量与重建结果一致。
- 为 `add-role-claims` 留好位置：领取记录有凭据、截止时间、是否有效；"只给 user"的限制集中在一处，下个变更替换即可。

**Non-Goals**
- 角色凭据、抢单、超时转人、换手；其他检查器；观察期判定；网页编辑约定；看板视觉。

## Decisions

### D1 合同拆成两种，按 `kind` 区分

`taskContract` 改为 `z.discriminatedUnion('kind', [managedContract, deliveryContract])`：

- `managedContract` = 现有字段原样 + `kind: z.literal('managed')`。
- `deliveryContract`（strict）：
  - `kind: 'delivery'`
  - `goal`：trim 后 1–4000 字
  - `workspace`：`workspaceRef`
  - `owner`：负责人身份（`ACTOR_RE`）。决定卡住找谁、谁签收。本变更只能是 `user`，否则 `owner_not_allowed`
  - `deliverable`：交付约定名（D2 的名字规则）
  - `context?`：上下文引用，最多 20 条，每条 1–512 字
  - `parent?`：`taskId`
  - `idempotency_key?`：建任务的幂等键（与托管任务共用现有的全局唯一键）

**请求不带 `kind`，由入口决定。** `createTaskRequest`（托管）= `managedContract` 去掉 `kind`，保持现有形态，中枢写入时补 `kind: 'managed'`；新增 `createDeliveryTaskRequest` = `deliveryContract` 去掉 `kind`，`owner` 缺省 `user`。这样操作的输入仍是 `z.object`（CLI 生成选项、MCP 要求顶层是 object），主管、任务提案（`draft: createTaskRequest`）的输入不变。

**任务视图**：`TaskView.contract` 成为联合类型；`TaskView` 加 `deliverable`（D2 的固定副本，托管任务为 `null`）和 `claim`（当前有效领取的摘要，见 D4，否则 `null`）。另导出 `ManagedTaskView`（`contract` 收窄为托管）和类型守卫 `isManagedTask`。中枢 store 新增 `getManagedTask(id)`（交付任务返回 `null`）与 `queuedManagedTasks()`。节点协议里发给节点的任务（领取结果）改用 `ManagedTaskView` 的 schema。

**现有代码的改法（机械）**：读取 `contract.executor / role / requires / verify / inputs / cwd / timeout_s / retry / no_progress_minutes / origin_instruction` 的地方（节点服务、主管、PR、策略、节点包等约 30 个文件），改用 `getManagedTask` 或先 `isManagedTask` 再读；交付任务在这些路径上等同"不存在"或"不适用"。只做类型收窄，不改行为。

不加会坏什么：没有第二种合同，就只能给"人来做"的任务填假的角色和执行器，节点会把它领走。用联合类型而不是"全部字段可选"，是让编译器拦住把交付任务传进节点路径的写法。

### D2 交付约定：文件、校验、版本、固定

**位置与名字**：`config/deliverables/<名字>.yaml`，名字 `^[a-z][a-z0-9-]{0,47}$`，文件不超过 16 KiB。中枢每次建交付任务时现读文件，不缓存；改文件即对之后新建的任务生效。

**格式**（strict，未知键报错）：

```yaml
title: 通用交付            # 1–60 字
description: …            # 可选，≤500 字
fields:                   # 0–20 个，name 不重复
  - name: output          # ^[a-z][a-z0-9_]{0,39}$
    label: 产出在哪         # 1–60 字
    help: …               # 可选，≤200 字
    type: text            # text | choice | number | evidence
    max_length: 2000      # text：1–4000，缺省 2000
  # choice：options（2–20 个，不重复，每个 1–100 字）
  # number：min?、max?、integer（缺省 false）
  # evidence：max_items（1–10，缺省 5）
checks:                   # 1–10 条
  - checker: required_fields
    params: { fields: [output] }
  - checker: human_confirm
    params: { prompt: 对照目标看一眼产出 }
observation: null         # 可选：{ days: 1–90 }。本变更只保存和显示，不生效
```

**加载校验**（`packages/core/src/deliverables/`）：schema → 每条检查的 `checker` 必须在登记表里（否则 `unknown_checker`）→ `params` 用该检查器的 schema 校验（`invalid_check_params`）→ 检查器的交叉校验（例如 `required_fields` 引用的字段必须存在）→ 至少有一条 `review` 阶段的检查（`no_review_check`：否则没人验收，违背"做事的不验收"）。任何一步失败，建任务返回 `invalid_deliverable`，`details` 是逐条问题；文件不存在返回 `unknown_deliverable`。

**版本**：对校验并补齐缺省值后的内容做键排序的规范 JSON，取 SHA-256 前 16 位十六进制作为 `version`。不用人手写的版本号——忘了改号会让两份不同内容挂同一个版本。

**固定**：中枢建任务时把 `{ name, version, spec }`（`spec` 为补齐缺省值后的全文）写进 `task.created` 载荷的 `deliverable` 字段，调用方不能提供它；投影存入 `tasks.deliverable_json`。之后校验结果单、显示表单、跑检查都只用这份副本，与文件后来怎么改无关。

**默认约定**：`raindown init` 用 `wx` 写入 `config/deliverables/general.yaml`（字段 `output` 文本必填、`evidence` 证据可选；检查为 `required_fields[output]` 与 `human_confirm`），已有文件不覆盖。`raindown doctor` 增加一项：逐个加载约定文件，报告不合法的文件与原因。

不加会坏什么：没有约定文件，"交什么才算数"只能写在目标里，缺项无从机器判断；不固定副本，改约定会让已经在做的任务突然多出必填项。

### D3 检查器登记表

`packages/core/src/deliverables/checkers.ts`：

```ts
interface CheckerDef<P> {
  id: string                       // 登记名，约定文件里引用它
  label: string                    // 页面上显示的名字
  phase: 'intake' | 'review'       // intake：交结果当场跑，不过就拒收；review：入账后跑
  params: z.ZodType<P>             // strict，只能是数据，不能有命令、脚本、地址
  crossCheck?(params: P, spec: DeliverableSpec): string[]   // 加载约定时的交叉校验
  run(sheet: NormalizedSheet, params: P, spec: DeliverableSpec): CheckOutcome
}
type CheckOutcome =
  | { outcome: 'pass' }
  | { outcome: 'fail'; problems: SheetProblem[] }
  | { outcome: 'needs_human'; prompt: string }
export const CHECKERS = { required_fields, human_confirm } as const
```

- `required_fields`（intake）：`params.fields` 1–20 个字段名；空字符串（trim 后）、缺失、空证据列表都算缺。
- `human_confirm`（review）：`params.prompt?` ≤200 字；永远返回 `needs_human`。

本变更两个检查器都是同步纯函数，中枢在同一次写入里跑完。以后要访问外部的检查器（合并请求、固定地址）会是异步的，由它们的变更另加"稍后补记检查结果"的流程；这里不为它们写代码，只保证 `task.checked` 可以追加多次（D5）。

中枢对 review 结果的处理规则一次定死：有 `fail` → 中枢写 `task.returned`（原因列出问题）；没有 `fail` 但有 `needs_human` → 留在 `verifying` 等人；全部 `pass` → 中枢写 `task.accepted`（`self_confirmed: false`）。由于 D2 要求至少一条 review 检查、而本变更唯一的 review 检查器总是 `needs_human`，后两条路径在本变更里只由测试用的假检查器触发（登记表可注入，见 tasks 3、4）。

不加会坏什么：检查写成任意命令或地址，约定文件就成了执行入口；不做登记表，后续每加一种检查都要改约定格式。

### D4 领取是独立的记录

事件 `task.claimed`（只对交付任务；`queued → running`）：

```ts
{ claim_id: string,            // 'c-' + 16 位十六进制，中枢生成
  claimant: string,            // 领取人身份
  credential: { kind: 'user' }, // 用哪份凭据；add-role-claims 加 { kind: 'role', role, credential_id }
  due_at: string | null }      // 截止时间；本变更恒为 null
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

- **结束**：本变更里领取只在任务进入终态时结束——`apply` 在 `task.accepted`、`task.failed`、`task.cancelled` 时把该任务的活动领取置为 `ended`，`end_reason` 取 `done / failed / cancelled`（与现有"终态释放租约"同一做法）。`add-role-claims` 再加显式的 `task.claim_ended`（放弃、超时、被接手），届时不改表结构。
- **"仍有效"** = `state = 'active'`。
- **持有者不变式**：交付任务处于 `running / verifying / blocked` 时恰有一条活动领取。store 的校验里把现在的"有活动租约"判断换成"有持有者"：托管任务看租约，交付任务看领取（影响 `task.unblocked` 等现有检查）。
- **本变更的领取规则**（在交付服务里，集中在一个函数 `claimPolicy`，下个变更替换）：只有身份 `user` 能领；任务须为 `queued`；同一人重复领取已由自己持有的任务，返回现有领取（`claimed: false`），不写事件；别人持有返回 `already_claimed`；其他状态返回 `not_claimable`。

不加会坏什么：做成任务上的一个字段，就记不下"谁领过、哪次失效了"，下个变更的换手、超时只能覆盖历史；唯一部分索引让"同时领只有一个成功"由数据库保证，而不是靠代码里的先查后写。

### D5 结果单、提交与回执

**输入**（`raindown_report` 的 `ready`，交付任务）：

```ts
{ status: 'ready',
  summary: string,                          // 结论，1–2000 字（交付任务比通用上限更严）
  fields: Record<string, string | number | string[]>,  // 文本/选项为字符串，数值为数字，证据为字符串数组
  idempotency_key?: string }                // 1–200
```

证据引用的写法（中枢不去取）：`http(s)://…`（≤2048）、`commit:<7–64 位十六进制>`、`path:<相对路径>`（不以 `/` 开头、不含 `..`，≤512）。

**规范化**：按固定副本的字段顺序转成数组 `NormalizedField[]`，每项是 `{ name, type: 'text', text }`、`{ name, type: 'choice', choice }`、`{ name, type: 'number', number }`、`{ name, type: 'evidence', refs: { kind: 'url' | 'commit' | 'path', ref }[] }` 之一；没填的字段不出现。数组而不是对象，是为了脱敏路径能用现有的 `*` 通配（D10）。

**处理顺序**（中枢，读、判、写之间没有 `await`）：

1. 任务存在且是交付任务（否则走托管路径，见 D6）。
2. 规范化与结构校验：未知字段 `unknown_field`、类型不符或超长、不在选项内、超出数值范围 `invalid`。
3. 算 `digest = sha256(规范 JSON {summary, fields})`；`submit_key = idempotency_key ?? 'digest:' + digest`。
4. 查本任务下同一 `submit_key` 的提交：内容摘要相同 → 原样返回那份回执（`duplicate: true`），不写事件，不管任务现在什么状态；摘要不同 → `submission_conflict`。
5. 身份和状态：调用者必须是活动领取的持有人（`not_claimant`），任务必须 `running`（`not_running`）。
6. 第 2 步的问题加上 intake 检查器的问题，任何一条存在 → `submission_rejected`，`details.problems` 逐条列出 `{ field, label, code: 'missing' | 'invalid' | 'unknown_field', message }`，**不写任何事件**。
7. 跑 review 检查器。
8. 一次 `appendMany` 写：`task.submitted`（`running → verifying`）、`task.checked`（全部检查的结果，含 intake 的 `pass`），再按 D3 规则视情况追加中枢身份的 `task.returned` 或 `task.accepted`。
9. 返回回执。

**事件**：

| 事件 | 载荷 | 状态 |
|---|---|---|
| `task.submitted` | `submission_id`（`s-` + 16 位十六进制）、`claim_id`、`submit_key`、`digest`、`summary`、`fields: NormalizedField[]`、`deliverable_version` | `running → verifying` |
| `task.checked` | `submission_id`、`results: { index, checker, phase, outcome, problems?, prompt? }[]` | `verifying` 不变，可追加多次 |
| `task.accepted` | `submission_id`、`self_confirmed: boolean`、`note?`（≤2000） | `verifying → done` |
| `task.returned` | `submission_id`、`reason`（1–2000） | `verifying → running` |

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
  checks_json         TEXT NOT NULL DEFAULT '[]',
  state               TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'returned', 'void')),
  decided_by          TEXT,
  decided_at          TEXT,
  decided_seq         INTEGER,
  self_confirmed      INTEGER,
  decision_text       TEXT,
  UNIQUE (task_id, submit_key)
);
CREATE INDEX IF NOT EXISTS task_submissions_task ON task_submissions (task_id, submitted_seq);
```

`task.checked` 追加到 `checks_json`；`task.accepted / task.returned` 写决定；任务在 `verifying` 时被取消，待定的提交置为 `void`。

**回执**（`submissionReceipt`）：`{ task_id, submission_id, state, duplicate, status /* 任务当前状态 */, checks, decision?: { by, at, self_confirmed?, text? } }`。退回后再交一模一样的内容，拿到的是那份已退回的回执（含退回原因）——这正是要告诉对方的："这份已经被退回过了"。

不加会坏什么：没有 `task_submissions`，"同一个键、不同内容报冲突"只能每次扫事件；不能用 `tasks.idempotency_key`，因为它整表唯一且只表示建任务，一张任务会有多次提交。

### D6 同一个上报入口按任务种类分流

`POST /v1/tasks/:id/report`（`raindown_report`）：

- 先读任务。是托管任务 → 现有路径一字不变（派工令牌、PR 核对、限额、`task.reported`）。是交付任务 → 交付服务；用派工令牌调用交付任务返回 `forbidden`。
- `workerReportRequest` 的 schema 放宽：`ready` 的 `deliverables` 与新字段 `fields`、`idempotency_key` 都是可选的，"哪种任务要哪个"由中枢按种类判断（托管 `ready` 仍必须有 `deliverables`、不收 `fields`；交付 `ready` 必须有 `fields`——可以是空对象、不收 `deliverables` 和 `handback`）。
- 交付任务的其他状态，调用者必须是活动领取的持有人、任务 `running`：
  - `question` → `task.blocked{ reason: 'question', message: summary, question: {text, options, recommended}, basis: 'reported' }`
  - `blocked` → `task.blocked{ reason: 'other', message: summary, missing, tried, basis: 'reported' }`
  - `failed` → `task.failed{ message: reason }`（领取随之结束）
  - `progress`、`dropped` → `report_status_unsupported`（PRD 不要求中途报进度；"无需处理"等于没交付也算完成，违背"做事的不验收"，应改报 `failed` 或请使用者取消）
- 返回数据改为 `{ seq: number | null, attempt?: number, submission?: SubmissionReceipt }`：托管任务照旧带 `seq`、`attempt`；交付任务的重复提交 `seq` 为 `null`。
- 交付任务不写 `task.reported`（它绑定租约），也不经节点消费：状态由中枢直接推进。
- 本变更交付任务的调用者只能是 `user`；进入网页的交结果表单与命令行走同一个服务函数。

### D7 回复、取消、重试按种类分流

- **回复**（`replyTask`，含收件箱"回复"与网页）：交付任务在同一次写入里写 `task.replied` 与 `task.unblocked{ reply_id }`（`blocked → running`，持有者是领取），不会重新排队；回复随即标记为已送达，领取人在 `task_show` 里看到。只有使用者能回复，规则不变。
- **取消**（`cancelTask`）：交付任务在任何非终态都直接写 `task.cancelled`，不走 `task.cancel_requested`（没有节点要通知）。
- **重试**（`retryTask`）：`failed` 的交付任务可以手动重试，写 `task.requeued{ reason: 'manual' }` 回到 `queued`，需要重新领取；跳过托管任务的角色与策略读取。
- **收件箱**：反应器的关闭表加 `task.accepted → task_done`；交付任务的卡住条目标题与正文不引用角色、执行器、节点。

### D8 签收与退回

- `POST /v1/tasks/:id/accept`、`POST /v1/tasks/:id/return`，路由挂 `userOnly()`。
- 条件：交付任务、状态 `verifying`、存在待定提交。请求可带 `submission_id`，不带时取最新的待定提交；带了但不是最新待定的那份 → `stale_submission`（防止对着旧页面签收）。状态不对 → `not_verifying`。签收人必须是合同的负责人（本变更即 `user`）。
- 签收写 `task.accepted{ submission_id, self_confirmed: 提交人 === 签收人, note? }`；退回写 `task.returned{ submission_id, reason }`，`reason` 必填。退回后任务回 `running`，领取不变，需要一份新的结果单。
- 页面、`task_show` 在 `self_confirmed` 为真时显示"本人确认"。本变更里交和签都是使用者本人，所以总是"本人确认"——这是如实记录，不冒充独立验证。

### D9 状态机与账本校验

- `TASK_TRANSITIONS.verifying` 增加 `running`，只能由 `task.returned` 触发（`checkTaskEvent` 里校验）。七个状态不变。
- `TASK_EVENT_RULES` 增加：`task.claimed {queued → running}`、`task.submitted {running → verifying}`、`task.checked {verifying, 不变}`、`task.accepted {verifying → done}`、`task.returned {verifying → running}`。
- **按种类拒收**（store 的 `validateAt`，错误码 `wrong_task_kind`）：交付专用事件（上面五个）只接受交付任务；以下事件只接受托管任务：`task.started`、`lease.granted`、`task.verifying`、`task.done`、`task.reported`、`task.report_consumed`、`task.report_conflict`、`task.attempt_ended`、`task.requeued_with_reply`、`task.cancel_requested`、`task.branch_reported`、`task.lease_expired`、`task.input_added`、`task.input_delivered`、`task.policy_changed`、`policy.decided`、`pr.subscribed`。
- 交付任务上共用事件的额外限制：`task.blocked` 只能从 `running` 来（不存在"排队中因隔离不可用而卡住"）；`task.requeued` 只能是 `manual` 且从 `failed` 来；`task.failed` 只带 `message`、不带 `result`。
- store 额外校验：`task.claimed` 时该任务没有活动领取；`task.submitted` 的 `claim_id` 是活动领取且 `submit_key` 在本任务未用过；`task.checked / accepted / returned` 的 `submission_id` 是本任务的待定提交。
- 并发：中枢的写入是单进程同步事务；服务层读、判、写之间不 `await`；上面的校验和唯一索引在事务内再拦一次。

### D10 投影、重建与脱敏

- `PROJECTION_TABLES` 加 `task_claims`、`task_submissions`；`PROJECTION_KEYS` 分别为 `claim_id`、`submission_id`；没有软状态列。
- `tasks` 加列 `kind TEXT NOT NULL`、`deliverable_json TEXT`；直接写进建表语句，不写列迁移（不兼容旧账本，使用者已确认；旧数据目录请新建）。
- 重建一致：现有 `packages/hub/test/ledger-property.test.ts` 的"增量 == 重建"比较自动覆盖新表；新增的混合用例见 tasks。
- 脱敏（`packages/hub/src/ledger/scrub.ts` 的 `FREE_TEXT_FIELDS`）：`task.submitted` 的 `summary`、`fields.*.text`；`task.returned` 的 `reason`；`task.accepted` 的 `note`。交付合同的 `goal` 走现有的 `checkContractSecrets`。约定副本来自配置文件，只做名单替换。`digest` 在脱敏前计算，所以同样的原文重交仍能命中。

### D11 阶段与看板分列

- `taskStageSchema` 加 `unclaimed`（"待领"）。
- 交付任务的阶段（未结束时，取第一条满足的）：
  1. `blocked`：`question` 与 `other` 都是 `waiting-human-answer`（本变更只有使用者能解开卡住，一律算等你）；
  2. `queued` → `unclaimed`；
  3. `verifying` 且最新提交有 `needs_human` 的检查、尚未决定 → `waiting-human-review`；
  4. 其他（`running`、中枢检查中的 `verifying`）→ `working`。
- 托管任务的阶段规则不变。
- 新增纯函数 `boardColumn(task, stage)`：`waiting_you`（等人授权 / 回答 / 审阅）、`todo`（待领、排队）、`doing`（其他未结束）、`done`（`done / failed / cancelled`）。页面列名：等你、待领、进行中、完成。卡片上"谁在做"：交付任务取活动领取的领取人，托管任务取当前派工的节点与执行器。

### D12 "只给使用者本人"的操作

- `Operation` 加 `userOnly?: true`。效果三处，缺一不可：
  1. MCP 服务在任何会话（未绑定、唤醒绑定、任务绑定）都不列出、也不接受这类操作；
  2. 操作的 `run` 开头调用共用的 `requireUser(ctx)`（`via === 'cli'` 且 `actor === 'user'`，否则 `user_only`）；
  3. 中枢路由挂 `userOnly()`。
- 带标记的操作：新的 `task_accept`、`task_return`；现有的 `task_reply`、`task_unsubscribe`、`kb_proposals_accept`、`kb_proposals_reject`、`resource_transfer`、`inbox_act`（它们今天已在运行时拒绝非本人，标记只是让 agent 根本看不到）。
- 怎么测：守卫测试遍历 `operations`，在三种 MCP 会话下列工具，断言没有任何 `userOnly` 操作；另一条断言上面这份名单恰好等于带标记的集合（新增本人专用操作必须同时改名单，报错写明去哪里加标记）；中枢测试用 user token 声明 `X-Raindown-Actor: claude` 调用签收与退回，断言 403 `user_only`。

### D13 操作、命令和接口

| 操作 | 命令 | 输入 | 输出 | 接口 | 本人专用 |
|---|---|---|---|---|---|
| `task_create_delivery` | `raindown task new <goal>` | `workspace`、`goal`、`deliverable`（缺省 `general`）、`owner?`、`context?`、`parent?`、`idempotency_key?` | `{ task, created }` | `POST /v1/delivery-tasks` | 否 |
| `task_claim` | `raindown task claim <id>` | `id` | `{ task, claim, claimed }` | `POST /v1/tasks/:id/claim` | 否 |
| `raindown_report` | `raindown report <status> <summary> --id <id>`；结果单用 `--file` | 加 `fields?`、`idempotency_key?` | `{ seq, attempt?, submission? }` | `POST /v1/tasks/:id/report` | 否 |
| `task_accept` | `raindown task accept <id>` | `id`、`submission_id?`、`note?` | `{ task, submission }` | `POST /v1/tasks/:id/accept` | 是 |
| `task_return` | `raindown task return <id> <reason>` | `id`、`reason`、`submission_id?` | `{ task, submission }` | `POST /v1/tasks/:id/return` | 是 |
| `task_show` | 已有 | 已有 | 加 `delivery: { deliverable, claims[], submissions[] } \| null` | 已有 | 否 |
| `task_list` | 已有 | 加 `kind?` | 列表项已有 `stage` | 已有 | 否 |

- `task_create_delivery`、`task_claim` 是给 agent 的能力（PRD §6.1），所以生成 MCP 工具；本变更中枢只接受 `user` 调用它们，判断放在交付服务的 `actorPolicy` 一处（返回 `user_only`），`add-role-claims` 替换这一处即可。
- 新错误码（写进 `packages/core/src/ledger/protocol.ts` 的错误表，均为 `failure` 类，退出码 1）：`unknown_deliverable`(404)、`invalid_deliverable`(422)、`owner_not_allowed`(403)、`wrong_task_kind`(409)、`not_claimable`(409)、`already_claimed`(409)、`not_claimant`(403)、`submission_rejected`(422)、`submission_conflict`(409)、`report_status_unsupported`(422)、`not_verifying`(409)、`stale_submission`(409)。
- 命令行的人类可读输出：`task show` 对交付任务显示约定（名字、版本、字段、检查、观察期"本版本不生效"）、领取记录、每份结果单（字段、检查结果、谁交谁签、"本人确认"）；`report ready` 被拒时逐行列出缺什么。

### D14 网页

都在 `/ui` 之下，沿用现有会话、Host 白名单、安全头；所有 `POST` 要求同源 Origin 与有效会话，身份固定为 `user`、渠道 `web`。用普通 HTML 表单提交（不需要脚本），成功后 303 跳回任务页；失败时 422 重新渲染同一页，保留已填内容，问题显示在对应字段旁边。

| 路径 | 内容 |
|---|---|
| `GET /ui/board?workspace=` | 四列：等你、待领、进行中、完成（完成只显示最近 50 张）；卡片：目标、项目、种类、阶段、谁在做、更新时间 |
| `GET /ui/tasks/new` | 新建交付任务：项目（下拉）、目标、交付约定（下拉，显示标题与版本，只列合法的）、上下文引用（一行一条）、父任务 |
| `POST /ui/tasks` | 建任务 |
| `GET /ui/tasks/:id` | 任务页：合同、约定副本、领取记录、结果单与检查结果、谁领谁交谁签（"本人确认"）、可用的动作；托管任务只读显示合同、状态、派工 |
| `POST /ui/tasks/:id/claim` | 领取 |
| `POST /ui/tasks/:id/submit` | 交结果。表单按约定副本生成：短文本→文本框（带长度上限），选项→单选，数值→数字框，证据→多行文本框（一行一条）。表单带一个渲染时生成的 `idempotency_key`，重复点提交拿到同一份回执 |
| `POST /ui/tasks/:id/reply` | 回答提问或卡住 |
| `POST /ui/tasks/:id/accept`、`/return` | 签收、退回（退回原因必填）；表单带 `submission_id` |
| `POST /ui/tasks/:id/cancel` | 取消 |

页头加两个链接：看板、需要我的（现有 `/ui`）。样式只在 `app.css` 里加分列布局所需的类，不改现有页面的样子；不写内联脚本和样式；动态文字一律走 JSX 转义并先 `redactSecrets`。

## Risks / Trade-offs

- **合同拆分的改动面大**（约 30 个文件、70 个测试文件里的合同字面量）→ 放在第一节一次做完，只做类型收窄和补 `kind`，用现有测试全过来证明行为不变。主管相关文件因此会出现在 diff 里，但只有取任务方式的机械替换。
- **本人交、本人签总是"本人确认"** → 如实显示；独立验收要等下个变更有了角色。
- **证据引用不去核实** → 本变更只记线索；取证属于后面的检查器。
- **旧账本打不开** → 使用者已确认不需要兼容；演示环境可 `reset` 重建。
- **观察期字段存在但不生效** → 页面和命令行在该字段旁写明"本版本不生效"。
