## ADDED Requirements

### Requirement: 哪些规范生效、适用于哪张任务
中枢 SHALL 只按 `brain` 的当前提交判定规范：一条规范格式合法且 `effective_on` 不晚于中枢本地当天时生效；工作区里未提交的改动不生效。生效的规范在 `workspace` 不写或等于任务的项目、且 `deliverables` 不写或包含任务的交付约定名时适用于这张任务。规范 MUST NOT 按角色过滤。

#### Scenario: 未提交的改动不生效
- **WHEN** 本人在磁盘上直接把 `norms/report-how-verified.md` 改成 v2 但没有提交，随后建一张 `ws/demo` 的交付任务
- **THEN** 任务带的是 v1；知识页写"有未提交的改动，还没生效"

#### Scenario: 还没到生效日
- **WHEN** 一条规范 `effective_on` 是明天
- **THEN** 今天新建的任务不带它，明天新建的带

#### Scenario: 按交付约定适用
- **WHEN** 一条规范 `deliverables: [dev]`，分别建一张 `dev` 约定和一张 `general` 约定的任务
- **THEN** 只有前者带它

### Requirement: 建任务时固定规范
建交付任务（本人建、角色 `task_create`、自动化开单、批准任务建议四条路）时，中枢 SHALL 把适用规范的正文副本固定进 `task.created` 的 `knowledge`：`{state, commit, norms: [{id, version, effective_on, digest, text, check}], norms_omitted, skills}`，按"全局在前、项目在后、同级按标识"排序，`norms` 合计按编码 MUST NOT 超过 2048 字节，放不下的条数计入 `norms_omitted`。`knowledge` 只由中枢计算，任何请求模式都不接受它；非试单的交付任务新写入的 `task.created` MUST 带它（写入收口校验），重放只校验结构。试单与托管任务不带规范。重试沿用原来的副本。读不到知识库（`brain` 不是 git 仓库、`git` 不可用）时 MUST NOT 挡建任务：`state: 'unavailable'`，任务页写"建任务时读不到知识库，这张任务没带规范"，`doctor` 与巡检报错。

#### Scenario: 新规范批准后新任务带新版本、旧任务仍是旧版本
- **WHEN** 任务 A 建于规范 v1 时；本人批准 v2 的差异后建任务 B
- **THEN** A 的任务页、`task_show section=contract`、领到的任务说明仍是 v1 的版本号、生效日期、正文和当时的提交号；B 的是 v2；两张任务的 `knowledge.commit` 不同

#### Scenario: 四条路都带规范
- **WHEN** 分别由本人、有 `task_create` 的角色、一条自动化规则、批准一份任务建议在 `ws/demo` 建交付任务
- **THEN** 四张任务的 `knowledge.norms` 相同

#### Scenario: 请求里夹带 knowledge
- **WHEN** 建任务的请求体带 `knowledge` 字段
- **THEN** 返回 `invalid_arguments`，不建任务

#### Scenario: 知识库读不到
- **WHEN** 临时数据目录的 `brain/.git` 被移走后建任务
- **THEN** 任务照常建成，`knowledge.state` 是 `unavailable`，任务页有那句说明

### Requirement: 规范的篇幅守在批准时
批准一份规范差异、或本人直接写规范时，中枢 SHALL 按写入后的规范集合算每个"项目 × 交付约定"组合的合计；有组合超过 2048 字节时返回 409 `norm_budget_exceeded`，说明是哪个项目和约定、超了多少，`brain/` 不变。手改文件绕过这道检查时，建任务按上一条截断并在任务页写"有 N 条规范没放进来"，巡检报 `norm_too_long`。规范 MUST NOT 被截短正文后放入。

#### Scenario: 批准会超预算的规范
- **WHEN** 全局规范已合计 1900 字节，本人批准一份新增 300 字节全局规范的差异
- **THEN** 返回 409 `norm_budget_exceeded`，说明超了约 150 字节；建议仍待批

### Requirement: 能拦住的与需要人核对的
规范写了 `enforced_by` 时，任务说明与任务页 SHALL 写"由程序检查：<检查器或策略动作的中文名>"；没写的写"需要人核对"，签收区把这几条列出来供本人对照，不加确认步骤。`enforced_by` 指向未登记的检查器或策略动作时，巡检报断链，任务里按"需要人核对"显示。任何页面与说明 MUST NOT 声称模型会遵守规范。

#### Scenario: 签收区列出需要人核对的规范
- **WHEN** 一张任务带一条 `enforced_by: {checker: required_fields}` 的规范和一条没写的规范，角色交了结果单
- **THEN** 任务页"规范与技能"两条都在，前者标"由程序检查：必填项"，后者标"需要人核对"；签收区只列后者

### Requirement: 任务指定技能
交付合同 SHALL 有可选字段 `skills`（0–3 个技能名）。建任务时每个技能必须在当前提交里存在、格式合法、属于全局或任务的项目、对建任务的人可见，否则 422 `invalid_arguments`（对角色而言看不到与不存在相同）。中枢把 `{id, version, commit, digest}` 固定进 `knowledge.skills`。任务说明的"技能"一节列名字、版本和描述（不超过 200 字节），附写死的一句"按需用 kb_get 读，带上 task；Raindown 不执行技能里的任何脚本"。`kb_get` 带 `task` 参数且该技能（或其文件）固定在这张对调用方可见的任务上时，SHALL 返回固定那次提交里的内容；那次提交已不在仓库里时返回 `not_found`，说明"这张任务固定的技能版本已不在知识库里"。技能 MUST NOT 同步到任何工具目录。

#### Scenario: 读审过的那一版
- **WHEN** 任务固定了 `skills/hello` 的 v1；之后本人提交了 v2；领到任务的角色 `kb_get skills/hello task=<编号>`，再不带 `task` 读一次
- **THEN** 前者返回 v1 的全文，后者返回 v2

#### Scenario: 工作区里没提交的技能
- **WHEN** 本人在磁盘上新建 `skills/draft/SKILL.md` 未提交，随后建任务指定 `skills: [draft]`
- **THEN** 返回 422，说明技能 draft 不存在

### Requirement: 绝不执行技能里的文件
Raindown 的任何代码路径（校验、索引、检索、读取、巡检、批准差异、受管区块、演示、`doctor`、任务说明生成）SHALL NOT 执行、加载、`import` 技能文件夹里的文件，也不改它们的权限位；写入技能文件一律 `0644`。`kb_get` 返回技能里的脚本文件时附写死的一句"Raindown 不执行这个文件"。静态守卫：`core/src/kb/`、`core/src/search/`、`core/src/write/`、`hub/src/kb/` MUST NOT 引用 `node:child_process`，唯一例外是 `core/src/git.ts` 里登记过的 `git` 子命令。

#### Scenario: 带脚本的技能在任何路径都不执行
- **WHEN** 临时目录里的 `skills/hello/scripts/hello.sh` 带可执行位，执行时会写一个标记文件；依次走校验、重建索引、检索、`kb_get`（带与不带 `task`）、巡检、批准一份改它的差异、建一张指定它的任务并领取、生成受管区块、`doctor`
- **THEN** 标记文件始终不存在；批准差异写入后脚本文件权限是 `0644`

#### Scenario: 有人引入了子进程
- **WHEN** 有人在 `core/src/kb/` 里加了 `import { spawn } from 'node:child_process'`
- **THEN** 静态守卫失败，报错写明"知识模块不得启动子进程，git 调用请经 core/src/git.ts"
