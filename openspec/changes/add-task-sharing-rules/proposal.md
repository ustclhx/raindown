# Proposal

## Why

第 2 期分两路同时做：对话与点头（`add-conversation`）、工作流推进（`add-flows`）。两路都要回答同样几个问题：这张任务从哪来、第几版、谁看得到、领取什么时候作废、上报有什么额外要求、能不能通知对方。各答一遍就会有两套规矩，还会改到同一段代码。

现在的规矩也确实不够用：

- 同一个项目里的角色互相看得到所有交付任务（`packages/core/src/principals/visibility.ts:67`）。几个 bot 各写一份方案时，后写的能先看别人的。
- 通知只在本人建单或自动化开单时发（`packages/core/src/principals/wake.ts` 的 `planWake`、`packages/hub/src/ledger/store.ts` 的 `wakePlanProblem`）。总入口派的、工作流推进出来的都不会通知。
- 一张活干完以后要接着建下一张，现在没有地方能放进同一次写入。

## What Changes

- **来源**：任务可以带一个来源，写明依据的是对话里的哪几句、总入口在别处听到的交代，还是工作流的哪一步。由中枢写，请求里不能带。
- **按来源定的规矩集中一处**：谁看得到、要不要必带重发号、旧领取号能不能接着用，都从一个函数取。
- **谁看得到**：对话和工作流里的任务，只有本人和现在经手的角色看得到。
- **版本**：一张任务第几版，由账本里退回和重做的次数算出来，不另存。
- **重做与换人**：重新排队多两种原因，只有中枢能写，只能用在工作流的任务上。
- **通知**：有来源的任务也能通知对方。
- **接入点**：领取、核对经手人、说明、结算四处各留一个口子，两路各写各的文件。

没有来源的任务，每一条规矩都和现在一样。本变更单独上线时，使用者和 bot 都看不出变化。

## 每样新东西，不加会坏什么

| 新增 | 不加会坏什么 |
|---|---|
| 事件字段 `task.created.basis` | 分不清是谁让做的，无法收窄可见范围，也无法判断该不该通知 |
| 投影列 `tasks.basis_kind`、`tasks.basis_key` | 列表要在排序、计数、截页之前按来源筛，只在事件里就得逐张读；同一步也可能建出两张 |
| `task.requeued` 的两种原因 `flow_rework`、`flow_backup` | 已完成的只能由本人退回、失败的只能由本人重试，工作流退回和换人都推不动 |
| 收件箱来源 `chat`、`flow` | 没人来取的对话、停下来等本人的工作流进不了"等你" |
| `hub/src/delivery/hooks.ts`（四个接入点） | 两路都要改 `delivery/service.ts` 的同一段，合并时互相覆盖 |

**没有加**：版本列（可以从事件数出来）、新的领取结束原因（现有九种够用）、上报里的版本字段（见 design D3）。

## Capabilities

### New Capabilities

- `task-basis`：来源、按来源定的规矩、版本、领取何时失效、接入点。

### Modified Capabilities

- `role-visibility`：有来源的任务谁看得到。
- `task-ledger`：叫醒计划的写入者、重新排队的两种新原因。
- `role-wake`：有来源的任务也记叫醒计划。
- `worker-report`：按来源要求重发号、不许旧号接着用。

## 不做

- 对话、总入口、工作流本身：在后两个变更里。
- 给本人看的页面：来源在任务页怎么写，由各自的变更做。
- 把现有任务补上来源：旧任务没有来源就是没有，照旧规则。

## Impact

`packages/core/src/ledger/`、`packages/core/src/principals/{visibility,wake}.ts`、`packages/hub/src/ledger/`、`packages/hub/src/delivery/`。要等 `add-bot-connect` 的第 4、5 块合并后开工。
