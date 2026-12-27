## MODIFIED Requirements

### Requirement: 建任务时固定规范
建交付任务（本人建、角色 `task_create`、批准任务建议，以及中枢的数据、定时、审查三处自动开单）时，中枢 SHALL 在进入同步写段之前取好一份按当前提交解析的知识快照，同步段直接用它构造 `task.created` 的 `knowledge`：`{state, commit, norms: [{id, version, effective_on, digest, text, check}], norms_omitted, skills}`，以取快照那一刻的提交为准，不重取。规范按"全局在前、项目在后、同级按标识"排序整条放入，规范整节按最终紧凑 JSON 编码 MUST NOT 超过 3072 字节，放不下的整条计入 `norms_omitted`，不截短单条。自动开单时，已写入采样到写账之间 MUST NOT 插入等待。`knowledge` 只由中枢计算，任何请求模式都不接受它；非试单的交付任务新写入的 `task.created` MUST 带它，重放只校验结构。试单不带。重试沿用原来的副本。没指定技能而知识库读不到（`brain` 不是 git 仓库、`git` 不可用）时照常建单：`state: 'unavailable'`，任务页写"建任务时读不到知识库，这张任务没带规范"。 快照不固定调用方资格或原任务状态，等待后仍须做写入前的现状复核。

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

### Requirement: 能拦住的与需要人核对的
规范写了 `enforced_by`、且这张任务的交付约定确实用了那个检查器时，任务说明与任务页 SHALL 写"由程序检查：<中文名>"；否则写"需要人核对"，等使用者签收时签收区把这几条列出来供本人对照，不加确认步骤；自动完成不表示这几条已核对。任何页面与说明 MUST NOT 声称模型会遵守规范。

#### Scenario: 签收区列出需要人核对的规范
- **WHEN** 一张用了 `required_fields` 检查器的任务带一条 `enforced_by: {checker: required_fields}` 的规范、一条 `enforced_by: {checker: human_confirm}`（约定没用它）的规范和一条没写的规范，任务要求亲自看，角色交了结果单
- **THEN** 第一条标"由程序检查：必填项"，后两条标"需要人核对"；签收区列出后两条
