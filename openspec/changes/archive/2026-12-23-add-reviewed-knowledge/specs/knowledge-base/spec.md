## MODIFIED Requirements

### Requirement: 条目格式
每个知识条目 SHALL 是 `brain/` 下四个级目录之一里的 Markdown 文件，带 YAML 头部；条目属于哪一级、头部有哪些字段、篇幅上限见 `knowledge-tiers`。条目的标识是它相对 `brain/` 的路径（不含扩展名；技能是 `skills/<名>`）。不再有 `scope` 字段，也不再有 `personal` 范围。

#### Scenario: 合法条目
- **WHEN** `brain/internal/domains/example-com.md` 含有 `type: resource`、`resource_kind: domain`、`title`、`summary`、`workspace: ws/demo`、`sources`、`verified_on`
- **THEN** 该条目以 `internal/domains/example-com` 为标识被识别为内部知识

#### Scenario: 缺少必填字段
- **WHEN** 某条目缺少 `summary`
- **THEN** `raindown kb validate` 报告该条目路径和缺失字段，并以退出码 1 结束

### Requirement: 索引维护
系统 SHALL 在每次通过 Raindown 写入 `brain` 后重新生成 `brain/index.md`：按级分组（规范、内部知识按 `type`、技能），列出每个条目的链接和摘要；外部调研 MUST NOT 出现在 `index.md`。用户 MUST NOT 需要手动编辑 `index.md`。

#### Scenario: 新条目进入索引
- **WHEN** 本人批准一份新增 `internal/deploy-plan`（`type: plan`）的差异
- **THEN** `brain/index.md` 的内部知识·计划分组中出现该条目的链接和摘要

#### Scenario: 外部调研不进索引
- **WHEN** 有资格的角色写了一条外部调研
- **THEN** `brain/index.md` 不变

### Requirement: 变更日志
系统 SHALL 在每次通过 Raindown 写入 `brain` 后，向 `brain/log.md` 追加一行。行首依次是固定格式的日期、操作类型（`journal`、`capture`、`write`、`remove`、`approve`、`research`、`owner-change`、`sync`）和操作者，后面是简述；外部调研的行只写标识。`log.md` 中已有的行 MUST NOT 被修改。

#### Scenario: 记录合入
- **WHEN** 本人批准一份知识差异
- **THEN** `log.md` 末尾新增一行以日期和 `approve` 开头、含建议编号与路径的记录，此前的行保持不变

### Requirement: 写入即提交
通过 Raindown 对 `brain/` 或 `raw/` 的每次写入 SHALL 生成一次 git 提交，提交信息标明操作类型与操作者（用户或具体角色）；批准差异的提交说明是 `approve sg-<编号> <路径>`；外部调研的提交说明只含标识，MUST NOT 含标题、摘要或正文。

#### Scenario: journal 提交
- **WHEN** 某个 agent 追加了一条 journal
- **THEN** brain 仓库新增一次提交，提交信息中包含 `journal` 与该 agent 的标识

#### Scenario: 外部调研提交
- **WHEN** 角色写了一条标题为"竞品定价"的外部调研
- **THEN** 新提交的说明含 `research` 与它的标识，不含"竞品定价"

## REMOVED Requirements

### Requirement: 条目类型
**Reason**: 11 种条目类型换成四级各自的格式；内部知识只有 `project`、`plan`、`resource`、`decision`、`note` 五种 `type`。
**Migration**: 见 `knowledge-tiers` 的"四级的文件格式"；旧类型的文件按旧格式文件处理（不读、不动）。

### Requirement: Decision 字段
**Reason**: 决策改为内部知识 `type: decision`，字段换成 `status`、`expected_outcome`、`decided_on`；度量与回看日期留给决策度量那一步。
**Migration**: 见 `knowledge-tiers` 的"决策给度量留位置"。

### Requirement: 事实出处
**Reason**: 出处要求改为按内部知识的 `type` 写死（`note` 以外必填 `sources`），不再区分 AI 写与用户手写——可信三级只有本人能写。
**Migration**: 见 `knowledge-tiers` 的"四级的文件格式"；缺出处由巡检报 `no_source`。

### Requirement: 核实时间
**Reason**: `last_verified` 改名 `verified_on`，过期统计由巡检的 `stale` 一类完成。
**Migration**: 见 `knowledge-patrol`。
