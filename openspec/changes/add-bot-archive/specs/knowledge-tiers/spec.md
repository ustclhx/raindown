# knowledge-tiers

## MODIFIED Requirements

### Requirement: 旧格式文件不读
`brain/` 下保留名、`bots/` 与四个级目录以外的 `.md`，以及四个级目录里路径不合规的文件，SHALL 都算旧格式文件：不进检索、索引、`index.md`、项目简报、受管区块，`kb_get` 返回与不存在相同的 `not_found`。`brain/bots/` 是 bot 的存档（见 bot-archive），不是知识，也不算旧格式文件：读知识的每一处 SHALL 同样读不到它，巡检、`doctor` 与知识页 MUST NOT 把它计入任何一类问题，写知识的入口 MUST 拒绝写入它。系统 MUST NOT 自动改动、移动或删除任何已有的旧格式文件与 `state/proposals/` 下的旧提案。`raindown doctor` SHALL 在有旧格式文件或旧提案时报一条警告，写明个数和"新格式见 `brain/AGENTS.md`，旧文件可按新目录手动挪，或删掉"，中枢和命令行照常启动。

#### Scenario: 已有旧库照常启动
- **WHEN** 临时数据目录的 `brain/` 里有 `resources/domains/example.com.md`（旧格式，含 `type: domain`），`state/proposals/` 里有一份旧提案；启动中枢、运行 `raindown kb search example`、`raindown doctor`
- **THEN** 中枢正常启动；检索结果里没有它；`doctor` 有一条警告写明"1 个旧格式文件、1 份旧提案"；两个文件的内容与修改时间都没变

#### Scenario: 存档不是知识
- **WHEN** `brain/bots/demo/MEMORY.md` 存在，正文含一个独特的词；本人检索这个词、读取 `bots/demo/MEMORY`、运行巡检与 `doctor`，再试着用知识写入改它
- **THEN** 检索没有结果，读取返回 `not_found`，巡检与 `doctor` 没有因它报问题，写入被拒绝
