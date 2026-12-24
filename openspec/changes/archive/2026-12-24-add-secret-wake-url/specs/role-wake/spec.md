## ADDED Requirements

### Requirement: 整条网址当钥匙存
`url` 是 `secret://<路径>` 时，中枢 SHALL 在每次发送前从密钥服务的内存里取出整条网址，按明文地址同一套格式规则解析（`http:`/`https:`、不超过 2048 字符、不带用户名密码与片段），且 MUST 是 `https:` 或数字回环地址；不做疑似密钥拒绝。取不到、为空或不合格时 MUST 不发请求，结果记为 `secret_missing`。试一次叫醒的提示 MUST 分清是网址还是鉴权密钥出了问题。网址的值 MUST NOT 出现在角色文件、`config/` 的提交、任何接口返回、网页、最近记录、账本、日志、`raindown doctor`、`raindown hub status` 和错误说明里——靠不写进去，不靠遮蔽。通知内容与明文地址时相同。

#### Scenario: 送达
- **WHEN** 密钥库里 `bots/demo` 的值是本地接收端的一条网址，角色 aa 登记 `secret://bots/demo`，建一张指给它的任务；再另带 `authorization: secret://bots/hook` 建一张
- **THEN** 接收端在这条网址上各收到一次，请求体与明文地址时逐字节相同；第一次没有 `Authorization`，第二次的 `Authorization` 是 `bots/hook` 的值

#### Scenario: 网址不能用
- **WHEN** `bots/demo` 的值依次是：没有、空、不是网址、`http://bot.example/…`、`http://localhost…`、带用户名密码、带 `#`、超过 2048 字符；最后换成合格的网址、`bots/hook` 没有值
- **THEN** 全都零请求、结果 `secret_missing`；前面各次的提示说的是网址，最后一次说的是鉴权密钥；提示和返回里没有值

#### Scenario: 搜不到网址
- **WHEN** 网址里带一段随机标记，依次让接收端回 200、回 500、要求跳转、连不上，再换成不合格的值，每次都建一张任务并试一次叫醒
- **THEN** 数据目录、`config/` 的提交、角色页、角色与试发接口的返回、账本、中枢日志、`raindown doctor`、中枢状态里都搜不到这段标记，也没有遮蔽标记；跳转没有跟过去

#### Scenario: 换网址不改角色
- **WHEN** 只把密钥库里 `bots/demo` 换成另一条网址，等加载完成后再建一张任务
- **THEN** 新网址收到这次通知，旧网址没有再收到

### Requirement: 钥匙不写成明文、不带回网页
地址、鉴权引用或命令任一项含有已登记的密钥值（含网址的规范写法和百分号编码写法）时，共用的写入校验 MUST 拒绝，说明只讲该怎么填、不带值；密钥库读不了时 MUST NOT 因此拦住普通写入。缺鉴权的用法错误和网页提示 MUST 先说网址本身就能叫醒 bot 时先存进密钥库、只填位置，再说普通地址怎么选。网页保存失败重新显示时，地址和鉴权两栏 MUST 只回填校验通过的 `secret://` 引用，其余内容和命令各项一律清空。

#### Scenario: 把已存的密钥误填成明文
- **WHEN** 密钥库里已有一条网址和一个密钥，使用者经接口（命令行同一接口）新建、修改角色，或在网页修改，把它们直接写进地址（原样、换主机大小写、夹在参数里、百分号编码）、命令参数或 `secret://` 后面，并写明不带鉴权
- **THEN** 都返回 `invalid_role`，说明让人改填 `secret://<路径>`，返回和网页里没有值也没有遮蔽标记；角色文件和 `config/` 提交不变；正向对照：普通地址能写入，密钥库解密失败时也能写入

#### Scenario: 网页保存失败不带回钥匙
- **WHEN** 在网页提交带随机标记的内容并让保存失败：没选鉴权的明文网址、写坏的引用（夹空格、大小写不同、后面写了网址）、明文鉴权、等待时长或其他栏先报错、程序或参数里有标记
- **THEN** 都是 422，整个响应里搜不到标记；两栏都是合法引用、只有等待时长填错时，两个引用留在表单里

### Requirement: 叫醒密钥有值不等于能发
叫醒密钥诊断里，值是空串 MUST 也算缺失，与发送时同一个判断；共享的 `secrets` 字段不变。引用都有值时，`raindown doctor`、角色页 MUST 只说"引用的位置都有值，能否发送请试一次叫醒"，不说已经就绪；中枢状态分不出有没有角色引用，MUST 只说没有缺少的、能否发送要试一次，不说引用都有值。

#### Scenario: 存成空的和格式不合格的
- **WHEN** 角色 aa 的 `url` 和 `authorization` 各引用一个位置，密钥库里的值依次是：网址为空、密钥为空、两个都有但网址不合格
- **THEN** 前两次分别列出网址、密钥的位置缺失，共享的 `secrets` 字段不变；第三次没有缺失，`raindown doctor` 和角色页说引用的位置都有值、能否发送要试一次，`raindown hub status` 说没有缺少的、能否发送要试一次

## MODIFIED Requirements

### Requirement: 叫醒方式写在角色文件里
角色文件 SHALL 支持可选的 `wake`：`url`（调用一个地址，或整个值恰好是 `secret://<路径>`、表示整条网址存在密钥库里）与 `command`（执行一条本机命令）恰好一个，另有 `pickup_minutes`（1–1440 的整数，缺省 15）；`url` 可另带 `authorization`，只能是 `secret://<路径>` 引用，且带它时地址 MUST 是 `https:` 或主机为数字回环地址（`127.0.0.0/8`、`[::1]`），`localhost` 等主机名不算回环；`url` 是引用时，地址是否合格在发送时核对。`command` 是程序加最多 15 个参数（共 1–16 项），每项 1–512 字节、不含 NUL 和换行，合计不超过 4096 字节，第一项是绝对路径；4096 字节只是输入上限。写入前 MUST 按渲染后的完整文件校验不超过 16 KiB，超过就拒绝、文件和提交不变。改其他字段时 `wake` MUST 原样保留。

#### Scenario: 鉴权写成明文
- **WHEN** 使用者执行 `raindown role edit aa --wake-url=https://bot.example/hook --wake-auth=<一段明文>`
- **THEN** 返回 `invalid_role`，指出 `authorization` 只接受 `secret://` 引用；说明里没有这段明文；文件不变

#### Scenario: 带鉴权的回环例外
- **WHEN** 分别登记 `http://bot.example/hook`、`http://localhost:8787/hook`、`http://LOCALHOST.:8787/hook`、`http://127.0.0.2:8787/hook`、`http://[::1]:8787/hook`，都加 `--wake-auth=secret://bots/hook`
- **THEN** 前三个 `invalid_role`（带鉴权时须 https 或数字回环地址）；后两个合法

#### Scenario: 地址或命令里带密钥
- **WHEN** 使用者经命令行、网页分别把查询参数里含 GitHub 令牌格式字符串（测试运行时拼出）的地址写进 `wake.url`；另把同样的字符串作为一项命令参数
- **THEN** 都返回 `invalid_role`，说明写明把整条网址存进密钥库、改用 `authorization` 引用或让可信脚本从安全位置读取，不含这段字符串；`config/` 没有新提交；正向对照：去掉这段后能写入

#### Scenario: 写完读不回
- **WHEN** 一个有 64 个项目的角色，登记程序 1 字节加 8 个各 500 字节、全是 U+0001 的参数（输入 4001 字节，满足单项与合计上限，转义后单这个数组就超过 16 KiB）
- **THEN** 返回 `invalid_role`，指出叫醒命令转义后太长；文件和 `config/` 提交都不变；正向对照：15 个参数、合计 4096 字节的可打印文字能写入、读回相等，并原样交给进程

#### Scenario: 第 16 个参数
- **WHEN** 登记程序加 16 个参数
- **THEN** 返回 `invalid_role`，说明"命令最多 15 个参数"；文件不变；正向对照：15 个参数能写入

#### Scenario: 相对路径的命令
- **WHEN** 使用者执行 `raindown role edit aa --wake-command=poke-bot`
- **THEN** 返回 `invalid_role`，指出第一项必须是绝对路径，文件不变

#### Scenario: 两个都写
- **WHEN** 手改角色文件，`wake` 里同时写了 `url` 和 `command`
- **THEN** 这个角色不生效，凭据之后的调用返回 403 `role_unavailable`，`raindown doctor` 指出该字段

#### Scenario: 地址写成引用
- **WHEN** 使用者执行 `raindown role edit aa --wake-url=secret://bots/demo`；再试 `--wake-url=secret://https://bot.example/hook`
- **THEN** 第一次写入，文件里的 `url` 是 `secret://bots/demo`，没有 `authorization`；第二次 `invalid_role`，说明写明后面要是密钥库里的位置，不回显填的内容，文件不变

### Requirement: 叫醒方式的编辑
命令行、接口和网页 SHALL 经同一个编辑函数修改 `wake`：没提供任何叫醒项时保持原值；显式选"自己来"才清除；只给 `pickup_minutes` 时保留原目标（原来没有叫醒方式时返回 `wake_not_configured`）；给了地址或命令时整体替换目标；给明文地址时 MUST 同时明确 `--wake-auth=<引用>` 或 `--wake-no-auth` 之一；地址是 `secret://` 引用时两者可以都不写（不带鉴权头），也可以写其中一个；地址变了绝不沿用旧的 `authorization`；孤立或混用的参数是用法错误。网页表单 MUST 不预填、不用隐藏字段带回旧地址或旧命令，只提交所选方式明确填写的内容。命令参数 MUST 原样写入文件并原样交给进程；命令行的值一律用 `--选项=<值>` 的形式传，分开写的 `--wake-arg --mode=a` 是用法错误。

#### Scenario: 只改时长
- **WHEN** 角色已登记地址和鉴权引用，使用者执行 `raindown role edit aa --pickup-minutes 5`
- **THEN** 地址和鉴权引用不变，时长变成 5

#### Scenario: 换地址不带鉴权说明
- **WHEN** 角色已登记带鉴权的地址，使用者执行 `raindown role edit aa --wake-url=https://other.example/hook`
- **THEN** 用法错误，退出码 2，文件不变；加上 `--wake-no-auth` 后写入，文件里没有 `authorization`

#### Scenario: 孤立参数
- **WHEN** 分别执行带 `--wake-arg=x` 但没有 `--wake-command`、带 `--wake-auth=secret://bots/hook` 但没有 `--wake-url`、同时带 `--wake-url` 和 `--wake-self` 的编辑
- **THEN** 都是用法错误，文件不变

#### Scenario: 参数原样
- **WHEN** 登记 `--wake-command=/tmp/x/poke.sh --wake-arg=--mode=a --wake-arg='two words' --wake-arg="it's"`，再试一次叫醒，测试脚本把收到的参数写进临时文件
- **THEN** 文件里的 `command` 与收到的参数都是这四项，逐字相同

#### Scenario: 分开写的参数
- **WHEN** 执行 `raindown role edit aa --wake-command=/tmp/x/poke.sh --wake-arg --mode=a`
- **THEN** 用法错误，退出码 2，文件不变

#### Scenario: 旧网页提交
- **WHEN** 使用者在一个页面打开角色编辑表单，在另一个页面把叫醒命令改成 B，再回到第一个页面只改显示名提交
- **THEN** 叫醒命令仍是 B

#### Scenario: 角色自己改叫醒方式
- **WHEN** 用角色凭据请求角色编辑接口，想改自己的 `wake.command`
- **THEN** 返回 403 `forbidden`，角色文件不变

#### Scenario: 地址是引用时的鉴权
- **WHEN** 角色已登记带鉴权的地址，使用者依次执行只带 `--wake-url=secret://bots/demo` 的编辑、另加 `--wake-auth=secret://bots/hook` 的编辑、同时加 `--wake-auth` 和 `--wake-no-auth` 的编辑
- **THEN** 第一次写入且没有 `authorization`；第二次两个引用都写入；第三次用法错误，文件不变；网页表单里地址填 `secret://bots/demo`、不选带不带密钥也能保存

### Requirement: 叫醒引用的密钥诊断
中枢 SHALL 在查询时用当前合法角色文件里的 `wake.url` 与 `wake.authorization` 引用（只看这两个字段）对照密钥服务内存里的路径，计算缺失的引用，并单独报告密钥库是否初始化、上次加载结果；首次加载就失败时没有旧值，引用全算缺失。这些只出现在经调用方判定为使用者本人的状态查询里，作为中枢状态**顶层**的 `wake_secrets` 字段（与 `secrets` 并列，不放进 `secrets` 里）；共享的 `secrets` 字段对所有调用方 MUST 与现在完全相同（原来就因别的配置出现在共享缺失清单里的路径照旧出现），其他调用方的状态响应 MUST 不含只被角色引用的路径。`raindown hub status`、角色页和 `raindown doctor` 都报告；`raindown doctor` MUST 区分中枢没运行（未知）、密钥库未初始化、缺少路径、解密失败（沿用上次成功的值）四种情况。命令参数里像引用的文字不当成引用。

#### Scenario: 别人看不到
- **WHEN** 先用降级成 AI 身份的本人令牌、普通绑定各请求一次中枢状态；再让角色 aa 引用一个只有它引用、库里没有的密钥路径，用本人令牌、降级身份、普通绑定再各请求一次
- **THEN** 本人的响应顶层 `wake_secrets.missing` 含 aa 与这个路径，`secrets` 里没有 `wake_secrets`；降级身份和普通绑定的响应没有 `wake_secrets` 字段、任何位置都没有这个路径，且与登记引用之前的响应相同（运行时间等随时间变的字段除外）；三者的共享 `secrets` 字段相同

#### Scenario: 只有角色引用、没有密钥库
- **WHEN** 没有初始化密钥库，`config/` 里没有别的引用，只有角色 aa 的 `authorization` 引用
- **THEN** 本人状态报告密钥库未初始化、该路径缺失；`raindown doctor` 报"密钥库未初始化"

#### Scenario: 引用的变化
- **WHEN** 依次：没有引用；登记一个不存在的引用；写入这个密钥；把这个角色改回自己来
- **THEN** 每一步之后（等到可观察的刷新完成）缺失清单分别为：空、含该路径、空、空

#### Scenario: 换值真的生效
- **WHEN** 保留引用，临时接收端只记录收到的 `Authorization` 是否等于期望值；依次：写入初值后派一张；换一个值，等密钥服务的加载完成回调确认这次加载结束后派一张；把密钥库换成解密不了的内容，等加载完成回调报告失败后派一张
- **THEN** 三次的比较结果分别是"等于初值""等于新值""等于新值（最后一次成功的值）"；测试只断言这些布尔值；不用"状态显示加载成功"当等待条件（换值前后状态一样）

#### Scenario: 不再用这个引用的三种做法
- **WHEN** 三组数据，角色原来登记了带鉴权引用的地址：一组改成同一地址加 `--wake-no-auth`；一组改成 `--wake-self`；一组保留引用、把库里这个值删掉；之后各建一张指给它的任务
- **THEN** 第一组接收端收到一次请求、请求里没有 `Authorization`；第二组零请求；第三组零请求、结果记 `secret_missing`

#### Scenario: 中枢没运行
- **WHEN** 中枢没运行时执行 `raindown doctor`
- **THEN** 叫醒密钥一项报告"未知：中枢没有运行"，不报缺失

#### Scenario: 两个引用都取不到
- **WHEN** 角色 aa 的 `url` 引用 `bots/demo`、`authorization` 引用 `bots/hook`，密钥库里两个都没有
- **THEN** 本人状态、`raindown hub status`、`raindown doctor` 和角色页都分别列出这两个位置；角色页写明哪个是网址、哪个是密钥
