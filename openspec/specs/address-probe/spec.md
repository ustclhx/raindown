# address-probe Specification

## Purpose

规定中枢内置的唯一一个固定地址读取器：只读数据源里登记的地址、怎么发请求、怎么读响应、结果怎么分类，使中枢能自己做健康探测和取证，又不会变成可以被驱动去抓任意网址的请求来源。

## Requirements

### Requirement: 只读登记过的地址
读取器 SHALL 只读内部数据源文件里 `probe.url` 登记的地址（`http:` 或 `https:`，不带用户名密码与片段），按 `probe.every_minutes`（只能取 1、2、3、4、5、6、10、12、15、20、30、60、120、180、240、360、720、1440）定时探测。读取器另一个调用者是交付的中枢取证（delivery-tasks"中枢取证"），它同样只读所指数据源登记的这个地址，约定里只有数据源标识。任何接口、工具、任务内容、交付约定、采样都 MUST NOT 能让读取器请求别的地址。本机与内网地址允许（地址只能由使用者本人登记）。

#### Scenario: 没有能指定地址的入口
- **WHEN** 守卫测试列出全部接口的请求模式
- **THEN** 除数据源的新建与修改（本人专用）外，没有任何请求字段会成为读取器的目的地址

### Requirement: 探测请求的做法
每次探测 SHALL 用 `GET`、不带请求体，请求头只有 `User-Agent: raindown-probe/<版本>`、`Accept: */*`、`Accept-Encoding: identity`，登记了 `authorization: secret://<路径>` 时另带 `Authorization: Bearer <密钥值>`（只允许 https 或数字回环地址，规则同叫醒）。地址只解析一次，判断与发送用同一个解析结果；明确直连，不经任何代理环境变量；不跟随跳转；总超时 10 秒（含读响应体）；不重试。只有登记了 `expect_text` 时才读响应体，最多 64 KiB、到上限立即断开、不解压，只判断是否包含这段文字；响应头和响应内容 MUST NOT 被保存、记进日志或出现在任何响应里。中枢停止时取消在途探测，不写被取消的那次结果。

#### Scenario: 设了代理环境变量
- **WHEN** 中枢进程设了 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`，探测一个本机靶子
- **THEN** 请求直达靶子，代理收不到任何连接

#### Scenario: 对方跳转
- **WHEN** 靶子回 302 指向另一个地址，`expect_status` 是缺省
- **THEN** 不请求跳转目标；这次探测失败，结果码 `http_302`

#### Scenario: 超大响应
- **WHEN** 登记了 `expect_text: ok`，靶子回 200 并持续发送 10 MiB 不含 ok 的内容
- **THEN** 读到 64 KiB 即断开，结果码 `text_missing`；内存里不保留内容；采样、日志、网页、命令行里都找不到靶子发的标记串

#### Scenario: 压缩的响应
- **WHEN** 登记了 `expect_text`，靶子不顾 `identity` 回了 `Content-Encoding: gzip`
- **THEN** 不解压，结果码 `encoding_unsupported`

### Requirement: 探测结果
计划探测、本人手动探测及交付取证 MUST 在出发和返回时核对源快照与地址、期望状态和期望文字的判据摘要。返回时文件缺失或不一致，普通探测丢弃、取证记没测成（`source_changed`）。首尾一致视为未变。通过核对的计划探测和本人手动探测 SHALL 各写一条采样（交付取证不写采样）（写入者为中枢）：状态、结果码、HTTP 状态码、用时（同时作为数值）、是否命中期望文字、读了多少字节。状态码在 `expect_status`（缺省 200–299）里且（登记了时）包含期望文字为 `ok`；对方的错误（`http_<码>`、`text_missing`、`encoding_unsupported`、`timeout`、`refused`、`dns_not_found`、`tls_error`、`reset`、`unreachable`）为 `fail`；本机原因没测成（`secret_missing`、本机网络不可用 `local_network`）为 `unknown`，算监测中断，不算对方出错。

#### Scenario: 密钥缺失
- **WHEN** 登记的 `authorization` 在密钥库里取不到
- **THEN** 不发请求，采样状态 `unknown`、结果码 `secret_missing`；数据源显示"监测中断"

#### Scenario: 本机断网
- **WHEN** 探测时发送函数报本机网络不可用
- **THEN** 采样状态 `unknown`、结果码 `local_network`，不算失败

### Requirement: 再探一次
使用者本人 SHALL 能立即探测一次（网页数据源页按钮、`raindown source probe <标识>`、本人专用接口），按同样的做法写一条采样、按同样的规则求值，返回结果码和用时，不返回响应内容；命令行为这一次单独等待最多 15 秒。没有探测设置的数据源返回 409 `probe_not_configured`。角色不能触发探测。

#### Scenario: 改完地址立刻验证
- **WHEN** 使用者把探测地址改成一个回 503 的地址后点"再探一次"
- **THEN** 页面显示"对方回了 503"和用时，数据源最近一条采样是这次的失败

### Requirement: 采样记下探测判据
计划探测与本人手动探测写的采样 SHALL 在探测细节里多记一项 `criteria`：这次探测出发与返回时核对过的判据摘要（与已有的核对同一个值）。它只用于认出"探测的地址或期望中途改过"，不出现在角色看到的数据里，不随逐条采样进账本；定下时单独保存配置判据摘要。升级前写的采样没有这一项。

#### Scenario: 改地址前后
- **WHEN** 本人在两次计划探测之间改了探测地址
- **THEN** 前后两条采样的 `criteria` 不同；只改探测间隔时相同

#### Scenario: 角色查数据
- **WHEN** 开了 `data_query` 的角色查这个探测数据源
- **THEN** 返回里不带 `criteria`
