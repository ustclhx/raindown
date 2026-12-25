## MODIFIED Requirements

### Requirement: 页面内容
中枢 SHALL 在 `/ui/inbox` 提供一个页面，按级别分组列出未关闭的条目。每个条目显示：workspace、标题、正文、输出片段、时间，以及操作按钮。用户的操作通过同一套收件箱操作执行，执行后页面局部刷新。

#### Scenario: 在页面上批准
- **WHEN** 用户在页面上点击某个审批条目的"批准"
- **THEN** 对应任务收到批准，条目从列表中移除，Telegram 中的消息同步更新

#### Scenario: 登录后先到看板
- **WHEN** 使用者打开登录链接，或直接打开 `/ui`
- **THEN** 到达 `/ui/board`；"全部提醒"从看板"等你"的页头进入
