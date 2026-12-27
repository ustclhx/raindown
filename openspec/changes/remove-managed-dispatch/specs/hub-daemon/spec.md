## ADDED Requirements

### Requirement: 只有本人能做的操作
回复任务、签收与退回交付任务的结果单、换手、管理角色与角色凭据、处理收件箱条目（"收起自己发起的条目"除外）、读取密钥、管理 token 这几类接口，中枢 SHALL 校验请求身份为 `user`，否则 MUST 返回 403，错误码为 `user_only`（角色凭据先被默认拒绝挡下，返回 `forbidden`），并且不产生任何事件。用户 token 声明了 `user` 以外的身份时，按声明的身份处理。交付任务的取消与重试只接受 `user`；领取与上报接受 `user` 和看得到这张任务的角色，由交付服务统一检查，已有的上游作用域错误优先返回。

#### Scenario: 冒用身份签收
- **WHEN** 用户 token 带 `X-Raindown-Actor: claude` 调用 `POST /v1/tasks/<id>/accept` 或 `/return`
- **THEN** 都返回 403 `user_only`，账本不新增事件

#### Scenario: 冒用身份换手
- **WHEN** 用户 token 带 `X-Raindown-Actor: claude` 调用 `POST /v1/tasks/<id>/handoff`
- **THEN** 返回 403 `user_only`，账本不新增事件

#### Scenario: AI 替使用者回答
- **WHEN** 用户 token 声明 `X-Raindown-Actor: codex` 调用 `POST /v1/tasks/<任务>/reply` 回答一条提问
- **THEN** 返回 403，错误码为 `user_only`，任务仍处于 `blocked(question)`

## MODIFIED Requirements

### Requirement: Token 认证
除健康检查外，所有 API 都 MUST 携带 `Authorization: Bearer <token>`。认证失败返回 401，且不泄露任何账本内容。请求的操作者身份 SHALL 由 token 决定：
- `state/hub.token`（首次启动时生成，权限 0600）是 `user` 的 token；持有者可以用 `X-Raindown-Actor` 声明一个非 `user` 的身份，不声明时身份为 `user`；
- 没有签发普通令牌的命令和接口；登记表里以前签的普通令牌仍绑定一个非 `user` 的操作者，中枢只保存其摘要，使用时身份固定为绑定的操作者，`X-Raindown-Actor` 与之不一致时 MUST 返回 403，错误码为 `actor_mismatch`；以前签给节点（`node:<标识>`）的令牌调用任何需认证接口 MUST 返回 403 `scope_denied`，仍能列出和撤销；令牌登记表的严格校验不再认识 `remote` 字段，带它的记录（不论值和是否已撤销）使校验失败、中枢拒绝启动，失败说明按问题位置指出这几条记录的编号，并要求先备份登记表、再把这几条记录整条删掉，MUST 不建议只删掉字段——那会让原来在本机端口被拒的旧凭据变成可用；中枢不自动改写登记表；
- `raindown role credential issue <标识>` 签发的角色凭据绑定一个角色，令牌登记表保存编号、身份、类别、代交标记、时间和摘要，不存明文，明文另写进本机的凭据文件；使用它时身份固定为 `role:<标识>`，声明别的身份 MUST 返回 403 `actor_mismatch`；请求带的预期角色头与凭据所属角色不同，或非角色凭据带了预期角色头，MUST 返回 403 `role_mismatch`；角色文件不在、不合法或类别与登记的不一致时返回 403 `role_unavailable`；经角色页或命令行删除角色时，先让它的凭据全部失效并写进登记表，成功后才删角色文件；同一份角色凭据既可配给本机角色会话（读凭据文件），也可配给网络客户端（放进请求头）；
- 使用者为数据源签发的接入密钥（明文前缀 `fhk_`）绑定一个数据源，令牌登记表保存编号、身份 `key:<编号>`、数据源标识与签发时的项目和来源、时间和摘要，明文另写进本机 0600 文件；普通令牌、角色凭据、接入密钥三种记录互斥，身份前缀与种类 MUST 双向一致；中枢启动清理孤立明文文件时按种类处理，MUST NOT 删除仍有效的接入密钥文件；接入密钥只能调用收数据口、只能写它绑定且快照一致的数据源，其他需认证接口返回 403 `forbidden`；
- 被 `raindown hub token revoke`、`raindown role credential revoke` 或 `raindown source key revoke` 撤销的 token MUST 立即失效：两个入口走同一个撤销处理，撤销角色凭据时随后删除它的凭据文件。之后直接带旧值请求返回 401 `unauthorized`；凭据文件已删除时，本机角色会话在本地报 `credential_missing`、不发请求；文件没删掉时，会话照常读到旧值，请求被中枢以 401 拒绝；网络客户端的下一次请求返回 401 `unauthorized`（它启动时已读进请求头的旧值同样被拒）。

#### Scenario: 缺少 token
- **WHEN** 不带 token 请求 `GET /v1/tasks`
- **THEN** 返回 401，错误码为 `unauthorized`

#### Scenario: 绑定 token 冒充用户
- **WHEN** 使用一份测试夹具直接写入登记表的普通本机绑定（历史记录，现行签发已不能生成）请求，并在请求头中声明 `X-Raindown-Actor: user`
- **THEN** 返回 403 `actor_mismatch`，不产生任何事件

#### Scenario: 登记表里有远程令牌
- **WHEN** 三组登记表分别有一条 `remote: true`、一条 `remote: false`、一条已撤销且带 `remote` 的记录，启动中枢
- **THEN** 三组都拒绝启动，错误码 `invalid_hub_tokens`，说明列出那条记录的编号并写明备份后删掉整条记录；登记表文件逐字节不变

#### Scenario: 照说明恢复后旧凭据仍无效
- **WHEN** 登记表里有一条原先因 `remote: true` 在本机端口被拒、未撤销的有效记录，和一条无关的角色凭据记录；启动被拒后，使用者照说明备份并删掉前者整条记录，再启动
- **THEN** 启动成功；前者原来的值请求 `GET /v1/tasks` 仍是 401 `unauthorized`；角色凭据照常可用

#### Scenario: 不能再签远程令牌
- **WHEN** 执行 `raindown hub token issue node:mac2`，带或不带 `--remote`，再用使用者令牌请求 `POST /v1/hub/tokens`
- **THEN** 前者是未知命令、退出码 2，后者 404；登记表不变

#### Scenario: 撤销后失效
- **WHEN** 用户运行 `raindown hub token revoke <id>` 之后，再用该 token 请求 `GET /v1/tasks`
- **THEN** 返回 401，错误码为 `unauthorized`

#### Scenario: 用旧的令牌命令撤销角色凭据
- **WHEN** 用户对一份角色凭据运行 `raindown hub token revoke <id>`
- **THEN** 结果与 `raindown role credential revoke` 相同：登记表里这份凭据失效，凭据文件被删除；打开真实的角色详情页，这份凭据显示为已撤销、没有撤销按钮，有效凭据数减一

#### Scenario: 角色凭据冒充用户
- **WHEN** 用角色凭据请求任务列表并声明 `X-Raindown-Actor: user`
- **THEN** 返回 403 `actor_mismatch`，不产生任何事件

#### Scenario: 普通令牌冒用接入密钥身份
- **WHEN** 令牌登记表里有一条普通令牌记录的身份是 `key:abc`
- **THEN** 中枢拒绝启动，说明指出这条记录的编号与"身份前缀与种类不一致"

#### Scenario: 以前的节点令牌
- **WHEN** 登记表里有一条以前签给 `node:mac1` 的有效记录，用它请求任务列表；使用者随后撤销它再请求一次
- **THEN** 第一次返回 403 `scope_denied`，说明写明这份令牌已经停用、请撤销；撤销后返回 401 `unauthorized`

### Requirement: launchd 托管
`raindown daemon install` SHALL 在 `~/Library/LaunchAgents/` 安装中枢这一个 launchd 任务，设置为开机启动、崩溃后自动重启，日志写入 `state/logs/`。`raindown daemon uninstall` MUST 停止并移除它，不触碰账本。`raindown daemon status` 报告它是否在运行、中枢健康状况、最近一次备份的时间，以及当前终端与常驻服务各自用的数据目录。

#### Scenario: 崩溃后自动恢复
- **WHEN** 中枢进程被 `kill -9`
- **THEN** launchd 在数秒内重新拉起中枢，重启后账本完整，角色的领取按原定截止时间继续有效

### Requirement: launchd 旧标签迁移
install SHALL 检测不再使用的 `dev.flow.hub`、`dev.flow.node`、`dev.raindown.node` plist，先 bootout 再删除，报告清理结果，再安装新标签；status、uninstall SHALL 同时识别旧标签。新 plist SHALL 使用 RAINDOWN_HOME。装完只剩 `dev.raindown.hub` 一个服务。

#### Scenario: 旧服务重装
- **WHEN** 安装前存在旧标签的 plist
- **THEN** 旧服务停止、旧 plist 删除，输出说明；新服务使用 `dev.raindown.hub` 标签

#### Scenario: 以前装过节点服务
- **WHEN** 装过中枢和节点两个服务的电脑升级后运行 `raindown daemon install`
- **THEN** 节点服务停止、它的 plist 删除，输出说明；只剩中枢一个服务，账本不变

### Requirement: 角色相关的定时检查
中枢 SHALL 每 30 秒检查一次角色领取是否到期，用可注入时钟的定时调度；中枢重启后第一次检查在启动完成后立即进行。一次检查里每张任务的判断用同一个时刻，到了截止时间（含恰好相等）即算到期。

#### Scenario: 中枢停机期间到期
- **WHEN** 角色领取后中枢停机，重启时截止时间已过
- **THEN** 启动完成后立即写入领取到期事件，任务进"等你"

### Requirement: 事件流的订阅与续传
中枢 SHALL 通过 SSE 提供事件流（`GET /v1/events?after=<seq>`）。客户端断线重连时带上最后收到的序号，MUST 能从断点继续，不丢失、不重复。事件流 MUST 按身份过滤：使用者本人收到全部事件；角色凭据与接入密钥不能订阅（403 `forbidden`）；非本人收不到收件箱事件，后面的事件照常送达；非本人收到的结果单事件去掉提交键与内容摘要；非本人收到的带外部标记的自由文字（实时、补发和单条读取都一样）经外部内容出口换成固定提示和编号（见 provenance）。

#### Scenario: 断线重连
- **WHEN** 客户端收到序号 10 后断开，在此期间产生了序号 11、12 两条事件，然后客户端以 `after=10` 重连
- **THEN** 客户端依次收到 11 与 12，之后继续接收新事件

#### Scenario: 角色订阅
- **WHEN** 角色凭据请求 `GET /v1/events`
- **THEN** 返回 403 `forbidden`

#### Scenario: 降级身份订阅时跳过收件箱事件
- **WHEN** 使用者令牌带 `X-Raindown-Actor: claude` 订阅，补发里连着 502 条收件箱事件，之后有一条任务事件；实时又来一条收件箱事件和一条任务事件；断开后用最后收到的序号重连
- **THEN** 两条任务事件都按序收到、各一次，没有任何 `inbox.*` 事件；不带请求头订阅时全部收到

## REMOVED Requirements

### Requirement: 只有用户能做的操作
**Reason**: 里面有只讲旧的自动派活的场景，整条重写。
**Migration**: 见本能力新增的"只有本人能做的操作"。
