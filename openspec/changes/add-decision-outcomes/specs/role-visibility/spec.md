## ADDED Requirements

### Requirement: 成效接口的守卫
接口 `outcomes-list`（`GET /v1/outcomes`）与 `outcomes-show`（`GET /v1/outcomes/:id`）SHALL 登记进接口清单和守卫表，每行九格实际发请求：使用者 200；降级身份、普通绑定、唤醒 403 `user_only`；节点 403 `scope_denied`；派工、角色凭据、接入密钥 403 `forbidden`；不带令牌 401。被拒的格子操作调用次数为 0。角色的工具清单里 MUST NOT 出现成效相关的工具。

#### Scenario: 守卫表里的成效接口
- **WHEN** 跑守卫测试
- **THEN** 两行十八格全部按上面断言通过；把其中一行从守卫表里删掉时测试失败并写明该怎么补
