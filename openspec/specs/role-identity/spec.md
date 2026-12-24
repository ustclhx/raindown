# role-identity Specification

## Purpose

规定"角色"——能领任务的身份——是什么、存在哪、怎么改、什么时候生效，以及角色凭据的签发、列出与撤销，使每个 agent 带着自己的凭据进来，撤权立即生效，记录里分得清是谁、代谁。

## Requirements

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

### Requirement: 角色的改动立即生效
系统 SHALL 在每次用角色凭据认证时重新读取该角色的文件；网页、命令行或手工对角色文件的修改 MUST 在下一次调用时生效，不需要重启中枢或重开会话。角色的标识建好后 MUST NOT 修改；类别何时固定见下一条。删除角色 MUST 先让它的全部凭据失效并写进登记表，成功后才删角色文件；写登记表失败时停止删除、角色文件保留，并提示重试。授权一律按角色文件当前的内容：把项目移除后再加回，这个角色重新按当前文件获得该项目的权限。

#### Scenario: 收回一个项目
- **WHEN** 角色有 `ws/demo`、`ws/demo-other` 两个项目，会话连着时使用者在角色页去掉 `ws/demo-other`
- **THEN** 这个会话下一次读 `ws/demo-other` 的任务返回 `not_found`，读 `ws/demo` 的照常

#### Scenario: 改类别
- **WHEN** 使用者把已签发过凭据的自动化角色改成人参与的
- **THEN** 返回 `role_kind_immutable`，文件不变

#### Scenario: 没有依据时改类别
- **WHEN** 从未签发且无带凭据的账本事实时经编辑改类别
- **THEN** 保存成功

#### Scenario: 删除角色
- **WHEN** 使用者删除一个有两份有效凭据的角色；再用同类别重建同一标识并重启中枢
- **THEN** 文件被删除并提交，两份凭据都被撤销，再用它们调用返回 401；重建和重启之后旧的两份仍是 401

#### Scenario: 删除时写登记表失败
- **WHEN** 使用者删除一个有凭据的角色，测试夹具从撤销开始到停机期间登记表持续写失败，确认磁盘记录仍有效后重启中枢
- **THEN** 删除失败并提示重试，角色文件还在；本次运行里它的凭据已失效（401）；重启后按登记表恢复可用、角色仍在，不会出现角色已删而旧凭据随重启复活的情况

#### Scenario: 删除不放回任务
- **WHEN** 角色 `helper` 手里有一张 `running` 的任务、一张等回答的任务、一张已到期等你安排的任务，一张等验收的任务，还有一张指给它的待领任务和一轮没结束的试单（主任务在等回答），使用者删除 `helper`
- **THEN** 五张普通任务的状态都不变，等验收那张没丢；删除的结果页和命令行输出按进行中、等回答或其他卡住、等验收、已到期等你安排、指给它的待领分列受影响的普通任务，空组不显示；前三组和到期组提供接管与转给，待领组提供改派；试单不混入，它没结束的主任务与诱饵按"取代"结束，试单提问关闭；`running` 的那张到期后照常转给使用者

#### Scenario: 撤掉最后一份凭据或收回项目
- **WHEN** 使用者撤销 `helper` 仅剩的一份凭据，或把它手里任务所在的项目从它的范围里去掉
- **THEN** 任务不被放回；结果页和命令行输出同样按进行中、等回答或其他卡住、等验收、已到期等你安排、指给它的待领分列受影响的普通任务，空组不显示。前三组和到期组提供接管与转给，待领组提供改派。试单不混入。撤销或收回项目时试单只给"重跑试单"；把项目加回后，这个角色按当前文件重新看得到那张任务

#### Scenario: 手工移走文件
- **WHEN** 使用者把 `config/principals/helper.yaml` 移出目录，再移回来
- **THEN** 移走期间这个角色的凭据调用返回 403 `role_unavailable`；移回后同一份凭据恢复可用（凭据没有被撤销）

### Requirement: 类别一经使用不能改，同名重建视为同一身份
角色类别的依据 SHALL 只有两处：凭据登记表里的签发记录（含已撤销的），和账本里用角色凭据写入的事实（领取、结果单上的凭据快照带签发时的类别）。合同的指派、试单目标、使用者转交产生的空凭据领取只记标识，不固化类别，不算这个身份的首次使用。中枢在认证和签发时把签发记录的类别与角色文件当前的类别比较，不一致时认证返回 403 `role_unavailable`、签发返回 `role_kind_immutable`；改类别、同名重建和手改文件后的首次签发 MUST 按这两处依据核对：有依据时类别必须相同，否则返回 `role_kind_immutable`；没有依据时允许任何类别。没有依据就说明还没有任何按旧类别写入的记录，换类别不会改变已有记录的签收判定；之后这个角色用哪类凭据交，账本就按那份凭据如实记录。类别相同的重建视为同一个身份，它的新凭据可以接着处理这个标识名下还没结束的领取，但仍要有该项目的权限、领取仍未到期。

#### Scenario: 手改类别
- **WHEN** 自动化角色 `bot` 已签发一份凭据，使用者手改文件把类别改成人参与，再用旧凭据调用，并尝试再签发一份
- **THEN** 旧凭据调用返回 403 `role_unavailable`；签发返回 `role_kind_immutable`；改回自动化后旧凭据恢复可用

#### Scenario: 还没签发时手改类别
- **WHEN** 新建的自动化角色 `fresh` 还没签发过凭据、也没用角色凭据写过账本，使用者手改文件把类别改成人参与，再签发
- **THEN** 签发成功，凭据是代交凭据，记录类别 human

#### Scenario: 删除后换类别重建
- **WHEN** 自动化角色 `bot` 签发过凭据（或用角色凭据领过任务）后被删除，使用者用 `bot` 这个标识以人参与的类别重建
- **THEN** 返回 `role_kind_immutable`，不生成文件

#### Scenario: 未签发就被指派，删除后换类别重建
- **WHEN** 人参与的角色 `fresh` 从没签发过凭据，使用者把一张任务转给它（领取凭据为空），又建一张指给它的待领任务；随后删除 `fresh`，再以自动化类别重建 `fresh` 并签发凭据，用新凭据在转给它的那张任务上交结果单，使用者签收
- **THEN** 重建与签发都允许；结果单按新凭据记类别 automated、没有代交对象，签收不是本人确认；指给它的待领任务仍指给 `fresh`

#### Scenario: 同类别重建接着交
- **WHEN** 人参与的角色 `helper` 领取任务后被删除，使用者以人参与的类别重建 `helper` 并签发新凭据
- **THEN** 新凭据能在原来那条领取上交结果单；结果单记新凭据编号与"代你交"；旧凭据仍是 401；重建时如果去掉了那个项目，或那条领取已到期，新凭据交结果单分别返回 `not_found` 和 `claim_inactive`

### Requirement: 两个"角色"的叫法
界面、文档、命令行里的"角色" SHALL 只指能领任务的身份；托管任务用的 `config/roles/` 在界面和文档上 MUST 称为"执行配置"。托管任务的合同、执行配置的文件位置与行为不变，唯一例外是名为 `role:<名字>` 的执行配置因保留前缀被拒绝加载（见 role-config）。

#### Scenario: 托管任务页
- **WHEN** 使用者打开一张托管任务的任务页
- **THEN** 页面写"执行配置与工具"，不出现把执行配置称为"角色"的文字

#### Scenario: 托管任务不受影响
- **WHEN** 本变更前后分别用同一份托管合同建任务并由节点跑完
- **THEN** 两次的事件类型、合同内容、派工与结果一致

### Requirement: 角色凭据
使用者本人 SHALL 能在角色页或命令行为角色签发、列出、撤销凭据；使用者令牌降级的身份调用这些接口 MUST 返回 403 `user_only`，角色凭据调用返回 403 `forbidden`。凭据登记表保存编号、身份、类别、代交标记、时间与摘要，不存明文；明文只在签发时返回一次，同时写入数据目录 `state/credentials/<凭据编号>.token`（文件权限 0600，目录 0700），供本机工具配置引用。人参与的角色签发的是代交凭据，记录里标明代使用者交；自动化角色签发的是角色凭据。两种凭据都能读、领、交、提问、报卡住、报失败，MUST NOT 能签收、退回或批准。撤销 MUST 立即生效：带旧值直接请求中枢返回 401；凭据文件随撤销删除，本机角色会话的下一次调用在本地返回 `credential_missing`。角色页、`raindown role credential revoke`、`raindown hub token revoke` 和删除角色 MUST 走同一个撤销过程，结果相同。签发 MUST 在同一条写入队列里按"核对角色 → 排他写临时文件 → 改名成正式凭据文件 → 登记表落盘 → 加入可认证集合并返回"进行：落盘之前任何一步失败，删除本次创建的文件，凭据不存在；落盘成功后即使响应丢失，凭据也已签发，使用者能在凭据列表里找到它的文件路径和撤销入口。中枢启动时只删除凭据目录里名字符合本功能格式、且登记表里没有对应有效记录的文件，不碰目录里的其他内容。撤销写登记表失败时本次运行里仍立即失效，并如实报告重启后可能恢复、需要重试；凭据文件删不掉时如实报告路径。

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

### Requirement: 角色身份不能被声明
账本与接口里角色的身份写作 `role:<标识>`。这个前缀 MUST 只能由角色凭据认定：使用者令牌用请求头声明 `role:*` 返回 403 `reserved_actor`；角色凭据声明别的身份（含 `user`）返回 403 `actor_mismatch`；`raindown hub token issue` 不能签发 `role:*` 身份。

#### Scenario: 使用者令牌冒充角色
- **WHEN** 用使用者令牌带 `X-Raindown-Actor: role:helper` 领取一张任务
- **THEN** 返回 403 `reserved_actor`，任务保持 `queued`

#### Scenario: 角色凭据冒充本人
- **WHEN** 用角色凭据带 `X-Raindown-Actor: user` 调用任务列表
- **THEN** 返回 403 `actor_mismatch`

### Requirement: 能力分类
系统 SHALL 用一张写死在代码里的表把每项能力归到一个类别：`task_create` 为动手类，`task_propose` 与 `kb_propose` 为建议类，`data_put` 与 `kb_research` 为记录类，`data_query` 为读类。开了某项能力的角色，会话里多出同名工具，工具的名字和说明写死在代码里（`kb_propose`："提交一份知识修改，等使用者批准"；`kb_research`："写一条外部调研（未核实，默认查不到）"）；没开任何能力的普通角色 MUST 仍只有六个工具。能力表里新增一项而没有归类 MUST 无法通过类型检查。`kb_research` 另受"能写外部调研的角色必须能读外部内容"约束（见 `research-isolation`）。

#### Scenario: 普通角色的工具不变
- **WHEN** 一个没开任何能力的角色连上网络入口列出工具
- **THEN** 工具恰好是原来的六个；开了 `data_query` 与 `task_propose` 的角色恰好多这两个；开了 `kb_propose` 的整理员恰好多 `kb_propose`

#### Scenario: 能力没有归类
- **WHEN** 有人在能力表里加了一项 `kb_tidy` 却没写类别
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
能读外部内容的角色 SHALL 可以登记带密钥引用（`secret://…`）的地址叫醒：密钥只由中枢在调用对方地址时使用（放进请求头，或整条网址就是密钥），不交给角色。角色会话的任何工具结果、任务说明、角色能调用的任何接口返回里 MUST NOT 出现这个密钥的值。

#### Scenario: 密钥只给对方地址
- **WHEN** 给能读外部内容的角色 feed-reader 登记带密钥引用的地址叫醒（密钥值在测试运行时生成），派一张只读任务给它；它的会话调用全部工具、读任务说明
- **THEN** 写入成功；叫醒接收端收到的请求头里有密钥值；会话的全部返回里按字节搜不到这个值
