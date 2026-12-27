## ADDED Requirements

### Requirement: 已知密钥值写出前遮掉
中枢解析出的每个密钥值 SHALL 加入一份只在内存中的脱敏名单。账本事件载荷、任务结果、日志和渠道外发内容在写出前 MUST 把名单中的值替换为 `[secret:<路径>]`；这一步与 gitleaks 的疑似密钥扫描同时进行。

#### Scenario: 上报里带了密钥值
- **WHEN** 角色报卡住的说明里出现了 Telegram bot token 的值
- **THEN** 写入账本的说明中，该值变为 `[secret:telegram/bot-token]`

## REMOVED Requirements

### Requirement: 已知密钥值的脱敏
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"已知密钥值写出前遮掉"。
