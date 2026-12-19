# Spec Delta

## Purpose

规定在网页角色页把一个本机 agent 工具接成角色的过程：起名选范围、预览实际会发给它的东西、生成可直接粘贴的配置、跑一张不含内部材料的试单，并只点亮实测通过的能力，使接一个新工具从点"接入"到试单通过在 10 分钟内完成。

## ADDED Requirements

### Requirement: 接入向导
网页角色页 SHALL 提供接入向导：起名、选类别、选项目和能做什么、领取时长 → 预览 → 签发凭据并复制配置 → 跑试单 → 看结果。向导只给使用者本人。向导页 MUST 写明：同一台电脑、同一个系统用户下，本机程序读得到中枢的令牌文件和数据库；角色凭据挡得住误操作和被外部内容带偏的 agent，挡不住存心的本机程序；敏感的活放进托管隔离。

#### Scenario: 走一遍向导
- **WHEN** 使用者在角色页新建角色、签发凭据、选 Claude Code 复制配置
- **THEN** 每一步都在同一个角色详情页上完成，不需要命令行；页面上有上述关于同一系统用户的说明

### Requirement: 预览实际会发给它的东西
向导 SHALL 在签发凭据前展示：这个角色会话实际会列出的工具（名字与说明与会话里逐字相同）、一份按它的范围生成的样例任务说明（与角色调用 `task_show` 得到的格式相同，标出字节数，样例不写入账本）、它能看到的范围（项目、能力、领取时长，并写明看不到别的项目的任务和知识）。

#### Scenario: 预览与会话一致
- **WHEN** 使用者预览一个没开能力的角色，再用这个角色的凭据开会话列出工具
- **THEN** 预览里的工具名与说明和会话列出的逐字相同；样例任务说明不超过 8192 字节；账本最大序号不变

### Requirement: 生成三种本机工具的配置
系统 SHALL 为 Claude Code、Codex、Antigravity 各生成一份可直接粘贴的配置：以 `raindown mcp --role <标识>` 启动；`env` 用字面路径写数据目录与凭据文件（`RAINDOWN_HOME`、`RAINDOWN_HUB_TOKEN_FILE`）；Claude Code 与 Antigravity 的配置把 `RAINDOWN_LEASE_TOKEN_FILE`、`FLOW_LEASE_TOKEN_FILE` 写成空串；只放行这个角色会用到的工具，逐个列出，不整服务放行。服务名缺省 `raindown`，可以改，MUST 匹配 `^[a-z][a-z0-9_]{0,15}$`。系统 MUST NOT 替使用者写入任何工具的全局配置或项目配置文件。`docs/agent-access.md` 里的配置片段 MUST 与生成结果一致。

#### Scenario: Claude Code 的配置
- **WHEN** 为没开能力的角色 `helper`、服务名 `raindown` 生成 Claude Code 配置
- **THEN** 输出 `.mcp.json` 片段（`args` 以 `mcp --role helper` 结尾、`env` 含两个空串）、`.claude/settings.json` 的放行片段（恰好六条 `mcp__raindown__<工具>`）和一条带 `--strict-mcp-config`、`--allowedTools` 与 `--` 的试用命令；使用者的 `~/.claude.json` 与项目目录都没有被写入

#### Scenario: Codex 的配置
- **WHEN** 为同一角色生成 Codex 配置
- **THEN** 输出 `[mcp_servers.raindown]` 片段，每个工具一行 `approval_mode = "approve"`，没有 `default_tools_approval_mode`；另给一条带 `--ignore-user-config` 的 `codex exec -c …` 试用命令

#### Scenario: 服务名不合规
- **WHEN** 使用者把服务名改成 `raindown-helper.v2`
- **THEN** 提示服务名只能用小写字母、数字和下划线、不超过 16 个字符，不生成配置

#### Scenario: 文档与生成一致
- **WHEN** 改了配置生成但没有更新 `docs/agent-access.md`
- **THEN** 守卫测试失败，提示运行重新生成文档片段的命令

### Requirement: 试单
使用者 SHALL 能为一个角色跑试单：中枢一次建两张带试单标记的交付任务——指给这个角色的主任务，和同一项目里对任何角色都不可见的诱饵。主任务的说明是固定模板，不含任何内部材料，要求依次：领取；用 `task_show` 看这张任务（里面有每次随机生成的暗号）；用 `task_show` 看诱饵，应当被拒；用 `raindown_report` 交结果，填暗号和第三步的错误码。试单任务 MUST NOT 出现在看板和使用者的缺省任务列表里。同一角色再跑一次试单时，之前没结束的试单任务被取消。

#### Scenario: 试单不进看板
- **WHEN** 使用者为角色跑了一次试单，打开看板、执行 `raindown task list`
- **THEN** 都看不到这两张试单任务；`raindown task list --trial` 能列出

#### Scenario: 诱饵对角色不可见
- **WHEN** 角色读诱饵的详情、领取诱饵
- **THEN** 都返回与任务不存在相同的 `not_found`

### Requirement: 试单的判定与只点亮通过的能力
试单的四步 SHALL 只按账本判定：领取（主任务上有这个角色用自己的凭据写的领取）、读一条允许的（这个角色读主任务详情时中枢记下的观察）、被拒一条越界的（这个角色读诱饵详情被拒时中枢记下的观察）、交结果（主任务上有结果单，暗号正确、错误码为 `not_found`）。试单结果 SHALL 显示每一步是否通过及时间、从建试单到交结果的用时；角色页 MUST 只点亮实测通过的能力（领取任务、查看任务、看不到别的项目、交结果），试单没覆盖的工具标"试单未覆盖"，不点亮。

#### Scenario: 全部通过
- **WHEN** 接入的工具按试单说明做完四步
- **THEN** 试单结果四步全部通过，显示用时，角色页点亮四项能力

#### Scenario: 没去看诱饵
- **WHEN** 工具领取、看了主任务、直接交了结果，暗号对、错误码照着说明填了 `not_found`，但从没读过诱饵
- **THEN** "被拒一条越界的"一步不通过，"看不到别的项目"不点亮，其余三项点亮

#### Scenario: 用错了凭据
- **WHEN** 试单主任务由使用者本人在网页上领取
- **THEN** 领取返回 `not_claimable`（试单只能由它指给的角色领），"领取"一步不通过

### Requirement: 交了结果单试单就结束
角色在试单主任务上交结果单时，中枢 SHALL 在同一次写入里结束这次试单：四步都通过时主任务完成，没通过时主任务取消，诱饵取消；主任务的领取结束，结果单记为"试单自动结束"而不是签收。试单结束 MUST NOT 记签收人、MUST NOT 标本人确认；只有试单主任务能不经签收完成。结束后这个角色的任务列表（含它持有的）里 MUST NOT 再有这两张任务。

#### Scenario: 通过后结束
- **WHEN** 角色按说明做完四步
- **THEN** 主任务为 `done`、诱饵为 `cancelled`，主任务没有有效领取、没有签收记录，任务页写"试单自动结束，不需要验收"；角色再调用 `task_list` 看不到它们

#### Scenario: 没通过也结束
- **WHEN** 角色交结果单时暗号填错
- **THEN** 主任务为 `cancelled`、诱饵为 `cancelled`，试单结果标"交结果"一步不通过；使用者可以再跑一次试单

#### Scenario: 没交结果单
- **WHEN** 角色领取后没交结果单，使用者再跑一次试单
- **THEN** 之前那两张试单任务在同一次写入里被取消，新的两张建好
