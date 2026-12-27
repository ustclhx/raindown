# role-identity 增量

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
登录签发的凭据（见 bot-connect）SHALL 与手动签发的列在一起，用同样的办法撤销，编号、类别固定、代交标记和删除角色时的处理都相同。"角色凭据"一条里关于明文和凭据文件的规则只管手动签发的：登录签发的 MUST NOT 有明文文件，也 MUST NOT 在任何页面或命令里显示令牌。

#### Scenario: 两种都在列表里
- **WHEN** 角色有一份手动签发的和一份登录签发的凭据，使用者打开角色页、执行 `raindown role show`，再撤销登录签发的那份
- **THEN** 两处都列出两份，登录的那份写明是哪个工具、什么时候接上、最近什么时候来过，没有文件路径；撤销后它的下一次调用是 401，另一份照常
