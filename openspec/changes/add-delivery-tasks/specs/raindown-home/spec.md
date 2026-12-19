# Spec Delta

## MODIFIED Requirements

### Requirement: 初始化布局
`raindown init` SHALL 创建 `config/`、`brain/`、`raw/`、`state/` 四个子目录。其中 `config/`、`brain/`、`raw/` MUST 各自初始化为独立的 git 仓库；`state/` MUST NOT 被纳入任何 git 仓库。`brain/` SHALL 包含一份描述知识条目约定的 `AGENTS.md`，以及初始的 `index.md` 和 `log.md`。`config/` SHALL 包含默认交付约定 `deliverables/general.yaml`（见 deliverable-spec）。

#### Scenario: 首次初始化
- **WHEN** 数据目录不存在时运行 `raindown init`
- **THEN** 四个子目录被创建，三个 git 仓库各有一次初始提交，`brain/AGENTS.md`、`brain/index.md`、`brain/log.md`、`config/deliverables/general.yaml` 存在

#### Scenario: 已有数据目录补齐默认约定
- **WHEN** 已初始化、但没有 `config/deliverables/general.yaml` 的数据目录再次运行 `raindown init`
- **THEN** 补写 `config/deliverables/general.yaml` 并在报告中列出，其他已有文件不变

#### Scenario: 约定目录是指向别处的链接
- **WHEN** 数据目录里的 `config/deliverables` 是一个指向数据目录之外空目录的符号链接，运行 `raindown init`
- **THEN** 初始化拒绝补写默认约定并说明路径，链接保留，链接指向的目录仍为空
