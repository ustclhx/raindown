## MODIFIED Requirements

### Requirement: 命令
bot SHALL 支持以下命令：
- `/inbox`：列出未关闭的条目；
- `/status`：中枢与节点状态，以及运行中和卡住的任务数；
- `/capture <内容>`：随手记，写入 `raw/inbox/`，来源为 `telegram`。

#### Scenario: 手机上随手记
- **WHEN** 用户发送 `/capture 东方站可以加日语`
- **THEN** `raw/inbox/` 新增一条来源为 `telegram` 的记录，bot 回复确认

#### Scenario: 发送已删掉的命令
- **WHEN** 用户发送 `/ask demo 补 README`
- **THEN** bot 按不认识的命令回复帮助，账本不新增事件

## REMOVED Requirements

### Requirement: `/ask` 唤醒 supervisor
**Reason**: 没有主管可唤醒。
**Migration**: 建任务用网页、命令行或自己的 agent。
