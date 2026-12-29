# Tasks

## 分工与依赖

| 组 | 内容 | 要先合并 |
|---|---|---|
| 1 接口与窄路 | 模式、事件、接口一次定死；删旧工作流的定义、编辑页和引擎分支；本人开始一页多步做法并走完 | `add-playbook-pages` 全部 |
| 2 自己开始 | 定时、接着上一件、去重、没开成、预期 | 1 |
| 3 总管 | 用指定的做法开工、读结果、叫醒、派活按做法 | 1；3.2、3.3 里没开成和预期的部分等 2.3 |
| 4 规则与约定 | 定时规则、自带约定、取证、体检 | 1 |
| 5 页面 | 画布和全部网页 | 1；没开成、预期的部分等 2.3 |
| 6 收口 | 删干净、端到端、升级、文档、演示 bot | 2、3、4、5 |

1 合并后 2、3、4、5 同时开。**6.5 之前不部署**。1 合并到 5 合并之间，网页上暂时不能开始多步的做法，用命令行。

条文里 MODIFIED、REMOVED 有几条对着还没归档的 `add-flows`、`add-conversation`、`add-playbook-pages`。不挡开工；归档本变更之前要等它们先归档，再把每条和现文对一次，重跑 `openspec validate add-playbook-flows --strict`。

每组合并的条件：`bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；对应的每个 Scenario 都有测试，合并请求列出对照；只用临时 `RAINDOWN_HOME` 和虚构名字。

### 文件归谁

1 合并以后，每个文件只有一组能改。要改别组的文件，把要接的一行交给那一组。

| 组 | 改这些 | 不碰 |
|---|---|---|
| 1 | `schemas/`、`core/src/ledger/{flow-events,events,protocol}.ts`、`core/src/schema/workspace.ts`、`core/src/workspace-entry.ts`、`core/src/flows/`、`core/src/kb/{playbook,pinned-run}.ts`、`core/src/deliverables/builtin.ts`、`core/src/automation/schema.ts`、`core/src/suggestions/schema.ts`、`hub/src/flows/`、`hub/src/ledger/{flow,flow-checks}.ts`、`hub/src/delivery/service.ts`、`cli`；`hub/src/ui/` 只为删掉编辑页和让运行页编得过 | `hub/src/chat/`、`hub/src/automation/`、`hub/src/wake/`、`docs/` |
| 2 | `hub/src/flows/`（`entry-view.ts` 除外）、`hub/src/ledger/{flow,flow-checks}.ts`、`hub/src/scheduling/`、`hub/src/inbox/` | 上面 1 定死的模式；`hub/src/automation/`、`hub/src/ui/`、`hub/src/wake/` |
| 3 | `hub/src/chat/`、`hub/src/wake/`、`hub/src/flows/entry-view.ts`（新）、`core/src/ops/{delivery,tasks}.ts`、`core/src/principals/visibility.ts`、`hub/test/agent-text-size.test.ts` | `hub/src/flows/service.ts`、`hub/src/delivery/`、`hub/src/ui/` |
| 4 | `core/src/automation/`、`core/src/deliverables/`、`core/src/{init,doctor}.ts`、`core/src/kb/playbook.ts`（取证）、`hub/src/automation/`、`hub/src/delivery/`、`hub/src/suggestions/` | `core/src/flows/`、`hub/src/flows/`、`hub/src/chat/`、`hub/src/ui/` |
| 5 | `hub/src/ui/`、`packages/ui/`、`hub/test/ui-pages.ts`、`scripts/ui-walk*` | `core/src/`、`hub/src/` 里 `ui/` 以外的 |
| 6 | `docs/`、`scripts/`（走查除外）、`core/src/deliverables/load.ts` 的最后删除 | 只修端到端查出的错，修在哪个文件就写明 |

## 1. 接口与窄路

- [ ] 1.1 定死模式：`flow.started`（`gives` 列表、`pinned`、`flow_id` 放宽、谁开始的；没有 `pinned` 的只能读不能写）、`flow.missed`、项目文件的 `posts` 和 `playbooks`、总入口和规则的 `playbook`（旧的 `deliverable` 读得进、不再收）、约定号加一；design"接口"一节的签名和 `RunView` 多出的字段。验证：升级前的账本样例和带 `deliverable: general` 的项目文件都读得进；新写没有 `pinned` 的被拒。
- [ ] 1.2 `core/src/kb/playbook.ts`：解析全部新键，按行报错。验证："多步的写法""整页的写法和不能写的""保存时查清多步的写法"的场景，三个写入口各一错一对；文档样例由测试编过；单步页的结果逐字节不变。
- [ ] 1.3 `core/src/flows/compile.ts`（新）、`{check,deliverable,brief}.ts`：做法页加岗位编成定义。验证：两个旧模板各写成一页，走出的结果和原来的一样；随机次序 2000 组改用编出来的定义跑绿。
- [ ] 1.4 `core/src/kb/pinned-run.ts`（新）、`hub/src/flows/{service,apply-moves}.ts`、`hub/src/ledger/flow-checks.ts`：开始时一次固定，建每步时抄出来。验证："一次运行从头到尾按同一版"全部场景，退回、换人、重启各一例；步骤里漏读被退。
- [ ] 1.5 删：`hub/src/flows/files.ts`、`core/src/flows/templates/`、`flow-form*.ts(x)` 和编辑页，引擎里的 `when`、跳过、`unchecked`、每步取快照、`gives` 映射写法。验证：`git grep` 只在 `flow-events.ts` 的读取格式里还有映射写法；1.3 的随机测试再跑一遍仍绿。
- [ ] 1.6 旧运行的简单看法和停掉。验证："升级前开始的运行"两个场景，用升级前程序造的账本。
- [ ] 1.7 `core/src/workspace-entry.ts`、`hub/src/flows/service.ts`、`hub/src/delivery/service.ts`、`cli`：改岗位和开关并保留注释，本人开始，试排。验证："岗位由谁担任写在项目里""开跑"的场景；每一步最长时整份不超过 8192 字节。
- [ ] 1.8 验收：真实中枢走一遍"两个写、一个合、一个复核、退回一次再过"，途中改做法页、规范、必读页各一次。验证："两个模型写、一个合、一个复核能走完"全部场景，"等你"和收件箱里没有它；从账本重放相同。

## 2. 自己开始

- [ ] 2.1 `hub/src/flows/schedule.ts`（新）登记 `every:`，接上配置核对。验证：三种写法、手改后 30 秒内生效、运行途中新打开不记错过、停机和睡眠错过只记最近一次。
- [ ] 2.2 `hub/src/flows/service.ts`：接着上一件，和走完同一批写。验证："自己开始"全部场景；走完那一刻停掉中枢 20 次，每次恰好开一次。
- [ ] 2.3 去重、没开成、收件箱一条、预期。验证："同一时刻只开一次""没开成的要看得见""是否符合预期"全部场景；五种原因各一例。

## 3. 总管

- [ ] 3.1 `core/src/ops/delivery.ts`、`hub/src/chat/`：填做法开工；派活按总入口选的做法，没选或写着自带的名字就用自带的，写着别的就停。验证："总管用指定的做法开工"和 `project-entry` 全部场景，"总入口写着自定义的"场景；六个基本工具的实测值不改，建任务的只多不超过 200 字符。
- [ ] 3.2 `core/src/ops/tasks.ts`、`core/src/principals/visibility.ts`、`hub/src/flows/entry-view.ts`：列表里的运行、按编号读。验证："总管读得到结果""总管看得到的运行"全部场景；旁人读 100 次与不存在逐字节相同；外部内容只剩占位那句。
- [ ] 3.3 `hub/src/wake/`：停下、最后的结果、没开成。验证："停过两次才走完""符合预期的例行运行"场景；重启不重发，没登记通知的不出错，本人开的不叫。

## 4. 规则与约定

- [ ] 4.1 `core/src/kb/playbook.ts`、`hub/src/delivery/{hub-probe,evidence}.ts`：做法页能写中枢取证。验证："由中枢取证的做法"场景；取证通过、没过、没测成和原来一致。
- [ ] 4.2 `core/src/init.ts`、`hub/src/{delivery,suggestions}/`：改用自带三份，不再读目录，不再写文件。验证：`deliverable-spec` 的场景（总入口那条归 3.1）；升级前按自定义约定开的任务照收；写着自定义约定的待批建议批不了并写明原因。
- [ ] 4.3 `core/src/automation/`、`hub/src/automation/`：不执行也不收"总是"，规则改选做法页；分诊、审查、有线索才开照旧。验证：`automation-rules` 各条的场景；带旧规则的角色文件照常能用。
- [ ] 4.4 `core/src/doctor.ts`：列出不再生效的旧设置和照哪页改写。验证："旧设置不再生效，写明怎么改"全部场景；只有自带三份时一条不提，旧版带人工确认的 `general` 要提。

## 5. 页面

- [ ] 5.1 `packages/ui/src/raindown/flow-canvas.tsx`（新）、`hub/src/ui/canvas-model.ts`（新）：先用假数据做完再接真的。验证："由做法页画出流程""点得到、手机看得清"的场景；没有新依赖、行内样式和脚本。
- [ ] 5.2 运行页叠加进度和资料线；旧运行用简单样子。验证："运行时叠加进度""资料怎么进来、怎么回去"全部场景，500 组随机比对。
- [ ] 5.3 `hub/src/ui/knowledge-*.tsx`：多步的说明、样例、按行报错、总字数，做法页上的图。验证：三页样例（单步、每日检查、几个人各写再合稿复核）原样能保存。
- [ ] 5.4 项目页"做法"一节、岗位和开关的表单、总入口设置改选做法、新建任务页、角色页旧规则旁边的说明。验证：`task-board-web` 全部场景，没有脚本也走一遍；没用过的人从样例到开始不超过 3 分钟。
- [ ] 5.5 `bun scripts/ui-walk.ts` 走以上每页的手机、平板、桌面和深浅色。验证：截图逐张看过，文案测试通过。

## 6. 收口

- [ ] 6.1 删掉约定目录的读取（`core/src/deliverables/load.ts` 里只给它用的部分，体检比对要用的留下）。验证：`git grep` 除体检外没有读 `config/deliverables`、`config/flows` 的代码。
- [ ] 6.2 端到端：定时开、数据没读到、和预期不同、总管读到、提议改页、批准、下一次按新版。验证：正常的一天本人一条消息也没收到；画布每一步和账本一致。
- [ ] 6.3 升级与退回：旧程序造两份数据，一份只有自带设置，一份有旧工作流、旧规则、自定义约定和没走完的运行。验证：前一份升级后不改文件就能用、体检不提；后一份照列出的处理完能用；按文档整份退回后与备份一致。
- [ ] 6.4 文档统改：`docs/flows.md` 并进 `docs/knowledge.md`，升级说明写旧设置怎么改写，其余见 proposal。验证：样例由测试编过；`git grep` 搜不到"从模板加工作流""自定义交付约定"等旧说法。
- [ ] 6.5 演示 bot：隔离的临时数据，登记两种模型的演示 bot 真走一次独立写、合稿、复核、退回；再走一次定时。验证：只看说明就读对版本并交成；记下每步实际读了多少字。通过后才部署。
