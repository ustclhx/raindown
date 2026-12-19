# Proposal

## Why

产品定义 v0.8（`docs/prd.md` §8、§14 第 1 步）要求：不开模型、不开节点，使用者本人也能建任务、领、交结果、被退回、补交、签收。现在做不到——

- 任务合同强制写角色和执行器（`packages/core/src/ledger/task.ts` 的 `taskContract`），任务只能由节点按能力领走、由执行器跑完；没有"人来领、人来交"的任务。
- 交结果只认派工令牌、交付物只能是网址，状态靠节点在续约时推进（`packages/hub/src/worker-report/routes.ts`）；没有"交什么才算数"的事先约定，缺项也无从判断。
- 结束只有执行器写的 `task.done`，没有"谁签收、是不是本人确认"的记录。
- "在等谁"的推导建立在派工和租约上（`packages/core/src/ledger/stage.ts`），一张没有派工的任务只会显示成"排队"。
- 网页只有收件箱一页（`packages/hub/src/ui/`），没有看板和任务页。

不做这一步会坏什么：后面 `add-role-claims`（角色凭据、六个工具、换手）没有可领、可交、可验的对象；PRD 的核心原则"只收结果、缺项当场退回、做事的不验收"没有落点。

## What Changes

- **任务合同分两种。** 托管任务（现有合同，指定角色和执行器，由节点启动）与交付任务（项目、目标、负责人、交付约定，可选上下文引用和父任务，不指定执行器）。两种在同一账本、同一看板；任务的七个状态不变。
- **交付约定**：新增数据目录下的 `config/deliverables/<名字>.yaml`。写明结果单要填的字段（只允许短文本、选项、数值、证据引用四种类型）、由中枢跑的检查和由人看的检查、观察期（只留字段，本变更不生效）。检查只能引用代码里登记过的检查器并填参数。建任务时中枢把约定全文和版本固定进任务。`raindown init` 自带一个通用约定 `general`。
- **检查器登记表**，本变更只登记两种：必填字段（交结果时当场检查）、人工确认（进"等你"）。
- **领取**作为独立的记录：谁领的、用哪份凭据、截止时间、是否仍有效。本变更只有使用者本人能领。
- **交结果**仍走 `raindown_report` 这一个入口：交付任务的 `ready` 带一张按约定校验的结果单，缺项当场拒收并逐条说明；提问、报卡住、报失败照旧；状态由中枢直接推进。同一份结果单重复提交返回同一份回执，同一个键交不同内容报冲突。
- **验收**：中枢先跑检查器，需要人看的进"等你"；使用者签收或退回（退回必须写原因，任务回到进行中，等一份新的结果单）。交的人和签的人是同一人时记为"本人确认"。签收、退回只给使用者本人，不生成给 agent 的工具。
- **节点不碰交付任务**：节点领任务时只看托管任务；账本也拒绝给交付任务发租约。
- **看板的列**：新增阶段"待领"；交付任务能算出待领、进行中（谁在做）、等你（要验收、要回答）、完成。
- **最小网页**：在 `/ui` 下加看板、新建任务、任务页（合同、约定、结果单、检查结果、谁领谁交谁签）、按约定生成的交结果表单、签收和退回。沿用现有样式和登录、Host、Origin 检查。
- **命令行**：`raindown task new`、`task claim`、`report ready`、`task accept`、`task return`、`task show`。
- 操作定义加"只给使用者本人"的标记：带标记的操作不生成 MCP 工具。现有只许本人做的操作（回复卡住的任务、取消 PR 订阅、接受或拒绝修改提案、转移资源、处理收件箱条目）一并标上。

## 不做

- 角色、角色凭据、按角色过滤工具和可见范围、试单、接入向导、领取超时转人、换人接手、两人抢单（`add-role-claims`）。本变更只把这些要用到的数据位置留好。
- 合并请求状态、固定地址探测等其他检查器；数据区；触发规则；来源标记。
- 观察期的实际判定（只留字段）。
- 知识分级、规范随任务送达。
- 主管相关的功能改动。主管代码只做因合同类型拆分而必需的机械改动（取任务时改用"只取托管任务"的读取），行为不变。
- 看板的视觉设计（另走样稿流程）；网页上编辑交付约定。

## Capabilities

### New Capabilities
- `deliverable-spec`：交付约定文件的格式、校验、版本与固定，检查器登记表，默认约定。
- `delivery-tasks`：交付任务的创建、领取、交结果、提问与卡住、检查、签收与退回、取消，以及只给使用者本人的动作。
- `task-board-web`：网页上的看板、新建任务、任务页、交结果表单、签收与退回。

### Modified Capabilities
- `task-ledger`：任务合同分两种；状态机增加"退回"这一条边，并要求进行中的任务必须有人持有（租约或领取）。
- `task-stage`：新增"待领"阶段与交付任务的阶段规则；看板按阶段分列。
- `worker-report`：上报的身份与交付物规则按任务种类区分；交付任务由中枢直接推进状态。
- `node-protocol`：节点只领托管任务。
- `knowledge-access`：只给使用者本人的操作不生成 MCP 工具。
- `raindown-home`：初始化时写入默认交付约定。

## Impact

- 代码：`packages/core/src/ledger/`（合同联合类型、新事件、领取与结果单 schema、阶段）、新目录 `packages/core/src/deliverables/`（约定 schema、加载、版本、检查器登记表）、`packages/core/src/ops/`（新操作与 `userOnly` 标记）、`packages/core/src/init.ts`；`packages/hub/src/ledger/`（新投影表、校验、脱敏、只取托管任务的读取）、新目录 `packages/hub/src/delivery/`（服务与路由）、`packages/hub/src/worker-report/routes.ts`（按种类分流）、`packages/hub/src/nodes/service.ts`、`packages/hub/src/ledger/tasks.ts`（回复与取消按种类分流）、`packages/hub/src/inbox/reactor.ts`（签收时关闭条目）、`packages/hub/src/ui/`；`packages/mcp/src/server.ts`（过滤 `userOnly`）；`packages/cli` 的 `doctor`（检查约定文件）。
- 合同类型拆分会让读取 `contract.executor`、`contract.role` 的现有代码（节点、主管、PR、策略，约 30 个文件）需要机械地改用托管任务的读取；行为不变。
- `schemas/`：新增事件、约定、操作的 JSON Schema，`bun run schemas:check` 随之更新。
- 数据：不兼容旧账本（使用者已确认不需要）。新加两张投影表 `task_claims`、`task_submissions`，`tasks` 表加 `kind`、`deliverable_json` 两列。
- 依赖：无新增；内核仍不依赖任何模型开发包。
