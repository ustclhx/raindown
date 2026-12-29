# Tasks

## 分工与依赖

| 组 | 内容 | 要先合并 |
|---|---|---|
| 1 接口 | 全部模式、事件、请求与返回、各组之间的函数签名 | — |
| 2 知识库 | 解析"怎么跑"、版本、固定、读固定的页、规范核法、资料库页、巡检 | 1 |
| 3 建单与读取 | 建单、领取核对、带任务编号读、读取记录、交结果核对、任务说明 | 1、2 |
| 4 复核与撤销 | 能不能完成的判断、规范复核任务、中枢退回、撤销、阶段 | 1、3 |
| 5 页面 | 全部网页改动 | 1（先对着假数据做），合并在 3、4 之后 |
| 6 收口 | 端到端、真 bot、升级与退回、字数 | 2、3、4、5 |

第 1 组合并时接口定死，之后要改接口先改第 1 组的文件并通知其他组。第 1 组合并后，2 和 5 同时开；2 合并后开 3；4 里不靠建单的部分（完成判断、复核表、撤销的纯函数）可以和 3 同时写，合并在 3 之后。**1 到 6 之间不部署**：中间版本会记下旧程序读不了的事件，但页面和核对还不全。

开工前：本变更的条文以 `remove-managed-dispatch`、`add-conversation` 改过之后的文字为底。它们归档后，把每条 MODIFIED 和 `openspec/specs/` 的现文再对一次，重跑 `openspec validate add-playbook-pages --strict`。

### 每组合并的条件

- `bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过。
- 本组对应的每个 Scenario 都有测试，合并请求里列出对照。
- 测试只用临时目录和临时 `RAINDOWN_HOME`；示例用虚构名字。
- 本组改到的文档在本组改完，不留给第 6 组。

### 共改文件

| 文件 | 谁改 |
|---|---|
| `core/src/ledger/{task,events,protocol}.ts`、`core/src/kb/schema.ts`、`core/src/schema/search.ts`、`schemas/` | 只有 1 |
| `core/src/kb/{norms,skills,knowledge}.ts` | 只有 2 |
| `hub/src/delivery/service.ts` | 3 先改建单、领取、上报；4 之后只改交结果后的完成与退回 |
| `hub/src/ledger/store.ts` 与核对文件 | 1 先让新事件一律写不进；3 换成读取记录的核对；4 换成撤销与复核的核对 |
| `hub/src/ui/`、`packages/ui/` | 只有 5 |

## 1. 接口

- [ ] 1.1 在 `core/src/kb/playbook.ts` 写"怎么跑"的模式和 `parsePlaybook(body, snapshot)` 的签名与返回（交付要求、必读页，或带行号的问题列表），字段类型直接引用 `core/src/ledger/delivery.ts`。验证：样例通过模式，写错键、类型、检查器各一例被拒。
- [ ] 1.2 `core/src/kb/schema.ts`：规范加 `check`、`enforced_by` 改成只读；资源加 `dataset` 与 `updates`、`read_with`；重新生成 `schemas/kb/` 与 `brain/AGENTS.md` 模板。验证：旧规范、旧资源样例照常读；`schemas:check` 通过。
- [ ] 1.3 `core/src/ledger/{task,events}.ts`：合同加 `playbook`、`norm_review`；`knowledge` 加 `playbook`、`reads`；规范副本的 `check` 加新的三种并保留旧的读法；加 `task.page_read`、`kb.revoked`、`task.norms_reviewed`；`task.returned` 允许中枢写。验证：一份升级前的账本样例全部读得进；三种事件各一例合法、一例多键被拒。
- [ ] 1.4 `core/src/ledger/protocol.ts`、`core/src/schema/search.ts`：建单请求加 `playbook`，和 `deliverable` 二选一（先看原始请求再套缺省）；`kb_get` 返回加 `version`；撤销的预览与确认请求；会话约定号加到 8。验证：两样都写、都不写、各写一样四种结果各有测试。
- [ ] 1.5 `hub/src/ledger/store.ts` 登记三种事件的写入者，核对暂时一律拒绝；写好第 3、4、5 组要用的函数签名和假数据（读固定的页、现在能不能完成、撤销影响哪些任务、任务页与知识页的取值）。验证：假数据通过类型检查；写任何新事件都被拒。

## 2. 知识库

- [ ] 2.1 `core/src/kb/playbook.ts`：实现解析与编成交付要求，和 `core/src/flows/` 的步骤编译共用一个函数；问题一次列全、带行号和改法。验证：`playbook-pages` 前两条的全部场景；工作流原有测试不改就过。
- [ ] 2.2 写入口接上解析：`core/src/write/`、`core/src/ops/` 里本人写入、提差异、批准差异三处；看不到与不存在同一句。验证：三个入口各测一次写错和写对，`brain/` 在写错时没有提交。
- [ ] 2.3 `core/src/kb/git-read.ts`、`core/src/kb/versions.ts`（新）：一次算出全库每页第几版，按提交缓存；`core/src/search/index-db.ts` 的 `kb_get` 返回带上。验证：只改附件、改回原样、未提交、不是 git 仓库；一万次提交的临时库量时间并记在测试里。
- [ ] 2.4 `core/src/kb/knowledge.ts`：快照固定做法与必读页；写"读这张任务固定的页"一个函数，删掉 `index-db.ts` 的 `getPinnedSkillEntry` 和 `ops/search.ts` 的 `localPinnedSkill`。验证：做法、必读页、指定技能、附件、历史丢失、没固定六种；原来固定技能的回归测试照过。
- [ ] 2.5 `core/src/kb/norms.ts`、`core/src/write/`：三种 `check` 的标注、写入必填、程序核的字段对照每类活、篇幅按实际核法算；删掉 `HUMAN_CHECK_TEXT`。验证：`norm-delivery` 里规范写法的三条的场景；标注字节数不超过原来的断言。
- [ ] 2.6 资料库页：四节与两个字段的校验；`core/src/write/lane.ts` 把它排除在自动生效外。验证："资料库页"四个场景，自动生效"逐条拦住"的新增两例。
- [ ] 2.7 `core/src/kb/patrol.ts`：加两类问题，必读页不算孤页。验证：每类一份该报、一份不误报。
- [ ] 2.8 文档：`docs/knowledge.md`（做法页写法与样例、版本、规范怎么核、资料库页）、`docs/prd.md` 里知识库部分。验证：文档里的样例由测试解析通过。

## 3. 建单与读取

- [ ] 3.1 `hub/src/delivery/service.ts` 建单：接 `playbook`，核必读页、撤销、指派的角色读不读得到、说明放不放得下；读不到知识库时本人与角色拒绝、自动开单照开并记下。同改 `hub/src/chat/new-task.ts`、`hub/src/suggestions/service.ts`、`hub/src/automation/` 的读不到分支。验证："按做法页建任务""知识库读不到时怎么开单"的场景，各入口各一例。
- [ ] 3.2 `core/src/ops/` 的 `task_create` 与命令行 `raindown task new --playbook`。验证：两个入口建出的合同相同；加上建任务的清单不超过 5000 字符。
- [ ] 3.3 `core/src/principals/permits.ts`：加"必读页读不到"，领取、领下一件、指派、换手、上报共用。验证：每个入口一例，对角色的话里没有页名。
- [ ] 3.4 `hub/src/kb/index.ts`、`core/src/ops/search.ts`：带任务编号读固定的页，三种读不到同一句；参数说明等长替换。验证："带任务编号读固定的页"全部场景，两种回答逐字节比较；清单字数测试不改上限就过。
- [ ] 3.5 读取记录：在最后一次资格核对之后写 `task.page_read` 再返回；`hub/src/ledger/` 换成真的核对。验证：漏读、旁人代读、领取前读、旧领取读、连读三次、写失败可重试；读与放回同时发生时只有一个结果。
- [ ] 3.6 交结果核对：缺读和缺字段一起列全，写进账本时再核。验证："交结果时核对读过没有"全部场景，加上"改一页就换了要求"从建单走到完成。
- [ ] 3.7 `core/src/principals/{brief,brief-layout,brief-trim}.ts`：做法一节，不让位；没有做法时说明不变。验证：最长夹具不超过 8192 与 1024；不用做法的说明和改动前的样本逐字节比较。
- [ ] 3.8 文档：`docs/delivery-tasks.md`、`docs/agent-access.md`（怎么带编号读、缺读怎么补、同一个 bot 两个会话分不开）。验证：文档里的调用在测试中枢上照着走一遍能交成。

## 4. 复核与撤销

- [ ] 4.1 `core/src/ledger/auto-accept.ts`：一个"现在能不能完成"的函数，交结果、取证回来、复核回来和账本核对四处共用；补上规范与规范没放全两条。验证：检查、取证、规范、要不要本人看的组合表；升级前的任务结果不变。
- [ ] 4.2 规范复核任务：`hub/src/delivery/norm-review.ts`（新）按规范编表、同批建任务、重交取代、自动结束；给复核角色看原结果沿用现有审查的规则。验证："必须核的规范由指定角色复核"的场景；复核任务不触发审查规则。
- [ ] 4.3 复核结论：写 `task.norms_reviewed`，完成、退回、交给本人三种去向，中枢最多退两次；复核失败、到期、没人来领、角色不在各走到"交给本人"。验证："复核的结论决定完成还是退回"全部场景；中枢在结论前后重启各一次。
- [ ] 4.4 撤销：`hub/src/kb/revoke.ts`（新）、命令行 `raindown kb revoke`，先列后撤，同批取消任务、停掉工作流运行；建单、领取、重试、读取核撤销。验证："本人撤销一页"全部场景；撤销与建单、领取、交结果同时发生。
- [ ] 4.5 `hub/src/ledger/`：撤销、复核、中枢退回、自动完成换成真的核对，投影与重建。验证：`task-ledger` 全部场景，每条核对各一个写不进的反例。
- [ ] 4.6 `core/src/ledger/stage.ts`：等复核的阶段；提醒、收件箱、日报、命令行里跟着写对。验证："等复核"场景；等复核期间没有推送。
- [ ] 4.7 工作流运行页的数据里列出没核过的规范。验证：一次带复核规范的运行照常走完，最后列出那一条。
- [ ] 4.8 文档：`docs/roles.md`（复核角色怎么设、怎么答）、`docs/prd.md` 原则里"谁能验收"加上指定的复核角色、`docs/delivery-tasks.md` 的撤销。验证：`git grep` 搜不到"需要人核对"和旧的说法，历史记录除外。

## 5. 页面

- [ ] 5.1 `packages/ui/src/raindown/app-shell.tsx`：侧栏和手机底栏去掉对话，对话页标看板。同改 `docs/prd.md`、`docs/ui-design.md` 里导航的说法。验证："导航"全部场景，手机与桌面各走一遍，从看板卡片打开对话并发出一句。
- [ ] 5.2 知识首页、列表、搜索按三组：`hub/src/ui/knowledge-{routes,views}.tsx`。验证："三组"场景；原有知识页测试照过。
- [ ] 5.3 条目页：第几版、用过它的任务、做法页的说明与能不能开单、撤销的确认页。验证：条目页两个场景；用过它的任务超过 20 条时只列最近的。
- [ ] 5.4 知识表单：规范选怎么核、资料库的两项与四个小标题、做法页样例、按行报错：`hub/src/ui/knowledge-form*.tsx`。验证："写一页做法"场景；样例原样能保存。
- [ ] 5.5 新建任务页"按什么做"：`hub/src/ui/new-task-views.tsx` 与路由。验证："选一页做法"场景，没有脚本时也走一遍。
- [ ] 5.6 任务页"按哪几页做"，签收区列没核过的，工作流运行页同样列出：`hub/src/ui/task-{about-view,views,review-view}.tsx`。验证：三个场景，加一张升级前的旧任务。
- [ ] 5.7 走查：`bun scripts/ui-walk.ts` 看以上每页的手机、桌面、深色、浅色截图，按 `docs/ui-design.md` 核文字。验证：截图逐张看过，文案测试通过。

## 6. 收口

- [ ] 6.1 端到端：一份临时数据目录里，写做法、开单、漏读被退、补读、复核没过、返工、完成，再改一页开新单，全程只改一页。验证：脚本从头跑通，"等你"里一次都没有出现合格的普通任务。
- [ ] 6.2 升级与退回：用升级前程序造的临时数据目录升级，再按 `docs/install.md` 退回；文档补上这一版不能单独换回程序。验证：旧任务交成、旧规范照常；旧程序打开新数据时报错停下；退回后和备份一致。
- [ ] 6.3 字数：量六个基本工具、加建任务的清单、普通任务和带 5 页必读的任务走一遍的总字数，记进现有的字数测试。验证：原来几个上限的数一个都没有改大。
- [ ] 6.4 真 bot：前面几条都过了再部署，然后请使用者现有的一个 bot 按一页虚构内容的做法做一张任务。验证：它只看说明就读对了版本、交成了；没读的那次被退后自己补上。
- [ ] 6.5 `docs/demo.md` 与演示数据加一页做法；全仓库按旧说法再搜一遍。验证：演示能跑；`openspec validate add-playbook-pages --strict` 通过。
