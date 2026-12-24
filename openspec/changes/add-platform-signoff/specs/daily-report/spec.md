# daily-report

## ADDED Requirements

### Requirement: 自动完成里没等到回答的
日报列自动完成的任务时，bot 提过问、没在 Raindown 等到回答就交了的，SHALL 注明"bot 提过问，没在 Raindown 等到回答"并附上那一问，有几问时附最后一问并写明一共几问。日报事件 MUST 只记任务编号与提问的序号，文字现取。

#### Scenario: 没等回答就完成
- **WHEN** 昨天一张普通任务提问后没等到回答就交单并自动完成
- **THEN** 日报在它的标题后注明并附上那一问，使用者能点进去退回

#### Scenario: 都答过
- **WHEN** 提问在 Raindown 里答过之后才交单
- **THEN** 日报里这张任务的写法与现在相同
