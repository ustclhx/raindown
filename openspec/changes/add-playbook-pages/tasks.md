# Tasks

## 分工与依赖

| 组 | 内容 | 要先合并 |
|---|---|---|
| 1 窄路 | 一个人做完：保存做法 → 开单 → 固定 → 读并记 → 交时核对 → 自动完成；全部模式、事件、约定号一并定死 | — |
| 2 知识库其余 | 版本显示、规范写法与限制、规范说不清、资料库页、巡检 | 1 |
| 3 规范复核 | 复核任务、判定、退回、工作流拦截、平台签收 | 1；3.2 起要 2.2 |
| 4 页面 | 全部网页 | 1；显示复核的部分等 3 |
| 5 收口 | 端到端、升级与退回、演示 bot、文档统改 | 2、3、4 |

1 合并后 2、3、4 同时开。**5.4 之前不部署**。

代码已经是 `remove-managed-dispatch`、`add-conversation` 做完的样子，不用等它们归档就能开工；归档本变更之前，要等它们先归档，再把每条 MODIFIED 和现文对一次，重跑 `openspec validate add-playbook-pages --strict`。

每组合并的条件：`bun test`、`bun run lint`、`bun run typecheck`、`bun run schemas:check` 全过；对应的每个 Scenario 都有测试，合并请求列出对照；只用临时 `RAINDOWN_HOME` 和虚构名字。

### 共改文件

| 文件 | 谁改 |
|---|---|
| `core/src/ledger/{task,events,protocol,basis}.ts`、`core/src/kb/schema.ts`、`core/src/schema/search.ts`、`schemas/` | 只有 1 |
| `core/src/kb/knowledge.ts` | 1，合并后交 2 |
| `hub/src/delivery/service.ts`、`hub/src/ledger/store.ts` | 1，合并后只有 3；2 要改建单的地方写在自己的文件里，由 3 接上 |
| `core/src/kb/{norms,patrol}.ts`、`core/src/write/` | 1 只接"怎么跑"的校验，合并后只有 2 |
| `hub/src/ui/`、`packages/ui/` | 只有 4 |
| `docs/` | 只有 5 |

## 1. 打通一条窄路

- [x] 1.1 定死全部模式：`core/src/kb/{playbook.ts,schema.ts}`（"怎么跑"、`check`、`dataset`）、`core/src/ledger/{task,events,basis,protocol}.ts`（`playbook`、固定的页带所属项目、`task.page_read`、来源 `norm_review`、中枢能写退回、约定号 8）、`core/src/schema/search.ts`（`version`）。技能版本收文字、空值和数字。验证：升级前的账本样例和旧规范全部读得进；请求只写约定、只写做法、都写、都不写四种各一例。
- [x] 1.2 `core/src/kb/playbook.ts` 解析并编成交付要求，写入口接上。验证：design 的样例由测试编过；"怎么跑"两条的场景，三个写入口各测一错一对。
- [x] 1.3 `core/src/kb/{knowledge,git-read,versions}.ts`：固定做法与必读页，全库第几版一次算出并缓存。验证：只改附件、改回原样、没提交、不是 git 仓库。
- [x] 1.4 `hub/src/delivery/service.ts`、`cli`：本人按做法开单，用现有试排函数核放得下；角色请求拒绝。验证："按做法页建任务"全部场景。
- [x] 1.5 一条权限：`core/src/principals/{permits,visibility}.ts`、`core/src/kb/pinned.ts`（新）、`hub/src/kb/index.ts`、`hub/src/ledger/tasks.ts`；删掉本机与中枢只认技能的分支。验证："带任务编号读固定的页"全部场景，正文与附件、合同、说明、历史都比；`kb_get` 的说明等长替换，字数测试不改就过。
- [x] 1.6 `hub/src/kb/index.ts`、`hub/src/ledger/store.ts`：读到记一笔。验证：领取前读、旁人代读、读到一半换领取、同时两个请求、写失败可重试、退回沿用、重领重读。
- [x] 1.7 `hub/src/delivery/service.ts` 上报：缺读和缺字段一起列；失权后仍收提问、卡住、失败；新结果再核读得到；重发先认。验证："交结果时核对读过没有"全部场景。
- [x] 1.8 `core/src/principals/{brief,brief-layout,brief-trim}.ts`：做法一节走"另加的一段"。验证：最长夹具加 5 页，三种填充都不超过 1000 与 8192；没有做法的说明逐字节比较。
- [x] 1.9 验收：真实中枢走一遍只改一页，旧单过、新单退、补齐过；加三种拦截；从账本重放结果相同。

## 2. 知识库其余

- [x] 2.1 `core/src/kb/norms.ts`、`core/src/write/`：三种 `check`、写入必填、程序核的字段、最多 8 条；删掉 `HUMAN_CHECK_TEXT`。验证：前两条规范条文的场景；标注不超过原来的字节数。
- [x] 2.2 `core/src/kb/knowledge.ts`：快照带上写坏的规范，给出"说得清吗、哪条说不清"的函数；`hub/src/{chat,suggestions,automation}/` 接上，本人与角色建单由第 3 组在 `service.ts` 接。验证："规范说不清时怎么开单"的场景，每个入口各一例。
- [x] 2.3 资料库页的校验，`core/src/write/lane.ts` 排除自动生效。验证："资料库页"场景，自动生效新增两例。
- [x] 2.4 `core/src/kb/patrol.ts`：做法不能用，必读页不算孤页。验证：该报、不误报各一份。

## 3. 规范复核

- [x] 3.1 `core/src/ledger/auto-accept.ts`：一个"现在能不能完成"的函数，四处共用。验证：检查、取证、复核、要不要本人看的组合表；旧任务结果不变。
- [x] 3.2 `hub/src/delivery/norm-review.ts`（新）：按规范编表、同批开复核、只许指定角色、继承外部标记；`service.ts` 接上，并接 2.2 的拒绝。验证："由指定角色复核"的场景，8 条的表能交能读。
- [x] 3.3 结束与处置：没人来领、到期同批取消；全部结束判一次；重交、换手、签收、退回、取消时收掉复核。验证："复核都结束后只判一次"全部场景；取证和复核各种先后、重启、迟到的结果。
- [x] 3.4 `hub/src/ledger/`：写入核对与投影重建；`core/src/ledger/stage.ts` 等复核算工作中。验证："写入账本时的核对"每条一个写不进的反例；等复核期间没有推送。
- [x] 3.5 `core/src/flows/next.ts`、`hub/src/flows/`：开始时拦，途中按"退回用完了"停。验证：工作流那条的场景，加规范途中写坏一例；原有工作流测试不改就过。
- [x] 3.6 `core/src/ledger/platform-signoff.ts`：题面写没核过的条数。验证：有、没有各一例，没有时逐字节不变。

## 4. 页面

- [x] 4.1 `packages/ui/src/raindown/app-shell.tsx`：导航去掉对话，对话页标看板。验证："导航"场景，手机与桌面各从看板卡片打开对话并发一句。
- [x] 4.2 `hub/src/ui/knowledge-*.tsx`：三组、第几版、用过它的任务、做法页说明；表单选怎么核、资料库五节、做法样例与按行报错。验证：知识页各场景，样例原样能保存。
- [x] 4.3 `hub/src/ui/new-task-views.tsx`：按什么做。验证："选一页做法"场景，没有脚本也走一遍。
- [x] 4.4 `hub/src/ui/task-*.tsx`、`run-views.tsx`：按哪几页做，签收区写没核过的，运行页写停下的原因。验证：任务页场景，加一张旧任务。
- [x] 4.5 `bun scripts/ui-walk.ts` 走以上每页的手机、桌面、深色、浅色。验证：截图逐张看过，文案测试通过。

## 5. 收口

- [x] 5.1 端到端：漏读被退、补读、复核没过、返工、完成，再改一页开新单。验证：合格的普通任务一次都没进"等你"。
- [x] 5.2 升级与退回：旧程序造的数据升级后旧任务交得成；按文档整份退回后与备份一致；旧程序直接打开新数据，未知事件、已知事件多字段各测一次并照实写。
- [x] 5.3 文档统改：`docs/` 各篇、演示数据加一页做法；写明同一凭据两个会话分不开、资料库检验查询的样例。验证：文档里的样例由测试编过，`git grep` 搜不到旧说法。
- [x] 5.4 演示 bot：在隔离的临时数据上，用专门的演示 bot 按虚构的做法做一张任务，再当一次复核角色。验证：只看说明就读对版本并交成；没读被退后自己补上。通过后才部署。
  - 结果（2027-01-01）：临时数据、一份临时凭据、每件一个新会话。没读就交，当场退回并写明缺哪两页，补读后交成，合计、异常天数、结论都对。本人交了一份没写出处的，它判“没做到”，任务退回；补上再交，判“做到了”，自动完成。临时凭据用完已作废。
