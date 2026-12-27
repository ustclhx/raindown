# Tasks

## 分工与依赖

| 块 | 内容 | 要先合并 |
|---|---|---|
| 1 公共接口 | 定义的模式、事件、长文字段、模型字段、服务接口和假实现 | `add-task-sharing-rules` 第 1 块、`add-conversation` 第 1 块 |
| 2 算法 | 保存时核对、下一步、说明里那一段、两个模板；全是纯函数 | 1 |
| 3 账本 | 四种事件的校验、投影 | 1、`add-task-sharing-rules` 全部、`add-conversation` 第 2 块 |
| 4 推进 | 保存、开跑、收尾、退回、换人、停下、读长文 | 2、3 |
| 5 页面 | 加工作流、开跑、运行页、角色页填模型 | 1（先对着假实现做） |
| 6 收口与验收 | 文档、端到端、真事一件 | 4、5 |

次序：1 → 2、3、5 同时 → 4 → 6。算法、账本、页面三块改的文件互不相同。`add-conversation` 第 1、2 块要先合，只因为两边都改同样几个账本文件，功能上没有依赖；它要是拖住了，可以对调先后，后合的变基。

可以比 `add-conversation` 先上线：这一期全是只读的活，不需要点头。

### 每块合并的条件

与 `add-task-sharing-rules` 相同。现有测试一条不改，除了核对"字段类型只有四种"的那几条。

### 共改文件

| 文件 | 本变更里 | 和 `add-conversation` |
|---|---|---|
| `core/src/ledger/{events,protocol}.ts`、`schemas/` | 1 独占 | 各加各的；后合的重新生成 |
| `core/src/ledger/worker-report.ts` | 1 只加 `model` | 对方先合 |
| `core/src/deliverables/{schema,size}.ts` | 1 只加 `doc` | 对方加 `acts` |
| `core/src/principals/{types,load,file,write}.ts` | 1 加 `model` | 对方不碰 |
| `hub/src/ledger/{schema,apply,store}.ts` | 1 只加拒绝 → 3 | 对方第 2 块先合 |
| `hub/src/ledger/routes.ts` | 4 加 `doc` 的读法 | 对方加 `q-` 编号的读法，不同分支 |
| `hub/src/delivery/service.ts` | 不碰，全走接入点 | — |
| `hub/src/delivery/expiry.ts`、`hub/src/server/run.ts` | 4 各加一行 | 对方也各加一行 |
| `hub/src/ui/{app,source-routes,task-routes}.tsx`、`hub/test/ui-pages.ts` | 5 各加几行 | 同左 |
| `hub/test/agent-text-size.test.ts` | 1（清单）、4（步骤） | 各加各的 |

## 1. 公共接口

改：`core/src/ledger/{events,protocol,worker-report}.ts`、`core/src/ops/tasks.ts`、`core/src/deliverables/{schema,size}.ts`、`core/src/principals/{types,load,file,write}.ts`、`hub/src/ledger/store.ts`（只加拒绝）。新建：`core/src/flows/{index,schema}.ts`、`hub/src/flows/types.ts`、`hub/test/flow-fake.ts`。

- [ ] 1.1 `flowDefinition` 按 D1；第 3 期的键单独报"还不支持"。
- [ ] 1.2 四种 `flow.*` 事件，账本先拒绝；运行投影的形状。
- [ ] 1.3 字段类型 `doc`：校验、大小、不算进短文本合计；旧约定的版本号不变。
- [ ] 1.4 角色文件的 `model`，命令行和网页都能改；上报的可选 `model`；`task_show` 的 `doc`。清单仍不超过 3600，登记字数。
- [ ] 1.5 `FlowService` 类型和假实现：D12 表里每种状态各一份数据。

验：旧角色文件、旧约定读写前后逐字节相同；没有生产路径写新事件。

## 2. 算法

新建：`core/src/flows/{check,next,brief,deliverable}.ts`、`core/src/flows/templates/*.yaml`、对应测试。不碰别的文件。

- [ ] 2.1 `checkFlow` 按 D1 的表，每一行至少一例通过、一例不通过，一次列出全部问题。
- [ ] 2.2 `nextMoves` 按 D3、D4、D5、D11。
- [ ] 2.3 `gives` 生成约定；说明里那一段的装法，先缩摘要。
- [ ] 2.4 随机测试：随机生成能过核对的定义，随机次序交、失败、退回、换人、停机重算，跑到结束或停下。每一步查：同一步同一位置同一轮不出现两次；没有先于上游开始的；复核看的是最新一轮；同时在做的不超限；不会既没事可做又没停下。
- [ ] 2.5 两个模板过核对。

验：随机测试至少 2000 组，固定种子；同一份事实算两次结果相同。

## 3. 账本

改：`hub/src/ledger/{schema,apply,store}.ts`、属性测试的生成器。新建：`hub/src/ledger/flow.ts`。

- [ ] 3.1 四种事件的校验：写入者、运行存在且没结束、决定对得上此刻的停因或轮次、停下不能连写两次。
- [ ] 3.2 投影 `flow_runs`；重建后相同。
- [ ] 3.3 工作流来源的任务：运行在、步骤和位置在那一版定义里、写的上游都属于这次运行。

验：伪造的写入逐种被拒；旧账本升级后投影不变。

## 4. 推进

新建：`hub/src/flows/{service,files,apply-moves,doc}.ts`。改：`hub/src/ledger/routes.ts`、`hub/src/inbox/reactor.ts`、`hub/src/delivery/expiry.ts`、`hub/src/server/run.ts`。

- [ ] 4.1 定义文件的读、存、删，带看到的版本，对不上就拒绝。
- [ ] 4.2 开跑：再核一遍、上限、`flow.started` 和第一批任务同一次写入、重发键。
- [ ] 4.3 `prepareSettle` 和 `applyMoves`：建、重做、换候补、取消、停下、结束。
- [ ] 4.4 `refuse`：不是同一个、不同模型、没占两份。
- [ ] 4.5 使用者的九种决定。
- [ ] 4.6 说明里那一段、读长文。
- [ ] 4.7 启动和 30 秒清扫时补一次；时限。
- [ ] 4.8 用真实中枢经网络入口跑 design"验收对照"的第 1、2、3 条。

验：4.8 全过；推进写到一半出错时，交结果也没写，重发后恰好推进一次；`delivery/service.ts` 没有改动；普通任务的领取和回执逐字节不变。

## 5. 页面

新建：`hub/src/ui/{flow-routes,flow-form-views,run-views}.tsx`。改：`hub/src/ui/{app,source-routes,task-routes,role-routes}.tsx`、`hub/test/ui-pages.ts`；需要的组件加进 `packages/ui`。

- [ ] 5.1 项目页的工作流一节、选模板、选人、当场填模型、保存前的提示。
- [ ] 5.2 工作流页：换人、加减人、加复核、加"我来看"、开跑。
- [ ] 5.3 运行页：D12 每种状态，九种决定。
- [ ] 5.4 任务页：写明属于哪次运行，只留回答提问，其余给链接。
- [ ] 5.5 文字先写一版，再请文案顾问改，对照功能核实后采纳。
- [ ] 5.6 第 4 块合并后换成真的服务。

验：`bun scripts/ui-walk.ts` 走查每页的手机、桌面、深浅色并看截图；不开脚本能加、能开跑、能点决定；旧页面上点新一轮的决定被拒并说明；页面上没有"叫醒""试单"。

## 6. 收口与验收

- [ ] 6.1 文档：新建 `docs/flows.md`（给使用者看：两个模板怎么用、拦不住什么）；改 `docs/delivery-tasks.md`、`docs/agent-access.md`、`docs/roles.md`、`docs/prd.md`。全仓搜旧说法："字段类型只有四种""同项目的角色都看得到"。
- [ ] 6.2 端到端 `scripts/flows-e2e.test.ts`：加模板 → 开跑 → 三份 → 缺一份 → 合 → 退回两次 → 换人 → 我来看 → 完成；中途重启一次。源码检查：工作流的代码和模板里没有平台名、没有启动进程。
- [ ] 6.3 部署后拿 Raindown 自己的一份方案跑"多方独立出方案"，含一次换人、两次退回，记下每步用时。
- [ ] 6.4 请一个没接触过的人从选模板到开跑，bot 已接好，计时不超过 3 分钟；用手机再做一次。
- [ ] 6.5 归档。
