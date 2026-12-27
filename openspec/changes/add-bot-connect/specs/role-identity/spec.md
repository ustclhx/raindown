# role-identity 增量

## MODIFIED Requirements

### Requirement: 角色凭据
使用者本人 SHALL 能在角色页或命令行为角色签发、列出、撤销凭据；使用者令牌降级的身份调用这些接口 MUST 返回 403 `user_only`，角色凭据调用返回 403 `forbidden`。凭据登记表保存编号、身份、类别、代交标记、时间与摘要，不存明文；手动签发的明文只在签发时返回一次，同时写入数据目录 `state/credentials/<凭据编号>.token`（文件权限 0600，目录 0700），供本机工具配置引用；经登录签发的没有明文文件（见 bot-connect）。人参与的角色签发的是代交凭据，记录里标明代使用者交；自动化角色签发的是角色凭据。两种凭据都能读、领、交、提问、报卡住、报失败，MUST NOT 能签收、退回或批准。撤销 MUST 立即生效：带旧值直接请求中枢返回 401；手动签发的凭据文件随撤销删除，本机角色会话的下一次调用在本地返回 `credential_missing`。角色页、`raindown role credential revoke`、`raindown hub token revoke` 和删除角色 MUST 走同一个撤销过程，结果相同。

#### Scenario: 签发
- **WHEN** 使用者执行 `raindown role credential issue helper`
- **THEN** 输出凭据编号与凭据文件路径，文件权限为 0600；`raindown role show helper` 列出这份凭据，标明是代交凭据，不显示明文；登记表里这条记录的身份为 `role:helper`、类别 human、代交标记为真

#### Scenario: 列表里没有明文
- **WHEN** 签发后在角色页查看凭据列表，并读 `state/hub-tokens.json`
- **THEN** 列表显示编号、类别、代交标记、时间和状态，有效项还显示文件路径与撤销入口。只有签发成功时的一次性响应和结果页允许出现明文。其余响应、列表、命令行、日志、失败页均不含明文，任何对外输出都不含实际摘要。登记表里有编号、身份、类别、代交标记、时间与摘要，没有明文；用这份凭据的实际明文和实际摘要值分别搜网页、命令行输出、中枢日志、失败页面和接口返回的结构化值，都搜不到

#### Scenario: 写凭据文件失败
- **WHEN** 测试夹具让凭据目录不可写，使用者签发凭据；另两次分别让登记表落盘失败，以及在正式凭据文件已写好、登记表还没落盘时让中枢停机再重启
- **THEN** 前两种签发失败并写明凭据未签发，登记表里没有这条有效记录，本次创建的文件已删除；停机那次重启后登记表里没有这条记录，遗留的正式文件被启动清理删除，目录里其他文件不动

#### Scenario: 登记成功后响应丢了
- **WHEN** 测试夹具在登记表落盘成功之后、响应返回之前让中枢停机，再重启
- **THEN** 这份凭据有效；`raindown role show helper` 和角色页列出它的编号和文件路径，可以撤销；明文不再显示

#### Scenario: 撤销后重启
- **WHEN** 撤销一份凭据后重启中枢；另一次撤销时测试夹具从撤销开始到停机期间登记表持续写失败，确认磁盘记录仍有效后重启
- **THEN** 第一种带旧值请求仍是 401，凭据文件不存在；第二种撤销返回失败、写明本次运行已失效但重启后可能恢复，本次运行里旧值是 401，重启后按登记表恢复可用

#### Scenario: 用旧命令撤销
- **WHEN** 使用者用 `raindown hub token revoke <编号>` 撤销一份角色凭据
- **THEN** 结果与在角色页撤销相同：凭据文件被删除；一个连着的本机会话下一次调用返回 `credential_missing`；用撤销前读出的旧值直接请求返回 401；凭据文件删不掉（测试夹具仅让这次删除凭据文件的操作返回 EACCES）时，会话读到旧值、请求被中枢以 401 拒绝

#### Scenario: 明文在日志和自由文本里被遮住
- **WHEN** 一份角色凭据的明文出现在换手留言、结果单字段或错误文字里
- **THEN** 写入账本和显示时都被替换成遮蔽标记

#### Scenario: 撤销后连着的会话
- **WHEN** 角色会话已经成功调过一次 `task_list`，使用者在角色页撤销这份凭据，会话再调用 `task_list`
- **THEN** 凭据文件已随撤销删除，会话每次调用现读凭据文件，返回 `credential_missing`，中枢收不到请求；拿撤销前读出的凭据直接请求中枢返回 401 `unauthorized`；账本没有新增事件

#### Scenario: 角色凭据签收
- **WHEN** 用角色凭据直接调用签收接口
- **THEN** 返回 403 `forbidden`，账本不新增事件

### Requirement: 角色对象
系统 SHALL 支持两类角色：自动化的（`automated`）和人参与的（`human`，人带着的 agent）。每个角色由数据目录下 `config/principals/<标识>.yaml` 一个文件定义，包含：显示名、类别、负责人、能进的项目（1–64 个）、另开的能力（`task_create`、`task_propose`、`data_put`、`data_query`，类别见"能力分类"）、是否能读外部内容 `reads_external`（缺省否；建成后官方入口不能改，见"能不能读外部内容从首次签发起固定"）、可选的自动化规则 `automation`（最多 8 条，见 automation-rules）、领取时长（分钟，5–10080，缺省 120）、可选的叫醒方式 `wake`（见 role-wake；不写表示自己来）、可选的 `max_active`（见"同时做几张"）。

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

### Requirement: 同时做几张
角色文件 SHALL 支持可选的 `max_active`：同时最多做几张任务，1–20 的整数，不写就是 1。命令行、接口和角色页都能改，下一次领取时生效；改其他字段时 MUST 原样保留。

#### Scenario: 改上限
- **WHEN** 使用者执行 `raindown role edit helper --max-active 3`，再试 0 和 21
- **THEN** 第一次写入并在下一次领取时生效；后两次返回 `invalid_role`，文件不变

#### Scenario: 升级前的角色
- **WHEN** 升级前建的角色文件里没有这一项
- **THEN** 照常生效，上限是 1，文件不被改动

### Requirement: 登录签发的凭据在同一处管理
登录签发的凭据（见 bot-connect）SHALL 与手动签发的列在一起，用同样的办法撤销，编号、类别固定、代交标记和删除角色时的处理都相同。是不是登录签发的、是否有效，列表、有效凭据数、认证和撤销 MUST 用同一个判断。登录签发的 MUST NOT 有明文文件，撤销的结果里文件位置为空，也 MUST NOT 在任何页面或命令里显示令牌。

#### Scenario: 两种都在列表里
- **WHEN** 角色有一份手动签发的和一份登录签发的凭据，使用者打开角色页、执行 `raindown role show`，再撤销登录签发的那份
- **THEN** 两处都列出两份，登录的那份写明是哪个工具、什么时候接上、最近什么时候来过，没有文件路径；撤销后它的下一次调用是 401，另一份照常

### Requirement: 签发与撤销的落盘次序
手动签发 MUST 在同一条写入队列里按"核对角色 → 排他写临时文件 → 改名成正式凭据文件 → 登记表落盘 → 加入可认证集合并返回"进行：落盘之前任何一步失败，删除本次创建的文件，凭据不存在；落盘成功后即使响应丢失，凭据也已签发，使用者能在凭据列表里找到它的文件路径和撤销入口。中枢启动时只删除凭据目录里名字符合本功能格式、且登记表里没有对应有效记录的文件，不碰目录里的其他内容。撤销写登记表失败时本次运行里仍立即失效，并如实报告重启后可能恢复、需要重试；凭据文件删不掉时如实报告路径。

#### Scenario: 登记表写不进去
- **WHEN** 手动签发时登记表写失败；撤销时登记表写失败
- **THEN** 签发失败，本次创建的文件已删除；撤销后本次运行里旧值是 401，返回写明重启后可能恢复、需要重试

### Requirement: 角色标识与文件格式
标识为 2–24 个小写字母、数字或连字符、以字母开头，不得是保留身份，也不得是命令行子命令名（`list`、`show`、`add`、`edit`、`remove`、`credential`、`config`、`trial`、`start`）。负责人本期 MUST 是使用者本人，两类角色都必须记录。使用者本人不是配置出来的角色，仍以使用者令牌和网页会话行事。文件格式严格，未知键、不合法的值、不存在的项目 MUST 报告文件与字段，该角色不生效。

#### Scenario: 不合规的文件
- **WHEN** 分别把标识写成 `a`、`Helper`，把 `max_active` 写成 0，在 `wake` 里加一个不认识的键
- **THEN** 都报告是哪个文件、哪个字段，角色不生效
