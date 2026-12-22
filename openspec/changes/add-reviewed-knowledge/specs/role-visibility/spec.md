## MODIFIED Requirements

### Requirement: 角色的知识范围
角色经 `kb_search`、`kb_get` 读知识时，可见范围 SHALL 是角色的项目；`ws/global` 只在角色的项目里写了它时才可见；一条条目只有归属在可见范围里才可见，没写归属的按 `ws/global` 处理。看不到的条目在检索里不出现，`kb_get` 返回与不存在相同的 `not_found`。本期角色 MUST NOT 读到日志（journal）：检索不命中日志，`kb_get` 读日志返回与不存在相同的 `not_found`。外部调研只对能读外部内容的角色在范围内可见，对其他角色与不存在相同（见 `research-isolation`）。是否排除日志与外部调研 MUST 按中枢由认证结果生成的来源（派工或角色）与角色文件决定，不能从可见项目集合推断，也不能由请求传入。角色不能调用字段查询。派工令牌的知识范围与读日志的行为不变，外部调研对派工令牌不存在。

#### Scenario: 读别的项目的条目
- **WHEN** 角色只有 `ws/demo`，分别 `kb_get` 一条属于 `ws/demo-other` 的条目和一个不存在的条目
- **THEN** 两次返回相同的 `not_found`；`kb_search` 能命中那条条目正文的词时，结果里也没有它

#### Scenario: 项目多的角色
- **WHEN** 角色能进 20 个项目，知识库里有一条属于其中一个项目的内部知识和一条属于范围外项目的内部知识
- **THEN** 检索和 `kb_get` 都能读到第一条，都读不到第二条；派工令牌对同一批条目（含没写归属的条目）的检索、字段查询和读取结果按任务项目与 `ws/global` 过滤

#### Scenario: 日志不给角色
- **WHEN** 当天的日志里有一段标了 `ws/demo`；能进 `ws/demo` 和 `ws/global` 的角色检索这段里的词，并 `kb_get` 这篇日志；一张 `ws/demo` 任务的派工令牌（可见集合同样是 `ws/demo`、`ws/global`）做同样的调用
- **THEN** 角色的检索结果里没有这篇日志，`kb_get` 返回与不存在相同的 `not_found`；派工令牌照旧能读到它可见的段落

#### Scenario: global 的条目
- **WHEN** 角色的项目里没有 `ws/global`，检索一条只属于 global 的条目
- **THEN** 检索结果里没有它；给角色加上 `ws/global` 后再检索，下一次就能搜到

## ADDED Requirements

### Requirement: 知识接口的守卫格子
守卫表 SHALL 登记外部调研写入接口 `POST /v1/kb/research`：使用者 200，降级身份、普通绑定、唤醒、派工、接入密钥 403 `forbidden`，节点 403 `scope_denied`，不带令牌 401，角色凭据按范围放行（要求 `kb_research` 能力、能读外部内容、项目在范围内），有可见范围用例。接口清单因此在第 4 步全部合并后的基数上加 1 项、按范围放行加 1 项（按第 4 步规划是 79 项、17 项、711 格，以第 7 节实测为准）。`kb-search`、`kb-get`、建议各接口只改请求与响应模式，格子不变；`kb-search` 的 `research` 字段、`kb-get` 的外部调研分支、建议详情的 `kb_diff` 分支登记为"走外部内容出口"。

#### Scenario: 外部调研写入接口的格子
- **WHEN** 跑守卫测试
- **THEN** `POST /v1/kb/research` 一行九格都实际发请求并按上面断言；被拒的格子写入函数调用次数为 0，`brain` 没有新提交
