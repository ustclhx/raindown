## ADDED Requirements

### Requirement: 知识的当场演示
`bun run demo init` SHALL 在演示目录里多写：一条全局规范 `norms/report-how-verified`（v1，需要人核对）、`ws/demo` 的项目说明 `internal/demo-project`、技能 `skills/hello`（带一个有可执行位、执行时会在演示目录写标记文件的脚本）、能读外部内容并有 `kb_research` 的角色 `researcher`、只有 `kb_propose` 的整理员 `librarian` 与它的每周规则，并给 `aa` 加 `kb_propose`；凭据路径写进演示的角色环境文件。脚本 bot 扮演 `aa` 时能提一份规范差异（`--propose-norm`），扮演 `researcher` 时能写一条外部调研（`--research`），都交写死的演示文字。`docs/demo.md` SHALL 有"知识"一节，逐条可照做并写明预期：批准新规范后新任务带新版本、旧任务仍是旧版本；角色与降级身份批不了；外部调研写入后默认查不到、普通角色查与不存在相同；换凭据后经验还在、换项目没有；巡检五类各有一个样例；带脚本的技能走完全部路径后标记文件不存在；全部正常的一天收件箱没有知识提醒。所有命令指向演示目录，不碰真实数据目录。

#### Scenario: 照知识一节做一遍
- **WHEN** 在新建的演示目录里照"知识"一节逐条操作
- **THEN** 每一步看到的结果与文档写的一致；结束时演示目录里没有 `state/skill-ran` 标记文件
