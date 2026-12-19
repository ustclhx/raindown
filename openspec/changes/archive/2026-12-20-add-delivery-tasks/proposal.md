# Proposal

## Why

产品定义 v0.8（`docs/prd.md` §8、§14 第 1 步）要求：不开模型、不开节点，使用者本人也能建任务、领、交结果、被退回、补交、签收。现在做不到——

- 任务合同强制写角色和执行器（`packages/core/src/ledger/task.ts` 的 `taskContract`），任务只能由节点按能力领走、由执行器跑完；没有"人来领、人来交"的任务。
- 交结果只认派工令牌、交付物只能是网址，状态靠节点在续约时推进（`packages/hub/src/worker-report/routes.ts`）；没有"交什么才算数"的事先约定，缺项也无从判断。
- 已有完成事件记录托管执行结果，缺少交付签收人和本人确认。
- "在等谁"的推导建立在派工、卡住和上报上（`packages/core/src/ledger/stage.ts`），一张没人领的任务分不出"待领"。
- 网页只有收件箱一页（`packages/hub/src/ui/`），没有看板和任务页。

不做这一步会坏什么：后面 `add-role-claims`（角色凭据、六个工具、换手）没有可领、可交、可验的对象；PRD 的核心原则"只收结果、缺项当场退回、做事的不验收"没有落点。

## What Changes

- **工具改名**：`task_create` 改为建交付任务；建托管任务的工具改名为 `task_create_managed`，不留别名。命令行 `raindown task new` 建交付、`raindown task create --file` 建托管（后者不变）。
- **任务合同分两种**：托管任务（现有合同，由节点启动执行器）与交付任务（项目、目标、负责人、交付约定，可选上下文引用和父任务，不指定执行器）。两种同一账本、同一看板；七个状态不变。
- **交付约定**：数据目录下的 `config/deliverables/<名字>.yaml`。写明结果单字段（只允许短文本、选项、数值、证据引用）、检查（只能引用登记过的检查器）、观察期（只留字段，本期不生效）。建任务时中枢把约定全文和版本固定进任务。`raindown init` 自带通用约定 `general`。
- **检查器**本期只有两种：必填项（交结果时当场检查）、人工确认（进"等你"）。中枢不自动签收或退回。
- **领取**是独立的记录：谁领的、用哪份凭据、截止时间、是否仍有效。本期只有使用者本人能领。
- **交结果**仍走 `raindown_report`：托管任务的上报规则一字不变；交付任务的请求带领取编号，结果单按约定校验，缺项当场拒收并逐条说明；先认证、再确认属于哪次领取、再在这次领取内查重、未命中才按新提交处理；状态由中枢直接推进。
- **验收**：使用者对指定的那份结果单签收或退回（退回必须写原因）；交的人和签的人是同一人时记为"本人确认"。签收、退回不给 agent。
- **节点只领托管任务**；**主管只看托管任务**：交付任务的提问直达本人，不触发主管唤醒和代答；策略变化通知只针对托管任务。
- **看板**：新增阶段"待领"；按等你、待领、进行中、完成分列。
- **最小网页**：看板、新建任务、任务页、按约定生成的交结果表单、签收与退回。沿用现有登录、Host、Origin 检查。
- **"只给本人"的标记**：带标记的操作不生成 MCP 工具。除签收、退回外，现有的回复卡住任务、取消 PR 订阅、接受与拒绝修改提案、转移资源一并标上（处理收件箱条目按动作授权，不整项标）。
- **策略识别**：新命令和新工具识别为受保护动作；改名后，旧名 `tool:mcp__flow__task_create` 上的人工限制对托管新工具继续生效。
- **旧账本**：新版账本改名为 `state/ledger.db`；数据目录里还有旧版本的账本文件时，只看文件名就拒绝启动并提示换新数据目录，不打开、不迁移、不删除，旧文件一个字节都不改。

## 不做

- 角色、角色凭据、按角色过滤工具和可见范围、试单、接入向导、领取超时转人、换人接手、两人抢单（`add-role-claims`）。本期只把这些要用到的数据位置留好（design D15）。
- 必填项与人工确认以外的检查器；中枢自动签收、自动退回；数据区；触发规则；来源标记。
- 观察期的实际判定（只留字段）。
- 知识分级、规范随任务送达。
- 删除或重构主管。本期只限制它只看托管任务、补上交付提问不被代答的保护；清理留到替代能力落地后的独立变更。
- 看板的视觉设计（另走样稿流程）；网页上编辑交付约定。
- 旧账本迁移。

## Capabilities

### New Capabilities
- `deliverable-spec`：交付约定文件的格式、校验、版本与固定，检查器登记表，默认约定。
- `delivery-tasks`：交付任务的创建、领取、交结果、提问与卡住、签收与退回、取消与重试，以及只给使用者本人的动作。
- `task-board-web`：网页上的看板、新建任务、任务页、交结果表单、签收与退回。

### Modified Capabilities
- `task-ledger`：合同分两种；状态机拆成通用转换、托管的条件转换与交付的转换；事件按种类拒收；交付任务必须有领取；建任务防重区分种类；结果、取消限定托管；旧账本拒绝启动。
- `task-stage`：新增"待领"阶段与交付任务的阶段规则；看板分列。
- `worker-report`：托管与交付两套解析器，按任务种类分流。
- `task-interaction`：无节点重排限定为托管任务；交付任务的回复直接解除卡住。
- `task-assignment`：派工记录与重试限定为托管任务。
- `task-mandate`：策略变化通知只针对托管任务。
- `node-protocol`：节点只领托管任务。
- `supervisor`：工具改名；主管只处理托管任务，交付任务的提问不代答。
- `inbox`：交付任务的条目规则（不出派工提醒、签收时关闭）。
- `knowledge-access`：两种接口等价的例外（本人专用操作不进 MCP）；任务操作改名。
- `policy-engine`：新命令与新工具的动作识别与保护；改名示例。
- `executor-claude-sdk`、`pr-acceptance`：随工具改名更新。
- `hub-daemon`：本人专用接口加上签收、退回。
- `raindown-home`：初始化时写入默认交付约定。

## Impact

- 代码：`packages/core/src/ledger/`（合同、事件、上报解析器、领取与结果单、阶段）、新目录 `packages/core/src/deliverables/`、`packages/core/src/ops/`（改名、新操作、`userOnly`）、`packages/core/src/policy/{actions,decide}.ts`、`packages/core/src/home.ts`（账本改名）、`packages/core/src/role-templates.ts`、`packages/core/src/init.ts`；`packages/hub/src/ledger/`、新目录 `packages/hub/src/delivery/`、`packages/hub/src/worker-report/routes.ts`、`packages/hub/src/nodes/service.ts`、`packages/hub/src/inbox/`、`packages/hub/src/supervisor/`（只限制到托管任务）、`packages/hub/src/policy/service.ts`、`packages/hub/src/ui/`、`packages/hub/src/server/{run,start}.ts`；`packages/mcp/src/server.ts`；`packages/node/src/`（合同参数收窄、工具许可名单）；`packages/cli` 的 `doctor`。
- 合同拆分让 31 个源码文件、18 个测试文件里读托管专有字段的代码需要收窄；改名涉及 15 个源码文件、15 个测试文件。
- 文档：新增 `docs/delivery-tasks.md`；改名同步 `docs/hub-auth.md`、`docs/executors.md`、`docs/secrets.md`、`docs/supervisor.md`。
- `schemas/`：新增事件、约定、操作的 JSON Schema。
- 数据：不兼容旧账本（使用者已确认）。新加两张投影表 `task_claims`、`task_submissions`，`tasks` 表加 `kind`、`deliverable_json`。
- 依赖：无新增；内核仍不依赖任何模型开发包。
