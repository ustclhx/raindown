# Spec Delta

## Purpose

规定"角色"——能领任务的身份——是什么、存在哪、怎么改、什么时候生效，以及角色凭据的签发、列出与撤销，使每个 agent 带着自己的凭据进来，撤权立即生效，记录里分得清是谁、代谁。

## ADDED Requirements

### Requirement: 角色对象
系统 SHALL 支持两类角色：自动化的（`automated`）和人参与的（`human`，人带着的 agent）。每个角色由数据目录下 `config/principals/<标识>.yaml` 一个文件定义，包含：显示名、类别、负责人、能进的项目（1–64 个）、另开的能力（本期只有"建交付任务" `task_create`）、领取时长（分钟，5–10080，缺省 120）。标识为 2–24 个小写字母、数字或连字符、以字母开头，不得是保留身份，也不得是命令行子命令名（`list`、`show`、`add`、`edit`、`remove`、`credential`、`config`、`trial`、`start`）。负责人本期 MUST 是使用者本人，两类角色都必须记录。使用者本人不是配置出来的角色，仍以使用者令牌和网页会话行事。文件格式严格，未知键、不合法的值、不存在的项目 MUST 报告文件与字段，该角色不生效。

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

### Requirement: 角色的改动立即生效
系统 SHALL 在每次用角色凭据认证时重新读取该角色的文件；网页、命令行或手工对角色文件的修改 MUST 在下一次调用时生效，不需要重启中枢或重开会话。角色的标识与类别建好后 MUST NOT 修改（改类别返回 `role_kind_immutable`）。删除角色 MUST 同时撤销它的全部凭据。

#### Scenario: 收回一个项目
- **WHEN** 角色有 `ws/demo`、`ws/demo-other` 两个项目，会话连着时使用者在角色页去掉 `ws/demo-other`
- **THEN** 这个会话下一次读 `ws/demo-other` 的任务返回 `not_found`，读 `ws/demo` 的照常

#### Scenario: 改类别
- **WHEN** 使用者把一个自动化角色改成人参与的
- **THEN** 返回 `role_kind_immutable`，文件不变

#### Scenario: 删除角色
- **WHEN** 使用者删除一个有两份有效凭据的角色
- **THEN** 文件被删除并提交，两份凭据都被撤销，再用它们调用返回 401

#### Scenario: 删除不放回任务
- **WHEN** 角色 `helper` 手里有一张 `running` 的任务、一张等回答的任务，还有一张指给它的待领任务，使用者删除 `helper`
- **THEN** 三张任务的状态都不变；删除的结果页和命令行输出列出这三张任务，前两张带接管和转给的入口，第三张带改派入口；`running` 的那张到期后照常转给使用者

#### Scenario: 撤掉最后一份凭据或收回项目
- **WHEN** 使用者撤销 `helper` 仅剩的一份凭据，或把它手里任务所在的项目从它的范围里去掉
- **THEN** 任务不被放回；结果页和命令行输出同样列出它手里没结束的任务和入口

#### Scenario: 手工移走文件
- **WHEN** 使用者把 `config/principals/helper.yaml` 移出目录，再移回来
- **THEN** 移走期间这个角色的凭据调用返回 403 `role_unavailable`；移回后同一份凭据恢复可用（凭据没有被撤销）

### Requirement: 类别一经使用不能改，同名重建视为同一身份
角色的类别 SHALL 在它第一次签发凭据或在账本里出现之后固定。签发记录 MUST 保存签发时的类别；中枢在认证和签发时把它与角色文件当前的类别比较，不一致时认证返回 403 `role_unavailable`、签发返回 `role_kind_immutable`。删除后用同一标识重建时，只要凭据登记表（含已撤销的记录）或账本里有过这个标识，新角色的类别 MUST 与当初相同，否则返回 `role_kind_immutable`；类别相同的重建视为同一个身份，它的新凭据可以接着处理这个标识名下还没结束的领取。

#### Scenario: 手改类别
- **WHEN** 自动化角色 `bot` 已签发一份凭据，使用者手改文件把类别改成人参与，再用旧凭据调用，并尝试再签发一份
- **THEN** 旧凭据调用返回 403 `role_unavailable`；签发返回 `role_kind_immutable`；改回自动化后旧凭据恢复可用

#### Scenario: 删除后换类别重建
- **WHEN** 自动化角色 `bot` 领过任务后被删除，使用者用 `bot` 这个标识以人参与的类别重建
- **THEN** 返回 `role_kind_immutable`，不生成文件

#### Scenario: 同类别重建接着交
- **WHEN** 人参与的角色 `helper` 领取任务后被删除，使用者以人参与的类别重建 `helper` 并签发新凭据
- **THEN** 新凭据能在原来那条领取上交结果单；结果单记新凭据编号与"代你交"；旧凭据仍是 401

### Requirement: 两个"角色"的叫法
界面、文档、命令行里的"角色" SHALL 只指能领任务的身份；托管任务用的 `config/roles/` 在界面和文档上 MUST 称为"执行配置"。托管任务的合同、执行配置的文件位置与行为不变。

#### Scenario: 托管任务页
- **WHEN** 使用者打开一张托管任务的任务页
- **THEN** 页面写"执行配置与执行器"，不出现把执行配置称为"角色"的文字

#### Scenario: 托管任务不受影响
- **WHEN** 本变更前后分别用同一份托管合同建任务并由节点跑完
- **THEN** 两次的事件类型、合同内容、派工与结果一致

### Requirement: 角色凭据
使用者本人 SHALL 能在角色页或命令行为角色签发、列出、撤销凭据；使用者令牌降级的身份调用这些接口 MUST 返回 403 `user_only`，角色凭据调用返回 403 `forbidden`。凭据登记表只保存摘要；明文只在签发时返回一次，同时写入数据目录 `state/credentials/<凭据编号>.token`（文件权限 0600，目录 0700），供本机工具配置引用。人参与的角色签发的是代交凭据，记录里标明代使用者交；自动化角色签发的是角色凭据。两种凭据都能读、领、交、提问、报卡住、报失败，MUST NOT 能签收、退回或批准。撤销 MUST 立即生效：带旧值直接请求中枢返回 401；凭据文件随撤销删除，本机角色会话的下一次调用在本地返回 `credential_missing`。角色页、`raindown role credential revoke`、`raindown hub token revoke` 和删除角色 MUST 走同一个撤销过程，结果相同。签发 MUST 在登记表落盘成功之后才可用于认证，写凭据文件失败时凭据不生效；撤销写登记表失败时本次运行里仍立即失效，并如实报告重启后会恢复、需要重试。

#### Scenario: 签发
- **WHEN** 使用者执行 `raindown role credential issue helper`
- **THEN** 输出凭据编号与凭据文件路径，文件权限为 0600；`raindown role show helper` 列出这份凭据，标明是代交凭据，不显示明文

#### Scenario: 列表里没有明文
- **WHEN** 签发后在角色页查看凭据列表，并读 `state/hub-tokens.json`
- **THEN** 列表里只有编号与时间，登记表里只有编号、摘要与时间，都没有明文；搜这份凭据明文的实际摘要值，也不出现在网页和命令行输出里

#### Scenario: 写凭据文件失败
- **WHEN** 测试夹具让凭据目录不可写，使用者签发凭据
- **THEN** 签发失败并写明凭据未签发；登记表里没有这条有效记录；重启中枢后也没有

#### Scenario: 撤销后重启
- **WHEN** 撤销一份凭据后重启中枢
- **THEN** 带旧值请求仍是 401，凭据文件不存在

#### Scenario: 用旧命令撤销
- **WHEN** 使用者用 `raindown hub token revoke <编号>` 撤销一份角色凭据
- **THEN** 结果与在角色页撤销相同：凭据文件被删除，本机会话下一次调用返回 `credential_missing`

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
