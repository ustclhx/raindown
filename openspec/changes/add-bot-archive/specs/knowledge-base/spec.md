# knowledge-base

## MODIFIED Requirements

### Requirement: 变更日志
系统 SHALL 在每次通过 Raindown 写入 `brain` 后（bot 存档除外，见 bot-archive），向 `brain/log.md` 追加一行。行首依次是固定格式的日期、操作类型（`journal`、`capture`、`write`、`remove`、`approve`、`research`、`owner-change`、`sync`）和操作者，后面是简述；外部调研的行只写标识。`log.md` 中已有的行 MUST NOT 被修改。

#### Scenario: 记录合入
- **WHEN** 本人批准一份知识差异
- **THEN** `log.md` 末尾新增一行以日期和 `approve` 开头、含建议编号与路径的记录，此前的行保持不变

### Requirement: 写入即提交
通过 Raindown 对 `brain/` 或 `raw/` 的每次写入 SHALL 生成一次 git 提交，提交信息标明操作类型与操作者（用户或具体角色）；批准差异的提交说明是 `approve sg-<编号> <路径>`；外部调研的提交说明只含标识，MUST NOT 含标题、摘要或正文；bot 存档的提交说明只含 bot 标识与改动个数。

#### Scenario: journal 提交
- **WHEN** 某个 agent 追加了一条 journal
- **THEN** brain 仓库新增一次提交，提交信息中包含 `journal` 与该 agent 的标识

#### Scenario: 外部调研提交
- **WHEN** 角色写了一条标题为"竞品定价"的外部调研
- **THEN** 新提交的说明含 `research` 与它的标识，不含"竞品定价"
