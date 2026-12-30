# Tasks

## 分工与依赖

| 组 | 内容 | 要先合并 |
|---|---|---|
| 1 公共接口 | 模式、事件、接口定死并接通能跑；删旧引擎分支；本人用命令行开始一页多步做法并走完 | `add-playbook-pages` 第 1–4 组（已合并） |
| 2 定时 | 登记、去重、没开成、重启后核、预期进收件箱 | 1 |
| 3 总管 | 用指定的做法开工、读结果、叫醒 | 1；3.4 等 2.3 |
| 4 规则与约定 | 定时规则、自带约定、取证、改页的影响、体检 | 1 |
| 5 页面 | 画布和全部网页 | 1，先用样例数据；5.6 等 2、3、4 |
| 6 收口 | 删干净、端到端、升级、文档、演示 bot | 2、3、4、5 |

1 合并后 2、3、4、5 同时开。1 合并到 5 合并之间，网页上暂时不能开始多步的做法，用命令行。

**只挡部署、不挡合并的**：`add-playbook-pages` 的 5.1–5.4，本变更的 6.2–6.5。都过了才部署。**只挡归档的**：`add-flows`、`add-conversation`、`add-playbook-pages` 要先归档，再把 MODIFIED、REMOVED 每条和现文对一次，重跑 `openspec validate add-playbook-flows --strict`。

每组合并的条件：`bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；对应的每个 Scenario 都有测试，合并请求列出对照；只用临时 `RAINDOWN_HOME` 和虚构名字。

### 文件归谁

第 1 组可以改下面全部的产品代码，把接口和调用方接通。它合并以后，每个文件只归一组；要改别组的，把要接的一行交给那一组。要动 `schemas/` 或第 1 组定死的模式，回到主管定。

| 组 | 1 合并以后归它的 |
|---|---|
| 2 | `hub/src/flows/`（`entry-view.ts` 除外）、`hub/src/ledger/{flow,flow-checks}.ts`、`hub/src/scheduling/`、`hub/src/scheduler/`、`hub/src/server/run.ts`、`hub/src/inbox/` |
| 3 | `hub/src/chat/`、`hub/src/wake/`、`hub/src/flows/entry-view.ts`、`hub/src/ledger/{routes,tasks}.ts`、`core/src/ops/{delivery,tasks}.ts`、`core/src/principals/visibility.ts`、`core/src/daemon/client.ts`、`hub/test/agent-text-size.test.ts` |
| 4 | `core/src/automation/`、`core/src/deliverables/`、`core/src/{init,doctor}.ts`、`core/src/kb/playbook.ts`、`core/src/write/knowledge.ts`、`hub/src/automation/`、`hub/src/delivery/`、`hub/src/suggestions/`、`cli` |
| 5 | `hub/src/ui/`、`packages/ui/`、`hub/test/ui-pages.ts`、`scripts/ui-walk*` |
| 6 | `docs/`、`scripts/`（走查除外）；端到端查出的错修在哪个文件就写明 |

## 1. 公共接口

- [x] 1.1 定死模式并重新生成 `schemas/`：`flow.started`（`gives` 列表、`pinned`、第几版、`result`、`expect`、岗位名、谁开始的、`flow_id` 放宽）、`flow.missed`、项目文件的 `posts` 和 `playbooks`、总入口和规则的 `playbook`、做法页全部新键（含取证）、建任务的两种回执、约定号加一。验证：升级前的账本样例和带 `deliverable: general` 的项目文件都读得进；手改坏一个岗位只有那一项不生效。
- [x] 1.2 `core/src/kb/playbook.ts`、`core/src/flows/{steps,staff}.ts`（新）、`{check,deliverable,brief}.ts`：步骤图和运行定义分成两个类型。验证："多步的写法""整页的写法和不能写的""按开出来的是什么查""保存时查清多步的写法"的场景；最长的技能名、12 步、11 步加本人看稿、保留的标识各一例；文档样例由测试编过；单步页的结果逐字节不变。
- [x] 1.3 `core/src/kb/pinned-run.ts`（新）、`hub/src/flows/{service,apply-moves}.ts`、`hub/src/delivery/service.ts`：开始时一次固定；放行、候补、换人、领、交都按此刻的权限核。验证："一次运行从头到尾按同一版""固定的页读不到时""开始时核人"全部场景。
- [x] 1.4 `hub/src/ledger/{store,flow-checks,flow}.ts`：新写入和重放的核对分开；`startRun`、`recordMissed` 能用，同一计划时刻合计一条。验证：没有 `pinned` 的新写被拒、旧事件能重放；"开始"和"没开成"两种次序同时写各一例，重建后再写仍被拒。
- [x] 1.5 `finalResult` 一处取，运行页改用它。验证："最后结果只有一份"场景；步骤写的次序打乱、退回后有旧稿、没有长文、本人就用这一版、没有结果各一例。
- [x] 1.6 旧运行：`isLegacyRun` 接到领取、清扫、候补、叫醒和收件箱；简单看法的数据和停掉。验证："升级前开始的运行"两个场景，账本由升级前的程序造，含跳过、停因、返工和在手的领取，停掉后重建两次相同。
- [x] 1.7 回执两种接到 `hub/src/delivery/routes.ts`、`core/src/daemon/client.ts`、`core/src/ops/delivery.ts`、命令行；本人开始、兑现不了的参数当场拒绝、看过以后变了就不开；改岗位和开关并保留注释。验证："做不到的参数当场拒绝""开跑"的场景；经真实客户端各收一种回执；每一步最长时整份不超过 8192 字节。
- [x] 1.8 删：`hub/src/flows/files.ts`、`core/src/flows/templates/`、`flow-form*.ts(x)` 和编辑页，引擎里的 `when`、跳过、`unchecked`、每步取快照、`gives` 映射写法。验证：两个旧模板各写成一页（都带本人看稿），走出的结果和原来一样；现有随机次序 2000 组改用编出来的定义，删之前、删之后都绿。
- [x] 1.9 验收：真实中枢用命令行走一遍"两个写、一个合、一个复核、退回一次再过"，途中改做法页、规范、必读页各一次。验证："两个模型写、一个合、一个复核能走完"全部场景。

## 2. 定时

- [ ] 2.1 `hub/src/flows/schedule.ts`（新）、`hub/src/server/run.ts`、`hub/src/scheduling/`：登记 `every:`，配置写完立即核、手改后 30 秒内核，登记不上的给出原因。验证："自己开始"全部场景，跳过和重复的钟点用固定时钟；"启动时页面是坏的"场景；坏掉的时点分启动、核对、触发途中三例。
- [ ] 2.2 重启和醒来后核最近一个计划时刻。验证："重启后核有没有漏开"全部场景。
- [ ] 2.3 到点开始、没开成、收件箱一条、和预期不同的一条。验证："同一时刻只开一次""没开成的要看得见""是否符合预期"全部场景；五种原因各一例；停在写入前、写入后、通知前三处各重启一次。

## 3. 总管

- [x] 3.1 `core/src/ops/delivery.ts`、`hub/src/chat/`：填做法开工，候补也核名单，次数共用，重发先核身份。验证："总管用指定的做法开工""总管开工的次数和重发"和 `project-entry` 全部场景；六个基本工具的实测值不改，建任务的只多不超过 200 字符。
- [x] 3.2 派活按总入口选的做法；没选或写着自带的名字就用自带的，写着别的、选的页不能用了就停。验证："总入口写着自定义的"场景；默认做法被删、变成运行各一例。
- [x] 3.3 `hub/src/ledger/{routes,tasks}.ts`、`core/src/{ops/tasks,principals/visibility,daemon/client}.ts`、`hub/src/flows/entry-view.ts`（新）：列表里的运行、按编号读。验证：全部经真实角色客户端：建、列、读、重发；"总管读得到结果""总管看得到的运行"全部场景；外部内容在摘要、字段、停因、没开成原因各处都只剩那一句。
- [x] 3.4 `hub/src/wake/`：停下、最后的结果、没开成；列表和编号里的没开成。验证："叫总管几次"全部场景；没登记通知的不出错，本人开的不叫。

## 4. 规则与约定

- [x] 4.1 `core/src/kb/playbook.ts`、`hub/src/delivery/{hub-probe,evidence}.ts`：做法页的中枢取证。验证："由中枢取证的做法"场景；取证通过、没过、没测成和原来一致。
- [x] 4.2 `core/src/{init,deliverables/}`、`hub/src/{delivery,suggestions}/`：改用自带三份，不再读目录，不再写文件；请求里不收 `deliverable`。验证：`deliverable-spec` 的场景（总入口那条归 3.2）、"两样都写""旧的写法"；升级前按自定义约定开的任务照收；写着自定义约定的待批建议批不了并写明原因。
- [x] 4.3 `core/src/automation/`、`hub/src/automation/`：不执行也不收"总是"，规则改选做法页，执行前重核。验证：`automation-rules` 各条的场景；带旧规则的角色文件照常能用。
- [x] 4.4 `core/src/write/knowledge.ts`、`hub/src/suggestions/`、`cli`：算出改一页会影响哪些项目，提交时重核。验证："改页前写明会影响哪里"场景，直接保存、批准、命令行各一例；升级前批过的建议在历史里仍对得上；角色的返回里没有任何项目的设置。
- [x] 4.5 `core/src/doctor.ts`：列出不再生效的旧设置和照哪页改写、没登记上的定时。验证：体检的部分覆盖"旧设置不再生效，写明怎么改"；只有自带三份时一条不提，旧版带人工确认的 `general` 要提；目录里的链接不跟。

## 5. 页面

- [ ] 5.1 `packages/ui/src/raindown/flow-canvas.tsx`、`hub/src/ui/canvas-model.ts`（都是新）：先用样例数据做完再接真的。验证："由做法页画出流程""点得到、手机看得清"的场景；没有新依赖、行内样式和脚本。
- [ ] 5.2 运行页叠加进度和资料线；旧运行用 1.6 给的数据画简单样子。验证："运行时叠加进度""资料怎么进来、怎么回去"全部场景；拿 1.8 随机测试的事件逐步比图和账本；建议的五种状态、历史读不到各一例。
- [ ] 5.3 `hub/src/ui/knowledge-*.tsx`：沿用现有编辑页，加多步的说明、样例、按行报错、总字数、流程图；保存前按步骤并排列出实际匹配的规范。不做第二份流程编辑器。验证：三页样例（单步、每日检查、几个人各写再合稿复核）原样能保存。
- [ ] 5.4 项目页"做法"一节、岗位和开关的表单、总入口设置改选做法、新建任务页、角色页旧规则旁边的说明。验证：`task-board-web` 全部场景，没有脚本也走一遍；"能看"和"能开始"分开写。
- [ ] 5.5 保存和批准做法页时写明影响。验证：影响变了时不写入，写好的字留着；批准没有多出一次确认，直接保存、删除和退回先给出影响、再交一次才写。
- [ ] 5.6 接上 2、3、4 的真实数据，`bun scripts/ui-walk.ts` 走以上每页的手机、平板、桌面和深浅色。验证：截图逐张看过，文案测试通过；没用过的人从样例到开始不超过 3 分钟。

## 6. 收口

- [ ] 6.1 删掉约定目录的读取（体检要用的留下）。验证：`git grep` 除体检外没有读 `config/deliverables`、`config/flows` 的代码。
- [ ] 6.2 端到端：定时开、数据没读到、和预期不同、总管读到、提议改页、批准、下一次按新版。验证：正常的一天本人一条消息也没收到；画布每一步和账本一致。
- [ ] 6.3 重放 12 个复查：去掉敏感内容的样本，预先写好每件应该的结果。验证：逐件核开始了几次、缺数据怎么写、是否符合预期、收件箱、画布、重建后相同；重复触发不多开，缺数据没有一件写成正常。
- [ ] 6.4 升级与退回、文档。验证：旧程序造两份数据，一份只有自带设置，升级后不改文件就能用；一份有旧工作流、旧规则、自定义约定和没走完的运行，照列出的处理完能用；按文档整份退回后与备份一致。`docs/flows.md` 并进 `docs/knowledge.md`，升级说明写旧设置怎么改写，其余见 proposal；样例由测试编过，`git grep` 搜不到"从模板加工作流""自定义交付约定"等旧说法。
- [ ] 6.5 演示 bot：隔离的临时数据，真走一次独立写、合稿、复核、退回；再走一次定时。验证：只看说明就读对版本并交成；登记的模型和实际用的模型分两列记，两份稿实际也不是同一个模型；记下每步实际读了多少字。
