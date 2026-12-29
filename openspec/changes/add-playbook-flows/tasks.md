# Tasks

## 分工与依赖

| 组 | 内容 | 要先合并 |
|---|---|---|
| 1 接口与窄路 | 模式、事件、接口一次定死；本人开始一页多步做法并走完，版本固定 | `add-playbook-pages` 全部 |
| 2 自己开始 | 定时、接着上一件、去重、没开成、预期 | 1 |
| 3 总管 | 用指定的做法开工、读结果、通知 | 1；读没开成和预期的部分等 2.3 |
| 4 换掉旧设置 | 转换、定时规则、交付约定、取证 | 1 |
| 5 页面 | 画布和全部网页 | 1；没开成、预期等 2.3，删旧编辑页和 4.4 一起 |
| 6 收口 | 端到端、升级与退回、文档、演示 bot | 2、3、4、5 |

1 合并后 2、3、4、5 同时开。**6.4 之前不部署**。

条文里 MODIFIED、REMOVED 有几条对着还没归档的 `add-flows`、`add-conversation`、`add-playbook-pages`。不挡开工；归档本变更之前要等它们先归档，再把每条和现文对一次，重跑 `openspec validate add-playbook-flows --strict`。

每组合并的条件：`bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；对应的每个 Scenario 都有测试，合并请求列出对照；只用临时 `RAINDOWN_HOME` 和虚构名字。

### 共改文件

| 文件 | 谁改 |
|---|---|
| `core/src/ledger/{flow-events,events,protocol}.ts`、`core/src/schema/workspace.ts`、`core/src/flows/{schema,types}.ts`、`hub/src/flows/types.ts`、`schemas/` | 只有 1 |
| `core/src/kb/playbook.ts`、`core/src/flows/{check,deliverable}.ts` | 1，合并后只有 4（取证） |
| `hub/src/flows/{service,apply-moves}.ts`、`hub/src/ledger/{flow,flow-checks}.ts` | 1，合并后只有 2 |
| `hub/src/chat/entry.ts`、`core/src/ops/{delivery,tasks}.ts`、`core/src/principals/visibility.ts` | 只有 3；4 要换掉约定名的地方由 3 接上 |
| `hub/src/delivery/service.ts` | 1 接"会开成运行的页"，合并后只有 4 |
| `core/src/automation/`、`hub/src/automation/`、`core/src/deliverables/`、`core/src/{init,doctor}.ts` | 只有 4 |
| `hub/src/ui/`、`packages/ui/`、`hub/test/ui-pages.ts` | 只有 5 |
| `docs/` | 只有 6 |

## 1. 接口与窄路

- [ ] 1.1 定死模式：`flow.started`（`gives` 多认列表、`pinned`、`flow_id` 放宽、谁开始的）、`flow.missed`、项目文件的 `posts` 和 `playbooks`、约定号加一；design"接口"一节的签名和 `RunView` 多出的字段（版本、预期、谁开始的）。验证：升级前的账本样例全部读得进、重放结果不变；旧事件和新事件各一例。
- [ ] 1.2 `core/src/kb/playbook.ts`：解析全部新键，按行报错。验证："多步的写法""整页的写法和不能写的""保存时查清多步的写法"的场景，三个写入口各一错一对；文档样例由测试编过；单步页的结果逐字节不变。
- [ ] 1.3 `core/src/flows/{compile.ts（新）,check.ts,deliverable.ts}`：做法页加岗位编成定义。验证：两个旧模板各写成一页，编出的定义和原来的走出同样的结果；现有随机次序测试改用编出来的定义再跑一遍。
- [ ] 1.4 `core/src/kb/pinned-run.ts`（新）、`hub/src/flows/{service,apply-moves}.ts`、`hub/src/ledger/flow-checks.ts`：开始时一次固定，建每步时抄出来；没有固定的旧运行照旧。验证："一次运行从头到尾按同一版"全部场景，退回、换人、重启各一例；步骤里漏读被退。
- [ ] 1.5 `core/src/workspace-entry.ts`、`hub/src/flows/service.ts`、`hub/src/delivery/service.ts`、`cli`：改岗位和开关并保留注释，本人开始，试排。验证："岗位由谁担任""开跑"的场景；每一步最长时整份不超过 8192 字节。
- [ ] 1.6 验收：真实中枢走一遍"两个写、一个合、一个复核、退回一次再过"，途中改做法页、规范、必读页各一次。验证：条文"两个模型写、一个合、一个复核能走完"全部场景，"等你"和收件箱里没有它；从账本重放相同。

## 2. 自己开始

- [ ] 2.1 `hub/src/flows/schedule.ts`（新）登记 `every:`，接上配置核对。验证：三种写法、手改后 30 秒内生效、运行途中新打开不记错过、停机和睡眠错过只记最近一次。
- [ ] 2.2 `hub/src/flows/service.ts`：接着上一件，和走完同一批写。验证："自己开始"全部场景；走完那一刻停掉中枢 20 次，每次恰好开一次。
- [ ] 2.3 去重、没开成、收件箱一条、预期。验证："同一时刻只开一次""没开成的要看得见""是否符合预期"全部场景；五种原因各一例。

## 3. 总管

- [ ] 3.1 `core/src/ops/delivery.ts`、`hub/src/chat/entry.ts`：填做法开工。验证："总管用指定的做法开工"全部场景；`hub/test/agent-text-size.test.ts` 六个基本工具的实测值不改，建任务的只多不超过 200 字符。
- [ ] 3.2 `core/src/ops/tasks.ts`、`core/src/principals/visibility.ts`、`hub/src/flows/entry-view.ts`（新）：列表里的运行、按编号读。验证："总管读得到结果""总管看得到的运行"全部场景；旁人读 100 次与不存在逐字节相同；外部内容只剩占位那句。
- [ ] 3.3 `hub/src/wake/`：走完、停下、没开成叫一次。验证：三种各一次，重启不重发，没登记通知的不出错，本人开的不叫。

## 4. 换掉旧设置

- [ ] 4.1 `core/src/kb/playbook.ts`、`hub/src/delivery/{hub-probe,evidence}.ts`：做法页能写中枢取证。验证："由中枢取证的做法"场景；取证通过、没过、没测成和原来一致。
- [ ] 4.2 `core/src/deliverables/`、`core/src/init.ts`：自带三份随程序走，不再读目录。验证："交付约定"两条的场景；升级前按自定义约定开的任务照收。
- [ ] 4.3 `core/src/automation/`、`hub/src/automation/`：不执行也不收"总是"，`deliverable` 换成 `playbook`；分诊、审查、有线索才开照旧。验证：`automation-rules` 各条的场景；带旧规则的角色文件照常能用。
- [ ] 4.4 `scripts/convert-playbooks.ts`（新）：先列后写。验证："旧设置转成做法页"全部场景；两个旧模板、三种定时、带取证的、改过的通用约定、带 `when` 的各一例；写到一半失败时什么都没变。
- [ ] 4.5 删掉 `hub/src/flows/files.ts`、`core/src/flows/templates/` 和只给它们用的代码，`core/src/doctor.ts` 报遗留。验证：`git grep` 搜不到 `config/flows` 的读写，只剩转换和体检。

## 5. 页面

- [ ] 5.1 `packages/ui/src/raindown/flow-canvas.tsx`（新）、`hub/src/ui/canvas-model.ts`（新）：先用假数据做完再接真的。验证："由做法页画出流程""点得到、手机看得清"的场景；没有新依赖、行内样式和脚本。
- [ ] 5.2 运行页叠加进度和资料线。验证："运行时叠加进度""资料怎么进来、怎么回去"全部场景，500 组随机比对。
- [ ] 5.3 `hub/src/ui/knowledge-*.tsx`：多步的说明、样例、按行报错、总字数，做法页上的图。验证：样例原样能保存。
- [ ] 5.4 项目页"做法"一节、岗位和开关的表单、新建任务页；删掉 `flow-form*.ts(x)` 和工作流编辑页。验证：`task-board-web` 全部场景，没有脚本也走一遍；没用过的人从样例到开始不超过 3 分钟。
- [ ] 5.5 `bun scripts/ui-walk.ts` 走以上每页的手机、平板、桌面和深浅色。验证：截图逐张看过，文案测试通过。

## 6. 收口

- [ ] 6.1 端到端：定时开、数据没读到、和预期不同、总管读到、提议改页、批准、下一次按新版。验证：正常的一天本人一条消息也没收到；画布每一步和账本一致。
- [ ] 6.2 升级与退回：旧程序造的数据（含跑到一半的运行）转换、升级、走完；按文档整份退回后与备份一致。验证：`scripts/upgrade-check.ts` 加这一例。
- [ ] 6.3 文档统改：`docs/flows.md` 并进 `docs/knowledge.md`，其余见 proposal。验证：样例由测试编过；`git grep` 搜不到"从模板加工作流""自定义交付约定"等旧说法。
- [ ] 6.4 演示 bot：隔离的临时数据，登记两种模型的演示 bot 真走一次独立写、合稿、复核、退回；再走一次定时。验证：只看说明就读对版本并交成；记下每步实际读了多少字。通过后才部署。

## Workflow follow-up

- 升级前开始的运行都走完后，删掉没有固定版本的那一支和工作流映射写法的编法（读旧事件的留着），再删转换脚本。
