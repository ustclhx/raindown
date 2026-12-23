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
`bun run demo reset --yes` SHALL 删除演示目录并重新初始化。执行前 MUST 同时满足：演示标记存在、目录检查通过、演示中枢没有在运行。演示目录里有上一版的账本时，`reset`（带不带 `--yes`）和 `target` MUST 拒绝并提示另建一个演示目录，原文件不动。任一条件不满足时 MUST 不删除任何文件。不带 `--yes` 时 MUST 只打印将被删除的路径。

#### Scenario: 正常重置
- **WHEN** 演示中枢已停止，执行 `bun run demo reset --yes`
- **THEN** 演示目录回到刚初始化的状态

#### Scenario: 中枢还在运行
- **WHEN** 演示中枢运行中执行 `bun run demo reset --yes`
- **THEN** 命令报错退出，演示目录内容不变

#### Scenario: 目录没有演示标记
- **WHEN** 目标目录存在但没有演示标记时执行 `bun run demo reset --yes`
- **THEN** 命令报错退出，目录内容不变

#### Scenario: 演示目录是上一版建的
- **WHEN** 对一个上一版建的、`state/` 下有 `ledger.db` 的演示目录执行 `bun run demo reset --yes` 或 `bun run demo target fail`
- **THEN** 命令报错退出并提示另建一个演示目录，目录内容不变

### Requirement: 查看与接入信息
`bun run demo status` SHALL 报告演示目录、端口和中枢是否可达；演示目录里有上一版的账本时 MUST 提示另建一个演示目录，原文件不动。`bun run demo ui` SHALL 输出一个可登录演示网页的链接。`bun run demo env` SHALL 输出演示目录、端口、到网页角色页接入的说明、`raindown mcp --role <标识>` 的启动形式和网络入口地址（`http://127.0.0.1:<演示端口>/v1/mcp`），不再给出 `--actor` 的启动命令。

#### Scenario: 中枢运行中查看状态
- **WHEN** 演示目录以非默认端口初始化，演示中枢运行中执行 `bun run demo status`
- **THEN** 输出包含演示目录和实际端口，并标明中枢可达；用这个端口接入的角色会话能读到任务

#### Scenario: 演示目录是上一版建的
- **WHEN** 对一个上一版建的、`state/` 下有 `ledger.db` 的演示目录执行 `bun run demo start`
- **THEN** 拒绝启动，提示另建一个演示目录，原账本文件逐字节不变

#### Scenario: 输出接入信息
- **WHEN** 执行 `bun run demo env`
- **THEN** 输出包含演示目录的绝对路径、角色页的地址、`raindown mcp --role <标识>` 的启动形式和网络入口地址，不含 `--actor`

### Requirement: 当场演示的步骤
`docs/demo.md` SHALL 有"当场演示"一节，在演示环境里逐条可照做：两种本机工具接成角色并跑通试单；使用者接管和转给另一个角色；两个角色同时领只有一个成功；领取到期转回使用者；换手后旧领取迟到的写被拒；四种反例（撤销凭据后再调用、缺凭据、绕过工具直接调接口、跨项目读）；任务页上分清谁处理、谁代交、谁签收；网络入口与叫醒（按此顺序）：脚本扮演的 bot 经网络入口接入并通过试单；派一张指给它的任务，它收到通知来领、交结果；另派一张没指派的任务，它不被叫醒也不去领；它拿别的项目的真实任务编号和一个不存在的编号来读，两者结果相同；它收到通知不来时，到期后的下一次扫描里任务转给使用者；最后撤销凭据，它的下一次调用被拒。每一步写明操作、预期看到什么。所有直接运行的本人命令 MUST 显式指向演示目录，并清掉继承的地址、身份、令牌和派工变量，不碰真实数据目录。网络入口与叫醒一节 MUST 用临时的 `RAINDOWN_DEMO_HOME`、`RAINDOWN_DEMO_PORT` 和 `bun run demo init`、`bun run demo start` 准备（演示目录、端口和演示标记不能用普通 `init` 代替），命令行与 bot 指向同一目录和端口；用到密钥库时 `HOME` 指向临时目录，密钥库与 age 私钥文件都在临时目录里；先等 bot 打印就绪再派单；结束时先停 bot 再停中枢。命令参数写成 `--选项=<值>`。

#### Scenario: 照文档做一遍
- **WHEN** 在新建的演示目录里照"当场演示"一节逐条操作
- **THEN** 每一步看到的结果与文档写的一致；撤销凭据那一步之后，同一会话的下一次调用报缺凭据，用旧值直接请求返回 401；四种反例和旧领取迟到的写前后账本序号都不变

#### Scenario: 照网络入口一节做一遍
- **WHEN** 在新建的演示目录里照"网络入口与叫醒"一节按顺序操作，脚本 bot 用 `bun run demo bot` 起来
- **THEN** 试单通过且"叫醒成功，领取晚于开始发送"点亮；指给它的任务被它领走并交了结果单；没指派的任务仍待领；跨项目编号与不存在的编号都返回 `not_found`（两个编号不同，只对照错误码），同项目的正例能读到；`--ignore` 时期限（1 分钟）过后最多再等 30 秒，任务显示"等你安排"、收件箱多一条"没人来领"；最后撤销后它的下一次调用返回 401

### Requirement: 脚本扮演的常驻 bot
演示环境 SHALL 提供 `bun run demo bot <角色标识> --credential-file <路径> (--listen <端口> [--expect-auth-file <路径>] [--ignore] | --once) [--demo-home <路径>]`：用 MCP 的 Streamable HTTP 客户端连演示中枢的网络入口。每次被叫醒时分页取全自己的任务列表，只处理指派给自己或自己是有效持有人的任务（列表里项目内未指派的任务不碰），逐张领取、读任务、按约定交结果单，遇到试单主任务按固定模板做四步。`--listen` 在本机端口收地址方式的通知；给了 `--expect-auth-file` 时只接受 `Authorization` 等于 `Bearer ` 加该文件内容的请求，其余回 401。`--once` 做一遍就退出（登记成命令方式时，命令里写全脚本绝对路径、演示目录和凭据文件绝对路径）；`--ignore` 收到通知什么也不做。演示目录优先用非空的 `--demo-home`，否则取 `RAINDOWN_DEMO_HOME`；两者都没有就拒绝，两种写法都拒绝默认数据目录。它只读演示目录和给它的文件，凭据不出现在命令行参数里；凭据文件和鉴权文件也不能在默认数据目录里，路径无法确认时不读。它不是产品代码。

#### Scenario: 拒绝默认数据目录
- **WHEN** 不指定演示目录、或演示目录指向默认数据目录时执行 `bun run demo bot`
- **THEN** 拒绝运行，提示使用演示目录

#### Scenario: 不碰没指派的任务
- **WHEN** 项目里有一张没指派的待领任务和一张指给它的任务，bot 被叫醒一次
- **THEN** 它只领了指给它的那张；没指派的仍待领

#### Scenario: 就绪信号
- **WHEN** 以 `--listen <端口>` 启动 bot
- **THEN** 端口开始监听之后才打印一行固定的就绪文字；在这之前不打印

#### Scenario: 鉴权不对的通知
- **WHEN** bot 以 `--listen` 和 `--expect-auth-file` 运行，收到一个 `Authorization` 错误的请求，再收到一个正确的
- **THEN** 第一个回 401、什么也不做；第二个回 200 并开始处理

### Requirement: 演示靶子与观察用的角色
`bun run demo init` SHALL 另外建：内部数据源 `demo-site`（每 1 分钟探测本机演示靶子的 `/healthz`）、外部数据源 `demo-feed`（写入者 `feed-reader`）、角色 `triage-bot`（`data_query`、`task_propose`，规则"`demo-site` 连续失败 3 次 → 分诊"）、`reviewer`（规则"交付约定 `general` → 审查"）、`feed-reader`（建角色时定为能读外部内容，`data_put`、`data_query`）、普通执行者 `aa`，各角色的凭据和 `demo-feed` 的一把接入密钥（路径写进 `state/demo-roles.env`，不含明文），以及约定 `triage.yaml`、`review.yaml` 和带中枢取证（指向 `demo-site`）的 `demo-fix.yaml`。`bun run demo target` 在演示端口加一的本机端口启动靶子，`bun run demo target ok|fail` 切换它回 200 还是 503；靶子只读写演示目录，拒绝默认数据目录。`bun run demo env` 输出靶子地址和 `demo-feed` 的推送命令示例，不含任何密钥明文。演示 bot 能按编号领一张指定任务（`--task <编号>`），处理只读任务和 `general`、`demo-fix` 约定。

#### Scenario: 当场演示一次故障
- **WHEN** 演示环境启动、靶子在跑，执行 `bun run demo target fail`，等 3 分钟
- **THEN** 看板出现一张由 triage-bot 的规则自动开出、标"只读"的分诊任务；再等 3 分钟没有第二张，任务页没有新增观察，数据源页多了失败采样；执行 `bun run demo target ok` 后连续 3 次计划探测成功，任务页多一条"恢复"

#### Scenario: 靶子拒绝默认数据目录
- **WHEN** 以 `RAINDOWN_DEMO_HOME=~/raindown-home` 执行 `bun run demo target` 与 `bun run demo target fail`
- **THEN** 都以退出码 2 结束，该目录没有任何变化（沿用"拒绝默认数据目录"的判断）

#### Scenario: 当场演示自动检查没通过
- **WHEN** 靶子处于 fail，使用者建一张约定为 `demo-fix`、指给 aa 的任务，用 `bun run demo bot aa --credential-file=<aa 的凭据文件> --once --task <编号>` 让演示 bot 扮演 aa 交结果单并写"已恢复"
- **THEN** 任务页写"自动检查结果没通过"；不勾确认签收被拒，勾上确认（带页面所见的第几次与状态）签收成功；另一张同样的任务在 `bun run demo target ok` 后点"再查一次"变为通过，普通签收成功

### Requirement: 知识的当场演示
`bun run demo init` SHALL 在演示目录里多写：一条全局规范 `norms/report-how-verified`（v1，需要人核对）、`ws/demo` 的项目说明 `internal/demo-project`、技能 `skills/hello`（带一个有可执行位、执行时会在演示目录写标记文件的脚本）、能读外部内容并有 `kb_research` 的角色 `researcher`、只有 `kb_propose` 的整理员 `librarian` 与它的每周规则，并给 `aa` 加 `kb_propose` 与 `ws/global`（提全局规范要能进 `ws/global`）；凭据路径写进演示的角色环境文件。脚本 bot 加三个开关：扮演 `aa` 时提一份规范差异（`--propose-norm`），扮演 `researcher` 时写一条外部调研（`--research`），以所扮演的角色读一条知识并原样打印（`--get <标识>`），都交写死的演示文字。技能脚本的标记文件固定在 `$RAINDOWN_DEMO_HOME/state/skill-ran`。`docs/demo.md` SHALL 有"知识"一节，逐条可照做并写明预期：批准新规范后新任务带新版本、旧任务仍是旧版本；角色与降级身份批不了；外部调研写入后默认查不到、普通角色查与不存在相同（同一次请求里比较）；经验通过领取接口核对，换凭据后还在、换项目没有；巡检各类各有一个最小样例；带脚本的技能走完全部路径后标记文件不存在；真正零问题的一天与只有旧问题的一天收件箱都没有知识提醒；结束时前台进程已退出、端口已释放。所有命令指向演示目录，不碰真实数据目录。 这三个模式可单独使用；已有 --once 模式按任务列出实际领取响应的经验段。

#### Scenario: 照知识一节做一遍
- **WHEN** 在新建的演示目录里照"知识"一节逐条操作
- **THEN** 每一步看到的结果与文档写的一致；结束时演示目录里没有 `state/skill-ran` 标记文件

### Requirement: 成效的演示
演示环境 SHALL 能演示成效：`docs/demo.md` 写明怎样从网页给一条决策写度量、第二天早上看到定下、到期看到结论；以及怎样载入端到端测试留下的数据目录（只在临时目录里），用真实时钟启动中枢，看三种结论、补判和证据不足，并从分诊任务一路点到成效页。演示不调用模型，不读写默认数据目录。

#### Scenario: 载入端到端留下的数据目录
- **WHEN** 按 `docs/demo.md` 用一个临时目录跑完成效端到端并保留数据目录，再按文档启动中枢
- **THEN** demo 项目页顶部看得到已判的三种结论，点进去看得到逐天计数与缺什么；没有新的判定产生
