## ADDED Requirements

### Requirement: 知识的当场演示
`bun run demo init` SHALL 在演示目录里多写：一条全局规范 `norms/report-how-verified`（v1，需要人核对）、`ws/demo` 的项目说明 `internal/demo-project`、技能 `skills/hello`（带一个有可执行位、执行时会在演示目录写标记文件的脚本）、能读外部内容并有 `kb_research` 的角色 `researcher`、只有 `kb_propose` 的整理员 `librarian` 与它的每周规则，并给 `aa` 加 `kb_propose` 与 `ws/global`（提全局规范要能进 `ws/global`）；凭据路径写进演示的角色环境文件。脚本 bot 加三个开关：扮演 `aa` 时提一份规范差异（`--propose-norm`），扮演 `researcher` 时写一条外部调研（`--research`），以所扮演的角色读一条知识并原样打印（`--get <标识>`），都交写死的演示文字。技能脚本的标记文件固定在 `$RAINDOWN_DEMO_HOME/state/skill-ran`。`docs/demo.md` SHALL 有"知识"一节，逐条可照做并写明预期：批准新规范后新任务带新版本、旧任务仍是旧版本；角色与降级身份批不了；外部调研写入后默认查不到、普通角色查与不存在相同（同一次请求里比较）；经验通过领取接口核对，换凭据后还在、换项目没有；巡检各类各有一个最小样例；带脚本的技能走完全部路径后标记文件不存在；真正零问题的一天与只有旧问题的一天收件箱都没有知识提醒；结束时前台进程已退出、端口已释放。所有命令指向演示目录，不碰真实数据目录。 这三个模式可单独使用；已有 --once 模式按任务列出实际领取响应的经验段。

#### Scenario: 照知识一节做一遍
- **WHEN** 在新建的演示目录里照"知识"一节逐条操作
- **THEN** 每一步看到的结果与文档写的一致；结束时演示目录里没有 `state/skill-ran` 标记文件
