# Design

路径相对 `packages/`，按名字找，不记行号。

## Decisions

### D1 旧事件：只读过，不迁移

使用中的账本里属于这一套的只有 `node.registered`。重放时遇到没有定义的事件类型本来就跳过，所以旧事件的定义全部删掉，不留只为重放的类型。读事件、按编号看事件照原样显示。

含托管任务的旧账本不支持：升级失败，整体回滚，账本的表结构、事件和投影都保持原样。

收件箱来源 `isolation`（以前节点自检的提醒）可能已经在账本里，照 `proposal` 的做法只为重放保留。

### D2 投影表：走现有的结构升级

`hub/src/ledger/schema.ts` 启动时核对表结构，发现旧表、旧列或旧约束就删旧表、按新结构建表、重放全部事件。首次建表、补列和这些步骤都在同一个事务里，中途失败什么都不留下。六张旧表和它们的索引加进"该消失的"名单，不另写升级步骤。中枢升级时不另做备份：升级只重建能从事件推出来的表，事件不动；安装说明的升级步骤会先复制整个数据目录，退回旧版用那一份。

### D3 `config/policies.yaml`：只在建任务时读

它原来答复的是中枢启动的 agent 的操作请求，这类请求没有了。交付任务建单时会把策略版本和命中的规则记进授权依据，这一点保留，所以留下读文件、算版本、匹配范围与动作三个函数，其余删掉。文件写坏等于没有规则，不拦建任务，体检也不报。

### D4 令牌：没有普通签发

`hub token issue` 只能签节点令牌，跟着删。`hub token list`、`revoke` 留下：列角色凭据、撤销旧令牌都用它。以前签给节点的令牌什么接口都调不了，能看到、能撤销。

### D5 规范的 `enforced_by` 只剩检查器（主管 2026-12-27 答复）

没有程序再执行策略，页面不能还说"已由程序检查"。`enforced_by.policy` 直接不再接受，表单、知识页、巡检、文档一起改，不为已有条目留兼容显示：使用中的知识库里一条规范都没有。

### D6 节点服务：并进旧服务名单

`raindown daemon install` 本来就会停掉并移除改名前的旧服务。`dev.raindown.node` 加进同一份名单，安装和卸载都会带走它，体检提示还留着的旧服务。

### D7 清单

| 位置 | 处理 | 依据 |
|---|---|---|
| `node/` | 删 | 节点、执行器、隔离 |
| `core/src/isolation/`、`roles.ts`、`role-templates.ts`、`doctor-sdk.ts` | 删 | 只给节点和执行配置用 |
| `core/src/policy/` | 改 | 只剩 D3 的三个函数 |
| `core/src/ledger/` | 改 | 删 `adapter`、`attempts`、`pr-input`、`pr-subscription`、`recovery`、`review`、`worker-input`；其余去掉托管那一支 |
| `hub/src/nodes/`、`hub/src/pr/`、`hub/src/policy/`、`hub/src/server/lease-tokens.ts` | 删 | 只给托管任务用；`sleep.ts` 移到 `scheduler/` |
| `hub/src/{ledger,inbox,channels,reports,automation,server}/` | 改 | 两边共用，只去掉托管那一支 |
| `hub/src/{delivery,wake,principals,mcp-entry,kb,suggestions,outcomes,data,probe,bot-archive,bot-progress,platform-signoff,secrets}/` | 留 | 交付任务和知识；至多改几行引用 |
| `cli/`、`mcp/` | 改 | 见下面的命令 |

| 规格 | 处理 |
|---|---|
| proposal 列的 13 份 | 删（原因写在各自的增量里） |
| proposal 列的 29 份 | 改 |
| 其余 | 留 |

| 命令与工具 | 处理 | 依据 |
|---|---|---|
| `node start`、`node list`、`policy check`、`task create`、`task unsubscribe`、`hub token issue` | 删 | 只给节点和托管任务用 |
| `task_create_managed`、`task_unsubscribe` | 删 | 同上 |
| `mcp --task`、`task reply --approve/--deny`、`task list --kind/--pr` | 删 | 同上 |
| `mcp --workspace`、`task reply`、`task retry`、`task cancel`、`event get`、`hub token list/revoke` | 留 | 交付任务和本人会话在用 |
| `daemon install/uninstall/status`、`doctor`、`hub status` | 改 | 只剩中枢一个服务，不再查节点、执行器和策略 |

| 接口 | 处理 |
|---|---|
| `policy-check`、`hub-tokens-issue`、`tasks-create`（托管）、`kb-query`、`tasks-unsubscribe`、`nodes-*`、`leases-*`，共 12 个 | 删；`kb-query` 只有派工会话在用，命令行和本机会话直接读文件 |
| 其余 76 个 | 留 |

| 事件 | 处理 |
|---|---|
| `node.registered`、`lease.granted`、`policy.changed`、`policy.decided`、`pr.dispatched`、`pr.event`、`pr.subscribed`、`pr.unsubscribed`、`task.attempt_ended`、`task.branch_reported`、`task.cancel_requested`、`task.done`、`task.input_added`、`task.input_delivered`、`task.lease_expired`、`task.out_of_band`、`task.policy_changed`、`task.reply_dropped`、`task.reply_fetched`、`task.report_conflict`、`task.report_consumed`、`task.reported`、`task.requeued_with_reply`、`task.started`、`task.verifying`，共 25 种 | 删 |
| 其余 48 种 | 留；两边共用的 `task.created`、`task.blocked`、`task.unblocked`、`task.replied`、`task.failed`、`task.cancelled`、`task.requeued` 只留交付任务会写的字段 |

| 网页 | 处理 |
|---|---|
| 任务页：托管任务的结果、经过、批准与驳回、最近输出、"排查用的信息" | 删 |
| 看板：节点与执行器、种类标签 | 删 |
| 收件箱：批准与驳回、"已提交"一栏、最近输出片段 | 删 |
| 知识表单：规范"由策略检查" | 删 |
| 其余页面与外观 | 留 |

### D8 规模（实测）

| | 改动前 | 改动后 |
|---|---|---|
| 源码与测试、脚本、文档 | — | 删 9.0 万行、加 0.7 万行 |
| 生成的 `schemas/` | — | 删 8.6 万行、加 2.6 万行 |
| 安装的依赖包 | 206 个 | 197 个 |
| `node_modules` | 876 MB | 573 MB |
| 后台服务 | 2 个 | 1 个 |

## Risks / Trade-offs

- **误伤交付任务** → 用旧版代码造一份含全部事件的数据，升级后逐个接口、逐个网页对照。
- **规格增量和进行中的变更撞车** → `add-platform-signoff` 也改"交付任务的状态转换""回复卡住的任务"两条，旧说法直接在它的增量里去掉，本变更不碰这两条。
