## MODIFIED Requirements

### Requirement: 角色对象
系统 SHALL 支持两类角色：自动化的（`automated`）和人参与的（`human`，人带着的 agent）。每个角色由数据目录下 `config/principals/<标识>.yaml` 一个文件定义，包含：显示名、类别、负责人、能进的项目（1–64 个）、另开的能力（`task_create`、`task_propose`、`data_put`、`data_query`，类别见"能力分类"）、是否能读外部内容 `reads_external`（缺省否；建成后官方入口不能改，见"能不能读外部内容从首次签发起固定"）、可选的自动化规则 `automation`（最多 8 条，见 automation-rules）、领取时长（分钟，5–10080，缺省 120）、可选的叫醒方式 `wake`（见 role-wake：调用一个地址或执行一条本机命令，以及通知后多久没来领就转给使用者 `pickup_minutes`；不写表示自己来）。标识为 2–24 个小写字母、数字或连字符、以字母开头，不得是保留身份，也不得是命令行子命令名（`list`、`show`、`add`、`edit`、`remove`、`credential`、`config`、`trial`、`start`）。负责人本期 MUST 是使用者本人，两类角色都必须记录。使用者本人不是配置出来的角色，仍以使用者令牌和网页会话行事。文件格式严格，未知键、不合法的值、不存在的项目 MUST 报告文件与字段，该角色不生效。

#### Scenario: 建一个人带 agent 的角色
- **WHEN** 使用者执行 `raindown role add helper --name 写作助手 --kind human --workspace ws/demo`
- **THEN** 生成 `config/principals/helper.yaml`，类别为人参与，负责人为使用者，项目为 `ws/demo`，领取时长 120 分钟；`config/` 仓库多一个提交

#### Scenario: 项目不存在
- **WHEN** 建角色时项目写成 `ws/nowhere`
- **THEN** 返回 `unknown_workspace`，不生成文件

#### Scenario: 标识是保留身份
- **WHEN** 建角色时标识写成 `user`、`Supervisor` 或 `show`
- **THEN** 都返回 `invalid_role`，指出标识不能用

#### Scenario: 手改出错的文件
- **WHEN** 使用者手改 `config/principals/helper.yaml`，加了一个不认识的键
- **THEN** 这个角色的凭据之后的每次调用都返回 403 `role_unavailable`，`raindown doctor` 报告该文件与字段

#### Scenario: 已有叫 wake 的角色
- **WHEN** 升级前已有角色 `wake`：签发过凭据、被指派过任务、领取过；升级后启动中枢，读取角色、登记表和任务，重建投影，再执行 `raindown role wake wake`
- **THEN** 启动成功，角色和凭据照常可用，重建前后任务投影相同；`raindown role wake wake` 对这个角色试发（没登记时返回 `wake_not_configured`），不被解析成别的命令

#### Scenario: 改其他字段保留叫醒方式
- **WHEN** 角色文件有 `wake.command`（程序加 15 个参数、合计 4096 字节的上限样例），使用者改了它的显示名和项目
- **THEN** 文件里 `wake` 原样保留，文件能被读回；`config/` 多一个提交

#### Scenario: 命令的极限
- **WHEN** 有 64 个项目的角色，分别写入：程序加 15 个参数、合计 4096 字节的可打印文字；程序 1 字节加 8 个各 500 字节全是 U+0001 的参数
- **THEN** 前者写入成功，读回的 `wake.command` 与写入的逐项相同；后者返回 `invalid_role`（转义后超过 16 KiB），原文件和 `config/` 提交都不变

#### Scenario: 新字段写进角色文件
- **WHEN** 使用者执行 `raindown role add triage-bot --name 分诊 --kind automated --workspace ws/demo --can data_query,task_propose --automation-file rules.yaml`，`rules.yaml` 是一条"数据源 demo-site 连续失败 3 次 → 开分诊任务"的规则
- **THEN** 生成的角色文件含这三项，能被读回且逐项相同；`config/` 多一个提交

## ADDED Requirements

### Requirement: 能力分类
系统 SHALL 用一张写死在代码里的表把每项能力归到一个类别：`task_create` 为动手类，`task_propose` 为建议类，`data_put` 为记录类，`data_query` 为读类。开了某项能力的角色，会话里多出同名工具，工具的名字和说明写死在代码里；没开任何能力的普通角色 MUST 仍只有六个工具。能力表里新增一项而没有归类 MUST 无法通过类型检查。

#### Scenario: 普通角色的工具不变
- **WHEN** 一个没开任何能力的角色连上网络入口列出工具
- **THEN** 工具恰好是原来的六个；开了 `data_query` 与 `task_propose` 的角色恰好多这两个

#### Scenario: 能力没有归类
- **WHEN** 有人在能力表里加了一项 `kb_propose` 却没写类别
- **THEN** 类型检查失败

### Requirement: 能读外部内容的角色不能动手
`reads_external: true` 的角色 MUST NOT 开动手类能力；写了自动化规则的角色同样 MUST NOT 开动手类能力。网页、命令行和接口写入这样的角色文件 MUST 返回 `invalid_role`，说明哪一项冲突、该怎么改，原文件和 `config/` 提交都不变；手改出这样的文件时，该角色每次调用返回 403 `role_unavailable`，`raindown doctor` 报告文件与字段。Raindown 不把任何密钥交给角色；以后加的、会把密钥交给角色的能力一律归动手类。

#### Scenario: 能读外部内容的角色加"建任务"
- **WHEN** 使用者对建角色时就定为能读外部内容的 feed-reader 执行 `raindown role edit feed-reader --can task_create`
- **THEN** 返回 `invalid_role`，说明"能读外部内容的角色不能开'建任务'"；角色文件与 `config/` 提交都不变

#### Scenario: 手改出冲突的文件
- **WHEN** 使用者手改 feed-reader 的文件，在 `can` 里加上 `task_create`
- **THEN** feed-reader 的凭据之后每次调用返回 403 `role_unavailable`；`raindown doctor` 报告该文件的 `can` 字段

#### Scenario: 写了规则的角色加"建任务"
- **WHEN** 对写了自动化规则的角色 triage-bot 加 `task_create`
- **THEN** 返回 `invalid_role`，文件不变

### Requirement: 能不能读外部内容从首次签发起固定
`reads_external` SHALL 像类别一样在建角色时定下（`raindown role add … --reads-external`、网页新建角色表单），之后官方入口 MUST 拒绝修改（`invalid_role`，说明"要换就新建一个角色"）。它从**第一次签发凭据起**固定，和类别 `kind` 用同一套机制、同一个判断入口：证据是登记表里这个角色的签发记录（含已撤销的）中记下的值，没有时取账本里领取与结果单的凭据快照；缺这个字段按 `false`。新增角色、修改角色、签发凭据、每次认证、`raindown doctor` 和自动化执行都 MUST 用它核对：文件值与证据不一致时，官方入口返回 `invalid_role`，凭据调用返回 403 `role_unavailable`，自动化记 `misconfigured`。第一次签发之前手改文件不算违规。能力 `can` 仍可改，改后的效果由领取与上报时的每次检查挡住（见 delivery-tasks）。

#### Scenario: 想把能读外部内容的角色改成普通角色
- **WHEN** 使用者对 feed-reader 执行 `raindown role edit feed-reader --reads-external false`
- **THEN** 返回 `invalid_role`，说明"能不能读外部内容在建角色时定下，要换就新建一个角色"；文件与 `config/` 提交不变

#### Scenario: 手改 reads_external
- **WHEN** 使用者手改普通角色 aa 的文件，加上 `reads_external: true`
- **THEN** aa 已签发的凭据之后每次调用返回 403 `role_unavailable`；`raindown doctor` 报告该文件的 `reads_external` 字段

#### Scenario: 手改后重签
- **WHEN** 手改 aa 加上 `reads_external: true` 后，使用者撤销旧凭据、再签发一把
- **THEN** 签发返回 `invalid_role`，说明"要换就新建一个角色"；正向对照：从没签发过凭据的新角色 bb 手改后签发成功，之后固定为 true

#### Scenario: 删掉后同名重建
- **WHEN** 普通角色 aa 签发过凭据后被删，使用者用同名 aa 新建能读外部内容的角色
- **THEN** 返回 `invalid_role`（撤销的签发记录与账本里的领取证据都还在）

#### Scenario: 旧领取续交与旧库升级
- **WHEN** 上一版本的数据目录升级（签发记录与凭据快照都没有 `reads_external`），aa 带升级前的领取续交结果单
- **THEN** 缺字段按 `false`，aa 文件也是 `false`，续交照常；若 aa 文件被手改成 true，续交返回 403 `role_unavailable`

### Requirement: 能读外部内容的角色可以登记带密钥的叫醒
能读外部内容的角色 SHALL 可以登记带密钥引用（`secret://…`）的地址叫醒：密钥只由中枢在调用对方地址时放进请求头，不交给角色。角色会话的任何工具结果、任务说明、角色能调用的任何接口返回里 MUST NOT 出现这个密钥的值。

#### Scenario: 密钥只给对方地址
- **WHEN** 给能读外部内容的角色 feed-reader 登记带密钥引用的地址叫醒（密钥值在测试运行时生成），派一张只读任务给它；它的会话调用全部工具、读任务说明
- **THEN** 写入成功；叫醒接收端收到的请求头里有密钥值；会话的全部返回里按字节搜不到这个值
