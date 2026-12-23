## MODIFIED Requirements

### Requirement: 只认规范形式，不跟随链接
从工作区和从 git 树读取知识时 SHALL 逐段核对名字是规范形式、真实类型是普通文件或目录；大小写变体、Unicode 兼容字符变体、符号链接、嵌套仓库与其他对象一律不读也不写，保留名（`AGENTS.md`、`index.md`、`log.md`、`journal`）的大小写变体不是条目。技能文件夹里的 `SKILL.md` 是唯一允许大写的文件名。技能里的其他文件只有在同一文件夹有合法 `SKILL.md` 时才可读。

#### Scenario: 符号链接
- **WHEN** `brain/internal/link.md` 是指向 `brain/` 之外一个文件的符号链接，`brain/skills/x/ref.md` 是指向 `raw/` 的符号链接
- **THEN** 两者都不进检索、`kb_get` 返回 `not_found`；本人往这两个路径写入被拒绝

#### Scenario: 大小写变体
- **WHEN** 在大小写不敏感的文件系统上存在 `brain/Norms/x.md`
- **THEN** 它不被当作 `norms/x` 读取

#### Scenario: 没有技能根的附件
- **WHEN** `skills/orphan/notes.md` 存在而 `skills/orphan/SKILL.md` 不存在
- **THEN** `kb_get skills/orphan/notes.md` 返回 `not_found`
