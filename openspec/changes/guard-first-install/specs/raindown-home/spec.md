## ADDED Requirements

### Requirement: 旧版本的数据目录只能看不能写
数据目录的 `state/` 下有旧版本的账本文件时（判断同 task-ledger "旧账本拒绝启动"），`raindown init`、`node start`、`hub start`、`daemon install`、`secrets init`、`secrets set`、不带 `--check` 的 `agents sync` 以及所有写类操作（命令行，和除派工、角色会话以外的 MCP 会话，包括只绑定了项目的）MUST 以 `ledger_incompatible` 拒绝，MUST NOT 在数据目录里新建或改动任何文件；说明里写出数据目录的完整路径、原因和换目录的办法。只读命令 SHALL 照常执行；命令结束时 MUST 在标准错误输出里说明用的是哪个数据目录、它是旧版本建的，标准输出不变。`secrets set` MUST 在让人输入密钥之前拒绝。没有权限查看 `state/` 时放行：隔离里的 worker 用命令行时就是这样，它的写操作经中枢。判断只有一处实现，新增的命令没有归类时检查 MUST 失败。

#### Scenario: 在旧目录里初始化或随手记
- **WHEN** 数据目录里有旧版本的账本文件，分别运行 `raindown init` 和 `raindown capture 一句话`
- **THEN** 都以 `ledger_incompatible` 失败，说明里有这个目录的完整路径和 `RAINDOWN_HOME`；目录逐文件不变

#### Scenario: 在旧目录里启动节点
- **WHEN** 同样的目录运行 `raindown node start`
- **THEN** 立即以 `ledger_incompatible` 失败，不留下任何文件

#### Scenario: 在旧目录里查看
- **WHEN** 同样的目录运行 `raindown ws list --json`
- **THEN** 命令成功，标准输出仍是一个 JSON 文档，标准错误写明当前数据目录和"只能查看"

### Requirement: 未授权时说明用的是哪个数据目录
命令行的任何命令得到 `unauthorized` 时，说明 MUST 包含当前数据目录的完整路径、它来自环境变量还是默认位置，以及用 `raindown daemon status` 对比的办法；凭据来自环境变量时 MUST 写出实际读到的那个变量名，MUST NOT 写出凭据。错误码不变。MCP 与 HTTP 接口的返回不加这些内容。

#### Scenario: 终端用错了数据目录
- **WHEN** 中枢用目录甲运行，另一个终端用目录乙的凭据运行 `raindown task list`
- **THEN** 错误码是 `unauthorized`，说明里有目录乙的完整路径和 `raindown daemon status`

### Requirement: 版本带提交编号
代码目录本身是 git 检出时，`raindown --version`、中枢健康检查与状态里的版本 SHALL 带上提交编号的前 8 位（`<版本>+<提交>`）；不是 git 检出时只有版本号，MUST NOT 取上层目录所在仓库的提交。正在运行的进程报的是它启动那一刻的代码。`raindown daemon status` 发现正在运行的中枢与现在的代码版本不同时，MUST 写明两个版本和让新代码生效的办法。

#### Scenario: 拉了新代码但没有重装
- **WHEN** 中枢用旧提交启动后，代码目录更新到新提交，运行 `raindown daemon status`
- **THEN** 同时显示两个版本，并提示重新运行 `raindown daemon install`

#### Scenario: 不是 git 检出
- **WHEN** 代码目录里没有 `.git`，而它的上层目录是别的仓库
- **THEN** 版本号不带提交编号

## MODIFIED Requirements

### Requirement: 状态检查
`raindown doctor` SHALL 报告数据目录位置、各子目录与 git 仓库是否完整、提交前密钥扫描钩子是否已安装、所需外部工具是否可用。存在问题时 MUST 以非零状态退出。

只有托管任务才用到的外部工具（Orca、Codex、Claude 组件与登录、节点服务 `PATH` 里的命令）和节点的隔离自检，没有在用的执行配置需要它们时 SHALL 只作提示，MUST NOT 影响退出码。执行配置满足任一条才算在用：文件或提示词与 `raindown init` 写的默认模板不同（使用者加的或改过的），或者账本里有托管任务用过它；账本里的任务 MUST 全部查完，不只看第一页；读不到中枢时只按文件判断。`config/node.yaml` 打开了 `isolation.enforce` 时，隔离自检照常报警告。

#### Scenario: 缺少密钥扫描工具
- **WHEN** 系统中未安装密钥扫描工具时运行 `raindown doctor`
- **THEN** 输出指出缺失的工具和安装方式，命令以非零状态退出

#### Scenario: 全新目录没有装 Orca
- **WHEN** 只装了 git 和密钥扫描工具，运行 `raindown init` 后运行 `raindown doctor`
- **THEN** 退出码为 0，Orca、Codex、Claude 相关的几条是提示

#### Scenario: 用到了托管任务
- **WHEN** 没装 Orca，使用者改过 `config/roles/dev.yaml`，或账本里有执行配置为 `dev` 的托管任务，运行 `raindown doctor`
- **THEN** 缺少 Orca 算未通过，命令以非零状态退出
