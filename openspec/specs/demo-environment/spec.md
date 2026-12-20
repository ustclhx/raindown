# demo-environment Specification

## Purpose

提供一套随时能起、能清空、不含任何真实资料的本机演示环境，供试用、开发和验收使用，并保证它碰不到使用者日常的数据目录。

## Requirements

### Requirement: 一条命令创建演示环境
系统 SHALL 提供开发脚本 `bun run demo init`，在演示目录（`RAINDOWN_DEMO_HOME`，缺省 `~/raindown-demo`）创建一套完整的数据目录：中枢端口为 `RAINDOWN_DEMO_PORT`（缺省 7487），含两个项目 `ws/demo` 与 `ws/demo-other`，和一个登记在 `ws/demo` 下、已初始化但没有任何提交的模拟 Git 仓库。`ws/demo-other` 用来演示跨项目被拒。重复执行 MUST 不改变已有内容。

#### Scenario: 首次初始化
- **WHEN** 在一个不存在的演示目录上执行 `bun run demo init`
- **THEN** 目录下出现 `config/`、`brain/`、`raw/`、`state/`，`config/hub.yaml` 的端口是 7487，存在项目 `ws/demo` 与 `ws/demo-other`，`sandbox-repo` 是一个没有提交的 Git 仓库，`state/demo-instance.json` 存在

#### Scenario: 重复初始化
- **WHEN** 对已初始化的演示目录再次执行 `bun run demo init`
- **THEN** 命令成功，目录内已有文件的内容不变

#### Scenario: 已有演示目录补项目
- **WHEN** 对一个本变更之前建的、只有 `ws/demo` 的演示目录执行 `bun run demo init`
- **THEN** 补上 `ws/demo-other`，其余文件不变

### Requirement: 演示环境不带真实接入
演示环境 MUST NOT 启用主管、MUST NOT 配置通知渠道、MUST NOT 创建或引用任何密钥文件。

#### Scenario: 主管关闭
- **WHEN** 初始化完成后读取项目 `ws/demo` 的配置
- **THEN** `supervisor.enabled` 为 false

#### Scenario: 没有通知渠道
- **WHEN** 初始化完成后查看 `config/`
- **THEN** 不存在渠道配置文件，中枢启动后不发起任何对外的长轮询

### Requirement: 拒绝默认数据目录
演示脚本的所有子命令 MUST 在演示目录解析后等于、包含或位于 `~/raindown-home` 或 `~/flow-home` 时拒绝执行，以退出码 2 结束，且不创建、修改或删除任何文件。判断 MUST 基于解析符号链接后的完整路径，不得基于字符串前缀。

#### Scenario: 直接指向默认目录
- **WHEN** 以 `RAINDOWN_DEMO_HOME=~/raindown-home` 执行任一子命令
- **THEN** 命令以退出码 2 结束，该目录没有任何变化

#### Scenario: 经符号链接指向默认目录
- **WHEN** 演示目录是一个指向 `~/raindown-home` 的符号链接
- **THEN** 命令以退出码 2 结束，该目录没有任何变化

#### Scenario: 名字相近的目录不被误判
- **WHEN** 演示目录是 `~/raindown-home-demo`
- **THEN** 命令正常执行

### Requirement: 启动使用干净的环境
`bun run demo start` SHALL 以前台进程运行演示中枢。启动的进程环境中 MUST 只含指向演示目录的 `RAINDOWN_HOME`，不得继承调用方环境里的中枢地址、令牌、令牌文件路径或 `FLOW_*` 同类变量。端口被占用时 MUST 报错退出且不结束占用该端口的进程。

#### Scenario: 调用方环境里有别的令牌
- **WHEN** 调用方设置了 `RAINDOWN_HUB_TOKEN` 后执行 `bun run demo start`
- **THEN** 演示中枢及脚本启动的子进程的环境中没有这个变量

#### Scenario: 端口被占用
- **WHEN** 演示端口已被别的进程监听时执行 `bun run demo start`
- **THEN** 命令报错并以非零退出码结束，占用端口的进程仍在运行

#### Scenario: 没有初始化
- **WHEN** 演示目录没有演示标记时执行 `bun run demo start`
- **THEN** 命令报错并提示先执行 `init`

### Requirement: 重置只作用于演示目录
`bun run demo reset --yes` SHALL 删除演示目录并重新初始化。执行前 MUST 同时满足：演示标记存在、目录检查通过、演示中枢没有在运行。任一条件不满足时 MUST 不删除任何文件。不带 `--yes` 时 MUST 只打印将被删除的路径。

#### Scenario: 正常重置
- **WHEN** 演示中枢已停止，执行 `bun run demo reset --yes`
- **THEN** 演示目录回到刚初始化的状态

#### Scenario: 中枢还在运行
- **WHEN** 演示中枢运行中执行 `bun run demo reset --yes`
- **THEN** 命令报错退出，演示目录内容不变

#### Scenario: 目录没有演示标记
- **WHEN** 目标目录存在但没有演示标记时执行 `bun run demo reset --yes`
- **THEN** 命令报错退出，目录内容不变

### Requirement: 查看与接入信息
`bun run demo status` SHALL 报告演示目录、端口和中枢是否可达；演示目录里有上一版的账本时 MUST 提示另建一个演示目录，原文件不动。`bun run demo ui` SHALL 输出一个可登录演示网页的链接。`bun run demo env` SHALL 输出演示目录、端口、到网页角色页接入的说明和 `raindown mcp --role <标识>` 的启动形式，不再给出 `--actor` 的启动命令。

#### Scenario: 中枢运行中查看状态
- **WHEN** 演示目录以非默认端口初始化，演示中枢运行中执行 `bun run demo status`
- **THEN** 输出包含演示目录和实际端口，并标明中枢可达；用这个端口接入的角色会话能读到任务

#### Scenario: 演示目录是上一版建的
- **WHEN** 对一个上一版建的、`state/` 下有 `ledger.db` 的演示目录执行 `bun run demo start`
- **THEN** 拒绝启动，提示另建一个演示目录，原账本文件逐字节不变

#### Scenario: 输出接入信息
- **WHEN** 执行 `bun run demo env`
- **THEN** 输出包含演示目录的绝对路径、角色页的地址和 `raindown mcp --role <标识>` 的启动形式，不含 `--actor`

### Requirement: 当场演示的步骤
`docs/demo.md` SHALL 有"当场演示"一节，在演示环境里逐条可照做：两种本机工具接成角色并跑通试单；使用者接管和转给另一个角色；两个角色同时领只有一个成功；领取到期转回使用者；换手后旧领取迟到的写被拒；四种反例（撤销凭据后再调用、缺凭据、绕过工具直接调接口、跨项目读）；任务页上分清谁处理、谁代交、谁签收。每一步写明操作、预期看到什么。所有直接运行的本人命令 MUST 显式指向演示目录，并清掉继承的地址、身份、令牌和派工变量，不碰真实数据目录。

#### Scenario: 照文档做一遍
- **WHEN** 在新建的演示目录里照"当场演示"一节逐条操作
- **THEN** 每一步看到的结果与文档写的一致；撤销凭据那一步之后，同一会话的下一次调用报缺凭据，用旧值直接请求返回 401；四种反例和旧领取迟到的写前后账本序号都不变
