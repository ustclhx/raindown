## ADDED Requirements

### Requirement: 叫醒方式写在角色文件里
角色文件 SHALL 支持可选的 `wake`：`url`（调用一个地址）与 `command`（执行一条本机命令）恰好一个，另有 `pickup_minutes`（1–1440 的整数，缺省 15）；`url` 可另带 `authorization`，只能是 `secret://<路径>` 引用，且带它时地址 MUST 是 `https:` 或主机为数字回环地址（`127.0.0.0/8`、`[::1]`），`localhost` 等主机名不算回环。`command` 1–16 项，每项 1–512 字节、不含 NUL 和换行，合计不超过 4096 字节，第一项是绝对路径。写入前 MUST 按渲染后的完整文件校验不超过 16 KiB，超过就拒绝、文件和提交不变。改其他字段时 `wake` MUST 原样保留。

#### Scenario: 鉴权写成明文
- **WHEN** 使用者执行 `raindown role edit aa --wake-url https://bot.example/hook --wake-auth <一段明文>`
- **THEN** 返回 `invalid_role`，指出 `authorization` 只接受 `secret://` 引用；说明里没有这段明文；文件不变

#### Scenario: 带鉴权的回环例外
- **WHEN** 分别登记 `http://bot.example/hook`、`http://localhost:8787/hook`、`http://LOCALHOST.:8787/hook`、`http://127.0.0.2:8787/hook`、`http://[::1]:8787/hook`，都加 `--wake-auth secret://bots/hook`
- **THEN** 前三个 `invalid_role`（带鉴权时须 https 或数字回环地址）；后两个合法

#### Scenario: 地址或命令里带密钥
- **WHEN** 使用者经命令行、网页分别把查询参数里含 GitHub 令牌格式字符串（测试运行时拼出）的地址写进 `wake.url`；另把同样的字符串作为一项命令参数
- **THEN** 都返回 `invalid_role`，说明写明改用 `authorization` 引用或让可信脚本从安全位置读取，不含这段字符串；`config/` 没有新提交；正向对照：去掉这段后能写入

#### Scenario: 写完读不回
- **WHEN** 一个有 64 个项目的角色，再登记一条按单项上限能通过、但渲染后整份文件超过 16 KiB 的命令
- **THEN** 返回 `invalid_role`，指出命令太长；文件和 `config/` 提交都不变；正向对照：16 项合计 4096 字节的命令能写入并读回

#### Scenario: 相对路径的命令
- **WHEN** 使用者执行 `raindown role edit aa --wake-command poke-bot`
- **THEN** 返回 `invalid_role`，指出第一项必须是绝对路径，文件不变

#### Scenario: 两个都写
- **WHEN** 手改角色文件，`wake` 里同时写了 `url` 和 `command`
- **THEN** 这个角色不生效，凭据之后的调用返回 403 `role_unavailable`，`raindown doctor` 指出该字段

### Requirement: 叫醒方式的编辑
命令行、接口和网页 SHALL 经同一个编辑函数修改 `wake`：没提供任何叫醒项时保持原值；显式选"自己来"才清除；只给 `pickup_minutes` 时保留原目标（原来没有叫醒方式时返回 `wake_not_configured`）；给了地址或命令时整体替换目标；给地址时 MUST 同时明确 `--wake-auth <引用>` 或 `--wake-no-auth` 之一，地址变了绝不沿用旧的 `authorization`；孤立或混用的参数是用法错误。网页表单 MUST 不预填、不用隐藏字段带回旧地址或旧命令，只提交所选方式明确填写的内容。命令参数 MUST 原样写入文件并原样交给进程。

#### Scenario: 只改时长
- **WHEN** 角色已登记地址和鉴权引用，使用者执行 `raindown role edit aa --pickup-minutes 5`
- **THEN** 地址和鉴权引用不变，时长变成 5

#### Scenario: 换地址不带鉴权说明
- **WHEN** 角色已登记带鉴权的地址，使用者执行 `raindown role edit aa --wake-url https://other.example/hook`
- **THEN** 用法错误，退出码 2，文件不变；加上 `--wake-no-auth` 后写入，文件里没有 `authorization`

#### Scenario: 孤立参数
- **WHEN** 分别执行带 `--wake-arg x` 但没有 `--wake-command`、带 `--wake-auth` 但没有 `--wake-url`、同时带 `--wake-url` 和 `--wake-self` 的编辑
- **THEN** 都是用法错误，文件不变

#### Scenario: 参数原样
- **WHEN** 登记 `--wake-command /tmp/x/poke.sh --wake-arg --mode=a --wake-arg 'two words' --wake-arg "it's"`，再试一次叫醒，测试脚本把收到的参数写进临时文件
- **THEN** 文件里的 `command` 与收到的参数都是这四项，逐字相同

#### Scenario: 旧网页提交
- **WHEN** 使用者在一个页面打开角色编辑表单，在另一个页面把叫醒命令改成 B，再回到第一个页面只改显示名提交
- **THEN** 叫醒命令仍是 B

#### Scenario: 角色自己改叫醒方式
- **WHEN** 用角色凭据请求角色编辑接口，想改自己的 `wake.command`
- **THEN** 返回 403 `forbidden`，角色文件不变

### Requirement: 叫醒设置只给本人看
叫醒设置（地址、命令、鉴权引用）和最近记录 SHALL 只出现在本人专用的响应里。角色的会话绑定视图、任务历史、工具输出 MUST 不含它们。

#### Scenario: 角色看不到
- **WHEN** 角色登记了带鉴权引用的地址并被叫醒过一次，用它的凭据经网络入口调 `task_list`、`task_show`，并请求会话绑定
- **THEN** 这些响应里都没有地址、引用、命令和最近记录；正向对照：`raindown role show aa` 能看到

### Requirement: 入队时记下叫醒计划
任务进入待领（交付任务新建、使用者重试、放回待领）时，中枢 SHALL 在这条入队事件上记下 `wake_plan{ role, pickup_minutes }`，当且仅当：任务有指派（放回待领时是原合同指派）；该角色此刻文件合法且登记了 `wake`；这条事件的写入者是使用者本人；不是试单的对照任务。`pickup_minutes` 取当时文件里的值。调用方不能提供这个字段。之后改角色文件、删角色、撤凭据、移出项目，不改变已经记下的计划。

#### Scenario: 指派给收通知的角色
- **WHEN** 项目 `ws/demo` 有收通知的角色 aa、bb，使用者建一张指给 aa 的任务
- **THEN** 这条 `task.created` 带 `wake_plan`，角色为 aa、分钟数为 aa 当时的值；aa 收到一次通知，bb 没有

#### Scenario: 没指派的任务
- **WHEN** 同样的项目，使用者建一张没指派的任务
- **THEN** 事件不带 `wake_plan`；aa、bb 都没收到通知；aa 自己来领照常成功

#### Scenario: 角色建的任务
- **WHEN** 开了建任务能力的收通知角色 aa 建一张指给收通知角色 bb 的任务，再建一张指给自己的任务
- **THEN** 两条事件都不带 `wake_plan`，没有任何通知；bb 自己来时能看到并领取第一张

#### Scenario: 改了叫醒方式
- **WHEN** 角色 cc 是自己来，使用者建一张指给 cc 的任务；之后把 cc 改成收通知，再建一张指给 cc 的任务
- **THEN** 第一张不叫醒、不计时；第二张带 `wake_plan`，cc 收到一次通知

### Requirement: 什么算有活
中枢 SHALL 在账本事务提交之后决定叫醒：带 `wake_plan` 的入队事件叫醒 `wake_plan.role`；使用者转给某个角色叫醒新领取的角色；回答来自使用者本人的提问被回答、使用者退回结果单，叫醒有效领取的持有角色（不是原合同指派）。后三种按当时的角色文件判断它是否登记了 `wake`、是否看得见任务。重建投影 MUST 不触发任何叫醒。判定集中在 `wakeTargets` 一个纯函数里。

#### Scenario: 原指派与现持有人不同
- **WHEN** 任务原指派给 aa，使用者转给 bb（都收通知）；bb 提问，使用者回答；bb 交结果，使用者退回
- **THEN** 转手、回答、退回各叫醒 bb 一次，aa 一次都没有

#### Scenario: 重建不发送
- **WHEN** 跑完一组有叫醒的场景后重建投影
- **THEN** 重建前后的发送次数相同

### Requirement: 通知里只有有活和角色标识
地址方式 SHALL 发 `POST`，应用设置的请求头只有 `Content-Type: application/json`、`User-Agent: raindown/<版本>`，以及登记了 `authorization` 时的 `Authorization: Bearer <密钥值>`；运行时自动加的传输头只能在一张允许名单内；请求体恰好是 `{"type":"raindown.wake","version":1,"role":"<角色标识>"}`。命令方式 SHALL 只执行登记的命令，不追加参数、标准输入为空、不设任何 Raindown 变量。通知 MUST 不含任务编号、目标、上下文、项目名、交付约定、知识、Raindown 凭据、中枢地址、使用者信息和事件类型。

#### Scenario: 地址收到的请求
- **WHEN** 任务目标、项目显示名、知识正文、角色凭据里都带一个随机标记串（正向对照：先断言标记确实在任务目标里），建一张指给收通知角色的任务，测试收下地址方式的请求
- **THEN** 实际目的地址是登记的地址；应用设置的请求头及其值、请求体字节只等于上面规定的内容；其余请求头都在允许名单内；标记串不出现在任何一处

#### Scenario: 命令收到的东西
- **WHEN** 同样的数据，角色登记的是一条把参数、环境变量、标准输入写进临时文件的测试命令
- **THEN** 参数与登记的一致，环境变量名只在白名单内（`PATH` 等白名单变量的值与中枢的相同），标准输入为空；标记串不出现

### Requirement: 地址方式的发送
地址方式 SHALL 用同一个解析后的地址对象判断和发送；在 Bun 与 Node 下都明确直连，不受进程级代理和代理环境变量影响；MUST 不跟随跳转（记 `redirect_refused`）；拿到状态码就取消响应体，不读内容、不记录响应头；连接加等响应头总超时 10 秒（记 `timeout`），连接失败记 `unreachable`；2xx 为成功，其余记 `http_<码>`；不重试。最近记录和日志只写结果码、用时和触发，不写异常、请求、响应的任何内容。

#### Scenario: 有代理也直连
- **WHEN** 中枢进程设了 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 指向测试代理，并在 Node 下打开了进程级代理，角色登记了带鉴权的回环地址
- **THEN** 接收端收到请求，测试代理没有收到任何连接

#### Scenario: 地址跳转
- **WHEN** 登记的地址（带鉴权）回 307 指向另一个本机端口
- **THEN** 另一个端口收不到任何请求，结果记为 `redirect_refused`

#### Scenario: 回了头不结束
- **WHEN** 登记的地址回 200 的响应头后一直发送响应体（或发一个超大响应体）
- **THEN** 这次立即记为成功，响应体被取消；同一角色的下一次通知照常发出

#### Scenario: 地址不响应
- **WHEN** 登记的地址接受连接但一直不回响应头
- **THEN** 10 秒后记为 `timeout`；下一次通知照常发出

#### Scenario: 响应里有标记
- **WHEN** 登记的地址回 500，响应头和响应体里都有一个随机标记串
- **THEN** 标记串不出现在最近记录、角色页、命令行输出和日志里

### Requirement: 地址方式的鉴权
登记了 `authorization` 时，中枢 SHALL 在每次发送前从密钥服务的内存里取值，只放进 `Authorization: Bearer <值>`。取不到、为空或含不合法的请求头字符时 MUST 不发请求，结果记为 `secret_missing`。值 MUST 不出现在最近记录、试一次叫醒的返回、日志和任何错误说明里——靠不写进去，不靠遮蔽。

#### Scenario: 带鉴权的地址
- **WHEN** 密钥库里 `bots/hook` 的值是一个 6 字符的随机标记串（短于遮蔽名单的下限），角色登记了回环地址加 `authorization: secret://bots/hook`，建一张指给它的任务
- **THEN** 接收端收到的 `Authorization` 头等于 `Bearer ` 加这个标记串；最近记录、`raindown role show`、试一次叫醒的返回、网页、中枢日志里都找不到它

#### Scenario: 密钥不存在
- **WHEN** 引用的密钥路径不在密钥库里，建一张指给它的任务
- **THEN** 接收端没有收到任何请求，结果记为 `secret_missing`；之后写入这个路径，等密钥服务报告重新加载成功，再建一张任务，接收端收到请求，中间没有重启中枢

### Requirement: 叫醒引用的密钥诊断
中枢 SHALL 在查询时用当前合法角色文件里的 `wake.authorization`（只看这个字段）对照密钥服务内存里的路径，计算缺失的引用；`raindown hub status`、角色页和 `raindown doctor` 都报告。`raindown doctor` MUST 区分中枢没运行（未知）、密钥库未初始化、缺少路径、解密失败（沿用上次成功的值）四种情况。命令参数里像引用的文字不当成引用。

#### Scenario: 引用的变化
- **WHEN** 依次：没有引用；登记一个不存在的引用；写入这个密钥；换一个值；删掉引用；让密钥库解密失败
- **THEN** 每一步之后（等到可观察的刷新完成）缺失清单分别为：空、含该路径、空、空、空；解密失败时报告错误并沿用上次成功的值

#### Scenario: 中枢没运行
- **WHEN** 中枢没运行时执行 `raindown doctor`
- **THEN** 叫醒密钥一项报告"未知：中枢没有运行"，不报缺失

### Requirement: 命令方式的保护
命令方式 SHALL 不经外壳执行；环境变量只给 `PATH`、`HOME`、`USER`、`LOGNAME`、`LANG`、`LC_ALL`、`TMPDIR`；工作目录是使用者主目录；标准输入为空，标准输出与标准错误读出后丢弃；子进程在自己的进程组里，30 秒没结束对整组 SIGTERM、2 秒后 SIGKILL，记 `timeout`；结束后组内仍有进程就整组 SIGKILL。结果记为成功、`exit_<码>`、`signal_<名>`、`timeout` 或 `spawn_failed`。

#### Scenario: 命令卡住
- **WHEN** 登记的命令起一个忽略 SIGTERM 的子进程后一直睡
- **THEN** 约 32 秒后整组被结束，记为 `timeout`；子进程也不在了

#### Scenario: 组长先退出
- **WHEN** 登记的命令起一个后台子进程（不脱离进程组）后立即以 0 退出
- **THEN** 结果记为成功；组内剩余的子进程被结束

#### Scenario: 中枢的环境不外传
- **WHEN** 中枢进程环境里有 `RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE` 和代理变量，叫醒命令把自己的环境写进临时文件
- **THEN** 文件里没有这几个变量；`PATH` 与中枢的相同

### Requirement: 同一角色同一时间只发一条
每个角色 SHALL 有一个同步占位：没有在途时占位并取走当时整个待发集合，发送结束时同步检查待发集合，非空就开始下一轮，空就释放。每一轮开始前逐个重核触发：入队触发要求任务仍待领且是同一次入队，持有触发要求该角色仍是有效持有人且看得见任务；全部失效就跳过（记 `skipped`）。不同角色互不等待。发送 MUST 不阻塞账本写入，异常只记结果码。

#### Scenario: 发送期间来了新任务
- **WHEN** 登记的命令由测试控制何时结束；第一轮进行中建一张指给它的任务；第一轮结束、补发开始后又建一张；补发结束的同时再建一张
- **THEN** 同一时间最多一个命令在运行；最后一张任务也被通知到；任务都正常入账

#### Scenario: 补发前任务已被领走
- **WHEN** 第一轮进行中建一张指给它的任务，第一轮结束前使用者自己领走了这张任务
- **THEN** 补发这一轮记为 `skipped`，没有运行命令

#### Scenario: 不同角色并发
- **WHEN** 两个角色的命令都由测试控制结束，分别建一张指给它们的任务
- **THEN** 两条命令同时在运行

### Requirement: 中枢停止时回收叫醒
中枢停止时 SHALL 依次：停止订阅、不再取新的待发；丢弃待发；取消在途的地址请求；对在途命令整组 SIGTERM，2 秒内没结束就整组 SIGKILL 并核实；然后才关闭账本。停止后不再发送任何通知。

#### Scenario: 停止时有命令在跑
- **WHEN** 一条忽略 SIGTERM 的叫醒命令运行中、另有一条待发，使用者停止中枢
- **THEN** 那条命令的整组进程被结束；待发的那条没有发出；中枢正常退出

### Requirement: 最近的叫醒记录
中枢 SHALL 在内存里为每个角色保留最近 20 次叫醒：开始时间、用时、方式、结果码、触发它的事件类型与任务编号（最多 10 个，超出记数量）。记录只给使用者本人看，不进账本，中枢重启后清空。

#### Scenario: 第 21 次
- **WHEN** 一个角色被叫醒 21 次，其中第 2 次地址回 500
- **THEN** `raindown role show aa` 列出最近 20 条，第 1 次已不在，第 2 次结果为 `http_500`；重启中枢后列表为空

### Requirement: 试一次叫醒
使用者 SHALL 能用 `raindown role wake <标识>` 或角色页"试一次叫醒"按当前角色文件立即发一次，等它结束后只返回方式、结果码、用时和一句本机排查提示，MUST 不返回命令的任何输出或对方的响应。它与自动发送共用同一个占位：有在途时返回 409 `wake_busy`；试发进行中来的真任务在试发结束后补发。没有登记 `wake` 返回 409 `wake_not_configured`。只给使用者本人；网页的按钮也经过写表单的同源检查。

#### Scenario: 试一次
- **WHEN** 角色登记了一条退出码为 3、往标准错误写一行标记串的命令，使用者执行 `raindown role wake aa`
- **THEN** 输出方式为命令、结果 `exit_3`、用时和"请在本机终端直接运行这条命令查看输出"；输出里没有标记串；最近记录多一条，触发写"试一次"

#### Scenario: 试发时来了真任务
- **WHEN** 试发的命令由测试控制结束；试发进行中建一张指给它的任务；另一边又执行一次 `raindown role wake aa`
- **THEN** 第二次试发返回 `wake_busy`；第一次试发结束后补发一次

#### Scenario: 自己来的角色
- **WHEN** 对没有登记 `wake` 的角色执行 `raindown role wake aa`
- **THEN** 返回 `wake_not_configured`，退出码 1

### Requirement: 通知不影响裁决
叫醒 SHALL 只在账本事务提交之后开始；发送的任何结果 MUST 不改变任务状态、领取、结果单和签收。账本里没有通知记录。

#### Scenario: 地址一直失败
- **WHEN** 收通知角色的地址一直返回 500，使用者建一张指给它的任务，角色随后自己连上来领
- **THEN** 领取成功；任务事件与地址正常时逐条相同（除时间与编号）
