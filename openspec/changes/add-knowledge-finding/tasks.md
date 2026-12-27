# Tasks

每节一个合并请求。1 先合；2、3 在 1 之后并行；4 可以同时写，等 2 合了再合；5 从一开始就能做，它的测试在 2 合并后才接上。全部合完才部署。

| 文件 | 归谁 |
|---|---|
| `core/src/kb/schema.ts`、`kb/patrol.ts`、`kb/catalogue.ts`、`search/rank.ts`、`write/*`、`schemas/`、`templates.ts` | 1 |
| `core/src/search/*`（除 `rank.ts`）、`schema/search.ts` 与它导出的模式、`ops/search.ts`、`ops/binding.ts` 与 `cli/src/from-operation.ts` 里和 `kb_search` 有关的、`hub/src/kb/`、工具清单的字数记录 | 2 |
| `core/src/principals/brief*.ts`、`ops/workspace.ts`、`ops/brief-fit.ts`、`agents-sync/`、`hub` 里拼任务说明的地方、领取一步的字数记录 | 3 |
| `hub/src/ui/knowledge*`、`hub/src/ui/kb-*`、`docs/`、`scripts/demo-knowledge.ts` | 4 |
| `evals/knowledge/`、`scripts/kb-eval.ts`、`core/test/kb-finding-eval.test.ts` | 5 |

## 1. 字段、切词打分与目录的纯函数

- [x] 1.1 `aliases`、`superseded_by` 进模式、导出的 JSON Schema 与 `brain/AGENTS.md` 的字段说明；写入、提差异、批准时核对取代关系；不是本人的读者看不到目标时不给标识（D1）
- [x] 1.2 `isCurrent`；巡检按它处理被取代的条目
- [x] 1.3 `search/rank.ts`：切词、按可见集合打分（D2）
- [x] 1.4 `kb/catalogue.ts`：目录、上限、按相关度取前几条（D4）

## 2. 检索

- [x] 2.1 索引换成词表，版本号加一；日志按记录入索引；默认检索与外部调研都用 `rank.ts`（D2）
- [x] 2.2 结果带核实日期、是否过期、状态；默认 5 条；`kb_get` 带 `stale`（D3）
- [x] 2.3 `query` 可省，返回目录；搜空的说明与目录；命令行与角色工具的说明（D3、D4）

- [ ] 2.4 `search/meaning.ts`：随仓库的模型、切段、向量、加载失败时只按词（D6）
- [ ] 2.5 索引存向量，版本号加一；`kb_search` 与网页的知识搜索按名次合并；没对上字的照旧写没找到、附目录、记搜空（D3、D6）
- [ ] 2.6 `doctor` 检查；安装、知识两份文档与工具说明同步

## 3. 任务说明与项目简报里的目录

- [x] 3.1 任务说明的 `knowledge` 一节、放不下就不带、"不用再读"的例外（D4）
- [x] 3.2 项目简报的目录一节；简报、`ws_resources`、受管区块去掉被取代的条目
- [x] 3.3 字数记录加一个有目录的样例

## 4. 网页与文档

- [x] 4.1 新建与修改内部知识、规范时能填常见问法；内部知识能填被谁取代；列表与条目页标"已被取代"、写明被谁取代
- [x] 4.2 知识页的搜索用新检索的结果；被取代的仍能在列表里找到
- [x] 4.3 `docs/knowledge.md`、`docs/briefs.md`、`docs/prd.md` §10 与 §14、演示环境的知识样例同步

## 5. 考题

- [x] 5.1 虚构的知识库语料
- [x] 5.2 150 道题，第三方核对
- [x] 5.3 `scripts/kb-eval.ts`：计算、区间、给作答打分、对本机数据目录只读地跑
- [ ] 5.4 自动检查：自检题目，核对达标线、权限与速度

## 6. 验收与上线

- [ ] 6.1 没参与开发的 agent 作答一遍，三项达标，结果写进合并请求
- [ ] 6.2 部署，对真实知识库核实检索、目录和任务说明
