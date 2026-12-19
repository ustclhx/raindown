# Spec Delta

## Purpose

规定"角色"——能领任务的身份——是什么、存在哪、怎么改、什么时候生效，以及角色凭据的签发、列出与撤销，使每个 agent 带着自己的凭据进来，撤权立即生效，记录里分得清是谁、代谁。

## ADDED Requirements

### Requirement: 角色对象
系统 SHALL 支持两类角色：自动化的（`automated`）和人参与的（`human`，人带着的 agent）。每个角色由数据目录下 `config/principals/<标识>.yaml` 一个文件定义，包含：显示名、类别、负责人、能进的项目（1–64 个）、另开的能力（本期只有"建交付任务" `task_create`）、领取时长（分钟，5–10080，缺省 120）。标识为 2–24 个小写字母、数字或连字符、以字母开头，不得是保留身份。负责人本期 MUST 是使用者本人，两类角色都必须记录。使用者本人不是配置出来的角色，仍以使用者令牌和网页会话行事。文件格式严格，未知键、不合法的值、不存在的项目 MUST 报告文件与字段，该角色不生效。

#### Scenario: 建一个人带 agent 的角色
- **WHEN** 使用者执行 `raindown role add helper --name 写作助手 --kind human --workspace ws/demo`
- **THEN** 生成 `config/principals/helper.yaml`，类别为人参与，负责人为使用者，项目为 `ws/demo`，领取时长 120 分钟；`config/` 仓库多一个提交

#### Scenario: 项目不存在
- **WHEN** 建角色时项目写成 `ws/nowhere`
- **THEN** 返回 `unknown_workspace`，不生成文件

#### Scenario: 标识是保留身份
- **WHEN** 建角色时标识写成 `user` 或 `Supervisor`
- **THEN** 返回 `invalid_role`，指出标识不能用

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

### Requirement: 两个"角色"的叫法
界面、文档、命令行里的"角色" SHALL 只指能领任务的身份；托管任务用的 `config/roles/` 在界面和文档上 MUST 称为"执行配置"。托管任务的合同、执行配置的文件位置与行为不变。

#### Scenario: 托管任务页
- **WHEN** 使用者打开一张托管任务的任务页
- **THEN** 页面写"执行配置与执行器"，不出现把执行配置称为"角色"的文字

#### Scenario: 托管任务不受影响
- **WHEN** 本变更前后分别用同一份托管合同建任务并由节点跑完
- **THEN** 两次的事件类型、合同内容、派工与结果一致

### Requirement: 角色凭据
使用者本人 SHALL 能在角色页或命令行为角色签发、列出、撤销凭据，其他身份调用这些接口 MUST 返回 403 `user_only`。中枢只保存凭据的摘要；明文只在签发时返回一次，同时写入数据目录 `state/credentials/<凭据编号>.token`（文件权限 0600）。人参与的角色签发的是代交凭据，记录里标明代使用者交；自动化角色签发的是角色凭据。两种凭据都能读、领、交、提问、报卡住、报失败，MUST NOT 能签收、退回或批准。撤销 MUST 立即生效：已经连着的会话下一次调用即被拒（401），并删除对应的凭据文件。

#### Scenario: 签发
- **WHEN** 使用者执行 `raindown role credential issue helper`
- **THEN** 输出凭据编号与凭据文件路径，文件权限为 0600；`raindown role show helper` 列出这份凭据，标明是代交凭据，不显示明文

#### Scenario: 列表里没有明文
- **WHEN** 签发后在角色页查看凭据列表，并读 `state/hub-tokens.json`
- **THEN** 列表和文件里都只有编号、摘要与时间，没有明文

#### Scenario: 撤销后连着的会话
- **WHEN** 角色会话已经成功调过一次 `task_list`，使用者在角色页撤销这份凭据，会话再调用 `task_list`
- **THEN** 凭据文件已随撤销删除，会话每次调用现读凭据文件，返回 `credential_missing`，中枢收不到请求；拿撤销前读出的凭据直接请求中枢返回 401 `unauthorized`；账本没有新增事件

#### Scenario: 角色凭据签收
- **WHEN** 用角色凭据直接调用签收接口
- **THEN** 返回 403，账本不新增事件

### Requirement: 角色身份不能被声明
账本与接口里角色的身份写作 `role:<标识>`。这个前缀 MUST 只能由角色凭据认定：使用者令牌用请求头声明 `role:*` 返回 403 `reserved_actor`；角色凭据声明别的身份（含 `user`）返回 403 `actor_mismatch`；`raindown hub token issue` 不能签发 `role:*` 身份。

#### Scenario: 使用者令牌冒充角色
- **WHEN** 用使用者令牌带 `X-Raindown-Actor: role:helper` 领取一张任务
- **THEN** 返回 403 `reserved_actor`，任务保持 `queued`

#### Scenario: 角色凭据冒充本人
- **WHEN** 用角色凭据带 `X-Raindown-Actor: user` 调用任务列表
- **THEN** 返回 403 `actor_mismatch`
