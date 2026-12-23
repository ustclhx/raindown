# norm-delivery Specification

## Purpose

建任务时把当时适用的规范和指定的技能连同版本固定下来，随任务说明送到领取的角色手里；之后改了规范，已建的任务不变，需要人核对的规范在签收时列给使用者看。

## Requirements

### Requirement: 哪些规范生效、适用于哪张任务
中枢 SHALL 只按 `brain` 的当前提交判定规范：一条规范格式合法且 `effective_on` 不晚于中枢本地当天时生效；工作区里未提交的改动不生效。生效的规范在 `workspace` 不写或等于任务的项目、且 `deliverables` 不写或包含任务的交付约定名时适用于这张任务。规范 MUST NOT 按角色过滤。

#### Scenario: 未提交的改动不生效
- **WHEN** 本人在磁盘上直接把 `norms/report-how-verified.md` 改成 v2 但没有提交，随后建一张 `ws/demo` 的交付任务
- **THEN** 任务带的是 v1；知识页写"有改动还没保存进知识库，还没生效"

#### Scenario: 还没到生效日
- **WHEN** 一条规范 `effective_on` 是明天
- **THEN** 今天新建的任务不带它，明天新建的带

#### Scenario: 按交付约定与项目适用
- **WHEN** 一条全局规范 `deliverables: [dev]`、一条 `ws/demo` 规范不写约定；分别在 `ws/demo` 建一张 `dev` 约定和一张 `general` 约定的任务，在 `ws/demo-other` 建一张 `dev` 任务
- **THEN** `ws/demo` 的 `dev` 任务带两条，`general` 任务只带项目那条，`ws/demo-other` 的 `dev` 任务只带全局那条

### Requirement: 建任务时固定规范
建交付任务（本人建、角色 `task_create`、批准任务建议，以及中枢的数据、定时、审查三处自动开单）时，中枢 SHALL 在进入同步写段之前取好一份按当前提交解析的知识快照，同步段直接用它构造 `task.created` 的 `knowledge`：`{state, commit, norms: [{id, version, effective_on, digest, text, check}], norms_omitted, skills}`，以取快照那一刻的提交为准，不重取。规范按"全局在前、项目在后、同级按标识"排序整条放入，规范整节按最终紧凑 JSON 编码 MUST NOT 超过 3072 字节，放不下的整条计入 `norms_omitted`，不截短单条。自动开单时，已写入采样到写账之间 MUST NOT 插入等待。`knowledge` 只由中枢计算，任何请求模式都不接受它；非试单的交付任务新写入的 `task.created` MUST 带它，重放只校验结构。试单与托管任务不带。重试沿用原来的副本。没指定技能而知识库读不到（`brain` 不是 git 仓库、`git` 不可用）时照常建单：`state: 'unavailable'`，任务页写"建任务时读不到知识库，这张任务没带规范"。 快照不固定调用方资格或原任务状态，等待后仍须做写入前的现状复核。

#### Scenario: 新规范批准后新任务带新版本、旧任务仍是旧版本
- **WHEN** 任务 A 建于规范 v1 时；本人批准 v2 的差异后建任务 B
- **THEN** A 的任务页、`task_show section=contract`、领到的任务说明仍是 v1 的版本号、生效日期和正文；B 的是 v2；两张任务建单事件里固定的提交号不同，角色的任务说明里没有提交号

#### Scenario: 各条建单路径都带规范
- **WHEN** 分别由本人、有 `task_create` 的角色、批准一份任务建议、一条数据规则、一条定时规则、一条审查规则在 `ws/demo` 用同一交付约定建交付任务
- **THEN** 六张任务的 `knowledge.norms` 相同

#### Scenario: 请求里夹带 knowledge
- **WHEN** 建任务的请求体带 `knowledge` 字段
- **THEN** 返回 400 `invalid_arguments`，不建任务

#### Scenario: 知识库读不到
- **WHEN** 临时数据目录的 `brain/.git` 被移走后建一张不指定技能的任务，再建一张指定 `skills: [hello]` 的任务
- **THEN** 前者照常建成，`knowledge.state` 是 `unavailable`，任务页有那句说明；后者返回 400 `invalid_arguments`，说明现在读不到知识库、核不了指定的技能，不建任务

### Requirement: 规范的篇幅守在写入时
批准一份规范差异、或本人直接写规范时，中枢 SHALL 把全部已批准的规范当作同时生效（不看生效日期），按每个"项目 × 交付约定"组合算规范整节的编码大小；项目取规范里出现过的每个项目加"其余项目"，约定取规范里出现过的每个约定加"其余约定"。有组合超过 3072 字节时返回 409 `norm_budget_exceeded`，说明是哪个项目和约定、超了多少，`brain/` 不变。手改文件绕过这道检查时，建任务按排序只放完整条目，任务页写"有 N 条规范没放进来"，巡检报 `norm_too_long`。说明增量计整个 `norms` 字段，事件增量计 `norms`、`norms_omitted` 两字段，均含前导逗号。写入预算与巡检按每条在人工核对和已声明程序检查两种形态中编码较长的一种预留，说明、事件分别求和再取较大值，不能因今天约定尚未使用该检查器少算。建单固定实际采用的检查类型及显示文字，不用后来的登记表重算旧说明。

#### Scenario: 批准会超预算的规范
- **WHEN** 全局规范整节已约 2900 字节，本人批准一份新增一条标题和摘要使整节再增加 400 字节的全局规范的差异
- **THEN** 返回 409 `norm_budget_exceeded`，说明"所有项目 × 所有约定"超了多少；建议仍待批

#### Scenario: 明天生效的规范也占预算
- **WHEN** 今天全局规范整节已接近 3072 字节，本人写一条明天才生效、会让合计超过 3072 的全局规范
- **THEN** 返回 409 `norm_budget_exceeded`

#### Scenario: 以后新建的项目
- **WHEN** 规范只写了 `ws/demo` 与全局，本人写一条只适用 `ws/demo` 的规范，使"ws/demo × 其余约定"超过 3072，而"其余项目"未超
- **THEN** 返回 409，说明超的是 `ws/demo` 与其余约定；只写全局规范时"其余项目"组合也被检查

### Requirement: 规范随任务公开
任务固定的规范副本 SHALL 对能读这张任务的人可见（任务说明、`section=contract`、任务页），不需要另外的知识读权；角色看到的副本不含提交号。

#### Scenario: 没有全局范围的角色看全局规范
- **WHEN** 只能进 `ws/demo` 的角色领一张带全局规范的 `ws/demo` 任务
- **THEN** 任务说明里有这条规范的正文；它 `kb_get` 这条规范返回 `not_found`

### Requirement: 能拦住的与需要人核对的
规范写了 `enforced_by`、且这张任务的交付约定确实用了那个检查器（或策略里确有那个动作）时，任务说明与任务页 SHALL 写"由程序检查：<中文名>"；否则写"需要人核对"，等使用者签收时签收区把这几条列出来供本人对照，不加确认步骤；自动完成不表示这几条已核对。任何页面与说明 MUST NOT 声称模型会遵守规范。

#### Scenario: 签收区列出需要人核对的规范
- **WHEN** 一张用了 `required_fields` 检查器的任务带一条 `enforced_by: {checker: required_fields}` 的规范、一条 `enforced_by: {checker: human_confirm}`（约定没用它）的规范和一条没写的规范，任务要求亲自看，角色交了结果单
- **THEN** 第一条标"由程序检查：必填项"，后两条标"需要人核对"；签收区列出后两条

### Requirement: 任务指定技能
交付合同 SHALL 有可选字段 `skills`（0–3 个技能名）。建任务时每个技能必须在快照里存在、格式合法、属于全局或任务的项目、对建任务的人可见，否则 400 `invalid_arguments`（对角色而言看不到与不存在相同）。中枢把 `{id, tree, version, description}` 固定进 `knowledge.skills`（`tree` 是技能文件夹的树编号，`description` 是不超过 200 字节的短副本）。任务说明的"技能"一节不超过 512 字节：名字与版本必送，描述按余量截短，附写死的一句"按需用 kb_get 读，带上 task；Raindown 不执行技能里的任何脚本"。`kb_get` 带 `task` 时 SHALL 每次核对任务对调用方可见、请求的标识落在这张任务固定的某个技能文件夹之下，再按固定的树编号读；不在固定的技能里、任务不可见、那棵树已不在仓库里，一律 `not_found`，MUST NOT 退回当前版本；"这张任务固定的技能版本已不在知识库里"这句说明只给能读这张任务的调用方。带着的技能后来有了新版本时，任务页标"已有新版，这张任务仍按建立时的版本"。技能 MUST NOT 同步到任何工具目录。

#### Scenario: 读审过的那一版
- **WHEN** 任务固定了 `skills/hello` 的一个版本；之后本人只改了它的附件并提交；领到任务的角色 `kb_get skills/hello/scripts/hello.sh task=<编号>`，再不带 `task` 读一次
- **THEN** 前者返回固定版本里的内容，后者返回新内容；任务页标"已有新版"

#### Scenario: 借任务读别的技能
- **WHEN** 任务只固定了 `skills/hello`，角色带这张任务的编号 `kb_get skills/other`（全局技能，角色没有 `ws/global`）
- **THEN** 返回 `not_found`，与读一个不存在的技能相同

#### Scenario: 历史被改写
- **WHEN** 固定的那棵树已不在仓库里，能读这张任务的角色带 `task` 读这个技能，另一个读不到这张任务的角色带同一编号读
- **THEN** 前者返回 `not_found` 并带那句说明；后者返回不带说明的 `not_found`；两者都不返回当前版本

#### Scenario: 工作区里没提交的技能
- **WHEN** 本人在磁盘上新建 `skills/draft/SKILL.md` 未提交，随后建任务指定 `skills: [draft]`
- **THEN** 返回 400，说明技能 draft 不存在

### Requirement: 绝不执行技能里的文件
Raindown 的任何代码路径（校验、索引、检索、读取、巡检、批准差异、受管区块、演示、`doctor`、任务说明生成）SHALL NOT 执行、加载、`import` 技能文件夹里的文件，也不改已有文件的权限位；新写入的技能文件一律 `0644`。`kb_get` 返回技能里的脚本文件时附写死的一句"Raindown 不执行这个文件"。静态检查：`core/src/kb/`、`core/src/search/`、`core/src/write/`、`hub/src/kb/` MUST NOT 直接或经通用进程封装启动进程，只允许调用知识模块里登记的几个只读 git 函数与现有统一写入口。

#### Scenario: 带脚本的技能在任何路径都不执行
- **WHEN** 临时目录里的 `skills/hello/scripts/hello.sh` 带可执行位，执行时会在测试给定的绝对目录写一个标记文件；测试先自己执行一次确认会写标记并删掉它；然后依次走校验、重建索引、检索、`kb_get`（带与不带 `task`）、巡检、批准一份改它的差异、建一张指定它的任务并领取、生成受管区块、`doctor`
- **THEN** 标记文件始终不存在；原夹具文件读取后可执行位不变；批准差异写入的新内容权限是 `0644`

#### Scenario: 有人经通用封装启动进程
- **WHEN** 有人在 `core/src/kb/` 里加了 `import { execCommand } from '../git.ts'` 并调用它
- **THEN** 静态检查失败，报错写明"知识模块不得启动子进程，请用 core/src/kb/git-read.ts 里的函数"
