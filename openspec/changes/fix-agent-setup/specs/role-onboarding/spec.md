## MODIFIED Requirements

### Requirement: 生成三种本机工具的配置
系统 SHALL 为 Claude Code、Codex、Antigravity 各生成一份可直接粘贴的配置：以 `raindown mcp --role <标识>` 启动；`env` 用字面路径写数据目录与凭据文件（`RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE`）；Claude Code 与 Antigravity 的配置把 `RAINDOWN_LEASE_TOKEN_FILE`、`FLOW_LEASE_TOKEN_FILE` 写成空串；只放行这个角色会用到的工具，逐个列出，不整服务放行。Claude Code 与 Codex MUST 各给两条命令："先试一单"只放行 Raindown 的工具，提示词让工具找到指给它的试单并做完；"平时干活"另给最小够用的权限——Claude Code 放行读、改当前文件夹里的文件（`Read(./**)`、`Edit(./**)`），运行命令由使用者按项目自己加，说明里写明怎么加；Codex 加 `--sandbox workspace-write`。生成的内容 MUST NOT 出现绕过全部权限的写法。Antigravity 的说明 MUST 写明要先登录、`agy acp` 实测没有读项目里的配置文件、命令行接法目前不稳定，并建议先接另外两种。每种工具的说明 MUST 提醒配置文件里有本机路径和凭据文件的位置、不要提交到 Git，并给出要加进忽略清单的那一行。服务名缺省 `raindown`，可以改，MUST 匹配 `^[a-z][a-z0-9_]{0,15}$`。系统 MUST NOT 替使用者写入任何工具的全局配置或项目配置文件。`docs/agent-access.md` 里的配置片段 MUST 与生成结果一致。

#### Scenario: Claude Code 的配置
- **WHEN** 为没开能力的角色 `helper`、服务名 `raindown` 生成 Claude Code 配置
- **THEN** 输出 `.mcp.json` 片段（`args` 以 `mcp --role helper` 结尾、`env` 含两个空串）、`.claude/settings.json` 的放行片段（恰好六条 `mcp__raindown__<工具>`）和两条带 `--strict-mcp-config`、`--allowedTools` 与 `--` 的命令：试单那条只有这六条放行，干活那条多 `Read(./**)`、`Edit(./**)` 两条；使用者的 `~/.claude.json` 与项目目录都没有被写入

#### Scenario: Codex 的配置
- **WHEN** 为同一角色生成 Codex 配置
- **THEN** 输出 `[mcp_servers.raindown]` 片段：`command`、`args` 以 `mcp --role helper` 结尾，`env` 用字面路径写 `RAINDOWN_HOME` 与 `RAINDOWN_HUB_TOKEN_FILE`，六个工具各一行 `approval_mode = "approve"`，没有 `default_tools_approval_mode`；另给两条带 `--ignore-user-config` 和 `--ephemeral` 的 `codex exec -c …` 命令，干活那条多 `--sandbox workspace-write`；生成过程不写 `~/.codex` 和项目目录下的任何文件

#### Scenario: Antigravity 的配置
- **WHEN** 为同一角色生成 Antigravity 配置
- **THEN** 输出工作区 `.agents/mcp_config.json` 片段（写明放在哪个工作区目录、`args` 以 `mcp --role helper` 结尾、`env` 用字面路径并含两个空串），说明第一次调用逐个允许、只允许这六个工具，以及先登录、命令行接法不稳定、建议先接另外两种；生成过程不写 `~/.gemini`、`~/.antigravity` 和工作区里的任何文件

#### Scenario: 开了能力的角色
- **WHEN** 为开了建任务能力的角色生成 Claude Code 配置
- **THEN** 放行片段恰好七条，多出的是 `task_create`；工具清单由调用方加载已校验的角色文件后传给生成函数

#### Scenario: 服务名不合规
- **WHEN** 使用者把服务名改成 `raindown-helper.v2`
- **THEN** 提示服务名只能用小写字母、数字和下划线、不超过 16 个字符，不生成配置

#### Scenario: 文档与生成一致
- **WHEN** 改了配置生成但没有更新 `docs/agent-access.md`
- **THEN** 守卫测试失败，提示运行重新生成文档片段的命令

#### Scenario: 提醒不要提交配置文件
- **WHEN** 为三种工具各生成一份本机方式的配置
- **THEN** 说明里分别给出 `/.mcp.json`、`/.codex/config.toml`、`/.agents/mcp_config.json` 作为要加进 `.gitignore` 的那一行

### Requirement: 试单
使用者 SHALL 能为一个角色跑试单：中枢一次建两张带试单标记的交付任务——指给这个角色的主任务，和同一项目里对任何角色都不可见的诱饵。给工具的试单提示词 MUST 写明只用 Raindown 的工具、看不到就停下来告诉使用者、不要改用终端命令，三种工具同一份。主任务的说明是固定模板，不含任何内部材料，要求依次：领取；用 `task_show` 看这张任务（里面有每次随机生成的暗号）；用 `task_show` 看诱饵，应当被拒；用 `raindown_report` 交结果，填暗号和第三步的错误码。试单标记 MUST 只能经试单入口写入，普通的建交付任务、建托管任务、命令行和网页请求带它都被拒绝。试单任务 MUST NOT 被换手、普通取消、重试、改派或用作父任务；不计截止时间。试单的结果单 MUST 用领取时的那份凭据交，同一角色的另一份凭据交返回 `not_claimant`。试单任务 MUST NOT 出现在看板、使用者的缺省任务列表和其他身份的列表里；`raindown task list --trial` 只列试单。同一角色再跑一次试单时，在同一次写入里把上一轮里还没结束的任务结束（记为被新一轮取代），已经结束的（含报了失败的主任务）保持原样，再建新的一对；删除角色时按同一规则结束它没结束的试单。角色在试单里提问时，收件箱照常收到，条目带"试单"标记，重跑、试单结束或删除角色时关闭。

#### Scenario: 试单不进看板
- **WHEN** 使用者为角色跑了一次试单，打开看板、执行 `raindown task list`
- **THEN** 都看不到这两张试单任务；`raindown task list --trial` 只列出试单

#### Scenario: 诱饵对角色不可见
- **WHEN** 持有主任务领取的角色读诱饵的详情、领取诱饵；另一个角色、同一角色的另一份凭据也读诱饵
- **THEN** 都返回与任务不存在相同的 `not_found`，判定诱饵与判定普通不可见任务的数据库查询次数相同；只有持有领取的那份凭据读诱饵（不论它读没读过主任务），才多写一条观察

#### Scenario: 普通入口带试单标记
- **WHEN** 使用者分别经 `raindown task new`、交付建任务接口、网页建任务表单、托管建任务接口提交带试单标记的合同；开了建任务能力的角色经 `task_create` 提交同样的字段
- **THEN** 五次都被拒绝（未知字段），不建任务，账本最大序号不变

#### Scenario: 试单不能换手
- **WHEN** 使用者对试单主任务请求接管
- **THEN** 返回 `not_handoffable`

#### Scenario: 重跑时关掉旧提问
- **WHEN** 角色在试单里提了一个问题后，使用者再跑一次试单
- **THEN** 同一次写入里旧主任务与旧诱饵以"取代"结束、新的一对建好；带"试单"标记的提问条目关闭；看板仍然没有试单

#### Scenario: 报了失败之后重跑
- **WHEN** 角色在试单主任务上报了失败，使用者再跑一次试单
- **THEN** 旧主任务保持 `failed`（不改成取消），旧诱饵以"取代"结束，新的一对建好；旧主任务不能被单独重试

#### Scenario: 工具没接上
- **WHEN** 使用者复制试单提示词，或看"先试一单"命令里的提示词
- **THEN** 两处都有同一句：只用 Raindown 的工具，看不到这些工具就停下来告诉使用者，不要改用终端命令

### Requirement: 生成网络方式的配置
配置生成 SHALL 支持网络方式（`--network`），Claude Code 与 Codex 同样各给"先试一单"和"平时干活"两条命令，权限与本机方式相同，`generic` 只出现在网络方式的工具里，本机方式的三种工具不变。Claude Code：项目 `.mcp.json` 的 `type: "http"`、地址和引用 `${RAINDOWN_ROLE_TOKEN}` 的 `Authorization` 头，两条命令都整段在一个子 shell 里：第一条先关闭命令追踪，再确认凭据文件可读且非空，读进变量、确认非空后单独 `export`，再带 `--strict-mcp-config` 运行；读取失败时退出码 1、不运行客户端。Codex：项目配置片段与命令行临时参数里的 `url` 与 `bearer_token_env_var`，两条命令都带 `--ephemeral --ignore-user-config`。Antigravity：只给请求头占位，写明填了真值的文件不要提交，另给 ACP `session/new` 的 HTTP 服务对象写法（`type`、`name`、`url`、名值对数组的 `headers`），只在工作区文件的写法上标"网络方式未实测"。命令里的路径一律加引号转义。生成的配置 MUST 只用项目级配置或命令行临时参数，MUST 不含凭据明文。

#### Scenario: 生成 Claude Code 的网络配置
- **WHEN** 执行 `raindown role config aa --tool claude --network --credential-file '/tmp/rd demo/aa.token'`
- **THEN** 输出的 `.mcp.json` 是 `http` 类型、地址以 `/v1/mcp` 结尾、请求头引用 `${RAINDOWN_ROLE_TOKEN}`；试用命令里凭据文件路径带引号；输出里没有凭据明文

#### Scenario: 试用命令真的能跑
- **WHEN** 把生成的 Claude Code 与 Codex 试用命令里的客户端命令换成 `printenv RAINDOWN_ROLE_TOKEN | wc -c`，凭据文件路径带空格和单引号，分别在 `zsh -f` 与 `bash` 里运行；再把凭据文件换成空文件、删掉，各运行一次
- **THEN** 文件正常时子进程读得到变量（长度等于文件内容）；文件为空或不存在时退出码 1、客户端命令没有运行

#### Scenario: 开着追踪运行试用命令
- **WHEN** 凭据文件里是一个随机标记，用 `bash -x` 和 `zsh -f -x` 分别运行生成的试用命令（客户端命令同上），捕获标准输出和标准错误
- **THEN** 两路输出里"含这个标记"都为假；子进程仍读得到变量

#### Scenario: 本机方式不变
- **WHEN** 执行 `raindown role config aa --tool generic --credential-file <凭据文件>`，再执行不带 `--network` 的 Claude Code 生成
- **THEN** 前者用法错误、退出码 2；后者的配置仍是本机连接，不含网络入口地址
