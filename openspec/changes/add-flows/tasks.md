# Tasks

## 分工与依赖

| 块 | 内容 | 要先合并 |
|---|---|---|
| 1 公共接口 | 定义的模式、事件、长文字段、模型字段、服务接口和假实现 | `add-task-sharing-rules` 全部 |
| 2 算法 | 保存时核对、下一步、说明里那一段、两个模板；全是纯函数 | 1 |
| 3 账本 | 五种事件的校验、投影 | 1 |
| 4 推进 | 保存、开跑、收尾、退回、换人、停下、读长文 | 2、3 |
| 5 页面 | 加工作流、开跑、运行页、角色页填模型 | 1（先对着假实现做） |
| 6 打开与验收 | 把入口一次接上（design D14）、文档、端到端、真事一件 | 4、5 |

次序：1 → 2、3、5 同时 → 4 → 6。算法、账本、页面三块改的文件互不相同。第 6 块合并前，1 到 5 合进主分支、随别的改动部署都没有影响。

和 `add-conversation` 互不依赖：说明放不下时省规范和技能的排版（它的 5.1b）已经单独合并，这边用现成的，`brief-layout.ts` 仍归它独占，哪一路先好哪一路先上线：这一期全是只读的活，不需要点头。同一个文件两边都要改的，谁后合并谁变基，并重新生成 `schemas/`。

### 每块合并的条件

- 与 `add-task-sharing-rules` 相同。现有测试一条不改，除了核对"字段类型只有四种"的那几条。
- 每块只要求本块能验的 Scenario，写在各块末尾；第 6 块要有全部 Scenario 的对照。

### 共改文件

没列在这里的，只有一块会改。

| 文件 | 本变更里 | `add-conversation` 也改 |
|---|---|---|
| `core/src/ledger/{flow-events,protocol,worker-report}.ts`、`schemas/` | 1 独占 | 在 `chat-events.ts`；其余各加各的 |
| `core/src/ledger/events.ts` | 1 只给 `task.submitted` 加 `model` | 加 `did`、`seen_note` 等 |
| `core/src/deliverables/{schema,size}.ts`、`core/src/deliverables/sheet.ts` | 1 加 `doc` 类型和字段检查，摘要带 `model` | 加 `acts`、摘要带 `did` |
| `core/src/principals/{types,load,file,write}.ts` | 1 加 `model` | 不碰 |
| `core/src/ops/roles.ts` | 1 加改模型 | 加总入口的显示 |
| `core/src/ops/{report,tasks}.ts`、`core/src/daemon/client.ts` | 6 独占：`model`、`claim_id`、`doc` | 加对话的那些 |
| `hub/src/ledger/{flow,flow-checks}.ts`、`hub/src/ledger/{schema,apply}.ts` | 3 独占 | `schema.ts`、`apply.ts` 各加一行 |
| `hub/src/ledger/unopened.ts` | 1 加八行（五种事件，提交里的 `model`，固定副本和结果单里的 `doc`）；3 删掉它们；4 删收件箱 `flow` 那一行 | 删 `chat` 那一行 |
| `hub/src/ledger/tasks.ts` | 4 加读长文 | 加 `q-` 编号的读法 |
| `hub/src/ledger/routes.ts` | 4：`tasks-show` 把凭据和领取编号传下去，返回认长文页 | 查任务之前先按 `q-` 分流 |
| `core/src/principals/visibility.ts` 的 `roleTaskShowData` | 4 加长文页这一种返回 | 加前文页 |
| `hub/src/delivery/service.ts` | 4 只加一行：把登记的和自报的模型交给接入点并写进提交事件 | 5、4 改上报和建单 |
| `hub/src/delivery/expiry.ts`、`hub/src/wake/service.ts`、`hub/src/inbox/reactor.ts` | 4：清扫时推一次；空出名额后重新看通知；停下和轮到使用者看 | 各加各的 |
| `hub/src/ui/{role-routes,task-routes,task-views,task-actions-view}.tsx` | 5：填模型；任务页写明属于哪次运行并给链接 | 改卡片和按钮 |
| `hub/src/ui/{app,source-routes}.tsx`、`hub/test/ui-pages.ts`、`hub/src/server/run.ts` | 6 各加几行 | 同左 |
| `hub/test/agent-text-size.test.ts` | 4（步骤）、6（清单换成打开后的；第 1 块在 `flow-not-open.test.ts` 拼出来量） | 各加各的 |

## 1. 公共接口

改：`core/src/ledger/{flow-events,events,protocol,worker-report}.ts`、`core/src/ops/roles.ts`、`core/src/deliverables/{schema,size}.ts`、`core/src/deliverables/sheet.ts`、`core/src/principals/{types,load,file,write}.ts`、`hub/src/ledger/unopened.ts`（只加拒绝）。认得长文、不带出全文要跟着改的：`core/src/deliverables/{types,version,checkers}.ts`、`core/src/ledger/delivery.ts`、`core/src/principals/{brief,brief-layout,role-events,visibility}.ts`、`core/src/provenance/views.ts`、`core/src/ops/delivery.ts`、`hub/src/ledger/{scrub,unbound}.ts`、`hub/src/ui/{forms.ts,task-actions-view.tsx,task-review-view.tsx}`。新建：`core/src/flows/{index,schema,decision,types,wire}.ts`、`core/src/principals/brief-trim.ts`、`core/test/fixtures/flow-check-cases.ts`、`hub/src/flows/types.ts`、`hub/test/{flow-fake,flow-contract}.ts`。

- [x] 1.1 `flowDefinition` 按 D1；第 3 期的键单独报"还不支持"。
- [x] 1.2 五种 `flow.*` 事件，账本先拒绝；运行投影的形状。提交里的 `model`、固定副本和结果单里的 `doc` 也先拒：写入、重放、打开已有账本三处一样。重做时上游的外部标记由账本并进来。
- [x] 1.3 字段类型 `doc`：校验、大小、不算进短文本合计；旧约定的版本号不变。约定文件里先仍按不认识的类型拒绝，第 6 块放开。
- [x] 1.4 角色文件的 `model`，命令行能改；上报的可选 `model`、`task_show` 的 `claim_id` 和 `doc` 的格式。打开之后的清单连同 `add-conversation` 的 300 个字符一起拼出来量，不超过 3600。
- [x] 1.5 `FlowService`（删除也带 `seen_version`）类型和假实现：D12 表里每种状态各一份数据；一组约定测试，真服务也要过。

验：旧角色文件、旧约定读写前后逐字节相同；现在对外的工具清单逐字节不变；没有生产路径写新事件。

## 2. 算法

新建：`core/src/flows/{check,next,brief,deliverable,templates}.ts`、`core/src/flows/templates/*.yaml`、对应测试；`core/src/flows/index.ts` 加导出；2.6 改 `hub/test/flow-fake.ts`，`RunPerson.name` 改用 `flowPersonName`（`hub/src/flows/types.ts` 的注释、`hub/test/flow-contract.ts` 加一例）。不碰别的文件。签名照 `core/src/flows/types.ts`。

- [x] 2.1 `checkFlow` 按 D1 的表，每一行至少一例通过、一例不通过，一次列出全部问题，给使用者看的句子用 `flowPersonName` 写名字，2.2 的 `seatUnfit`（`assign`）、`decisionProblem` 同样；`shows` 的几条照 `core/test/fixtures/flow-check-cases.ts` 逐条过。
- [x] 2.2 `nextMoves` 按 D3、D4、D5、D11；停因先清后记，写下后再算一次是空的，清掉后再出现会再记一次；带外部标记的任务（提问时带来、还没交的也算）换人、换候补都不给读不了的人；选好的人在还有别的停因时只记下，上游重做后仍算数，各一例；几份一起换候补时一个一个选，直到没有新选上的；页面核对和真正选人看到的跳过是同一份；"就用这一版"按通过算；给 bot 的话只说它自己的；D3 那张表每一格一例，"一步什么时候开始"的次序每一条一例。生成缺席原因时先按编码后的字节数缩短，再入账：谁缺席和原因要点一定留下，不切断一个字；用例含四字节的字正好卡在边界上。
- [x] 2.3 `gives` 生成约定，每项怎么填、哪个会退回也由定义生成；说明里那一段的装法，先缩摘要。
- [x] 2.4 随机测试：两个模板和随机生成的、能过核对的定义；随机发生领取、交、失败、提问、回答、到期、换人、不要、退回、用旧领取再交、旧页面点击、角色变得不合适（移出再加回、清掉模型登记、改能不能读外部内容）、时限到、延长、重启重放。每一步查：
  - 同一位置最多一张没结束的，没有孤立的；
  - 每一份还算数的结果和在做的任务，用的都是上游此刻的那几份；没走完就不会结束；
  - 点了的决定真的发生：换人就是换了那个人，不要、退回、看过、延长同样逐样核；
  - 并行、按结果跳过、两支退回同一步、中途改能不能读外部内容、移出角色、几份先后没成，各统计碰到多少组，太少就不过；
  - 指给谁的那一刻就核他合不合适，不等来领；停着时一路点页面上能点的，解除过的不会再回来；
  - 每个停因都有"停"以外能解除它的动作；没有既没 bot 可做、又没有使用者能点的状态；
  - 从随机抽到的状态起，bot 和使用者都配合，一定走得完；
  - 独立的几份没有一个人经手过两份；作废的领取、旧页面写不进去；
  - 从头重放和一路累加的结果相同，重启后不会多推进一次。
- [x] 2.5 两个模板过核对，给人看的字里没有字段名、可选值、步骤和位置的标识；D1 的五条限制各有一例被拒。
- [x] 2.6 `hub/test/flow-fake.ts` 换用真的 `checkFlow`、`seatUnfit`、`decisionProblem`，删掉里面代替它们的几段；`hub/test/flow-contract.ts` 照旧全过。

验：随机测试在云端跑至少 2000 组，固定种子，拆开并行；另跑一遍故意去掉界线规则的，必须报错，证明检查有用。

## 3. 账本

改：`hub/src/ledger/{schema,apply,flow-checks}.ts`、`hub/src/ledger/basis-checks.ts`（只加重新排队的原因）、`hub/src/ledger/store.ts`（只加查运行、运行列表、位置数合计、读事实四个读法）、属性测试的生成器。新建：`hub/src/ledger/flow.ts`。

- [x] 3.1 五种事件的校验：写入者、运行存在且没结束、决定带的序号就是这次运行最新一条事件；记过、还没清掉的停因不能再记，没记过或已经清掉的不能清；还有没结束的任务时不能结束运行，两种结尾一样。
  校验和投影都好了，从 `hub/src/ledger/unopened.ts` 删掉工作流的八行，放开以后仍要核：`model` 只有工作流的任务能带；长文不超过 32768 字节，写入和重放都核。`hub/test/ledger-basis.test.ts` 的"还不收的写法"跟着删；`hub/test/flow-not-open.test.ts` 里"没有生产代码写这五种事件"改成只许工作流自己的文件写。
- [x] 3.2 投影 `flow_runs`，`pauses` 是记过、还没清掉的，结束时清空；`RunFacts.seq`、`RunFacts.external`（从 `tasks.external` 取）都含同一批待写的；重建后相同。
- [x] 3.3 工作流来源的任务：运行在、步骤和位置在那一版定义里、写的上游都属于这次运行，而且没被退回、没作废；必须写明指给哪个角色，必须只读；不能放回待领，重新排队只收重做和换人两种原因；运行结束后不能再领、交、重新排队。上游的外部标记在建单和重做时并进来，缺席的那份按那个位置最新的一张查。随机测试另查：从事实推出的"此刻是谁、什么状态"和投影一致。

验：伪造的写入逐种被拒；旧账本升级后投影不变。

## 4. 推进

新建：`hub/src/flows/{service,files,apply-moves,doc}.ts`。改：`hub/src/ledger/{tasks,routes}.ts`、`core/src/principals/visibility.ts`、`hub/src/inbox/reactor.ts`、`hub/src/delivery/{service,expiry}.ts`、`hub/src/wake/service.ts`。

- [x] 4.1 定义文件的读、存、删，都带看到的版本，写入前核对，对不上就拒绝。
- [x] 4.2 开跑：再核一遍、上限（按位置数先占上）、`flow.started` 和第一批任务同一次写入；重发键按整个请求认，内容不一样的回 `idempotency_conflict`。
- [x] 4.2b 建单（开跑、下一步、重做、换候补）之前，先把 `briefExtra` 的必填内容（使用者的话、各份编号、缺谁和原因）整段拼好，用 `briefExtraLeft`（core，与说明的排版同一个骨架）按这张任务的项目、目标、固定的规范和技能试排：它把以后可能多出来的四条置顶记录和这一段自己的外壳都算上，返回还剩多少字节，负数就是超了多少。没有通用的额度，不写死数字，不按字数算。开跑时放不下就不开，写明超了多少；剩下的不到 `BRIEF_READ_FIRST_BYTES` 就算放不下。运行中放不下照样建单，固定进任务的规范和技能一条不少，不停下（design D9）。用例：八份缺席、四条置顶都在、规范占满、四字节的字、正好和多一个字节。
- [x] 4.3 `prepareSettle` 和 `applyMoves`：建、重做、换候补、取消、停下、结束。同一批里取消排在 `flow.ended` 前面，还有没结束的任务账本整批不收。账本只挡已经退回、作废的上游；跨步骤的先后失效由这里判，用例：上游的上游重做以后，中间那份虽然没被退回也不能当上游。提问和报卡住在事实里都是 `asked`，要分清时看原任务。
- [x] 4.4 `refuse`：不是同一个、不同模型（已交的按当时登记的）、没经手过另一份；停下和满员只挡新领；模型不符不收。
- [x] 4.5 使用者的八种决定；停因、按钮为什么不能点这些句子用 `flowPersonName` 写名字，说明里的 `flow` 一段写标识；换人带停手确认，没成的用 `flow_backup`；会凑不够数的"不要"拒绝。
- [x] 4.6 说明里那一段、带领取编号读长文。说明放不下时省规范和技能，`brief-layout.ts` 里已经有了（`add-conversation` 5.1b），缺席的原因也由它最先缩、谁缺席一定在，不另写，不改那个文件；这里只管给出自己那一段，`missing` 每行写成"谁 原因"。用例（design D9 的排版用例已在那边过）：开跑后规范变长，缺席原因先缩、再轮到技能和规范，说明不超过 8192 字节，照那句话读得到全部规范和技能。
- [x] 4.7 启动和 30 秒清扫时补一次；时限；在等的人登记改得不合适了就停下请换人。
- [x] 4.8 用真实中枢经网络入口跑 design"验收对照"的第 1、2、3 条。
- [x] 4.9 停因的条目只随对应的 `flow.pause_cleared` 或运行结束关，使用者点了决定不关，清掉后再停是新的一条；看稿的条目在这一次看稿处理完、稿子作废或运行结束时关。用例：三人全失败、只换了一人仍不够时，那条还在；两处停因只解除一处时，另一条还在；看稿时退回了上游，看稿那条关掉，重新轮到时是新的一条。收件箱条目开始产生后，从 `hub/src/ledger/unopened.ts` 删掉 `flow` 来源那一行，在 `hub/test/inbox-levels.test.ts` 把 `flow` 从 `NOT_OPEN` 移走，并在 `ROWS` 里加一行用例。

- [x] 4.10 轮到一次是一份记录，轮到他的正是他领下一件会拿到的；5 分钟没来叫下一个；叫、补发、催领、重启后都只认这份记录，叫之前只问一处（design D3）。催领从轮到那一刻起算，没登记通知的也催，工作流的任务最多等一天，只有一处算。设置读不出来时，占满、停下的也照常收回；工作流让开以后，排在后面的普通任务每看一遍都看该不该叫，有没有工作流都一样，和以前比只补上漏叫的（`hub/test/wake-no-flows.test.ts`）。用例：`hub/test/flow-turns.test.ts`；随机叫人 `hub/test/flow-calls.ts`，每条检查有一个弄坏的版本。
- [x] 4.11 到期而清扫没跑到时，读长文、说明、交结果都当作到期；使用者写的话和整份定义查密钥；写之前核 64 KiB；先后只看依赖；一次写入里同一次运行只重读一遍账本。
- [x] 4.12 日报里算上了工作流或对话，整份不给没有绑定角色的旧工具；算进了哪些来源，生成时就记在日报里（design D11）。
- [x] 4.13 还用得到的人的角色文件、项目登记此刻读不出来，不判人合不合适：不停、不叫、不催，按钮写"设置暂时读不出来"，下次清扫再看；到了总时限照样停下，提醒里写明去修哪里（design D11）。写定义文件用 core 的 `replaceFile`，保留原来的权限，64 KiB 和项目文件是同一个常量。第 6 块接 30 秒清扫时，推进之后调用一次收件箱的 `syncFlows`。

验：4.8 全过；真服务过 `hub/test/flow-contract.ts` 同一组约定测试；推进写到一半出错时，交结果也没写，重发后恰好推进一次；换掉的人、旧的领取编号读长文 100 次 0 成功；同时在做空几个就叫几个，没轮到的不发通知，因交、失败、提问、到期、取消、换人空出来后，本机接收端各真的收到一次；说明的结构用八份、最长的标识量，不超过 600；普通任务的领取和回执逐字节不变。

## 5. 页面

新建：`hub/src/ui/{flow-routes,flow-form-views,run-views}.tsx`。改：`hub/src/ui/{role-routes,task-routes,task-views,task-actions-view}.tsx`；需要的组件加进 `packages/ui`。

- [x] 5.1 项目页的工作流一节、选模板、选人、当场填模型、保存前的提示。
- [x] 5.2 工作流页：换人、加减人、加复核、加"我来看"、开跑。
- [x] 5.3 运行页：D12 每种状态，八种决定；服务给的句子原样显示，不替换名字。
- [x] 5.4 任务页：写明属于哪次运行，只留回答提问，其余给链接；写给 bot 的填法不显示。
- [x] 5.4b 打开以后别处变了、同一张表单交两次、返回去改了再交：照 design D12 那几条，用例在 `hub/test/flow-web-kept.test.ts`；两个人随机改、先后存的在 `flow-web-random.test.ts`，存下的要和页面上写的一样，没成的什么都不变；`check` 的 `models` 和开跑认重发的约定写进 `flow-contract.ts`，4.2 照做。
- [x] 5.5 文字先写一版，再请文案顾问改，对照功能核实后采纳。

验：`bun scripts/ui-walk.ts` 走查每页的手机、桌面、深浅色并看截图；不开脚本能加、能开跑、能点决定；旧页面上点新一轮的决定被拒并说明；页面上没有"叫醒""试单"。

## 6. 打开与验收

改：`core/src/ops/{report,tasks}.ts`、`core/src/daemon/client.ts`、`core/src/deliverables/schema.ts`、`hub/src/server/run.ts`、`hub/src/ui/{app,source-routes}.tsx`、`hub/test/ui-pages.ts`。

- [x] 6.1 先按 D14 一次接上，页面换成真的服务；`core/src/flows/wire.ts` 并进原处后删掉，`ROLE_CLIENT_PROTOCOL` 加一，`role-events.ts`、`brief.ts`、`visibility.ts` 里两份格式只留有长文的一份。打开 `doc` 参数时把长文的读法加进说明的 `more`，并计入试排要留的位置。文档：新建 `docs/flows.md`（给使用者看：两个模板怎么用、拦不住什么）；改 `docs/delivery-tasks.md`、`docs/agent-access.md`、`docs/roles.md`、`docs/prd.md`。全仓搜旧说法："字段类型只有四种""同项目的角色都看得到"。
- [x] 6.2 端到端 `scripts/flows-e2e.test.ts`：加模板 → 开跑 → 三份 → 缺一份 → 合 → 退回两次 → 换人 → 我来看 → 完成；中途重启一次。源码检查：工作流的代码和模板里没有平台名、没有启动进程。
- [x] 6.2b 审查意见：长文在出口统一换成字数；补推进不重叠、停机等它做完；等使用者的事按任务算；使用说明里的 bot 数和按钮照实写；测试不碰原来的旧账本；导航只读状态；上线一节写明备份和退回。
- [x] 6.2c 复核意见：数数只取算阶段要用的几种事件，不带正文（`STAGE_EVENTS`，由 `task-stage-events` 测试守着）；项目列表每个项目按自己的完成上限算；工作流的提醒只写做得到的办法、名字一律带标识；事件出口的守卫补上实时推送和各分段；使用说明的按钮照实写。接上第 4 块之后：清扫里推进完调用 `syncFlows`。
- [x] 6.2d 和对话接到一起（add-conversation 第 7 块）：对话、工作流、点头和补话装在同一份接入点上；一轮清扫里各跑各的；看板、导航、项目列表、项目页的“等你”两样都算；角色的收发格式版本是 7；六个基本工具的清单 3593 字符，总入口 4672，走完一张普通任务 2085、知识库里有 30 条笔记时 3019。
- [x] 6.2e “没来取”的提醒照实写：原来的领取编号还能交的写不用管，工作流的和点过头的写要重新领取，和收不收上报同一处判断；工作流提醒里角色页的链接带标识。
- [ ] 6.3 部署后拿 Raindown 自己的一份方案跑"多方独立出方案"，含一次换人、两次退回，记下每步用时。
- [ ] 6.4 请一个没接触过的人从选模板到开跑，bot 已接好，计时不超过 3 分钟；用手机再做一次。
- [ ] 6.5 归档。
