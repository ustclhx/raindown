# platform-progress

## MODIFIED Requirements

### Requirement: 同一件事只显示一处
事项里带有存在的 Raindown 任务编号时，系统 SHALL 把它显示在那张任务下面，MUST NOT 另起一行，MUST NOT 据此改动任务状态；核对过的本人签收另有规则（见 platform-signoff）。

#### Scenario: bot 给 Raindown 任务建了事项
- **WHEN** 事项的链接里带着任务编号
- **THEN** 看板上只有那张任务，卡片里附一行平台上的进展

#### Scenario: 关联的任务没显示出来
- **WHEN** 事项关联的任务已完成很久、不在看板上，而平台上正在等本人回答
- **THEN** 这个事项单独出现在"等你"

### Requirement: 平台进度只给本人
平台事项的内容 MUST 只给使用者本人看，角色、助手和任务会话 MUST NOT 读到，本人在签收题里写的修改意见除外，它作为退回原因给持有人看；显示前 SHALL 遮蔽疑似密钥。

#### Scenario: 角色读取
- **WHEN** 角色凭据请求平台进度
- **THEN** 被拒绝，返回里没有任何 bot 名字或标题
