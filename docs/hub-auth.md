# 中枢鉴权与操作者身份

## 令牌和角色凭据

| token | 位置 | 身份 |
|---|---|---|
| user token | `state/hub.token`（0600，首次启动生成） | `user`；可用 `X-Raindown-Actor` 降级为 AI 身份 |
| 绑定 token | 以前签发的，`fht_` 前缀；现在不再签发 | 固定为签发时绑定的 actor |
| 角色凭据 | 为角色（能领任务的身份，`config/principals/<标识>.yaml`）签发，`fhr_` 前缀 | 固定为 `role:<标识>` |
| 接入密钥 | 为一个数据源签发给外部系统推数据用，`fhk_` 前缀（用 `raindown source key issue` 签发，见 [data-sources.md](data-sources.md)） | 固定为 `key:<编号>`，只能往签发时的那个数据源写数据 |

绑定 token、角色凭据与接入密钥的记录保存在登记表 `state/hub-tokens.json`（0600），每条只有：
`id`（`tok_` + 12 位十六进制）、`actor`、`sha256`（token 的摘要）、`issued_at`、`note`（可选）、
`last_used_at`、`revoked_at`，角色凭据另有 `role`（角色标识、签发时的类别、代交标记，以及签发时固定的
"能读外部内容"，没写按否），登录签发的角色凭据还标着 `login`（没有这一项就是手动签发的），填请求头接入签的还标着 `trial_first`（做通试一试之前，不带编号领取只给试一试；由中枢写，签发时填不了），接入密钥另有 `source`（签发时数据源的标识、项目与来源）。一条记录只能是这三种之一。
登录签发的那一条只用来判断"这份登录还在不在"，本身不能拿来认证，令牌另存，见下文"登录接入"。
接入密钥的明文和手动签发的角色凭据一样，另存在 `state/credentials/<编号>.token`。
登记表不存 token 明文。
手动签发的角色凭据，明文也只在签发时由中枢返回一次，并保存在数据目录的凭据文件 `state/credentials/<编号>.token`（文件 0600、目录 0700）里；命令行只显示编号和路径。本机角色会话只配这个文件的路径。网络方式每次请求都在 `Authorization: Bearer …` 里带凭据：Claude Code 和 Codex 的两条命令（“先试一试”和“平时干活”）从凭据文件读入环境变量，其他工具按各自的说明配置；把凭据填进配置文件后，那个文件里就有明文，不要提交。别的电脑上的 bot 请用平台的密钥栏，平台、有权限的程序和解密转发的一方都可能接触到凭据。

- 文件损坏时中枢拒绝启动（`invalid_hub_tokens`），不会静默清空记录。下面几种记录也按损坏处理：
  角色凭据的身份与所属角色不一致、代交标记与类别不一致；**没有角色字段、身份却是 `role:…`
  的普通记录**（以前能签发，现在不允许）；接入密钥的身份不是 `key:<它自己的编号>`、普通记录的身份却是 `key:…`、
  一条记录同时是角色凭据和接入密钥（说明里写"身份前缀与种类不一致"和这条记录的编号）。遇到这种情况，从 `state/hub-tokens.json` 里删掉这几条记录
  （或移走整个文件，之后重新签发需要的角色凭据和接入密钥）再启动中枢。
- **远程令牌已移除**：以前能签发带远程标注的令牌，现在不再支持。登记表里还留着这样的记录时（不论标注的值、
  是否已撤销），中枢拒绝启动（`invalid_hub_tokens`），说明里列出这几条记录的编号，登记表原样保留、不会被改动。
  无论标注的值和撤销状态，都请先备份 `state/hub-tokens.json`，再把说明里列出的这几条记录**整条移除**后启动。
  原来标注为 true 且未撤销的记录，如果只去掉标注，旧值就能以普通绑定身份使用；整条移除之后，旧值请求一律 401。
  确实还需要的，改签角色凭据。
- 写登记表、角色文件与凭据文件的操作在同一条写入队列里依次执行，定时刷新最近使用时间也走这条队列。
- 签发只有写盘成功才生效（才能用来认证）；写盘失败时这一条不存在。
- 撤销（`raindown hub token revoke`、`raindown role credential revoke`、删除角色都走同一个撤销过程）：
  先在内存中生效（带旧值请求立即 401），再写登记表，最后删掉角色凭据的凭据文件。写登记表失败时返回失败：
  "已在本次运行中失效，但没能写进登记表，中枢重启后可能恢复，请重试撤销"。之后的定时刷新或中枢停止时的落盘
  可能把撤销写进去，但这些写入同样可能失败，所以只能说"可能"：写入一直失败到中枢停止，重启后这份凭据又有效，
  需要重新撤销。凭据文件删不掉时撤销照样成功，并写明文件路径，请手动删除（本机会话还能读到旧值，但直接请求
  中枢一律 401）。登录签发的没有凭据文件，返回里的文件位置为空，撤销后它的令牌同样立即 401。经网络入口带旧值的请求同样立即 401；撤销停不了 bot 那边已经开始的运行。撤掉的是某个角色最后一份有效凭据时，两个撤销命令都列出它手里还要你处理的任务。
- 删除角色：先撤销它的全部凭据并写登记表（写不进就停下，角色文件保留，可重试）；上一次删除没清完的凭据文件
  这次一并清理。没能删掉的凭据文件逐个列出，请手动删除。
- 角色文件写在 `config/` 仓库里并提交，只提交这一个文件，其他文件的暂存内容不受影响。这个角色文件有已暂存的
  改动时，新建、修改、删除都停下（409 `role_file_staged`），请先提交或取消暂存；仓库检查不了时报
  `config_check_failed`，不改任何文件。保存的内容与已提交的一样时不增加提交。
- 中枢启动时只删凭据目录里名字符合 `<编号>.token`、`.<编号>.tmp`、且登记表里没有对应有效记录（角色凭据或接入密钥）的文件，
  不碰目录里的其他内容。
- 最近使用时间在内存中更新，最多每 30 秒落盘一次，中枢停止时也会再试一次；这些写入都可能失败，所以文档和界面
  都不承诺"正常关闭一定保存"。它的含义是"最近一次拿这份凭据来过"：只要请求带的是登记表里有效的凭据就会更新，
  即使这个请求随后因为预期角色不符被拒绝，所以不能把它说成"最近一次成功使用"。

### 能签发什么

只能签发两种：角色凭据用 `raindown role credential issue`（或网页角色页），接入密钥用 `raindown source key issue`。
普通绑定 token 不再签发。以前签发给别的电脑上的节点的（`node:<id>`）还留在登记表里，列得出、能撤销，但所有需要凭据的接口一律返回 403 `scope_denied`。

## 保留身份

| 身份 | 谁能用 |
|---|---|
| `user` | 只有 user token（不声明或声明恰好为 `user`） |
| `hub`、`scheduler`、`policy` | 只由中枢内部写事件时使用 |
| `unknown` | 历史占位，任何人都不能声明 |
| `node:*` | 以前的节点用的身份，现在什么也做不了 |
| `role:*` | 只由中枢按角色凭据认定；不能声明，也不能签发或绑定到普通 token |
| `key:*` | 只由中枢按接入密钥认定；不能声明，也不能签发或绑定到普通 token，不能写任何账本事件 |

user token 降级时不能声明上述任何一个（不区分大小写，包括 `node:*`、`role:*` 与 `key:*`），否则 403 `reserved_actor`。
`raindown mcp --actor` 写了保留名，启动时就拒绝。

## 鉴权判定

| token | `X-Raindown-Actor` | 结果 |
|---|---|---|
| 缺失 / 不认识 / 已撤销 | 任意 | 401 `unauthorized` |
| 任意有效 token | 格式不合法 | 400 `invalid_arguments` |
| user token | 不带、为空或 `user` | `user` |
| user token | 保留身份（不分大小写）、`node:*` 或 `role:*` | 403 `reserved_actor` |
| user token | 其他合法身份 | 该 AI 身份（只能降级） |
| 绑定 token | 与绑定身份不一致（包括 `user`） | 403 `actor_mismatch` |
| 绑定 token（`node:<id>`） | 不带或一致 | 403 `scope_denied` |
| 其他绑定 token | 不带或一致 | 绑定的身份 |
| 角色凭据 | 与 `role:<标识>` 不一致（包括 `user`） | 403 `actor_mismatch` |
| 角色凭据 | 不带或一致，但角色文件不在、不合法或类别与签发时不同 | 403 `role_unavailable` |
| 角色凭据 | 带 `X-Raindown-Expect-Role` 且不是这个角色 | 403 `role_mismatch` |
| 角色凭据 | 带 `X-Raindown-Expect-Role`，但 `X-Raindown-Role-Protocol` 没带或不是中枢现在这一版（升级后还没重开的会话） | 409 `client_outdated`，处理之前就拒绝 |
| 角色凭据 | 本次请求命中的接口不是唯一一个、或没有声明为按范围放行 | 403 `forbidden`（在读请求体之前） |
| 角色凭据 | 其余 | `role:<标识>` |
| 接入密钥 | 与 `key:<编号>` 不一致（包括 `user`） | 403 `actor_mismatch` |
| 接入密钥 | 带了 `X-Raindown-Expect-Role` | 403 `role_mismatch` |
| 接入密钥 | 本次请求命中的接口不是唯一一个写数据接口，或路径里的数据源不是签发时那个 | 403 `forbidden`（在读请求体之前） |
| 接入密钥 | 其余 | `key:<编号>` |
| 其他 token（user、绑定） | 带了 `X-Raindown-Expect-Role` | 403 `role_mismatch` |

摘要比较为常数时间：user token 与每一条绑定记录都比较，不提前退出。

身份为 `role:*` 或 `key:*` 的普通绑定记录在加载登记表时就拒绝启动（见上文），不会走到鉴权。

**角色凭据默认拒绝**（add-role-claims D4）：每个中枢接口在 `ENDPOINTS` 里声明 `role: 'deny' | 'scoped'`。
角色凭据的请求到达时，中枢取本次请求实际命中的全部路由，去掉中间件，按方法和原始路由模板去重；只有恰好
剩下一个模板、它登记在 `ENDPOINTS` 里且为 `scoped` 时才放行，与路由的注册顺序无关。按范围放行的接口包括：
会话绑定、任务列表、任务详情、领取、上报、建交付任务（还要角色开了建任务的能力，并且是这个项目的总入口）、知识检索、知识读取，
写外部调研（还要角色开了写外部调研的能力、能读外部内容），
写数据、查数据、列数据源（见 [data-sources.md](data-sources.md)），提建议（还要角色开了提建议的能力）、
列建议、看建议（只看自己提的，见 [suggestions.md](suggestions.md)），以及网络入口的 `POST /v1/mcp` 与
`GET /v1/mcp`（见下文"网络入口"）。登录接入的专用地址（`/v1/mcp/<码>`）也按范围放行，但只认在这个地址上
登录得到的令牌，手动签发的角色凭据拿来用是 401；地址没生成过、过期或已关闭是 404 `connect_address_invalid`。领取分两个接口：带编号的领指定的，领下一件（`POST /v1/tasks/claim-next`）只给角色。
放行之后，任务和知识再按角色自己的项目范围过滤：角色看不到的任务、知识条目，与根本不存在的返回逐字节相同，
不会泄露它存在；角色读不到工作日志。每次认证都现读角色文件，改了文件下一次调用就生效。
角色凭据对其余所有接口（包括换手、签收、退回、取消、回复、角色管理；不需要凭据的健康检查除外）一律返回 403 `forbidden`。

## 身份 × 接口

下面这张表由守卫表的共享数据 `hub/test/guard-table.ts` 生成（`bun run schemas:gen`），守卫测试
`hub/test/role-visibility-guard.test.ts` 在真实中枢上逐格核对：六种调用方各拿真实凭据请求每个接口（与 `ENDPOINTS`
一一对应），断言返回的状态码和错误码。每个接口的第一列同时写了名称和路由。六种调用方依次是：本人
（`state/hub.token`、不声明身份）、降级（user token 声明成 AI 身份）、绑定（普通绑定 token，现在不能再签发，
测试用登记表里的历史记录）、
角色（角色凭据）、接入密钥（测试用登记表里的记录）、无令牌。

读表时注意：

- `200`、`201` 是成功；`400`、`404` 的格表示这个身份**已经被放行**，只是测试发出的请求不完整或目标不存在
  （成功路径由别处的测试覆盖），不是被拒绝。
- 角色这一列：能用的只有会话绑定、任务列表与详情、领取、上报、建交付任务、知识检索与知识读取这八个接口，
  写数据、查数据、列数据源这三个数据接口，提建议、列建议、看建议这三个建议接口，写外部调研这一个接口，外加网络入口（`POST /v1/mcp` 成功；`GET /v1/mcp` 是 405，因为不开推送流）。网络入口那两行发的是合法的
  `tools/list`，只有角色凭据能用；任何调用方带了 `Origin` 请求头都是 403 `origin_not_allowed`（表里没有单列，见下文）。
  知识读取在角色那一格是 `404 not_found`，是因为测试请求的条目对它不可见，与不存在相同。建交付任务那一格
  是成功，因为测试里的角色开了建任务的能力、又是这个项目的总入口；没开时返回 403 `forbidden`，不是总入口时返回 403 `not_entry`。写数据、查数据那两格是成功，
  因为测试里的角色开了 `data_put`、`data_query`，并且列在那个数据源的写入名单里。提建议那一格是 201，
  因为测试里的角色开了 `task_propose`（提知识修改走同一个接口，要开 `kb_propose`）；建议只能由角色提，本人和其他调用方都是 403 `forbidden`。批准、驳回建议
  只给本人。写外部调研那一格是 `403 forbidden`，因为测试里的角色没开写外部调研的能力；开了、又能读外部内容的角色才放行。
- 专用地址那两行现在六种调用方都是 `404 connect_address_invalid`：还签发不出任何地址，在认证之前就回，不看带的是什么凭据。
  这里的 404 不表示已经放行。领下一件只给角色，本人和其他调用方是 `403 forbidden`。
- 接入密钥这一列：只能往签发时那个数据源写数据（写数据那一格 200）；路径换成别的数据源是 403 `forbidden`，
  数据源文件的项目或来源和签发时不一样了是 401 `unauthorized`。其余接口除健康检查和专用地址外一律 403 `forbidden`，
  被拒时账本不变。
- 健康检查不需要凭据，所以所有格都是 200。

<!-- 下面这张表由 bun run schemas:gen 从 packages/hub/test/guard-table.ts 生成，不要手改 -->
共 79 个接口，其中 20 个按范围放行，守卫逐一核对 474 格。

| 接口 | 本人 | 降级 | 绑定 | 角色 | 接入密钥 | 无令牌 |
|---|---|---|---|---|---|---|
| `session-binding`<br>`GET /v1/binding` | `200` | `200` | `200` | `200` | `403 forbidden` | `401 unauthorized` |
| `tasks-report`<br>`POST /v1/tasks/:id/report` | `200` | `403 user_only` | `403 user_only` | `200` | `403 forbidden` | `401 unauthorized` |
| `inbox-list`<br>`GET /v1/inbox` | `200` | `200` | `200` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `inbox-act`<br>`POST /v1/inbox/:id/act` | `400 invalid_arguments` | `400 invalid_arguments` | `400 invalid_arguments` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `health`<br>`GET /v1/health` | `200` | `200` | `200` | `200` | `200` | `200` |
| `hub-status`<br>`GET /v1/hub/status` | `200` | `200` | `200` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `hub-rebuild`<br>`POST /v1/hub/rebuild` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `hub-tokens-list`<br>`GET /v1/hub/tokens` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `hub-tokens-revoke`<br>`POST /v1/hub/tokens/:id/revoke` | `404 not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `workspaces-create`<br>`POST /v1/workspaces` | `201` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `roles-list`<br>`GET /v1/roles` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `roles-show`<br>`GET /v1/roles/:id` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `roles-add`<br>`POST /v1/roles` | `400 invalid_arguments` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `roles-edit`<br>`POST /v1/roles/:id` | `400 invalid_arguments` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `roles-remove`<br>`POST /v1/roles/:id/remove` | `404 role_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bot-progress`<br>`GET /v1/bot-progress` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-list`<br>`GET /v1/bots` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-show`<br>`GET /v1/bots/:id` | `404 bot_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-add`<br>`POST /v1/bots` | `400 invalid_arguments` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-edit`<br>`POST /v1/bots/:id` | `400 invalid_arguments` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-lists-try`<br>`POST /v1/bots/lists/try` | `400 invalid_arguments` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-remove`<br>`POST /v1/bots/:id/remove` | `404 bot_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-sync`<br>`POST /v1/bots/:id/sync` | `404 bot_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-versions`<br>`GET /v1/bots/:id/versions` | `404 bot_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-version-show`<br>`GET /v1/bots/:id/versions/:commit` | `404 bot_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-export`<br>`POST /v1/bots/:id/export` | `400 invalid_arguments` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-restore-plan`<br>`GET /v1/bots/:id/versions/:commit/restore` | `404 bot_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-restore`<br>`POST /v1/bots/:id/restore` | `400 invalid_arguments` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `bots-check-answers`<br>`POST /v1/bots/:id/check-answers` | `404 bot_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `role-credentials-issue`<br>`POST /v1/roles/:id/credentials` | `404 role_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `role-credentials-revoke`<br>`POST /v1/role-credentials/:id/revoke` | `404 not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `role-trials-create`<br>`POST /v1/roles/:id/trials` | `404 role_not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `role-trials-show`<br>`GET /v1/roles/:id/trials/:run` | `404 not_found` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `role-wake-test`<br>`POST /v1/roles/:id/wake-test` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `sources-probe`<br>`POST /v1/sources/:id/probe` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `ui-login-code`<br>`POST /v1/ui/login-code` | `201` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `telegram-link-code`<br>`POST /v1/telegram/link-code` | `500 channel_unavailable` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `telegram-unlink`<br>`POST /v1/telegram/unlink` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `delivery-tasks-create`<br>`POST /v1/delivery-tasks` | `201` | `403 user_only` | `403 user_only` | `201` | `403 forbidden` | `401 unauthorized` |
| `tasks-list`<br>`GET /v1/tasks` | `200` | `200` | `200` | `200` | `403 forbidden` | `401 unauthorized` |
| `tasks-show`<br>`GET /v1/tasks/:id` | `200` | `200` | `200` | `200` | `403 forbidden` | `401 unauthorized` |
| `events-get`<br>`GET /v1/events/:id` | `200` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `kb-search`<br>`POST /v1/kb/search` | `403 scope_denied` | `403 scope_denied` | `403 scope_denied` | `200` | `403 forbidden` | `401 unauthorized` |
| `kb-get`<br>`POST /v1/kb/get` | `403 scope_denied` | `403 scope_denied` | `403 scope_denied` | `404 not_found` | `403 forbidden` | `401 unauthorized` |
| `kb-research-write`<br>`POST /v1/kb/research` | `200` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `tasks-cancel`<br>`POST /v1/tasks/:id/cancel` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `tasks-retry`<br>`POST /v1/tasks/:id/retry` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `tasks-reply`<br>`POST /v1/tasks/:id/reply` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `tasks-claim`<br>`POST /v1/tasks/:id/claim` | `200` | `403 user_only` | `403 user_only` | `200` | `403 forbidden` | `401 unauthorized` |
| `tasks-claim-next`<br>`POST /v1/tasks/claim-next` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `200` | `403 forbidden` | `401 unauthorized` |
| `tasks-handoff`<br>`POST /v1/tasks/:id/handoff` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `tasks-accept`<br>`POST /v1/tasks/:id/accept` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `task-evidence-recheck`<br>`POST /v1/tasks/:id/evidence` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `tasks-return`<br>`POST /v1/tasks/:id/return` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `events`<br>`GET /v1/events` | `200` | `200` | `200` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `mcp`<br>`POST /v1/mcp` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `200` | `403 forbidden` | `401 unauthorized` |
| `mcp-stream`<br>`GET /v1/mcp` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `405 method_not_allowed` | `403 forbidden` | `401 unauthorized` |
| `mcp-connect`<br>`POST /v1/mcp/:code` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `401 unauthorized` | `403 forbidden` | `401 unauthorized` |
| `mcp-connect-stream`<br>`GET /v1/mcp/:code` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `401 unauthorized` | `403 forbidden` | `401 unauthorized` |
| `data-put`<br>`POST /v1/data/:source` | `200` | `403 forbidden` | `403 forbidden` | `200` | `200` | `401 unauthorized` |
| `data-query`<br>`GET /v1/data/:source` | `200` | `403 forbidden` | `403 forbidden` | `200` | `403 forbidden` | `401 unauthorized` |
| `sources-list`<br>`GET /v1/sources` | `200` | `403 forbidden` | `403 forbidden` | `200` | `403 forbidden` | `401 unauthorized` |
| `sources-show`<br>`GET /v1/sources/:id` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `sources-add`<br>`POST /v1/sources` | `201` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `sources-edit`<br>`POST /v1/sources/:id` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `sources-remove`<br>`POST /v1/sources/:id/remove` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `source-keys-issue`<br>`POST /v1/sources/:id/keys` | `201` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `source-keys-revoke`<br>`POST /v1/source-keys/:key/revoke` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `suggestions-create`<br>`POST /v1/suggestions` | `403 forbidden` | `403 forbidden` | `403 forbidden` | `201` | `403 forbidden` | `401 unauthorized` |
| `suggestions-list`<br>`GET /v1/suggestions` | `200` | `403 forbidden` | `403 forbidden` | `200` | `403 forbidden` | `401 unauthorized` |
| `suggestions-show`<br>`GET /v1/suggestions/:id` | `200` | `403 forbidden` | `403 forbidden` | `200` | `403 forbidden` | `401 unauthorized` |
| `suggestions-approve`<br>`POST /v1/suggestions/:id/approve` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `suggestions-reject`<br>`POST /v1/suggestions/:id/reject` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `suggestions-revert`<br>`POST /v1/suggestions/:id/revert` | `409 conflict` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `auto-apply-show`<br>`GET /v1/knowledge/auto-apply` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `auto-apply-set`<br>`POST /v1/knowledge/auto-apply` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `reports-daily`<br>`GET /v1/reports/daily` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `outcomes-list`<br>`GET /v1/outcomes` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
| `outcomes-show`<br>`GET /v1/outcomes/:id` | `200` | `403 user_only` | `403 user_only` | `403 forbidden` | `403 forbidden` | `401 unauthorized` |
<!-- 生成的表到此为止 -->

### 各身份的附加条件

下面这张表补充降级的 AI 身份的附加条件（上面的表只给状态码）；两张表不一致时以上面的为准。

| 接口 | user | AI（user token 降级） |
|---|---|---|
| `GET /v1/health` | ✓（不鉴权） | ✓ |
| `GET /v1/tasks`、`GET /v1/tasks/:id`、`GET /v1/events`、`GET /v1/hub/status`、`GET /v1/inbox` | ✓ | ✓ |
| `POST /v1/inbox/:id/act` | 全部操作 | 仅 dismiss 且条目 `created_by` 为自己；其余 403 `user_only` |
| 任务的建、领、交、签收、退回、换手、取消、回复、重试 | ✓ | 403 `user_only` |
| `POST /v1/hub/rebuild` | ✓ | 403 `user_only` |
| `/v1/hub/tokens`（列出、撤销） | ✓ | 403 `user_only` |
| `/v1/roles`、`/v1/roles/:id`、`/v1/roles/:id/remove`、`/v1/role-credentials/:id/revoke`（角色管理） | ✓ | 403 `user_only` |
| `/v1/bots` 及它下面的全部接口（bot 存档的登记、核对、历史、取出与恢复） | ✓ | 403 `user_only` |
| `GET /v1/bot-progress`（bot 在各自平台上的事项） | ✓ | 403 `user_only` |
| `POST /v1/ui/login-code`（`raindown ui` 申请 Web 登录码） | ✓ | 403 `user_only` |
| `POST /v1/kb/search`、`/v1/kb/get` | 403 `scope_denied` | 403 `scope_denied` |

任务详情和事件流返回的账本事件按读的人过滤：收件箱事件、决策成效、知识修改的全文等只给本人，AI 身份读不到；
事件流跳过它们，后面的事件照常送达。

`inbox_act` 先校验 action，再检查身份与条目的 `created_by`；拒绝时不调用底层操作、不产生事件。via 只接受 cli、web、telegram，
省略时为 cli；CLI 固定传 cli。只有用户能做的接口使用 `userOnly`，在读取请求体、调用服务之前拒绝。所有权限拒绝均不产生事件。
MCP 层的限制（`raindown mcp` 的 actor 不能是 user 或保留身份、没有读取密钥的工具）保留，作为第一道防线。

### 角色经中枢读知识

`POST /v1/kb/search`、`/v1/kb/get` 只接受角色凭据；本人和降级身份的会话在本机直接读，不走这里。两个接口与 CLI 的
`raindown kb search|get` 使用同一个 core 实现，输出结构相同。

| 接口 | 请求体 |
|---|---|
| `POST /v1/kb/search` | `{query, limit?, type?, …}`：`query` 最长 500 字，`limit` 1–100（默认 20），`type` 最长 64 字 |
| `POST /v1/kb/get` | `{id, …}`：相对 `brain/` 的条目标识，最长 512 字，不能以 `/` 开头，不能含以 `.` 开头的段（含 `.`、`..`）、反斜杠或控制字符 |

- **可见范围**按角色文件里现在的项目计算，加 `ws/global`，请求中不能声明。归属不在范围内、格式不合法的条目都不可见。
  工作日志读不到，要求包含日志也不会返回。
- 外部调研默认不出现：只有能读外部内容、项目范围包含它的角色在检索时带 `research: true`（或按标识 `kb/get`）才看得到，
  原文放在包住的 `data` 里、标着未核实；其他角色得到固定的空节。
- 读到的是公开视图：标题、摘要和正文，不含原始头部和文件路径。
- `kb/get` 对不可见的条目返回与不存在相同的 404 `not_found`，不泄露存在性。
- 读完、返回之前按原凭据再核一次：读的过程中角色的权限变了，就按此刻的重读。
- 参数不合法 400 `invalid_arguments`；请求体先看 Content-Length，再边读边按字节计数，最大 32 KiB。

## 网络入口（`POST /v1/mcp`）

给不在本机起进程的 bot 用的角色入口（`add-bot-access` D1–D5）：和中枢同一个端口、同一个 `127.0.0.1` 监听，
按 MCP Streamable HTTP 工作，每条消息一个 POST，不发会话编号，只回 JSON（`GET` 回 405 并带 `Allow: POST`）。
中枢没有监听地址的配置，别的电脑默认连不上；要让私有网络里的 bot 连进来，由使用者自己只转发 `/v1/mcp` 这一个路径，
不发布到公网，见 [private-network.md](private-network.md)。接入配置用
`raindown role config <标识> --tool claude|codex|agy|generic --network --credential-file <凭据文件路径>` 生成。

- **只接受角色凭据**：`Authorization: Bearer <角色凭据>`，和其他 `/v1` 接口同一个认证。使用者令牌（含降级）、
  普通绑定 403 `forbidden`，以前的节点令牌 403 `scope_denied`，没带或已撤销 401；身份检查未通过时不读请求体、
  不执行任何工具。认证层的错误从这里出去时说明换成固定文字（码不变），不回显请求里的身份。查询参数、Cookie、请求体里的凭据都不认。
- **工具和本机角色会话完全相同**：清单由同一个函数按这次请求读到的最新能力生成；每次工具调用都带着同一份凭据
  在中枢内部重新请求上面对应的 `/v1` 接口，认证、可见范围、能力和撤销都由那些接口判，入口自己不做第二套判断。
  撤销后下一次请求就是 401（同一条连接也一样）。
- **带 `Origin` 的请求一律拒绝**：带 `Origin` 请求头（含空值）就在认证之前 403 `origin_not_allowed`，不回任何
  `Access-Control-*`。`/v1/mcp` 和专用地址都这样。`/v1/mcp` 不检查 `Host`。
- **新旧两版协议都接**：旧版照 `initialize` 握手，返回里带一句服务说明；新版（2026-07-28）没有握手，只有
  `server/discover`、`tools/list`、`tools/call` 三个方法，请求头里的版本、方法、工具名要与正文一致（否则 400、-32020），
  不认识的版本回 400、-32022 并列出支持的版本。工具清单和执行两版是同一份。
- **格式自己先查**：`Content-Type` 要是 `application/json`；`Content-Encoding` 可以省略、留空或只写 `identity`（不区分大小写），其他编码或编码列表在读请求体前回 415 `unsupported_media_type`，不解压；`Accept` 要同时含 `application/json` 和
  `text/event-stream`（否则 406），`MCP-Protocol-Version` 有就要是支持的版本（否则 400），请求体最多 2 MiB（否则 413），
  只收单条合法的 JSON-RPC 消息（坏 JSON、批量数组、`params` 不是对象等 400）。这些错误用 `/v1` 的信封，说明是固定文字。
  方法不认识回 JSON-RPC -32601"没有这个方法"，方法参数不对回 -32602"参数格式不对"，都带回请求的 `id`。
- **出错不回显请求内容**：工具名不认识是工具结果 `unknown_tool`"没有这个工具"（本机会话相同）；内部请求超过 5 秒
  是 `hub_unavailable`"中枢这次没有及时处理，请先查任务状态再决定是否重做"，内部出错是 `internal_error`"中枢内部出错"，
  都不转交内部说明；入口或开发包自己出错是 500 `internal_error` 的 `/v1` 信封。

## 登录接入（`/v1/mcp/<码>`）

使用者在网页生成一段话，里面是一个专用地址；bot 照 MCP 的标准登录申请，本人批准后换到令牌（`add-bot-connect` D1–D9）。
给使用者看的步骤在 [agent-access.md](agent-access.md)。

- **地址**：生成后 30 分钟内有效，最多同时 20 个没用的；批准后长期绑定一个角色，一个地址同时最多一份有效登录。
  地址里的码不是密钥，猜中也只能发起一次申请，还要本人批准。
- **接口**：都在认证之前、`/v1` 之外，出错按 OAuth 的格式，不用 `/v1` 的信封。

  | 接口 | 做什么 |
  |---|---|
  | `GET /.well-known/oauth-protected-resource/v1/mcp/:code`、`GET /.well-known/oauth-authorization-server` | 登录说明 |
  | `POST /oauth/register` | 现场登记客户端（只收 JSON） |
  | `GET /oauth/authorize` | 开一张申请，跳到批准页 |
  | `POST /oauth/device_authorization` | 申请核对码 |
  | `POST /oauth/token` | 换令牌、续期 |

  只认 `Host` 是 `127.0.0.1:<端口>` 或 `localhost:<端口>`；带 `Origin` 的 POST 一律 403；不回跨站响应头。
- **登录提示只在专用地址上给**：401 带 `WWW-Authenticate`，指向登录说明。`/v1/mcp` 的 401 没有它，填请求头和手动填写接上的客户端不会突然弹出登录。
- **和标准不一致的一处**：标准要求登录说明和这些接口都用 https。本机回环地址没有证书可用，所以地址是
  `http://127.0.0.1:<端口>`，只支持肯接受它的客户端（Claude Code 和 Codex 实测都接受）。不接受的填请求头接入，请求头也填不了的再手动填写。
- **客户端身份**：能取到公网文档时，用客户端公开的身份文档核对；电脑上开着代理软件、公网域名解析成保留地址时，
  不声明支持，客户端会改用现场登记，批准页写"没有核对过身份"。不会为了核对去连内网地址。
- **令牌**：存在 `state/role-logins.json`（0600），只有摘要。访问令牌（`rda_` 开头）1 小时，续期令牌（`rdr_` 开头）每次续期都换新的，
  90 天没用就失效。用过的续期令牌再来一次，整份登录作废。令牌只在自己那个专用地址上有效，拿去请求 `/v1/mcp`、
  别的专用地址或其他 `/v1` 接口都是 401。令牌、授权码、核对码不进日志。
- **申请和授权码只在内存里**：申请 10 分钟；授权码回到本机的 60 秒，回到别的网站、要你贴代码的 5 分钟；中枢重启后重新登录一次即可。已经登录的重启后照常可用。
- **挡不住的**：能操作本人浏览器的 agent 可以自己点批准；同一系统用户下的程序读得到数据目录，也可能抢先用掉刚生成的地址。

## 角色会话（`raindown mcp --role <标识>`）

给本机 agent 工具接成某个角色用的启动方式（`add-role-claims` D7）。它和 `raindown mcp --actor <名字>` 是两种不同的会话：

| | `--actor <名字>`（未绑定会话） | `--role <标识>`（角色会话） |
|---|---|---|
| 凭据 | `state/hub.token`（降级声明身份） | 只读 `RAINDOWN_HUB_TOKEN_FILE` 指向的角色凭据文件 |
| 中枢地址 | 取数据目录 `config/hub.yaml` | 取数据目录 `config/hub.yaml`；环境里的身份、令牌变量一律不起作用 |
| 每个请求带的身份头 | `X-Raindown-Actor` | 带 `X-Raindown-Expect-Role: <标识>`（中枢核对凭据确实属于这个角色，不符 403 `role_mismatch`）和 `X-Raindown-Role-Protocol`（照哪一版约定收发，对不上 409 `client_outdated`），不带声明身份 |
| 能用的工具 | 知识、任务、收件箱等全部工具 | 固定六个：`task_list`、`task_claim`、`task_show`、`raindown_report`、`kb_search`、`kb_get`；角色开了哪项能力就多一个同名工具（`task_create`、`task_propose`、`data_put`、`data_query`、`kb_propose`、`kb_research`）。没有换手、签收、退回等工具 |

- **凭据缺失不会改用本人的权限**：没配 `RAINDOWN_HUB_TOKEN_FILE`、文件读不到或内容不是角色凭据时，会话照常启动，
  但每次调用都在本机直接返回 `credential_missing`（不发请求）。角色文件被移走返回 `role_unavailable`，登记不存在或
  已撤销返回 `unauthorized`，中枢没开返回 `hub_unavailable`。
- **工具清单只在会话启动时定一次**：`task_create` 出不出现，按启动时角色的能力决定。之后在角色页或角色文件里
  改了能力：收回的能力立即生效（中枢拒绝），已经打开的会话清单不变（多出来的工具会被中枢拒绝，少了的工具直接 `unknown_tool`），**重开会话才会更新工具清单**。
  项目范围不在此列：它每次调用都现读角色文件，改了立即生效。
- 要启动这样的会话，先建角色、再签发凭据（网页角色页，或 `raindown role credential issue`），再用
  `raindown role config <标识> --tool claude|codex|agy --credential-file <凭据文件路径>` 生成接入配置，
  见 [roles.md](roles.md) 与 [agent-access.md](agent-access.md)。凭据文件放在数据目录的 `state/credentials/` 下，
  本机会话的配置里只写这个文件的路径，不写明文。不在本机起进程的 bot 加 `--network`，走上一节的网络入口（凭据怎么交给它见上文“令牌和角色凭据”一节）；
  两种连法用同一种凭据、同一套工具，缺凭据时本机会话在本地返回 `credential_missing`（不发请求），
  网络入口则是 401、不执行任何工具，前者的那句说明不会出现在网络入口上。
- 不要把角色会话的配置写进任何工具的全局配置：全局配置会让这个工具在所有项目里都带着这个角色的凭据。

## 建任务的中枢校验

中枢对建任务的请求还做以下检查，拒绝时不产生事件：

- **谁能建**：本人，以及开了"建任务"能力、并且是这个项目此刻没暂停的总入口的角色，其他角色返回 403 `not_entry`。总入口必须写指给谁和幂等键，不能写约定、负责人和只读；每个项目每天最多 10 张；看不到的上级任务和不存在的一样，返回 `parent_not_found`。
- **上级任务**：带 `parent` 时，它必须存在，且与新任务在同一个项目。
- **保留幂等键**：`role:` 前缀（不分大小写）只用于角色建的任务（中枢存键时自动加上 `role:<标识>:`，从对话、别处交代来的再加一层 `role:@chat:`、`role:@relayed:`），其他人写了返回 403 `reserved_idempotency_key`。
- **疑似密钥**：合同里有高置信度的疑似密钥时拒绝，见 [secrets.md](secrets.md)。

## Web 页面（`/ui`）

`/ui` 是与 `/v1` 完全分开的一条鉴权路径：页面用会话 cookie，
`/v1` 只认 `Authorization: Bearer`，**不读 cookie**，所以会话 cookie 拿不到任何 `/v1` 接口。

登录流程：

1. `raindown ui` 用 user token 调用 `POST /v1/ui/login-code`，拿到一次性登录码（32 字节随机数），
   中枢只在内存中保存它的 sha256 摘要，60 秒内有效、只能使用一次（无论成功与否，提交即作废）。
2. `raindown ui` 打开 `http://127.0.0.1:<端口>/ui/login?code=...`（macOS 用 `open`；`--print` 只输出链接）。
3. `/ui/login` 校验登录码，写入会话 cookie `raindown_ui_session`（HttpOnly、SameSite=Strict、Path=/ui、
   Max-Age 7 天），303 跳转到原来那一页（没有就到 `/ui`），登录码不留在地址栏与历史记录中。
4. 会话的 sha256 摘要和到期时间存在 `state/ui-sessions.json`（0600），**中枢重启后会话继续有效**，到期或退出为止；
   退出时立即作废并从文件里去掉。文件没有、坏了或读不了时当作没有登录，重新运行 `raindown ui` 即可。登录码不落盘，重启后作废。

没有有效会话时，页面返回登录页，并把要回的地址记进 cookie `raindown_ui_return`（HttpOnly、SameSite=Strict、
Path=/ui/login、1 小时，登录成功后清除）：打开页面时是它自己，提交表单时是表单所在的页面（取自 `Referer`）。
记的时候和跳转之前都要核对：只认 `/ui/` 下实际有的页面，外站、`//` 开头、接口片段和登录页本身都不收，不合要求就到 `/ui`。
接入 bot 的批准页和输入核对码的页面可能从别的网站点进来，第一跳不带会话 cookie，所以先回一个空页在站内再跳一次，
还没有会话才显示登录页。
提交没有登录时，登录页写明"刚才的操作没有生效"；登录后只回到那一页，不会自动重做操作。

| 接口 | 无会话 | 有效会话 | 额外校验 |
|---|---|---|---|
| `GET /ui` | 303 跳到 `/ui/board` | 303 跳到 `/ui/board` | Host |
| `GET /ui/board`、`/ui/inbox`、`/ui/reports` 等页面 | 401，只出登录页（写明在终端运行 `raindown ui`），不含任何内容 | 页面 | Host |
| `GET /ui/login?code=` | 登录码无效或过期：401 | — | Host |
| `GET /ui/items`（局部刷新片段） | 401 | 片段 | Host |
| `POST /ui/items/:id/act`（页面脚本交 JSON，没有脚本时交表单） | 401 | 以 `user`、`via: web` 调用收件箱操作；交表单的成功后 303 回 `/ui/inbox` | Host、Origin |
| 其他页面的提交（任务、角色、知识等） | 401，写明操作没有生效 | 以 `user`、`via: web` 执行 | Host、Origin |
| `GET /ui/connect/problem/:reason`（登录开不了头时的说明） | ✓，固定文字，不显示登录状态 | ✓ | Host |
| `/ui/` 下没有的地址 | 401 | 404，浏览器看到"没有这一页" | Host |
| `POST /ui/logout` | 303 | 撤销会话并清除 cookie | Host、Origin |
| `GET /ui/static/*`（脚本、样式、图标） | ✓ | ✓ | Host |

- **Host**：必须是 `127.0.0.1:<端口>` 或 `localhost:<端口>`，否则 421（防 DNS rebinding）；中枢本身只监听 127.0.0.1。
- **Origin**：写操作必须带 `Origin`，且为 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`；缺少或不符时
  403 `origin_denied`，不产生事件。`Sec-Fetch-Site` 存在时必须为 `same-origin`。与 SameSite=Strict 一起防 CSRF。
- 提醒页的操作只接受 `action` 与 `text`。所有页面的提交都不能声明身份或渠道。
- **安全头**（`/ui` 下所有响应）：`Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
  img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`、
  `X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`、`X-Frame-Options: DENY`、
  `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin`、`Permissions-Policy`，
  以及 `Cache-Control: no-store`（样式和脚本的地址带内容摘要，长期缓存；没带摘要或摘要不对的，和图标一样是 `no-cache`）。页面没有内联脚本和内联样式；动态文本全部由 React 转义，
  标题、正文和输出片段渲染前再做一次密钥脱敏。

## 命令

```sh
raindown hub token list                      # id、身份、状态、签发时间、最近使用、备注
raindown hub token revoke tok_0123456789ab   # 立即生效
```

两个命令都经中枢 HTTP 接口执行（中枢需在运行），并且只能由 user 执行。

## 各进程怎么带身份

- **CLI**：读 `state/hub.token`，默认身份 `user`。环境变量 `RAINDOWN_ACTOR` 声明了非 user 身份时，
  **所有命令**（包括走 HubClient 访问中枢的命令）都以该身份执行，`--actor user` 或其他 `--actor`
  不能覆盖它。这只是第一道防线：同一用户的进程可以清掉这个环境变量，信任边界不变（见下文）。
- **本机 MCP**：`raindown mcp --actor <name>` 用 `state/hub.token` 并声明该 AI 身份（降级）。
- **用别的凭据的进程**：设置环境变量 `RAINDOWN_HUB_TOKEN_FILE`（文件路径）或 `RAINDOWN_HUB_TOKEN`，`HubClient` 优先用它。
- **中枢内部渠道**（Telegram、Web）：运行在中枢进程内，不经过 `/v1` 的 HTTP 鉴权，直接以 user 写事件并附 `via`。
  Web 页面先经过自己的会话与 Origin 校验（见上文"Web 页面"）。

## 信任边界

**本机上以同一系统用户运行、能读取 `state/hub.token` 的任何进程，都可以获得 `user` 身份。**
例如，直接读取 `hub.token` 并用 curl 携带该 token、且不声明 AI 身份的进程仍是 `user`。
这一点是有意保留的：CLI 本身就靠读这个文件工作。0600 只隔离不同系统用户，不能隔离同一用户的任务。
所以角色凭据挡得住误操作和被外部内容带偏的 agent，挡不住本机上存心要绕过它的程序。

### 鉴权本身防什么

本设计防的是：

- 角色凭据只能走声明为按范围放行的接口，接入密钥只能往一个数据源写；
- 没有本人批准，谁也登录不成一个角色；
- 凭据泄露后，持有者只能在它的身份范围内操作，且可以随时撤销；
- 本机 AI 进程误把自己声明成 user 或中枢内部身份（MCP 层与中枢都会拒绝）。

它**不防**本机同一用户下的恶意进程（例如用户自己运行的其他程序）。
