# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

### Requirement: 当场演示的步骤
`docs/demo.md` SHALL 有"当场演示"一节，在演示环境里逐条可照做：两种本机工具接成角色并跑通试单；使用者接管和转给另一个角色；两个角色同时领只有一个成功；领取到期转回使用者；换手后旧领取迟到的写被拒；四种反例（撤销凭据后再调用、缺凭据、绕过工具直接调接口、跨项目读）；任务页上分清谁处理、谁代交、谁签收。每一步写明操作、预期看到什么。所有直接运行的本人命令 MUST 显式指向演示目录，并清掉继承的地址、身份、令牌和派工变量，不碰真实数据目录。

#### Scenario: 照文档做一遍
- **WHEN** 在新建的演示目录里照"当场演示"一节逐条操作
- **THEN** 每一步看到的结果与文档写的一致；撤销凭据那一步之后，同一会话的下一次调用报缺凭据，用旧值直接请求返回 401；四种反例和旧领取迟到的写前后账本序号都不变
