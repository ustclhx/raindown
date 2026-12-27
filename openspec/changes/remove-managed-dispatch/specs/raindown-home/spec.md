## ADDED Requirements

### Requirement: 体检报告什么
`raindown doctor` SHALL 报告数据目录位置、各子目录与 git 仓库是否完整、提交前密钥扫描钩子是否已安装、所需外部工具是否可用。存在问题时 MUST 以非零状态退出。

数据目录里以前留下的 `config/roles/`、`config/node.yaml`、`config/policies.yaml` MUST NOT 检查，也 MUST NOT 为它们报错。

#### Scenario: 缺少密钥扫描工具
- **WHEN** 系统中未安装密钥扫描工具时运行 `raindown doctor`
- **THEN** 输出指出缺失的工具和安装方式，命令以非零状态退出

#### Scenario: 只装了 git 和密钥扫描工具
- **WHEN** 只装了 git 和密钥扫描工具，运行 `raindown init` 后运行 `raindown doctor`
- **THEN** 退出码为 0，没有一条提到 Orca、Codex 或 Claude 的安装与登录

#### Scenario: 留着旧的执行配置
- **WHEN** 数据目录里有写坏的 `config/roles/dev.yaml` 和 `config/node.yaml`，运行 `raindown doctor`
- **THEN** 没有一条提到这两个文件，退出码不受影响

### Requirement: 设置文件写坏时只报这个文件
一个设置文件写坏时，`raindown doctor` SHALL 只报这个文件，引用它的角色、数据源、自动化规则列在这一条下面，写明改好之前也用不了、它们自己不用改；MUST NOT 把写坏说成“不存在”，MUST NOT 建议新建或用 `raindown init` 补齐。`config/` 里的 `secrets.sops.yaml`、`.sops.yaml` 与各仓库的 `.gitleaks.toml` 读不出来时 SHALL 报告文件和后果，只检查能不能解析，MUST NOT 解密或显示文件内容。

#### Scenario: 项目文件写坏
- **WHEN** `config/workspaces/demo.yaml` 的种类写错，一个角色和一个数据源属于这个项目
- **THEN** 只有项目文件这一条未通过，下面列出这个角色和数据源；没有一处写“不存在”或让人新建项目

#### Scenario: 加密规则写坏
- **WHEN** `config/.sops.yaml` 不是合法的 YAML
- **THEN** 报告这个文件，写明密钥读不出也存不进，不显示文件内容

### Requirement: 设置文件的问题写成人话
设置文件的问题 SHALL 把位置写成人能看懂的话（列表里写“第几项”，从 1 数起）；遇到不认识的设置项 SHALL 列出这一层能写哪些，名单取自该文件的格式定义。

#### Scenario: 列表里有一项写错
- **WHEN** 角色文件的项目列表里第二项不是合法的项目，另有一个不认识的设置项
- **THEN** 写明是项目列表的第 2 项，并列出这一层能写哪些设置项

### Requirement: 旧版本建的数据目录只能看不能写
数据目录的 `state/` 下有旧版本的账本文件时（判断同 task-ledger "旧账本拒绝启动"），`raindown init`、`hub start`、`daemon install`、`secrets init`、`secrets set`、不带 `--check` 的 `agents sync` 以及所有写类操作（命令行，和除角色会话以外的 MCP 会话，包括只绑定了项目的）MUST 以 `ledger_incompatible` 拒绝，MUST NOT 在数据目录里新建或改动任何文件；说明里写出数据目录的完整路径、原因和换目录的办法。只读命令 SHALL 照常执行；命令结束时 MUST 在标准错误输出里说明用的是哪个数据目录、它是旧版本建的，标准输出不变。`secrets set` MUST 在让人输入密钥之前拒绝。没有权限查看 `state/` 时放行，写操作仍由中枢把关。判断只有一处实现，新增的命令没有归类时检查 MUST 失败。

#### Scenario: 在旧目录里初始化或随手记
- **WHEN** 数据目录里有旧版本的账本文件，分别运行 `raindown init` 和 `raindown capture 一句话`
- **THEN** 都以 `ledger_incompatible` 失败，说明里有这个目录的完整路径和 `RAINDOWN_HOME`；目录逐文件不变

#### Scenario: 在旧目录里查看
- **WHEN** 同样的目录运行 `raindown ws list --json`
- **THEN** 命令成功，标准输出仍是一个 JSON 文档，标准错误写明当前数据目录和"只能查看"

#### Scenario: 在旧目录里启动中枢
- **WHEN** 同样的目录运行 `raindown hub start`
- **THEN** 立即以 `ledger_incompatible` 失败，不留下任何文件

## REMOVED Requirements

### Requirement: 状态检查
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"体检报告什么"。

### Requirement: 旧版本的数据目录只能看不能写
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"旧版本建的数据目录只能看不能写"。
