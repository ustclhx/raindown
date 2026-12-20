# Proposal

## Why

产品定义 v0.8（`docs/prd.md` §5、§6、§7、§8、§11、§12、§14 第 2 步）要求：agent 带着自己的凭据进来领活、交结果，换一个工具能接着做；做完这一步是第一批可用版。现在做不到——

- 交付任务只有使用者本人能建、领、交（`packages/hub/src/delivery/service.ts` 的 `actorPolicy`、`claimPolicy` 只认 `user`）。agent 看得到 `task_create`、`task_claim`，调用一律 `user_only`。
- 没有"能领任务的身份"。现有的 `config/roles/` 是托管任务的执行配置（执行器、提示词、模型、权限），不是身份；中枢能签发的只有节点令牌和远程令牌（`packages/core/src/ledger/protocol.ts` 的 `issueTokenRequest`），远程令牌连本机端口一律被拒。
- 本机 MCP 什么凭据都不配也能调通：`HubClient` 最后会退回使用者令牌文件（`packages/core/src/daemon/client.ts`，`docs/agent-access.md` 实测）；继承来的派工凭据变量还会让服务起不来。
- 读接口没有按身份收窄：唤醒令牌带 `?kind=delivery` 能列出别的项目的交付任务（`packages/hub/src/ledger/routes.ts`）；事件流不看身份（`packages/hub/src/server/events.ts`）；原始事件里有提交键和内容摘要。
- 领取的截止时间恒为空；没有接管、转交；一张卡住的任务只能等原来的人回来。

不做这一步会坏什么：PRD 的主卖点"工具 A 交了结果后关掉 A，换工具 B 接手"无从演示；后面的网络入口（`add-bot-access`）、自动化角色（`add-observations-and-triage`）、角色经验（`add-reviewed-knowledge`）都没有"角色"可挂。

## What Changes

- **角色**：能领任务的身份，两类——自动化的、人参与的（人带着的 agent）。每个角色一个文件 `config/principals/<标识>.yaml`：显示名、类别、负责人、能进哪些项目、能做什么（本期只有"建交付任务"一个开关）、领取时长。网页角色页和命令行都能建、改、删，只给使用者本人；文件随时可以手改，中枢每次请求现读，改了立即生效。类别一经签发凭据、或用角色凭据写进账本就不能改；只被指派过、还没签发的不算。删掉后用同一标识重建视为同一身份，有上述记录时类别必须相同。删角色或撤销它最后一份凭据不会自动放回它手里的任务，页面和命令行列出这些任务并给接管、转给的入口。使用者本人不是一个配置出来的角色，仍用使用者令牌和网页会话。
- **叫法**：界面、文档、命令行里的"角色"一律指新的身份；现有 `config/roles/` 在界面和文档上改叫"执行配置"（托管任务用），代码、文件位置和托管任务的合同不动，托管任务的行为不变。新身份在代码里叫 `principal`，账本里的身份写成 `role:<标识>`。
- **角色凭据**：签发、列出、撤销（网页和命令行，只给本人）。明文只在签发时出现一次，同时写进数据目录下一个 0600 的凭据文件；令牌登记表只存编号、身份、类别、代交标记、时间与摘要，不存明文。签发和撤销在登记表、凭据文件、角色文件之间有固定的先后顺序，任何一步失败都有确定的结果；所有撤销入口（含 `raindown hub token revoke`）走同一个处理。撤销立即生效，已经连着的会话下一次调用就在本地报缺凭据，直接带旧值请求返回 401。自动化角色的凭据记为"角色自己交"；人参与的角色的凭据是"代交凭据"，记录里写明代谁交。两种凭据都能读、能领、能交，不能签收、退回、批准。凭据沿用现有绑定令牌的存储和比较方式，形态不挡下一个变更的网络入口。
- **角色会话**：`raindown mcp --role <标识>`。工具固定为六个——`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`——角色开了"建交付任务"再加 `task_create`。只从 `RAINDOWN_HUB_TOKEN_FILE` 读凭据，**缺凭据时每次调用都返回 `credential_missing`，绝不退回使用者令牌**；继承来的派工变量在角色会话里不起作用。知识读取一律经中枢。
- **领到的任务说明不超过 8 KB**：角色调 `task_show`、`task_claim` 拿到的是一份按最终编码量出来不超过 8 KB 的任务说明，按优先级填：领取、交接摘要和置顶的提问、答复、换手留言先放，约定过大时先缩成字段名和必填性、仍放不下就整段省略并写明怎么取全；历史按固定上界分页，超大的单条事件分片，合起来恰好是全部。
- **可见范围**：角色只看得到被授权项目里的交付任务和知识；看不到的与不存在返回完全相同。任务列表、详情、单条事件、事件流、回执、知识检索与读取一起按身份收窄；角色读不到任何日志内容（日志按段过滤留给 `add-reviewed-knowledge`）。每个接口在定义里必须声明角色能不能用，守卫测试按实际挂载的路由逐个核对，表外的路由也拦得住。顺带收紧唤醒令牌的列表和事件流，非本人读到的原始事件去掉提交键与内容摘要。
- **领取对角色开放**：交付任务可以指给某个角色（合同新增 `assignee`），没指定的对能进这个项目的角色开放；两个角色同时领只有一个成功。角色领取带截止时间（取角色的领取时长，缺省 120 分钟；本人领取不设）；等人回答、等人验收的时间不算在内。过期没交，任务转到"等你安排"，收件箱有一条，不自动重派。
- **换人接手**：使用者可以接管、转给另一个角色、放回待领，一次写入完成：结束旧领取、作废还没签收的结果单、建新领取或回到待领。之前的领取人是角色时，必须先确认它已经停手才能换手；确认绑定在页面或命令行看到的最近一次领取上（等验收时还有看到的那份结果单），任一项在这之后变了就拒绝并要求刷新；放回待领时已确认过的，之后再转不用重复确认。角色自己报失败算它声明已停手，重试不再要求确认；取消不要求确认，停手确认只管同一张任务。换手后旧领取的提交、提问、报卡住、报失败一律被拒，返回"这张任务已经不归你了，请停手"。
- **谁处理、谁代交、谁签收**：结果单分别记领取人和所用凭据（含代谁交），凭据只由中枢的认证结果生成，账本双向核对三种合法组合；人带的 agent 代交、本人签收记为"本人确认（由 agent 代交）"，自动化角色交、本人签收不算本人确认。
- **接入向导和试单**：角色页上起名、选项目和能做什么 → 预览实际会发给它的样例 → 签发凭据并生成 Claude Code、Codex、Antigravity 三份可粘贴的配置（只生成，不替使用者写任何工具配置）→ 跑一张试单（领取、读这张任务、读一张没开放给它的任务被拒、交结果，四步都绑定在同一条领取上）→ 只点亮实测通过的能力并显示用时。试单是带标记的交付任务，只能从角色页或 `raindown role trial start` 建，不进看板和默认列表；交了结果单就自动结束，不需要验收，结束后对角色不可见、结论在角色页看；必须用领取那份凭据交；里面的提问带"试单"标记进收件箱，重跑、删除角色或结束时关闭。验收必须用 Claude Code 和 Codex 真实跑通；Antigravity 能跑时按同样标准测，跑不起来写明卡在哪，不挡验收。
- **网页**：页头加"角色"；角色页；任务页加截止时间、"接管""转给…""放回待领"；看板卡片的"谁在做"显示角色名。
- **命令行**：`raindown role …`（建、改、删、凭据、配置、`trial start`、`trial show`）、`raindown task handoff --seen-claim <编号|none> [--seen-submission <结果单编号>]`，都只给本人。
- **演示和文档**：演示环境多一个项目用来演示跨项目被拒；`docs/demo.md` 写一遍当场演示的步骤；`docs/delivery-tasks.md`、`docs/agent-access.md`、`docs/hub-auth.md` 跟着改，旧"角色"在文档里改叫"执行配置"。

## 不做

- MCP 网络入口、通知叫醒、远程 bot（`add-bot-access`）。本变更只有本机连接和"自己来"。
- 自动化角色的触发（定时、信号）、限额、健康检查和工作汇总（`add-observations-and-triage`）。本变更里自动化角色只是一类身份：有凭据、有负责人、能领能交。
- 知识四级、规范随任务送达、角色经验（`add-reviewed-knowledge`）。
- `task_propose`、`kb_propose`、`data_put`、`data_query` 的角色开关；数据区；来源标记。
- 多人登录、成员、按负责人分派审批；负责人本期只能是使用者本人。
- 主管的任何改动（唤醒令牌读列表和事件流收窄到它自己的项目，是可见范围的修补，不改主管逻辑）；托管任务的现有行为。
- 替使用者改各工具的配置文件；技能同步。
- 中枢停机期间到期的领取不顺延（见 design 风险一节）。
- 角色读日志的按段过滤（留给 `add-reviewed-knowledge`）；不同任务之间对同一份产出的互斥；同一角色多份凭据之间的隔离（要隔开就各建一个角色）。
- 长期的集成分支：按顺序合并到主分支，签发入口最后才合并（见 design D20）。

## Capabilities

### New Capabilities

- `role-identity`：角色对象（两类、字段、存放、校验、生效时机）、与执行配置的叫法区分、角色凭据（本人与代交、签发、列出、撤销）、管理入口只给本人。
- `role-session`：本机角色会话：固定的工具集合、凭据只从指定文件读且不退回使用者令牌、与未绑定、唤醒、派工三种会话的区分、领到的任务说明不超过 8 KB。
- `role-visibility`：每个接口对每种身份的可用性、角色看不到的与不存在一模一样、列表/详情/事件/事件流/回执/知识一起收窄、唤醒令牌的收紧、按实际挂载路由的守卫测试。
- `role-onboarding`：接入向导、样例预览、三种本机工具的配置生成、试单及其判定、只点亮实测通过的能力。
- `task-handoff`：领取截止时间与超时转人、接管、转交、放回待领、停手确认、换手后旧领取被拒。

### Modified Capabilities

- `delivery-tasks`：建任务与领取对角色开放、合同的 `assignee`、领取记录的凭据与截止时间、上报对角色凭据的核对、代交与"本人确认"。
- `task-ledger`：新事件（换手、领取到期、试单观察、试单结束）、领取与结果单的新字段、持有规则与状态转换、重建一致。
- `task-stage`：新阶段"等你安排"，进"等你"一列。
- `task-board-web`：页头"角色"、角色页、任务页的换手与截止时间、看板"谁在做"显示角色。
- `hub-daemon`：角色凭据进入鉴权判定表、`role:` 身份保留、事件流按身份收窄、新的本人专用接口、领取到期检查、上一版账本按文件名拒绝。
- `knowledge-access`：角色会话的知识读取经中枢并按角色的项目限范围；新的本人专用操作。
- `inbox`：领取超时条目与重启补偿；换手关闭原来的条目；试单提问带标记。
- `worker-report`：交付上报认角色凭据，结束原因不同的领取返回不同的说明。
- `role-config`：执行配置在界面和文档上的叫法。
- `demo-environment`：第二个样例项目；接入信息改为指向角色接入。
- `policy-engine`：新命令和新操作识别为受保护动作，按现行"只有精确规则能自动放行"处理。

## Impact

- 代码：`packages/core/src/principals/`（新目录：角色 schema、读取、可见判定、任务说明、配置生成、试单判定）、`packages/core/src/ledger/{task,events,delivery,protocol,stage,common}.ts`、`packages/core/src/ops/`（新操作、角色会话名单）、`packages/core/src/daemon/client.ts`（只读指定凭据文件）、`packages/core/src/search/visibility.ts`（多个项目）、`packages/core/src/policy/actions.ts`；`packages/hub/src/server/{auth,tokens,token-routes,events,run}.ts`、新目录 `packages/hub/src/principals/`、`packages/hub/src/delivery/`、`packages/hub/src/ledger/{schema,apply,store,scrub,routes,tasks}.ts`、`packages/hub/src/kb/index.ts`、`packages/hub/src/inbox/`、`packages/hub/src/ui/`；`packages/mcp/src/server.ts`；`packages/cli/src/commands/mcp.ts`；`scripts/demo.ts`。
- 文档：`docs/agent-access.md`、`docs/delivery-tasks.md`、`docs/demo.md`、`docs/hub-auth.md`、`docs/executors.md`、`docs/supervisor.md`；新增 `docs/roles.md`（写给使用者的角色与接入说明）。
- `schemas/`：角色文件、新事件、新接口的 JSON Schema。
- 数据：不兼容旧账本（使用者已确认）：账本文件改名为 `state/ledger-v2.db`，遇到上一版的 `ledger.db` 只按文件名拒绝启动并提示另建数据目录，原文件不动；`task_claims`、`task_submissions` 加列；`state/hub-tokens.json` 记录多一个可选字段；数据目录多 `config/principals/` 与 `state/credentials/`。
- 依赖：无新增；内核仍不依赖任何模型开发包。
