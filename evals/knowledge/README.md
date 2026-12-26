# 知识检索考题语料（柏舟茶器）

## 这是什么

这里放的是一套完全虚构的小公司知识库语料（虚构公司名“柏舟茶器”，所有域名均使用 `.example`，不含任何真实业务、真实人名或凭据），用来验证 Raindown 的知识检索、知识目录和权限隔离是否达标。

目录布局与真实数据目录一致：

- `brain/`：知识条目，包含 `norms/`（规范）、`internal/`（项目说明、计划、资源、决策、笔记）、`skills/`（技能及少量附件）。
- `workspaces/`：三个产品项目定义文件（`shop.yaml` 线上茶具商店、`journal.yaml` 茶志内容站、`desk.yaml` 内部客服台）；全局条目不写 `workspace`，对应隐式的 `ws/global`。
- `questions.jsonl`（由独立出题人另行提交）：与这套语料配套的评测题集，含多词、整句、换说法、库里没有答案、以及涉及已被取代旧说法的题目。
- `dev-questions.jsonl`：60 道练习题。调检索只用它，正式考题（`questions.jsonl`）只用来验收。

语料里有意识地设计了真实使用中容易搜偏的场景：多个项目里主题相近但规则不同的条目、已经被新版本取代的旧条目（通过 `superseded_by` 与 `status: superseded` 标出）、很久未核实的过期条目（`verified_on` 早于 `2026-08`），以及处于 `proposed` 或 `rejected` 状态的决策。

## 怎么跑

评测脚本为仓库里的 `scripts/kb-eval.ts`（另节实现），自动检查测试为 `packages/core/test/kb-finding-eval.test.ts`：

- 跑仓库内自动检查（含题目自检、前 5 / 第 1 命中率、被取代条目零返回、跨项目权限隔离、500 条延迟）：

  ```sh
  bun test packages/core/test/kb-finding-eval.test.ts
  ```

- 手动跑检索评测与给 bot 作答打分：

  ```sh
  bun scripts/kb-eval.ts search --brain evals/knowledge/brain --workspaces evals/knowledge/workspaces --questions evals/knowledge/questions.jsonl
  bun scripts/kb-eval.ts score --brain evals/knowledge/brain --workspaces evals/knowledge/workspaces --questions evals/knowledge/questions.jsonl --answers <作答文件> --verdicts <核对结果>
  ```

- 对本机真实知识库做只读评估时，也用同一个 `scripts/kb-eval.ts` 指向本机数据目录和本机题目文件；脚本只在临时目录建索引，不改动原数据目录。真实知识库的题目与结果只留在本机，**不要提交进仓库**。

## 谁能改题与语料

- **语料、题目与检索代码三方独立**：写检索实现的人不看 `questions.jsonl`，也不针对题目调参。
- **不得为了达标改题**：自动检查或 bot 作答未达标时，应改进切词、打分、目录或说明，而不是放宽题目或删改标准答案。
- **题目确有错误时的改法**：只有出题方才能修改 `questions.jsonl`（第三方仅负责核对），且必须在提交说明里写清哪一题原为何错、为何修改。
- 语料与题目中严禁加入真实公司、真实域名、真实人名或疑似密钥的字符串。
