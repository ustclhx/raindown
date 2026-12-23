## ADDED Requirements

### Requirement: 没有初始化不启动
数据目录没有初始化过（`config/`、`brain/`、`raw/` 不都是 git 认可的仓库，只有空的 `.git` 不算）时，`raindown hub start` 与 `raindown daemon install` MUST 以 `not_initialized` 失败，提示先运行 `raindown init`，MUST NOT 启动中枢或留下任何文件。

#### Scenario: 空目录里启动中枢
- **WHEN** 数据目录不存在，运行 `raindown hub start`
- **THEN** 以 `not_initialized` 失败，提示运行 `raindown init`，数据目录没有被创建

### Requirement: 根地址转到网页
对 `GET /`，请求的 `Accept` 含 `text/html` 时中枢 SHALL 转到 `/ui`；其他请求照旧返回 `not_found`。跳转不需要认证，也不含任何数据。

#### Scenario: 浏览器与接口客户端
- **WHEN** 分别用浏览器和 `Accept: application/json` 的客户端请求 `/`
- **THEN** 前者得到 303 到 `/ui`，后者得到 404 `not_found`

### Requirement: 安装常驻服务前先检查
安装前 MUST 依次检查，任何一条不过就拒绝，MUST NOT 写启动项、停止或启动任何服务：数据目录是旧版本建的（`ledger_incompatible`）；没有初始化过（`not_initialized`）；已有的启动项指向另一个数据目录或看不出指向哪里（`daemon_home_mismatch`，写明现在指哪、这次要指哪，让人先 `raindown daemon uninstall`）；中枢的端口被别的程序占着（`hub_port_busy`）；已有中枢在应答，而它不是常驻服务自己的（`hub_already_running`）。同一个目录的不同写法（例如符号链接）算同一个。改名前的旧服务在运行时不受后两条限制，照旧先停掉再安装。

#### Scenario: 旧目录或没有初始化
- **WHEN** 数据目录有旧版本的账本文件，或者还没有初始化，运行 `raindown daemon install`
- **THEN** 命令失败，没有写入启动项，没有调用系统的加载命令，数据目录不变

#### Scenario: 已经指向另一个数据目录
- **WHEN** 启动项指向目录甲，用目录乙运行 `raindown daemon install`
- **THEN** 以 `daemon_home_mismatch` 失败，说明里有甲和乙的路径与 `raindown daemon uninstall`，启动项不变

#### Scenario: 手动开着一个中枢
- **WHEN** 已经用 `raindown hub start` 手动开着中枢，运行 `raindown daemon install`
- **THEN** 以 `hub_already_running` 失败，没有写入启动项

#### Scenario: 重新安装正在运行的服务
- **WHEN** 常驻服务正在运行，用同一个数据目录再次运行 `raindown daemon install`
- **THEN** 照常更新启动项并重启服务

### Requirement: 安装结果如实说明
应答的中枢 MUST 是系统刚启动的那个进程、认这个数据目录的凭据、版本与现在的代码一致，才算安装成功。安装成功 MUST 写明数据目录、运行的代码入口和提交编号。期限内没有就绪 MUST 算失败（`hub_health_timeout`），写明日志里这次安装之后最近一条报错的第一行和日志文件的位置，报错里的长串字符 MUST 遮住，MUST NOT 带出其他日志行；启动项保留。

#### Scenario: 中枢起不来
- **WHEN** 安装后中枢在期限内没有就绪，日志里有新的报错
- **THEN** 命令以非零状态退出，输出这条报错和日志文件的完整路径

#### Scenario: 应答的是别的中枢
- **WHEN** 安装后在端口上应答的是另一个中枢，或者是旧版本的中枢
- **THEN** 命令以 `hub_health_timeout` 失败，不报告安装成功

## MODIFIED Requirements

### Requirement: launchd 托管
`raindown daemon install` SHALL 在 `~/Library/LaunchAgents/` 安装中枢与本机节点两个 launchd 任务，二者都设置为开机启动、崩溃后自动重启，日志写入 `state/logs/`。`raindown daemon uninstall` MUST 停止并移除这两个任务，不触碰账本。`raindown daemon status` 报告两个进程是否在运行、中枢健康状况、最近一次备份的时间，以及当前终端与常驻服务各自用的数据目录。

#### Scenario: 崩溃后自动恢复
- **WHEN** 中枢进程被 `kill -9`
- **THEN** launchd 在数秒内重新拉起中枢，重启后账本完整，正在运行的租约按原定期限继续有效
