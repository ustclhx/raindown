## MODIFIED Requirements

### Requirement: 角色对象
系统 SHALL 支持两类角色：自动化的（`automated`）和人参与的（`human`，人带着的 agent）。每个角色由数据目录下 `config/principals/<标识>.yaml` 一个文件定义，包含：显示名、类别、负责人、能进的项目（1–64 个）、另开的能力（本期只有"建交付任务" `task_create`）、领取时长（分钟，5–10080，缺省 120）、可选的叫醒方式 `wake`（见 role-wake：调用一个地址或执行一条本机命令，以及通知后多久没来领就转给使用者 `pickup_minutes`；不写表示自己来）。标识为 2–24 个小写字母、数字或连字符、以字母开头，不得是保留身份，也不得是命令行子命令名（`list`、`show`、`add`、`edit`、`remove`、`credential`、`config`、`trial`、`start`）。负责人本期 MUST 是使用者本人，两类角色都必须记录。使用者本人不是配置出来的角色，仍以使用者令牌和网页会话行事。文件格式严格，未知键、不合法的值、不存在的项目 MUST 报告文件与字段，该角色不生效。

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
