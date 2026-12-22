## MODIFIED Requirements

### Requirement: Raindown 写入前扫描
系统 SHALL 在任何写入（journal、随手记、本人直接写知识、知识差异的提出与批准、外部调研）落盘或入账之前扫描待写内容；发现疑似密钥时 MUST 拒绝写入，并返回错误说明，错误信息 MUST NOT 回显密钥原文。

#### Scenario: agent 在 journal 里粘贴了 key
- **WHEN** 操作者 `codex` 追加的 journal 正文中包含一个疑似 API key
- **THEN** 写入被拒绝，返回的错误只给出位置和类型，不包含 key 本身

#### Scenario: 外部调研里夹了 key
- **WHEN** 有资格的角色写的外部调研正文里有一个疑似 API key（测试里运行时拼接）
- **THEN** 返回 `secret_detected`，`brain` 没有提交，错误里没有这段原文

### Requirement: 密钥引用语法
配置与知识条目中需要引用密钥时 SHALL 使用 `secret://<路径>` 形式，例如 `secret://cloudflare/zone-example`。校验 SHALL 能识别这种引用，并且 MUST NOT 把它当作疑似密钥。本能力不负责解析引用。

#### Scenario: 数据源条目引用密钥
- **WHEN** 记录数据源账号的某个 `type: resource`、`resource_kind: account` 的内部知识中写有 `credential: secret://stripe/readonly`
- **THEN** 校验和扫描都通过，该引用在条目中原样保留
