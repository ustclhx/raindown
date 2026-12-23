# raindown-home Specification

## Purpose
规定 Raindown 用户数据目录（raindown-home）的位置、布局和初始化行为，保证用户数据与平台代码严格分离，并且可以被版本化和备份。

## Requirements

### Requirement: 数据目录位置
系统 SHALL 依次解析非空的 `RAINDOWN_HOME`、`FLOW_HOME`，再使用默认 `~/raindown-home`；仅当新默认目录不存在而旧默认 `~/flow-home` 存在时，SHALL 继续使用旧默认目录，不自动移动数据。环境变量空白串视为未设置。所有 Raindown 命令都 MUST 从同一个解析结果读写用户数据，不得在平台代码仓库内写入用户数据。从开发用的 git worktree 里直接运行命令、又没有指定数据目录时，MUST 停下并给出设临时目录的写法，不读也不写默认位置；正式安装（普通克隆）不受影响。

#### Scenario: 默认位置
- **WHEN** 未设置新旧 home 环境变量且旧默认目录不存在，用户运行任意 `raindown` 命令
- **THEN** 系统读写 `~/raindown-home` 下的数据

#### Scenario: 覆盖位置
- **WHEN** `RAINDOWN_HOME=/tmp/fh` 时运行 `raindown init`
- **THEN** 系统在 `/tmp/fh` 下创建数据目录，`~/raindown-home` 不受影响

#### Scenario: 开发副本没有指定数据目录
- **WHEN** 在仓库的 git worktree 里不设 `RAINDOWN_HOME` 运行任意命令
- **THEN** 命令以退出码 2 停下，说明先设临时目录，`~/raindown-home` 没有被读写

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

### Requirement: 初始化幂等
对已存在的数据目录再次运行 `raindown init`，系统 MUST NOT 覆盖或删除任何已有文件，SHALL 只补齐缺失的目录和文件，并报告补齐了哪些项。

#### Scenario: 重复初始化
- **WHEN** 用户修改了 `brain/AGENTS.md` 后再次运行 `raindown init`
- **THEN** 修改后的 `brain/AGENTS.md` 保持不变，命令报告"无缺失项"或列出补齐的项

### Requirement: 状态检查
`raindown doctor` SHALL 报告数据目录位置、各子目录与 git 仓库是否完整、提交前密钥扫描钩子是否已安装、所需外部工具是否可用。存在问题时 MUST 以非零状态退出。

只有托管任务才用到的外部工具（Orca、Codex、Claude 组件与登录、节点服务 `PATH` 里的命令）和节点的隔离自检，没有在用的执行配置需要它们时 SHALL 只作提示，MUST NOT 影响退出码。执行配置满足任一条才算在用：文件或提示词与 `raindown init` 写的默认模板不同（使用者加的或改过的），或者账本里有托管任务用过它；账本里的任务 MUST 全部查完，不只看第一页；读不到中枢时只按文件判断。没有在用的执行配置需要的隔离自检 SHALL 合成一行说明，写明现在不用管，MUST NOT 逐项列出、MUST NOT 写“修复”；`isolation: off` 的执行配置不算需要。`config/node.yaml` 打开了 `isolation.enforce` 时，隔离自检照常逐项报警告。执行配置的 `creatable_by` 缺省或为空是默认的安全设置，MUST NOT 当作问题列出。

一个设置文件写坏时，`raindown doctor` SHALL 只报这个文件，引用它的角色、数据源、自动化规则列在这一条下面，写明改好之前也用不了、它们自己不用改；MUST NOT 把写坏说成“不存在”，MUST NOT 建议新建或用 `raindown init` 补齐。`config/` 里的 `secrets.sops.yaml`、`.sops.yaml` 与各仓库的 `.gitleaks.toml` 读不出来时 SHALL 报告文件和后果，只检查能不能解析，MUST NOT 解密或显示文件内容。

设置文件的问题 SHALL 把位置写成人能看懂的话（列表里写“第几项”，从 1 数起）；遇到不认识的设置项 SHALL 列出这一层能写哪些，名单取自该文件的格式定义。

#### Scenario: 缺少密钥扫描工具
- **WHEN** 系统中未安装密钥扫描工具时运行 `raindown doctor`
- **THEN** 输出指出缺失的工具和安装方式，命令以非零状态退出

#### Scenario: 全新目录没有装 Orca
- **WHEN** 只装了 git 和密钥扫描工具，运行 `raindown init` 后运行 `raindown doctor`
- **THEN** 退出码为 0，Orca、Codex、Claude 相关的几条是提示

#### Scenario: 没用到隔离
- **WHEN** 节点上报了几项隔离自检不通过，没有在用的执行配置需要它们，运行 `raindown doctor`
- **THEN** 隔离只有一行说明，写明不用管，没有“修复”

#### Scenario: 项目文件写坏
- **WHEN** `config/workspaces/demo.yaml` 的种类写错，一个角色和一个数据源属于这个项目
- **THEN** 只有项目文件这一条未通过，下面列出这个角色和数据源；没有一处写“不存在”或让人新建项目

#### Scenario: 加密规则写坏
- **WHEN** `config/.sops.yaml` 不是合法的 YAML
- **THEN** 报告这个文件，写明密钥读不出也存不进，不显示文件内容

#### Scenario: 用到了托管任务
- **WHEN** 没装 Orca，使用者改过 `config/roles/dev.yaml`，或账本里有执行配置为 `dev` 的托管任务，运行 `raindown doctor`
- **THEN** 缺少 Orca 算未通过，命令以非零状态退出

### Requirement: 旧安装迁移诊断
`raindown doctor` SHALL 显示 home 来源（RAINDOWN_HOME、FLOW_HOME、默认或旧默认目录），使用旧名来源时给出迁移警告，MUST NOT 自动移动用户数据。

#### Scenario: 旧默认目录回退
- **WHEN** 没有新旧 home 环境变量，只有 `~/flow-home` 存在
- **THEN** 命令使用该目录，doctor 显示旧默认来源和迁移提示；新目录未被创建

#### Scenario: 新配置优先
- **WHEN** `RAINDOWN_HOME=/new` 且 `FLOW_HOME=/old`
- **THEN** 使用 `/new`，来源为 RAINDOWN_HOME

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
