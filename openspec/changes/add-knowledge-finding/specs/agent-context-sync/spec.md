# agent-context-sync Delta

## MODIFIED Requirements

### Requirement: 受管区块
系统 SHALL 在 workspace 所关联项目仓库根目录的 AGENTS.md 中维护一个区块，以 `<!-- BEGIN:raindown-managed -->` 开始、以 `<!-- END:raindown-managed -->` 结束。区块内容包括：所属 workspace、项目说明（内部知识 `type: project`）在 brain 中的位置、该 workspace 拥有的关键资源摘要、访问 Raindown 知识库的方式，以及写入规则摘要（规范、内部知识、技能只有本人能改，agent 只能提知识差异）。区块 MUST NOT 含外部调研，也 MUST NOT 往任何工具的技能目录写文件。被取代的条目（见 `knowledge-tiers`）MUST NOT 出现在区块里。

#### Scenario: 首次生成
- **WHEN** 对 `ws/demo` 运行 `raindown agents sync`，且它的 AGENTS.md 中还没有受管区块
- **THEN** AGENTS.md 中追加了受管区块，区块中列出了 `ws/demo` 的资源

#### Scenario: 不含外部调研与技能同步
- **WHEN** `ws/demo` 有一条外部调研和一个技能，运行 `raindown agents sync`
- **THEN** 区块里没有外部调研的标识；仓库里没有新出现的技能目录

#### Scenario: 项目说明换了新的一条
- **WHEN** `ws/demo` 有两条项目说明，旧的写了被新的取代，另有一条被取代的资源，运行 `raindown agents sync`
- **THEN** 区块里是新的项目说明，没有被取代的资源
