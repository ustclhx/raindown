## MODIFIED Requirements

### Requirement: 命令
bot SHALL 支持以下命令：
- `/inbox`：列出未关闭的条目；
- `/status`：中枢与渠道的状态、任务数和未处理的提醒数；
- `/capture <内容>`：随手记，写入 `raw/inbox/`，来源为 `telegram`。

#### Scenario: 手机上随手记
- **WHEN** 用户发送 `/capture 东方站可以加日语`
- **THEN** `raw/inbox/` 新增一条来源为 `telegram` 的记录，bot 回复确认

#### Scenario: 发送已删掉的命令
- **WHEN** 用户发送 `/ask demo 补 README`
- **THEN** bot 按不认识的命令回复帮助，账本不新增事件
