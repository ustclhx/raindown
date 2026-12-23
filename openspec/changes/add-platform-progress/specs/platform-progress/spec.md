# platform-progress

## ADDED Requirements

### Requirement: 只读地汇总平台上的事项
系统 SHALL 按 bot 登记里的只读命令和字段对照，每分钟读一次平台上的事项并显示在看板上，MUST NOT 经过 bot 或模型，MUST NOT 改动平台。代码 MUST NOT 按平台名称分支。

#### Scenario: 在平台上直接派的活
- **WHEN** 使用者在平台上直接给 bot 派了一件活，bot 建了事项
- **THEN** 下一轮之后看板上出现它，写明是哪个 bot、在等谁、去哪里处理，bot 没有为此多说一个字

#### Scenario: 在平台上关掉
- **WHEN** 事项在平台上关闭
- **THEN** 下一轮之后看板把它归到最近完成，不要求使用者在 Raindown 再做任何操作

#### Scenario: 两种不同的输出
- **WHEN** 两个平台的输出结构不同，各写各的对照
- **THEN** 都能正确显示，不需要改代码

### Requirement: 同一件事只显示一处
事项里带有存在的 Raindown 任务编号时，系统 SHALL 把它显示在那张任务下面，MUST NOT 另起一行，MUST NOT 据此改动任务状态。

#### Scenario: bot 给 Raindown 任务建了事项
- **WHEN** 事项的链接里带着任务编号
- **THEN** 看板上只有那张任务，卡片里附一行平台上的进展

#### Scenario: 关联的任务没显示出来
- **WHEN** 事项关联的任务已完成很久、不在看板上，而平台上正在等本人回答
- **THEN** 这个事项单独出现在"等你"

### Requirement: 读不到要说清楚
读取失败、格式不对或状态不认识时，系统 MUST 保留上一份并写明最后同步时间与原因，MUST NOT 把读不到显示成没有活。恢复后 SHALL 自动补上。

#### Scenario: 平台程序没开
- **WHEN** 命令连续失败
- **THEN** 看板保留上次的内容，写明最后同步时间；连续 30 分钟后日报提一次

#### Scenario: 第二页失败
- **WHEN** 没关的事项分两页，第二页读取失败
- **THEN** 这一轮整份不收，看板与上一轮相同并写明没更新

#### Scenario: 很多已关闭的事项
- **WHEN** 最近关闭了 500 件，另有一件等本人回答
- **THEN** 等本人的那件照常显示

### Requirement: 平台进度只给本人
平台事项的内容 MUST 只给使用者本人看，角色、助手和任务会话 MUST NOT 读到；显示前 SHALL 遮蔽疑似密钥。

#### Scenario: 角色读取
- **WHEN** 角色凭据请求平台进度
- **THEN** 被拒绝，返回里没有任何 bot 名字或标题
