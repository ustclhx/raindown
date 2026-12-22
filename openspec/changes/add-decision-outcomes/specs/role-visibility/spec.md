## ADDED Requirements

### Requirement: 成效接口的守卫
接口 `outcomes-list`（`GET /v1/outcomes`）与 `outcomes-show`（`GET /v1/outcomes/:id`）SHALL 登记进接口清单和守卫表，每行九格实际发请求：使用者 200；降级身份、普通绑定、唤醒 403 `user_only`；节点 403 `scope_denied`；派工、角色凭据、接入密钥 403 `forbidden`；不带令牌 401。被拒的格子操作调用次数为 0。角色的工具清单里 MUST NOT 出现成效相关的工具。

#### Scenario: 守卫表里的成效接口
- **WHEN** 跑守卫测试
- **THEN** 两行十八格全部按上面断言通过；把其中一行从守卫表里删掉时测试失败并写明该怎么补

### Requirement: 角色读到的成效
角色经 `kb_get` 读到的决策成效 SHALL 只含编号、状态、结论、判定日、是否补判、截断原因与结论一句话；看不到的决策与不存在相同，成效也看不到。度量只能指向同项目的内部数据源，所以成效的说法里不会出现外部数据源。

#### Scenario: 同一请求两份库
- **WHEN** 同一个角色对同一条决策 `kb_get`，一份库里这条决策有一份已判的度量、另一份库里没有
- **THEN** 两份返回除 `outcomes` 外逐字节相同；有成效的那份 `outcomes` 只含上面列的字段
