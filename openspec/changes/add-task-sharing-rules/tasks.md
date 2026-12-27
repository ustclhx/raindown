# Tasks

## 分工与依赖

| 块 | 内容 | 要先合并 |
|---|---|---|
| 1 公共接口 | 来源类型、按来源定的规矩、版本、新原因、接入点的空实现 | `add-bot-connect` 第 4、5 块 |
| 2 账本与可见范围 | 投影列、校验、唯一索引、三处可见性 | 1 |
| 3 上报、结算与通知 | 必带重发号、旧号、四个接入点接上、叫醒计划 | 1 |

1 合并后 2、3 同时开。`add-conversation` 和 `add-flows` 的第 1 块等 1 合并就能开；它们会写账本的块要等 2、3 都合并。

### 每块合并的条件

- `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过，云端检查为准；本机只跑相关的测试文件。
- 本块规格的每个 Scenario 都有测试，合并请求里列对照。
- **现有测试一条不改**。需要改写才能过，说明行为变了，先停下查。
- 示例只用 `demo-bot`、`aa`、`bb`、`cc`、`ws/demo-app`。

### 共改文件

| 文件 | 谁改什么 |
|---|---|
| `core/src/ledger/events.ts`、`schemas/` | 1 独占 |
| `core/src/principals/visibility.ts` | 1 加两个字段并填值 → 2 改 `canSeeTask` |
| `hub/src/ledger/store.ts` | 1 只加"新字段一律拒绝" → 2 换成真正的校验 |
| `hub/src/delivery/service.ts` | 3 独占 |
| `core/src/principals/wake.ts` | 3 独占 |

## 1. 公共接口

改：`core/src/ledger/{events,index}.ts`、`core/src/inbox/schema.ts`、`core/src/principals/visibility.ts`、`hub/src/ledger/store.ts`（只加拒绝）。新建：`core/src/ledger/basis.ts`、`hub/src/delivery/hooks.ts`。

- [ ] 1.1 按 design D1、D2、D3 写 `basis.ts`：`taskBasis`、`basisRules`、`taskRev` 和标识的格式。
- [ ] 1.2 `task.created` 加 `basis`；`task.requeued` 加两种原因和 `round`、`inputs`、`missing`；收件箱来源加 `chat`、`flow`。账本收到先整批拒绝。
- [ ] 1.3 写 `hooks.ts` 的四个接口和空实现。
- [ ] 1.4 `role-events.ts` 的白名单核一遍：角色读到的历史里没有 `basis`、`inputs`、`missing`。
- [ ] 1.5 跑 `schemas:gen`。

验：旧事件逐条重放，投影逐字节相同；没有一条生产路径写出新字段；`basisRules(null)` 与现在的规矩逐项相同。

## 2. 账本与可见范围

改：`hub/src/ledger/{schema,apply,store,tasks}.ts`、`core/src/principals/visibility.ts`、`hub/test/role-visibility-guard.test.ts`、属性测试的生成器。

- [ ] 2.1 投影加两列和工作流的唯一索引；重建后相同。
- [ ] 2.2 `basis` 的校验：互斥、写入者、工作流轮次、两种新原因的前后状态和写入者。
- [ ] 2.3 叫醒计划的校验按 D7 放宽。
- [ ] 2.4 `canSeeTask`、列表查询、经验三处按 D4 改，守卫测试加上来源和最近领取人两个维度。
- [ ] 2.5 属性测试的随机事件里加上三种来源、重做和换人。

验：两个角色同一个项目，对话和工作流的任务在列表、计数、详情、历史、领取、上报、经验、父任务八处各试 100 次，看到 0 次；换手后原来的那位看不到、接手的看得到；同一步同一位置同一轮写第二张被拒。

## 3. 上报、结算与通知

改：`hub/src/delivery/{service,evidence,hub-task}.ts`、`hub/src/server/run.ts`、`core/src/principals/wake.ts`。

- [ ] 3.1 上报时按 `basisRules` 要求重发号、拒绝待取时的旧领取号。
- [ ] 3.2 接上四个接入点：领取前、核对经手人、说明、结算（D8 列的四处完成、一处失败、一处取消）。
- [ ] 3.3 `planWake` 按 D7 改；中枢重新排队时也能带计划。
- [ ] 3.4 守卫测试：除 `basis.ts` 外，生产代码不许拿来源种类判断那三件事。

验：装一个测试用的接入点，让它在完成时多写一张任务，两份内容相同的上报同时到、写到一半出错、重发 100 次，都恰好多一张或一张都没有；没装接入点时，现有的领取和上报的返回逐字节不变；`agent-text-size` 的数字不变。
