## ADDED Requirements

### Requirement: 叫醒方式写在角色文件里
角色文件 SHALL 支持可选的 `wake`：`url`（调用一个地址）与 `command`（执行一条本机命令）恰好一个，另有 `pickup_minutes`（1–1440，缺省 15）；`url` 可另带 `authorization`（只能是 `secret://<路径>` 引用）。不写 `wake` 表示角色自己来。`url` 必须是 `http:` 或 `https:`、不超过 2048 字符、不带用户名密码和片段；`command` 1–16 项，每项 1–1024 字符、不含 NUL 和换行，第一项是绝对路径。叫醒方式只有使用者本人能改（网页角色页、`raindown role add|edit` 的 `--wake-url`、`--wake-command`、`--wake-arg`、`--wake-self`、`--pickup-minutes`、手改文件）；角色凭据调不到任何改它的接口。每次决定叫醒和每次超时检查都现读角色文件。`wake` 是保留的子命令名，不能作角色标识。

#### Scenario: 鉴权写成明文
- **WHEN** 使用者执行 `raindown role edit helper --wake-url https://bot.example/hook --wake-auth <一段明文>`
- **THEN** 返回 `invalid_role`，指出 `authorization` 只接受 `secret://` 引用；说明里没有这段明文；文件不变

#### Scenario: 带鉴权的明文地址
- **WHEN** 登记 `url: http://bot.example/hook` 加 `authorization: secret://bots/hook`；另登记 `url: http://127.0.0.1:8787/hook` 加同一引用
- **THEN** 前者 `invalid_role`，指出带鉴权时地址必须是 https；后者合法

#### Scenario: 地址里带密钥
- **WHEN** 使用者经命令行、网页分别把一个查询参数里含 GitHub 令牌格式字符串（测试运行时拼出）的地址写进 `wake.url`；另把同样的字符串作为 `wake.command` 的一项参数
- **THEN** 都返回 `invalid_role`，说明写明改用 `authorization` 引用或放进自己的脚本，不含这段字符串；`config/` 没有新提交；正向对照：同一地址去掉这段后能写入

#### Scenario: 登记一个地址
- **WHEN** 使用者执行 `raindown role edit helper --wake-url http://127.0.0.1:8787/raindown --pickup-minutes 5`
- **THEN** 角色文件里有 `wake.url` 与 `wake.pickup_minutes: 5`；`config/` 多一个提交；下一张对它开放的任务按新地址通知

#### Scenario: 两个都写
- **WHEN** 手改角色文件，`wake` 里同时写了 `url` 和 `command`
- **THEN** 这个角色不生效，凭据之后的调用返回 403 `role_unavailable`，`raindown doctor` 指出该字段

#### Scenario: 相对路径的命令
- **WHEN** 使用者执行 `raindown role edit helper --wake-command poke-bot`
- **THEN** 返回 `invalid_role`，指出命令第一项必须是绝对路径，文件不变

#### Scenario: 角色自己改叫醒方式
- **WHEN** 用角色凭据请求角色编辑接口，想把自己的 `wake.command` 改掉
- **THEN** 返回 403 `forbidden`，角色文件不变

### Requirement: 什么算有活
中枢 SHALL 在账本事务提交之后，只叫醒任务指向的那个登记了 `wake`、此刻看得见这张交付任务的角色；写这条事件的角色自己不被叫醒：任务进入待领（新建、重试回到待领、放回待领）时，只有 `assignee` 是收通知的角色才叫醒它，没指定 `assignee` 的任务不叫醒任何人（试单主任务叫醒它指给的角色，诱饵不叫醒任何人）；转给某个角色叫醒目标角色；提问被回答、结果单被退回叫醒有效领取的持有角色。其他事件不叫醒。判定 MUST 集中在 `wakeTargets` 与 `queuedWakeRoles` 两个纯函数里，叫醒发送和没人来领的检查都只调它们。

#### Scenario: 没指定的任务
- **WHEN** 项目 `ws/demo` 有两个收通知的角色 a、b，使用者在 `ws/demo` 建一张没指定 `assignee` 的交付任务
- **THEN** a、b 都没收到通知；任务待领，a 或 b 自己来领照常成功；正向对照：同样的数据把任务指给 a，a 收到一次通知、b 没有

#### Scenario: 自己建的任务
- **WHEN** 开了建任务能力的收通知角色 a 建一张指给自己的任务，再建一张指给收通知角色 b 的任务
- **THEN** 第一张不叫醒任何人；第二张叫醒 b 一次

#### Scenario: 结果单被退回
- **WHEN** 使用者退回角色 a 交的结果单
- **THEN** a 收到一次通知；同项目其他角色不收到

### Requirement: 通知里只有有活和角色标识
地址方式 SHALL 发 `POST`，请求头只有 `Content-Type: application/json`、`User-Agent: raindown/<版本>`，以及登记了 `authorization` 时的 `Authorization: Bearer <密钥值>`，请求体恰好是 `{"type":"raindown.wake","version":1,"role":"<角色标识>"}`。命令方式 SHALL 只执行登记的命令，不追加参数、标准输入为空、不设任何 Raindown 变量。通知 MUST 不含任务编号、目标、上下文、项目名、交付约定、知识、Raindown 凭据、中枢地址、使用者信息和事件类型。

#### Scenario: 地址收到的请求
- **WHEN** 任务目标、项目显示名、知识正文、角色凭据里都带一个随机标记串，建一张指给收通知角色的任务，测试收下地址方式的完整请求
- **THEN** 方法、全部请求头和请求体字节只等于上面规定的内容；标记串不出现在任何一处

#### Scenario: 命令收到的东西
- **WHEN** 同样的数据，角色登记的是一条把参数、环境变量名、标准输入写进临时文件的测试命令
- **THEN** 参数与登记的完全一致，环境变量名只在白名单内，标准输入为空；标记串不出现

### Requirement: 地址方式的保护
地址方式 SHALL 只发给登记的地址，不带任何凭据；MUST 不跟随跳转（3xx 记为 `redirect_refused`）；MUST 不解析、不记录、不转交响应内容（最多读 64 KiB 后丢弃）；总超时 10 秒；2xx 为成功；不重试；不经代理（Node 下 Telegram 通道打开的进程级代理除外，文档写明）。

#### Scenario: 地址跳转
- **WHEN** 登记的地址回 302 指向另一个本机端口
- **THEN** 另一个端口收不到任何请求，这次结果记为 `redirect_refused`

#### Scenario: 地址不响应
- **WHEN** 登记的地址接受连接但一直不回
- **THEN** 10 秒后这次结果记为 `timeout`；同一角色之后的通知照常发出

#### Scenario: 响应里有指令
- **WHEN** 登记的地址回 200，响应体是一段要求中枢做事的文字
- **THEN** 这段文字不出现在最近记录、角色页、命令行输出和日志里；任务状态不变

### Requirement: 地址方式的鉴权
登记了 `authorization` 时，中枢 SHALL 在每次发送时经中枢已有的 `secret://` 运行时解析取值，只放进 `Authorization: Bearer <值>`；值只在内存。引用解析不出来时 MUST 不发请求，结果记为 `secret_missing`，`raindown hub status`、`raindown doctor` 和角色页指出缺少的路径。值 MUST 不出现在最近记录、试一次叫醒的返回、日志和任何错误说明里。中枢启动后新写进密钥库的值，在密钥服务重新解密之后的下一次叫醒即可用，不用重启。

#### Scenario: 带鉴权的地址
- **WHEN** 密钥库里 `bots/hook` 的值是一个随机标记串，角色登记了回环地址加 `authorization: secret://bots/hook`，建一张指给它的任务
- **THEN** 接收端收到的 `Authorization` 头等于 `Bearer ` 加这个标记串；最近记录、`raindown role show`、试一次叫醒的返回、中枢日志里都找不到这个标记串

#### Scenario: 密钥不存在
- **WHEN** 引用的密钥路径不在密钥库里，建一张指给它的任务
- **THEN** 接收端没有收到任何请求；这次结果记为 `secret_missing`；`raindown doctor` 指出这个路径；之后 `raindown secrets set` 写入这个路径，再建一张任务，接收端收到请求，中间没有重启中枢

#### Scenario: 带鉴权的地址跳转
- **WHEN** 登记的回环地址带 `authorization`，回 307 指向另一个本机端口
- **THEN** 另一个端口收不到任何请求，结果记为 `redirect_refused`

### Requirement: 命令方式的保护
命令方式 SHALL 不经外壳执行；环境变量只给 `PATH`、`HOME`、`USER`、`LOGNAME`、`LANG`、`LC_ALL`、`TMPDIR`；工作目录是使用者主目录；标准输入为空，标准输出与标准错误读出后丢弃；子进程在自己的进程组里，30 秒没结束对整组先 SIGTERM、2 秒后 SIGKILL，记为 `timeout`；中枢停止时结束还在运行的叫醒命令。结果记为成功、`exit_<码>`、`signal_<名>`、`timeout` 或 `spawn_failed`。

#### Scenario: 命令卡住
- **WHEN** 登记的命令起一个子进程后一直睡
- **THEN** 30 秒后整组被结束，记为 `timeout`；子进程也不在了

#### Scenario: 中枢的环境不外传
- **WHEN** 中枢进程环境里有 `RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE` 和代理变量，叫醒命令把自己的环境写进临时文件
- **THEN** 文件里没有这几个变量

### Requirement: 同一角色同一时间只发一条
某个角色有一次叫醒在进行时，新的触发 SHALL 只记下"还要再发一次"，当前这次结束后再发一条；期间无论来多少次触发，只补一条。叫醒的发送 MUST 不阻塞账本写入，发送中的异常只记日志。

#### Scenario: 一次建十张
- **WHEN** 登记的命令每次运行 2 秒，使用者在 1 秒内建十张指给这个角色的任务
- **THEN** 这个命令一共运行两次，同一时间最多一个在运行；十张任务都正常入账

### Requirement: 最近的叫醒记录
中枢 SHALL 在内存里为每个角色保留最近 20 次叫醒：开始时间、用时、方式、结果、触发它的事件类型与任务编号（最多 10 个）。记录只给使用者本人看（角色页、`raindown role show`、试单结果），不进账本，中枢重启后清空。

#### Scenario: 看最近记录
- **WHEN** 一个收通知角色被叫醒三次，其中一次地址回 500
- **THEN** `raindown role show <标识>` 列出三条，一条结果为 `http_500`；用角色凭据读不到这些记录

### Requirement: 试一次叫醒
使用者 SHALL 能用 `raindown role wake <标识>` 或角色页"试一次叫醒"按当前的角色文件立即发一次，等它结束后返回方式、结果和用时；命令方式另带标准错误的前 2 KB（遮蔽后）。没有登记 `wake` 返回 409 `wake_not_configured`；这个角色正有叫醒在进行时返回 409 `wake_busy`。只给使用者本人。

#### Scenario: 试一次
- **WHEN** 角色登记了一条退出码为 3、往标准错误写一行字的命令，使用者执行 `raindown role wake helper`
- **THEN** 输出结果 `exit_3` 和这一行字；最近记录多一条，触发写"试一次"

#### Scenario: 自己来的角色
- **WHEN** 对没有登记 `wake` 的角色执行 `raindown role wake helper`
- **THEN** 返回 `wake_not_configured`，退出码 1

### Requirement: 通知不影响裁决
叫醒 SHALL 只在账本事务提交之后开始；发送成功、失败、超时或对方来不来，MUST 不改变任何任务状态、领取、结果单和签收。账本里没有任何通知记录，重放账本不需要通知信息。

#### Scenario: 地址一直失败
- **WHEN** 收通知角色的地址一直返回 500，使用者建一张指给它的任务，角色随后自己连上来领
- **THEN** 领取成功；任务事件与地址正常时逐条相同（除时间与编号）

#### Scenario: 重放与通知无关
- **WHEN** 跑完一组有叫醒的场景后，用同一账本重建投影
- **THEN** 重建结果与运行中的投影相同，过程中没有发出任何叫醒
